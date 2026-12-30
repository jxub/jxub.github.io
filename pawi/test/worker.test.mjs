import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest, QUIZ_FILE, computeScore } from '../src/index.js';
import { clearAccessCache } from '../src/access.js';
import { ANSWER_KEY, TOTAL_QUESTIONS } from '../src/answer-key.js';

const TEAM = 'team.example.cloudflareaccess.com';
const AUD = 'aud-123';
const EMAIL = 'pjanarek5@gmail.com';

const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const jsonB64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

function makeKv() {
  const store = new Map();
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '', cursor } = {}) {
      const keys = [...store.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .map((name) => ({ name }));
      return { keys, list_complete: true, cursor: undefined };
    }
  };
}

function makeEnv(overrides = {}) {
  const assetCalls = [];
  return {
    PAWI_QUIZ_STATE: makeKv(),
    ASSETS: {
      calls: assetCalls,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        assetCalls.push(path);
        return new Response(`asset:${path}`, { status: 200 });
      }
    },
    TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ...overrides
  };
}

let privateKey;
let jwk;
let originalFetch;

test.before(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    },
    true,
    ['sign', 'verify']
  );
  privateKey = pair.privateKey;
  jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  jwk.kid = 'kid-1';
  jwk.alg = 'RS256';
  originalFetch = globalThis.fetch;
  clearAccessCache();
  globalThis.fetch = async (url) => {
    assert.equal(String(url), `https://${TEAM}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [jwk] }), {
      headers: { 'content-type': 'application/json' }
    });
  };
});

test.after(() => {
  globalThis.fetch = originalFetch;
});

async function tokenFor(email = EMAIL, overrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const claims = {
    iss: `https://${TEAM}`,
    aud: [AUD],
    email,
    iat: nowSec,
    exp: nowSec + 600,
    ...overrides
  };
  const input = `${jsonB64({ alg: 'RS256', kid: 'kid-1', typ: 'JWT' })}.${jsonB64(claims)}`;
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    new TextEncoder().encode(input)
  );
  return `${input}.${b64url(sig)}`;
}

test('unauthenticated requests are rejected', async () => {
  const env = makeEnv();
  const res = await handleRequest(new Request('https://pawi.jakubjanarek.com/api/state'), env);
  assert.equal(res.status, 401);
});

test('any valid Access JWT is accepted (Access policy decides who gets one)', async () => {
  const env = makeEnv();
  const token = await tokenFor('someone-else@example.com');
  const res = await handleRequest(
    new Request('https://pawi.jakubjanarek.com/api/state', {
      headers: { 'cf-access-jwt-assertion': token }
    }),
    env
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'null');
});

test('each allowed email has its own saved state', async () => {
  const env = makeEnv();
  const url = 'https://pawi.jakubjanarek.com/api/state';
  const headersA = { 'cf-access-jwt-assertion': await tokenFor(EMAIL) };
  const headersB = { 'cf-access-jwt-assertion': await tokenFor('second@example.com') };

  const stateA = { mode: 'instant', answers: { 1: 'a' }, blanks: {}, currentIndex: 0, finished: false, theme: 'dark' };
  const stateB = { mode: 'exam', answers: { 2: 'b' }, blanks: {}, currentIndex: 1, finished: false, theme: 'light' };

  let res = await handleRequest(new Request(url, { method: 'PUT', headers: headersA, body: JSON.stringify(stateA) }), env);
  assert.equal(res.status, 200);
  res = await handleRequest(new Request(url, { method: 'PUT', headers: headersB, body: JSON.stringify(stateB) }), env);
  assert.equal(res.status, 200);

  res = await handleRequest(new Request(url, { headers: headersA }), env);
  assert.deepEqual(await res.json(), stateA);
  res = await handleRequest(new Request(url, { headers: headersB }), env);
  assert.deepEqual(await res.json(), stateB);

  // Deleting one user's state leaves the other's intact.
  res = await handleRequest(new Request(url, { method: 'DELETE', headers: headersA }), env);
  assert.equal(res.status, 200);
  res = await handleRequest(new Request(url, { headers: headersA }), env);
  assert.equal(await res.text(), 'null');
  res = await handleRequest(new Request(url, { headers: headersB }), env);
  assert.deepEqual(await res.json(), stateB);
  assert.equal([...env.PAWI_QUIZ_STATE.store.keys()].some((key) => key.includes('progress:')), true);
});

test('authenticated state round-trip: GET null, PUT, GET, DELETE', async () => {
  const env = makeEnv();
  const headers = { 'cf-access-jwt-assertion': await tokenFor() };
  const url = 'https://pawi.jakubjanarek.com/api/state';

  let res = await handleRequest(new Request(url, { headers }), env);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'null');

  const state = { mode: 'instant', answers: { 1: 'c' }, blanks: {}, currentIndex: 1, finished: false, theme: 'dark' };
  res = await handleRequest(
    new Request(url, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(state) }),
    env
  );
  assert.equal(res.status, 200);

  res = await handleRequest(new Request(url, { headers }), env);
  assert.deepEqual(await res.json(), state);

  res = await handleRequest(new Request(url, { method: 'DELETE', headers }), env);
  assert.equal(res.status, 200);
  res = await handleRequest(new Request(url, { headers }), env);
  assert.equal(await res.text(), 'null');
});

test('PUT rejects invalid JSON and non-objects', async () => {
  const env = makeEnv();
  const headers = { 'cf-access-jwt-assertion': await tokenFor() };
  for (const body of ['not json', '[]', '42', 'null']) {
    const res = await handleRequest(
      new Request('https://pawi.jakubjanarek.com/api/state', { method: 'PUT', headers, body }),
      env
    );
    assert.equal(res.status, 400, body);
  }
});

test('root path serves the quiz HTML asset', async () => {
  const env = makeEnv();
  const headers = { 'cf-access-jwt-assertion': await tokenFor() };
  const res = await handleRequest(new Request('https://pawi.jakubjanarek.com/', { headers }), env);
  assert.equal(res.status, 200);
  assert.match(await res.text(), new RegExp(QUIZ_FILE));
});

test('localhost bypasses Access for local development', async () => {
  const env = makeEnv();
  const res = await handleRequest(new Request('http://localhost:8787/api/state'), env);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'null');
});

function examState(answers, finishedAt, mode = 'exam') {
  return {
    mode,
    reviewFilter: 'all',
    answers,
    blanks: {},
    currentIndex: 0,
    finished: true,
    finishedAt,
    theme: 'dark'
  };
}

async function putState(env, email, state) {
  const token = await tokenFor(email);
  return handleRequest(
    new Request('https://pawi.jakubjanarek.com/api/state', {
      method: 'PUT',
      headers: { 'cf-access-jwt-assertion': token, 'content-type': 'application/json' },
      body: JSON.stringify(state)
    }),
    env
  );
}

async function getLeaderboard(env, email = EMAIL) {
  const token = await tokenFor(email);
  const res = await handleRequest(
    new Request('https://pawi.jakubjanarek.com/api/leaderboard', {
      headers: { 'cf-access-jwt-assertion': token }
    }),
    env
  );
  assert.equal(res.status, 200);
  return (await res.json()).entries;
}

test('computeScore computes official score, blanks and partial flag', () => {
  const allCorrect = Object.fromEntries(Object.entries(ANSWER_KEY));
  assert.deepEqual(
    { ...computeScore(allCorrect), at: undefined },
    { correct: TOTAL_QUESTIONS, wrong: 0, blank: 0, total: TOTAL_QUESTIONS, score52: 5.2, score60: 6, partial: false, at: undefined }
  );

  const answers = { 1: 'b', 2: 'a' }; // 1 correct, 1 wrong, 50 blank
  const partial = computeScore(answers);
  assert.equal(partial.correct, 1);
  assert.equal(partial.wrong, 1);
  assert.equal(partial.blank, 50);
  assert.equal(partial.score52, 0.067);
  assert.equal(partial.partial, true);
});

test('leaderboard ranks best exam scores and marks partial attempts', async () => {
  const env = makeEnv();

  const allCorrect = Object.fromEntries(Object.entries(ANSWER_KEY));
  await putState(env, EMAIL, examState(allCorrect, '2026-12-30T10:00:00.000Z'));

  // Jakub: 10 correct, 2 wrong, 40 blank -> partial
  const jakubAnswers = {};
  const ids = Object.keys(ANSWER_KEY);
  ids.slice(0, 10).forEach((id) => { jakubAnswers[id] = ANSWER_KEY[id]; });
  jakubAnswers[ids[10]] = ANSWER_KEY[ids[10]] === 'a' ? 'b' : 'a';
  jakubAnswers[ids[11]] = ANSWER_KEY[ids[11]] === 'a' ? 'b' : 'a';
  await putState(env, 'jjanarek@gmail.com', examState(jakubAnswers, '2026-12-30T10:05:00.000Z'));

  // Grzegorz: 20 correct, 32 blank -> partial
  const grzegorzAnswers = {};
  ids.slice(0, 20).forEach((id) => { grzegorzAnswers[id] = ANSWER_KEY[id]; });
  await putState(env, 'gjanarek@mp.pl', examState(grzegorzAnswers, '2026-12-30T10:10:00.000Z'));

  const entries = await getLeaderboard(env, 'jjanarek@gmail.com');
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map((e) => e.name), ['Pawi', 'Grzegorz', 'Jakub']);
  assert.deepEqual(entries.map((e) => e.rank), [1, 2, 3]);

  const [pawi, grzegorz, jakub] = entries;
  assert.equal(pawi.score52, 5.2);
  assert.equal(pawi.blank, 0);
  assert.equal(pawi.partial, false);
  assert.equal(pawi.isMe, false);
  assert.equal(jakub.isMe, true);
  assert.equal(jakub.partial, true);
  assert.equal(jakub.blank, 40);
  assert.equal(grzegorz.partial, true);
  assert.equal(grzegorz.correct, 20);
  assert.equal(grzegorz.attempts, 1);
});

test('leaderboard counts attempts once per finishedAt, keeps best, ignores practice', async () => {
  const env = makeEnv();
  const ids = Object.keys(ANSWER_KEY);
  const tenAnswers = {};
  ids.slice(0, 10).forEach((id) => { tenAnswers[id] = ANSWER_KEY[id]; });

  await putState(env, EMAIL, examState(tenAnswers, '2026-12-30T10:00:00.000Z'));
  // Re-saving the same finished exam (review, etc.) does not add an attempt.
  await putState(env, EMAIL, examState(tenAnswers, '2026-12-30T10:00:00.000Z'));
  let entries = await getLeaderboard(env);
  assert.equal(entries[0].attempts, 1);

  // Practice mode finishes never count.
  await putState(env, EMAIL, examState(tenAnswers, '2026-12-30T10:01:00.000Z', 'instant'));
  entries = await getLeaderboard(env);
  assert.equal(entries[0].attempts, 1);

  // New attempt with a worse score: attempts increments, best stays.
  await putState(env, EMAIL, examState(ids.slice(0, 5).reduce((acc, id) => { acc[id] = ANSWER_KEY[id]; return acc; }, {}), '2026-12-30T10:02:00.000Z'));
  entries = await getLeaderboard(env);
  assert.equal(entries[0].attempts, 2);
  assert.equal(entries[0].correct, 10);

  // New attempt with a complete perfect score replaces the partial best.
  const allCorrect = Object.fromEntries(Object.entries(ANSWER_KEY));
  await putState(env, EMAIL, examState(allCorrect, '2026-12-30T10:03:00.000Z'));
  entries = await getLeaderboard(env);
  assert.equal(entries[0].attempts, 3);
  assert.equal(entries[0].partial, false);
  assert.equal(entries[0].score52, 5.2);

  // Resetting current progress keeps leaderboard history.
  await putState(env, EMAIL, examState(allCorrect, '2026-12-30T10:03:00.000Z'));
  const token = await tokenFor();
  const del = await handleRequest(
    new Request('https://pawi.jakubjanarek.com/api/state', {
      method: 'DELETE',
      headers: { 'cf-access-jwt-assertion': token }
    }),
    env
  );
  assert.equal(del.status, 200);
  entries = await getLeaderboard(env);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].score52, 5.2);
});
