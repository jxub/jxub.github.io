import { verifyAccessJwt } from './access.js';
import { ANSWER_KEY, TOTAL_QUESTIONS, POINTS_CORRECT, POINTS_WRONG, MAX_SCORE } from './answer-key.js';

export const QUIZ_FILE = 'quiz_interactivo_examen_2026_1_teor_a_neuroanatom_a.html';
const STATE_KEY_PREFIX = 'progress:';
const LEADERBOARD_KEY_PREFIX = 'leaderboard:';
const MAX_STATE_BYTES = 128 * 1024;
const VALID_OPTIONS = new Set(['a', 'b', 'c', 'd', 'e']);

const DISPLAY_NAMES = {
  'pjanarek5@gmail.com': 'Pawi',
  'jjanarek@gmail.com': 'Jakub',
  'gjanarek@mp.pl': 'Grzegorz'
};

function displayName(email) {
  return DISPLAY_NAMES[email] || email.split('@')[0] || 'Anónimo';
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders
    }
  });
}

function isLocalHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function stateKey(email) {
  return STATE_KEY_PREFIX + email.trim().toLowerCase();
}

function leaderboardKey(email) {
  return LEADERBOARD_KEY_PREFIX + email.trim().toLowerCase();
}

export function computeScore(answers) {
  const safeAnswers = answers && typeof answers === 'object' && !Array.isArray(answers) ? answers : {};
  let correct = 0;
  let wrong = 0;
  for (const [id, expected] of Object.entries(ANSWER_KEY)) {
    const given = safeAnswers[id];
    if (typeof given !== 'string' || !VALID_OPTIONS.has(given)) continue;
    if (given === expected) correct++;
    else wrong++;
  }
  const blank = TOTAL_QUESTIONS - correct - wrong;
  const rawScore52 = correct * POINTS_CORRECT - wrong * POINTS_WRONG;
  const score52 = Number(rawScore52.toFixed(3));
  const score60 = Number(((rawScore52 / MAX_SCORE) * 6).toFixed(3));
  return {
    correct,
    wrong,
    blank,
    total: TOTAL_QUESTIONS,
    score52,
    score60,
    partial: blank > 0
  };
}

async function authorize(request, env, url) {
  if (isLocalHost(url.hostname)) return { ok: true, email: 'local@dev' };

  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token) return { ok: false, response: json({ error: 'Unauthorized' }, 401) };

  const result = await verifyAccessJwt(token, {
    teamDomain: env.TEAM_DOMAIN,
    aud: env.ACCESS_AUD
  });
  if (!result.ok) {
    return { ok: false, response: json({ error: 'Unauthorized' }, 401) };
  }

  const email = result.claims.email.trim().toLowerCase();
  return { ok: true, email };
}

async function recordLeaderboardAttempt(env, email, state, at) {
  const key = leaderboardKey(email);
  const score = computeScore(state.answers);

  let record = null;
  try {
    const raw = await env.PAWI_QUIZ_STATE.get(key);
    if (raw) record = JSON.parse(raw);
  } catch {
    record = null;
  }

  const previousBest = record && record.best ? record.best : null;
  const isBetter =
    !previousBest ||
    score.score52 > previousBest.score52 ||
    (score.score52 === previousBest.score52 && score.blank < previousBest.blank);
  const best = isBetter ? { ...score, at } : previousBest;
  const attempts = (record && Number.isInteger(record.attempts) ? record.attempts : 0) + 1;

  await env.PAWI_QUIZ_STATE.put(key, JSON.stringify({ best, attempts, lastAt: at }));
}

async function handleState(request, env, email) {
  const method = request.method.toUpperCase();
  const key = stateKey(email);

  if (method === 'GET') {
    const raw = await env.PAWI_QUIZ_STATE.get(key);
    return new Response(raw === null || raw === undefined ? 'null' : raw, {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store'
      }
    });
  }

  if (method === 'PUT') {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_STATE_BYTES) {
      return json({ error: 'Payload too large' }, 413);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return json({ error: 'Invalid JSON' }, 400);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return json({ error: 'Invalid JSON' }, 400);
    }

    const previousRaw = await env.PAWI_QUIZ_STATE.get(key);
    await env.PAWI_QUIZ_STATE.put(key, JSON.stringify(parsed));

    const isFinishedExam =
      parsed.finished === true &&
      parsed.mode === 'exam' &&
      typeof parsed.finishedAt === 'string' &&
      parsed.finishedAt.length > 0;
    if (isFinishedExam) {
      let previous = null;
      try {
        previous = previousRaw ? JSON.parse(previousRaw) : null;
      } catch {
        previous = null;
      }
      const previousFinishedAt =
        previous && typeof previous.finishedAt === 'string' ? previous.finishedAt : null;
      if (previousFinishedAt !== parsed.finishedAt) {
        await recordLeaderboardAttempt(env, email, parsed, new Date().toISOString());
      }
    }

    return json({ ok: true });
  }

  if (method === 'DELETE') {
    await env.PAWI_QUIZ_STATE.delete(key);
    return json({ ok: true });
  }

  return json({ error: 'Method not allowed' }, 405, { allow: 'GET, PUT, DELETE' });
}

async function handleLeaderboard(request, env, email) {
  const method = request.method.toUpperCase();
  if (method !== 'GET') {
    return json({ error: 'Method not allowed' }, 405, { allow: 'GET' });
  }

  const entries = [];
  let cursor;
  do {
    const page = await env.PAWI_QUIZ_STATE.list({ prefix: LEADERBOARD_KEY_PREFIX, cursor });
    for (const { name } of page.keys || []) {
      const raw = await env.PAWI_QUIZ_STATE.get(name);
      if (!raw) continue;
      let record;
      try {
        record = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!record || !record.best) continue;
      const userEmail = name.slice(LEADERBOARD_KEY_PREFIX.length).toLowerCase();
      const best = record.best;
      entries.push({
        name: displayName(userEmail),
        isMe: userEmail === email,
        score52: best.score52,
        score60: best.score60,
        correct: best.correct,
        wrong: best.wrong,
        blank: best.blank,
        total: best.total || TOTAL_QUESTIONS,
        partial: Boolean(best.partial ?? best.blank > 0),
        attempts: record.attempts || 1,
        lastAt: record.lastAt || best.at || null
      });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  entries.sort(
    (a, b) =>
      b.score52 - a.score52 ||
      a.blank - b.blank ||
      a.name.localeCompare(b.name, 'es')
  );
  entries.forEach((entry, index) => {
    entry.rank = index + 1;
  });

  return json({ entries });
}

export async function handleRequest(request, env) {
  const url = new URL(request.url);

  const auth = await authorize(request, env, url);
  if (!auth.ok) return auth.response;

  if (url.pathname === '/api/state') return handleState(request, env, auth.email);
  if (url.pathname === '/api/leaderboard') return handleLeaderboard(request, env, auth.email);

  if (url.pathname === '/') {
    const rewritten = new Request(new URL(`/${QUIZ_FILE}`, url), request);
    return env.ASSETS.fetch(rewritten);
  }

  return env.ASSETS.fetch(request);
}

export default { fetch: handleRequest };
