/**
 * Credential encryption, request signing and replay protection.
 *
 * Three separate jobs, all of which have to happen before a host credential is
 * allowed to leave this process:
 *
 *   - at rest, a node's credentials are AES-256-GCM sealed, so a database dump
 *     is not a set of usable signing secrets and Docker client keys;
 *   - on the wire, every graceful-restart request carries an HMAC over the
 *     method, path, timestamp, nonce and body hash;
 *   - on receipt, the same signature is checked with a bounded clock skew and a
 *     nonce cache, so a captured request cannot be replayed.
 *
 * Everything is pure `node:crypto`, so the tests exercise the real code without
 * a gateway or a database. No function here ever logs or returns its key.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const CIPHER_VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export const SIGNATURE_HEADERS = {
  bot: 'x-manager-bot',
  node: 'x-manager-node',
  timestamp: 'x-manager-timestamp',
  nonce: 'x-manager-nonce',
  signature: 'x-manager-signature',
};

export const DEFAULT_MAX_SKEW_MS = 60 * 1000;

/**
 * Turns the configured key into 32 bytes.
 *
 * A 64-character hex value or a 32-byte base64 value is used as-is. Anything
 * else is hashed once with SHA-256 so an operator who typed a passphrase gets a
 * usable key instead of a crash — but the key must still be stable and secret,
 * because changing it makes every stored credential unreadable.
 */
export function parseEncryptionKey(raw) {
  const value = String(raw ?? '').trim();
  if (!value) throw new Error('encryption key is empty');
  if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, 'hex');
  if (/^[A-Za-z0-9+/=_-]{43,44}$/.test(value)) {
    const decoded = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (decoded.length === 32) return decoded;
  }
  return createHash('sha256').update(value, 'utf8').digest();
}

/** The seal/open pair the stores use. The key never leaves this closure. */
export function createSecretBox(rawKey) {
  const key = Buffer.isBuffer(rawKey) ? rawKey : parseEncryptionKey(rawKey);
  if (key.length !== 32) throw new Error('encryption key must be 32 bytes');

  return {
    seal(value) {
      if (value == null) return null;
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [CIPHER_VERSION, iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join(':');
    },

    open(payload) {
      if (payload == null || payload === '') return null;
      const [version, ivPart, tagPart, ciphertextPart] = String(payload).split(':');
      if (version !== CIPHER_VERSION) throw new Error('unsupported credential ciphertext version');
      if (!ivPart || !tagPart || ciphertextPart === undefined) throw new Error('malformed credential ciphertext');
      const iv = Buffer.from(ivPart, 'base64url');
      const tag = Buffer.from(tagPart, 'base64url');
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error('malformed credential ciphertext');
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(Buffer.from(ciphertextPart, 'base64url')), decipher.final()]);
      return JSON.parse(plaintext.toString('utf8'));
    },
  };
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function hmacHex(secret, text) {
  return createHmac('sha256', String(secret)).update(text, 'utf8').digest('hex');
}

function bodyText(body) {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  return JSON.stringify(body);
}

/**
 * The exact string that is signed.
 *
 * The body is covered by a hash rather than inline so a large body does not
 * have to be re-read twice, and the method/path are included so a signature for
 * `/health` cannot be replayed against `/restart`.
 */
export function canonicalRequest({ method, path, timestamp, nonce, body }) {
  return [String(method || 'GET').toUpperCase(), path || '/', String(timestamp), String(nonce), sha256Hex(bodyText(body))].join('\n');
}

export function signRequest({ secret, method, path, body, timestamp = Date.now(), nonce = randomBytes(16).toString('hex') }) {
  if (!secret) throw new Error('a signing secret is required');
  const signature = hmacHex(secret, canonicalRequest({ method, path, timestamp, nonce, body }));
  return { signature, timestamp, nonce };
}

/** The header set for a signed request. Values are never logged by callers. */
export function signedHeaders({ secret, botId, nodeId, method, path, body, timestamp, nonce }) {
  const signed = signRequest({ secret, method, path, body, timestamp, nonce });
  return {
    [SIGNATURE_HEADERS.bot]: String(botId),
    [SIGNATURE_HEADERS.node]: String(nodeId),
    [SIGNATURE_HEADERS.timestamp]: String(signed.timestamp),
    [SIGNATURE_HEADERS.nonce]: signed.nonce,
    [SIGNATURE_HEADERS.signature]: signed.signature,
  };
}

function safeEqualHex(left, right) {
  const a = Buffer.from(String(left), 'utf8');
  const b = Buffer.from(String(right), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function lowerHeaders(headers = {}) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) out[String(key).toLowerCase()] = Array.isArray(value) ? value[0] : value;
  return out;
}

/**
 * A bounded nonce cache.
 *
 * The signature proves the request was made by someone holding the secret; the
 * nonce cache proves it was not already used. Entries expire after the same
 * window as the clock skew, because after that the timestamp check rejects the
 * request anyway.
 */
export function createNonceCache({ ttlMs = 5 * 60 * 1000, now = Date.now } = {}) {
  const seen = new Map();

  function prune(at) {
    for (const [nonce, expiresAt] of seen) {
      if (expiresAt <= at) seen.delete(nonce);
    }
  }

  return {
    /** Records a nonce, returning false when it was already used. */
    consume(nonce, at = now()) {
      prune(at);
      const key = String(nonce);
      if (seen.has(key)) return false;
      seen.set(key, at + ttlMs);
      return true;
    },
    has(nonce) {
      return seen.has(String(nonce));
    },
    size() {
      return seen.size;
    },
  };
}

export const SIGNATURE_REASONS = [
  'missing_headers',
  'malformed_timestamp',
  'stale_timestamp',
  'replayed_nonce',
  'bad_signature',
];

/**
 * Verifies an inbound signed request. Reasons are fixed strings; none of them
 * quotes a header value, so a caller can log the reason safely.
 */
export function verifySignedRequest({
  secret,
  method,
  path,
  body,
  headers,
  now = Date.now(),
  maxSkewMs = DEFAULT_MAX_SKEW_MS,
  nonceCache = null,
}) {
  const values = lowerHeaders(headers);
  const timestamp = values[SIGNATURE_HEADERS.timestamp];
  const nonce = values[SIGNATURE_HEADERS.nonce];
  const signature = values[SIGNATURE_HEADERS.signature];

  if (!timestamp || !nonce || !signature) return { ok: false, reason: 'missing_headers' };
  if (!/^\d{1,16}$/.test(String(timestamp))) return { ok: false, reason: 'malformed_timestamp' };

  const stamp = Number(timestamp);
  if (Math.abs(now - stamp) > maxSkewMs) return { ok: false, reason: 'stale_timestamp' };
  if (nonceCache && !nonceCache.consume(nonce, now)) return { ok: false, reason: 'replayed_nonce' };

  const expected = signRequest({ secret, method, path, body, timestamp: stamp, nonce }).signature;
  if (!safeEqualHex(expected, signature)) return { ok: false, reason: 'bad_signature' };
  return { ok: true, reason: null };
}

/**
 * Removes known secrets from text that is about to be logged.
 *
 * A second layer behind never interpolating a secret in the first place. The
 * minimum length keeps a short value from mangling every log line.
 */
export function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    const value = String(secret ?? '');
    if (value.length < 8) continue;
    out = out.split(value).join('[secret redacted]');
  }
  return out;
}
