/**
 * Node health classification.
 *
 * The point of these tests is the distinction the dashboard exists for: a
 * running container whose bot process is dead is a *process* failure, a stopped
 * container is a *container* failure, and a timeout is a *network* one. Reading
 * only the container state would show a green tile for a crash loop.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  classifyProbe,
  classifyContainer,
  combineHealthSignals,
  canUseGracefulRestart,
  verifyIdentity,
  computeUptime,
  formatDuration,
  summarizeStates,
  describeStates,
  NODE_STATE,
  FAILURE_LAYER,
} = await import('../manager/lib/health.js');

const APP = '123456789012345678';

function healthy(appId = APP) {
  return { configured: true, ok: true, status: 200, body: { ok: true, applicationId: appId } };
}

test('no health endpoint is unknown, not offline', () => {
  const result = classifyProbe({ configured: false });
  assert.equal(result.state, NODE_STATE.UNKNOWN);
  assert.equal(result.layer, FAILURE_LAYER.UNVERIFIED);
  assert.equal(result.identityVerified, false);
});

test('a timeout is unreachable and a refused connection is stopped', () => {
  const timeout = classifyProbe({ configured: true, error: { name: 'AbortError', code: 'ETIMEDOUT' } });
  assert.equal(timeout.state, NODE_STATE.UNREACHABLE);
  assert.equal(timeout.layer, FAILURE_LAYER.NETWORK);

  const refused = classifyProbe({ configured: true, error: { name: 'Error', code: 'ECONNREFUSED' } });
  assert.equal(refused.state, NODE_STATE.STOPPED);
  assert.equal(refused.reachable, false);
});

test('credential rejection and a 500 are different failures', () => {
  assert.equal(classifyProbe({ configured: true, status: 401 }).layer, FAILURE_LAYER.CREDENTIALS);
  const server = classifyProbe({ configured: true, status: 503 });
  assert.equal(server.state, NODE_STATE.DEGRADED);
  assert.equal(server.layer, FAILURE_LAYER.PROCESS);
});

test('identity is verified only when the registry has something to compare', () => {
  assert.equal(verifyIdentity({ applicationId: APP }, { expectedApplicationId: APP }), 'match');
  assert.equal(verifyIdentity({ applicationId: '999999999999999999' }, { expectedApplicationId: APP }), 'mismatch');
  assert.equal(verifyIdentity({ applicationId: APP }, {}), 'unconfigured');
  assert.equal(verifyIdentity(null, { expectedApplicationId: APP }), 'missing');

  const unconfigured = classifyProbe(healthy(), {});
  assert.equal(unconfigured.state, NODE_STATE.ONLINE);
  assert.equal(unconfigured.identityVerified, false, 'online is not the same as identity-verified');

  const mismatch = classifyProbe(healthy('999999999999999999'), { expectedApplicationId: APP });
  assert.equal(mismatch.state, NODE_STATE.DEGRADED);
  assert.equal(mismatch.layer, FAILURE_LAYER.IDENTITY);
});

test('a running container with a dead process is a process failure', () => {
  const result = combineHealthSignals({
    probe: { configured: true, error: { name: 'Error', code: 'ECONNREFUSED' } },
    container: { State: { Running: true, Status: 'running' } },
    expectedApplicationId: APP,
  });
  assert.equal(result.state, NODE_STATE.DEGRADED);
  assert.equal(result.layer, FAILURE_LAYER.PROCESS);
  assert.equal(result.reachable, true, 'Docker answered, so the host is reachable');
});

test('a stopped container is a container failure and cannot take a graceful restart', () => {
  const result = combineHealthSignals({
    probe: healthy(),
    container: { State: { Running: false, Status: 'exited' } },
    expectedApplicationId: APP,
  });
  assert.equal(result.state, NODE_STATE.STOPPED);
  assert.equal(result.layer, FAILURE_LAYER.CONTAINER);
  assert.equal(canUseGracefulRestart(result), false);
});

test('a restarting container is reported as restarting', () => {
  const result = combineHealthSignals({
    probe: { configured: false },
    container: { State: { Running: true, Restarting: true, Status: 'restarting' } },
  });
  assert.equal(result.state, NODE_STATE.RESTARTING);
});

test('container payloads are reduced without inventing a state', () => {
  assert.equal(classifyContainer({ State: { Running: true, Status: 'running' } }).state, 'running');
  assert.equal(classifyContainer({ State: { Running: false, Status: 'exited' } }).state, 'stopped');
  assert.equal(classifyContainer({ State: { Restarting: true, Status: 'restarting' } }).state, 'restarting');
  assert.equal(classifyContainer(null).state, 'unknown');
});

test('uptime, duration and state summaries are stable', () => {
  assert.equal(computeUptime({ onlineSince: new Date(0).toISOString(), now: 90_000 }), 90_000);
  assert.equal(computeUptime({ onlineSince: null, now: 90_000 }), null);
  assert.equal(formatDuration(90_000), '1m');
  assert.equal(formatDuration(3_600_000), '1h 0m');
  assert.deepEqual(summarizeStates([{ state: 'online' }, { state: 'online' }, { state: 'stopped' }]), {
    online: 2,
    degraded: 0,
    restarting: 0,
    stopped: 1,
    unreachable: 0,
    unknown: 0,
  });
  assert.equal(describeStates([{ state: 'online' }, { state: 'stopped' }]), '1 online · 1 stopped');
});
