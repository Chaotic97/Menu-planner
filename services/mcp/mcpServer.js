// The Claude connector's MCP server: PlateStack's tool handlers
// (services/ai/aiTools.js) exposed over the Model Context Protocol.
//
// The in-app assistant previewed every change and waited for a confirm click.
// Here the MCP client (Claude) asks the user before running a tool, guided by
// the readOnly / destructive annotations, so handlers run straight away.

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { getImplementedTools, executeToolHandler } = require('../ai/aiTools');
const { restoreSnapshot } = require('../ai/aiHistory');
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
- Changes that return an undo_id can be reversed with undo_change for 24 hours.
- Allergen information matters for guest safety: report it exactly as the tools give it and say when something is unknown.`;

// Stubs whose answer the in-app model used to write. Claude can do these itself
// (allergens come from lookup_dish / get_dish_allergens), so they are not offered.
const HIDDEN = new Set(['check_allergens', 'convert_units', 'suggest_substitution']);
const connectorTools = () => getImplementedTools().filter(t => !HIDDEN.has(t.name));

const isDestructive = (name) => /^(delete|remove|merge)_/.test(name) || name === 'cleanup_recipe';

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
    const readOnly = !!tool.autoApprove;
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
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools() }));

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

module.exports = { createMcpServer, listTools, toToolResult, callTool, INSTRUCTIONS };
