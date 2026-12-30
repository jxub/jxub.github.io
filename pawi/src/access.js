// Verifies Cloudflare Access application JWTs (RS256) using the team's JWKS.

const CERT_CACHE_TTL_MS = 5 * 60 * 1000;
const certCache = new Map(); // teamDomain -> { keys: Map<kid, CryptoKey>, expiresAt }

export function clearAccessCache() {
  certCache.clear();
}

function base64UrlDecode(input) {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') +
    '='.repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJsonPart(part) {
  return JSON.parse(new TextDecoder().decode(base64UrlDecode(part)));
}

async function fetchSigningKeys(teamDomain, fetchImpl) {
  const res = await fetchImpl(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error('JWKS fetch failed: HTTP ' + res.status);
  const data = await res.json();
  const keys = new Map();
  for (const jwk of data.keys || []) {
    if (!jwk || !jwk.kid || jwk.kty !== 'RSA') continue;
    const key = await crypto.subtle.importKey(
      'jwk',
      {
        kty: jwk.kty,
        n: jwk.n,
        e: jwk.e,
        kid: jwk.kid,
        alg: jwk.alg || 'RS256',
        ext: true
      },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    keys.set(jwk.kid, key);
  }
  return keys;
}

async function getSigningKey(teamDomain, kid, fetchImpl, now) {
  let entry = certCache.get(teamDomain);
  if (entry && entry.expiresAt > now && !entry.keys.has(kid)) {
    // Unknown kid: the team may have rotated keys, refresh once.
    entry = null;
  }
  if (!entry || entry.expiresAt <= now) {
    const keys = await fetchSigningKeys(teamDomain, fetchImpl);
    entry = { keys, expiresAt: now + CERT_CACHE_TTL_MS };
    certCache.set(teamDomain, entry);
  }
  return entry.keys.get(kid) || null;
}

export async function verifyAccessJwt(token, { teamDomain, aud, now = Date.now(), fetchImpl = fetch }) {
  try {
    if (typeof token !== 'string' || !token) return { ok: false, reason: 'missing token' };
    const parts = token.split('.');
    if (parts.length !== 3) return { ok: false, reason: 'malformed token' };
    const [headerPart, payloadPart, signaturePart] = parts;

    const header = decodeJsonPart(headerPart);
    const payload = decodeJsonPart(payloadPart);
    if (header.alg !== 'RS256' || !header.kid) return { ok: false, reason: 'unsupported alg' };

    const key = await getSigningKey(teamDomain, header.kid, fetchImpl, now);
    if (!key) return { ok: false, reason: 'unknown signing key' };

    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      base64UrlDecode(signaturePart),
      new TextEncoder().encode(`${headerPart}.${payloadPart}`)
    );
    if (!valid) return { ok: false, reason: 'bad signature' };

    const nowSec = Math.floor(now / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
      return { ok: false, reason: 'expired' };
    }
    if (payload.iss !== `https://${teamDomain}`) return { ok: false, reason: 'bad issuer' };

    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud || !audiences.includes(aud)) return { ok: false, reason: 'bad audience' };

    if (typeof payload.email !== 'string' || !payload.email) {
      return { ok: false, reason: 'missing email claim' };
    }
    return { ok: true, claims: payload };
  } catch (e) {
    return { ok: false, reason: e && e.message ? e.message : 'invalid token' };
  }
}
