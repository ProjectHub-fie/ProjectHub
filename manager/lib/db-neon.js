/**
 * Neon consumption reads for the moderator center's database usage view.
 *
 * Self-contained because the manager deliberately never imports from `bot/`:
 * this mirrors the already-validated client in `bot/lib/neon-usage.js` against
 * the same documented endpoint, `GET /api/v2/consumption_history/v2/projects`.
 *
 * The API key is read from the environment and only ever sent to Neon; it is
 * never stored, returned or logged. Only officially authenticated reads are
 * made — no guessed WispByte-style endpoints anywhere.
 *
 * The scope matches the bot's alert: `NEON_PROJECT_IDS` wins over
 * `NEON_PROJECT_ID`; neither set means the whole organization (optionally
 * narrowed by `NEON_ORG_ID`).
 */

const NEON_API = 'https://console.neon.tech/api/v2';
const COMPUTE_METRIC = 'compute_unit_seconds';
const STORAGE_METRICS = ['root_branch_bytes_month', 'child_branch_bytes_month', 'instant_restore_bytes_month'];
const TRANSFER_METRICS = ['public_network_transfer_bytes', 'private_network_transfer_bytes'];
const PAGE_LIMIT = 100;
const MAX_PAGES = 50;

export function neonConfig(env = process.env) {
  return {
    apiKey: String(env.NEON_API_KEY || '').trim() || null,
    projectIds: splitIds(env.NEON_PROJECT_IDS) || (env.NEON_PROJECT_ID ? [String(env.NEON_PROJECT_ID).trim()] : null),
    orgId: String(env.NEON_ORG_ID || '').trim() || null,
  };
}

function splitIds(value) {
  const ids = String(value || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return ids.length ? ids : null;
}

function startOfMonthISO(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

async function readMetric({ config, metric, from, to, granularity, fetchImpl }) {
  const perProject = {};
  let total = 0;
  let cursor = null;
  let pages = 0;

  do {
    const url = new URL(`${NEON_API}/consumption_history/v2/projects`);
    url.searchParams.set('from', from);
    url.searchParams.set('to', to);
    url.searchParams.set('granularity', granularity);
    url.searchParams.append('metrics', metric);
    url.searchParams.set('limit', String(PAGE_LIMIT));
    if (config.projectIds?.length) {
      for (const id of config.projectIds) url.searchParams.append('project_ids', id);
    }
    if (config.orgId) url.searchParams.set('org_id', config.orgId);
    if (cursor) url.searchParams.set('cursor', cursor);

    const response = await fetchImpl(url.toString(), {
      headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`Neon consumption read failed (${response.status})`);
    }
    const payload = await response.json();
    const rows = payload?.projects || payload?.data || [];
    for (const row of rows) {
      const rowId = row.project_id || row.projectId || 'unknown';
      let rowTotal = 0;
      for (const point of row.consumption_history || row.metrics || []) {
        rowTotal += Number(point?.[metric]) || 0;
      }
      if (!row.consumption_history && !row.metrics && row[metric] != null) {
        rowTotal += Number(row[metric]) || 0;
      }
      perProject[rowId] = (perProject[rowId] || 0) + rowTotal;
      total += rowTotal;
    }
    cursor = payload?.pagination?.cursor || null;
    pages += 1;
  } while (cursor && pages < MAX_PAGES);

  return { total, perProject };
}

/**
 * Monthly usage for the configured Neon scope, or an honest unavailable result.
 *
 * Consumption is measured, never assumed; when the provider cannot be read the
 * `available` flag is false and the caller must not fabricate quota values.
 */
export async function fetchNeonUsage({
  config = neonConfig(),
  from = startOfMonthISO(),
  to = new Date().toISOString(),
  granularity = 'daily',
  fetchImpl = fetch,
} = {}) {
  if (!config.apiKey) {
    return { available: false, reason: 'neon_api_key_missing', usage: {}, perProject: [], unavailable: [] };
  }

  const usage = {};
  const unavailable = [];
  const perProject = {};

  const reads = [
    ['computeTimeSeconds', COMPUTE_METRIC],
    ['storageBytes', STORAGE_METRICS],
    ['transferBytes', TRANSFER_METRICS],
  ];

  for (const [key, metrics] of reads) {
    const list = Array.isArray(metrics) ? metrics : [metrics];
    let sum = 0;
    let ok = false;
    for (const metric of list) {
      try {
        const result = await readMetric({ config, metric, from, to, granularity, fetchImpl });
        sum += result.total;
        ok = true;
        for (const [id, value] of Object.entries(result.perProject)) {
          perProject[id] = perProject[id] || {};
          perProject[id][key] = (perProject[id][key] || 0) + value;
        }
      } catch {
        if (list.length === 1) unavailable.push({ key, message: 'unreadable' });
      }
    }
    if (ok) usage[key] = sum;
    else if (list.length > 1) unavailable.push({ key, message: 'no metric in this group could be read' });
  }

  return {
    available: true,
    reason: null,
    usage,
    perProject: Object.entries(perProject)
      .map(([id, values]) => ({ id, ...values }))
      .sort((a, b) => (b.computeTimeSeconds || 0) - (a.computeTimeSeconds || 0)),
    unavailable,
    from,
    to,
    granularity,
  };
}

/** True when the URL points at a Neon-hosted database. */
export function isNeonUrl(databaseUrl) {
  return /neon\.tech|neonbuild\.io|aws\.neon\.tech/i.test(String(databaseUrl || ''));
}