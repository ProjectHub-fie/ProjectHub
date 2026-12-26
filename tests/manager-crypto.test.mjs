/**
 * Credential encryption and signed requests.
 *
 * The manager stores host credentials and signs restart requests. These tests
 * pin the properties that make those statements true: ciphertext round-trips,
 * tampering is detected, a signature covers the method, path and body, the
 * clock-skew window is enforced, and a nonce cannot be replayed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  createSecretBox,
  parseEncryptionKey,
  canonicalRequest,
  signRequest,
  signedHeaders,
  verifySignedRequest,
  createNonceCache,
  redactSecrets,
} = await import('../manager/lib/crypto.js');

const KEY = 'f'.repeat(64);

test('the encryption key accepts hex, base64 and a stable passphrase', () => {
  assert.equal(parseEncryptionKey(KEY).length, 32);
  const passphrase = parseEncryptionKey('a long operator passphrase');
  assert.equal(passphrase.length, 32);
  assert.deepEqual(parseEncryptionKey('a long operator passphrase'), passphrase);
  assert.throws(() => parseEncryptionKey(''));
});

test('credentials round-trip and are not stored in clear', () => {
  const box = createSecretBox(KEY);
  const secret = { signingSecret: 'node-signing-secret', dockerKey: '-----BEGIN PRIVATE KEY-----' };
  const sealed = box.seal(secret);

  assert.equal(typeof sealed, 'string');
  assert.equal(sealed.includes('node-signing-secret'), false);
  assert.equal(sealed.includes('BEGIN PRIVATE KEY'), false);
  assert.match(sealed, /^v1:/);
  assert.deepEqual(box.open(sealed), secret);
  assert.equal(box.open(null), null);
});

test('ciphertext tampering and the wrong key both fail closed', () => {
  const box = createSecretBox(KEY);
  const sealed = box.seal({ signingSecret: 'node-signing-secret' });
  const parts = sealed.split(':');
  const flipped = Buffer.from(parts[3], 'base64url');
  flipped[0] ^= 0xff;
  const tampered = [parts[0], parts[1], parts[2], flipped.toString('base64url')].join(':');

  assert.throws(() => box.open(tampered));
  assert.throws(() => createSecretBox('e'.repeat(64)).open(sealed));
});

test('a signature covers method, path, timestamp, nonce and body', () => {
  const secret = 'signing-secret-value';
  const base = { secret, method: 'POST', path: '/manager/restart', body: '{"botId":"primebot"}', timestamp: 1_000_000, nonce: 'abcd' };
  const { signature } = signRequest(base);

  assert.equal(signRequest(base).signature, signature);
  assert.notEqual(signRequest({ ...base, method: 'GET' }).signature, signature);
  assert.notEqual(signRequest({ ...base, path: '/manager/health' }).signature, signature);
  assert.notEqual(signRequest({ ...base, body: '{"botId":"otherbot"}' }).signature, signature);
  assert.match(canonicalRequest(base), /^POST\n\/manager\/restart\n1000000\nabcd\n[0-9a-f]{64}$/);
});

test('a signed request verifies once and never twice', () => {
  const secret = 'signing-secret-value';
  const now = 1_700_000_000_000;
  const headers = signedHeaders({
    secret,
    botId: 'primebot',
    nodeId: 'sn1',
    method: 'POST',
    path: '/manager/restart',
    body: { botId: 'primebot' },
    timestamp: now,
    nonce: 'nonce-1',
  });

  const cache = createNonceCache({ ttlMs: 60_000, now: () => now });
  const request = { secret, method: 'POST', path: '/manager/restart', body: { botId: 'primebot' }, headers, now, nonceCache: cache };

  assert.deepEqual(verifySignedRequest(request), { ok: true, reason: null });
  assert.deepEqual(verifySignedRequest(request), { ok: false, reason: 'replayed_nonce' });
});

test('missing, malformed, stale and forged signatures have distinct reasons', () => {
  const secret = 'signing-secret-value';
  const now = 1_700_000_000_000;
  const headers = signedHeaders({ secret, botId: 'primebot', nodeId: 'sn1', method: 'POST', path: '/r', body: '{}', timestamp: now, nonce: 'n2' });
  const base = { secret, method: 'POST', path: '/r', body: '{}', now };

  assert.equal(verifySignedRequest({ ...base, headers: {} }).reason, 'missing_headers');
  assert.equal(verifySignedRequest({ ...base, headers: { ...headers, 'x-manager-timestamp': 'not-a-number' } }).reason, 'malformed_timestamp');
  assert.equal(verifySignedRequest({ ...base, headers, now: now + 120_000 }).reason, 'stale_timestamp');
  assert.equal(verifySignedRequest({ ...base, headers: { ...headers, 'x-manager-signature': '0'.repeat(64) } }).reason, 'bad_signature');
  assert.equal(verifySignedRequest({ ...base, headers, body: '{"tampered":true}' }).reason, 'bad_signature');
});

test('secret redaction removes only known, long enough values', () => {
  const text = 'token abcdefghij and short x and key 1234567890';
  const redacted = redactSecrets(text, ['abcdefghij', 'x', '1234567890']);
  assert.equal(redacted, 'token [secret redacted] and short x and key [secret redacted]');
  assert.equal(redactSecrets('clean line', ['whatever']), 'clean line');
});
