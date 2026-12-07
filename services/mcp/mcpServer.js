// The Claude connector's MCP server: PlateStack's tool handlers
// (services/mcp/tools.js) exposed over the Model Context Protocol.
//
// The in-app assistant previewed every change and waited for a confirm click.
// Here the MCP client (Claude) asks the user before running a tool, guided by
// the readOnly / destructive annotations, so handlers run straight away.

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const {
  ListToolsRequestSchema, CallToolRequestSchema, ListPromptsRequestSchema, GetPromptRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');
const { getImplementedTools, executeToolHandler } = require('./tools');
const { restoreSnapshot } = require('./history');
const pkg = require('../../package.json');

const INSTRUCTIONS = `PlateStack is a chef's menu-planning app (single kitchen, single user).

Data model:
- Dishes have costed ingredients (some rows are section headers), structured directions, allergens, tags and a batch_yield (portions per batch).
- Menus contain dishes (with servings = batches) grouped into courses. A menu's sell_price is per cover; food cost % = food cost / (sell_price x expected covers). Green <=30%, yellow 30-35%, red >35%.
- Ingredients store unit_cost per base unit (per g, per ml or each). People think per kg / per L, so convert when talking about prices.
- Tasks are prep or custom to-dos with due dates. Service notes are daily kitchen notes (shift: all, am, lunch, pm, prep).
- Allergens are the EU 14: celery, gluten, crustaceans, eggs, fish, lupin, milk, molluscs, mustard, nuts, peanuts, sesame, soy, sulphites.

Working with it:
- Find ids with the search_* / list_* / lookup_* tools before changing anything; never guess an id.
- Dates are YYYY-MM-DD in the kitchen's local time; "today" already uses the kitchen's timezone.
- To rewrite a dish's method, read it with lookup_dish, then call cleanup_recipe with the full new list of steps.
- Changes that return an undo_id can be reversed with undo_change for 24 hours. Deleted dishes and menus can be brought back for 7 days (list_deleted, restore_deleted).
- Ingredient names are matched exactly (ignoring case). When a tool lists similar ingredients instead of acting, pick one by ingredient_id or ask; don't create near-duplicates.
- Enter a whole recipe with one create_dish call; rewrite one with set_dish_ingredients and cleanup_recipe. Update prices from an invoice with one update_ingredient_costs call.
- Allergen information matters for guest safety: report it exactly as the tools give it and say when something is unknown.
- Allergens come from three places: keyword detection on the ingredient name, Claude (you), and the chef. Whenever you add an ingredient that is new to PlateStack, give its allergens from your own knowledge (create_dish, set_dish_ingredients, add_ingredient_to_dish, create_ingredient, update_ingredient_costs); they are saved as "suggested by Claude" for the chef to confirm. Think about what composite products contain (pesto, Worcestershire sauce, brioche, stock). To audit existing ingredients, use list_ingredient_allergens and update_ingredient_allergens.
- Prep lists: read get_prep_context, write the list yourself (consolidate shared mise en place, order long cooks first, put each job in a day phase), agree it with the chef, then save_prep_list.
- Orders: record stock counts with set_stock_levels and suppliers / pack sizes with set_ingredient_supply; read get_order_context, work out what to buy (need minus on hand, whole packs, by supplier), agree it, then save_order. Give the chef the link it returns.`;

// Stubs whose answer the in-app model used to write. Claude can do these itself
// (allergens come from lookup_dish / get_dish_allergens), so they are not offered.
const HIDDEN = new Set(['check_allergens', 'convert_units', 'suggest_substitution']);
const connectorTools = () => getImplementedTools().filter(t => !HIDDEN.has(t.name));

// Tools that delete or overwrite. All but delete_* / remove_*_keyword can be undone.
const isDestructive = (name) => /^(delete|remove|merge)_/.test(name)
  || ['cleanup_recipe', 'set_dish_ingredients', 'clear_ingredient_stock', 'save_prep_list'].includes(name);

// Ready-made jobs, offered by Claude as prompts / slash commands.
const PROMPTS = [
  {
    name: 'enter_chef_sheet',
    title: 'Enter a chef sheet',
    description: 'Turn a recipe photo, PDF or chef sheet into a PlateStack dish.',
    arguments: [{ name: 'notes', description: 'Anything to know, e.g. "batch makes 12 portions"', required: false }],
    text: (a) => `I'm attaching a chef sheet / recipe. Enter it into PlateStack as a new dish.

1. Read the whole sheet first. Work out the dish name, category, batch yield (portions per batch), ingredients with quantities and units, section headings, the method, and any allergens it states.
2. Check whether the dish already exists with search_dishes. If it does, ask me whether to replace its ingredients (set_dish_ingredients) or create a copy.
3. Use plain, singular ingredient names ("shallot", "double cream") and put preparation in prep_note. Before creating, check unclear names with search_ingredients so you reuse existing ingredients rather than making near-duplicates.
4. Create it in ONE create_dish call with the full ingredients and directions.
   For every ingredient that is new to PlateStack, give its allergens (EU 14, from your own knowledge; [] if none). Think about composite products: pesto, stock, Worcestershire sauce, bread.
5. Tell me what was created, list the new ingredients that need a cost, and read back the allergens (say which ones you suggested). If any line on the sheet was unreadable or ambiguous, say so instead of guessing.${a.notes ? `\n\nNotes: ${a.notes}` : ''}`,
  },
  {
    name: 'update_prices_from_invoice',
    title: 'Update prices from an invoice',
    description: 'Read a supplier invoice or price list and update ingredient costs.',
    arguments: [],
    text: () => `I'm attaching a supplier invoice / price list. Update PlateStack's ingredient prices from it.

1. Read every line: product, pack size and the price paid (ignore VAT, delivery and deposit lines unless I say otherwise).
2. Map each product to a PlateStack ingredient. Use search_ingredients for anything that isn't an obvious exact match. Don't guess a match for a product you're unsure of.
3. Show me the mapping and the price per kg / L / each before changing anything, and wait for my OK.
4. Then call update_ingredient_costs once with all lines (price for quantity + unit, as the invoice states it).
5. Report what changed, anything not matched, and any price that moved a lot. Mention the undo_id.`,
  },
  {
    name: 'stock_check',
    title: 'Stock check',
    description: 'Count what you have for a menu, so orders only cover what is missing.',
    arguments: [{ name: 'menu', description: 'Menu name', required: true }],
    text: (a) => `Let's do a stock check for the menu "${a.menu}".

1. Get what the menu needs with get_order_context.
2. Go through it by category (walk-in, dry store, ...). I'll tell you what we have, or send a photo; read amounts as well as you can and ask when unsure.
3. Record the counts with set_stock_levels (0 for anything we're out of).
4. Finish with what's short against the menu's needs.`,
  },
  {
    name: 'build_order',
    title: 'Build an order',
    description: 'Work out what to order for one or more menus and save it as an order.',
    arguments: [
      { name: 'menus', description: 'Menu names, with covers if not the usual, e.g. "Friday a la carte 80, Saturday tasting 40"', required: true },
      { name: 'date', description: 'Delivery / shopping day (YYYY-MM-DD)', required: false },
    ],
    text: (a) => `Build an order for: ${a.menus}${a.date ? ` (for ${a.date})` : ''}.

1. Read what they need with get_order_context (one call, all menus).
2. Work out what to order: need minus on hand (convert units sensibly), rounded up to whole packs where a pack size is known, grouped by supplier. Skip anything ticked as in stock unless the count says it is short. Ask me about anything with no stock count if it matters.
3. Show me the order by supplier with quantities, packs and estimated cost, and wait for my OK.
4. Save it with save_order (one per supplier if I ask) and give me the link.
5. If you learned a supplier or pack size along the way, offer to save it with set_ingredient_supply.`,
  },
  {
    name: 'plan_prep',
    title: 'Plan prep',
    description: 'Plan the prep for a menu across the day\'s phases.',
    arguments: [
      { name: 'menu', description: 'Menu name', required: true },
      { name: 'date', description: 'Day to plan (YYYY-MM-DD, default today)', required: false },
    ],
    text: (a) => `Plan prep for the menu "${a.menu}"${a.date ? ` on ${a.date}` : ' today'}.

1. Read get_prep_context${a.date ? ` with date ${a.date}` : ''} (add covers if I gave a number). It has every dish's scaled ingredients and method, the day phases, and what is already planned.
2. Write the prep list like a sous chef would: consolidate shared mise en place across dishes (one "pick and chop 600 g parsley" job, not three), give quantities, order long cooks, braises, doughs and anything that must chill first, and put each job in a day phase. Flag anything that should have started the day before.
3. Show it to me grouped by day phase and wait for my OK or changes.
4. Save it with save_prep_list (one call). Tasks I wrote myself are kept.`,
  },
  {
    name: 'cost_menu',
    title: 'Cost a menu',
    description: 'Food cost and margin for a menu, with what to change.',
    arguments: [{ name: 'menu', description: 'Menu name', required: true }],
    text: (a) => `Cost the menu "${a.menu}".

1. Use get_menu_cost_analysis, and lookup_dish for the most expensive dishes.
2. Give the food cost %, colour-coded as PlateStack does (green ≤30%, yellow 30–35%, red >35%), per dish and for the menu.
3. List ingredients with no cost; they make the numbers wrong.
4. Suggest the changes with the most effect: price, portion, or a cheaper ingredient. Don't change anything without asking.`,
  },
  {
    name: 'allergen_check',
    title: 'Allergen check',
    description: 'Check a menu against guests\' allergies.',
    arguments: [
      { name: 'menu', description: 'Menu name', required: true },
      { name: 'allergies', description: 'Guest allergies, e.g. "2 coeliac, 1 sesame"', required: false },
    ],
    text: (a) => `Do an allergen check on the menu "${a.menu}"${a.allergies ? ` for these guests: ${a.allergies}` : ''}.

1. Use get_menu_allergens and get_dish_allergens. Report allergens exactly as PlateStack gives them, dish by dish, and say which ingredient each comes from.
2. ${a.allergies ? 'For each guest allergy, list the dishes they can and cannot have.' : 'Summarise which of the EU 14 each dish contains.'}
3. Point out anything that looks wrong or missing (an ingredient you'd expect to carry an allergen that isn't flagged, e.g. a sauce containing butter without milk). Don't change allergens without asking; if I agree, use set_ingredient_allergens or add_allergen_keyword.`,
  },
  {
    name: 'allergen_audit',
    title: 'Allergen audit',
    description: 'Check every ingredient\'s allergens with Claude\'s own knowledge, not just name keywords.',
    arguments: [],
    text: () => `Audit the allergens on PlateStack's ingredients.

1. Page through list_ingredient_allergens with unchecked_only (100 at a time; used_only first if there are many).
2. For each ingredient, decide which of the EU 14 it contains from your own knowledge, thinking about composite and branded products (pesto: nuts, milk; Worcestershire sauce: fish; brioche: gluten, eggs, milk; most stock cubes: celery). When a name is too vague to know, say so rather than guessing.
3. Save each page with update_ingredient_allergens (one call per page).
4. At the end, list what you added that keyword detection had missed, any keyword or chef allergens you think are wrong (tell me; don't remove them), and the dishes most affected.`,
  },
];

function listPrompts() {
  return PROMPTS.map(({ name, title, description, arguments: args }) => ({ name, title, description, arguments: args }));
}

function getPrompt(name, args) {
  const prompt = PROMPTS.find(p => p.name === name);
  if (!prompt) throw new Error(`Unknown prompt: ${name}`);
  const values = args && typeof args === 'object' ? args : {};
  for (const arg of prompt.arguments) {
    if (arg.required && !(typeof values[arg.name] === 'string' && values[arg.name].trim())) {
      throw new Error(`The ${prompt.title} prompt needs "${arg.name}".`);
    }
  }
  return {
    description: prompt.description,
    messages: [{ role: 'user', content: { type: 'text', text: prompt.text(values) } }],
  };
}

// cleanup_recipe used to have the in-app model write the new steps. Over MCP,
// Claude writes them, so it takes the steps as input.
const OVERRIDES = {
  cleanup_recipe: {
    description: "Set a dish's directions to a list of steps you have written: to clean up an existing method or write one for a dish that has none. Read the current directions with lookup_dish first and pass the complete new list (it replaces all existing steps and clears legacy chef's notes).",
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        cleaned_directions: {
          type: 'array',
          description: 'The full new list of directions, in order',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['step', 'section'], description: "'section' for a heading, 'step' for an instruction" },
              text: { type: 'string' },
            },
            required: ['text'],
          },
          minItems: 1,
        },
      },
      required: ['dish_id', 'cleaned_directions'],
    },
  },
};

const UNDO_TOOL = {
  name: 'undo_change',
  description: 'Reverse a change made through this connector, using the undo_id it returned (valid for 24 hours).',
  input_schema: {
    type: 'object',
    properties: { undo_id: { type: 'number', description: 'The undo_id from the change to reverse' } },
    required: ['undo_id'],
  },
};

const titleFor = (name) => name.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());

/** MCP tool list built from the existing tool registry. */
function listTools() {
  const tools = connectorTools().map(tool => {
    const override = OVERRIDES[tool.name] || {};
    const readOnly = !!tool.readOnly;
    return {
      name: tool.name,
      title: titleFor(tool.name),
      description: (override.description || tool.description).replace(/\s*\(from page context\)/g, ''),
      inputSchema: override.input_schema || tool.input_schema,
      annotations: {
        title: titleFor(tool.name),
        readOnlyHint: readOnly,
        destructiveHint: !readOnly && isDestructive(tool.name),
        idempotentHint: readOnly,
        openWorldHint: false,
      },
    };
  });
  tools.push({
    name: UNDO_TOOL.name,
    title: 'Undo change',
    description: UNDO_TOOL.description,
    inputSchema: UNDO_TOOL.input_schema,
    annotations: { title: 'Undo change', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  });
  return tools;
}

// Fields that only made sense for the in-app UI.
const UI_ONLY = new Set(['success', 'message', 'description', 'navigateTo', 'needsAiProcessing', 'currentDirections']);

/** Turn a handler's { success, message, ...data } into an MCP tool result. */
function toToolResult(result) {
  if (!result || typeof result !== 'object') {
    return { content: [{ type: 'text', text: 'The tool returned no result.' }], isError: true };
  }
  const data = {};
  for (const [key, value] of Object.entries(result)) {
    if (UI_ONLY.has(key) || value === undefined) continue;
    data[key === 'undoId' ? 'undo_id' : key] = value;
  }
  let text = result.message || result.description || (result.success ? 'Done.' : 'That did not work.');
  if (Object.keys(data).length) text += '\n\n' + JSON.stringify(data, null, 2);
  return { content: [{ type: 'text', text }], isError: result.success !== true };
}

async function callTool(name, args, broadcast) {
  const input = args && typeof args === 'object' ? args : {};
  if (name === UNDO_TOOL.name) {
    const id = Number(input.undo_id);
    if (!Number.isInteger(id) || id <= 0) return toToolResult({ success: false, message: 'undo_id must be a positive whole number.' });
    return toToolResult(await restoreSnapshot(id, broadcast));
  }
  if (!connectorTools().some(t => t.name === name)) {
    return toToolResult({ success: false, message: `Unknown tool: ${name}` });
  }
  return toToolResult(await executeToolHandler(name, input, { preview: false, broadcast }));
}

/**
 * A fresh MCP server for one request (the endpoint is stateless).
 * `broadcast(type, payload)` pushes changes to open PlateStack tabs.
 */
function createMcpServer({ broadcast } = {}) {
  const server = new Server(
    { name: 'platestack', title: 'PlateStack', version: pkg.version },
    { capabilities: { tools: {}, prompts: {} }, instructions: INSTRUCTIONS }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools() }));
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: listPrompts() }));
  server.setRequestHandler(GetPromptRequestSchema, async (request) => getPrompt(request.params.name, request.params.arguments));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
      return await callTool(name, args, broadcast);
    } catch (err) {
      console.error(`[mcp] ${name} failed:`, err);
      return { content: [{ type: 'text', text: `PlateStack hit an error running ${name}: ${err.message}` }], isError: true };
    }
  });

  return server;
}

module.exports = { createMcpServer, listTools, listPrompts, getPrompt, toToolResult, callTool, INSTRUCTIONS };
