// POST /mcp — the Claude connector endpoint (MCP Streamable HTTP, stateless).
//
// Each request gets a fresh MCP server and transport; nothing is kept between
// calls, which suits a single small VM. Access needs an OAuth bearer token
// from routes/oauth.js. Without one, the 401 points the client at the
// protected-resource metadata so it can start the sign-in flow.

const express = require('express');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const asyncHandler = require('../middleware/asyncHandler');
const { createRateLimit } = require('../middleware/rateLimit');
const { getDb } = require('../db/database');
const { clockInTimeZone, runWithClock } = require('../services/clock');
const { verifyAccessToken } = require('../services/mcp/oauthStore');
const { createMcpServer } = require('../services/mcp/mcpServer');
const { baseUrl } = require('./oauth');

const router = express.Router();
const mcpRateLimit = createRateLimit({ windowMs: 60 * 1000, max: 120, message: 'Too many requests.' });

function unauthorized(req, res, description) {
  const metadata = `${baseUrl(req)}/.well-known/oauth-protected-resource/mcp`;
  res.setHeader('WWW-Authenticate',
    `Bearer resource_metadata="${metadata}"${description ? `, error="invalid_token", error_description="${description}"` : ''}`);
  res.status(401).json({ error: description || 'Authentication required' });
}

async function requireBearer(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return unauthorized(req, res);
  const clientId = await verifyAccessToken(header.slice(7).trim());
  if (!clientId) return unauthorized(req, res, 'The access token is invalid or expired');
  req.oauthClientId = clientId;
  next();
}

/** The kitchen's clock for "today", from the timezone saved at sign-in. */
async function kitchenClock() {
  const db = await getDb();
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'kitchen_timezone'").get();
  return clockInTimeZone(row && row.value);
}

router.post('/mcp', mcpRateLimit, asyncHandler(requireBearer), asyncHandler(async (req, res) => {
  const broadcast = (type, payload) => req.broadcast && req.broadcast(type, payload);
  const server = createMcpServer({ broadcast });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });

  const clock = await kitchenClock();
  await server.connect(transport);
  await runWithClock(clock, () => transport.handleRequest(req, res, req.body));
}));

// Stateless server: no SSE stream to open and no session to end.
const methodNotAllowed = (req, res) => {
  res.setHeader('Allow', 'POST');
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
};
router.get('/mcp', methodNotAllowed);
router.delete('/mcp', methodNotAllowed);

module.exports = router;
