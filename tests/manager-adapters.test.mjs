/**
 * The two real restart mechanisms.
 *
 * A local HTTP server stands in for a node's management endpoint and for the
 * Docker Engine API. The tests assert the actual method, path and signature, so
 * the adapter cannot "succeed" by calling the wrong endpoint: the Docker inspect
 * call has to be `/containers/{id}/json`, and the graceful request's HMAC has to
 * verify against the path and body the node receives.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createDockerEngineAdapter, parseDockerHost } from '../manager/lib/adapters/docker-engine.js';
import { createHttpGracefulAdapter } from '../manager/lib/adapters/http-graceful.js';
import { createNonceCache, verifySignedRequest } from '../manager/lib/crypto.js';

const APP = '123456789012345678';

async function withServer(handler, run) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await run(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('the graceful adapter signs the path and body the node receives', async () => {
  const secret = 'node-signing-secret-value';
  const verification = [];
  const nonceCache = createNonceCache({ ttlMs: 60_000 });

  await withServer(
    async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;

      if (request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, applicationId: APP }));
        return;
      }

      const verdict = verifySignedRequest({
        secret,
        method: request.method,
        path: request.url,
        body,
        headers: request.headers,
        nonceCache,
      });
      verification.push({ verdict, body, headers: request.headers });
      response.writeHead(verdict.ok ? 202 : 401, { 'content-type': 'application/json' });
      response.end('{}');
    },
    async (port) => {
      const adapter = createHttpGracefulAdapter();
      const node = {
        botId: 'primebot',
        nodeId: 'sn1',
        config: {
          healthUrl: `http://127.0.0.1:${port}/health`,
          managementUrl: `http://127.0.0.1:${port}/manager/restart?key=route`,
        },
        credentials: { signingSecret: secret },
      };

      const health = await adapter.getHealth(node, { timeoutMs: 2000 });
      assert.equal(health.configured, true);
      assert.equal(health.status, 200);
      assert.equal(health.body.applicationId, APP);

      const restarted = await adapter.restart(node, {
        operationId: 'op-1',
        actor: { userId: '444444444444444444' },
        reason: 'support request',
        timeoutMs: 2000,
      });
      assert.equal(restarted.ok, true);
      assert.equal(restarted.mode, 'graceful');

      assert.equal(verification.length, 1);
      assert.deepEqual(verification[0].verdict, { ok: true, reason: null });
      assert.match(verification[0].body, /"operationId":"op-1"/);
      assert.equal(JSON.stringify(verification[0].headers).includes(secret), false, 'the secret must never travel in a header');

      const wrongMode = await adapter.restart(node, { mode: 'external' });
      assert.equal(wrongMode.ok, false);
      assert.equal(wrongMode.reason, 'graceful_restart_only');

      const unsigned = await adapter.restart({ ...node, credentials: {} }, { mode: 'graceful' });
      assert.equal(unsigned.ok, false);
      assert.equal(unsigned.reason, 'missing_signing_secret');
    },
  );
});

test('a graceful request to a dead endpoint fails without claiming success', async () => {
  const adapter = createHttpGracefulAdapter();
  const node = {
    botId: 'primebot',
    nodeId: 'sn1',
    config: { managementUrl: 'http://127.0.0.1:1/manager/restart' },
    credentials: { signingSecret: 'node-signing-secret-value' },
  };
  const result = await adapter.restart(node, { mode: 'graceful', timeoutMs: 500 });
  assert.equal(result.ok, false);
  assert.match(result.reason, /management_endpoint_unreachable|management_endpoint_timeout/);
});

test('the Docker adapter inspects the container and restarts it by id', async () => {
  const requests = [];

  await withServer(
    (request, response) => {
      requests.push({ method: request.method, url: request.url });
      if (request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ State: { Running: false, Status: 'exited', StartedAt: '2026-01-01T00:00:00Z' } }));
        return;
      }
      response.writeHead(204);
      response.end();
    },
    async (port) => {
      const adapter = createDockerEngineAdapter();
      const node = {
        botId: 'primebot',
        nodeId: 'sn1',
        config: { dockerHost: `http://127.0.0.1:${port}`, containerId: 'abc123' },
        credentials: {},
      };

      const status = await adapter.getStatus(node, { timeoutMs: 2000 });
      assert.equal(status.state, 'stopped');
      assert.equal(status.running, false);

      const restarted = await adapter.restart(node, { mode: 'external', timeoutMs: 2000 });
      assert.equal(restarted.ok, true);
      assert.equal(restarted.mode, 'external');

      assert.deepEqual(requests, [
        { method: 'GET', url: '/containers/abc123/json' },
        { method: 'POST', url: '/containers/abc123/restart?t=10' },
      ]);

      const wrongMode = await adapter.restart(node, { mode: 'graceful' });
      assert.equal(wrongMode.ok, false);
      assert.equal(wrongMode.reason, 'external_restart_only');
    },
  );
});

test('Docker reports a missing container and refuses an invalid id', async () => {
  await withServer(
    (request, response) => {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"message":"no such container"}');
    },
    async (port) => {
      const adapter = createDockerEngineAdapter();
      const node = {
        botId: 'primebot',
        nodeId: 'sn1',
        config: { dockerHost: `http://127.0.0.1:${port}`, containerId: 'missing' },
      };

      const status = await adapter.getStatus(node, { timeoutMs: 2000 });
      assert.equal(status.state, 'unknown');
      assert.equal(status.detail, 'container_not_found');

      const restarted = await adapter.restart(node, { mode: 'external', timeoutMs: 2000 });
      assert.equal(restarted.ok, false);
      assert.equal(restarted.reason, 'container_not_found');

      const invalid = await adapter.restart({ ...node, config: { ...node.config, containerId: '../../etc' } }, { mode: 'external' });
      assert.equal(invalid.ok, false);
      assert.equal(invalid.reason, 'invalid_container_id');
    },
  );
});

test('Docker host parsing refuses unauthenticated remote daemons', () => {
  assert.deepEqual(parseDockerHost('unix:///var/run/docker.sock'), { ok: true, kind: 'unix', socketPath: '/var/run/docker.sock', secure: false });
  assert.equal(parseDockerHost('https://docker.example:2376').secure, true);
  assert.equal(parseDockerHost('http://127.0.0.1:2375').ok, true);
  assert.equal(parseDockerHost('tcp://localhost:2375').ok, true);

  assert.deepEqual(parseDockerHost('http://docker.example:2375'), { ok: false, reason: 'insecure_docker_host' });
  assert.deepEqual(parseDockerHost('tcp://10.0.0.5:2375'), { ok: false, reason: 'insecure_docker_host' });
  assert.equal(parseDockerHost('ftp://docker.example').reason, 'invalid_docker_host');
  assert.equal(parseDockerHost('').reason, 'missing_docker_host');
  assert.equal(parseDockerHost('unix://relative.sock').reason, 'invalid_docker_host');
});
