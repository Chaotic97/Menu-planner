'use strict';

// Claude connector: OAuth sign-in (routes/oauth.js) and the MCP endpoint (routes/mcp.js).

jest.mock('../../middleware/rateLimit', () => ({
  createRateLimit: () => (_req, _res, next) => next(),
}));

const crypto = require('crypto');
const request = require('supertest');
const { createTestApp } = require('../helpers/setupTestApp');
const { loginAgent } = require('../helpers/auth');
const { clockInTimeZone } = require('../../services/clock');

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

let app, db, broadcasts, cleanup, agent;

beforeAll(async () => {
  const ctx = await createTestApp();
  ({ app, db, broadcasts, cleanup } = ctx);
  agent = await loginAgent(app);
});

afterAll(() => cleanup());

// ─── Helpers ────────────────────────────────────────────────────────────────

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function registerClient(body = {}) {
  const res = await request(app).post('/oauth/register')
    .send({ client_name: 'Claude', redirect_uris: [REDIRECT], ...body })
    .expect(201);
  return res.body;
}

function authorizeQuery(clientId, challenge, extra = {}) {
  return new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT,
    code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', ...extra,
  }).toString();
}

/** Approve on the consent page as the signed-in user; returns the redirect URL. */
async function approve(clientId, challenge, { decision = 'allow', timezone = 'America/New_York' } = {}) {
  const page = await agent.get(`/oauth/authorize?${authorizeQuery(clientId, challenge)}`).expect(200);
  const csrf = page.text.match(/name="csrf" value="([^"]+)"/)[1];
  const res = await agent.post('/oauth/authorize').type('form').send({
    client_id: clientId, redirect_uri: REDIRECT, state: 'xyz',
    code_challenge: challenge, code_challenge_method: 'S256',
    csrf, timezone, decision,
  }).expect(302);
  return new URL(res.headers.location);
}

async function connect() {
  const client = await registerClient();
  const { verifier, challenge } = pkcePair();
  const back = await approve(client.client_id, challenge);
  const tokens = await request(app).post('/oauth/token').type('form').send({
    grant_type: 'authorization_code', code: back.searchParams.get('code'),
    redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier,
  }).expect(200);
  return { client, tokens: tokens.body };
}

let rpcId = 0;
async function rpc(token, method, params = {}) {
  const res = await request(app).post('/mcp')
    .set('Authorization', `Bearer ${token}`)
    .set('Accept', 'application/json, text/event-stream')
    .send({ jsonrpc: '2.0', id: ++rpcId, method, params })
    .expect(200);
  return res.body;
}

const callTool = async (token, name, args) => (await rpc(token, 'tools/call', { name, arguments: args })).result;
const dataOf = (result) => JSON.parse(result.content[0].text.split('\n\n').slice(1).join('\n\n'));

// ─── Discovery ──────────────────────────────────────────────────────────────

describe('Discovery', () => {
  test('unauthenticated /mcp points the client at the resource metadata', async () => {
    const res = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).expect(401);
    expect(res.headers['www-authenticate']).toMatch(/^Bearer resource_metadata=".*\/\.well-known\/oauth-protected-resource\/mcp"/);
  });

  test('metadata documents name the endpoints', async () => {
    const pr = await request(app).get('/.well-known/oauth-protected-resource/mcp').expect(200);
    expect(pr.body.resource).toMatch(/\/mcp$/);
    const as = await request(app).get('/.well-known/oauth-authorization-server').expect(200);
    expect(as.body.authorization_endpoint).toMatch(/\/oauth\/authorize$/);
    expect(as.body.token_endpoint).toMatch(/\/oauth\/token$/);
    expect(as.body.registration_endpoint).toMatch(/\/oauth\/register$/);
    expect(as.body.code_challenge_methods_supported).toEqual(['S256']);
  });

  test('a bad token is refused', async () => {
    const res = await request(app).post('/mcp').set('Authorization', 'Bearer psk_nope')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).expect(401);
    expect(res.headers['www-authenticate']).toMatch(/invalid_token/);
  });
});

// ─── Sign-in ────────────────────────────────────────────────────────────────

describe('OAuth sign-in', () => {
  test('registration refuses plain-http redirect URIs except on localhost', async () => {
    await request(app).post('/oauth/register').send({ redirect_uris: ['http://evil.example/cb'] }).expect(400);
    await registerClient({ redirect_uris: ['http://localhost:6274/callback'] });
  });

  test('signed-out visitors are sent to the app login, then back', async () => {
    const client = await registerClient();
    const res = await request(app).get(`/oauth/authorize?${authorizeQuery(client.client_id, pkcePair().challenge)}`).expect(200);
    expect(res.text).toContain('ps_after_login');
    expect(res.text).toContain("location.replace('/app#/login')");
    expect(res.text).not.toContain('name="csrf"');
  });

  test('an unregistered client or wrong redirect URI is shown an error, not redirected', async () => {
    await agent.get(`/oauth/authorize?${authorizeQuery('psc_unknown', 'x')}`).expect(400);
    const client = await registerClient();
    await agent.get(`/oauth/authorize?${authorizeQuery(client.client_id, 'x', { redirect_uri: 'https://evil.example/cb' })}`).expect(400);
  });

  test('missing PKCE goes back to the client as an error', async () => {
    const client = await registerClient();
    const res = await agent.get(`/oauth/authorize?${authorizeQuery(client.client_id, '', { code_challenge_method: '' })}`).expect(302);
    expect(new URL(res.headers.location).searchParams.get('error')).toBe('invalid_request');
  });

  test('deny returns access_denied', async () => {
    const client = await registerClient();
    const back = await approve(client.client_id, pkcePair().challenge, { decision: 'deny' });
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('state')).toBe('xyz');
  });

  test('a forged consent post (no CSRF token) is refused', async () => {
    const client = await registerClient();
    await agent.post('/oauth/authorize').type('form').send({
      client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: 'x',
      code_challenge_method: 'S256', decision: 'allow', csrf: 'guess',
    }).expect(400);
  });

  test('codes need the right PKCE verifier and work only once', async () => {
    const client = await registerClient();
    const { verifier, challenge } = pkcePair();
    const back = await approve(client.client_id, challenge);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get('state')).toBe('xyz');
    const code = back.searchParams.get('code');

    const exchange = (v) => request(app).post('/oauth/token').type('form').send({
      grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: v,
    });
    const bad = await exchange(pkcePair().verifier).expect(400);
    expect(bad.body.error).toBe('invalid_grant');
    await exchange(verifier).expect(400); // the failed attempt used the code up
  });

  test('refresh tokens rotate', async () => {
    const { client, tokens } = await connect();
    const refresh = () => request(app).post('/oauth/token').type('form').send({
      grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id,
    });
    const next = await refresh().expect(200);
    expect(next.body.access_token).toMatch(/^psk_/);
    await refresh().expect(400);
    await rpc(next.body.access_token, 'tools/list');
  });

  test('confidential clients must send their secret', async () => {
    const client = await registerClient({ token_endpoint_auth_method: 'client_secret_post' });
    expect(client.client_secret).toBeTruthy();
    const { verifier, challenge } = pkcePair();
    const back = await approve(client.client_id, challenge);
    const body = { grant_type: 'authorization_code', code: back.searchParams.get('code'), client_id: client.client_id, code_verifier: verifier };
    await request(app).post('/oauth/token').type('form').send(body).expect(401);
  });

  test('a revoked token stops working', async () => {
    const { client, tokens } = await connect();
    await request(app).post('/oauth/revoke').type('form')
      .send({ token: tokens.access_token, client_id: client.client_id }).expect(200);
    await request(app).post('/mcp').set('Authorization', `Bearer ${tokens.access_token}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).expect(401);
  });
});

// ─── MCP tools ──────────────────────────────────────────────────────────────

describe('MCP endpoint', () => {
  let token;
  beforeAll(async () => { token = (await connect()).tokens.access_token; });

  test('initialize describes PlateStack', async () => {
    const res = await rpc(token, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    });
    expect(res.result.serverInfo.name).toBe('platestack');
    expect(res.result.instructions).toMatch(/EU 14/);
  });

  test('tools/list exposes the tools with safety annotations', async () => {
    const { tools } = (await rpc(token, 'tools/list')).result;
    const byName = Object.fromEntries(tools.map(t => [t.name, t]));
    expect(tools.length).toBeGreaterThan(50);
    expect(byName.search_dishes.annotations.readOnlyHint).toBe(true);
    expect(byName.delete_dish.annotations.destructiveHint).toBe(true);
    expect(byName.create_dish.annotations.readOnlyHint).toBe(false);
    // These were auto-approved in the old in-app assistant but do change data.
    for (const name of ['create_task', 'add_service_note', 'complete_task', 'toggle_favorite', 'add_tag', 'remove_allergen']) {
      expect([name, byName[name].annotations.readOnlyHint]).toEqual([name, false]);
    }
    expect(byName.remove_allergen.annotations.destructiveHint).toBe(true);
    expect(byName.cleanup_recipe.inputSchema.required).toContain('cleaned_directions');
    expect(byName.undo_change).toBeDefined();
    expect(byName.check_allergens).toBeUndefined(); // stub the in-app model used to finish
    expect(byName.suggest_substitution).toBeUndefined();
    expect(byName.scale_recipe).toBeDefined();
    expect(JSON.stringify(tools)).not.toMatch(/from page context/);
  });

  test('create, find and undo a dish', async () => {
    broadcasts.length = 0;
    const created = await callTool(token, 'create_dish', { name: 'Connector Dumplings', category: 'starter' });
    expect(created.isError).toBe(false);
    const { entityId, undo_id } = dataOf(created);
    expect(broadcasts).toContainEqual(expect.objectContaining({ type: 'dish_created', payload: { id: entityId } }));

    const found = await callTool(token, 'search_dishes', { query: 'connector dump' });
    expect(found.content[0].text).toContain('Connector Dumplings');

    const undone = await callTool(token, 'undo_change', { undo_id });
    expect(undone.isError).toBe(false);
    const row = await db.prepare('SELECT deleted_at FROM dishes WHERE id = ?').get(entityId);
    expect(row.deleted_at).not.toBeNull();
  });

  test('cleanup_recipe takes the steps Claude wrote', async () => {
    const dish = dataOf(await callTool(token, 'create_dish', { name: 'Connector Congee' }));
    const res = await callTool(token, 'cleanup_recipe', {
      dish_id: dish.entityId,
      cleaned_directions: [{ type: 'section', text: 'Base' }, { type: 'step', text: 'Simmer rice in stock for 90 minutes.' }],
    });
    expect(res.isError).toBe(false);
    const steps = await db.prepare('SELECT type, text FROM dish_directions WHERE dish_id = ? ORDER BY sort_order').all(dish.entityId);
    expect(steps).toEqual([{ type: 'section', text: 'Base' }, { type: 'step', text: 'Simmer rice in stock for 90 minutes.' }]);
  });

  test('create_dish saves a whole recipe in one call', async () => {
    await db.prepare("INSERT INTO ingredients (name, unit_cost) VALUES ('Shallot', 0.004) ON CONFLICT DO NOTHING").run();
    broadcasts.length = 0;
    const res = await callTool(token, 'create_dish', {
      name: 'Connector Beurre Blanc',
      category: 'sauce',
      batch_yield: 8,
      suggested_price: 4.5,
      ingredients: [
        { section: 'Reduction' },
        { name: 'shallot', quantity: 50, unit: 'g', prep_note: 'finely diced' },
        { name: 'Connector White Wine', quantity: 200, unit: 'ml' },
        { section: 'To finish' },
        { name: 'Connector Butter', quantity: 250, unit: 'g', prep_note: 'cold, cubed' },
        { name: 'connector butter', quantity: 10, unit: 'g', prep_note: 'to gloss' },
      ],
      directions: [
        { type: 'section', text: 'Reduction' },
        { text: 'Reduce wine and shallot to a glaze.' },
        { text: 'Whisk in the butter a cube at a time.' },
      ],
      tags: ['classic'],
      allergens: ['sulphites'],
    });
    expect(res.isError).toBe(false);
    const data = dataOf(res);
    const id = data.dish_id;
    expect(res.content[0].text).toContain('with 4 ingredients and 2 steps');
    // Shallot already existed (matched regardless of case); the other two are new.
    expect(data.new_ingredients).toEqual(['Connector White Wine', 'Connector Butter']);
    expect(data.allergens).toEqual(expect.arrayContaining(['milk', 'sulphites']));

    const dish = await db.prepare('SELECT category, batch_yield, suggested_price FROM dishes WHERE id = ?').get(id);
    expect(dish).toEqual({ category: 'sauce', batch_yield: 8, suggested_price: 4.5 });

    // Repeated ingredient is kept as two rows, in order, under its sections.
    const rows = await db.prepare(
      'SELECT i.name, di.quantity, di.unit, di.prep_note, di.sort_order FROM dish_ingredients di JOIN ingredients i ON i.id = di.ingredient_id WHERE di.dish_id = ? ORDER BY di.sort_order'
    ).all(id);
    expect(rows.map(r => [r.name, r.quantity, r.prep_note, r.sort_order])).toEqual([
      ['Shallot', 50, 'finely diced', 1],
      ['Connector White Wine', 200, '', 2],
      ['Connector Butter', 250, 'cold, cubed', 4],
      ['Connector Butter', 10, 'to gloss', 5],
    ]);
    const sections = await db.prepare('SELECT label, sort_order FROM dish_section_headers WHERE dish_id = ? ORDER BY sort_order').all(id);
    expect(sections).toEqual([{ label: 'Reduction', sort_order: 0 }, { label: 'To finish', sort_order: 3 }]);

    const steps = await db.prepare('SELECT type, text FROM dish_directions WHERE dish_id = ? ORDER BY sort_order').all(id);
    expect(steps.map(s => s.type)).toEqual(['section', 'step', 'step']);
    const manual = await db.prepare("SELECT allergen FROM dish_allergens WHERE dish_id = ? AND source = 'manual'").all(id);
    expect(manual).toEqual([{ allergen: 'sulphites' }]);
    expect(broadcasts.map(b => b.type)).toEqual(expect.arrayContaining(['dish_created', 'ingredient_created']));

    // Undo removes the dish.
    await callTool(token, 'undo_change', { undo_id: data.undo_id });
    const gone = await db.prepare('SELECT deleted_at FROM dishes WHERE id = ?').get(id);
    expect(gone.deleted_at).not.toBeNull();
  });

  test('add/remove_ingredient_to_dish match exact names and handle repeated rows', async () => {
    await db.prepare("INSERT INTO ingredients (name) VALUES ('Connector Salted Butter') ON CONFLICT DO NOTHING").run();
    const dish = dataOf(await callTool(token, 'create_dish', {
      name: 'Connector Hollandaise',
      ingredients: [{ section: 'Base' }, { name: 'Connector Egg Yolk', quantity: 4, unit: 'each' }],
    }));
    const id = dish.dish_id;
    const rowsOf = () => db.prepare(
      'SELECT i.name, di.quantity, di.prep_note, di.sort_order FROM dish_ingredients di JOIN ingredients i ON i.id = di.ingredient_id WHERE di.dish_id = ? ORDER BY di.sort_order'
    ).all(id);

    // "Connector Salt" must not silently become "Connector Salted Butter".
    const similar = await callTool(token, 'add_ingredient_to_dish', { dish_id: id, ingredient_name: 'Connector Salt', quantity: 2, unit: 'g' });
    expect(similar.isError).toBe(true);
    expect(dataOf(similar).similar_ingredients.map(s => s.name)).toContain('Connector Salted Butter');
    expect(await rowsOf()).toHaveLength(1);

    const salt = await callTool(token, 'add_ingredient_to_dish', { dish_id: id, ingredient_name: 'Connector Salt', quantity: 2, unit: 'g', create_new: true });
    expect(salt.isError).toBe(false);
    expect(dataOf(salt).new_ingredient).toBe(true);

    // Exact match ignores case; the same ingredient can be added twice.
    for (const prep_note of ['clarified', 'to finish']) {
      const res = await callTool(token, 'add_ingredient_to_dish', { dish_id: id, ingredient_name: 'connector salted butter', quantity: 50, unit: 'g', prep_note });
      expect(res.isError).toBe(false);
    }
    expect((await rowsOf()).map(r => [r.name, r.prep_note, r.sort_order])).toEqual([
      ['Connector Egg Yolk', '', 1],
      ['Connector Salt', '', 2],
      ['Connector Salted Butter', 'clarified', 3],
      ['Connector Salted Butter', 'to finish', 4],
    ]);

    // Ambiguous remove lists the rows and removes nothing; prep_note picks one.
    const ambiguous = await callTool(token, 'remove_ingredient_from_dish', { dish_id: id, ingredient_name: 'Connector Salted Butter' });
    expect(ambiguous.isError).toBe(true);
    expect(dataOf(ambiguous).rows).toHaveLength(2);
    const removed = await callTool(token, 'remove_ingredient_from_dish', { dish_id: id, ingredient_name: 'Connector Salted Butter', prep_note: 'to finish' });
    expect(removed.isError).toBe(false);
    expect((await rowsOf()).map(r => r.prep_note)).toEqual(['', '', 'clarified']);

    // A partial name is not on the dish; the real names come back.
    const partial = await callTool(token, 'remove_ingredient_from_dish', { dish_id: id, ingredient_name: 'Connector Salted' });
    expect(partial.isError).toBe(true);
    expect(dataOf(partial).ingredients_on_dish).toContain('Connector Salted Butter');
  });

  test('create_dish rejects a bad recipe without saving anything', async () => {
    const before = (await db.prepare('SELECT COUNT(*) AS n FROM dishes').get()).n;
    const bad = [
      { name: 'Bad Category', category: 'mise en place' },
      { name: 'Bad Yield', batch_yield: 0 },
      { name: 'Bad Row', ingredients: [{ quantity: 5 }] },
      { name: 'Bad Qty', ingredients: [{ name: 'salt', quantity: -1 }] },
      { name: 'Bad Allergen', allergens: ['shellfish'] },
    ];
    for (const args of bad) {
      const res = await callTool(token, 'create_dish', args);
      expect(res.isError).toBe(true);
    }
    expect((await db.prepare('SELECT COUNT(*) AS n FROM dishes').get()).n).toBe(before);
  });

  test("'today' is the kitchen's day from the timezone saved at sign-in", async () => {
    const tz = await db.prepare("SELECT value FROM settings WHERE key = 'kitchen_timezone'").get();
    expect(tz.value).toBe('America/New_York');
    const task = dataOf(await callTool(token, 'create_task', { title: 'Connector prep' }));
    const row = await db.prepare('SELECT due_date FROM tasks WHERE id = ?').get(task.entityId);
    expect(row.due_date).toBe(clockInTimeZone('America/New_York').date);
  });

  test('tool failures come back as errors, not crashes', async () => {
    const missing = await callTool(token, 'update_dish', { dish_id: 999999, name: 'Nope' });
    expect(missing.isError).toBe(true);
    const hidden = await callTool(token, 'convert_units', { from_quantity: 1, from_unit: 'cup' });
    expect(hidden.isError).toBe(true);
    const unknown = await callTool(token, 'make_coffee', {});
    expect(unknown.isError).toBe(true);
  });

  test('GET /mcp is not supported (stateless server)', async () => {
    await request(app).get('/mcp').set('Authorization', `Bearer ${token}`).expect(405);
  });
});
