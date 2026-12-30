import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyAccessJwt, clearAccessCache } from '../src/access.js';

const TEAM = 'team.example.cloudflareaccess.com';
const AUD = 'aud-123';

const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const jsonB64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

async function makeKey() {
  return crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    },
    true,
    ['sign', 'verify']
  );
}

async function makeJwt(privateKey, kid, claims, headerExtra = {}) {
  const input = `${jsonB64({ alg: 'RS256', kid, typ: 'JWT', ...headerExtra })}.${jsonB64(claims)}`;
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    new TextEncoder().encode(input)
  );
  return `${input}.${b64url(sig)}`;
}

function baseClaims(overrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    iss: `https://${TEAM}`,
    aud: [AUD],
    email: 'pawi@example.com',
    iat: nowSec,
    exp: nowSec + 600,
    ...overrides
  };
}

async function setup() {
  clearAccessCache();
  const { privateKey, publicKey } = await makeKey();
  const jwk = await crypto.subtle.exportKey('jwk', publicKey);
  jwk.kid = 'kid-1';
  jwk.alg = 'RS256';
  let fetchCount = 0;
  const fetchImpl = async (url) => {
    assert.equal(url, `https://${TEAM}/cdn-cgi/access/certs`);
    fetchCount++;
    return new Response(JSON.stringify({ keys: [jwk] }), {
      headers: { 'content-type': 'application/json' }
    });
  };
  return { privateKey, fetchImpl, getFetchCount: () => fetchCount };
}

test('accepts a valid Access JWT', async () => {
  const { privateKey, fetchImpl } = await setup();
  const token = await makeJwt(privateKey, 'kid-1', baseClaims());
  const result = await verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD, fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.claims.email, 'pawi@example.com');
});

test('rejects an expired token', async () => {
  const { privateKey, fetchImpl } = await setup();
  const nowSec = Math.floor(Date.now() / 1000);
  const token = await makeJwt(privateKey, 'kid-1', baseClaims({ exp: nowSec - 1 }));
  const result = await verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD, fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'expired');
});

test('rejects a token for another audience', async () => {
  const { privateKey, fetchImpl } = await setup();
  const token = await makeJwt(privateKey, 'kid-1', baseClaims({ aud: ['other-aud'] }));
  const result = await verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD, fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'bad audience');
});

test('rejects a token from another issuer', async () => {
  const { privateKey, fetchImpl } = await setup();
  const token = await makeJwt(privateKey, 'kid-1', baseClaims({ iss: 'https://evil.example' }));
  const result = await verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD, fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'bad issuer');
});

test('rejects a tampered token', async () => {
  const { privateKey, fetchImpl } = await setup();
  const token = await makeJwt(privateKey, 'kid-1', baseClaims());
  const [h, , s] = token.split('.');
  const tamperedPayload = jsonB64(baseClaims({ email: 'attacker@example.com' }));
  const result = await verifyAccessJwt(`${h}.${tamperedPayload}.${s}`, {
    teamDomain: TEAM,
    aud: AUD,
    fetchImpl
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'bad signature');
});

test('caches the team JWKS across verifications', async () => {
  const { privateKey, fetchImpl, getFetchCount } = await setup();
  const first = await makeJwt(privateKey, 'kid-1', baseClaims());
  const second = await makeJwt(privateKey, 'kid-1', baseClaims());
  await verifyAccessJwt(first, { teamDomain: TEAM, aud: AUD, fetchImpl });
  await verifyAccessJwt(second, { teamDomain: TEAM, aud: AUD, fetchImpl });
  assert.equal(getFetchCount(), 1);
});
