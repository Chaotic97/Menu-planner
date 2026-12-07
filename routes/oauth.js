// OAuth 2.1 authorization server for the Claude connector.
//
// Claude (claude.ai, Claude Desktop, any MCP client) discovers these endpoints
// from /.well-known metadata, registers itself (RFC 7591), sends the user to
// /oauth/authorize, and swaps the code for tokens at /oauth/token (PKCE S256).
// Approval reuses the normal PlateStack session: if you are not signed in, the
// page sends you through the app's login and back here.
//
// Mounted at the app root (not /api), so authMiddleware does not apply; every
// endpoint here checks what it needs itself.

const express = require('express');
const crypto = require('crypto');
const asyncHandler = require('../middleware/asyncHandler');
const { createRateLimit } = require('../middleware/rateLimit');
const { getDb } = require('../db/database');
const { isValidTimeZone } = require('../services/clock');
const store = require('../services/mcp/oauthStore');

const router = express.Router();
const form = express.urlencoded({ extended: false, limit: '20kb' });
const tokenRateLimit = createRateLimit({ windowMs: 15 * 60 * 1000, max: 60, message: 'Too many token requests.' });
const registerRateLimit = createRateLimit({ windowMs: 60 * 60 * 1000, max: 20, message: 'Too many registrations.' });

const SCOPE = 'platestack';

function baseUrl(req) {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ─── Discovery ──────────────────────────────────────────────────────────────

function protectedResourceMetadata(req, res) {
  const base = baseUrl(req);
  res.json({
    resource: `${base}/mcp`,
    authorization_servers: [base],
    bearer_methods_supported: ['header'],
    scopes_supported: [SCOPE],
    resource_name: 'PlateStack',
  });
}
router.get('/.well-known/oauth-protected-resource', protectedResourceMetadata);
router.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMetadata);

router.get('/.well-known/oauth-authorization-server', (req, res) => {
  const base = baseUrl(req);
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: [SCOPE],
  });
});

// ─── Dynamic client registration ────────────────────────────────────────────

router.post('/oauth/register', registerRateLimit, asyncHandler(async (req, res) => {
  try {
    const client = await store.registerClient(req.body || {});
    res.status(201).json(client);
  } catch (err) {
    if (err.oauthError) return res.status(400).json({ error: err.oauthError, error_description: err.message });
    throw err;
  }
}));

// ─── Authorization (the "Allow Claude?" page) ───────────────────────────────

/**
 * Check an authorize request. Problems with the client or redirect URI are
 * shown on the page (never redirected: the URI is not trusted yet). Other
 * problems go back to the client as ?error=.
 */
async function checkAuthorizeParams(p) {
  const client = await store.getClient(p.client_id);
  if (!client) return { fatal: 'This app is not registered with PlateStack. Remove the connector in Claude and add it again.' };
  if (!p.redirect_uri || !client.redirect_uris.includes(p.redirect_uri)) {
    return { fatal: 'The return address does not match what this app registered.' };
  }
  if (p.response_type !== 'code') return { client, redirectError: 'unsupported_response_type' };
  if (!p.code_challenge || p.code_challenge_method !== 'S256') {
    return { client, redirectError: 'invalid_request', description: 'PKCE with S256 is required' };
  }
  return { client };
}

function redirectWith(res, redirectUri, params) {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  res.redirect(302, url.toString());
}

function page(title, body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} · PlateStack</title>
<style>
@font-face{font-family:'Fraunces';src:url('/fonts/fraunces-latin-wght-normal.woff2') format('woff2');font-weight:100 900}
@font-face{font-family:'IBM Plex Sans';src:url('/fonts/ibm-plex-sans-latin-400-normal.woff2') format('woff2');font-weight:400}
@font-face{font-family:'IBM Plex Sans';src:url('/fonts/ibm-plex-sans-latin-600-normal.woff2') format('woff2');font-weight:600}
:root{--ink:#1b1a17;--on-ink:#fbfaf7;--bg:#f4f2ec;--surface:#fffefb;--text:#1b1a17;--muted:#6a665d;--border:#d9d5cb}
@media (prefers-color-scheme:dark){:root{--ink:#f1eee6;--on-ink:#1b1a17;--bg:#151412;--surface:#1d1c19;--text:#f1eee6;--muted:#a19c90;--border:#3a3833}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;background:var(--bg);color:var(--text);font:16px/1.5 'IBM Plex Sans',system-ui,sans-serif}
main{width:100%;max-width:420px;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:28px}
.brand{font:500 .7rem/1 ui-monospace,monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--muted);margin:0 0 14px}
h1{font-family:'Fraunces',Georgia,serif;font-weight:600;font-size:1.6rem;line-height:1.2;margin:0 0 12px}
p{margin:0 0 12px}.muted{color:var(--muted);font-size:.9rem}
ul{margin:0 0 20px;padding-left:20px}li{margin:4px 0}
.actions{display:flex;gap:10px;margin-top:20px}
button,.btn{flex:1;font:600 1rem 'IBM Plex Sans',system-ui,sans-serif;padding:12px 16px;border-radius:6px;border:1px solid var(--ink);cursor:pointer;text-align:center;text-decoration:none}
.primary{background:var(--ink);color:var(--on-ink)}.secondary{background:transparent;color:var(--text)}
code{font-size:.85em;word-break:break-all}
</style></head><body><main><p class="brand">PlateStack</p>${body}</main></body></html>`;
}

router.get('/oauth/authorize', asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const p = req.query;
  const check = await checkAuthorizeParams(p);
  if (check.fatal) return res.status(400).send(page('Cannot connect', `<h1>Cannot connect</h1><p>${esc(check.fatal)}</p>`));
  if (check.redirectError) {
    return redirectWith(res, p.redirect_uri, { error: check.redirectError, error_description: check.description, state: p.state });
  }

  // Not signed in: go through the app's own login (password or passkey), which
  // comes back here afterwards (see afterLogin() in public/js/pages/login.js).
  if (!req.session || !req.session.authenticated) {
    const back = JSON.stringify(req.originalUrl).replace(/</g, '\\u003c');
    return res.send(page('Sign in', `<h1>Sign in to PlateStack</h1>
<p>Sign in first, then you'll be asked to allow the connection.</p>
<div class="actions"><a class="btn primary" href="/app#/login">Sign in</a></div>
<script>try{sessionStorage.setItem('ps_after_login',${back})}catch(e){}
location.replace('/app#/login');</script>`));
  }

  const csrf = crypto.randomBytes(24).toString('base64url');
  req.session.oauthCsrf = csrf;
  const redirectHost = new URL(p.redirect_uri).host;
  const name = check.client.client_name || 'An app';
  const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method']
    .map(k => `<input type="hidden" name="${k}" value="${esc(p[k])}">`).join('');

  res.send(page('Allow access', `<h1>Allow ${esc(name)} to use PlateStack?</h1>
<p>It will be able to:</p>
<ul><li>read your dishes, menus, ingredients, tasks and service notes</li>
<li>create, change and delete them when you ask it to</li></ul>
<p class="muted">You will be returned to <code>${esc(redirectHost)}</code>.</p>
<form method="post" action="/oauth/authorize">${hidden}
<input type="hidden" name="csrf" value="${esc(csrf)}">
<input type="hidden" name="timezone" id="tz" value="">
<div class="actions">
<button type="submit" name="decision" value="deny" class="secondary">Deny</button>
<button type="submit" name="decision" value="allow" class="primary">Allow</button>
</div></form>
<script>try{document.getElementById('tz').value=Intl.DateTimeFormat().resolvedOptions().timeZone||''}catch(e){}</script>`));
}));

router.post('/oauth/authorize', form, asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const p = req.body || {};
  if (!req.session || !req.session.authenticated) {
    return res.status(401).send(page('Signed out', '<h1>You are signed out</h1><p>Start connecting again from Claude.</p>'));
  }
  const expected = req.session.oauthCsrf;
  delete req.session.oauthCsrf;
  if (!expected || typeof p.csrf !== 'string' || p.csrf !== expected) {
    return res.status(400).send(page('Expired', '<h1>This page expired</h1><p>Start connecting again from Claude.</p>'));
  }

  const check = await checkAuthorizeParams({ ...p, response_type: 'code' });
  if (check.fatal) return res.status(400).send(page('Cannot connect', `<h1>Cannot connect</h1><p>${esc(check.fatal)}</p>`));
  if (check.redirectError) {
    return redirectWith(res, p.redirect_uri, { error: check.redirectError, error_description: check.description, state: p.state });
  }
  if (p.decision !== 'allow') {
    return redirectWith(res, p.redirect_uri, { error: 'access_denied', state: p.state });
  }

  // No browser sends X-Client-Date on connector calls, so remember the
  // kitchen's timezone for "today" (see routes/mcp.js).
  if (isValidTimeZone(p.timezone)) {
    const db = await getDb();
    await db.prepare(
      "INSERT INTO settings (key, value) VALUES ('kitchen_timezone', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"
    ).run(p.timezone);
  }

  const code = store.createAuthCode({
    clientId: check.client.client_id,
    redirectUri: p.redirect_uri,
    codeChallenge: p.code_challenge,
  });
  redirectWith(res, p.redirect_uri, { code, state: p.state, iss: baseUrl(req) });
}));

// ─── Token endpoint ─────────────────────────────────────────────────────────

/** Client credentials from HTTP Basic or the form body. */
function clientCredentials(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Basic ')) {
    const [id, secret] = Buffer.from(auth.slice(6), 'base64').toString().split(':');
    return { clientId: decodeURIComponent(id || ''), clientSecret: decodeURIComponent(secret || '') };
  }
  return { clientId: req.body.client_id, clientSecret: req.body.client_secret };
}

const tokenError = (res, status, error, description) =>
  res.status(status).json({ error, ...(description ? { error_description: description } : {}) });

router.post('/oauth/token', tokenRateLimit, form, asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  req.body = req.body || {};
  const { clientId, clientSecret } = clientCredentials(req);
  const client = await store.getClient(clientId);
  if (!client || !store.clientSecretMatches(client, clientSecret)) {
    return tokenError(res, 401, 'invalid_client');
  }

  const grant = req.body.grant_type;
  if (grant === 'authorization_code') {
    const entry = store.consumeAuthCode(req.body.code);
    if (!entry || entry.clientId !== client.client_id) return tokenError(res, 400, 'invalid_grant', 'Code is invalid or expired');
    if (req.body.redirect_uri && req.body.redirect_uri !== entry.redirectUri) {
      return tokenError(res, 400, 'invalid_grant', 'redirect_uri does not match');
    }
    if (!store.pkceMatches(req.body.code_verifier, entry.codeChallenge)) {
      return tokenError(res, 400, 'invalid_grant', 'PKCE verification failed');
    }
    return res.json({ ...(await store.issueTokens(client.client_id)), scope: SCOPE });
  }

  if (grant === 'refresh_token') {
    const tokens = await store.refreshTokens(req.body.refresh_token, client.client_id);
    if (!tokens) return tokenError(res, 400, 'invalid_grant', 'Refresh token is invalid or expired');
    return res.json({ ...tokens, scope: SCOPE });
  }

  return tokenError(res, 400, 'unsupported_grant_type');
}));

router.post('/oauth/revoke', tokenRateLimit, form, asyncHandler(async (req, res) => {
  req.body = req.body || {};
  const { clientId, clientSecret } = clientCredentials(req);
  const client = await store.getClient(clientId);
  if (!client || !store.clientSecretMatches(client, clientSecret)) return tokenError(res, 401, 'invalid_client');
  await store.revokeToken(req.body.token, client.client_id);
  res.status(200).end(); // RFC 7009: success even for unknown tokens
}));

module.exports = router;
module.exports.baseUrl = baseUrl;
