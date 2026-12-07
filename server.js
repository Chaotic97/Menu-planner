const express = require('express');
const cors = require('cors');
const session = require('express-session');
const FileStore = require('session-file-store')(session);
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { getDb } = require('./db/database');
const authMiddleware = require('./middleware/auth');

const app = express();
const PORT = process.env.PORT || 3000;

// Trust nginx reverse proxy — allows Express to see the real HTTPS connection
app.set('trust proxy', 1);

// Ensure uploads directory exists
const uploadsDir = process.env.UPLOADS_PATH || path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Ensure sessions directory exists
const sessionsDir = process.env.SESSIONS_PATH || path.join(__dirname, 'sessions');
if (!fs.existsSync(sessionsDir)) {
  fs.mkdirSync(sessionsDir, { recursive: true });
}

// Middleware
app.use(cors({
  origin: process.env.APP_URL || 'http://localhost:3000',
  credentials: true,
}));
app.use(express.json({ limit: '1mb' }));

// Derive a stable session secret: env var > file > generate-and-persist
function getSessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const secretPath = path.join(sessionsDir, '.secret');
  try {
    return fs.readFileSync(secretPath, 'utf8').trim();
  } catch {
    const secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretPath, secret, { mode: 0o600 });
    return secret;
  }
}

// Session middleware — persists to disk so logins survive server restarts
const sessionMiddleware = session({
  store: new FileStore({
    path: sessionsDir,
    ttl: 7 * 24 * 60 * 60, // 7 days in seconds
    retries: 1,
    logFn: () => {}, // silence verbose logging
  }),
  secret: getSessionSecret(),
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days in ms
  },
});
app.use(sessionMiddleware);

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});

// Kitchen-local date for this request (see services/clock.js)
app.use(require('./services/clock').clientDateMiddleware);

// Auth middleware (blocks unauthenticated API requests)
app.use(authMiddleware);

// Landing page — unauthenticated visitors see the splash page
app.get('/', (req, res, next) => {
  if (req.session && req.session.authenticated) {
    return next(); // Authenticated users fall through to static serving
  }
  res.sendFile(path.join(__dirname, 'public', 'landing.html'));
});

// App entry point — /app always serves the SPA shell
app.get('/app', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Contact form endpoint (public, rate-limited)
const { createRateLimit } = require('./middleware/rateLimit');
const { sendContactEmail } = require('./services/emailService');
const contactLimiter = createRateLimit({ windowMs: 15 * 60 * 1000, max: 5, message: 'Too many submissions. Please try again later.' });

app.post('/api/contact', contactLimiter, async (req, res) => {
  const { name, email, message } = req.body || {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Name is required.' });
  }
  if (!email || typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    return res.status(400).json({ error: 'Valid email is required.' });
  }
  try {
    await sendContactEmail({
      name: name.trim(),
      email: email.trim(),
      message: message ? String(message).trim().slice(0, 2000) : '',
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('Contact form error:', err.message);
    res.status(500).json({ error: 'Could not send message. Please try again later.' });
  }
});

app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(uploadsDir));
app.use('/js/lib/simplewebauthn-browser', express.static(
  path.join(__dirname, 'node_modules/@simplewebauthn/browser/esm')
));

// Create HTTP server for both Express and WebSocket
const server = http.createServer(app);

// WebSocket setup
const { WebSocketServer } = require('ws');

const clients = new Map(); // clientId -> ws

function broadcast(type, payload, excludeClientId) {
  const message = JSON.stringify({ type, payload });
  for (const [cid, ws] of clients) {
    if (cid !== excludeClientId && ws.readyState === 1) {
      ws.send(message);
    }
  }
}

// The sync channel carries the same data as the authenticated API, so the
// upgrade request must present a logged-in session cookie. (Previously any
// client that could reach the server received every broadcast.)
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  sessionMiddleware(req, {}, () => {
    if (!req.session || !req.session.authenticated) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
});

const MAX_WS_CLIENTS = 100;

wss.on('connection', (ws) => {
  // Reject connections beyond the limit to prevent resource exhaustion
  if (clients.size >= MAX_WS_CLIENTS) {
    ws.close(1013, 'Too many connections');
    return;
  }

  let clientId = null;

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data);
      if (msg.type === 'identify' && msg.clientId) {
        clientId = msg.clientId;
        clients.set(clientId, ws);
      }
    } catch {}
  });

  ws.on('close', () => {
    if (clientId) clients.delete(clientId);
  });

  ws.on('error', () => {
    if (clientId) clients.delete(clientId);
  });
});

// Initialize database then start server
async function start() {
  await getDb();
  console.log('Database ready.');

  // Make broadcast available to all route handlers via req.broadcast
  app.use((req, res, next) => {
    req.broadcast = broadcast;
    next();
  });

  // Routes
  app.use('/api/auth', require('./routes/auth'));
  app.use('/api/dishes', require('./routes/dishes'));
  app.use('/api/ingredients', require('./routes/ingredients'));
  app.use('/api/menus', require('./routes/menus'));
  app.use('/api/todos', require('./routes/todos'));
  app.use('/api/today', require('./routes/today'));
  app.use('/api/service-notes', require('./routes/serviceNotes'));
  app.use('/api/notifications', require('./routes/notifications'));
  app.use('/api/settings', require('./routes/settings'));
  app.use('/api/calendar', require('./routes/calendar'));
  app.use('/api/orders', require('./routes/orders'));

  // Claude connector: OAuth sign-in + MCP endpoint (both check their own auth)
  app.use(require('./routes/oauth'));
  app.use(require('./routes/mcp'));

  // Daily: expired connector tokens and undo snapshots older than 24 hours
  const { purgeExpiredTokens } = require('./services/mcp/oauthStore');
  const { cleanupOldSnapshots } = require('./services/mcp/history');
  const purge = () => {
    purgeExpiredTokens().catch(err => console.error('Token purge failed:', err.message));
    cleanupOldSnapshots().catch(err => console.error('Undo history purge failed:', err.message));
  };
  purge();
  setInterval(purge, 24 * 60 * 60 * 1000).unref();

  // Global error handler — catches unhandled errors from async routes
  app.use((err, req, res, _next) => {
    if (res.headersSent) return;
    // PostgreSQL is strict where SQLite was lenient: a non-numeric id in the
    // URL or a reference to a missing row is a bad request, not a server fault.
    if (err.code === '22P02') return res.status(400).json({ error: 'Invalid value in request' });
    if (err.code === '23503') return res.status(400).json({ error: 'Referenced record does not exist' });
    console.error('Unhandled route error:', err);
    res.status(err.status || 500).json({
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  });

  server.listen(PORT, () => {
    console.log(`Menu Planner running at http://localhost:${PORT}`);
  });
}

start().catch(err => {
  console.error('Failed to start:', err);
  process.exit(1);
});
