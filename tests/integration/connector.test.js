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
    const recipe = (withAllergens) => [
      { section: 'Reduction' },
      { name: 'shallot', quantity: 50, unit: 'g', prep_note: 'finely diced' },
      { name: 'Connector White Wine', quantity: 200, unit: 'ml', ...(withAllergens ? { allergens: ['sulphites'] } : {}) },
      { name: 'Connector Pesto', quantity: 20, unit: 'g', ...(withAllergens ? { allergens: ['nuts', 'milk'] } : {}) },
      { section: 'To finish' },
      { name: 'Connector Butter', quantity: 250, unit: 'g', prep_note: 'cold, cubed', ...(withAllergens ? { allergens: ['milk'] } : {}) },
      { name: 'connector butter', quantity: 10, unit: 'g', prep_note: 'to gloss' },
    ];
    // New ingredients need Claude's allergens; nothing is saved without them.
    const refused = await callTool(token, 'create_dish', { name: 'Connector Beurre Blanc', ingredients: recipe(false) });
    expect(refused.isError).toBe(true);
    expect(dataOf(refused).need_allergens_for).toEqual(['Connector White Wine', 'Connector Pesto', 'Connector Butter']);
    expect(await db.prepare("SELECT id FROM ingredients WHERE name = 'Connector White Wine'").get()).toBeUndefined();

    broadcasts.length = 0;
    const res = await callTool(token, 'create_dish', {
      name: 'Connector Beurre Blanc',
      category: 'sauce',
      batch_yield: 8,
      suggested_price: 4.5,
      ingredients: recipe(true),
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
    expect(res.content[0].text).toContain('with 5 ingredients and 2 steps');
    // Shallot already existed (matched regardless of case); the other two are new.
    expect(data.new_ingredients).toEqual(['Connector White Wine', 'Connector Pesto', 'Connector Butter']);
    expect(data.allergens).toEqual(expect.arrayContaining(['milk', 'nuts', 'sulphites']));
    // Keywords catch butter (milk) and wine (sulphites); only Claude knows what is in pesto.
    const ingAllergens = await db.prepare(`
      SELECT i.name, ia.allergen, ia.source, i.allergens_checked_at IS NOT NULL AS checked FROM ingredient_allergens ia
      JOIN ingredients i ON i.id = ia.ingredient_id WHERE i.name IN ('Connector White Wine', 'Connector Butter', 'Connector Pesto') ORDER BY i.name, ia.allergen`).all();
    expect(ingAllergens).toEqual([
      { name: 'Connector Butter', allergen: 'milk', source: 'auto', checked: true },
      { name: 'Connector Pesto', allergen: 'milk', source: 'ai', checked: true },
      { name: 'Connector Pesto', allergen: 'nuts', source: 'ai', checked: true },
      { name: 'Connector White Wine', allergen: 'sulphites', source: 'auto', checked: true },
    ]);

    const dish = await db.prepare('SELECT category, batch_yield, suggested_price FROM dishes WHERE id = ?').get(id);
    expect(dish).toEqual({ category: 'sauce', batch_yield: 8, suggested_price: 4.5 });

    // Repeated ingredient is kept as two rows, in order, under its sections.
    const rows = await db.prepare(
      'SELECT i.name, di.quantity, di.unit, di.prep_note, di.sort_order FROM dish_ingredients di JOIN ingredients i ON i.id = di.ingredient_id WHERE di.dish_id = ? ORDER BY di.sort_order'
    ).all(id);
    expect(rows.map(r => [r.name, r.quantity, r.prep_note, r.sort_order])).toEqual([
      ['Shallot', 50, 'finely diced', 1],
      ['Connector White Wine', 200, '', 2],
      ['Connector Pesto', 20, '', 3],
      ['Connector Butter', 250, 'cold, cubed', 5],
      ['Connector Butter', 10, 'to gloss', 6],
    ]);
    const sections = await db.prepare('SELECT label, sort_order FROM dish_section_headers WHERE dish_id = ? ORDER BY sort_order').all(id);
    expect(sections).toEqual([{ label: 'Reduction', sort_order: 0 }, { label: 'To finish', sort_order: 4 }]);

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
      ingredients: [{ section: 'Base' }, { name: 'Connector Egg Yolk', quantity: 4, unit: 'each', allergens: ['eggs'] }],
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

    const noAllergens = await callTool(token, 'add_ingredient_to_dish', { dish_id: id, ingredient_name: 'Connector Salt', quantity: 2, unit: 'g', create_new: true });
    expect(noAllergens.isError).toBe(true);
    expect(dataOf(noAllergens).need_allergens_for).toEqual(['Connector Salt']);
    const salt = await callTool(token, 'add_ingredient_to_dish', { dish_id: id, ingredient_name: 'Connector Salt', quantity: 2, unit: 'g', create_new: true, allergens: [] });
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

// ─── Kitchen tools: recipes, prices, stock, allergens, menus, today ─────────

describe('Kitchen tools over MCP', () => {
  let token;
  const ok = async (name, args) => {
    const res = await callTool(token, name, args);
    if (res.isError) throw new Error(`${name} failed: ${res.content[0].text}`);
    return res;
  };
  const data = async (name, args) => dataOf(await ok(name, args));
  const ingRows = (dishId) => db.prepare(
    'SELECT i.name, di.quantity, di.unit, di.prep_note, di.sort_order FROM dish_ingredients di JOIN ingredients i ON i.id = di.ingredient_id WHERE di.dish_id = ? ORDER BY di.sort_order'
  ).all(dishId);
  const ing = (name) => db.prepare('SELECT id, name, unit_cost, base_unit, in_stock FROM ingredients WHERE name = ?').get(name);

  beforeAll(async () => { token = (await connect()).tokens.access_token; });

  test('set_dish_ingredients replaces the list and undo puts it back', async () => {
    const dish = await data('create_dish', {
      name: 'Kitchen Gratin',
      ingredients: [{ section: 'Base' }, { name: 'Kitchen Potato', allergens: [], quantity: 1000, unit: 'g' }, { name: 'Kitchen Cream', allergens: [], quantity: 300, unit: 'ml' }],
    });
    const before = await ingRows(dish.dish_id);

    const res = await data('set_dish_ingredients', {
      dish_id: dish.dish_id,
      ingredients: [{ name: 'Kitchen Potato', quantity: 1200, unit: 'g', prep_note: 'sliced thin' }, { section: 'Finish' }, { name: 'Kitchen Gruyere', allergens: ['milk'], quantity: 150, unit: 'g' }],
    });
    expect(res.new_ingredients).toEqual(['Kitchen Gruyere']);
    expect((await ingRows(dish.dish_id)).map(r => [r.name, r.quantity, r.sort_order])).toEqual([
      ['Kitchen Potato', 1200, 0], ['Kitchen Gruyere', 150, 2],
    ]);
    expect(await db.prepare('SELECT label, sort_order FROM dish_section_headers WHERE dish_id = ?').all(dish.dish_id))
      .toEqual([{ label: 'Finish', sort_order: 1 }]);

    await ok('undo_change', { undo_id: res.undo_id });
    expect(await ingRows(dish.dish_id)).toEqual(before);
    expect(await db.prepare('SELECT label FROM dish_section_headers WHERE dish_id = ?').all(dish.dish_id)).toEqual([{ label: 'Base' }]);
  });

  test('update_dish_ingredient changes one row and can be undone', async () => {
    const dish = await data('create_dish', {
      name: 'Kitchen Beurre Noisette',
      ingredients: [{ name: 'Kitchen Butter', allergens: ['milk'], quantity: 200, unit: 'g', prep_note: 'browned' }, { name: 'Kitchen Butter', quantity: 20, unit: 'g', prep_note: 'cold' }],
    });
    const ambiguous = await callTool(token, 'update_dish_ingredient', { dish_id: dish.dish_id, ingredient_name: 'kitchen butter', quantity: 25 });
    expect(ambiguous.isError).toBe(true);

    const res = await data('update_dish_ingredient', { dish_id: dish.dish_id, ingredient_name: 'kitchen butter', match_prep_note: 'cold', quantity: 25, prep_note: 'cold, cubed' });
    expect((await ingRows(dish.dish_id)).map(r => [r.quantity, r.prep_note])).toEqual([[200, 'browned'], [25, 'cold, cubed']]);
    await ok('undo_change', { undo_id: res.undo_id });
    expect((await ingRows(dish.dish_id)).map(r => [r.quantity, r.prep_note])).toEqual([[200, 'browned'], [20, 'cold']]);
  });

  test('update_ingredient_costs converts invoice prices, reports unmatched lines and undoes', async () => {
    await db.prepare("INSERT INTO ingredients (name, unit_cost, base_unit) VALUES ('Kitchen Flour', 0.0008, 'g'), ('Kitchen Milk', 0.0011, 'ml'), ('Kitchen Shallot Banana', 0, 'g') ON CONFLICT DO NOTHING").run();
    const res = await data('update_ingredient_costs', {
      items: [
        { name: 'kitchen flour', price: 18, quantity: 16, unit: 'kg' },   // 1.125 / kg
        { name: 'Kitchen Milk', price: 12, quantity: 2, unit: 'L' },      // 6 / L: 5x the old price
        { name: 'Kitchen Shallot', price: 4, unit: 'kg' },                // no exact match
      ],
    });
    expect((await ing('Kitchen Flour')).unit_cost).toBeCloseTo(18 / 16000, 8);
    expect((await ing('Kitchen Milk')).unit_cost).toBeCloseTo(0.006, 8);
    expect(res.updated).toHaveLength(2);
    expect(res.check_these).toHaveLength(1);
    expect(res.not_matched[0].similar_ingredients.map(s => s.name)).toContain('Kitchen Shallot Banana');
    expect(await ing('Kitchen Shallot')).toBeUndefined();

    await ok('undo_change', { undo_id: res.undo_id });
    expect((await ing('Kitchen Flour')).unit_cost).toBeCloseTo(0.0008, 8);

    const bad = await callTool(token, 'update_ingredient_costs', { items: [{ name: 'Kitchen Flour', price: 5, unit: 'sack' }] });
    expect(bad.isError).toBe(true);

    const created = await data('update_ingredient_costs', { items: [{ name: 'Kitchen Eggs', price: 5.4, quantity: 30, unit: 'each', category: 'dairy', allergens: ['eggs'] }], create_missing: true });
    expect(created.created).toHaveLength(1);
    expect(await ing('Kitchen Eggs')).toMatchObject({ base_unit: 'each' });
    expect((await ing('Kitchen Eggs')).unit_cost).toBeCloseTo(0.18, 8);
  });

  test('stock: tick items off the shopping list, clear, undo', async () => {
    const dish = await data('create_dish', {
      name: 'Kitchen Stock Soup',
      ingredients: [{ name: 'Kitchen Onion', allergens: [], quantity: 500, unit: 'g' }, { name: 'Kitchen Celery', allergens: [], quantity: 200, unit: 'g' }],
    });
    const menu = await data('create_menu', { name: 'Kitchen Stock Menu' });
    await ok('add_dish_to_menu', { menu_id: menu.entityId, dish_id: dish.dish_id });

    const set = await data('set_ingredient_stock', { ingredients: [{ name: 'Kitchen Onion' }, { name: 'Nope Nothing' }], in_stock: true });
    expect(set.changed).toEqual(['Kitchen Onion']);
    expect(set.not_matched).toHaveLength(1);
    expect((await ing('Kitchen Onion')).in_stock).toBe(1);

    const list = (await ok('get_shopping_list', { menu_id: menu.entityId })).content[0].text;
    expect(list).toMatch(/To buy \(1\):\n.*Kitchen Celery/);
    expect(list).toMatch(/Already in stock \(1\):\n.*Kitchen Onion/);

    const cleared = await data('clear_ingredient_stock', {});
    expect((await ing('Kitchen Onion')).in_stock).toBe(0);
    await ok('undo_change', { undo_id: cleared.undo_id });
    expect((await ing('Kitchen Onion')).in_stock).toBe(1);
  });

  test('ingredient allergens flow to dishes; keywords re-check ingredients', async () => {
    const dish = await data('create_dish', {
      name: 'Kitchen Dressing',
      ingredients: [{ name: 'Kitchen Gomasio', allergens: [], quantity: 50, unit: 'g' }, { name: 'Kitchen Butter Beans', allergens: [], quantity: 100, unit: 'g' }],
    });
    const dishAllergens = async () => (await db.prepare('SELECT allergen FROM dish_allergens WHERE dish_id = ? ORDER BY allergen').all(dish.dish_id)).map(r => r.allergen);
    // Seed keyword "butter" → milk matches "Kitchen Butter Beans" (a false positive).
    expect(await dishAllergens()).toEqual(['milk']);

    // A new keyword flags existing ingredients and their dishes straight away.
    const added = await data('add_allergen_keyword', { keyword: 'gomasio', allergen: 'sesame' });
    expect(added.ingredients_gained).toEqual(['Kitchen Gomasio']);
    expect(await dishAllergens()).toEqual(['milk', 'sesame']);

    // Removing the false milk says which keyword will bring it back.
    const fixed = await ok('set_ingredient_allergens', { ingredient_name: 'Kitchen Butter Beans', remove: ['milk'] });
    expect(fixed.content[0].text).toContain('"butter" → milk');
    expect(await dishAllergens()).toEqual(['sesame']);
    await ok('undo_change', { undo_id: dataOf(fixed).undo_id });
    expect(await dishAllergens()).toEqual(['milk', 'sesame']);

    // Manual flag; removing the keyword drops only auto-detected allergens.
    await ok('set_ingredient_allergens', { ingredient_name: 'Kitchen Gomasio', add: ['sesame'] });
    const removed = await ok('remove_allergen_keyword', { keyword: 'gomasio' });
    expect(removed.content[0].text).toContain('0 ingredients lost an allergen'); // sesame is now manual, so it stays
    expect(await dishAllergens()).toEqual(['milk', 'sesame']);

    const missing = await callTool(token, 'remove_allergen_keyword', { keyword: 'gomasio' });
    expect(missing.isError).toBe(true);
    const listed = await data('list_allergen_keywords', { allergen: 'milk', search: 'butt' });
    expect(listed.keywords.milk).toContain('butter');
  });

  test('deleted dishes and menus can be listed and restored', async () => {
    const dish = await data('create_dish', { name: 'Kitchen Lost Dish' });
    await ok('delete_dish', { dish_id: dish.dish_id });
    const listed = await data('list_deleted', {});
    expect(listed.dishes.map(d => d.name)).toContain('Kitchen Lost Dish');
    await ok('restore_deleted', { type: 'dish', id: dish.dish_id });
    expect((await db.prepare('SELECT deleted_at FROM dishes WHERE id = ?').get(dish.dish_id)).deleted_at).toBeNull();
    const again = await callTool(token, 'restore_deleted', { type: 'dish', id: dish.dish_id });
    expect(again.isError).toBe(true);
  });

  test('courses: rename, reorder, delete; dishes reorder into a course', async () => {
    const menu = await data('create_menu', { name: 'Kitchen Tasting', service_style: 'coursed' });
    for (const name of ['Snacks', 'Mains', 'Dessert']) await ok('add_course_to_menu', { menu_id: menu.entityId, name });
    const courses = await db.prepare('SELECT id, name FROM menu_courses WHERE menu_id = ? ORDER BY sort_order, id').all(menu.entityId);
    const [snacks, mains, dessert] = courses.map(c => c.id);

    await ok('update_course', { course_id: mains, name: 'Main Course', notes: 'served family style' });
    expect(await db.prepare('SELECT name, notes FROM menu_courses WHERE id = ?').get(mains)).toEqual({ name: 'Main Course', notes: 'served family style' });

    const partial = await callTool(token, 'reorder_courses', { menu_id: menu.entityId, course_ids: [dessert, snacks] });
    expect(partial.isError).toBe(true);
    await ok('reorder_courses', { menu_id: menu.entityId, course_ids: [dessert, snacks, mains] });
    expect((await db.prepare('SELECT id FROM menu_courses WHERE menu_id = ? ORDER BY sort_order').all(menu.entityId)).map(c => c.id)).toEqual([dessert, snacks, mains]);

    const a = await data('create_dish', { name: 'Kitchen Course A' });
    const b = await data('create_dish', { name: 'Kitchen Course B' });
    await ok('add_dish_to_menu', { menu_id: menu.entityId, dish_id: a.dish_id });
    await ok('add_dish_to_menu', { menu_id: menu.entityId, dish_id: b.dish_id });
    await ok('reorder_menu_dishes', { menu_id: menu.entityId, dish_ids: [b.dish_id, a.dish_id], course_id: snacks });
    expect(await db.prepare('SELECT dish_id, course_id FROM menu_dishes WHERE menu_id = ? ORDER BY sort_order').all(menu.entityId))
      .toEqual([{ dish_id: b.dish_id, course_id: snacks }, { dish_id: a.dish_id, course_id: snacks }]);
    expect((await ok('lookup_menu', { menu_id: menu.entityId })).content[0].text).toContain(`course_id ${snacks}`);

    await ok('delete_course', { menu_id: menu.entityId, course_id: snacks });
    expect(await db.prepare('SELECT COUNT(*)::int AS n FROM menu_dishes WHERE menu_id = ? AND course_id IS NULL').get(menu.entityId)).toEqual({ n: 2 });
    const wrongMenu = await callTool(token, 'update_course', { menu_name: 'Kitchen Stock Menu', course_id: mains, name: 'X' });
    expect(wrongMenu.isError).toBe(true);
  });

  test('specials can be changed and deleted', async () => {
    const dish = await data('create_dish', { name: 'Kitchen Special Dish' });
    await ok('create_special', { dish_id: dish.dish_id, notes: 'first' });
    const special = await db.prepare('SELECT id FROM weekly_specials WHERE dish_id = ?').get(dish.dish_id);
    await ok('update_special', { special_id: special.id, notes: 'with chips', is_active: false });
    expect(await db.prepare('SELECT notes, is_active FROM weekly_specials WHERE id = ?').get(special.id)).toEqual({ notes: 'with chips', is_active: 0 });
    expect((await callTool(token, 'update_special', { special_id: special.id, week_start: '7 Dec' })).isError).toBe(true);
    await ok('delete_special', { special_id: special.id });
    expect((await callTool(token, 'delete_special', { special_id: special.id })).isError).toBe(true);
  });

  test('today: phases, tasks scheduled into them, service notes', async () => {
    const date = '2031-03-14';
    await ok('update_day_phases', { phases: [
      { id: 'prep', name: 'Prep', start: '10:00', end: '16:00' },
      { id: 'service', name: 'Service', start: '17:00', end: '22:00' },
    ] });
    const bad = await callTool(token, 'create_task', { title: 'Kitchen nowhere', due_date: date, day_phase: 'admin' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain('prep (Prep)');

    await ok('create_task', { title: 'Kitchen pick herbs', due_date: date, day_phase: 'prep', description: 'chervil, tarragon' });
    const t = await data('create_task', { title: 'Kitchen check walk-in', due_date: date });
    await ok('update_task', { task_id: t.entityId, day_phase: 'service' });
    await ok('add_service_note', { date, shift: 'pm', title: 'VIP', content: 'Table 4 anniversary' });

    const day = await data('get_today', { date });
    expect(day.phases.map(p => [p.id, p.tasks.map(x => x.title)])).toEqual([
      ['prep', ['Kitchen pick herbs']], ['service', ['Kitchen check walk-in']],
    ]);
    expect(day.service_notes.map(n => n.title)).toEqual(['VIP']);
    expect((await callTool(token, 'update_day_phases', { phases: [{ id: 'x', name: 'X', start: '9am', end: '10:00' }] })).isError).toBe(true);
  });

  test('names that match several records are not guessed', async () => {
    await data('create_dish', { name: 'Kitchen Twin Soup One' });
    await data('create_dish', { name: 'Kitchen Twin Soup Two' });
    const res = await callTool(token, 'toggle_favorite', { dish_name: 'Kitchen Twin Soup' });
    expect(res.isError).toBe(true);
    const exact = await callTool(token, 'toggle_favorite', { dish_name: 'kitchen twin soup two' });
    expect(exact.isError).toBe(false);
  });

  test('allergen audit: list unchecked ingredients, save Claude allergens, keep keyword ones, undo', async () => {
    await db.prepare("INSERT INTO ingredients (name) VALUES ('Audit Brioche'), ('Audit Butter Beans'), ('Audit Plain Rice') ON CONFLICT DO NOTHING").run();
    for (const name of ['Audit Brioche', 'Audit Butter Beans', 'Audit Plain Rice']) {
      const { updateIngredientAllergens } = require('../../services/allergenDetector');
      await updateIngredientAllergens((await ing(name)).id);
    }
    const dish = await data('create_dish', { name: 'Audit Burger', ingredients: [{ name: 'Audit Brioche', quantity: 1, unit: 'each' }] });
    const dishAllergens = async () => (await db.prepare('SELECT allergen FROM dish_allergens WHERE dish_id = ? ORDER BY allergen').all(dish.dish_id)).map(r => r.allergen);
    const before = await dishAllergens();

    const page = await data('list_ingredient_allergens', { unchecked_only: true, search: 'Audit' });
    expect(page.ingredients.map(i => i.name)).toEqual(['Audit Brioche', 'Audit Butter Beans', 'Audit Plain Rice']);
    expect(page.ingredients.find(i => i.name === 'Audit Butter Beans').allergens).toEqual([{ allergen: 'milk', source: 'keyword' }]);
    expect(page.ingredients.find(i => i.name === 'Audit Brioche').used_in_dishes).toBe(1);

    const saved = await data('update_ingredient_allergens', { items: [
      { name: 'audit brioche', allergens: ['gluten', 'eggs', 'milk'] },
      { name: 'Audit Butter Beans', allergens: [] },
      { name: 'Audit Plain Rice', allergens: [] },
    ] });
    // The "butter" keyword's milk on butter beans is kept and reported.
    expect(saved.kept_allergens_you_did_not_list).toEqual([{ ingredient: 'Audit Butter Beans', kept: [{ allergen: 'milk', source: 'keyword' }] }]);
    expect(await dishAllergens()).toEqual(expect.arrayContaining(['eggs', 'gluten', 'milk']));
    expect((await data('list_ingredient_allergens', { unchecked_only: true, search: 'Audit' })).ingredients).toEqual([]);
    const allergenText = (await ok('get_dish_allergens', { dish_id: dish.dish_id })).content[0].text;
    expect(allergenText).toContain('gluten (Audit Brioche, suggested by Claude)');

    const missing = await callTool(token, 'update_ingredient_allergens', { items: [{ name: 'Audit Nothing', allergens: [] }] });
    expect(missing.isError).toBe(true);

    await ok('undo_change', { undo_id: saved.undo_id });
    expect(await dishAllergens()).toEqual(before);
    expect((await data('list_ingredient_allergens', { unchecked_only: true, search: 'Audit' })).ingredients).toHaveLength(3);
  });

  test('create_ingredient takes a price, allergens and supply details', async () => {
    const created = await ok('create_ingredient', { name: 'Audit House Sauce', category: 'other', allergens: ['fish'], price: 9, price_quantity: 1, price_unit: 'L', supplier: 'Brakes', pack_size: 1, pack_unit: 'L' });
    expect(created.content[0].text).toContain('9 per L');
    const row = await db.prepare("SELECT id, unit_cost, base_unit, supplier, pack_size, pack_unit FROM ingredients WHERE name = 'Audit House Sauce'").get();
    expect(row).toMatchObject({ base_unit: 'ml', supplier: 'Brakes', pack_size: 1, pack_unit: 'L' });
    expect(row.unit_cost).toBeCloseTo(0.009, 8);
    expect(await db.prepare('SELECT allergen, source FROM ingredient_allergens WHERE ingredient_id = ?').all(row.id)).toEqual([{ allergen: 'fish', source: 'ai' }]);
    expect((await callTool(token, 'create_ingredient', { name: 'Audit House Sauce', allergens: [] })).isError).toBe(true);
    expect((await callTool(token, 'create_ingredient', { name: 'Audit No Allergens' })).isError).toBe(true);
  });

  test('prep lists: context scaled to covers, saved into day phases, chef tasks kept, undo', async () => {
    const date = '2031-05-02';
    await ok('update_day_phases', { phases: [
      { id: 'prep', name: 'Prep', start: '10:00', end: '16:00' },
      { id: 'service', name: 'Service', start: '17:00', end: '22:00' },
    ] });
    const soup = await data('create_dish', {
      name: 'Prep Onion Soup', batch_yield: 10,
      ingredients: [{ name: 'Prep Onion', allergens: [], quantity: 2000, unit: 'g', prep_note: 'sliced' }],
      directions: [{ text: 'Caramelise the onions for 2 hours.' }],
    });
    const menu = await data('create_menu', { name: 'Prep Bistro Menu' });
    await ok('add_dish_to_menu', { menu_id: menu.entityId, dish_id: soup.dish_id, servings: 2 });
    await ok('update_menu', { menu_id: menu.entityId, expected_covers: 20 });

    const ctx = await data('get_prep_context', { menu_id: menu.entityId, covers: 40, date });
    expect(ctx.day_phases.map(p => p.id)).toEqual(['prep', 'service']);
    expect(ctx.dishes[0]).toMatchObject({ name: 'Prep Onion Soup', batches: 4, portions: 40 });
    expect(ctx.dishes[0].ingredients_for_these_batches).toEqual([{ ingredient: 'Prep Onion', quantity: 8000, unit: 'g', prep_note: 'sliced' }]);
    expect(ctx.dishes[0].method).toEqual(['Caramelise the onions for 2 hours.']);

    // An old generated task is replaced; one the chef wrote is kept.
    await db.prepare("INSERT INTO tasks (menu_id, type, title, source, due_date) VALUES (?, 'prep', 'Old generated', 'auto', ?), (?, 'prep', 'Chef wrote this', 'manual', ?)").run(menu.entityId, date, menu.entityId, date);
    const bad = await callTool(token, 'save_prep_list', { menu_id: menu.entityId, date, tasks: [{ title: 'x', day_phase: 'lunch' }] });
    expect(bad.isError).toBe(true);
    const saved = await data('save_prep_list', { menu_id: menu.entityId, date, tasks: [
      { title: 'Slice 8 kg onions', dish_ids: [soup.dish_id], day_phase: 'prep', priority: 'high', quantity: 8, unit: 'kg' },
      { title: 'Caramelise onions', description: '2 hours, low heat', dish_ids: [soup.dish_id], day_phase: 'prep' },
      { title: 'Make stock', due_date: '2031-05-01' },
    ] });
    const titles = async () => (await db.prepare('SELECT title FROM tasks WHERE menu_id = ? ORDER BY id').all(menu.entityId)).map(r => r.title);
    expect(await titles()).toEqual(['Chef wrote this', 'Slice 8 kg onions', 'Caramelise onions', 'Make stock']);
    const task = await db.prepare("SELECT type, source, source_dish_id, day_phase, priority, quantity, unit, due_date FROM tasks WHERE title = 'Slice 8 kg onions'").get();
    expect(task).toEqual({ type: 'prep', source: 'auto', source_dish_id: soup.dish_id, day_phase: 'prep', priority: 'high', quantity: 8, unit: 'kg', due_date: date });
    const day = await data('get_today', { date });
    expect(day.phases.find(p => p.id === 'prep').tasks.map(t => t.title)).toEqual(expect.arrayContaining(['Slice 8 kg onions', 'Caramelise onions']));

    await ok('undo_change', { undo_id: saved.undo_id });
    expect(await titles()).toEqual(['Old generated', 'Chef wrote this']);
  });

  test('orders: stock counts and supply details feed the order context; save, tick off, undo, delete', async () => {
    const dish = await data('create_dish', {
      name: 'Order Tomato Salad',
      ingredients: [{ name: 'Order Tomato', allergens: [], quantity: 500, unit: 'g' }, { name: 'Order Basil', allergens: [], quantity: 20, unit: 'g' }],
    });
    const lunch = await data('create_menu', { name: 'Order Lunch' });
    const dinner = await data('create_menu', { name: 'Order Dinner' });
    await ok('add_dish_to_menu', { menu_id: lunch.entityId, dish_id: dish.dish_id, servings: 2 });
    await ok('add_dish_to_menu', { menu_id: dinner.entityId, dish_id: dish.dish_id, servings: 1 });

    const stock = await data('set_stock_levels', { items: [{ name: 'Order Tomato', quantity: 400, unit: 'g' }] });
    await ok('set_ingredient_supply', { items: [{ name: 'Order Tomato', supplier: 'Veg Co', pack_size: 5, pack_unit: 'kg' }] });
    expect((await callTool(token, 'set_ingredient_supply', { items: [{ name: 'Order Tomato', pack_unit: 'crate' }] })).isError).toBe(true);
    expect((await callTool(token, 'set_stock_levels', { items: [{ name: 'Order Nothing', quantity: 1, unit: 'g' }] })).isError).toBe(true);

    const ctx = await data('get_order_context', { menus: [{ menu_id: lunch.entityId }, { menu_name: 'Order Dinner' }] });
    const tomato = ctx.items.find(i => i.name === 'Order Tomato');
    expect(tomato.need).toEqual([{ quantity: 1.5, unit: 'kg' }]);
    expect(tomato.on_hand).toMatchObject({ quantity: 400, unit: 'g' });
    expect(tomato).toMatchObject({ supplier: 'Veg Co', pack: '5 kg' });
    expect(tomato.used_in).toHaveLength(2);

    await ok('undo_change', { undo_id: stock.undo_id });
    expect((await ing('Order Tomato')).id).toBeDefined();
    expect((await db.prepare("SELECT on_hand_qty FROM ingredients WHERE name = 'Order Tomato'").get()).on_hand_qty).toBeNull();

    const saved = await data('save_order', { name: 'Veg Co Friday', for_date: '2031-05-02', items: [
      { ingredient_id: tomato.ingredient_id, quantity: 1.1, unit: 'kg', packs: 1, pack_label: '5 kg box', supplier: 'Veg Co', est_cost: 12 },
      { name: 'Micro herbs', quantity: 2, unit: 'punnet', category: 'produce' },
    ] });
    expect(saved.url).toMatch(/\/app#\/orders\/\d+$/);
    const order = await data('get_order', { order_id: saved.order_id });
    expect(order.items.map(i => [i.name, i.category, i.status])).toEqual([['Order Tomato', 'other', 'to_buy'], ['Micro herbs', 'produce', 'to_buy']]);
    expect(broadcasts.map(b => b.type)).toContain('order_created');

    const ticked = await data('update_order', { order_id: saved.order_id, items: [{ item_id: order.items[0].item_id, status: 'have' }] });
    expect((await data('list_orders', {})).orders.find(o => o.id === saved.order_id).still_to_buy).toBe(1);
    await ok('undo_change', { undo_id: ticked.undo_id });
    expect((await data('get_order', { order_id: saved.order_id })).items[0].status).toBe('to_buy');

    const replaced = await data('save_order', { order_id: saved.order_id, items: [{ name: 'Only line' }] });
    expect((await data('get_order', { order_id: saved.order_id })).items.map(i => i.name)).toEqual(['Only line']);
    await ok('undo_change', { undo_id: replaced.undo_id });
    expect((await data('get_order', { order_id: saved.order_id })).items).toHaveLength(2);

    const deleted = await data('delete_order', { order_id: saved.order_id });
    expect((await callTool(token, 'get_order', { order_id: saved.order_id })).isError).toBe(true);
    await ok('undo_change', { undo_id: deleted.undo_id });
    expect((await data('get_order', { order_id: saved.order_id })).order.name).toBe('Veg Co Friday');
  });

  test('prompts are offered and filled in', async () => {
    const list = (await rpc(token, 'prompts/list')).result.prompts.map(p => p.name);
    expect(list).toEqual(expect.arrayContaining(['enter_chef_sheet', 'update_prices_from_invoice', 'stock_check', 'build_order', 'plan_prep', 'cost_menu', 'allergen_check', 'allergen_audit']));
    const got = (await rpc(token, 'prompts/get', { name: 'allergen_check', arguments: { menu: 'Friday Tasting', allergies: '1 sesame' } })).result;
    expect(got.messages[0].content.text).toContain('Friday Tasting');
    expect(got.messages[0].content.text).toContain('1 sesame');
    const missing = await rpc(token, 'prompts/get', { name: 'cost_menu', arguments: {} });
    expect(missing.error).toBeDefined();
  });
});
