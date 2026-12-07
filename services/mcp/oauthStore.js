// OAuth 2.1 storage for the Claude connector (/mcp).
//
// PlateStack is single-user, so there are no user ids: a token means "the
// owner of this PlateStack approved this client". Clients come from dynamic
// client registration (RFC 7591). Tokens are random strings; only their
// SHA-256 is stored. Authorization codes live in memory for a few minutes:
// a restart mid-sign-in just means signing in again.

const crypto = require('crypto');
const { getDb } = require('../../db/database');

const ACCESS_TOKEN_TTL_S = 60 * 60;              // 1 hour
const REFRESH_TOKEN_TTL_S = 60 * 24 * 60 * 60;   // 60 days
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;          // 5 minutes
const MAX_PENDING_CODES = 100;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const randomToken = (prefix) => prefix + crypto.randomBytes(32).toString('base64url');

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

// ─── Clients ────────────────────────────────────────────────────────────────

/**
 * Validate redirect URIs: https anywhere, http only for loopback (desktop
 * clients). No fragments. Returns an error string or null.
 */
function checkRedirectUris(uris) {
  if (!Array.isArray(uris) || !uris.length || uris.length > 10) return 'redirect_uris must be a non-empty array';
  for (const u of uris) {
    let url;
    try { url = new URL(u); } catch { return `Invalid redirect URI: ${u}`; }
    if (url.hash) return 'redirect URIs must not contain a fragment';
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
      return 'redirect URIs must use https (or http on localhost)';
    }
  }
  return null;
}

async function registerClient({ client_name, redirect_uris, token_endpoint_auth_method }) {
  const method = token_endpoint_auth_method || 'none';
  if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
    throw Object.assign(new Error('Unsupported token_endpoint_auth_method'), { oauthError: 'invalid_client_metadata' });
  }
  const uriError = checkRedirectUris(redirect_uris);
  if (uriError) throw Object.assign(new Error(uriError), { oauthError: 'invalid_redirect_uri' });

  const clientId = 'psc_' + crypto.randomBytes(16).toString('hex');
  const clientSecret = method === 'none' ? null : randomToken('pss_');
  const name = typeof client_name === 'string' ? client_name.slice(0, 100) : '';

  const db = await getDb();
  await db.prepare(
    'INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris) VALUES (?, ?, ?, ?)'
  ).run(clientId, clientSecret ? sha256(clientSecret) : null, name, JSON.stringify(redirect_uris));

  return {
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: method,
  };
}

async function getClient(clientId) {
  if (typeof clientId !== 'string' || !clientId) return null;
  const db = await getDb();
  const row = await db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(clientId);
  if (!row) return null;
  return { ...row, redirect_uris: JSON.parse(row.redirect_uris || '[]') };
}

/** Check a client's secret, if it was registered with one. */
function clientSecretMatches(client, secret) {
  if (!client.client_secret_hash) return true; // public client (PKCE only)
  return typeof secret === 'string' && safeEqual(sha256(secret), client.client_secret_hash);
}

// ─── Authorization codes (in memory) ────────────────────────────────────────

const codes = new Map(); // code -> { clientId, redirectUri, codeChallenge, expiresAt }

function sweepCodes() {
  const now = Date.now();
  for (const [code, entry] of codes) if (entry.expiresAt <= now) codes.delete(code);
}

function createAuthCode({ clientId, redirectUri, codeChallenge }) {
  sweepCodes();
  if (codes.size >= MAX_PENDING_CODES) codes.delete(codes.keys().next().value);
  const code = randomToken('psa_');
  codes.set(code, { clientId, redirectUri, codeChallenge, expiresAt: Date.now() + AUTH_CODE_TTL_MS });
  return code;
}

/** Single use: the code is gone after this call whether or not it checks out. */
function consumeAuthCode(code) {
  if (typeof code !== 'string') return null;
  const entry = codes.get(code);
  codes.delete(code);
  if (!entry || entry.expiresAt <= Date.now()) return null;
  return entry;
}

/** PKCE S256: base64url(sha256(verifier)) must equal the challenge. */
function pkceMatches(verifier, challenge) {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
  return safeEqual(computed, challenge);
}

// ─── Tokens ─────────────────────────────────────────────────────────────────

async function issueTokens(clientId) {
  const db = await getDb();
  const accessToken = randomToken('psk_');
  const refreshToken = randomToken('psr_');
  await db.transaction(async (tx) => {
    await tx.prepare(
      "INSERT INTO oauth_tokens (client_id, token_hash, kind, expires_at) VALUES (?, ?, 'access', NOW() + make_interval(secs => ?))"
    ).run(clientId, sha256(accessToken), ACCESS_TOKEN_TTL_S);
    await tx.prepare(
      "INSERT INTO oauth_tokens (client_id, token_hash, kind, expires_at) VALUES (?, ?, 'refresh', NOW() + make_interval(secs => ?))"
    ).run(clientId, sha256(refreshToken), REFRESH_TOKEN_TTL_S);
  });
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_S,
    refresh_token: refreshToken,
  };
}

/** The client id an unexpired access token belongs to, or null. */
async function verifyAccessToken(token) {
  if (typeof token !== 'string' || !token.startsWith('psk_')) return null;
  const db = await getDb();
  const row = await db.prepare(
    "SELECT client_id FROM oauth_tokens WHERE token_hash = ? AND kind = 'access' AND expires_at > NOW()"
  ).get(sha256(token));
  return row ? row.client_id : null;
}

/** Rotate: the refresh token is used up and a fresh pair is issued. */
async function refreshTokens(refreshToken, clientId) {
  if (typeof refreshToken !== 'string') return null;
  const db = await getDb();
  const result = await db.prepare(
    "DELETE FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh' AND client_id = ? AND expires_at > NOW()"
  ).run(sha256(refreshToken), clientId);
  if (result.changes === 0) return null;
  return issueTokens(clientId);
}

/** A client can revoke only its own tokens. */
async function revokeToken(token, clientId) {
  if (typeof token !== 'string') return;
  const db = await getDb();
  await db.prepare('DELETE FROM oauth_tokens WHERE token_hash = ? AND client_id = ?').run(sha256(token), clientId);
}

async function purgeExpiredTokens() {
  const db = await getDb();
  await db.prepare('DELETE FROM oauth_tokens WHERE expires_at <= NOW()').run();
}

module.exports = {
  registerClient,
  getClient,
  clientSecretMatches,
  createAuthCode,
  consumeAuthCode,
  pkceMatches,
  issueTokens,
  verifyAccessToken,
  refreshTokens,
  revokeToken,
  purgeExpiredTokens,
  checkRedirectUris,
  ACCESS_TOKEN_TTL_S,
};
