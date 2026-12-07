/**
 * PlateStack tools for the Claude connector (served over MCP by mcpServer.js).
 * Each tool has a schema and a handler. Adding a tool = one TOOL_REGISTRY
 * entry plus a handler; mark tools that change nothing with `readOnly: true`.
 *
 * Handlers still accept `opts.preview` from the retired in-app assistant;
 * the connector always calls them with preview: false.
 */

const { getDb } = require('../../db/database');
const { today, addDays: clockAddDays } = require('../clock');
const { saveSnapshot, refreshDishAllergenRows } = require('./history');
const { getDishAllergens, getDishAllergensBatch } = require('../allergenDetector');
const { round2 } = require('../costCalculator');
const { saveIngredients, saveDishTags, saveDishDirections } = require('../dishSave');

// Must match the CHECK constraint on dishes.category in db/schema-pg.sql.
const DISH_CATEGORIES = ['starter', 'main', 'dessert', 'side', 'soup', 'salad', 'bread', 'sauce', 'beverage', 'other'];
const EU_ALLERGENS = ['celery', 'gluten', 'crustaceans', 'eggs', 'fish', 'lupin', 'milk', 'molluscs', 'mustard', 'nuts', 'peanuts', 'sesame', 'soy', 'sulphites'];
/** How allergen sources read to Claude: keyword detection, Claude's suggestion, the chef. */
const ALLERGEN_SOURCE_LABEL = { auto: 'keyword', ai: 'claude', manual: 'chef' };
const MAX_RECIPE_ROWS = 200;
const ALLERGENS_HELP = 'The EU 14 allergens this ingredient contains, from your own knowledge ([] if none). Required for ingredients new to PlateStack. Think about what composite or branded products usually contain (pesto: nuts, milk; Worcestershire sauce: fish; brioche: gluten, eggs, milk). Saved as "suggested by Claude" for the chef to confirm, alongside keyword detection.';
const PRICE_UNITS = ['g', 'kg', 'oz', 'lb', 'ml', 'L', 'each'];
// Must match the CHECK constraint on ingredients.category.
const INGREDIENT_CATEGORIES = ['produce', 'dairy', 'meat', 'seafood', 'dry goods', 'spices', 'oils', 'other'];

// ─── Tool Definitions ────────────────────────────────────────────

const TOOL_REGISTRY = [
  // ─── Create Tools (need confirmation) ──────────────────────────
  {
    name: 'create_menu',
    description: 'Create a new menu in PlateStack. Use when the user wants to make a new menu. Menus can be "event" type (one-off with an optional date) or "standard" type (recurring house menu). Only one standard menu can exist at a time.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name of the menu' },
        description: { type: 'string', description: 'Optional description of the menu' },
        event_date: { type: 'string', description: 'Date for the menu in YYYY-MM-DD format (e.g. "2026-03-15"). Used for event menus to track when the event takes place.' },
        menu_type: { type: 'string', enum: ['event', 'standard'], description: 'Type of menu. "event" (default) for one-off events, "standard" for the recurring house menu. Only one standard menu can exist.' },
        service_style: { type: 'string', enum: ['coursed', 'alacarte'], description: 'Service style. "coursed" for multi-course meals, "alacarte" (default) for à la carte with custom sections.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'create_dish',
    description: 'Create a new dish in PlateStack, optionally with its whole recipe in one call: ingredients (with section headings), method, batch yield, price, tags and allergens. Use it to enter a recipe from a photo, chef sheet or document: pass everything at once rather than adding ingredients one by one. Ingredients are matched to existing ones by exact name (case-insensitive) and created if new; the result lists which were new, since new ingredients have no cost yet. Allergens are also detected from the ingredients automatically. Only create actual food or drink items — never create non-food items like section headers, menu labels, prices, or descriptions as dishes.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name of the dish' },
        category: {
          type: 'string',
          description: 'Category of the dish',
          enum: DISH_CATEGORIES,
        },
        description: { type: 'string', description: 'Brief description of the dish' },
        ingredients: {
          type: 'array',
          maxItems: MAX_RECIPE_ROWS,
          description: 'The ingredient list in order. Each item is an ingredient ({ name, quantity, unit, prep_note }) or a section heading ({ section: "For the sauce" }). The same ingredient may appear more than once (e.g. butter in the sauce and butter to finish).',
          items: {
            type: 'object',
            properties: {
              section: { type: 'string', description: 'A heading that starts a group of ingredients. When set, leave the other fields out.' },
              name: { type: 'string', description: 'Ingredient name, singular and plain (e.g. "shallot", "double cream"). Put preparation in prep_note, not the name.' },
              quantity: { type: 'number', description: 'Amount, for one batch' },
              unit: { type: 'string', description: 'One of g, kg, ml, L, oz, lb, each, bunch, sprig, pinch, tbsp, tsp, cup' },
              prep_note: { type: 'string', description: 'e.g. "finely diced", "to finish"' },
              allergens: { type: 'array', items: { type: 'string', enum: EU_ALLERGENS }, description: ALLERGENS_HELP },
            },
          },
        },
        directions: {
          type: 'array',
          maxItems: MAX_RECIPE_ROWS,
          description: 'The method in order: steps, optionally grouped under section headings.',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['step', 'section'], description: "'section' for a heading, 'step' for an instruction (default)" },
              text: { type: 'string' },
            },
            required: ['text'],
          },
        },
        batch_yield: { type: 'number', description: 'Portions one batch makes (default 1)' },
        suggested_price: { type: 'number', description: 'Menu price per portion, if known' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags such as "vegetarian" or "winter"' },
        allergens: {
          type: 'array',
          items: { type: 'string', enum: EU_ALLERGENS },
          description: 'Allergens the recipe states that ingredient detection might miss. Only list allergens the source actually states.',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'create_task',
    description: 'Create a task or to-do item. Use when the user wants to add a reminder, prep task, or any to-do.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Task title/description' },
        priority: { type: 'string', enum: ['high', 'medium', 'low'], description: 'Task priority' },
        due_date: { type: 'string', description: 'Due date in YYYY-MM-DD format' },
        due_time: { type: 'string', description: 'Due time in HH:MM format' },
        type: { type: 'string', enum: ['prep', 'custom'], description: 'Task type' },
        description: { type: 'string', description: 'Details' },
        day_phase: { type: 'string', description: 'Day phase id to schedule it in on the Today page (see get_today), e.g. "prep"' },
      },
      required: ['title'],
    },
  },
  {
    name: 'create_ingredient',
    description: 'Add a new ingredient to the ingredient library (to change an existing one use update_ingredient, update_ingredient_costs or set_ingredient_allergens). Give its allergens, and its price if known, as "price for quantity unit" (e.g. 4.20 for 1 kg).',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Ingredient name, singular and plain' },
        category: { type: 'string', enum: INGREDIENT_CATEGORIES },
        allergens: { type: 'array', items: { type: 'string', enum: EU_ALLERGENS }, description: ALLERGENS_HELP },
        price: { type: 'number', description: 'Price paid for price_quantity of price_unit' },
        price_quantity: { type: 'number', description: 'How much the price buys (default 1)' },
        price_unit: { type: 'string', enum: PRICE_UNITS },
        supplier: { type: 'string' },
        pack_size: { type: 'number', description: 'Size of the pack it is bought in, e.g. 2.5' },
        pack_unit: { type: 'string', description: 'Unit of the pack size, e.g. kg, L, each' },
      },
      required: ['name', 'allergens'],
    },
  },
  {
    name: 'create_special',
    description: 'Create a weekly special. Links a dish to a specific week for the specials board.',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
        week_start: { type: 'string', description: 'Week start date (YYYY-MM-DD, should be a Monday)' },
        notes: { type: 'string', description: 'Optional notes about the special' },
      },
      required: [],
    },
  },
  {
    name: 'add_dish_to_menu',
    description: 'Add an existing dish to a menu. Requires knowing the dish and menu by name or ID. Can optionally assign to a course/section by name.',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish to add' },
        dish_name: { type: 'string', description: 'Name of the dish (used for fuzzy matching if no ID)' },
        menu_id: { type: 'number', description: 'ID of the menu to add the dish to' },
        menu_name: { type: 'string', description: 'Name of the menu (used for fuzzy matching if no ID)' },
        servings: { type: 'number', description: 'Number of servings/batches. Defaults to 1.' },
        course_name: { type: 'string', description: 'Name of the course/section to assign the dish to. Will match by name or create if not found.' },
      },
      required: [],
    },
  },

  // ─── Update Tools (need confirmation) ──────────────────────────
  {
    name: 'update_dish',
    description: 'Update an existing dish. Can change name, category, description, batch_yield, or suggested_price. Use when user wants to modify dish details.',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish to update' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
        name: { type: 'string', description: 'New name for the dish' },
        category: { type: 'string', enum: ['starter', 'main', 'side', 'dessert', 'sauce', 'bread', 'mise en place', 'other'], description: 'New category' },
        description: { type: 'string', description: 'New description' },
        batch_yield: { type: 'number', description: 'New batch yield (portions per batch)' },
        suggested_price: { type: 'number', description: 'New suggested price' },
      },
      required: [],
    },
  },
  {
    name: 'update_menu',
    description: 'Update an existing menu. Can change name, description, sell_price, expected_covers, or guest_allergies.',
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number', description: 'ID of the menu to update' },
        menu_name: { type: 'string', description: 'Name of the menu (fuzzy matched if no ID)' },
        name: { type: 'string', description: 'New name for the menu' },
        description: { type: 'string', description: 'New description' },
        sell_price: { type: 'number', description: 'New sell price' },
        expected_covers: { type: 'number', description: 'New expected covers' },
        guest_allergies: { type: 'string', description: 'Comma-separated guest allergies (e.g. "gluten,nuts")' },
        event_date: { type: 'string', description: 'New event date (YYYY-MM-DD)' },
      },
      required: [],
    },
  },
  {
    name: 'update_task',
    description: 'Update an existing task. Can change title, description, priority, due_date, due_time, or mark complete/incomplete.',
    input_schema: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: 'ID of the task to update' },
        title: { type: 'string', description: 'New title' },
        description: { type: 'string', description: 'New description' },
        priority: { type: 'string', enum: ['high', 'medium', 'low'], description: 'New priority' },
        due_date: { type: 'string', description: 'New due date (YYYY-MM-DD)' },
        due_time: { type: 'string', description: 'New due time (HH:MM)' },
        completed: { type: 'boolean', description: 'Set completion status' },
        day_phase: { type: 'string', description: 'Day phase id to schedule it in (see get_today); "" to unschedule' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'update_ingredient',
    description: 'Update an existing ingredient. Can change unit_cost, base_unit, or category.',
    input_schema: {
      type: 'object',
      properties: {
        ingredient_id: { type: 'number', description: 'ID of the ingredient' },
        ingredient_name: { type: 'string', description: 'Name of the ingredient (fuzzy matched if no ID)' },
        unit_cost: { type: 'number', description: 'New cost per base unit' },
        base_unit: { type: 'string', description: 'New base unit' },
        category: { type: 'string', description: 'New category' },
      },
      required: [],
    },
  },
  {
    name: 'update_servings',
    description: 'Update the number of servings/batches for a dish on a menu.',
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number', description: 'ID of the menu' },
        menu_name: { type: 'string', description: 'Menu name (fuzzy matched)' },
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Dish name (fuzzy matched)' },
        servings: { type: 'number', description: 'New number of servings/batches' },
      },
      required: ['servings'],
    },
  },
  {
    name: 'update_service_note',
    description: 'Update an existing service note. Can change title, content, shift, or date.',
    input_schema: {
      type: 'object',
      properties: {
        note_id: { type: 'number', description: 'ID of the service note to update' },
        title: { type: 'string', description: 'New title' },
        content: { type: 'string', description: 'New content' },
        shift: { type: 'string', enum: ['all', 'am', 'lunch', 'pm', 'prep'], description: 'New shift' },
        date: { type: 'string', description: 'New date (YYYY-MM-DD)' },
      },
      required: ['note_id'],
    },
  },

  // ─── Delete Tools (need confirmation) ──────────────────────────
  {
    name: 'delete_dish',
    description: 'Delete a dish (soft delete — can be restored). Use when user wants to remove a dish.',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish to delete' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },
  {
    name: 'delete_menu',
    description: 'Delete a menu (soft delete — can be restored). Use when user wants to remove a menu.',
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number', description: 'ID of the menu to delete' },
        menu_name: { type: 'string', description: 'Name of the menu (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },
  {
    name: 'delete_task',
    description: 'Delete a task permanently.',
    input_schema: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: 'ID of the task to delete' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'delete_service_note',
    description: 'Delete a service note permanently.',
    input_schema: {
      type: 'object',
      properties: {
        note_id: { type: 'number', description: 'ID of the service note to delete' },
      },
      required: ['note_id'],
    },
  },
  {
    name: 'remove_dish_from_menu',
    description: 'Remove a dish from a menu.',
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number', description: 'ID of the menu' },
        menu_name: { type: 'string', description: 'Menu name (fuzzy matched)' },
        dish_id: { type: 'number', description: 'ID of the dish to remove' },
        dish_name: { type: 'string', description: 'Dish name (fuzzy matched)' },
      },
      required: [],
    },
  },

  {
    name: 'add_course_to_menu',
    description: 'Add a course or section to a menu. Menus support coursed (multi-course meal) and à la carte (custom sections) modes.',
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number', description: 'ID of the menu' },
        menu_name: { type: 'string', description: 'Menu name (fuzzy matched)' },
        name: { type: 'string', description: 'Name of the course/section (e.g. "Starter", "Small Plates")' },
        notes: { type: 'string', description: 'Optional notes for this course (e.g. timing, service instructions)' },
      },
      required: ['name'],
    },
  },
  {
    name: 'move_dish_to_course',
    description: 'Move a dish to a different course/section within a menu.',
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number', description: 'ID of the menu' },
        menu_name: { type: 'string', description: 'Menu name (fuzzy matched)' },
        dish_id: { type: 'number', description: 'ID of the dish to move' },
        dish_name: { type: 'string', description: 'Dish name (fuzzy matched)' },
        course_name: { type: 'string', description: 'Name of the target course/section' },
      },
      required: ['course_name'],
    },
  },

  // ─── Quick Action Tools (auto-approved) ────────────────────────
  {
    name: 'toggle_favorite',
    description: 'Toggle a dish as favorite/unfavorite.',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },
  {
    name: 'complete_task',
    description: 'Mark a task as complete or incomplete. Shortcut for quickly completing tasks.',
    input_schema: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: 'ID of the task' },
        completed: { type: 'boolean', description: 'true to complete, false to uncomplete. Defaults to true.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'batch_complete_tasks',
    description: 'Mark multiple tasks as complete or incomplete at once.',
    input_schema: {
      type: 'object',
      properties: {
        task_ids: { type: 'array', items: { type: 'number' }, description: 'Array of task IDs to complete/uncomplete' },
        completed: { type: 'boolean', description: 'true to complete, false to uncomplete. Defaults to true.' },
      },
      required: ['task_ids'],
    },
  },
  {
    name: 'duplicate_dish',
    description: 'Duplicate a dish with all its ingredients, directions, allergens, and tags. Creates a copy with "(Copy)" appended to the name.',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish to duplicate' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },

  // ─── Allergen Tools ────────────────────────────────────────────
  {
    name: 'add_allergen',
    description: 'Add a manual allergen flag to a dish. Use when a user says a dish contains an allergen that auto-detection missed.',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
        allergen: { type: 'string', enum: ['celery', 'gluten', 'crustaceans', 'eggs', 'fish', 'lupin', 'milk', 'molluscs', 'mustard', 'nuts', 'peanuts', 'sesame', 'soy', 'sulphites'], description: 'The allergen to add' },
      },
      required: ['allergen'],
    },
  },
  {
    name: 'remove_allergen',
    description: 'Remove an allergen flag from a dish.',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
        allergen: { type: 'string', enum: ['celery', 'gluten', 'crustaceans', 'eggs', 'fish', 'lupin', 'milk', 'molluscs', 'mustard', 'nuts', 'peanuts', 'sesame', 'soy', 'sulphites'], description: 'The allergen to remove' },
      },
      required: ['allergen'],
    },
  },

  // ─── Data Generation Tools ─────────────────────────────────────
  {
    name: 'generate_prep_tasks',
    description: 'Generate prep tasks for a menu. Creates practical prep tasks from all dishes on the menu. Replaces existing auto-generated tasks but preserves manually edited ones.',
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number', description: 'ID of the menu' },
        menu_name: { type: 'string', description: 'Name of the menu (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },
  {
    name: 'cleanup_recipe',
    description: 'Clean up and standardize recipe directions for the current dish. Improves readability, standardizes culinary terminology, and structures steps properly. Only use when user is viewing or editing a specific dish.',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish to clean up (from page context)' },
      },
      required: ['dish_id'],
    },
  },
  {
    name: 'check_allergens',
    description: 'Verify allergens for a dish by analyzing its ingredients. Catches potential allergens the keyword-based detector might miss.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish to check (from page context)' },
      },
      required: ['dish_id'],
    },
  },
  {
    name: 'scale_recipe',
    description: 'Provide smart scaling advice for a recipe. Goes beyond simple multiplication — advises on salt ratios, batch splitting, timing adjustments.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish to scale' },
        target_portions: { type: 'number', description: 'Target number of portions' },
      },
      required: ['dish_id', 'target_portions'],
    },
  },
  {
    name: 'convert_units',
    description: 'Convert between cooking units, including volume-to-weight conversions for specific ingredients.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        ingredient_name: { type: 'string', description: 'The ingredient being converted (needed for volume-to-weight)' },
        from_quantity: { type: 'number', description: 'The quantity to convert' },
        from_unit: { type: 'string', description: 'The unit to convert from (e.g. "cups", "ml", "oz")' },
        to_unit: { type: 'string', description: 'The unit to convert to (e.g. "g", "kg", "ml")' },
      },
      required: ['from_quantity', 'from_unit'],
    },
  },
  {
    name: 'add_service_note',
    description: 'Create a service note for the kitchen. Use for daily notes, reminders, or shift-specific information.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Note title' },
        content: { type: 'string', description: 'Note content' },
        date: { type: 'string', description: 'Date in YYYY-MM-DD format. Defaults to today.' },
        shift: { type: 'string', enum: ['all', 'am', 'lunch', 'pm', 'prep'], description: 'Which shift this note applies to' },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'search_dishes',
    description: 'Search for dishes by name or description. Use when the user is looking for a specific dish.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query to match against dish names and descriptions' },
      },
      required: ['query'],
    },
  },
  {
    name: 'lookup_dish',
    description: 'Get full details of a specific dish including ingredients, allergens, directions, and cost. Use when the user asks about a specific dish.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },
  {
    name: 'lookup_menu',
    description: 'Get full details of a menu including dishes, costs, and allergen info. Use when the user asks about a specific menu.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number', description: 'ID of the menu' },
        menu_name: { type: 'string', description: 'Name of the menu (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },
  {
    name: 'search_ingredients',
    description: 'Search for ingredients by name. Returns matching ingredients with cost and which dishes use them.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query for ingredient name' },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_tasks',
    description: 'Search tasks and to-do items. Can filter by type, status, priority, or search by title.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query for task title' },
        type: { type: 'string', enum: ['prep', 'custom'], description: 'Filter by task type' },
        completed: { type: 'boolean', description: 'Filter by completion status' },
        overdue: { type: 'boolean', description: 'Only show overdue tasks' },
      },
      required: [],
    },
  },
  {
    name: 'search_service_notes',
    description: 'Search service notes by date, shift, or content.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Filter by date (YYYY-MM-DD)' },
        shift: { type: 'string', enum: ['all', 'am', 'lunch', 'pm', 'prep'], description: 'Filter by shift' },
        query: { type: 'string', description: 'Search in title/content' },
      },
      required: [],
    },
  },
  {
    name: 'get_shopping_list',
    description: 'Get the shopping list for a specific menu. Shows aggregated ingredients with quantities and costs.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number', description: 'ID of the menu' },
        menu_name: { type: 'string', description: 'Name of the menu (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },
  {
    name: 'get_system_summary',
    description: 'Get a high-level summary of the PlateStack system: dish count, menu count, task counts, ingredient count, and recent activity.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },

  // ─── Additional Data Access Tools (auto-approved) ──────────────
  {
    name: 'list_menus',
    description: 'List all menus in the system. Useful when user asks "what menus do I have?" or needs to pick a menu.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'list_dishes',
    description: 'List dishes, optionally filtered by category or favorites. Use when user asks "show me all starters" or "what dishes do I have?".',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['starter', 'main', 'side', 'dessert', 'sauce', 'bread', 'mise en place', 'other'], description: 'Filter by category' },
        favorite: { type: 'boolean', description: 'Only show favorites' },
        tag: { type: 'string', description: 'Filter by tag name' },
      },
      required: [],
    },
  },
  {
    name: 'lookup_ingredient',
    description: 'Get full details of a specific ingredient including cost and which dishes use it.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        ingredient_id: { type: 'number', description: 'ID of the ingredient' },
        ingredient_name: { type: 'string', description: 'Name of the ingredient (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },
  {
    name: 'list_specials',
    description: 'List weekly specials, optionally for a specific week.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        week_start: { type: 'string', description: 'Week start date (YYYY-MM-DD). If omitted, shows current week.' },
      },
      required: [],
    },
  },
  {
    name: 'list_tags',
    description: 'List all tags used across dishes.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'get_menu_cost_analysis',
    description: 'Analyze food costs for a menu. Shows each dish cost, food cost percentages, and highlights dishes over the 35% threshold. Use when user asks about profitability, costs, or pricing.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number', description: 'ID of the menu' },
        menu_name: { type: 'string', description: 'Name of the menu (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },
  {
    name: 'get_dish_allergens',
    description: 'Get all allergens for a specific dish. Shows both auto-detected and manually added allergens.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },
  {
    name: 'get_menu_allergens',
    description: 'Get a complete allergen breakdown for an entire menu — shows which dishes contain which allergens. Critical for guest allergy management.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number', description: 'ID of the menu' },
        menu_name: { type: 'string', description: 'Name of the menu (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },

  // ─── Advisory Tools (text-only, auto-approved) ─────────────────
  {
    name: 'suggest_dish_pairings',
    description: 'Suggest dish pairings and menu composition ideas. Provides culinary advice based on flavour profiles, textures, and balance.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of a dish to pair with' },
        dish_name: { type: 'string', description: 'Name of a dish to pair with (fuzzy matched if no ID)' },
        context: { type: 'string', description: 'Additional context like cuisine, event type, dietary requirements' },
      },
      required: [],
    },
  },
  {
    name: 'dietary_analysis',
    description: 'Analyze a menu for dietary suitability. Checks if a menu works for specific diets (vegan, vegetarian, gluten-free, etc.) and suggests modifications.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number', description: 'ID of the menu to analyze' },
        menu_name: { type: 'string', description: 'Name of the menu (fuzzy matched if no ID)' },
        diet: { type: 'string', description: 'Diet to check for (e.g. "vegan", "vegetarian", "gluten-free", "dairy-free", "keto")' },
      },
      required: [],
    },
  },
  {
    name: 'suggest_substitution',
    description: 'Suggest ingredient substitutions for allergens, dietary requirements, or cost savings. Provides professional alternatives with quantity adjustments.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        ingredient_name: { type: 'string', description: 'The ingredient to find a substitute for' },
        reason: { type: 'string', description: 'Why a substitution is needed (e.g. "allergen:nuts", "vegan", "cheaper", "unavailable")' },
        dish_context: { type: 'string', description: 'What dish the ingredient is used in, for context-appropriate suggestions' },
      },
      required: ['ingredient_name'],
    },
  },
  {
    name: 'suggest_price',
    description: 'Suggest a sell price for a dish based on its food cost and target food cost percentage. Provides pricing analysis and recommendations.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish to price' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
        target_food_cost_percent: { type: 'number', description: 'Target food cost percentage (default 30)' },
      },
      required: [],
    },
  },

  // ─── Recipe Building Tools ─────────────────────────────────────
  {
    name: 'add_ingredient_to_dish',
    description: 'Add one ingredient row to an existing dish (for a new dish, pass the whole ingredient list to create_dish instead). The ingredient is matched by exact name, ignoring case. If there is no exact match but similar ingredients exist, nothing is added and the similar ones are listed: call again with ingredient_id to use one of them, or create_new: true to add a new ingredient. A dish may list the same ingredient more than once (e.g. butter in the sauce and butter to finish).',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
        ingredient_name: { type: 'string', description: 'Name of the ingredient to add' },
        ingredient_id: { type: 'number', description: 'ID of an existing ingredient to use (from search_ingredients or a previous suggestion)' },
        create_new: { type: 'boolean', description: 'Create ingredient_name as a new ingredient even though similar ones exist' },
        quantity: { type: 'number', description: 'Quantity of the ingredient, for one batch' },
        unit: { type: 'string', description: 'One of g, kg, ml, L, oz, lb, each, bunch, sprig, pinch, tbsp, tsp, cup' },
        prep_note: { type: 'string', description: 'Prep instructions (e.g. "diced", "julienned", "to finish")' },
        allergens: { type: 'array', items: { type: 'string', enum: EU_ALLERGENS }, description: ALLERGENS_HELP },
      },
    },
  },
  {
    name: 'remove_ingredient_from_dish',
    description: 'Remove one ingredient row from a dish. The ingredient is matched by exact name (ignoring case) or ingredient_id. If the dish lists that ingredient more than once, pass prep_note or quantity to say which row; otherwise the rows are listed and nothing is removed.',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
        ingredient_name: { type: 'string', description: 'Name of the ingredient to remove' },
        ingredient_id: { type: 'number', description: 'ID of the ingredient to remove (if known)' },
        prep_note: { type: 'string', description: 'Prep note of the row to remove, when the ingredient appears more than once' },
        quantity: { type: 'number', description: 'Quantity of the row to remove, when the ingredient appears more than once' },
      },
    },
  },
  {
    name: 'add_direction_to_dish',
    description: 'Add a direction step or section header to a dish recipe. Appends at the end by default. Use when the user says "add a step: rest the dough for 30 minutes".',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
        text: { type: 'string', description: 'The direction step text or section header title' },
        type: { type: 'string', enum: ['step', 'section'], description: 'Whether this is a step or a section header. Defaults to step.' },
        position: { type: 'number', description: 'Position to insert at (0-indexed). If omitted, appends at end.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'add_tag',
    description: 'Add a tag to a dish. Creates the tag if it doesn\'t exist. Use when the user says "tag this as summer menu" or "add the brunch tag".',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
        tag: { type: 'string', description: 'Tag name to add' },
      },
      required: ['tag'],
    },
  },
  {
    name: 'remove_tag',
    description: 'Remove a tag from a dish.',
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Name of the dish (fuzzy matched if no ID)' },
        tag: { type: 'string', description: 'Tag name to remove' },
      },
      required: ['tag'],
    },
  },

  // ─── Database Query Tool ───────────────────────────────────────
  {
    name: 'query_database',
    description: `Run a read-only SQL query against the PlateStack database. Use this for analytical questions, aggregations, or any data question that other tools can't answer directly. Only SELECT statements are allowed — no mutations.

Available tables and key columns:
- dishes: id, name, description, category, chefs_notes, suggested_price, is_favorite, batch_yield, deleted_at, created_at, updated_at
- ingredients: id, name, unit_cost, base_unit, category
- dish_ingredients: dish_id, ingredient_id, quantity, unit, prep_note, sort_order (a dish may list the same ingredient more than once)
- dish_section_headers: id, dish_id, label, sort_order
- ingredient_allergens: ingredient_id, allergen, source ('auto' keyword / 'ai' suggested by Claude / 'manual' chef) — allergens are tracked per ingredient
- dish_allergens: dish_id, allergen, source ('manual') — dish-level manual overrides only
- dish_directions: id, dish_id, type ('step'/'section'), text, sort_order
- dish_substitutions: dish_id, allergen, original_ingredient, substitute_ingredient, notes
- dish_tags: dish_id, tag_id
- tags: id, name
- menus: id, name, description, is_active, sell_price, expected_covers, guest_allergies, menu_type, event_date, deleted_at, created_at
- menu_dishes: menu_id, dish_id, sort_order, servings
- weekly_specials: id, dish_id, week_start, week_end, notes, is_active
- tasks: id, menu_id, source_dish_id, type ('prep'/'custom'), title, description, priority ('high'/'medium'/'low'), due_date, due_time, completed, completed_at, source ('auto'/'manual'), created_at
- service_notes: id, date, shift ('all'/'am'/'lunch'/'pm'/'prep'), title, content, created_at
- allergen_keywords: keyword, allergen

IMPORTANT: Always filter dishes/menus with "deleted_at IS NULL" unless specifically looking for deleted items.`,
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'The SELECT query to run. Must be a read-only SELECT statement.' },
        explanation: { type: 'string', description: 'Brief explanation of what this query answers (for the user)' },
      },
      required: ['sql'],
    },
  },

  // ─── Ingredient Management Tools ──────────────────────────────
  {
    name: 'find_duplicate_ingredients',
    description: 'Find potential duplicate ingredients in the database. Returns groups of ingredients that look like the same thing (e.g. "Olive Oil" and "olive oil, extra virgin"). Use when the user wants to clean up or audit their ingredient list.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        threshold: { type: 'string', enum: ['strict', 'moderate', 'loose'], description: 'How aggressively to match. "strict" = near-identical names, "moderate" = likely same ingredient, "loose" = possibly related. Default: moderate.' },
      },
      required: [],
    },
  },
  {
    name: 'merge_ingredients',
    description: 'Merge two ingredients into one. All dish recipes using the source ingredient will be updated to use the target ingredient instead. The source ingredient is then deleted. Use when the user wants to consolidate duplicate ingredients.',
    input_schema: {
      type: 'object',
      properties: {
        source_id: { type: 'number', description: 'ID of the ingredient to merge FROM (will be deleted)' },
        source_name: { type: 'string', description: 'Name of the source ingredient (fuzzy matched if no ID)' },
        target_id: { type: 'number', description: 'ID of the ingredient to merge INTO (will be kept)' },
        target_name: { type: 'string', description: 'Name of the target ingredient (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },
  {
    name: 'delete_ingredient',
    description: 'Delete an ingredient from the system. Only works if the ingredient is not used in any dish recipe. Use merge_ingredients instead if the ingredient is in use.',
    input_schema: {
      type: 'object',
      properties: {
        ingredient_id: { type: 'number', description: 'ID of the ingredient to delete' },
        ingredient_name: { type: 'string', description: 'Name of the ingredient (fuzzy matched if no ID)' },
      },
      required: [],
    },
  },
  // ─── Recipe editing & pricing ─────────────────────────────────
  {
    name: 'set_dish_ingredients',
    description: "Replace a dish's whole ingredient list (rows and section headings) in one call: use it to rewrite a recipe from an updated sheet, reorder ingredients, or change several quantities at once. Read the current list with lookup_dish first and pass the complete new list. Matching and new-ingredient handling are the same as create_dish. Can be undone with undo_change.",
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Exact name of the dish (if no ID)' },
        ingredients: {
          type: 'array',
          maxItems: MAX_RECIPE_ROWS,
          description: 'The complete new ingredient list, in order. Items are { name, quantity, unit, prep_note } or { section: "heading" }.',
          items: {
            type: 'object',
            properties: {
              section: { type: 'string' },
              name: { type: 'string' },
              quantity: { type: 'number' },
              unit: { type: 'string' },
              prep_note: { type: 'string' },
              allergens: { type: 'array', items: { type: 'string', enum: EU_ALLERGENS }, description: ALLERGENS_HELP },
            },
          },
        },
      },
      required: ['ingredients'],
    },
  },
  {
    name: 'update_dish_ingredient',
    description: "Change one ingredient row on a dish: its quantity, unit or prep note. Pick the row by ingredient name (exact) or ingredient_id; if the dish lists the ingredient more than once, also pass match_prep_note or match_quantity. Can be undone with undo_change.",
    input_schema: {
      type: 'object',
      properties: {
        dish_id: { type: 'number', description: 'ID of the dish' },
        dish_name: { type: 'string', description: 'Exact name of the dish (if no ID)' },
        ingredient_name: { type: 'string', description: 'Name of the ingredient on the dish' },
        ingredient_id: { type: 'number', description: 'ID of the ingredient on the dish' },
        match_prep_note: { type: 'string', description: "The row's current prep note, when the ingredient appears more than once" },
        match_quantity: { type: 'number', description: "The row's current quantity, when the ingredient appears more than once" },
        quantity: { type: 'number', description: 'New quantity' },
        unit: { type: 'string', description: 'New unit' },
        prep_note: { type: 'string', description: 'New prep note ("" to clear)' },
      },
    },
  },
  {
    name: 'update_ingredient_costs',
    description: "Set the purchase price of many ingredients at once, e.g. from a supplier invoice or price list. Give each price as the invoice states it: price for a quantity and unit (\"£18.40 for 2.5 kg\" → price 18.40, quantity 2.5, unit kg; \"£3.20 per L\" → price 3.20, unit L). PlateStack converts to its per-gram / per-ml / per-each cost. Ingredients are matched by exact name (case-insensitive) or ingredient_id; unmatched lines are reported with similar ingredients and not changed, unless create_missing is true. Can be undone with undo_change.",
    input_schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          maxItems: MAX_RECIPE_ROWS,
          items: {
            type: 'object',
            properties: {
              ingredient_id: { type: 'number' },
              name: { type: 'string', description: 'Ingredient name as it is (or should be) in PlateStack, not the supplier product code' },
              price: { type: 'number', description: 'Price paid for `quantity` of `unit`' },
              quantity: { type: 'number', description: 'How much the price buys (default 1)' },
              unit: { type: 'string', enum: PRICE_UNITS, description: 'Unit the quantity is in' },
              category: { type: 'string', enum: INGREDIENT_CATEGORIES, description: 'Category, used only when creating a missing ingredient' },
              allergens: { type: 'array', items: { type: 'string', enum: EU_ALLERGENS }, description: 'Required when creating a missing ingredient. ' + ALLERGENS_HELP },
            },
            required: ['price', 'unit'],
          },
        },
        create_missing: { type: 'boolean', description: 'Create ingredients that do not exist yet instead of reporting them' },
      },
      required: ['items'],
    },
  },

  // ─── Stock ─────────────────────────────────────────────────────
  {
    name: 'set_ingredient_stock',
    description: 'Mark ingredients as in stock ("we have it") or out of stock. In-stock items are greyed out on shopping lists. Ingredients are matched by exact name or ingredient_id. Can be undone with undo_change.',
    input_schema: {
      type: 'object',
      properties: {
        ingredients: {
          type: 'array',
          maxItems: MAX_RECIPE_ROWS,
          description: 'Ingredient names or ids',
          items: { type: 'object', properties: { ingredient_id: { type: 'number' }, name: { type: 'string' } } },
        },
        in_stock: { type: 'boolean', description: 'true = we have it, false = need to buy' },
      },
      required: ['ingredients', 'in_stock'],
    },
  },
  {
    name: 'clear_ingredient_stock',
    description: 'Mark every ingredient as out of stock, to start a fresh stock check (the same as "Clear stock" on the Shopping page). Can be undone with undo_change.',
    input_schema: { type: 'object', properties: {} },
  },

  // ─── Ingredient allergens ──────────────────────────────────────
  {
    name: 'set_ingredient_allergens',
    description: "Correct the allergens on an ingredient (which flows to every dish that uses it). `add` flags allergens manually; `remove` clears them. Allergens detected from a keyword in the ingredient's name come back the next time detection runs unless that keyword is changed: the result says which keyword. Can be undone with undo_change.",
    input_schema: {
      type: 'object',
      properties: {
        ingredient_id: { type: 'number' },
        ingredient_name: { type: 'string', description: 'Exact ingredient name (if no ID)' },
        add: { type: 'array', items: { type: 'string', enum: EU_ALLERGENS } },
        remove: { type: 'array', items: { type: 'string', enum: EU_ALLERGENS } },
      },
    },
  },
  {
    name: 'list_ingredient_allergens',
    description: "Ingredients with their allergens and where each came from: keyword (detected from the name), claude (suggested by Claude, not yet confirmed) or chef (set by the chef). Use it to audit allergens: page through with unchecked_only, decide each ingredient's EU 14 allergens from your own knowledge, and save them with update_ingredient_allergens.",
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        unchecked_only: { type: 'boolean', description: 'Only ingredients Claude has not checked yet (default false)' },
        search: { type: 'string', description: 'Only names containing this text' },
        used_only: { type: 'boolean', description: 'Only ingredients used in at least one dish' },
        offset: { type: 'number', description: 'Skip this many (for paging)' },
        limit: { type: 'number', description: 'At most this many (default 100, max 150)' },
      },
    },
  },
  {
    name: 'update_ingredient_allergens',
    description: "Save the allergens you assign to many ingredients at once (for an allergen audit). For each ingredient give the complete list of EU 14 allergens it contains ([] if none): they are saved as \"suggested by Claude\" for the chef to confirm, replacing Claude's earlier suggestions. Keyword-detected and chef-set allergens are kept; the result lists any you disagree with so you can tell the chef. Every dish using these ingredients is updated. Can be undone with undo_change.",
    input_schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          maxItems: 150,
          items: {
            type: 'object',
            properties: {
              ingredient_id: { type: 'number' },
              name: { type: 'string', description: 'Exact ingredient name (if no id)' },
              allergens: { type: 'array', items: { type: 'string', enum: EU_ALLERGENS } },
            },
            required: ['allergens'],
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'list_allergen_keywords',
    description: 'List the keywords that auto-detect allergens from ingredient names (e.g. "butter" → milk). Filter by allergen or by text.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        allergen: { type: 'string', enum: EU_ALLERGENS },
        search: { type: 'string', description: 'Only keywords containing this text' },
      },
    },
  },
  {
    name: 'add_allergen_keyword',
    description: 'Add a keyword that marks any ingredient whose name contains it (as a whole word) with an allergen, e.g. "tahini" → sesame. Existing ingredients and their dishes are re-checked straight away; the result lists the ingredients that gained the allergen.',
    input_schema: {
      type: 'object',
      properties: {
        keyword: { type: 'string' },
        allergen: { type: 'string', enum: EU_ALLERGENS },
      },
      required: ['keyword', 'allergen'],
    },
  },
  {
    name: 'remove_allergen_keyword',
    description: 'Remove an allergen keyword (e.g. one that causes false matches). Ingredients and dishes are re-checked straight away; the result lists ingredients that lost an allergen. Allergens set manually are not affected.',
    input_schema: {
      type: 'object',
      properties: {
        keyword: { type: 'string' },
        allergen: { type: 'string', enum: EU_ALLERGENS, description: 'Only remove the keyword for this allergen' },
      },
      required: ['keyword'],
    },
  },

  // ─── Deleted items, courses, specials, today ──────────────────
  {
    name: 'list_deleted',
    description: 'List dishes and menus deleted in the last 7 days (after that they are removed for good). Use restore_deleted to bring one back.',
    readOnly: true,
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'restore_deleted',
    description: 'Bring back a deleted dish or menu (within 7 days of deletion). Get the id from list_deleted.',
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['dish', 'menu'] },
        id: { type: 'number' },
      },
      required: ['type', 'id'],
    },
  },
  {
    name: 'update_course',
    description: 'Rename a course (or section) on a menu, or change its notes. Course ids are shown by lookup_menu.',
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number' },
        menu_name: { type: 'string', description: 'Exact menu name (if no ID)' },
        course_id: { type: 'number' },
        name: { type: 'string', description: 'New name' },
        notes: { type: 'string', description: 'New notes ("" to clear)' },
      },
      required: ['course_id'],
    },
  },
  {
    name: 'delete_course',
    description: 'Delete a course (or section) from a menu. Its dishes stay on the menu, unassigned.',
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number' },
        menu_name: { type: 'string', description: 'Exact menu name (if no ID)' },
        course_id: { type: 'number' },
      },
      required: ['course_id'],
    },
  },
  {
    name: 'reorder_courses',
    description: "Put a menu's courses in a new order. Pass every course id of the menu, in the order wanted (ids from lookup_menu).",
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number' },
        menu_name: { type: 'string', description: 'Exact menu name (if no ID)' },
        course_ids: { type: 'array', items: { type: 'number' } },
      },
      required: ['course_ids'],
    },
  },
  {
    name: 'reorder_menu_dishes',
    description: 'Put dishes on a menu in a new order, optionally moving them into a course at the same time. Pass dish ids in the order wanted; dishes not listed keep their place after them.',
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number' },
        menu_name: { type: 'string', description: 'Exact menu name (if no ID)' },
        dish_ids: { type: 'array', items: { type: 'number' } },
        course_id: { type: 'number', description: 'Put all listed dishes in this course' },
      },
      required: ['dish_ids'],
    },
  },
  {
    name: 'update_special',
    description: 'Change a weekly special: its dish, notes, week, or end it early (is_active false). Special ids come from list_specials.',
    input_schema: {
      type: 'object',
      properties: {
        special_id: { type: 'number' },
        dish_id: { type: 'number' },
        notes: { type: 'string' },
        week_start: { type: 'string', description: 'YYYY-MM-DD' },
        week_end: { type: 'string', description: 'YYYY-MM-DD' },
        is_active: { type: 'boolean' },
      },
      required: ['special_id'],
    },
  },
  {
    name: 'delete_special',
    description: 'Delete a weekly special.',
    input_schema: {
      type: 'object',
      properties: { special_id: { type: 'number' } },
      required: ['special_id'],
    },
  },
  {
    name: 'get_today',
    description: "The kitchen's day as the Today page shows it: tasks grouped by day phase (admin, prep, service, ...), unscheduled tasks, overdue tasks, the task marked next, progress, and the day's service notes. Defaults to today.",
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: { date: { type: 'string', description: 'YYYY-MM-DD (default today)' } },
    },
  },
  {
    name: 'update_day_phases',
    description: "Set the phases the kitchen day is split into on the Today page (e.g. Admin 12:00-14:30, Prep 14:30-17:00, Service 17:00-21:00). Pass the complete list. Keep an existing phase's id so tasks already in it stay there.",
    input_schema: {
      type: 'object',
      properties: {
        phases: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Short id, e.g. "prep"' },
              name: { type: 'string' },
              start: { type: 'string', description: 'HH:MM' },
              end: { type: 'string', description: 'HH:MM' },
            },
            required: ['id', 'name', 'start', 'end'],
          },
          minItems: 1,
        },
      },
      required: ['phases'],
    },
  },

  // ─── Prep lists (written by Claude) ────────────────────────────
  {
    name: 'get_prep_context',
    description: "Everything needed to write a menu's prep list: each dish with its batches, portions, ingredients scaled to the batches being made, and method; the prep tasks already planned for the menu; and the kitchen's day phases. Read this, write the prep list yourself (consolidate shared mise en place across dishes, order long cooks and chilling first, put each job in a day phase), show it to the chef, then save it with save_prep_list.",
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number' },
        menu_name: { type: 'string' },
        covers: { type: 'number', description: "Covers to prep for, if not the menu's expected covers (scales every dish)" },
        date: { type: 'string', description: 'Day the prep is for, YYYY-MM-DD (default today)' },
      },
    },
  },
  {
    name: 'save_prep_list',
    description: "Save a prep list you have written as prep tasks (shown on the Prep list and Today pages). Replaces the menu's unfinished auto-generated and Claude-written prep tasks for that day; tasks the chef wrote or edited, and finished tasks, are kept. Give each task a day_phase (see get_prep_context) so it lands in the right part of the day. Can be undone with undo_change.",
    input_schema: {
      type: 'object',
      properties: {
        menu_id: { type: 'number' },
        menu_name: { type: 'string' },
        date: { type: 'string', description: 'Day the tasks are due, YYYY-MM-DD (default today). A task can override it with its own due_date (e.g. a day-before job).' },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_RECIPE_ROWS,
          description: 'In the order they should be done',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short and actionable, e.g. "Brunoise 2 kg shallots"' },
              description: { type: 'string', description: 'Detail: which dishes it serves, method notes, holding' },
              dish_ids: { type: 'array', items: { type: 'number' }, description: 'Dishes this job is for (the first is linked)' },
              day_phase: { type: 'string', description: 'Day phase id from get_prep_context' },
              due_date: { type: 'string', description: 'YYYY-MM-DD if not the list date' },
              due_time: { type: 'string', description: 'HH:MM if it must be done by a time' },
              priority: { type: 'string', enum: ['high', 'medium', 'low'] },
              quantity: { type: 'number' },
              unit: { type: 'string' },
            },
            required: ['title'],
          },
        },
      },
      required: ['tasks'],
    },
  },

  // ─── Ordering (stock, suppliers, purchase orders) ──────────────
  {
    name: 'get_order_context',
    description: "What one or more menus need, to build an order: every ingredient's total quantity across the menus (scaled to covers), with what is on hand from the last stock count, the in-stock tick, supplier, pack size and price. Read this, work out what to order (need minus on hand, rounded up to whole packs, grouped by supplier), show it to the chef, then save it with save_order.",
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: {
        menus: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              menu_id: { type: 'number' },
              menu_name: { type: 'string' },
              covers: { type: 'number', description: "Covers, if not the menu's expected covers" },
            },
          },
        },
      },
      required: ['menus'],
    },
  },
  {
    name: 'set_stock_levels',
    description: 'Record a stock count: how much of each ingredient is on hand right now (e.g. from what the chef tells you or a photo of the walk-in). A quantity of 0 means none left. Ingredients are matched by exact name or ingredient_id. Can be undone with undo_change.',
    input_schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_RECIPE_ROWS,
          items: {
            type: 'object',
            properties: {
              ingredient_id: { type: 'number' },
              name: { type: 'string' },
              quantity: { type: 'number' },
              unit: { type: 'string', description: 'g, kg, ml, L, each, or a pack word like "case"' },
            },
            required: ['quantity', 'unit'],
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'set_ingredient_supply',
    description: 'Set where ingredients come from and how they are sold: supplier and pack size (e.g. 2.5 kg bag, 12 each case). Used to round orders up to whole packs and group them by supplier. Can be undone with undo_change.',
    input_schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_RECIPE_ROWS,
          items: {
            type: 'object',
            properties: {
              ingredient_id: { type: 'number' },
              name: { type: 'string' },
              supplier: { type: 'string', description: '"" to clear' },
              pack_size: { type: 'number', description: 'Amount in one pack (0 to clear)' },
              pack_unit: { type: 'string', description: 'Unit of pack_size: g, kg, ml, L or each' },
            },
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'save_order',
    description: "Save an order you have worked out, so the chef can tick it off and print it on the Orders page. Give it a name (e.g. \"Thursday veg - Smith's\") and the lines to buy. Pass order_id to replace the lines of an existing order. Returns a link to the order. Can be undone with undo_change.",
    input_schema: {
      type: 'object',
      properties: {
        order_id: { type: 'number', description: 'Replace this order instead of creating one' },
        name: { type: 'string' },
        for_date: { type: 'string', description: 'Delivery / shopping day, YYYY-MM-DD' },
        notes: { type: 'string' },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 300,
          items: {
            type: 'object',
            properties: {
              ingredient_id: { type: 'number', description: 'PlateStack ingredient, if there is one' },
              name: { type: 'string', description: 'What to buy (defaults to the ingredient name)' },
              quantity: { type: 'number' },
              unit: { type: 'string' },
              packs: { type: 'number', description: 'Number of packs to order' },
              pack_label: { type: 'string', description: 'e.g. "2.5 kg bag"' },
              supplier: { type: 'string' },
              category: { type: 'string', enum: INGREDIENT_CATEGORIES },
              est_cost: { type: 'number' },
              note: { type: 'string' },
            },
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'list_orders',
    description: 'Saved orders, newest first, with how many lines are still to buy.',
    readOnly: true,
    input_schema: {
      type: 'object',
      properties: { include_done: { type: 'boolean', description: 'Include finished orders (default false)' } },
    },
  },
  {
    name: 'get_order',
    description: 'One saved order with all its lines and their status (to_buy, ordered, have).',
    readOnly: true,
    input_schema: { type: 'object', properties: { order_id: { type: 'number' } }, required: ['order_id'] },
  },
  {
    name: 'update_order',
    description: 'Tick off order lines (status to_buy / ordered / have, or a new quantity or note), rename the order, or mark the whole order done.',
    input_schema: {
      type: 'object',
      properties: {
        order_id: { type: 'number' },
        name: { type: 'string' },
        status: { type: 'string', enum: ['open', 'done'] },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              item_id: { type: 'number' },
              status: { type: 'string', enum: ['to_buy', 'ordered', 'have'] },
              quantity: { type: 'number' },
              packs: { type: 'number' },
              note: { type: 'string' },
            },
            required: ['item_id'],
          },
        },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'delete_order',
    description: 'Delete a saved order and its lines.',
    input_schema: { type: 'object', properties: { order_id: { type: 'number' } }, required: ['order_id'] },
  },
];

// ─── Tool Handlers ───────────────────────────────────────────────

const handlers = {
  async create_menu(input, opts) {
    const menuType = input.menu_type || 'event';
    const eventDate = menuType === 'event' ? (input.event_date || null) : null;

    // Validate event_date format if provided
    if (eventDate && !/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
      return {
        description: 'Invalid date format',
        message: 'The date must be in YYYY-MM-DD format (e.g. "2026-03-15").',
      };
    }

    if (opts.preview) {
      let desc = `Create ${menuType} menu: "${input.name}"`;
      if (eventDate) desc += ` on ${eventDate}`;
      if (input.description) desc += ` — ${input.description}`;
      let msg = `I'll create a new ${menuType} menu called "${input.name}"`;
      if (eventDate) msg += ` scheduled for ${eventDate}`;
      msg += '.';
      return { description: desc, message: msg };
    }

    const db = await getDb();

    // If creating a standard menu, demote any existing standard menu to event
    if (menuType === 'standard') {
      await db.prepare("UPDATE menus SET menu_type = 'event' WHERE menu_type = 'standard' AND deleted_at IS NULL").run();
    }

    const serviceStyle = input.service_style || 'alacarte';
    const result = await db.prepare(
      'INSERT INTO menus (name, description, menu_type, event_date, service_style) VALUES (?, ?, ?, ?, ?)'
    ).run(input.name, input.description || '', menuType, eventDate, serviceStyle);
    const id = result.lastInsertRowid;
    const undoId = await saveSnapshot('menu', id, 'create', null);

    if (opts.broadcast) opts.broadcast('menu_created', { id });

    return {
      success: true,
      message: `Menu "${input.name}" created${eventDate ? ` for ${eventDate}` : ''}.`,
      entityType: 'menu',
      entityId: id,
      undoId,
      navigateTo: `#/menus/${id}`,
    };
  },

  async create_dish(input, opts) {
    if (opts.preview) {
      return {
        description: `Create dish: "${input.name}"${input.category ? ` (${input.category})` : ''}`,
        message: `I'll create a new dish called "${input.name}".`,
      };
    }

    const recipe = validateRecipe(input);
    if (recipe.error) return { success: false, message: recipe.error };

    const db = await getDb();
    const missingAllergens = await newIngredientsWithoutAllergens(db, recipe.ingredients);
    if (missingAllergens.length) return allergensRequiredResult(missingAllergens);

    const { id, newIngredients } = await db.transaction(async (tx) => {
      // Note which ingredients are new, so the reply can say so.
      const newIngredients = await newIngredientNames(tx, recipe.ingredients);

      const result = await tx.prepare(
        'INSERT INTO dishes (name, description, category, batch_yield, suggested_price) VALUES (?, ?, ?, ?, ?)'
      ).run(recipe.name, recipe.description, recipe.category, recipe.batch_yield, recipe.suggested_price);
      const dishId = result.lastInsertRowid;

      await saveIngredients(tx, dishId, recipe.ingredients.map(r => (r.section ? { section_header: r.section } : r)));
      await applyClaudeAllergens(tx, recipe.ingredients);
      await saveDishDirections(tx, dishId, recipe.directions);
      await saveDishTags(tx, dishId, recipe.tags);
      for (const allergen of recipe.allergens) {
        await tx.prepare("INSERT INTO dish_allergens (dish_id, allergen, source) VALUES (?, ?, 'manual') ON CONFLICT DO NOTHING")
          .run(dishId, allergen);
      }
      const { updateDishAllergens } = require('../allergenDetector');
      await updateDishAllergens(dishId, tx);

      return { id: dishId, newIngredients };
    });

    const undoId = await saveSnapshot('dish', id, 'create', null);
    if (opts.broadcast) {
      if (newIngredients.length) opts.broadcast('ingredient_created', { dish_id: id });
      opts.broadcast('dish_created', { id });
    }

    const ingredientCount = recipe.ingredients.filter(r => r.name).length;
    const stepCount = recipe.directions.filter(d => d.type !== 'section').length;
    const allergens = (await getDishAllergens(id)).map(a => a.allergen || a);
    const parts = [];
    if (ingredientCount) parts.push(`${ingredientCount} ingredient${ingredientCount === 1 ? '' : 's'}`);
    if (stepCount) parts.push(`${stepCount} step${stepCount === 1 ? '' : 's'}`);

    return {
      success: true,
      message: `Dish "${recipe.name}" created${parts.length ? ` with ${parts.join(' and ')}` : ''}.`
        + (newIngredients.length ? ` ${newIngredients.length} ingredient${newIngredients.length === 1 ? ' is' : 's are'} new to PlateStack and need${newIngredients.length === 1 ? 's' : ''} a cost.` : ''),
      dish_id: id,
      new_ingredients: newIngredients.length ? newIngredients : undefined,
      allergens: ingredientCount || recipe.allergens.length ? [...new Set(allergens)] : undefined,
      entityType: 'dish',
      entityId: id,
      undoId,
      navigateTo: `#/dishes/${id}/edit`,
    };
  },

  async create_task(input, opts) {
    const todayDate = today();
    const title = input.title;
    const priority = input.priority || 'medium';
    const dueDate = input.due_date || todayDate;
    const dueTime = input.due_time || null;
    const type = input.type || 'custom';
    const description = typeof input.description === 'string' ? input.description : '';
    const dayPhase = input.day_phase || null;
    if (dayPhase && !(await isDayPhase(dayPhase))) return { success: false, message: await dayPhaseError(dayPhase) };

    if (opts.preview) {
      let desc = `Create task: "${title}"`;
      if (priority !== 'medium') desc += ` [${priority}]`;
      if (dueDate !== todayDate) desc += ` due ${dueDate}`;
      if (dueTime) desc += ` at ${dueTime}`;
      return { description: desc, message: `I'll create a task: "${title}".` };
    }

    const db = await getDb();
    const result = await db.prepare(
      'INSERT INTO tasks (title, description, type, priority, due_date, due_time, day_phase, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(title, description, type, priority, dueDate, dueTime, dayPhase, 'manual');
    const id = result.lastInsertRowid;
    const undoId = await saveSnapshot('task', id, 'create', null);

    if (opts.broadcast) opts.broadcast('task_created', { id, type });

    return {
      success: true,
      message: `Task "${title}" created.`,
      entityType: 'task',
      entityId: id,
      undoId,
    };
  },

  async add_dish_to_menu(input, opts) {
    const db = await getDb();

    // Resolve dish
    let dishId = input.dish_id;
    let dishName = input.dish_name;
    if (!dishId && dishName) {
      const dish = await db.prepare(
        "SELECT id, name FROM dishes WHERE name ILIKE ? AND deleted_at IS NULL LIMIT 1"
      ).get(`%${dishName}%`);
      if (dish) { dishId = dish.id; dishName = dish.name; }
    }
    if (dishId && !dishName) {
      const dish = await db.prepare('SELECT name FROM dishes WHERE id = ? AND deleted_at IS NULL').get(dishId);
      if (dish) dishName = dish.name;
    }

    // Resolve menu
    let menuId = input.menu_id;
    let menuName = input.menu_name;
    if (!menuId && menuName) {
      const menu = await db.prepare(
        "SELECT id, name FROM menus WHERE name ILIKE ? AND deleted_at IS NULL LIMIT 1"
      ).get(`%${menuName}%`);
      if (menu) { menuId = menu.id; menuName = menu.name; }
    }
    if (menuId && !menuName) {
      const menu = await db.prepare('SELECT name FROM menus WHERE id = ? AND deleted_at IS NULL').get(menuId);
      if (menu) menuName = menu.name;
    }

    if (!dishId || !menuId) {
      const missing = [];
      if (!dishId) missing.push('dish');
      if (!menuId) missing.push('menu');
      return {
        description: `Could not find: ${missing.join(', ')}`,
        message: `I couldn't find the ${missing.join(' or ')} you specified. Please check the name and try again.`,
      };
    }

    const servings = input.servings || 1;

    // Resolve course by name if provided
    let courseId = null;
    let courseName = input.course_name;
    if (courseName) {
      const course = await db.prepare(
        "SELECT id, name FROM menu_courses WHERE menu_id = ? AND name ILIKE ? LIMIT 1"
      ).get(menuId, `%${courseName}%`);
      if (course) {
        courseId = course.id;
        courseName = course.name;
      }
    }

    if (opts.preview) {
      let desc = `Add "${dishName}" to menu "${menuName}" (${servings} serving${servings !== 1 ? 's' : ''})`;
      if (courseName) desc += ` in "${courseName}"`;
      return {
        description: desc,
        message: `I'll add "${dishName}" to "${menuName}"${courseName ? ` under "${courseName}"` : ''}.`,
      };
    }

    // Check if already on menu
    const existing = await db.prepare('SELECT 1 FROM menu_dishes WHERE menu_id = ? AND dish_id = ?').get(menuId, dishId);
    if (existing) {
      return {
        success: false,
        message: `"${dishName}" is already on "${menuName}".`,
      };
    }

    // Create course if named but not found
    if (input.course_name && !courseId) {
      const maxCourseOrder = await db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 as next FROM menu_courses WHERE menu_id = ?').get(menuId);
      const result = await db.prepare('INSERT INTO menu_courses (menu_id, name, sort_order) VALUES (?, ?, ?)').run(
        menuId, input.course_name, maxCourseOrder.next
      );
      courseId = result.lastInsertRowid;
      courseName = input.course_name;
    }

    const maxOrder = await db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 as next FROM menu_dishes WHERE menu_id = ?').get(menuId);
    await db.prepare('INSERT INTO menu_dishes (menu_id, dish_id, servings, sort_order, course_id) VALUES (?, ?, ?, ?, ?)').run(
      menuId, dishId, servings, maxOrder.next, courseId
    );

    if (opts.broadcast) opts.broadcast('menu_updated', { id: menuId });

    return {
      success: true,
      message: `Added "${dishName}" to "${menuName}"${courseName ? ` in "${courseName}"` : ''}.`,
      entityType: 'menu',
      entityId: menuId,
    };
  },

  async cleanup_recipe(input, opts) {
    const db = await getDb();
    const dishId = input.dish_id;

    const dish = await db.prepare('SELECT id, name, chefs_notes FROM dishes WHERE id = ? AND deleted_at IS NULL').get(dishId);
    if (!dish) {
      return { description: 'Dish not found', message: 'Could not find that dish.' };
    }

    const directions = await db.prepare(
      'SELECT id, type, text, sort_order FROM dish_directions WHERE dish_id = ? ORDER BY sort_order'
    ).all(dishId);

    // Writing steps for a dish that has none is fine when they are supplied
    // (the Claude connector); only the in-app clean-up needs existing text.
    if (!directions.length && !dish.chefs_notes && !input.cleaned_directions) {
      return { description: 'No directions to clean up', message: 'This dish has no directions or chef\'s notes to clean up.' };
    }

    if (opts.preview) {
      const currentText = directions.length
        ? directions.map(d => d.type === 'section' ? `[${d.text}]` : d.text).join('\n')
        : dish.chefs_notes;
      return {
        description: `Clean up directions for "${dish.name}"`,
        message: `I'll clean up and standardize the directions for "${dish.name}". You'll see a before/after comparison.`,
        currentDirections: currentText,
        needsAiProcessing: true,
      };
    }

    // This is called AFTER Haiku has returned cleaned directions in the two-step flow
    // The actual cleaned directions come from the AI response, passed through input.cleaned_directions
    if (input.cleaned_directions) {
      // Save snapshot of current directions for undo
      const undoId = await saveSnapshot('dish', dishId, 'update', { directions });

      // Replace directions
      await db.prepare('DELETE FROM dish_directions WHERE dish_id = ?').run(dishId);
      for (let i = 0; i < input.cleaned_directions.length; i++) {
        const dir = input.cleaned_directions[i];
        await db.prepare('INSERT INTO dish_directions (dish_id, type, text, sort_order) VALUES (?, ?, ?, ?)')
          .run(dishId, dir.type || 'step', dir.text, i);
      }

      // Clear legacy chefs_notes since we now have structured directions
      await db.prepare('UPDATE dishes SET chefs_notes = ? WHERE id = ?').run('', dishId);

      if (opts.broadcast) opts.broadcast('dish_updated', { id: dishId });

      return {
        success: true,
        message: `Directions for "${dish.name}" have been cleaned up.`,
        entityType: 'dish',
        entityId: dishId,
        undoId,
      };
    }

    return { success: false, message: 'Missing cleaned directions data.' };
  },

  async check_allergens(input, opts) {
    const db = await getDb();
    const dishId = input.dish_id;

    const dish = await db.prepare('SELECT id, name FROM dishes WHERE id = ? AND deleted_at IS NULL').get(dishId);
    if (!dish) {
      return { description: 'Dish not found', message: 'Could not find that dish.' };
    }

    const ingredients = await db.prepare(
      `SELECT i.name FROM dish_ingredients di JOIN ingredients i ON di.ingredient_id = i.id WHERE di.dish_id = ?`
    ).all(dishId);

    const currentAllergens = await getDishAllergens(dishId);

    if (opts.preview) {
      return {
        description: `Check allergens for "${dish.name}" (${ingredients.length} ingredients)`,
        message: `I'll analyze the ingredients in "${dish.name}" for potential allergens that may have been missed by keyword detection.`,
        needsAiProcessing: true,
        currentAllergens,
        ingredients: ingredients.map(i => i.name),
      };
    }

    // Text-only response — Haiku analyzes and returns findings as text
    return {
      success: true,
      message: 'Allergen check complete.',
    };
  },

  async scale_recipe(input, opts) {
    const db = await getDb();
    const dish = await db.prepare('SELECT id, name, batch_yield FROM dishes WHERE id = ? AND deleted_at IS NULL').get(input.dish_id);
    if (!dish) {
      return { description: 'Dish not found', message: 'Could not find that dish.' };
    }

    const batchYield = dish.batch_yield || 1;
    const multiplier = input.target_portions / batchYield;

    // Fetch ingredients for actual quantity calculation
    const ingredients = await db.prepare(`
      SELECT di.quantity, di.unit, i.name AS ingredient_name, i.g_per_ml
      FROM dish_ingredients di
      JOIN ingredients i ON i.id = di.ingredient_id
      WHERE di.dish_id = ?
      ORDER BY di.sort_order, di.id
    `).all(input.dish_id);

    const scaledLines = ingredients.map(ing => {
      const scaled = round2(ing.quantity * multiplier);
      return `- ${ing.ingredient_name}: ${ing.quantity} ${ing.unit} → ${scaled} ${ing.unit}`;
    });

    const summary = `Scaling "${dish.name}" from ${batchYield} to ${input.target_portions} portions (${multiplier.toFixed(2)}x):\n${scaledLines.join('\n')}`;

    if (opts.preview) {
      return {
        description: `Scale "${dish.name}" to ${input.target_portions} portions`,
        message: summary + '\n\nI can also provide advice on adjustments for salt, leavening, and timing at this scale.',
        needsAiProcessing: true,
      };
    }

    // Advisory only — no DB mutation
    return { success: true, message: summary };
  },

  convert_units(input, opts) {
    if (opts.preview) {
      const desc = input.ingredient_name
        ? `Convert ${input.from_quantity} ${input.from_unit} of ${input.ingredient_name}${input.to_unit ? ' to ' + input.to_unit : ''}`
        : `Convert ${input.from_quantity} ${input.from_unit}${input.to_unit ? ' to ' + input.to_unit : ''}`;
      return {
        description: desc,
        message: `I'll convert ${input.from_quantity} ${input.from_unit}${input.ingredient_name ? ' of ' + input.ingredient_name : ''}.`,
        needsAiProcessing: true,
      };
    }

    // Text-only — Haiku provides the conversion
    return { success: true, message: 'Conversion provided.' };
  },

  async add_service_note(input, opts) {
    const todayDate = today();
    const date = input.date || todayDate;
    const shift = input.shift || 'all';

    if (opts.preview) {
      return {
        description: `Add service note: "${input.title}" (${date}, ${shift})`,
        message: `I'll create a service note: "${input.title}".`,
      };
    }

    const db = await getDb();
    const result = await db.prepare(
      'INSERT INTO service_notes (date, shift, title, content) VALUES (?, ?, ?, ?)'
    ).run(date, shift, input.title, input.content);
    const id = result.lastInsertRowid;
    const undoId = await saveSnapshot('service_note', id, 'create', null);

    if (opts.broadcast) opts.broadcast('service_note_created', { id, date });

    return {
      success: true,
      message: `Service note "${input.title}" created for ${date}.`,
      entityType: 'service_note',
      entityId: id,
      undoId,
    };
  },

  async search_dishes(input, opts) {
    const db = await getDb();
    const dishes = await db.prepare(
      "SELECT id, name, category, description FROM dishes WHERE deleted_at IS NULL AND (name ILIKE ? OR description ILIKE ?) ORDER BY name LIMIT 10"
    ).all(`%${input.query}%`, `%${input.query}%`);

    const message = dishes.length
      ? 'Found ' + dishes.length + ' dish(es):\n' + dishes.map(d => `- "${d.name}" (${d.category || 'uncategorized'}) — ID: ${d.id}`).join('\n')
      : `No dishes found matching "${input.query}".`;

    if (opts.preview) {
      return { description: `Search dishes: "${input.query}"`, message };
    }

    return { success: true, message, dishes };
  },

  async lookup_dish(input, opts) {
    const db = await getDb();
    let dish;

    if (input.dish_id) {
      dish = await db.prepare('SELECT * FROM dishes WHERE id = ? AND deleted_at IS NULL').get(input.dish_id);
    } else if (input.dish_name) {
      dish = await db.prepare("SELECT * FROM dishes WHERE name ILIKE ? AND deleted_at IS NULL LIMIT 1").get(`%${input.dish_name}%`);
    }

    if (!dish) {
      return { success: false, message: 'Dish not found.' };
    }

    const ingredients = await db.prepare(
      `SELECT di.quantity, di.unit, i.name, i.unit_cost, di.prep_note
       FROM dish_ingredients di JOIN ingredients i ON di.ingredient_id = i.id
       WHERE di.dish_id = ? ORDER BY di.sort_order`
    ).all(dish.id);

    const allergens = await getDishAllergens(dish.id);

    const directions = await db.prepare(
      'SELECT type, text FROM dish_directions WHERE dish_id = ? ORDER BY sort_order'
    ).all(dish.id);

    const parts = [`Dish: "${dish.name}" (ID: ${dish.id})`, `Category: ${dish.category || 'other'}`];
    if (dish.description) parts.push(`Description: ${dish.description}`);
    if (dish.suggested_price) parts.push(`Suggested price: ${dish.suggested_price}`);
    if (dish.batch_yield) parts.push(`Batch yield: ${dish.batch_yield} portions`);

    if (ingredients.length) {
      let totalCost = 0;
      parts.push(`Ingredients (${ingredients.length}):`);
      for (const ing of ingredients) {
        const qty = ing.quantity ? `${ing.quantity}${ing.unit ? ' ' + ing.unit : ''}` : '';
        const cost = ing.quantity && ing.unit_cost ? (ing.quantity * ing.unit_cost).toFixed(2) : '?';
        if (ing.quantity && ing.unit_cost) totalCost += ing.quantity * ing.unit_cost;
        parts.push(`  - ${qty} ${ing.name} (cost: ${cost})${ing.prep_note ? ' [' + ing.prep_note + ']' : ''}`);
      }
      parts.push(`Total ingredient cost: ${totalCost.toFixed(2)}`);
      if (dish.batch_yield > 0) parts.push(`Cost per portion: ${(totalCost / dish.batch_yield).toFixed(2)}`);
    }

    if (allergens.length) {
      parts.push('Allergens: ' + allergens.map(a => `${a.allergen} (${ALLERGEN_SOURCE_LABEL[a.source] || a.source})${a.ingredient_name ? ' [from: ' + a.ingredient_name + ']' : ''}`).join(', '));
    }

    if (directions.length) {
      parts.push('Directions:');
      let step = 0;
      for (const dir of directions) {
        if (dir.type === 'section') parts.push(`  [${dir.text}]`);
        else { step++; parts.push(`  ${step}. ${dir.text}`); }
      }
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: `Look up dish: "${dish.name}"`, message };
    return { success: true, message };
  },

  async lookup_menu(input, opts) {
    const db = await getDb();
    let menu;

    if (input.menu_id) {
      menu = await db.prepare('SELECT * FROM menus WHERE id = ? AND deleted_at IS NULL').get(input.menu_id);
    } else if (input.menu_name) {
      menu = await db.prepare("SELECT * FROM menus WHERE name ILIKE ? AND deleted_at IS NULL LIMIT 1").get(`%${input.menu_name}%`);
    }

    if (!menu) {
      return { success: false, message: 'Menu not found.' };
    }

    const dishes = await db.prepare(
      `SELECT d.id, d.name, d.category, d.suggested_price, d.batch_yield, md.servings, md.course_id, md.notes AS menu_dish_notes
       FROM menu_dishes md JOIN dishes d ON md.dish_id = d.id
       WHERE md.menu_id = ? AND d.deleted_at IS NULL ORDER BY md.sort_order`
    ).all(menu.id);

    const courses = await db.prepare('SELECT * FROM menu_courses WHERE menu_id = ? ORDER BY sort_order').all(menu.id);

    const parts = [`Menu: "${menu.name}" (ID: ${menu.id})`];
    if (menu.menu_type) parts.push(`Type: ${menu.menu_type}`);
    if (menu.service_style) parts.push(`Style: ${menu.service_style}`);
    if (menu.event_date) parts.push(`Event date: ${menu.event_date}`);
    if (menu.description) parts.push(`Description: ${menu.description}`);
    if (menu.sell_price) parts.push(`Sell price: ${menu.sell_price}`);
    if (menu.expected_covers) parts.push(`Expected covers: ${menu.expected_covers}`);
    if (menu.guest_allergies) parts.push(`Guest allergies: ${menu.guest_allergies}`);

    if (courses.length) {
      parts.push(`Courses/Sections (${courses.length}):`);
      for (const c of courses) {
        const courseDishes = dishes.filter(d => d.course_id === c.id);
        parts.push(`  [${c.name}] (course_id ${c.id}, ${courseDishes.length} dishes)${c.notes ? ' — ' + c.notes : ''}`);
        for (const d of courseDishes) {
          const portions = d.servings * (d.batch_yield || 1);
          parts.push(`    - ${d.name} (dish_id ${d.id}, ${d.category || 'other'}) — ${d.servings} batch(es), ${portions} portions`);
        }
      }
    }

    const unassigned = dishes.filter(d => !d.course_id);
    if (unassigned.length) {
      parts.push(`${courses.length ? 'Unassigned d' : 'D'}ishes (${unassigned.length}):`);
      for (const d of unassigned) {
        const portions = d.servings * (d.batch_yield || 1);
        parts.push(`  - ${d.name} (dish_id ${d.id}, ${d.category || 'other'}) — ${d.servings} batch(es), ${portions} portions${d.suggested_price ? ', price: ' + d.suggested_price : ''}`);
      }
    } else if (!courses.length) {
      parts.push('No dishes on this menu yet.');
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: `Look up menu: "${menu.name}"`, message };
    return { success: true, message };
  },

  async search_ingredients(input, opts) {
    const db = await getDb();
    // Single query with LEFT JOIN to count dish usage — avoids N+1
    const ingredients = await db.prepare(
      `SELECT i.id, i.name, i.unit_cost, i.base_unit, i.category,
              COUNT(di.ingredient_id) as dish_count
       FROM ingredients i
       LEFT JOIN dish_ingredients di ON di.ingredient_id = i.id
       WHERE i.name ILIKE ?
       GROUP BY i.id
       ORDER BY i.name LIMIT 20`
    ).all(`%${input.query}%`);

    if (!ingredients.length) {
      const message = `No ingredients found matching "${input.query}".`;
      if (opts.preview) return { description: `Search ingredients: "${input.query}"`, message };
      return { success: true, message };
    }

    const parts = [`Found ${ingredients.length} ingredient(s) matching "${input.query}":`];
    for (const ing of ingredients) {
      parts.push(`  - "${ing.name}" (ID:${ing.id}) — cost: ${ing.unit_cost || '?'}/${ing.base_unit || '?'}, used in ${ing.dish_count} dish(es)`);
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: `Search ingredients: "${input.query}"`, message };
    return { success: true, message };
  },

  async search_tasks(input, opts) {
    const db = await getDb();
    let sql = 'SELECT t.*, m.name as menu_name FROM tasks t LEFT JOIN menus m ON t.menu_id = m.id WHERE 1=1';
    const params = [];

    if (input.query) { sql += ' AND t.title ILIKE ?'; params.push(`%${input.query}%`); }
    if (input.type) { sql += ' AND t.type = ?'; params.push(input.type); }
    if (input.completed !== undefined) { sql += ' AND t.completed = ?'; params.push(input.completed ? 1 : 0); }
    if (input.overdue) { sql += ' AND t.due_date < ? AND t.completed = 0'; params.push(today()); }

    sql += ' ORDER BY t.due_date, t.priority LIMIT 20';
    const tasks = await db.prepare(sql).all(...params);

    if (!tasks.length) {
      const message = 'No matching tasks found.';
      if (opts.preview) return { description: 'Search tasks', message };
      return { success: true, message };
    }

    const parts = [`Found ${tasks.length} task(s):`];
    for (const t of tasks) {
      const status = t.completed ? '[DONE]' : (t.due_date && t.due_date < today() ? '[OVERDUE]' : '');
      const menu = t.menu_name ? ` (menu: ${t.menu_name})` : '';
      parts.push(`  - ${status} "${t.title}" [${t.priority}] ${t.type}${menu}${t.due_date ? ' due ' + t.due_date : ''}${t.due_time ? ' at ' + t.due_time : ''}`);
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: 'Search tasks', message };
    return { success: true, message };
  },

  async search_service_notes(input, opts) {
    const db = await getDb();
    let sql = 'SELECT * FROM service_notes WHERE 1=1';
    const params = [];

    if (input.date) { sql += ' AND date = ?'; params.push(input.date); }
    if (input.shift) { sql += ' AND shift = ?'; params.push(input.shift); }
    if (input.query) { sql += ' AND (title ILIKE ? OR content ILIKE ?)'; params.push(`%${input.query}%`, `%${input.query}%`); }

    sql += ' ORDER BY date DESC, created_at DESC LIMIT 15';
    const notes = await db.prepare(sql).all(...params);

    if (!notes.length) {
      const message = 'No matching service notes found.';
      if (opts.preview) return { description: 'Search service notes', message };
      return { success: true, message };
    }

    const parts = [`Found ${notes.length} note(s):`];
    for (const n of notes) {
      const content = n.content.length > 80 ? n.content.slice(0, 80) + '...' : n.content;
      parts.push(`  - [${n.date} / ${n.shift}] "${n.title}": ${content}`);
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: 'Search service notes', message };
    return { success: true, message };
  },

  async get_shopping_list(input, opts) {
    const db = await getDb();
    const menu = await resolveMenu(db, input);
    if (!menu) return { success: false, message: 'Menu not found. Use list_menus to find its id.' };

    // Use the same generator as the Shopping page so quantities are
    // unit-converted and costed identically.
    const { generateShoppingList } = require('../shoppingListGenerator');
    const list = await generateShoppingList(menu.menuId);
    const items = list ? list.groups.flatMap(g => g.items.map(it => ({ ...it, category: g.category }))) : [];
    if (!items.length) {
      return { success: true, message: `Shopping list for "${menu.menuName}" is empty (no dishes or no ingredients).` };
    }

    const line = (it) => {
      const cost = it.estimated_cost !== null && it.estimated_cost !== undefined ? it.estimated_cost.toFixed(2) : '?';
      return `  - ${round2(it.total_quantity || 0)} ${it.unit || ''} ${it.ingredient} (ingredient_id ${it.ingredient_id}, ${it.category}) — est. ${cost}${it.mixed_units ? ' [mixed units]' : ''}`;
    };
    const toBuy = items.filter(it => !it.in_stock);
    const inStock = items.filter(it => it.in_stock);
    const buyCost = toBuy.reduce((sum, it) => sum + (it.estimated_cost || 0), 0);

    const parts = [`Shopping list for "${menu.menuName}" (${items.length} ingredients).`];
    parts.push('', `To buy (${toBuy.length}):`);
    parts.push(...(toBuy.length ? toBuy.map(line) : ['  nothing — everything is in stock']));
    if (inStock.length) {
      parts.push('', `Already in stock (${inStock.length}):`);
      parts.push(...inStock.map(line));
    }
    parts.push('', `Estimated cost of what is left to buy: ${round2(buyCost).toFixed(2)} (whole list: ${list.total_estimated_cost.toFixed(2)})`);
    parts.push('Use set_ingredient_stock to tick items off.');

    const message = parts.join('\n');
    if (opts.preview) return { description: `Shopping list for "${menu.menuName}"`, message };
    return { success: true, message };
  },

  async get_system_summary(input, opts) {
    const db = await getDb();

    const dishCount = (await db.prepare('SELECT COUNT(*) as cnt FROM dishes WHERE deleted_at IS NULL').get()).cnt;
    const menuCount = (await db.prepare('SELECT COUNT(*) as cnt FROM menus WHERE deleted_at IS NULL').get()).cnt;
    const ingredientCount = (await db.prepare('SELECT COUNT(*) as cnt FROM ingredients').get()).cnt;
    const taskTotal = (await db.prepare('SELECT COUNT(*) as cnt FROM tasks').get()).cnt;
    const taskPending = (await db.prepare('SELECT COUNT(*) as cnt FROM tasks WHERE completed = 0').get()).cnt;
    const taskOverdue = (await db.prepare("SELECT COUNT(*) as cnt FROM tasks WHERE completed = 0 AND due_date < ?").get(today())).cnt;
    const noteCount = (await db.prepare('SELECT COUNT(*) as cnt FROM service_notes').get()).cnt;
    const specialCount = (await db.prepare('SELECT COUNT(*) as cnt FROM weekly_specials WHERE is_active = 1').get()).cnt;
    // Recent activity
    const recentDishes = await db.prepare(
      "SELECT name, created_at FROM dishes WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 5"
    ).all();

    // Upcoming events with dates
    const upcomingEvents = await db.prepare(
      "SELECT name, event_date FROM menus WHERE deleted_at IS NULL AND event_date IS NOT NULL AND event_date >= ? ORDER BY event_date ASC LIMIT 5"
    ).all(today());

    const parts = [
      'PlateStack System Summary:',
      `  Dishes: ${dishCount}`,
      `  Menus: ${menuCount}`,
      `  Ingredients: ${ingredientCount}`,
      `  Tasks: ${taskTotal} total, ${taskPending} pending, ${taskOverdue} overdue`,
      `  Service notes: ${noteCount}`,
      `  Active specials: ${specialCount}`,
    ];

    if (upcomingEvents.length) {
      parts.push('\nUpcoming events:');
      for (const e of upcomingEvents) {
        parts.push(`  - ${e.name} (${e.event_date})`);
      }
    }

    if (recentDishes.length) {
      parts.push('\nRecently added dishes:');
      for (const d of recentDishes) {
        parts.push(`  - ${d.name} (${d.created_at || 'unknown'})`);
      }
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: 'System summary', message };
    return { success: true, message };
  },

  // ─── New Data Access Handlers ───────────────────────────────────

  async list_menus(_input, opts) {
    const db = await getDb();
    const menus = await db.prepare(
      `SELECT m.*, COUNT(d.id) as dish_count
       FROM menus m
       LEFT JOIN menu_dishes md ON md.menu_id = m.id
       LEFT JOIN dishes d ON md.dish_id = d.id AND d.deleted_at IS NULL
       WHERE m.deleted_at IS NULL
       GROUP BY m.id
       ORDER BY CASE WHEN m.menu_type = 'standard' THEN 0 ELSE 1 END, m.event_date DESC, m.created_at DESC`
    ).all();

    if (!menus.length) {
      const message = 'No menus in the system yet.';
      if (opts.preview) return { description: 'List menus', message };
      return { success: true, message };
    }

    const parts = [`${menus.length} menu(s):`];
    for (const m of menus) {
      let label = `- "${m.name}" (ID:${m.id})`;
      if (m.menu_type === 'standard') label += ' [HOUSE MENU]';
      if (m.event_date) label += ` — date: ${m.event_date}`;
      label += ` — ${m.dish_count} dish(es)`;
      if (m.sell_price) label += `, sell: ${m.sell_price}`;
      parts.push(label);
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: 'List menus', message };
    return { success: true, message };
  },

  async list_dishes(input, opts) {
    const db = await getDb();
    let sql = `SELECT d.id, d.name, d.category, d.is_favorite, d.suggested_price, d.batch_yield,
                      COUNT(di.ingredient_id) as ingredient_count
               FROM dishes d
               LEFT JOIN dish_ingredients di ON di.dish_id = d.id
               WHERE d.deleted_at IS NULL`;
    const params = [];

    if (input.category) { sql += ' AND d.category = ?'; params.push(input.category); }
    if (input.favorite) { sql += ' AND d.is_favorite = 1'; }
    if (input.tag) {
      sql += ' AND d.id IN (SELECT dt.dish_id FROM dish_tags dt JOIN tags t ON dt.tag_id = t.id WHERE t.name ILIKE ?)';
      params.push(`%${input.tag}%`);
    }

    sql += ' GROUP BY d.id ORDER BY d.name LIMIT 50';
    const dishes = await db.prepare(sql).all(...params);

    if (!dishes.length) {
      const message = 'No dishes found matching those criteria.';
      if (opts.preview) return { description: 'List dishes', message };
      return { success: true, message };
    }

    const parts = [`${dishes.length} dish(es):`];
    for (const d of dishes) {
      let label = `- "${d.name}" (ID:${d.id}, ${d.category || 'other'})`;
      if (d.is_favorite) label += ' [FAV]';
      if (d.suggested_price) label += ` — price: ${d.suggested_price}`;
      label += ` — ${d.ingredient_count} ingredients`;
      parts.push(label);
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: 'List dishes', message };
    return { success: true, message };
  },

  async lookup_ingredient(input, opts) {
    const db = await getDb();
    let ingredient;

    if (input.ingredient_id) {
      ingredient = await db.prepare('SELECT * FROM ingredients WHERE id = ?').get(input.ingredient_id);
    } else if (input.ingredient_name) {
      ingredient = await db.prepare('SELECT * FROM ingredients WHERE name = ?').get(input.ingredient_name.trim())
        || await db.prepare('SELECT * FROM ingredients WHERE name ILIKE ? ORDER BY LENGTH(name) LIMIT 1').get(`%${input.ingredient_name.trim()}%`);
    }

    if (!ingredient) return { success: false, message: 'Ingredient not found. Use search_ingredients to find it.' };

    // Find which dishes use this ingredient
    const dishUsage = await db.prepare(
      `SELECT d.id, d.name, di.quantity, di.unit
       FROM dish_ingredients di
       JOIN dishes d ON di.dish_id = d.id
       WHERE di.ingredient_id = ? AND d.deleted_at IS NULL
       ORDER BY d.name`
    ).all(ingredient.id);

    const parts = [
      `Ingredient: "${ingredient.name}" (ID: ${ingredient.id})`,
      `Cost: ${ingredient.unit_cost ? formatCost(ingredient.unit_cost, ingredient.base_unit) : 'not set'}`,
      `Category: ${ingredient.category || 'uncategorized'}`,
    ];
    const ingAllergens = await db.prepare('SELECT allergen, source FROM ingredient_allergens WHERE ingredient_id = ? ORDER BY allergen').all(ingredient.id);
    parts.push(`Allergens: ${ingAllergens.length ? ingAllergens.map(a => `${a.allergen} (${ALLERGEN_SOURCE_LABEL[a.source] || a.source})`).join(', ') : 'none'}${ingredient.allergens_checked_at ? '' : ' (not yet checked by Claude)'}`);
    if (ingredient.supplier) parts.push(`Supplier: ${ingredient.supplier}`);
    if (ingredient.pack_size) parts.push(`Pack: ${ingredient.pack_size} ${ingredient.pack_unit || ingredient.base_unit || ''}`.trim());
    if (ingredient.on_hand_qty !== null && ingredient.on_hand_qty !== undefined) {
      parts.push(`On hand: ${ingredient.on_hand_qty} ${ingredient.on_hand_unit || ''} (counted ${ingredient.on_hand_at ? new Date(ingredient.on_hand_at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'at an unknown time'})`);
    }
    parts.push(`In stock flag: ${ingredient.in_stock ? 'yes' : 'no'}`);

    if (dishUsage.length) {
      parts.push(`\nUsed in ${dishUsage.length} dish(es):`);
      for (const d of dishUsage) {
        parts.push(`  - ${d.name} (${d.quantity || '?'} ${d.unit || ''})`);
      }
    } else {
      parts.push('\nNot used in any dishes.');
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: `Lookup ingredient: "${ingredient.name}"`, message };
    return { success: true, message };
  },

  async list_specials(input, opts) {
    const db = await getDb();
    let sql = `SELECT ws.*, d.name as dish_name, d.category, d.description as dish_description
               FROM weekly_specials ws
               JOIN dishes d ON ws.dish_id = d.id
               WHERE d.deleted_at IS NULL`;
    const params = [];

    if (input.week_start) {
      sql += ' AND ws.week_start = ?';
      params.push(input.week_start);
    }

    sql += ' ORDER BY ws.week_start DESC, d.name LIMIT 20';
    const specials = await db.prepare(sql).all(...params);

    if (!specials.length) {
      const message = input.week_start
        ? `No specials found for week of ${input.week_start}.`
        : 'No weekly specials found.';
      if (opts.preview) return { description: 'List specials', message };
      return { success: true, message };
    }

    const parts = [`${specials.length} special(s):`];
    for (const s of specials) {
      let label = `- "${s.dish_name}" (ID:${s.id}) — week: ${s.week_start} to ${s.week_end}`;
      if (s.is_active) label += ' [ACTIVE]';
      if (s.notes) label += ` — ${s.notes}`;
      parts.push(label);
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: 'List specials', message };
    return { success: true, message };
  },

  async list_tags(_input, opts) {
    const db = await getDb();
    const tags = await db.prepare(
      `SELECT t.id, t.name, COUNT(dt.dish_id) as dish_count
       FROM tags t
       LEFT JOIN dish_tags dt ON dt.tag_id = t.id
       GROUP BY t.id
       ORDER BY t.name`
    ).all();

    if (!tags.length) {
      const message = 'No tags exist yet.';
      if (opts.preview) return { description: 'List tags', message };
      return { success: true, message };
    }

    const parts = [`${tags.length} tag(s):`];
    for (const t of tags) {
      parts.push(`- "${t.name}" — used on ${t.dish_count} dish(es)`);
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: 'List tags', message };
    return { success: true, message };
  },

  async get_menu_cost_analysis(input, opts) {
    const db = await getDb();
    const resolved = await resolveMenu(db, input);
    if (!resolved) return { success: false, message: 'Menu not found.' };
    const { menuId, menuName } = resolved;

    const menu = await db.prepare('SELECT sell_price, expected_covers FROM menus WHERE id = ?').get(menuId);
    const dishes = await db.prepare(
      `SELECT d.id, d.name, d.category, d.suggested_price, d.batch_yield, md.servings
       FROM menu_dishes md JOIN dishes d ON md.dish_id = d.id
       WHERE md.menu_id = ? AND d.deleted_at IS NULL ORDER BY md.sort_order`
    ).all(menuId);

    if (!dishes.length) {
      return { success: true, message: `Menu "${menuName}" has no dishes to analyze.` };
    }

    let totalFoodCost = 0;
    const parts = [`Food Cost Analysis for "${menuName}":`];
    if (menu.sell_price) parts.push(`Menu sell price: ${menu.sell_price}`);
    if (menu.expected_covers) parts.push(`Expected covers: ${menu.expected_covers}`);
    parts.push('');

    for (const d of dishes) {
      const ingredients = await db.prepare(
        `SELECT di.quantity, i.unit_cost
         FROM dish_ingredients di JOIN ingredients i ON di.ingredient_id = i.id
         WHERE di.dish_id = ?`
      ).all(d.id);

      let dishCost = 0;
      for (const ing of ingredients) {
        if (ing.quantity && ing.unit_cost) dishCost += ing.quantity * ing.unit_cost;
      }
      const portionCost = d.batch_yield > 0 ? dishCost / d.batch_yield : dishCost;
      const totalPortions = d.servings * (d.batch_yield || 1);
      const lineCost = portionCost * totalPortions;
      totalFoodCost += lineCost;

      let status = '';
      if (d.suggested_price && portionCost > 0) {
        const pct = (portionCost / d.suggested_price) * 100;
        if (pct > 35) status = ' [HIGH COST]';
        else if (pct > 30) status = ' [WATCH]';
        else status = ' [OK]';
        parts.push(`- ${d.name}: cost/portion ${portionCost.toFixed(2)}, price ${d.suggested_price}, food cost ${pct.toFixed(1)}%${status}`);
      } else {
        parts.push(`- ${d.name}: cost/portion ${portionCost.toFixed(2)}, ${totalPortions} portions, line total ${lineCost.toFixed(2)}`);
      }
    }

    parts.push(`\nTotal menu food cost: ${totalFoodCost.toFixed(2)}`);
    if (menu.sell_price && totalFoodCost > 0) {
      const menuPct = (totalFoodCost / (menu.sell_price * (menu.expected_covers || 1))) * 100;
      parts.push(`Overall food cost %: ${menuPct.toFixed(1)}%`);
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: `Cost analysis: "${menuName}"`, message };
    return { success: true, message };
  },

  async get_dish_allergens(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { success: false, message: 'Dish not found.' };
    const { dishId, dishName } = resolved;

    const allergens = await getDishAllergens(dishId);

    if (!allergens.length) {
      const message = `"${dishName}" has no allergens flagged.`;
      if (opts.preview) return { description: `Allergens: "${dishName}"`, message };
      return { success: true, message };
    }

    const fromIngredients = allergens.filter(a => a.ingredient_name);
    const manualDish = allergens.filter(a => !a.ingredient_name && a.source === 'manual');
    const parts = [`Allergens for "${dishName}":`];
    if (fromIngredients.length) {
      parts.push(`From ingredients: ${fromIngredients.map(a => `${a.allergen} (${a.ingredient_name}${a.source === 'ai' ? ', suggested by Claude' : ''})`).join(', ')}`);
    }
    if (manualDish.length) {
      parts.push(`Manually added (dish-level): ${manualDish.map(a => a.allergen).join(', ')}`);
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: `Allergens: "${dishName}"`, message };
    return { success: true, message };
  },

  async get_menu_allergens(input, opts) {
    const db = await getDb();
    const resolved = await resolveMenu(db, input);
    if (!resolved) return { success: false, message: 'Menu not found.' };
    const { menuId, menuName } = resolved;

    const dishes = await db.prepare(
      `SELECT d.id, d.name FROM menu_dishes md
       JOIN dishes d ON md.dish_id = d.id
       WHERE md.menu_id = ? AND d.deleted_at IS NULL ORDER BY md.sort_order`
    ).all(menuId);

    if (!dishes.length) {
      return { success: true, message: `Menu "${menuName}" has no dishes.` };
    }

    const dishIds = dishes.map(d => d.id);

    const batchAllergens = await getDishAllergensBatch(dishIds);

    const allergenMap = {};
    for (const d of dishes) {
      const allergens = batchAllergens[d.id] || [];
      for (const a of allergens) {
        if (!allergenMap[a.allergen]) allergenMap[a.allergen] = [];
        allergenMap[a.allergen].push(d.name);
      }
    }

    const parts = [`Allergen breakdown for menu "${menuName}":`];
    const allergenNames = Object.keys(allergenMap).sort();
    if (allergenNames.length) {
      for (const allergen of allergenNames) {
        parts.push(`- ${allergen}: ${allergenMap[allergen].join(', ')}`);
      }
      parts.push(`\nAllergen-free dishes: ${dishes.filter(d => {
        return !(batchAllergens[d.id] && batchAllergens[d.id].length);
      }).map(d => d.name).join(', ') || 'none'}`);
    } else {
      parts.push('No allergens detected on any dish.');
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: `Menu allergens: "${menuName}"`, message };
    return { success: true, message };
  },

  // ─── New Mutation Handlers ──────────────────────────────────────

  async create_ingredient(input, opts) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) return { success: false, message: 'name is required.' };
    const allergenErr = allergenListError(input.allergens);
    if (allergenErr) return { success: false, message: allergenErr };
    if (input.category !== undefined && !INGREDIENT_CATEGORIES.includes(input.category)) {
      return { success: false, message: `category must be one of: ${INGREDIENT_CATEGORIES.join(', ')}.` };
    }
    let priced = null;
    if (input.price !== undefined && input.price !== null) {
      priced = priceToBaseCost(input.price, input.price_quantity, input.price_unit);
      if (priced.error) return { success: false, message: priced.error };
    }
    if (input.pack_size !== undefined && input.pack_size !== null && (typeof input.pack_size !== 'number' || !(input.pack_size > 0))) {
      return { success: false, message: 'pack_size must be a number above 0.' };
    }

    const db = await getDb();
    const existing = await db.prepare('SELECT id, name FROM ingredients WHERE name = ?').get(name);
    if (existing) {
      return {
        success: false,
        message: `"${existing.name}" already exists (ingredient_id ${existing.id}). Use update_ingredient, update_ingredient_costs or set_ingredient_allergens to change it.`,
        ingredient_id: existing.id,
      };
    }
    if (opts.preview) return { description: `Create ingredient: "${name}"`, message: `I'll add "${name}".` };

    const id = await db.transaction(async (tx) => {
      const res = await tx.prepare(
        'INSERT INTO ingredients (name, unit_cost, base_unit, category, supplier, pack_size, pack_unit) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(name, priced ? priced.unit_cost : 0, priced ? priced.base_unit : 'g', input.category || 'other',
        (input.supplier || '').trim(), input.pack_size || null, (input.pack_unit || '').trim());
      await updateIngredientAllergensTx(tx, res.lastInsertRowid);
      await setClaudeAllergens(tx, res.lastInsertRowid, input.allergens);
      return res.lastInsertRowid;
    });
    if (opts.broadcast) opts.broadcast('ingredient_created', { id });
    const allergens = (await db.prepare('SELECT allergen FROM ingredient_allergens WHERE ingredient_id = ? ORDER BY allergen').all(id)).map(r => r.allergen);
    return {
      success: true,
      message: `Ingredient "${name}" created${priced ? ` at ${formatCost(priced.unit_cost, priced.base_unit)}` : ' (no cost yet)'}. Allergens: ${allergens.length ? allergens.join(', ') : 'none'}.`,
      ingredient_id: id,
      entityType: 'ingredient',
      entityId: id,
    };
  },


  async create_special(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { description: 'Dish not found', message: 'Could not find that dish.' };
    const { dishId, dishName } = resolved;

    // Default to next Monday if no week_start
    const weekStart = input.week_start || getNextMonday();
    const weekEnd = getWeekEnd(weekStart);

    if (opts.preview) {
      return {
        description: `Create special: "${dishName}" for week of ${weekStart}`,
        message: `I'll add "${dishName}" as a weekly special for ${weekStart} to ${weekEnd}.`,
      };
    }

    const result = await db.prepare(
      'INSERT INTO weekly_specials (dish_id, week_start, week_end, notes, is_active) VALUES (?, ?, ?, ?, 1)'
    ).run(dishId, weekStart, weekEnd, input.notes || '');
    if (opts.broadcast) opts.broadcast('special_created', { id: result.lastInsertRowid });

    return {
      success: true,
      message: `"${dishName}" added as a special for week of ${weekStart}.`,
      entityType: 'special',
      entityId: result.lastInsertRowid,
    };
  },

  async update_dish(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { description: 'Dish not found', message: 'Could not find that dish.' };
    const { dishId, dishName } = resolved;

    const updates = [];
    const params = [];
    const changes = [];
    if (input.name) { updates.push('name = ?'); params.push(input.name); changes.push(`name → "${input.name}"`); }
    if (input.category) { updates.push('category = ?'); params.push(input.category); changes.push(`category → ${input.category}`); }
    if (input.description !== undefined) { updates.push('description = ?'); params.push(input.description); changes.push('description updated'); }
    if (input.batch_yield !== undefined) { updates.push('batch_yield = ?'); params.push(input.batch_yield); changes.push(`batch yield → ${input.batch_yield}`); }
    if (input.suggested_price !== undefined) { updates.push('suggested_price = ?'); params.push(input.suggested_price); changes.push(`price → ${input.suggested_price}`); }

    if (!updates.length) return { description: 'No changes', message: 'No changes specified.' };

    if (opts.preview) {
      return {
        description: `Update "${dishName}": ${changes.join(', ')}`,
        message: `I'll update "${dishName}": ${changes.join(', ')}.`,
      };
    }

    // Save snapshot for undo
    const current = await db.prepare('SELECT * FROM dishes WHERE id = ?').get(dishId);
    const undoId = await saveSnapshot('dish', dishId, 'update', current);

    params.push(dishId);
    await db.prepare(`UPDATE dishes SET ${updates.join(', ')}, updated_at = NOW() WHERE id = ?`).run(...params);
    if (opts.broadcast) opts.broadcast('dish_updated', { id: dishId });

    return {
      success: true,
      message: `"${dishName}" updated: ${changes.join(', ')}.`,
      entityType: 'dish',
      entityId: dishId,
      undoId,
    };
  },

  async update_menu(input, opts) {
    const db = await getDb();
    const resolved = await resolveMenu(db, input);
    if (!resolved) return { description: 'Menu not found', message: 'Could not find that menu.' };
    const { menuId, menuName } = resolved;

    const updates = [];
    const params = [];
    const changes = [];
    if (input.name) { updates.push('name = ?'); params.push(input.name); changes.push(`name → "${input.name}"`); }
    if (input.description !== undefined) { updates.push('description = ?'); params.push(input.description); changes.push('description updated'); }
    if (input.sell_price !== undefined) { updates.push('sell_price = ?'); params.push(input.sell_price); changes.push(`sell price → ${input.sell_price}`); }
    if (input.expected_covers !== undefined) { updates.push('expected_covers = ?'); params.push(input.expected_covers); changes.push(`covers → ${input.expected_covers}`); }
    if (input.guest_allergies !== undefined) { updates.push('guest_allergies = ?'); params.push(input.guest_allergies); changes.push(`guest allergies → ${input.guest_allergies}`); }
    if (input.event_date) { updates.push('event_date = ?'); params.push(input.event_date); changes.push(`date → ${input.event_date}`); }

    if (!updates.length) return { description: 'No changes', message: 'No changes specified.' };

    if (opts.preview) {
      return {
        description: `Update "${menuName}": ${changes.join(', ')}`,
        message: `I'll update menu "${menuName}": ${changes.join(', ')}.`,
      };
    }

    const current = await db.prepare('SELECT * FROM menus WHERE id = ?').get(menuId);
    const undoId = await saveSnapshot('menu', menuId, 'update', current);

    params.push(menuId);
    await db.prepare(`UPDATE menus SET ${updates.join(', ')}, updated_at = NOW() WHERE id = ?`).run(...params);
    if (opts.broadcast) opts.broadcast('menu_updated', { id: menuId });

    return {
      success: true,
      message: `Menu "${menuName}" updated: ${changes.join(', ')}.`,
      entityType: 'menu',
      entityId: menuId,
      undoId,
    };
  },

  async update_task(input, opts) {
    const db = await getDb();
    const task = await db.prepare('SELECT * FROM tasks WHERE id = ?').get(input.task_id);
    if (!task) return { success: false, message: 'Task not found.' };

    const updates = [];
    const params = [];
    const changes = [];

    if (input.title) { updates.push('title = ?'); params.push(input.title); changes.push(`title → "${input.title}"`); }
    if (input.description !== undefined) { updates.push('description = ?'); params.push(input.description); changes.push('description updated'); }
    if (input.priority) { updates.push('priority = ?'); params.push(input.priority); changes.push(`priority → ${input.priority}`); }
    if (input.due_date) { updates.push('due_date = ?'); params.push(input.due_date); changes.push(`due date → ${input.due_date}`); }
    if (input.due_time !== undefined) { updates.push('due_time = ?'); params.push(input.due_time); changes.push(`due time → ${input.due_time || 'cleared'}`); }
    if (input.day_phase !== undefined) {
      if (input.day_phase && !(await isDayPhase(input.day_phase))) return { success: false, message: await dayPhaseError(input.day_phase) };
      updates.push('day_phase = ?'); params.push(input.day_phase || null); changes.push(`phase → ${input.day_phase || 'unscheduled'}`);
    }
    if (input.completed !== undefined) {
      updates.push('completed = ?');
      params.push(input.completed ? 1 : 0);
      if (input.completed) {
        updates.push("completed_at = NOW()");
        changes.push('marked complete');
      } else {
        updates.push('completed_at = NULL');
        changes.push('marked incomplete');
      }
    }

    // Promote auto tasks to manual on content edits
    const contentEdit = input.title || input.description !== undefined || input.priority || input.due_date || input.due_time !== undefined;
    if (task.source === 'auto' && contentEdit) {
      updates.push("source = 'manual'");
    }

    if (!updates.length) return { success: true, message: 'No changes specified.' };

    if (opts.preview) {
      return {
        description: `Update task "${task.title}": ${changes.join(', ')}`,
        message: `I'll update task "${task.title}": ${changes.join(', ')}.`,
      };
    }

    params.push(input.task_id);
    await db.prepare(`UPDATE tasks SET ${updates.join(', ')}, updated_at = NOW() WHERE id = ?`).run(...params);
    if (opts.broadcast) opts.broadcast('task_updated', { id: input.task_id });

    return { success: true, message: `Task "${task.title}" updated: ${changes.join(', ')}.` };
  },

  async update_ingredient(input, opts) {
    const db = await getDb();
    const resolved = await resolveIngredient(db, input);
    if (!resolved) return { description: 'Ingredient not found', message: 'Could not find that ingredient.' };
    const { ingredientId, ingredientName } = resolved;

    const updates = [];
    const params = [];
    const changes = [];
    if (input.unit_cost !== undefined) { updates.push('unit_cost = ?'); params.push(input.unit_cost); changes.push(`cost → ${input.unit_cost}`); }
    if (input.base_unit) { updates.push('base_unit = ?'); params.push(input.base_unit); changes.push(`unit → ${input.base_unit}`); }
    if (input.category) { updates.push('category = ?'); params.push(input.category); changes.push(`category → ${input.category}`); }

    if (!updates.length) return { description: 'No changes', message: 'No changes specified.' };

    if (opts.preview) {
      return {
        description: `Update "${ingredientName}": ${changes.join(', ')}`,
        message: `I'll update ingredient "${ingredientName}": ${changes.join(', ')}.`,
      };
    }

    params.push(ingredientId);
    await db.prepare(`UPDATE ingredients SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    if (opts.broadcast) opts.broadcast('ingredient_updated', { id: ingredientId });

    return { success: true, message: `Ingredient "${ingredientName}" updated: ${changes.join(', ')}.` };
  },

  async update_servings(input, opts) {
    const db = await getDb();
    const menuResolved = await resolveMenu(db, input);
    if (!menuResolved) return { success: false, message: 'Menu not found.' };
    const dishResolved = await resolveDish(db, input);
    if (!dishResolved) return { success: false, message: 'Dish not found.' };

    if (opts.preview) {
      return {
        description: `Set "${dishResolved.dishName}" to ${input.servings} servings on "${menuResolved.menuName}"`,
        message: `I'll update the servings for "${dishResolved.dishName}" on "${menuResolved.menuName}" to ${input.servings}.`,
      };
    }

    const result = await db.prepare('UPDATE menu_dishes SET servings = ? WHERE menu_id = ? AND dish_id = ?').run(
      input.servings, menuResolved.menuId, dishResolved.dishId
    );
    if (result.changes === 0) return { success: false, message: `"${dishResolved.dishName}" is not on "${menuResolved.menuName}".` };

    if (opts.broadcast) opts.broadcast('menu_updated', { id: menuResolved.menuId });
    return { success: true, message: `"${dishResolved.dishName}" set to ${input.servings} servings on "${menuResolved.menuName}".` };
  },

  async update_service_note(input, opts) {
    const db = await getDb();
    const note = await db.prepare('SELECT * FROM service_notes WHERE id = ?').get(input.note_id);
    if (!note) return { success: false, message: 'Service note not found.' };

    const updates = [];
    const params = [];
    const changes = [];
    if (input.title) { updates.push('title = ?'); params.push(input.title); changes.push(`title → "${input.title}"`); }
    if (input.content) { updates.push('content = ?'); params.push(input.content); changes.push('content updated'); }
    if (input.shift) { updates.push('shift = ?'); params.push(input.shift); changes.push(`shift → ${input.shift}`); }
    if (input.date) { updates.push('date = ?'); params.push(input.date); changes.push(`date → ${input.date}`); }

    if (!updates.length) return { success: true, message: 'No changes specified.' };

    if (opts.preview) {
      return {
        description: `Update note "${note.title}": ${changes.join(', ')}`,
        message: `I'll update service note "${note.title}": ${changes.join(', ')}.`,
      };
    }

    params.push(input.note_id);
    await db.prepare(`UPDATE service_notes SET ${updates.join(', ')}, updated_at = NOW() WHERE id = ?`).run(...params);
    if (opts.broadcast) opts.broadcast('service_note_updated', { id: input.note_id });

    return { success: true, message: `Service note "${note.title}" updated: ${changes.join(', ')}.` };
  },

  // ─── Delete Handlers ──────────────────────────────────────────

  async delete_dish(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { description: 'Dish not found', message: 'Could not find that dish.' };
    const { dishId, dishName } = resolved;

    if (opts.preview) {
      return {
        description: `Delete dish: "${dishName}"`,
        message: `I'll delete "${dishName}". This is a soft delete — it can be restored within 7 days.`,
      };
    }

    const current = await db.prepare('SELECT * FROM dishes WHERE id = ?').get(dishId);
    const undoId = await saveSnapshot('dish', dishId, 'delete', current);

    await db.prepare("UPDATE dishes SET deleted_at = NOW() WHERE id = ?").run(dishId);
    if (opts.broadcast) opts.broadcast('dish_deleted', { id: dishId });

    return { success: true, message: `"${dishName}" deleted.`, entityType: 'dish', entityId: dishId, undoId };
  },

  async delete_menu(input, opts) {
    const db = await getDb();
    const resolved = await resolveMenu(db, input);
    if (!resolved) return { description: 'Menu not found', message: 'Could not find that menu.' };
    const { menuId, menuName } = resolved;

    if (opts.preview) {
      return {
        description: `Delete menu: "${menuName}"`,
        message: `I'll delete menu "${menuName}". This is a soft delete — it can be restored within 7 days.`,
      };
    }

    const current = await db.prepare('SELECT * FROM menus WHERE id = ?').get(menuId);
    const undoId = await saveSnapshot('menu', menuId, 'delete', current);

    await db.prepare("UPDATE menus SET deleted_at = NOW() WHERE id = ?").run(menuId);
    if (opts.broadcast) opts.broadcast('menu_deleted', { id: menuId });

    return { success: true, message: `Menu "${menuName}" deleted.`, entityType: 'menu', entityId: menuId, undoId };
  },

  async delete_task(input, opts) {
    const db = await getDb();
    const task = await db.prepare('SELECT * FROM tasks WHERE id = ?').get(input.task_id);
    if (!task) return { description: 'Task not found', message: 'Could not find that task.' };

    if (opts.preview) {
      return {
        description: `Delete task: "${task.title}"`,
        message: `I'll permanently delete the task "${task.title}".`,
      };
    }

    const undoId = await saveSnapshot('task', input.task_id, 'delete', task);
    await db.prepare('DELETE FROM tasks WHERE id = ?').run(input.task_id);
    if (opts.broadcast) opts.broadcast('task_deleted', { id: input.task_id });

    return { success: true, message: `Task "${task.title}" deleted.`, undoId };
  },

  async delete_service_note(input, opts) {
    const db = await getDb();
    const note = await db.prepare('SELECT * FROM service_notes WHERE id = ?').get(input.note_id);
    if (!note) return { description: 'Note not found', message: 'Could not find that service note.' };

    if (opts.preview) {
      return {
        description: `Delete note: "${note.title}"`,
        message: `I'll permanently delete the service note "${note.title}" (${note.date}).`,
      };
    }

    const undoId = await saveSnapshot('service_note', input.note_id, 'delete', note);
    await db.prepare('DELETE FROM service_notes WHERE id = ?').run(input.note_id);
    if (opts.broadcast) opts.broadcast('service_note_deleted', { id: input.note_id, date: note.date });

    return { success: true, message: `Service note "${note.title}" deleted.`, undoId };
  },

  async remove_dish_from_menu(input, opts) {
    const db = await getDb();
    const menuResolved = await resolveMenu(db, input);
    if (!menuResolved) return { description: 'Menu not found', message: 'Could not find that menu.' };
    const dishResolved = await resolveDish(db, input);
    if (!dishResolved) return { description: 'Dish not found', message: 'Could not find that dish.' };

    if (opts.preview) {
      return {
        description: `Remove "${dishResolved.dishName}" from "${menuResolved.menuName}"`,
        message: `I'll remove "${dishResolved.dishName}" from menu "${menuResolved.menuName}".`,
      };
    }

    const result = await db.prepare('DELETE FROM menu_dishes WHERE menu_id = ? AND dish_id = ?').run(
      menuResolved.menuId, dishResolved.dishId
    );
    if (result.changes === 0) return { success: false, message: `"${dishResolved.dishName}" is not on "${menuResolved.menuName}".` };

    if (opts.broadcast) opts.broadcast('menu_updated', { id: menuResolved.menuId });
    return { success: true, message: `Removed "${dishResolved.dishName}" from "${menuResolved.menuName}".` };
  },

  async add_course_to_menu(input, opts) {
    const db = await getDb();
    const menuResolved = await resolveMenu(db, input);
    if (!menuResolved) return { description: 'Menu not found', message: 'Could not find that menu.' };

    if (opts.preview) {
      return {
        description: `Add course "${input.name}" to "${menuResolved.menuName}"`,
        message: `I'll add a course/section called "${input.name}" to "${menuResolved.menuName}".`,
      };
    }

    const maxOrder = await db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 as next FROM menu_courses WHERE menu_id = ?').get(menuResolved.menuId);
    await db.prepare('INSERT INTO menu_courses (menu_id, name, notes, sort_order) VALUES (?, ?, ?, ?)').run(
      menuResolved.menuId, input.name, input.notes || '', maxOrder.next
    );

    if (opts.broadcast) opts.broadcast('menu_updated', { id: menuResolved.menuId });
    return { success: true, message: `Added course "${input.name}" to "${menuResolved.menuName}".` };
  },

  async move_dish_to_course(input, opts) {
    const db = await getDb();
    const menuResolved = await resolveMenu(db, input);
    if (!menuResolved) return { description: 'Menu not found', message: 'Could not find that menu.' };
    const dishResolved = await resolveDish(db, input);
    if (!dishResolved) return { description: 'Dish not found', message: 'Could not find that dish.' };

    const course = await db.prepare(
      "SELECT id, name FROM menu_courses WHERE menu_id = ? AND name ILIKE ? LIMIT 1"
    ).get(menuResolved.menuId, `%${input.course_name}%`);

    if (!course) {
      return { description: 'Course not found', message: `Could not find a course matching "${input.course_name}" on "${menuResolved.menuName}".` };
    }

    if (opts.preview) {
      return {
        description: `Move "${dishResolved.dishName}" to "${course.name}"`,
        message: `I'll move "${dishResolved.dishName}" to the "${course.name}" course on "${menuResolved.menuName}".`,
      };
    }

    const result = await db.prepare('UPDATE menu_dishes SET course_id = ? WHERE menu_id = ? AND dish_id = ?').run(
      course.id, menuResolved.menuId, dishResolved.dishId
    );
    if (result.changes === 0) return { success: false, message: `"${dishResolved.dishName}" is not on "${menuResolved.menuName}".` };

    if (opts.broadcast) opts.broadcast('menu_updated', { id: menuResolved.menuId });
    return { success: true, message: `Moved "${dishResolved.dishName}" to "${course.name}".` };
  },

  // ─── Quick Action Handlers ────────────────────────────────────

  async toggle_favorite(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { success: false, message: 'Dish not found.' };
    const { dishId, dishName } = resolved;

    const dish = await db.prepare('SELECT is_favorite FROM dishes WHERE id = ?').get(dishId);
    const newVal = dish.is_favorite ? 0 : 1;

    if (opts.preview) {
      return {
        description: `${newVal ? 'Favorite' : 'Unfavorite'} "${dishName}"`,
        message: `I'll ${newVal ? 'add' : 'remove'} "${dishName}" ${newVal ? 'to' : 'from'} favorites.`,
      };
    }

    await db.prepare('UPDATE dishes SET is_favorite = ? WHERE id = ?').run(newVal, dishId);
    if (opts.broadcast) opts.broadcast('dish_updated', { id: dishId });

    return { success: true, message: `"${dishName}" ${newVal ? 'added to' : 'removed from'} favorites.` };
  },

  async complete_task(input, opts) {
    const db = await getDb();
    const task = await db.prepare('SELECT * FROM tasks WHERE id = ?').get(input.task_id);
    if (!task) return { success: false, message: 'Task not found.' };

    const completed = input.completed !== undefined ? input.completed : true;

    if (opts.preview) {
      return {
        description: `${completed ? 'Complete' : 'Uncomplete'} task: "${task.title}"`,
        message: `I'll mark "${task.title}" as ${completed ? 'complete' : 'incomplete'}.`,
      };
    }

    if (completed) {
      await db.prepare("UPDATE tasks SET completed = 1, completed_at = NOW(), updated_at = NOW() WHERE id = ?").run(input.task_id);
    } else {
      await db.prepare("UPDATE tasks SET completed = 0, completed_at = NULL, updated_at = NOW() WHERE id = ?").run(input.task_id);
    }
    if (opts.broadcast) opts.broadcast('task_updated', { id: input.task_id });

    return { success: true, message: `"${task.title}" marked as ${completed ? 'complete' : 'incomplete'}.` };
  },

  async batch_complete_tasks(input, opts) {
    const db = await getDb();
    const completed = input.completed !== undefined ? input.completed : true;
    const ids = input.task_ids || [];

    if (!ids.length) return { success: true, message: 'No task IDs provided.' };

    if (opts.preview) {
      return {
        description: `${completed ? 'Complete' : 'Uncomplete'} ${ids.length} task(s)`,
        message: `I'll mark ${ids.length} task(s) as ${completed ? 'complete' : 'incomplete'}.`,
      };
    }

    const placeholders = ids.map(() => '?').join(',');
    if (completed) {
      await db.prepare(`UPDATE tasks SET completed = 1, completed_at = NOW(), updated_at = NOW() WHERE id IN (${placeholders})`).run(...ids);
    } else {
      await db.prepare(`UPDATE tasks SET completed = 0, completed_at = NULL, updated_at = NOW() WHERE id IN (${placeholders})`).run(...ids);
    }
    if (opts.broadcast) opts.broadcast('tasks_batch_updated', { ids, completed });

    return { success: true, message: `${ids.length} task(s) marked as ${completed ? 'complete' : 'incomplete'}.` };
  },

  async duplicate_dish(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { description: 'Dish not found', message: 'Could not find that dish.' };
    const { dishId, dishName } = resolved;

    if (opts.preview) {
      return {
        description: `Duplicate "${dishName}"`,
        message: `I'll create a copy of "${dishName}" with all ingredients, directions, allergens, and tags.`,
      };
    }

    const dish = await db.prepare('SELECT * FROM dishes WHERE id = ?').get(dishId);
    const newName = `${dish.name} (Copy)`;
    const result = await db.prepare(
      'INSERT INTO dishes (name, description, category, chefs_notes, suggested_price, batch_yield) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(newName, dish.description, dish.category, dish.chefs_notes, dish.suggested_price, dish.batch_yield);
    const newId = result.lastInsertRowid;

    // Copy ingredients
    const ingredients = await db.prepare('SELECT * FROM dish_ingredients WHERE dish_id = ?').all(dishId);
    for (const ing of ingredients) {
      await db.prepare('INSERT INTO dish_ingredients (dish_id, ingredient_id, quantity, unit, prep_note, sort_order) VALUES (?, ?, ?, ?, ?, ?)').run(
        newId, ing.ingredient_id, ing.quantity, ing.unit, ing.prep_note, ing.sort_order
      );
    }

    // Copy section headers
    const headers = await db.prepare('SELECT * FROM dish_section_headers WHERE dish_id = ?').all(dishId);
    for (const h of headers) {
      await db.prepare('INSERT INTO dish_section_headers (dish_id, label, sort_order) VALUES (?, ?, ?)').run(newId, h.label, h.sort_order);
    }

    // Copy directions
    const directions = await db.prepare('SELECT * FROM dish_directions WHERE dish_id = ?').all(dishId);
    for (const dir of directions) {
      await db.prepare('INSERT INTO dish_directions (dish_id, type, text, sort_order) VALUES (?, ?, ?, ?)').run(newId, dir.type, dir.text, dir.sort_order);
    }

    // Run ingredient allergen detection for the new dish
    const { updateDishAllergens: detectAllergens } = require('../allergenDetector');
    await detectAllergens(newId);

    // Copy dish-level manual allergen overrides
    const manualAllergens = await db.prepare("SELECT allergen FROM dish_allergens WHERE dish_id = ? AND source = 'manual'").all(dishId);
    for (const a of manualAllergens) {
      await db.prepare("INSERT INTO dish_allergens (dish_id, allergen, source) VALUES (?, ?, 'manual') ON CONFLICT (dish_id, allergen) DO NOTHING").run(newId, a.allergen);
    }

    // Copy tags
    const tags = await db.prepare('SELECT * FROM dish_tags WHERE dish_id = ?').all(dishId);
    for (const t of tags) {
      await db.prepare('INSERT INTO dish_tags (dish_id, tag_id) VALUES (?, ?)').run(newId, t.tag_id);
    }

    const undoId = await saveSnapshot('dish', newId, 'create', null);
    if (opts.broadcast) opts.broadcast('dish_created', { id: newId });

    return {
      success: true,
      message: `"${dishName}" duplicated as "${newName}".`,
      entityType: 'dish',
      entityId: newId,
      undoId,
      navigateTo: `#/dishes/${newId}/edit`,
    };
  },

  // ─── Allergen Handlers ─────────────────────────────────────────

  async add_allergen(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { success: false, message: 'Dish not found.' };
    const { dishId, dishName } = resolved;

    if (opts.preview) {
      return {
        description: `Add ${input.allergen} allergen to "${dishName}"`,
        message: `I'll flag "${dishName}" as containing ${input.allergen}.`,
      };
    }

    // Check if already exists
    const existing = await db.prepare('SELECT 1 FROM dish_allergens WHERE dish_id = ? AND allergen = ?').get(dishId, input.allergen);
    if (existing) return { success: true, message: `"${dishName}" already has ${input.allergen} flagged.` };

    await db.prepare("INSERT INTO dish_allergens (dish_id, allergen, source) VALUES (?, ?, 'manual')").run(dishId, input.allergen);
    if (opts.broadcast) opts.broadcast('dish_updated', { id: dishId });

    return { success: true, message: `Added ${input.allergen} allergen to "${dishName}".` };
  },

  async remove_allergen(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { success: false, message: 'Dish not found.' };
    const { dishId, dishName } = resolved;

    if (opts.preview) {
      return {
        description: `Remove ${input.allergen} from "${dishName}"`,
        message: `I'll remove the ${input.allergen} allergen flag from "${dishName}".`,
      };
    }

    const result = await db.prepare('DELETE FROM dish_allergens WHERE dish_id = ? AND allergen = ?').run(dishId, input.allergen);
    if (result.changes === 0) return { success: true, message: `"${dishName}" didn't have ${input.allergen} flagged.` };

    if (opts.broadcast) opts.broadcast('dish_updated', { id: dishId });
    return { success: true, message: `Removed ${input.allergen} from "${dishName}".` };
  },

  // ─── Prep Task Generation Handler ─────────────────────────────

  async generate_prep_tasks(input, opts) {
    const db = await getDb();
    const resolved = await resolveMenu(db, input);
    if (!resolved) return { description: 'Menu not found', message: 'Could not find that menu.' };
    const { menuId, menuName } = resolved;

    const dishCount = (await db.prepare(
      'SELECT COUNT(*) as cnt FROM menu_dishes md JOIN dishes d ON md.dish_id = d.id WHERE md.menu_id = ? AND d.deleted_at IS NULL'
    ).get(menuId)).cnt;

    if (opts.preview) {
      return {
        description: `Generate prep tasks for "${menuName}" (${dishCount} dishes)`,
        message: `I'll generate prep tasks for all ${dishCount} dishes on "${menuName}". Existing auto-generated tasks will be replaced; manually edited tasks will be preserved.`,
      };
    }

    // Use the task generator service
    const { generateAndPersistTasks } = require('../taskGenerator');
    const result = await generateAndPersistTasks(menuId);

    if (opts.broadcast) opts.broadcast('tasks_generated', { menu_id: menuId });

    return {
      success: true,
      message: `Generated ${result.prep_count} prep task(s) for "${menuName}".`,
      entityType: 'menu',
      entityId: menuId,
    };
  },

  // ─── Advisory Tool Handlers (text-only, Haiku provides the advice) ──

  async suggest_dish_pairings(input, opts) {
    const db = await getDb();
    let dishInfo = '';
    if (input.dish_id || input.dish_name) {
      const resolved = await resolveDish(db, input);
      if (resolved) {
        const dish = await db.prepare('SELECT name, category, description FROM dishes WHERE id = ?').get(resolved.dishId);
        const ingredients = await db.prepare(
          'SELECT i.name FROM dish_ingredients di JOIN ingredients i ON di.ingredient_id = i.id WHERE di.dish_id = ?'
        ).all(resolved.dishId);
        dishInfo = `Dish: "${dish.name}" (${dish.category || 'other'}). ${dish.description || ''}. Ingredients: ${ingredients.map(i => i.name).join(', ')}`;
      }
    }

    // Get available dishes for context
    const available = await db.prepare(
      "SELECT name, category FROM dishes WHERE deleted_at IS NULL ORDER BY name LIMIT 30"
    ).all();

    if (opts.preview) {
      return {
        description: 'Suggest dish pairings',
        message: 'I\'ll suggest dishes that pair well together.',
        needsAiProcessing: true,
        dishInfo,
        availableDishes: available.map(d => `${d.name} (${d.category})`).join(', '),
        context: input.context || '',
      };
    }

    return { success: true, message: 'Pairing suggestions provided.', dishInfo, availableDishes: available };
  },

  async dietary_analysis(input, opts) {
    const db = await getDb();
    const resolved = await resolveMenu(db, input);
    if (!resolved) return { success: false, message: 'Menu not found.' };
    const { menuId, menuName } = resolved;

    // Gather full menu data for Haiku
    const dishes = await db.prepare(
      `SELECT d.id, d.name, d.category FROM menu_dishes md
       JOIN dishes d ON md.dish_id = d.id WHERE md.menu_id = ? AND d.deleted_at IS NULL`
    ).all(menuId);

    const menuData = [];
    for (const d of dishes) {
      const ingredients = await db.prepare(
        'SELECT i.name FROM dish_ingredients di JOIN ingredients i ON di.ingredient_id = i.id WHERE di.dish_id = ?'
      ).all(d.id);
      const allergens = await getDishAllergens(d.id);
      menuData.push({
        name: d.name,
        category: d.category,
        ingredients: ingredients.map(i => i.name),
        allergens: allergens.map(a => a.allergen),
      });
    }

    if (opts.preview) {
      return {
        description: `Dietary analysis for "${menuName}"${input.diet ? ` (${input.diet})` : ''}`,
        message: `I'll analyze "${menuName}" for dietary suitability.`,
        needsAiProcessing: true,
        menuData,
        diet: input.diet || 'general',
      };
    }

    return { success: true, message: 'Dietary analysis provided.', menuData };
  },

  suggest_substitution(input, opts) {
    if (opts.preview) {
      return {
        description: `Suggest substitution for "${input.ingredient_name}"`,
        message: `I'll suggest alternatives for "${input.ingredient_name}"${input.reason ? ` (reason: ${input.reason})` : ''}.`,
        needsAiProcessing: true,
      };
    }
    return { success: true, message: 'Substitution suggestions provided.' };
  },

  async suggest_price(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { success: false, message: 'Dish not found.' };
    const { dishId, dishName } = resolved;

    const dish = await db.prepare('SELECT batch_yield, suggested_price FROM dishes WHERE id = ?').get(dishId);
    const ingredients = await db.prepare(
      `SELECT di.quantity, i.unit_cost, i.name
       FROM dish_ingredients di JOIN ingredients i ON di.ingredient_id = i.id WHERE di.dish_id = ?`
    ).all(dishId);

    let totalCost = 0;
    for (const ing of ingredients) {
      if (ing.quantity && ing.unit_cost) totalCost += ing.quantity * ing.unit_cost;
    }
    const portionCost = dish.batch_yield > 0 ? totalCost / dish.batch_yield : totalCost;
    const targetPct = input.target_food_cost_percent || 30;
    const suggestedPrice = portionCost > 0 ? (portionCost / (targetPct / 100)) : 0;

    const parts = [
      `Pricing analysis for "${dishName}":`,
      `Total batch cost: ${totalCost.toFixed(2)}`,
      `Batch yield: ${dish.batch_yield || 1} portions`,
      `Cost per portion: ${portionCost.toFixed(2)}`,
      `Current price: ${dish.suggested_price || 'not set'}`,
      `Target food cost: ${targetPct}%`,
      `Suggested price: ${suggestedPrice.toFixed(2)}`,
    ];

    if (dish.suggested_price && portionCost > 0) {
      const currentPct = (portionCost / dish.suggested_price) * 100;
      parts.push(`Current food cost %: ${currentPct.toFixed(1)}%`);
      if (currentPct > 35) parts.push('Warning: current price gives food cost over 35%');
    }

    const message = parts.join('\n');
    if (opts.preview) return { description: `Pricing: "${dishName}"`, message };
    return { success: true, message };
  },

  // ─── Recipe Building Handlers ──────────────────────────────────

  async add_ingredient_to_dish(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { success: false, message: 'Could not find that dish.' };
    const { dishId, dishName } = resolved;

    const name = typeof input.ingredient_name === 'string' ? input.ingredient_name.trim() : '';
    if (input.quantity !== undefined && input.quantity !== null
      && (typeof input.quantity !== 'number' || !Number.isFinite(input.quantity) || input.quantity < 0)) {
      return { success: false, message: 'quantity must be a number of 0 or more.' };
    }

    // Exact matches only: a substring match would put "Salted butter" in for "salt".
    let ingredient = null;
    if (input.ingredient_id) {
      ingredient = await db.prepare('SELECT id, name FROM ingredients WHERE id = ?').get(input.ingredient_id);
      if (!ingredient) return { success: false, message: `No ingredient has id ${input.ingredient_id}.` };
    } else {
      if (!name) return { success: false, message: 'Give ingredient_name or ingredient_id.' };
      ingredient = await db.prepare('SELECT id, name FROM ingredients WHERE name = ?').get(name);
      if (!ingredient && !input.create_new) {
        const similar = await findSimilarIngredients(db, name);
        if (similar.length) {
          return {
            success: false,
            message: `No ingredient is called exactly "${name}", but these are similar. Nothing was added: call again with ingredient_id to use one, or create_new: true to add "${name}" as a new ingredient.`,
            similar_ingredients: similar,
          };
        }
      }
    }
    if (input.allergens !== undefined && input.allergens !== null) {
      const err = allergenListError(input.allergens);
      if (err) return { success: false, message: err };
    } else if (!ingredient) {
      return allergensRequiredResult([name]);
    }

    if (opts.preview) {
      const qty = input.quantity ? `${input.quantity} ${input.unit || ''}` : '';
      const label = ingredient ? ingredient.name : name;
      return {
        description: `Add ${qty} ${label} to "${dishName}"`,
        message: `I'll add ${qty ? qty + ' ' : ''}${label} to "${dishName}".`,
      };
    }

    let created = false;
    const row = await db.transaction(async (tx) => {
      let ing = ingredient;
      if (!ing) {
        await tx.prepare('INSERT INTO ingredients (name) VALUES (?) ON CONFLICT DO NOTHING').run(name);
        ing = await tx.prepare('SELECT id, name FROM ingredients WHERE name = ?').get(name);
        created = true;
      }
      // Rows and section headers share one ordering; go after both.
      const { mx } = await tx.prepare(`
        SELECT GREATEST(
          (SELECT COALESCE(MAX(sort_order), -1) FROM dish_ingredients WHERE dish_id = ?),
          (SELECT COALESCE(MAX(sort_order), -1) FROM dish_section_headers WHERE dish_id = ?)
        ) AS mx`).get(dishId, dishId);
      await tx.prepare(
        'INSERT INTO dish_ingredients (dish_id, ingredient_id, quantity, unit, prep_note, sort_order) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(dishId, ing.id, input.quantity || 0, (input.unit || '').trim() || 'each', (input.prep_note || '').trim(), mx + 1);
      if (Array.isArray(input.allergens)) await setClaudeAllergens(tx, ing.id, input.allergens);
      const { updateDishAllergens } = require('../allergenDetector');
      await updateDishAllergens(dishId, tx);
      return ing;
    });

    if (opts.broadcast) {
      if (created) opts.broadcast('ingredient_created', { id: row.id });
      opts.broadcast('dish_updated', { id: dishId });
    }

    const qty = input.quantity ? `${input.quantity} ${input.unit || ''}` : '';
    return {
      success: true,
      message: `Added ${qty ? qty + ' ' : ''}${row.name} to "${dishName}".`
        + (created ? ` "${row.name}" is new to PlateStack and needs a cost.` : ''),
      ingredient_id: row.id,
      new_ingredient: created || undefined,
      entityType: 'dish',
      entityId: dishId,
    };
  },

  async remove_ingredient_from_dish(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { success: false, message: 'Could not find that dish.' };
    const { dishId, dishName } = resolved;

    const picked = await pickDishIngredientRow(db, dishId, dishName, input);
    if (picked.result) return picked.result;
    const target = picked.row;
    if (opts.preview) {
      return { description: `Remove ${target.name} from "${dishName}"`, message: `I'll remove "${target.name}" from "${dishName}".` };
    }

    await db.transaction(async (tx) => {
      await tx.prepare('DELETE FROM dish_ingredients WHERE id = ?').run(target.id);
      const { updateDishAllergens } = require('../allergenDetector');
      await updateDishAllergens(dishId, tx);
    });
    if (opts.broadcast) opts.broadcast('dish_updated', { id: dishId });

    const what = [target.quantity ? `${target.quantity} ${target.unit}` : '', target.name, target.prep_note ? `(${target.prep_note})` : '']
      .filter(Boolean).join(' ');
    return { success: true, message: `Removed ${what} from "${dishName}".`, entityType: 'dish', entityId: dishId };
  },

  async add_direction_to_dish(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { success: false, message: 'Dish not found.' };
    const { dishId, dishName } = resolved;

    const dirType = input.type || 'step';

    if (opts.preview) {
      const label = dirType === 'section' ? `section header: "${input.text}"` : `step: "${input.text}"`;
      return {
        description: `Add ${label} to "${dishName}"`,
        message: `I'll add a ${label} to "${dishName}".`,
      };
    }

    // Get existing directions to figure out sort_order
    const existing = await db.prepare('SELECT sort_order FROM dish_directions WHERE dish_id = ? ORDER BY sort_order DESC LIMIT 1').get(dishId);
    const nextSort = existing ? existing.sort_order + 1 : 0;

    if (input.position !== undefined && input.position !== null) {
      // Shift existing directions to make room
      await db.prepare('UPDATE dish_directions SET sort_order = sort_order + 1 WHERE dish_id = ? AND sort_order >= ?').run(dishId, input.position);
      await db.prepare('INSERT INTO dish_directions (dish_id, type, text, sort_order) VALUES (?, ?, ?, ?)').run(dishId, dirType, input.text, input.position);
    } else {
      await db.prepare('INSERT INTO dish_directions (dish_id, type, text, sort_order) VALUES (?, ?, ?, ?)').run(dishId, dirType, input.text, nextSort);
    }

    // Clear legacy chefs_notes since we now have structured directions
    await db.prepare('UPDATE dishes SET chefs_notes = ? WHERE id = ?').run('', dishId);

    if (opts.broadcast) opts.broadcast('dish_updated', { id: dishId });

    const label = dirType === 'section' ? 'section header' : 'step';
    return { success: true, message: `Added ${label} to "${dishName}": "${input.text}".`, entityType: 'dish', entityId: dishId };
  },

  async add_tag(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { success: false, message: 'Dish not found.' };
    const { dishId, dishName } = resolved;

    const tagName = input.tag.trim();

    if (opts.preview) {
      return {
        description: `Add tag "${tagName}" to "${dishName}"`,
        message: `I'll tag "${dishName}" with "${tagName}".`,
      };
    }

    // Find or create the tag (citext handles case-insensitive matching)
    let tag = await db.prepare('SELECT id FROM tags WHERE name = ?').get(tagName);
    if (!tag) {
      await db.prepare('INSERT INTO tags (name) VALUES (?)').run(tagName);
      tag = await db.prepare('SELECT id FROM tags WHERE name = ?').get(tagName);
    }

    // Check if already tagged
    const existing = await db.prepare('SELECT 1 FROM dish_tags WHERE dish_id = ? AND tag_id = ?').get(dishId, tag.id);
    if (existing) {
      return { success: true, message: `"${dishName}" is already tagged with "${tagName}".` };
    }

    await db.prepare('INSERT INTO dish_tags (dish_id, tag_id) VALUES (?, ?)').run(dishId, tag.id);
    if (opts.broadcast) opts.broadcast('dish_updated', { id: dishId });

    return { success: true, message: `Tagged "${dishName}" with "${tagName}".` };
  },

  async remove_tag(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { success: false, message: 'Dish not found.' };
    const { dishId, dishName } = resolved;

    const tagName = input.tag.trim();

    if (opts.preview) {
      return {
        description: `Remove tag "${tagName}" from "${dishName}"`,
        message: `I'll remove the "${tagName}" tag from "${dishName}".`,
      };
    }

    const tag = await db.prepare('SELECT id FROM tags WHERE name = ?').get(tagName);
    if (!tag) {
      return { success: true, message: `Tag "${tagName}" doesn't exist.` };
    }

    const result = await db.prepare('DELETE FROM dish_tags WHERE dish_id = ? AND tag_id = ?').run(dishId, tag.id);
    if (result.changes === 0) {
      return { success: true, message: `"${dishName}" doesn't have the "${tagName}" tag.` };
    }

    if (opts.broadcast) opts.broadcast('dish_updated', { id: dishId });
    return { success: true, message: `Removed tag "${tagName}" from "${dishName}".` };
  },

  // ─── Database Query Handler ────────────────────────────────────

  async query_database(input, opts) {
    const sql = (input.sql || '').trim();

    // Validate: a single SELECT / WITH statement. This tool is auto-approved,
    // so the real guarantee comes from running it in a READ ONLY transaction
    // below — the checks here just give the model a clear error early.
    const normalised = sql.replace(/\s+/g, ' ').toLowerCase();
    if (!normalised.startsWith('select') && !normalised.startsWith('with')) {
      return { success: false, message: 'Only SELECT queries (and WITH/CTE) are allowed.' };
    }
    if (sql.replace(/;\s*$/, '').includes(';')) {
      return { success: false, message: 'Query rejected: only a single statement is allowed.' };
    }
    // Credentials and server internals are never needed to answer kitchen questions.
    if (/\b(settings|passkey_credentials|oauth_\w+)\b|\bpg_\w+|\binformation_schema\b/.test(normalised)) {
      return { success: false, message: 'Query rejected: that table is not available to Claude.' };
    }

    if (opts.preview) {
      return {
        description: input.explanation || 'Run database query',
        message: `I'll run this query: ${sql}`,
      };
    }

    const db = await getDb();
    try {
      const rows = await db.transaction(async (tx) => {
        await tx.exec('SET TRANSACTION READ ONLY');
        await tx.exec("SET LOCAL statement_timeout = '5s'");
        return tx.prepare(sql.replace(/;\s*$/, '')).all();
      });

      // Cap output to avoid flooding the context
      const maxRows = 50;
      const truncated = rows.length > maxRows;
      const display = truncated ? rows.slice(0, maxRows) : rows;

      if (!display.length) {
        return { success: true, message: input.explanation ? `${input.explanation}: No results found.` : 'Query returned no results.' };
      }

      // Format as a readable table
      const columns = Object.keys(display[0]);
      const lines = display.map(row =>
        columns.map(col => {
          const val = row[col];
          return val === null ? 'NULL' : String(val);
        }).join(' | ')
      );

      const header = columns.join(' | ');
      const separator = columns.map(c => '-'.repeat(Math.max(c.length, 3))).join('-+-');
      let message = `${header}\n${separator}\n${lines.join('\n')}`;

      if (truncated) {
        message += `\n\n(Showing ${maxRows} of ${rows.length} total rows)`;
      } else {
        message += `\n\n(${rows.length} row${rows.length === 1 ? '' : 's'})`;
      }

      if (input.explanation) {
        message = `${input.explanation}:\n\n${message}`;
      }

      return { success: true, message };
    } catch (err) {
      return { success: false, message: `Query error: ${err.message}` };
    }
  },

  // ─── Ingredient Management Handlers ────────────────────────────

  async find_duplicate_ingredients(input, _opts) {
    const db = await getDb();
    const all = await db.prepare('SELECT id, name, unit_cost, base_unit, category FROM ingredients ORDER BY name').all();

    if (!all.length) return { success: true, message: 'No ingredients in the database.' };

    // Build usage counts
    const usageMap = {};
    const usageRows = await db.prepare('SELECT ingredient_id, COUNT(*) as cnt FROM dish_ingredients GROUP BY ingredient_id').all();
    for (const row of usageRows) usageMap[row.ingredient_id] = row.cnt;

    // Normalize name for comparison
    function normalize(name) {
      return name.toLowerCase()
        .replace(/[,\-()]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }

    // Extract core words (remove common qualifiers)
    const qualifiers = new Set(['fresh', 'dried', 'ground', 'whole', 'organic', 'extra', 'virgin', 'fine', 'coarse', 'large', 'small', 'medium', 'raw', 'unsalted', 'salted', 'frozen', 'canned', 'chopped', 'minced', 'sliced', 'diced']);
    function coreWords(name) {
      return normalize(name).split(' ').filter(w => !qualifiers.has(w) && w.length > 1).sort().join(' ');
    }

    const threshold = input.threshold || 'moderate';
    const groups = [];
    const used = new Set();

    for (let i = 0; i < all.length; i++) {
      if (used.has(all[i].id)) continue;
      const group = [all[i]];
      const normI = normalize(all[i].name);
      const coreI = coreWords(all[i].name);

      for (let j = i + 1; j < all.length; j++) {
        if (used.has(all[j].id)) continue;
        const normJ = normalize(all[j].name);
        const coreJ = coreWords(all[j].name);

        let isMatch = false;
        if (threshold === 'strict') {
          // Only near-identical names
          isMatch = normI === normJ;
        } else if (threshold === 'moderate') {
          // Same core words, or one contains the other
          isMatch = coreI === coreJ || normI.includes(normJ) || normJ.includes(normI);
        } else {
          // Loose: share majority of core words
          const wordsI = coreI.split(' ');
          const wordsJ = coreJ.split(' ');
          const shared = wordsI.filter(w => wordsJ.includes(w)).length;
          const maxLen = Math.max(wordsI.length, wordsJ.length);
          isMatch = maxLen > 0 && shared / maxLen >= 0.5;
        }

        if (isMatch) {
          group.push(all[j]);
          used.add(all[j].id);
        }
      }

      if (group.length > 1) {
        used.add(all[i].id);
        groups.push(group);
      }
    }

    if (!groups.length) return { success: true, message: 'No duplicate ingredients found.' };

    const lines = groups.map((group, idx) => {
      const items = group.map(g => {
        const usage = usageMap[g.id] || 0;
        return `  - "${g.name}" (ID:${g.id}, ${g.base_unit || 'no unit'}, cost:${g.unit_cost || 0}, used in ${usage} dish${usage !== 1 ? 'es' : ''})`;
      });
      return `Group ${idx + 1}:\n${items.join('\n')}`;
    });

    return {
      success: true,
      message: `Found ${groups.length} group${groups.length !== 1 ? 's' : ''} of potential duplicates:\n\n${lines.join('\n\n')}\n\nTo merge, use merge_ingredients with the source (to remove) and target (to keep) ingredient IDs.`,
    };
  },

  async merge_ingredients(input, opts) {
    const db = await getDb();

    // Resolve ingredient by name: exact match first, then LIKE fallback (prefer shorter names)
    async function resolveByName(name) {
      // Exact case-insensitive match first (citext handles this)
      let ing = await db.prepare("SELECT id, name FROM ingredients WHERE name = ?").get(name);
      if (ing) return ing;
      // LIKE fallback — prefer shorter names (more likely the canonical one)
      ing = await db.prepare("SELECT id, name FROM ingredients WHERE name ILIKE ? ORDER BY LENGTH(name) ASC LIMIT 1").get(`%${name}%`);
      return ing || null;
    }

    // Resolve source
    let sourceId = input.source_id;
    let sourceName = input.source_name;
    if (!sourceId && sourceName) {
      const ing = await resolveByName(sourceName);
      if (ing) { sourceId = ing.id; sourceName = ing.name; }
    }
    if (sourceId && !sourceName) {
      const ing = await db.prepare('SELECT name FROM ingredients WHERE id = ?').get(sourceId);
      if (ing) sourceName = ing.name;
    }
    if (!sourceId) return { success: false, description: 'Source ingredient not found', message: `Could not find source ingredient "${sourceName || input.source_id}". It may have already been merged or deleted. Skip this pair and continue with the next one.` };

    // Resolve target — exclude source to prevent same-ingredient matches
    let targetId = input.target_id;
    let targetName = input.target_name;
    if (!targetId && targetName) {
      // Exact match first, excluding source
      let ing = await db.prepare("SELECT id, name FROM ingredients WHERE name = ? AND id != ?").get(targetName, sourceId);
      if (!ing) {
        ing = await db.prepare("SELECT id, name FROM ingredients WHERE name ILIKE ? AND id != ? ORDER BY LENGTH(name) ASC LIMIT 1").get(`%${targetName}%`, sourceId);
      }
      if (ing) { targetId = ing.id; targetName = ing.name; }
    }
    if (targetId && !targetName) {
      const ing = await db.prepare('SELECT name FROM ingredients WHERE id = ?').get(targetId);
      if (ing) targetName = ing.name;
    }
    if (!targetId) return { success: false, description: 'Target ingredient not found', message: `Could not find target ingredient "${targetName || input.target_id}". It may have already been merged or deleted. Skip this pair and continue with the next one.` };

    if (sourceId === targetId) return { success: false, description: 'Same ingredient', message: `Source and target resolved to the same ingredient (ID ${sourceId}: "${sourceName}"). Skip this pair and continue with the next one.` };

    // Count affected recipes
    const affectedDishes = (await db.prepare('SELECT COUNT(*) as cnt FROM dish_ingredients WHERE ingredient_id = ?').get(sourceId)).cnt;

    if (opts.preview) {
      return {
        description: `Merge "${sourceName}" → "${targetName}" (${affectedDishes} recipe${affectedDishes !== 1 ? 's' : ''} affected)`,
        message: `I'll merge "${sourceName}" into "${targetName}". ${affectedDishes} dish recipe${affectedDishes !== 1 ? 's' : ''} will be updated to use "${targetName}" instead. "${sourceName}" will be deleted.`,
      };
    }

    // Save snapshot for undo
    const sourceData = await db.prepare('SELECT * FROM ingredients WHERE id = ?').get(sourceId);
    const affectedRows = await db.prepare('SELECT * FROM dish_ingredients WHERE ingredient_id = ?').all(sourceId);
    const undoId = await saveSnapshot('ingredient', sourceId, 'delete', {
      ingredient: sourceData,
      dish_ingredients: affectedRows,
    });

    // Reassign dish_ingredients from source to target
    // Handle UNIQUE constraint: if a dish already has the target ingredient, keep the existing one and remove the source entry
    const dishesWithTarget = new Set(
      (await db.prepare('SELECT dish_id FROM dish_ingredients WHERE ingredient_id = ?').all(targetId)).map(r => r.dish_id)
    );

    for (const row of affectedRows) {
      if (dishesWithTarget.has(row.dish_id)) {
        // Dish already has target ingredient — just remove the source entry
        await db.prepare('DELETE FROM dish_ingredients WHERE dish_id = ? AND ingredient_id = ?').run(row.dish_id, sourceId);
      } else {
        // Update to point to target
        await db.prepare('UPDATE dish_ingredients SET ingredient_id = ? WHERE dish_id = ? AND ingredient_id = ?').run(targetId, row.dish_id, sourceId);
      }
    }

    // Delete the source ingredient
    await db.prepare('DELETE FROM ingredients WHERE id = ?').run(sourceId);

    if (opts.broadcast) {
      opts.broadcast('ingredient_updated', { id: targetId });
    }

    return {
      success: true,
      message: `Merged "${sourceName}" into "${targetName}". ${affectedDishes} recipe${affectedDishes !== 1 ? 's' : ''} updated.`,
      undoId,
      entityType: 'ingredient',
      entityId: targetId,
    };
  },

  async delete_ingredient(input, opts) {
    const db = await getDb();
    const resolved = await resolveIngredient(db, input);
    if (!resolved) return { success: false, description: 'Ingredient not found', message: 'Could not find that ingredient. It may have already been deleted. Skip and continue.' };
    const { ingredientId, ingredientName } = resolved;

    const usage = (await db.prepare('SELECT COUNT(*) as cnt FROM dish_ingredients WHERE ingredient_id = ?').get(ingredientId)).cnt;

    if (usage > 0) {
      return {
        description: `"${ingredientName}" is used in ${usage} dish${usage !== 1 ? 'es' : ''}`,
        message: `Cannot delete "${ingredientName}" — it's used in ${usage} dish recipe${usage !== 1 ? 's' : ''}. Use merge_ingredients to consolidate it with another ingredient instead.`,
      };
    }

    if (opts.preview) {
      return {
        description: `Delete ingredient: "${ingredientName}"`,
        message: `I'll delete "${ingredientName}" from the ingredient list. It's not used in any recipes.`,
      };
    }

    const current = await db.prepare('SELECT * FROM ingredients WHERE id = ?').get(ingredientId);
    const undoId = await saveSnapshot('ingredient', ingredientId, 'delete', current);

    await db.prepare('DELETE FROM ingredients WHERE id = ?').run(ingredientId);

    return {
      success: true,
      message: `Ingredient "${ingredientName}" deleted.`,
      undoId,
      entityType: 'ingredient',
      entityId: ingredientId,
    };
  },

  // ─── Recipe editing & pricing ─────────────────────────────────

  async set_dish_ingredients(input, opts) {
    if (!Array.isArray(input.ingredients)) return { success: false, message: 'ingredients must be a list.' };
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { success: false, message: 'Dish not found. Use search_dishes to find its id.' };
    const { dishId, dishName } = resolved;

    const recipe = validateRecipe({ name: dishName, ingredients: input.ingredients });
    if (recipe.error) return { success: false, message: recipe.error };

    const missingAllergens = await newIngredientsWithoutAllergens(db, recipe.ingredients);
    if (missingAllergens.length) return allergensRequiredResult(missingAllergens);

    const previous = await snapshotDishIngredients(db, dishId);
    const newIngredients = await db.transaction(async (tx) => {
      const fresh = await newIngredientNames(tx, recipe.ingredients);
      await tx.prepare('DELETE FROM dish_ingredients WHERE dish_id = ?').run(dishId);
      await tx.prepare('DELETE FROM dish_section_headers WHERE dish_id = ?').run(dishId);
      await saveIngredients(tx, dishId, recipe.ingredients.map(r => (r.section ? { section_header: r.section } : r)));
      await applyClaudeAllergens(tx, recipe.ingredients);
      const { updateDishAllergens } = require('../allergenDetector');
      await updateDishAllergens(dishId, tx);
      return fresh;
    });
    const undoId = await saveSnapshot('dish', dishId, 'update', { ingredients: previous });
    if (opts.broadcast) {
      if (newIngredients.length) opts.broadcast('ingredient_created', { dish_id: dishId });
      opts.broadcast('dish_updated', { id: dishId });
    }

    const count = recipe.ingredients.filter(r => r.name).length;
    return {
      success: true,
      message: `"${dishName}" now has ${count} ingredient${count === 1 ? '' : 's'}.`
        + (newIngredients.length ? ` ${newIngredients.length} new to PlateStack and need${newIngredients.length === 1 ? 's' : ''} a cost.` : ''),
      dish_id: dishId,
      new_ingredients: newIngredients.length ? newIngredients : undefined,
      allergens: (await getDishAllergens(dishId)).map(a => a.allergen),
      entityType: 'dish',
      entityId: dishId,
      undoId,
    };
  },

  async update_dish_ingredient(input, opts) {
    const db = await getDb();
    const resolved = await resolveDish(db, input);
    if (!resolved) return { success: false, message: 'Dish not found. Use search_dishes to find its id.' };
    const { dishId, dishName } = resolved;

    const picked = await pickDishIngredientRow(db, dishId, dishName, {
      ingredient_id: input.ingredient_id,
      ingredient_name: input.ingredient_name,
      prep_note: input.match_prep_note,
      quantity: input.match_quantity,
    });
    if (picked.result) return picked.result;
    const row = picked.row;

    const sets = [];
    const params = [];
    const changes = [];
    if (input.quantity !== undefined && input.quantity !== null) {
      if (typeof input.quantity !== 'number' || !Number.isFinite(input.quantity) || input.quantity < 0) {
        return { success: false, message: 'quantity must be a number of 0 or more.' };
      }
      sets.push('quantity = ?'); params.push(input.quantity); changes.push(`quantity ${row.quantity} → ${input.quantity}`);
    }
    if (typeof input.unit === 'string' && input.unit.trim()) {
      sets.push('unit = ?'); params.push(input.unit.trim()); changes.push(`unit ${row.unit} → ${input.unit.trim()}`);
    }
    if (typeof input.prep_note === 'string') {
      sets.push('prep_note = ?'); params.push(input.prep_note.trim()); changes.push(`prep note → "${input.prep_note.trim()}"`);
    }
    if (!sets.length) return { success: false, message: 'Nothing to change: give quantity, unit or prep_note.' };

    const previous = await snapshotDishIngredients(db, dishId);
    await db.prepare(`UPDATE dish_ingredients SET ${sets.join(', ')} WHERE id = ?`).run(...params, row.id);
    const undoId = await saveSnapshot('dish', dishId, 'update', { ingredients: previous });
    if (opts.broadcast) opts.broadcast('dish_updated', { id: dishId });

    return {
      success: true,
      message: `${row.name} on "${dishName}": ${changes.join(', ')}.`,
      entityType: 'dish',
      entityId: dishId,
      undoId,
    };
  },

  async update_ingredient_costs(input, opts) {
    const items = input.items;
    if (!Array.isArray(items) || !items.length) return { success: false, message: 'items must be a non-empty list.' };
    if (items.length > MAX_RECIPE_ROWS) return { success: false, message: `At most ${MAX_RECIPE_ROWS} items per call.` };

    // Validate and convert every line before touching anything.
    const lines = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i] || {};
      const label = it.name || (it.ingredient_id ? `#${it.ingredient_id}` : `items[${i}]`);
      const priced = priceToBaseCost(it.price, it.quantity, it.unit);
      if (priced.error) return { success: false, message: `${label}: ${priced.error} Nothing was changed.` };
      if (!it.ingredient_id && !(typeof it.name === 'string' && it.name.trim())) {
        return { success: false, message: `items[${i}] needs a name or ingredient_id. Nothing was changed.` };
      }
      if (it.category !== undefined && !INGREDIENT_CATEGORIES.includes(it.category)) {
        return { success: false, message: `${label}: category must be one of ${INGREDIENT_CATEGORIES.join(', ')}. Nothing was changed.` };
      }
      lines.push({ ...it, label, ...priced });
    }

    const db = await getDb();
    const { found, missing } = await resolveIngredientRefs(db, lines.map(l => ({ ingredient_id: l.ingredient_id, name: l.name })));
    const toCreate = input.create_missing ? missing.filter(m => m.ref.name) : [];
    const noAllergens = toCreate.filter(m => !Array.isArray(lines[m.index].allergens)).map(m => m.ref.name.trim());
    if (noAllergens.length) return allergensRequiredResult(noAllergens);
    for (const m of toCreate) {
      const err = allergenListError(lines[m.index].allergens);
      if (err) return { success: false, message: `${m.ref.name}: ${err} Nothing was changed.` };
    }
    const notDone = input.create_missing ? missing.filter(m => !m.ref.name) : missing;

    const previousRows = found.map(f => ({ id: f.row.id, unit_cost: f.row.unit_cost, base_unit: f.row.base_unit, in_stock: f.row.in_stock }));
    const updated = [];
    const created = [];
    const largeChanges = [];

    await db.transaction(async (tx) => {
      for (const f of found) {
        const line = lines[f.index];
        await tx.prepare('UPDATE ingredients SET unit_cost = ?, base_unit = ? WHERE id = ?').run(line.unit_cost, line.base_unit, f.row.id);
        const was = f.row.unit_cost ? formatCost(f.row.unit_cost, f.row.base_unit) : 'no cost';
        const now = formatCost(line.unit_cost, line.base_unit);
        updated.push(`${f.row.name}: ${now} (was ${was})`);
        if (f.row.unit_cost > 0 && f.row.base_unit === line.base_unit) {
          const ratio = line.unit_cost / f.row.unit_cost;
          if (ratio > 3 || ratio < 1 / 3) largeChanges.push(`${f.row.name}: ${was} → ${now}`);
        }
      }
      for (const m of toCreate) {
        const line = lines[m.index];
        await tx.prepare('INSERT INTO ingredients (name, unit_cost, base_unit, category) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
          .run(m.ref.name.trim(), line.unit_cost, line.base_unit, line.category || 'other');
        const row = await tx.prepare('SELECT id FROM ingredients WHERE name = ?').get(m.ref.name.trim());
        await updateIngredientAllergensTx(tx, row.id);
        await setClaudeAllergens(tx, row.id, lines[m.index].allergens);
        created.push(`${m.ref.name.trim()}: ${formatCost(line.unit_cost, line.base_unit)}`);
      }
    });

    const undoId = previousRows.length ? await saveSnapshot('ingredients', 0, 'update', { rows: previousRows }) : undefined;
    if (opts.broadcast) {
      for (const f of found) opts.broadcast('ingredient_updated', { id: f.row.id });
      if (created.length) opts.broadcast('ingredient_created', {});
    }

    const parts = [`Updated ${updated.length} ingredient price${updated.length === 1 ? '' : 's'}.`];
    if (created.length) parts.push(`Created ${created.length} new ingredient${created.length === 1 ? '' : 's'}.`);
    if (notDone.length) parts.push(`${notDone.length} line${notDone.length === 1 ? ' was' : 's were'} not matched and not changed.`);
    if (largeChanges.length) parts.push('Some prices moved by more than 3x: check them against the invoice.');
    return {
      success: true,
      message: parts.join(' '),
      updated,
      created: created.length ? created : undefined,
      not_matched: notDone.length ? notDone.map(m => ({ line: lines[m.index].label, similar_ingredients: m.similar })) : undefined,
      check_these: largeChanges.length ? largeChanges : undefined,
      undoId,
    };
  },

  // ─── Stock ─────────────────────────────────────────────────────

  async set_ingredient_stock(input, opts) {
    if (!Array.isArray(input.ingredients) || !input.ingredients.length) return { success: false, message: 'ingredients must be a non-empty list.' };
    if (typeof input.in_stock !== 'boolean') return { success: false, message: 'in_stock must be true or false.' };
    const db = await getDb();
    const { found, missing } = await resolveIngredientRefs(db, input.ingredients);
    if (!found.length) {
      return { success: false, message: 'None of those ingredients were found.', not_matched: missing.map(m => ({ line: m.ref.name || m.ref.ingredient_id, similar_ingredients: m.similar })) };
    }
    const previousRows = found.map(f => ({ id: f.row.id, unit_cost: f.row.unit_cost, base_unit: f.row.base_unit, in_stock: f.row.in_stock }));
    await db.transaction(async (tx) => {
      for (const f of found) await tx.prepare('UPDATE ingredients SET in_stock = ? WHERE id = ?').run(input.in_stock ? 1 : 0, f.row.id);
    });
    const undoId = await saveSnapshot('ingredients', 0, 'update', { rows: previousRows });
    if (opts.broadcast) for (const f of found) opts.broadcast('ingredient_updated', { id: f.row.id });

    return {
      success: true,
      message: `Marked ${found.length} ingredient${found.length === 1 ? '' : 's'} ${input.in_stock ? 'in stock' : 'out of stock'}.`
        + (missing.length ? ` ${missing.length} not found.` : ''),
      changed: found.map(f => f.row.name),
      not_matched: missing.length ? missing.map(m => ({ line: m.ref.name || m.ref.ingredient_id, similar_ingredients: m.similar })) : undefined,
      undoId,
    };
  },

  async clear_ingredient_stock(input, opts) {
    const db = await getDb();
    const rows = await db.prepare('SELECT id, unit_cost, base_unit, in_stock FROM ingredients WHERE in_stock <> 0').all();
    if (!rows.length) return { success: true, message: 'Nothing was marked in stock.' };
    await db.prepare('UPDATE ingredients SET in_stock = 0 WHERE in_stock <> 0').run();
    const undoId = await saveSnapshot('ingredients', 0, 'update', { rows });
    if (opts.broadcast) opts.broadcast('ingredients_stock_cleared', { cleared: rows.length });
    return { success: true, message: `Cleared stock on ${rows.length} ingredient${rows.length === 1 ? '' : 's'}.`, undoId };
  },

  // ─── Ingredient allergens ──────────────────────────────────────

  async set_ingredient_allergens(input, opts) {
    const add = input.add || [];
    const remove = input.remove || [];
    if (!Array.isArray(add) || !Array.isArray(remove)) return { success: false, message: 'add and remove must be lists.' };
    if (!add.length && !remove.length) return { success: false, message: 'Give allergens to add or remove.' };
    const bad = [...add, ...remove].filter(a => !EU_ALLERGENS.includes(a));
    if (bad.length) return { success: false, message: `Unknown allergen: ${bad.join(', ')}. Use: ${EU_ALLERGENS.join(', ')}.` };
    const clash = add.filter(a => remove.includes(a));
    if (clash.length) return { success: false, message: `${clash.join(', ')} is in both add and remove.` };

    const db = await getDb();
    const resolved = await resolveIngredient(db, input);
    if (!resolved) return { success: false, message: 'Ingredient not found. Use search_ingredients to find its id.' };
    const { ingredientId, ingredientName } = resolved;

    const before = await db.prepare('SELECT allergen, source FROM ingredient_allergens WHERE ingredient_id = ?').all(ingredientId);
    const autoRemoved = remove.filter(a => before.some(b => b.allergen === a && b.source === 'auto'));
    const keywordsBehind = await keywordsMatching(db, ingredientName, autoRemoved);

    const dishCount = await db.transaction(async (tx) => {
      for (const a of add) {
        await tx.prepare("INSERT INTO ingredient_allergens (ingredient_id, allergen, source) VALUES (?, ?, 'manual') ON CONFLICT (ingredient_id, allergen) DO UPDATE SET source = 'manual'")
          .run(ingredientId, a);
      }
      for (const a of remove) {
        await tx.prepare('DELETE FROM ingredient_allergens WHERE ingredient_id = ? AND allergen = ?').run(ingredientId, a);
      }
      const dishes = await tx.prepare('SELECT DISTINCT dish_id FROM dish_ingredients WHERE ingredient_id = ?').all(ingredientId);
      for (const d of dishes) await refreshDishAllergenRows(tx, d.dish_id);
      return dishes.length;
    });
    const undoId = await saveSnapshot('ingredient_allergens', ingredientId, 'update', { allergens: before });
    if (opts.broadcast) opts.broadcast('ingredient_updated', { id: ingredientId });

    const now = await db.prepare('SELECT allergen FROM ingredient_allergens WHERE ingredient_id = ? ORDER BY allergen').all(ingredientId);
    let message = `${ingredientName} allergens: ${now.length ? now.map(r => r.allergen).join(', ') : 'none'}. Updated ${dishCount} dish${dishCount === 1 ? '' : 'es'} that use it.`;
    if (keywordsBehind.length) {
      message += ` Note: ${keywordsBehind.map(k => `"${k.keyword}" → ${k.allergen}`).join(', ')} matched this name, so detection will add ${keywordsBehind.length === 1 ? 'it' : 'them'} back when a dish using it is saved, unless that keyword is removed or the ingredient is renamed.`;
    }
    return { success: true, message, allergens: now.map(r => r.allergen), undoId };
  },

  async list_ingredient_allergens(input) {
    const db = await getDb();
    const limit = Math.min(Math.max(parseInt(input.limit, 10) || 100, 1), 150);
    const offset = Math.max(parseInt(input.offset, 10) || 0, 0);
    const where = [];
    const params = [];
    if (input.unchecked_only) where.push('i.allergens_checked_at IS NULL');
    if (input.search) { where.push('i.name ILIKE ?'); params.push(`%${input.search}%`); }
    if (input.used_only) where.push('EXISTS (SELECT 1 FROM dish_ingredients di WHERE di.ingredient_id = i.id)');
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const total = await db.prepare(`SELECT COUNT(*)::int AS n FROM ingredients i ${whereSql}`).get(...params);
    const rows = await db.prepare(`
      SELECT i.id, i.name, i.category, i.allergens_checked_at,
        (SELECT COUNT(DISTINCT di.dish_id)::int FROM dish_ingredients di JOIN dishes d ON d.id = di.dish_id
          WHERE di.ingredient_id = i.id AND d.deleted_at IS NULL) AS dish_count
      FROM ingredients i ${whereSql}
      ORDER BY i.name LIMIT ? OFFSET ?`).all(...params, limit, offset);
    const ids = rows.map(r => r.id);
    const allergens = ids.length
      ? await db.prepare(`SELECT ingredient_id, allergen, source FROM ingredient_allergens WHERE ingredient_id IN (${ids.map(() => '?').join(',')}) ORDER BY allergen`).all(...ids)
      : [];
    const counts = await db.prepare(
      'SELECT COUNT(*)::int AS total, COUNT(allergens_checked_at)::int AS checked FROM ingredients'
    ).get();

    const ingredients = rows.map(r => ({
      id: r.id,
      name: r.name,
      category: r.category,
      used_in_dishes: r.dish_count,
      checked_by_claude: !!r.allergens_checked_at,
      allergens: allergens.filter(a => a.ingredient_id === r.id).map(a => ({ allergen: a.allergen, source: ALLERGEN_SOURCE_LABEL[a.source] || a.source })),
    }));
    const next = offset + rows.length < total.n ? offset + rows.length : null;
    return {
      success: true,
      message: `${rows.length} of ${total.n} matching ingredient${total.n === 1 ? '' : 's'} (${counts.checked} of ${counts.total} checked by Claude overall).${next !== null ? ` Next page: offset ${next}.` : ''}`,
      ingredients,
      next_offset: next,
    };
  },

  async update_ingredient_allergens(input, opts) {
    const items = input.items;
    if (!Array.isArray(items) || !items.length) return { success: false, message: 'items must be a non-empty list.' };
    if (items.length > 150) return { success: false, message: 'At most 150 ingredients per call.' };
    for (let i = 0; i < items.length; i++) {
      const err = allergenListError(items[i] && items[i].allergens);
      if (err) return { success: false, message: `Nothing was saved. Item ${i + 1}: ${err}` };
    }

    const db = await getDb();
    const { found, missing } = await resolveIngredientRefs(db, items);
    if (missing.length) {
      return {
        success: false,
        message: `Nothing was saved. Not found: ${missing.map(m => m.ref.name || m.ref.ingredient_id).join(', ')}. Use exact names or ingredient ids.`,
        not_found: missing.map(m => ({ name: m.ref.name, ingredient_id: m.ref.ingredient_id, similar: m.similar })),
      };
    }

    // The same ingredient twice: merge its lists
    const byId = new Map();
    for (const f of found) {
      const prev = byId.get(f.row.id);
      byId.set(f.row.id, { row: f.row, allergens: [...(prev ? prev.allergens : []), ...f.ref.allergens] });
    }
    const ids = [...byId.keys()];
    const ph = ids.map(() => '?').join(',');
    const beforeRows = await db.prepare(`SELECT ingredient_id, allergen, source FROM ingredient_allergens WHERE ingredient_id IN (${ph})`).all(...ids);
    const checked = await db.prepare(`SELECT id, allergens_checked_at FROM ingredients WHERE id IN (${ph})`).all(...ids);
    const snapshot = ids.map(id => ({
      id,
      allergens: beforeRows.filter(r => r.ingredient_id === id).map(r => ({ allergen: r.allergen, source: r.source })),
      checked_at: (checked.find(c => c.id === id) || {}).allergens_checked_at || null,
    }));

    const dishCount = await db.transaction(async (tx) => {
      for (const { row, allergens } of byId.values()) await setClaudeAllergens(tx, row.id, allergens);
      const dishes = await tx.prepare(`SELECT DISTINCT dish_id FROM dish_ingredients WHERE ingredient_id IN (${ph})`).all(...ids);
      for (const d of dishes) await refreshDishAllergenRows(tx, d.dish_id);
      return dishes.length;
    });
    const undoId = await saveSnapshot('ingredient_allergens_many', 0, 'update', { rows: snapshot });
    if (opts.broadcast) for (const id of ids) opts.broadcast('ingredient_updated', { id });

    // Allergens kept from keyword detection or the chef that Claude did not list
    const disagreements = [];
    for (const { row, allergens } of byId.values()) {
      const kept = beforeRows.filter(r => r.ingredient_id === row.id && r.source !== 'ai' && !allergens.includes(r.allergen));
      if (kept.length) {
        disagreements.push({
          ingredient: row.name,
          kept: kept.map(k => ({ allergen: k.allergen, source: ALLERGEN_SOURCE_LABEL[k.source] })),
        });
      }
    }
    let message = `Saved allergens for ${ids.length} ingredient${ids.length === 1 ? '' : 's'}; updated ${dishCount} dish${dishCount === 1 ? '' : 'es'} that use them.`;
    if (disagreements.length) {
      message += ` ${disagreements.length} ingredient${disagreements.length === 1 ? ' keeps' : 's keep'} allergens you did not list (from a keyword or set by the chef): tell the chef, who can remove them with set_ingredient_allergens if they are wrong.`;
    }
    return { success: true, message, kept_allergens_you_did_not_list: disagreements, undoId };
  },

  async list_allergen_keywords(input) {
    const db = await getDb();
    const where = [];
    const params = [];
    if (input.allergen) { where.push('allergen = ?'); params.push(input.allergen); }
    if (input.search) { where.push('keyword ILIKE ?'); params.push(`%${input.search}%`); }
    const rows = await db.prepare(
      `SELECT keyword, allergen FROM allergen_keywords ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY allergen, keyword`
    ).all(...params);
    const byAllergen = {};
    for (const r of rows) (byAllergen[r.allergen] = byAllergen[r.allergen] || []).push(r.keyword);
    return { success: true, message: `${rows.length} keyword${rows.length === 1 ? '' : 's'}.`, keywords: byAllergen };
  },

  async add_allergen_keyword(input, opts) {
    const keyword = typeof input.keyword === 'string' ? input.keyword.trim() : '';
    if (!keyword) return { success: false, message: 'keyword is required.' };
    if (!EU_ALLERGENS.includes(input.allergen)) return { success: false, message: `allergen must be one of: ${EU_ALLERGENS.join(', ')}.` };

    const db = await getDb();
    const changed = await db.transaction(async (tx) => {
      const res = await tx.prepare('INSERT INTO allergen_keywords (keyword, allergen) VALUES (?, ?) ON CONFLICT DO NOTHING').run(keyword, input.allergen);
      if (!res.changes) return null;
      return recheckIngredientsNamed(tx, keyword);
    });
    if (changed === null) return { success: true, message: `"${keyword}" already marks ${input.allergen}.` };
    if (opts.broadcast) for (const c of changed) opts.broadcast('ingredient_updated', { id: c.id });

    const gained = changed.filter(c => c.gained.includes(input.allergen)).map(c => c.name);
    return {
      success: true,
      message: `"${keyword}" now marks ${input.allergen}. ${gained.length} existing ingredient${gained.length === 1 ? '' : 's'} gained it.`,
      ingredients_gained: gained.length ? gained : undefined,
    };
  },

  async remove_allergen_keyword(input, opts) {
    const keyword = typeof input.keyword === 'string' ? input.keyword.trim() : '';
    if (!keyword) return { success: false, message: 'keyword is required.' };
    if (input.allergen !== undefined && !EU_ALLERGENS.includes(input.allergen)) {
      return { success: false, message: `allergen must be one of: ${EU_ALLERGENS.join(', ')}.` };
    }

    const db = await getDb();
    const changed = await db.transaction(async (tx) => {
      const res = input.allergen
        ? await tx.prepare('DELETE FROM allergen_keywords WHERE keyword = ? AND allergen = ?').run(keyword, input.allergen)
        : await tx.prepare('DELETE FROM allergen_keywords WHERE keyword = ?').run(keyword);
      if (!res.changes) return null;
      return recheckIngredientsNamed(tx, keyword);
    });
    if (changed === null) {
      const near = await db.prepare('SELECT keyword, allergen FROM allergen_keywords WHERE keyword ILIKE ? ORDER BY keyword LIMIT 10').all(`%${keyword}%`);
      return { success: false, message: `No keyword "${keyword}"${input.allergen ? ` for ${input.allergen}` : ''}.`, similar_keywords: near.length ? near : undefined };
    }
    if (opts.broadcast) for (const c of changed) opts.broadcast('ingredient_updated', { id: c.id });

    const lost = changed.filter(c => c.lost.length).map(c => `${c.name} (lost ${c.lost.join(', ')})`);
    return {
      success: true,
      message: `Removed "${keyword}". ${lost.length} ingredient${lost.length === 1 ? '' : 's'} lost an allergen.`,
      ingredients_changed: lost.length ? lost : undefined,
    };
  },

  // ─── Deleted items, courses, specials, today ──────────────────

  async list_deleted() {
    const db = await getDb();
    const dishes = await db.prepare(
      "SELECT id, name, category, deleted_at FROM dishes WHERE deleted_at IS NOT NULL AND deleted_at > NOW() - INTERVAL '7 days' AND COALESCE(is_temporary, 0) = 0 ORDER BY deleted_at DESC"
    ).all();
    const menus = await db.prepare(
      "SELECT id, name, deleted_at FROM menus WHERE deleted_at IS NOT NULL AND deleted_at > NOW() - INTERVAL '7 days' ORDER BY deleted_at DESC"
    ).all();
    return {
      success: true,
      message: `${dishes.length} deleted dish${dishes.length === 1 ? '' : 'es'} and ${menus.length} deleted menu${menus.length === 1 ? '' : 's'} can be restored.`,
      dishes,
      menus,
    };
  },

  async restore_deleted(input, opts) {
    if (!['dish', 'menu'].includes(input.type)) return { success: false, message: "type must be 'dish' or 'menu'." };
    const db = await getDb();
    const table = input.type === 'dish' ? 'dishes' : 'menus';
    const row = await db.prepare(`SELECT id, name FROM ${table} WHERE id = ? AND deleted_at IS NOT NULL`).get(input.id);
    if (!row) return { success: false, message: `No deleted ${input.type} has id ${input.id}. See list_deleted.` };

    await db.transaction(async (tx) => {
      await tx.prepare(`UPDATE ${table} SET deleted_at = NULL WHERE id = ?`).run(row.id);
      if (input.type === 'menu') {
        await tx.prepare('UPDATE dishes SET deleted_at = NULL WHERE is_temporary = 1 AND id IN (SELECT dish_id FROM menu_dishes WHERE menu_id = ?)').run(row.id);
      }
    });
    if (opts.broadcast) opts.broadcast(`${input.type}_created`, { id: row.id });
    return { success: true, message: `Restored ${input.type} "${row.name}".`, entityType: input.type, entityId: row.id };
  },

  async update_course(input, opts) {
    const db = await getDb();
    const course = await findCourse(db, input);
    if (course.error) return { success: false, message: course.error };

    const sets = [];
    const params = [];
    if (input.name !== undefined) {
      if (typeof input.name !== 'string' || !input.name.trim()) return { success: false, message: 'name cannot be empty.' };
      sets.push('name = ?'); params.push(input.name.trim());
    }
    if (input.notes !== undefined) { sets.push('notes = ?'); params.push(String(input.notes)); }
    if (!sets.length) return { success: false, message: 'Nothing to change: give name or notes.' };

    await db.prepare(`UPDATE menu_courses SET ${sets.join(', ')} WHERE id = ?`).run(...params, course.id);
    if (opts.broadcast) opts.broadcast('menu_updated', { id: course.menu_id });
    return { success: true, message: `Course "${course.name}" on "${course.menu_name}" updated.` };
  },

  async delete_course(input, opts) {
    const db = await getDb();
    const course = await findCourse(db, input);
    if (course.error) return { success: false, message: course.error };

    const moved = await db.transaction(async (tx) => {
      const res = await tx.prepare('UPDATE menu_dishes SET course_id = NULL WHERE course_id = ?').run(course.id);
      await tx.prepare('DELETE FROM menu_courses WHERE id = ?').run(course.id);
      return res.changes;
    });
    if (opts.broadcast) opts.broadcast('menu_updated', { id: course.menu_id });
    return {
      success: true,
      message: `Deleted course "${course.name}" from "${course.menu_name}".${moved ? ` Its ${moved} dish${moved === 1 ? '' : 'es'} stay on the menu, unassigned.` : ''}`,
    };
  },

  async reorder_courses(input, opts) {
    const db = await getDb();
    const menu = await resolveMenu(db, input);
    if (!menu) return { success: false, message: 'Menu not found. Use list_menus to find its id.' };
    const ids = input.course_ids;
    if (!Array.isArray(ids) || !ids.length) return { success: false, message: 'course_ids must be a non-empty list.' };

    const courses = await db.prepare('SELECT id, name FROM menu_courses WHERE menu_id = ? ORDER BY sort_order, id').all(menu.menuId);
    const have = new Set(courses.map(c => c.id));
    if (ids.length !== courses.length || new Set(ids).size !== ids.length || !ids.every(id => have.has(id))) {
      return {
        success: false,
        message: `Pass every course id of "${menu.menuName}" exactly once.`,
        courses: courses.map(c => ({ id: c.id, name: c.name })),
      };
    }
    await db.transaction(async (tx) => {
      for (let i = 0; i < ids.length; i++) await tx.prepare('UPDATE menu_courses SET sort_order = ? WHERE id = ?').run(i, ids[i]);
    });
    if (opts.broadcast) opts.broadcast('menu_updated', { id: menu.menuId });
    const byId = new Map(courses.map(c => [c.id, c.name]));
    return { success: true, message: `Courses on "${menu.menuName}": ${ids.map(id => byId.get(id)).join(' → ')}.` };
  },

  async reorder_menu_dishes(input, opts) {
    const db = await getDb();
    const menu = await resolveMenu(db, input);
    if (!menu) return { success: false, message: 'Menu not found. Use list_menus to find its id.' };
    const ids = input.dish_ids;
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) {
      return { success: false, message: 'dish_ids must be a non-empty list without repeats.' };
    }

    const rows = await db.prepare(
      'SELECT md.dish_id, d.name FROM menu_dishes md JOIN dishes d ON d.id = md.dish_id WHERE md.menu_id = ? ORDER BY md.sort_order, md.id'
    ).all(menu.menuId);
    const onMenu = new Set(rows.map(r => r.dish_id));
    const stray = ids.filter(id => !onMenu.has(id));
    if (stray.length) {
      return { success: false, message: `Not on "${menu.menuName}": ${stray.join(', ')}.`, dishes_on_menu: rows.map(r => ({ id: r.dish_id, name: r.name })) };
    }
    if (input.course_id !== undefined && input.course_id !== null) {
      const course = await db.prepare('SELECT id FROM menu_courses WHERE id = ? AND menu_id = ?').get(input.course_id, menu.menuId);
      if (!course) return { success: false, message: `Course ${input.course_id} is not on "${menu.menuName}".` };
    }

    const order = [...ids, ...rows.map(r => r.dish_id).filter(id => !ids.includes(id))];
    await db.transaction(async (tx) => {
      for (let i = 0; i < order.length; i++) {
        if (input.course_id && ids.includes(order[i])) {
          await tx.prepare('UPDATE menu_dishes SET sort_order = ?, course_id = ? WHERE menu_id = ? AND dish_id = ?').run(i, input.course_id, menu.menuId, order[i]);
        } else {
          await tx.prepare('UPDATE menu_dishes SET sort_order = ? WHERE menu_id = ? AND dish_id = ?').run(i, menu.menuId, order[i]);
        }
      }
    });
    if (opts.broadcast) opts.broadcast('menu_updated', { id: menu.menuId });
    const names = new Map(rows.map(r => [r.dish_id, r.name]));
    return { success: true, message: `Reordered "${menu.menuName}": ${ids.map(id => names.get(id)).join(', ')} first.` };
  },

  async update_special(input, opts) {
    const db = await getDb();
    const special = await db.prepare('SELECT id FROM weekly_specials WHERE id = ?').get(input.special_id);
    if (!special) return { success: false, message: 'Special not found. Use list_specials to find its id.' };

    const sets = [];
    const params = [];
    if (input.dish_id !== undefined) {
      const dish = await db.prepare('SELECT id FROM dishes WHERE id = ? AND deleted_at IS NULL').get(input.dish_id);
      if (!dish) return { success: false, message: `No dish has id ${input.dish_id}.` };
      sets.push('dish_id = ?'); params.push(input.dish_id);
    }
    for (const key of ['week_start', 'week_end']) {
      if (input[key] !== undefined) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(input[key])) return { success: false, message: `${key} must be YYYY-MM-DD.` };
        sets.push(`${key} = ?`); params.push(input[key]);
      }
    }
    if (input.notes !== undefined) { sets.push('notes = ?'); params.push(String(input.notes)); }
    if (input.is_active !== undefined) { sets.push('is_active = ?'); params.push(input.is_active ? 1 : 0); }
    if (!sets.length) return { success: false, message: 'Nothing to change.' };

    await db.prepare(`UPDATE weekly_specials SET ${sets.join(', ')} WHERE id = ?`).run(...params, special.id);
    if (opts.broadcast) opts.broadcast('special_updated', { id: special.id });
    return { success: true, message: 'Special updated.' };
  },

  async delete_special(input, opts) {
    const db = await getDb();
    const res = await db.prepare('DELETE FROM weekly_specials WHERE id = ?').run(input.special_id);
    if (!res.changes) return { success: false, message: 'Special not found. Use list_specials to find its id.' };
    if (opts.broadcast) opts.broadcast('special_deleted', { id: input.special_id });
    return { success: true, message: 'Special deleted.' };
  },

  async get_today(input) {
    const date = input.date || today();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { success: false, message: 'date must be YYYY-MM-DD.' };
    const { buildToday } = require('../today');
    const day = await buildToday(date);
    const db = await getDb();
    const notes = await db.prepare('SELECT id, shift, title, content FROM service_notes WHERE date = ? ORDER BY created_at').all(date);

    const slim = (t) => ({
      id: t.id, title: t.title, type: t.type, priority: t.priority, due_date: t.due_date,
      due_time: t.due_time || undefined, completed: !!t.completed, menu: t.menu_name || undefined,
    });
    return {
      success: true,
      message: `${date}: ${day.progress.completed} of ${day.progress.total} tasks done, ${day.overdue.length} overdue, ${notes.length} service note${notes.length === 1 ? '' : 's'}.`,
      date,
      phases: day.phases.map(p => ({ id: p.id, name: p.name, start: p.start, end: p.end, tasks: p.tasks.map(slim) })),
      unscheduled: day.unscheduled.map(slim),
      overdue: day.overdue.map(slim),
      next_task: day.next_task ? slim(day.next_task) : undefined,
      service_notes: notes,
    };
  },

  async update_day_phases(input, opts) {
    const phases = input.phases;
    if (!Array.isArray(phases) || !phases.length) return { success: false, message: 'phases must be a non-empty list.' };
    const clean = [];
    for (const p of phases) {
      const id = typeof p.id === 'string' ? p.id.trim() : '';
      const name = typeof p.name === 'string' ? p.name.trim() : '';
      if (!id || !name) return { success: false, message: 'Each phase needs an id and a name.' };
      if (!/^\d{2}:\d{2}$/.test(p.start || '') || !/^\d{2}:\d{2}$/.test(p.end || '')) {
        return { success: false, message: `${name}: start and end must be HH:MM.` };
      }
      clean.push({ id, name, start: p.start, end: p.end });
    }
    if (new Set(clean.map(p => p.id)).size !== clean.length) return { success: false, message: 'Phase ids must be unique.' };

    const db = await getDb();
    await db.prepare("INSERT INTO settings (key, value) VALUES ('day_phases', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value")
      .run(JSON.stringify(clean));
    const orphaned = await db.prepare(
      `SELECT COUNT(*) AS n FROM tasks WHERE completed = 0 AND day_phase IS NOT NULL AND day_phase NOT IN (${clean.map(() => '?').join(',')})`
    ).get(...clean.map(p => p.id));
    if (opts.broadcast) opts.broadcast('day_phases_updated', { phases: clean });

    const n = Number(orphaned.n);
    return {
      success: true,
      message: `Day phases: ${clean.map(p => `${p.name} ${p.start}-${p.end}`).join(', ')}.`
        + (n ? ` ${n} open task${n === 1 ? ' is' : 's are'} in a phase that no longer exists and will show as unscheduled.` : ''),
    };
  },
  // ─── Prep lists ────────────────────────────────────────────────

  async get_prep_context(input) {
    const db = await getDb();
    const menu = await resolveMenu(db, input);
    if (!menu) return { success: false, message: 'Menu not found. Use list_menus to find its id.' };
    const date = input.date || today();
    if (!DATE_RE.test(date)) return { success: false, message: 'date must be YYYY-MM-DD.' };
    const scale = await coversFactor(db, menu.menuId, input.covers);
    if (scale.error) return { success: false, message: scale.error };

    const dishes = await db.prepare(`
      SELECT d.id, d.name, d.category, d.batch_yield, md.servings, c.name AS course
      FROM menu_dishes md
      JOIN dishes d ON d.id = md.dish_id
      LEFT JOIN menu_courses c ON c.id = md.course_id
      WHERE md.menu_id = ? AND d.deleted_at IS NULL
      ORDER BY c.sort_order NULLS LAST, md.sort_order, md.id`).all(menu.menuId);
    if (!dishes.length) return { success: false, message: `"${menu.menuName}" has no dishes.` };

    const out = [];
    for (const d of dishes) {
      const batches = round2((d.servings || 1) * scale.factor);
      const yieldPer = d.batch_yield || 1;
      const ings = await db.prepare(`
        SELECT i.name, di.quantity, di.unit, di.prep_note, di.sort_order
        FROM dish_ingredients di JOIN ingredients i ON i.id = di.ingredient_id
        WHERE di.dish_id = ? ORDER BY di.sort_order, di.id`).all(d.id);
      const headers = await db.prepare('SELECT label, sort_order FROM dish_section_headers WHERE dish_id = ?').all(d.id);
      const rows = [
        ...headers.map(h => ({ sort_order: h.sort_order, section: h.label })),
        ...ings.map(r => ({
          sort_order: r.sort_order,
          ingredient: r.name,
          quantity: r.quantity === null ? null : round2(r.quantity * batches),
          unit: r.unit || '',
          prep_note: r.prep_note || undefined,
        })),
      ].sort((a, b) => a.sort_order - b.sort_order).map(({ sort_order: _s, ...rest }) => rest);
      const directions = await db.prepare('SELECT type, text FROM dish_directions WHERE dish_id = ? ORDER BY sort_order').all(d.id);
      const legacy = directions.length ? null : (await db.prepare('SELECT chefs_notes FROM dishes WHERE id = ?').get(d.id)).chefs_notes;
      out.push({
        dish_id: d.id,
        name: d.name,
        course: d.course || undefined,
        batches,
        portions_per_batch: yieldPer,
        portions: round2(batches * yieldPer),
        ingredients_for_these_batches: rows,
        method: directions.length
          ? directions.map(s => (s.type === 'section' ? `## ${s.text}` : s.text))
          : (legacy ? [legacy] : []),
      });
    }

    const tasks = await db.prepare(`
      SELECT id, title, day_phase, due_date, due_time, completed, source, source_dish_id
      FROM tasks
      WHERE menu_id = ? AND type = 'prep' AND (completed = 0 OR due_date = ?)
      ORDER BY due_date NULLS LAST, sort_order, id`).all(menu.menuId, date);
    const { getDayPhases } = require('../today');
    const phases = await getDayPhases();

    return {
      success: true,
      message: `Prep context for "${menu.menuName}" on ${date}: ${dishes.length} dishes${scale.covers ? ` for ${scale.covers} covers` : ''}. Existing prep tasks: ${tasks.length}.`,
      menu: { id: menu.menuId, name: menu.menuName, date, covers: scale.covers, scale: scale.factor === 1 ? undefined : round2(scale.factor) },
      day_phases: phases.map(p => ({ id: p.id, name: p.name, start: p.start, end: p.end })),
      dishes: out,
      existing_prep_tasks: tasks.map(t => ({
        id: t.id,
        title: t.title,
        day_phase: t.day_phase || undefined,
        due_date: t.due_date || undefined,
        done: !!t.completed,
        written_by: t.source === 'manual' ? 'chef (kept when you save)' : 'generated (replaced when you save)',
      })),
    };
  },

  async save_prep_list(input, opts) {
    const db = await getDb();
    let menu = null;
    if (input.menu_id || input.menu_name) {
      menu = await resolveMenu(db, input);
      if (!menu) return { success: false, message: 'Menu not found. Use list_menus to find its id.' };
    }
    const date = input.date || today();
    if (!DATE_RE.test(date)) return { success: false, message: 'date must be YYYY-MM-DD.' };
    const tasks = input.tasks;
    if (!Array.isArray(tasks) || !tasks.length) return { success: false, message: 'tasks must be a non-empty list.' };
    if (tasks.length > MAX_RECIPE_ROWS) return { success: false, message: `At most ${MAX_RECIPE_ROWS} tasks.` };

    const { getDayPhases } = require('../today');
    const phaseIds = (await getDayPhases()).map(p => p.id);
    const clean = [];
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i] || {};
      const where = `Task ${i + 1}`;
      const title = typeof t.title === 'string' ? t.title.trim() : '';
      if (!title) return { success: false, message: `Nothing was saved. ${where} needs a title.` };
      if (t.day_phase && !phaseIds.includes(t.day_phase)) {
        return { success: false, message: `Nothing was saved. ${where}: day_phase "${t.day_phase}" does not exist. Use one of: ${phaseIds.join(', ')}.` };
      }
      if (t.due_date && !DATE_RE.test(t.due_date)) return { success: false, message: `Nothing was saved. ${where}: due_date must be YYYY-MM-DD.` };
      if (t.due_time && !/^\d{2}:\d{2}$/.test(t.due_time)) return { success: false, message: `Nothing was saved. ${where}: due_time must be HH:MM.` };
      if (t.priority && !['high', 'medium', 'low'].includes(t.priority)) return { success: false, message: `Nothing was saved. ${where}: priority must be high, medium or low.` };
      if (t.quantity !== undefined && t.quantity !== null && (typeof t.quantity !== 'number' || !Number.isFinite(t.quantity) || t.quantity < 0)) {
        return { success: false, message: `Nothing was saved. ${where}: quantity must be a number of 0 or more.` };
      }
      const dishIds = Array.isArray(t.dish_ids) ? t.dish_ids.filter(n => Number.isInteger(n)) : [];
      if (dishIds.length) {
        const found = await db.prepare(`SELECT id FROM dishes WHERE id IN (${dishIds.map(() => '?').join(',')}) AND deleted_at IS NULL`).all(...dishIds);
        if (found.length !== new Set(dishIds).size) return { success: false, message: `Nothing was saved. ${where}: a dish in dish_ids was not found.` };
      }
      clean.push({
        title,
        description: typeof t.description === 'string' ? t.description.trim() : '',
        dishId: dishIds[0] || null,
        dayPhase: t.day_phase || null,
        dueDate: t.due_date || date,
        dueTime: t.due_time || null,
        priority: t.priority || 'medium',
        quantity: typeof t.quantity === 'number' ? t.quantity : null,
        unit: typeof t.unit === 'string' ? t.unit.trim() : '',
      });
    }

    const { replaced, ids } = await db.transaction(async (tx) => {
      const old = await tx.prepare(`
        SELECT * FROM tasks
        WHERE type = 'prep' AND source = 'auto' AND completed = 0
          AND menu_id IS NOT DISTINCT FROM ? AND (due_date = ? OR due_date IS NULL)`).all(menu ? menu.menuId : null, date);
      if (old.length) {
        await tx.prepare(`DELETE FROM tasks WHERE id IN (${old.map(() => '?').join(',')})`).run(...old.map(r => r.id));
      }
      const newIds = [];
      for (let i = 0; i < clean.length; i++) {
        const t = clean[i];
        const res = await tx.prepare(`
          INSERT INTO tasks (menu_id, source_dish_id, type, title, description, quantity, unit, priority, due_date, due_time, day_phase, source, sort_order)
          VALUES (?, ?, 'prep', ?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?)`)
          .run(menu ? menu.menuId : null, t.dishId, t.title, t.description, t.quantity, t.unit, t.priority, t.dueDate, t.dueTime, t.dayPhase, i);
        newIds.push(res.lastInsertRowid);
      }
      return { replaced: old, ids: newIds };
    });
    const undoId = await saveSnapshot('prep_list', menu ? menu.menuId : 0, 'update', { deleted: replaced, created: ids });
    if (opts.broadcast) opts.broadcast('tasks_generated', { menu_id: menu ? menu.menuId : null });

    const unphased = clean.filter(t => !t.dayPhase).length;
    return {
      success: true,
      message: `Saved ${ids.length} prep task${ids.length === 1 ? '' : 's'}${menu ? ` for "${menu.menuName}"` : ''} on ${date}`
        + (replaced.length ? `, replacing ${replaced.length} earlier generated task${replaced.length === 1 ? '' : 's'}` : '')
        + '.' + (unphased ? ` ${unphased} have no day phase and will show as unscheduled on Today.` : '')
        + ` See them at ${appLink('/app#/today')}.`,
      task_ids: ids,
      undoId,
    };
  },

  // ─── Ordering ──────────────────────────────────────────────────

  async get_order_context(input) {
    const refs = input.menus;
    if (!Array.isArray(refs) || !refs.length) return { success: false, message: 'menus must be a non-empty list.' };
    if (refs.length > 20) return { success: false, message: 'At most 20 menus.' };
    const db = await getDb();
    const { generateShoppingList, scaleShoppingList } = require('../shoppingListGenerator');
    const { convertUnits } = require('../costCalculator');

    const menus = [];
    const byIngredient = new Map();
    let totalCost = 0;
    for (const ref of refs) {
      const menu = await resolveMenu(db, ref || {});
      if (!menu) return { success: false, message: `Menu not found: ${(ref && (ref.menu_name || ref.menu_id)) || '?'}. Use list_menus.` };
      const scale = await coversFactor(db, menu.menuId, ref.covers);
      if (scale.error) return { success: false, message: `${menu.menuName}: ${scale.error}` };
      let list = await generateShoppingList(menu.menuId);
      if (!list) continue;
      if (scale.factor !== 1) list = scaleShoppingList(list, scale.factor);
      menus.push({ id: menu.menuId, name: menu.menuName, covers: scale.covers });
      totalCost += list.total_estimated_cost || 0;

      for (const group of list.groups) {
        for (const it of group.items) {
          const entry = byIngredient.get(it.ingredient_id) || {
            ingredient_id: it.ingredient_id, name: it.ingredient, category: group.category, need: [], used_in: [],
          };
          const amounts = [{ quantity: it.total_quantity, unit: it.unit || '' }, ...(it.mixed_units || []).map(m => ({ quantity: m.quantity, unit: m.unit || '' }))];
          for (const a of amounts) {
            const same = entry.need.find(n => n.unit === a.unit) || entry.need.find(n => convertUnits(a.quantity, a.unit, n.unit) !== null);
            if (same) same.quantity += same.unit === a.unit ? a.quantity : convertUnits(a.quantity, a.unit, same.unit);
            else entry.need.push({ ...a });
          }
          entry.used_in.push(...it.used_in.map(u => (refs.length > 1 ? `${u} [${menu.menuName}]` : u)));
          byIngredient.set(it.ingredient_id, entry);
        }
      }
    }
    if (!byIngredient.size) return { success: true, message: 'Those menus have no ingredients.', items: [] };

    const ids = [...byIngredient.keys()];
    const supply = await db.prepare(`
      SELECT id, unit_cost, base_unit, in_stock, supplier, pack_size, pack_unit, on_hand_qty, on_hand_unit, on_hand_at
      FROM ingredients WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
    const bySupply = new Map(supply.map(s => [s.id, s]));
    const items = [...byIngredient.values()]
      .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name))
      .map(e => {
        const s = bySupply.get(e.ingredient_id) || {};
        return {
          ingredient_id: e.ingredient_id,
          name: e.name,
          category: e.category,
          need: e.need.map(n => ({ quantity: round2(n.quantity), unit: n.unit })),
          on_hand: s.on_hand_qty === null || s.on_hand_qty === undefined ? undefined
            : { quantity: s.on_hand_qty, unit: s.on_hand_unit || '', counted: s.on_hand_at ? new Date(s.on_hand_at).toISOString().slice(0, 10) : undefined },
          ticked_in_stock: !!s.in_stock || undefined,
          supplier: s.supplier || undefined,
          pack: s.pack_size ? `${s.pack_size} ${s.pack_unit || s.base_unit || ''}`.trim() : undefined,
          price: s.unit_cost ? formatCost(s.unit_cost, s.base_unit) : undefined,
          used_in: e.used_in,
        };
      });
    const noSupplier = items.filter(i => !i.supplier).length;
    const counted = items.filter(i => i.on_hand).length;
    return {
      success: true,
      message: `${items.length} ingredients across ${menus.map(m => `"${m.name}"${m.covers ? ` (${m.covers} covers)` : ''}`).join(', ')}; estimated cost of everything ${round2(totalCost).toFixed(2)}. `
        + `${counted} have a stock count, ${items.length - counted} do not (ticked_in_stock means the chef ticked it as "have it"). `
        + (noSupplier ? `${noSupplier} have no supplier set (set_ingredient_supply).` : ''),
      menus,
      items,
    };
  },

  async set_stock_levels(input, opts) {
    const items = input.items;
    if (!Array.isArray(items) || !items.length) return { success: false, message: 'items must be a non-empty list.' };
    if (items.length > MAX_RECIPE_ROWS) return { success: false, message: `At most ${MAX_RECIPE_ROWS} items.` };
    for (let i = 0; i < items.length; i++) {
      const it = items[i] || {};
      if (typeof it.quantity !== 'number' || !Number.isFinite(it.quantity) || it.quantity < 0) {
        return { success: false, message: `Nothing was saved. Item ${i + 1}: quantity must be a number of 0 or more.` };
      }
      if (typeof it.unit !== 'string' || !it.unit.trim()) return { success: false, message: `Nothing was saved. Item ${i + 1}: unit is required.` };
    }
    const db = await getDb();
    const { found, missing } = await resolveIngredientRefs(db, items);
    if (missing.length) return ingredientsNotFoundResult(missing);

    const ids = found.map(f => f.row.id);
    const before = await db.prepare(
      `SELECT id, on_hand_qty, on_hand_unit, on_hand_at FROM ingredients WHERE id IN (${ids.map(() => '?').join(',')})`
    ).all(...ids);
    await db.transaction(async (tx) => {
      for (const f of found) {
        await tx.prepare('UPDATE ingredients SET on_hand_qty = ?, on_hand_unit = ?, on_hand_at = NOW() WHERE id = ?')
          .run(f.ref.quantity, f.ref.unit.trim(), f.row.id);
      }
    });
    const undoId = await saveSnapshot('ingredient_fields', 0, 'update', {
      rows: before.map(({ id, ...fields }) => ({ id, fields })),
    });
    if (opts.broadcast) for (const id of new Set(ids)) opts.broadcast('ingredient_updated', { id });
    return {
      success: true,
      message: `Recorded stock for ${found.length} ingredient${found.length === 1 ? '' : 's'}: ${found.map(f => `${f.row.name} ${f.ref.quantity} ${f.ref.unit.trim()}`).join(', ')}.`,
      undoId,
    };
  },

  async set_ingredient_supply(input, opts) {
    const items = input.items;
    if (!Array.isArray(items) || !items.length) return { success: false, message: 'items must be a non-empty list.' };
    if (items.length > MAX_RECIPE_ROWS) return { success: false, message: `At most ${MAX_RECIPE_ROWS} items.` };
    const updates = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i] || {};
      const set = {};
      if (it.supplier !== undefined) {
        if (typeof it.supplier !== 'string') return { success: false, message: `Nothing was saved. Item ${i + 1}: supplier must be text.` };
        set.supplier = it.supplier.trim().slice(0, 120);
      }
      if (it.pack_size !== undefined) {
        if (typeof it.pack_size !== 'number' || !Number.isFinite(it.pack_size) || it.pack_size < 0) {
          return { success: false, message: `Nothing was saved. Item ${i + 1}: pack_size must be a number of 0 or more.` };
        }
        set.pack_size = it.pack_size || null;
      }
      if (it.pack_unit !== undefined) {
        const unit = it.pack_unit === 'l' ? 'L' : it.pack_unit;
        if (!PACK_UNITS.includes(unit)) return { success: false, message: `Nothing was saved. Item ${i + 1}: pack_unit must be one of ${PACK_UNITS.join(', ')}.` };
        set.pack_unit = unit;
      }
      if (!Object.keys(set).length) return { success: false, message: `Nothing was saved. Item ${i + 1}: give supplier, pack_size or pack_unit.` };
      updates.push(set);
    }
    const db = await getDb();
    const { found, missing } = await resolveIngredientRefs(db, items);
    if (missing.length) return ingredientsNotFoundResult(missing);

    const ids = found.map(f => f.row.id);
    const before = await db.prepare(
      `SELECT id, supplier, pack_size, pack_unit FROM ingredients WHERE id IN (${ids.map(() => '?').join(',')})`
    ).all(...ids);
    await db.transaction(async (tx) => {
      for (const f of found) {
        const set = updates[f.index];
        const cols = Object.keys(set);
        await tx.prepare(`UPDATE ingredients SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`)
          .run(...cols.map(c => set[c]), f.row.id);
      }
    });
    const undoId = await saveSnapshot('ingredient_fields', 0, 'update', {
      rows: before.map(({ id, ...fields }) => ({ id, fields })),
    });
    if (opts.broadcast) for (const id of new Set(ids)) opts.broadcast('ingredient_updated', { id });
    return { success: true, message: `Updated supply details for ${found.length} ingredient${found.length === 1 ? '' : 's'}.`, undoId };
  },

  async save_order(input, opts) {
    const items = input.items;
    if (!Array.isArray(items) || !items.length) return { success: false, message: 'items must be a non-empty list.' };
    if (items.length > 300) return { success: false, message: 'At most 300 lines.' };
    if (input.for_date && !DATE_RE.test(input.for_date)) return { success: false, message: 'for_date must be YYYY-MM-DD.' };
    const db = await getDb();

    const lines = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i] || {};
      const where = `Line ${i + 1}`;
      let ing = null;
      if (it.ingredient_id) {
        ing = await db.prepare('SELECT id, name, category FROM ingredients WHERE id = ?').get(it.ingredient_id);
        if (!ing) return { success: false, message: `Nothing was saved. ${where}: ingredient ${it.ingredient_id} not found.` };
      }
      const name = (typeof it.name === 'string' && it.name.trim()) || (ing && ing.name) || '';
      if (!name) return { success: false, message: `Nothing was saved. ${where} needs a name or ingredient_id.` };
      for (const key of ['quantity', 'packs', 'est_cost']) {
        if (it[key] !== undefined && it[key] !== null && (typeof it[key] !== 'number' || !Number.isFinite(it[key]) || it[key] < 0)) {
          return { success: false, message: `Nothing was saved. ${where}: ${key} must be a number of 0 or more.` };
        }
      }
      const category = it.category || (ing && ing.category) || 'other';
      if (!INGREDIENT_CATEGORIES.includes(category)) return { success: false, message: `Nothing was saved. ${where}: category must be one of ${INGREDIENT_CATEGORIES.join(', ')}.` };
      const text = (v) => (typeof v === 'string' ? v.trim() : '');
      lines.push({
        ingredient_id: ing ? ing.id : null,
        name,
        quantity: typeof it.quantity === 'number' ? it.quantity : null,
        unit: text(it.unit),
        packs: typeof it.packs === 'number' ? it.packs : null,
        pack_label: text(it.pack_label),
        supplier: text(it.supplier),
        category,
        est_cost: typeof it.est_cost === 'number' ? it.est_cost : null,
        note: text(it.note),
      });
    }

    let existing = null;
    if (input.order_id) {
      existing = await snapshotOrder(db, input.order_id);
      if (!existing) return { success: false, message: 'Order not found. Use list_orders.' };
    }
    const name = (typeof input.name === 'string' && input.name.trim())
      || (existing && existing.order.name)
      || `Order ${input.for_date || today()}`;
    const forDate = input.for_date !== undefined ? input.for_date : (existing ? existing.order.for_date : null);
    const notes = typeof input.notes === 'string' ? input.notes.trim() : (existing ? existing.order.notes : '');

    const orderId = await db.transaction(async (tx) => {
      let id = input.order_id;
      if (existing) {
        await tx.prepare('UPDATE purchase_orders SET name = ?, for_date = ?, notes = ?, updated_at = NOW() WHERE id = ?').run(name, forDate, notes, id);
        await tx.prepare('DELETE FROM purchase_order_items WHERE order_id = ?').run(id);
      } else {
        id = (await tx.prepare('INSERT INTO purchase_orders (name, for_date, notes) VALUES (?, ?, ?)').run(name, forDate, notes)).lastInsertRowid;
      }
      await insertOrderItems(tx, id, lines);
      return id;
    });
    const undoId = existing
      ? await saveSnapshot('purchase_order', orderId, 'update', existing)
      : await saveSnapshot('purchase_order', orderId, 'create', null);
    if (opts.broadcast) opts.broadcast(existing ? 'order_updated' : 'order_created', { id: orderId });

    const cost = lines.reduce((s, l) => s + (l.est_cost || 0), 0);
    const suppliers = [...new Set(lines.map(l => l.supplier).filter(Boolean))];
    return {
      success: true,
      message: `${existing ? 'Updated' : 'Saved'} order "${name}" with ${lines.length} line${lines.length === 1 ? '' : 's'}`
        + (suppliers.length ? ` from ${suppliers.join(', ')}` : '')
        + (cost ? `, estimated ${round2(cost).toFixed(2)}` : '')
        + `. Open it at ${appLink(`/app#/orders/${orderId}`)}.`,
      order_id: orderId,
      url: appLink(`/app#/orders/${orderId}`),
      undoId,
    };
  },

  async list_orders(input) {
    const db = await getDb();
    const rows = await db.prepare(`
      SELECT o.id, o.name, o.for_date, o.status, o.created_at,
        COUNT(i.id)::int AS lines,
        COUNT(i.id) FILTER (WHERE i.status = 'to_buy')::int AS to_buy,
        SUM(i.est_cost) AS est_cost
      FROM purchase_orders o LEFT JOIN purchase_order_items i ON i.order_id = o.id
      ${input.include_done ? '' : "WHERE o.status = 'open'"}
      GROUP BY o.id ORDER BY o.created_at DESC LIMIT 50`).all();
    if (!rows.length) return { success: true, message: input.include_done ? 'No saved orders.' : 'No open orders.', orders: [] };
    return {
      success: true,
      message: `${rows.length} order${rows.length === 1 ? '' : 's'}.`,
      orders: rows.map(r => ({
        id: r.id,
        name: r.name,
        for_date: r.for_date || undefined,
        status: r.status,
        lines: r.lines,
        still_to_buy: r.to_buy,
        est_cost: r.est_cost === null ? undefined : round2(Number(r.est_cost)),
        url: appLink(`/app#/orders/${r.id}`),
      })),
    };
  },

  async get_order(input) {
    const db = await getDb();
    const snap = await snapshotOrder(db, input.order_id);
    if (!snap) return { success: false, message: 'Order not found. Use list_orders.' };
    const { order, items } = snap;
    const left = items.filter(i => i.status === 'to_buy').length;
    return {
      success: true,
      message: `"${order.name}"${order.for_date ? ` for ${order.for_date}` : ''}: ${items.length} lines, ${left} still to buy. Status: ${order.status}.`,
      order: { id: order.id, name: order.name, for_date: order.for_date || undefined, status: order.status, notes: order.notes || undefined, url: appLink(`/app#/orders/${order.id}`) },
      items: items.map(i => ({
        item_id: i.id,
        name: i.name,
        ingredient_id: i.ingredient_id || undefined,
        quantity: i.quantity === null ? undefined : i.quantity,
        unit: i.unit || undefined,
        packs: i.packs === null ? undefined : i.packs,
        pack_label: i.pack_label || undefined,
        supplier: i.supplier || undefined,
        category: i.category,
        est_cost: i.est_cost === null ? undefined : i.est_cost,
        note: i.note || undefined,
        status: i.status,
      })),
    };
  },

  async update_order(input, opts) {
    const db = await getDb();
    const order = await db.prepare('SELECT id, name FROM purchase_orders WHERE id = ?').get(input.order_id);
    if (!order) return { success: false, message: 'Order not found. Use list_orders.' };
    const items = Array.isArray(input.items) ? input.items : [];
    if (input.status !== undefined && !['open', 'done'].includes(input.status)) return { success: false, message: 'status must be open or done.' };
    if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim())) return { success: false, message: 'name cannot be empty.' };
    if (!items.length && input.status === undefined && input.name === undefined) return { success: false, message: 'Nothing to change.' };

    const own = new Set((await db.prepare('SELECT id FROM purchase_order_items WHERE order_id = ?').all(order.id)).map(r => r.id));
    for (const it of items) {
      if (!own.has(it.item_id)) return { success: false, message: `Line ${it.item_id} is not on this order. get_order shows line ids.` };
      if (it.status !== undefined && !ORDER_ITEM_STATUSES.includes(it.status)) return { success: false, message: `status must be one of ${ORDER_ITEM_STATUSES.join(', ')}.` };
      for (const key of ['quantity', 'packs']) {
        if (it[key] !== undefined && (typeof it[key] !== 'number' || !Number.isFinite(it[key]) || it[key] < 0)) {
          return { success: false, message: `${key} must be a number of 0 or more.` };
        }
      }
    }
    const before = await snapshotOrder(db, order.id);
    await db.transaction(async (tx) => {
      for (const it of items) {
        const set = {};
        for (const key of ['status', 'quantity', 'packs']) if (it[key] !== undefined) set[key] = it[key];
        if (typeof it.note === 'string') set.note = it.note.trim();
        const cols = Object.keys(set);
        if (cols.length) {
          await tx.prepare(`UPDATE purchase_order_items SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map(c => set[c]), it.item_id);
        }
      }
      if (input.status !== undefined || input.name !== undefined) {
        await tx.prepare('UPDATE purchase_orders SET name = COALESCE(?, name), status = COALESCE(?, status), updated_at = NOW() WHERE id = ?')
          .run(input.name !== undefined ? input.name.trim() : null, input.status || null, order.id);
      } else {
        await tx.prepare('UPDATE purchase_orders SET updated_at = NOW() WHERE id = ?').run(order.id);
      }
    });
    const undoId = await saveSnapshot('purchase_order', order.id, 'update', before);
    if (opts.broadcast) opts.broadcast('order_updated', { id: order.id });
    const left = (await db.prepare("SELECT COUNT(*)::int AS n FROM purchase_order_items WHERE order_id = ? AND status = 'to_buy'").get(order.id)).n;
    return { success: true, message: `Updated "${input.name ? input.name.trim() : order.name}". ${left} line${left === 1 ? '' : 's'} still to buy.`, undoId };
  },

  async delete_order(input, opts) {
    const db = await getDb();
    const snap = await snapshotOrder(db, input.order_id);
    if (!snap) return { success: false, message: 'Order not found. Use list_orders.' };
    await db.prepare('DELETE FROM purchase_orders WHERE id = ?').run(snap.order.id);
    const undoId = await saveSnapshot('purchase_order', snap.order.id, 'delete', snap);
    if (opts.broadcast) opts.broadcast('order_deleted', { id: snap.order.id });
    return { success: true, message: `Deleted order "${snap.order.name}".`, undoId };
  },
};

// ─── Helper Functions ─────────────────────────────────────────────

// An id must name a live record; otherwise fall back to a fuzzy name match.
// (An id that matched nothing used to pass through, so updates "succeeded"
// while changing nothing.)
/**
 * Check and normalise create_dish input.
 * Returns { error } or the clean recipe: { name, description, category,
 * batch_yield, suggested_price, ingredients, directions, tags, allergens }.
 */
function validateRecipe(input) {
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  const str = (v) => (typeof v === 'string' ? v.trim() : '');

  const name = str(input.name);
  if (!name) return { error: 'A dish needs a name.' };

  const category = input.category === undefined ? 'main' : input.category;
  if (!DISH_CATEGORIES.includes(category)) {
    return { error: `category must be one of: ${DISH_CATEGORIES.join(', ')}.` };
  }

  const batchYield = input.batch_yield === undefined || input.batch_yield === null ? 1 : input.batch_yield;
  if (!isNum(batchYield) || batchYield <= 0) return { error: 'batch_yield must be a number above 0.' };

  const price = input.suggested_price === undefined || input.suggested_price === null ? 0 : input.suggested_price;
  if (!isNum(price) || price < 0) return { error: 'suggested_price must be a number of 0 or more.' };

  const list = (v, label) => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw new Error(`${label} must be a list.`);
    if (v.length > MAX_RECIPE_ROWS) throw new Error(`${label} can have at most ${MAX_RECIPE_ROWS} entries.`);
    return v;
  };

  try {
    const ingredients = [];
    list(input.ingredients, 'ingredients').forEach((row, i) => {
      if (!row || typeof row !== 'object') throw new Error(`ingredients[${i}] must be an object.`);
      const section = str(row.section);
      if (section) { ingredients.push({ section }); return; }
      const ingName = str(row.name);
      if (!ingName) throw new Error(`ingredients[${i}] needs a name (or a section heading).`);
      if (row.quantity !== undefined && row.quantity !== null && (!isNum(row.quantity) || row.quantity < 0)) {
        throw new Error(`ingredients[${i}] (${ingName}): quantity must be a number of 0 or more.`);
      }
      const item = {
        name: ingName,
        quantity: row.quantity || 0,
        unit: str(row.unit) || 'each',
        prep_note: str(row.prep_note),
      };
      if (row.allergens !== undefined && row.allergens !== null) {
        const err = allergenListError(row.allergens);
        if (err) throw new Error(`ingredients[${i}] (${ingName}): ${err}`);
        item.allergens = [...new Set(row.allergens)];
      }
      ingredients.push(item);
    });

    const directions = [];
    list(input.directions, 'directions').forEach((row, i) => {
      const text = str(row && row.text);
      if (!text) throw new Error(`directions[${i}] needs text.`);
      directions.push({ type: row.type === 'section' ? 'section' : 'step', text });
    });

    const tags = list(input.tags, 'tags').map(str).filter(Boolean);

    const allergens = list(input.allergens, 'allergens');
    const unknown = allergens.filter(a => !EU_ALLERGENS.includes(a));
    if (unknown.length) {
      throw new Error(`Unknown allergen${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Use: ${EU_ALLERGENS.join(', ')}.`);
    }

    return {
      name,
      description: str(input.description),
      category,
      batch_yield: batchYield,
      suggested_price: price,
      ingredients,
      directions,
      tags,
      allergens: [...new Set(allergens)],
    };
  } catch (err) {
    return { error: err.message };
  }
}

/** Up to 5 existing ingredients whose names contain, or are contained in, `name`. */
async function findSimilarIngredients(db, name) {
  const rows = await db.prepare(`
    SELECT id, name FROM ingredients
    WHERE name ILIKE ? OR ? ILIKE '%' || name || '%'
    ORDER BY LENGTH(name), name LIMIT 5`).all(`%${name}%`, name);
  return rows.map(r => ({ id: r.id, name: r.name }));
}

/** Ingredient names in `rows` (create_dish format) that PlateStack does not have yet, as written. */
async function newIngredientNames(tx, rows) {
  const byKey = new Map();
  for (const r of rows) {
    if (r.name && !byKey.has(r.name.toLowerCase())) byKey.set(r.name.toLowerCase(), r.name);
  }
  const fresh = [];
  for (const name of byKey.values()) {
    // ingredients.name is citext, so this match ignores case
    if (!(await tx.prepare('SELECT 1 FROM ingredients WHERE name = ?').get(name))) fresh.push(name);
  }
  return fresh;
}

/** A dish's ingredient rows and section headers, in the shape history.restoreDish expects. */
async function snapshotDishIngredients(db, dishId) {
  const rows = await db.prepare(
    'SELECT ingredient_id, quantity, unit, prep_note, sort_order FROM dish_ingredients WHERE dish_id = ? ORDER BY sort_order, id'
  ).all(dishId);
  const headers = await db.prepare(
    'SELECT label AS section, sort_order FROM dish_section_headers WHERE dish_id = ? ORDER BY sort_order, id'
  ).all(dishId);
  return [...headers, ...rows].sort((a, b) => a.sort_order - b.sort_order);
}

/**
 * Pick one ingredient row on a dish by exact name or ingredient_id, narrowed by
 * prep_note / quantity when the ingredient appears more than once.
 * Returns { row } or { result } (a tool result explaining why no row was picked).
 */
async function pickDishIngredientRow(db, dishId, dishName, { ingredient_id, ingredient_name, prep_note, quantity }) {
  const name = typeof ingredient_name === 'string' ? ingredient_name.trim() : '';
  if (!ingredient_id && !name) return { result: { success: false, message: 'Give ingredient_name or ingredient_id.' } };

  let rows = await db.prepare(`
    SELECT di.id, di.ingredient_id, i.name, di.quantity, di.unit, di.prep_note
    FROM dish_ingredients di JOIN ingredients i ON i.id = di.ingredient_id
    WHERE di.dish_id = ? AND ${ingredient_id ? 'di.ingredient_id = ?' : 'i.name = ?'}
    ORDER BY di.sort_order`).all(dishId, ingredient_id || name);

  if (!rows.length) {
    const onDish = await db.prepare(
      'SELECT DISTINCT i.name FROM dish_ingredients di JOIN ingredients i ON i.id = di.ingredient_id WHERE di.dish_id = ? ORDER BY i.name'
    ).all(dishId);
    return {
      result: {
        success: false,
        message: `"${name || ingredient_id}" is not on "${dishName}". Its ingredients are listed below; use the exact name.`,
        ingredients_on_dish: onDish.map(r => r.name),
      },
    };
  }

  if (rows.length > 1) {
    const all = rows;
    if (typeof prep_note === 'string') {
      rows = rows.filter(r => (r.prep_note || '').trim().toLowerCase() === prep_note.trim().toLowerCase());
    }
    if (rows.length > 1 && typeof quantity === 'number') rows = rows.filter(r => r.quantity === quantity);
    if (rows.length !== 1) {
      return {
        result: {
          success: false,
          message: `"${dishName}" lists ${all[0].name} ${all.length} times. Nothing was changed: say which row by its prep note or quantity.`,
          rows: all.map(r => ({ quantity: r.quantity, unit: r.unit, prep_note: r.prep_note })),
        },
      };
    }
  }
  return { row: rows[0] };
}

const PRICE_UNIT_TO_BASE = {
  g: ['g', 1], kg: ['g', 1000], oz: ['g', 28.349523125], lb: ['g', 453.59237],
  ml: ['ml', 1], L: ['ml', 1000], each: ['each', 1],
};

/** "price for quantity unit" → { unit_cost (per g / ml / each), base_unit } or { error }. */
function priceToBaseCost(price, quantity, unit) {
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) return { error: 'price must be a number of 0 or more.' };
  const qty = quantity === undefined || quantity === null ? 1 : quantity;
  if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0) return { error: 'quantity must be a number above 0.' };
  const key = unit === 'l' ? 'L' : unit;
  const conv = PRICE_UNIT_TO_BASE[key];
  if (!conv) return { error: `unit must be one of ${PRICE_UNITS.join(', ')}.` };
  return { unit_cost: price / (qty * conv[1]), base_unit: conv[0] };
}

/** A per-base-unit cost the way people read it: per kg, per L or each. */
function formatCost(unitCost, baseUnit) {
  const n = Number(unitCost) || 0;
  if (baseUnit === 'g') return `${round2(n * 1000)} per kg`;
  if (baseUnit === 'ml') return `${round2(n * 1000)} per L`;
  return `${round2(n)} each`;
}

/**
 * Look up ingredients by { ingredient_id } or { name } (exact, case-insensitive).
 * Returns { found: [{ index, ref, row }], missing: [{ index, ref, similar }] }.
 */
async function resolveIngredientRefs(db, refs) {
  const found = [];
  const missing = [];
  for (let index = 0; index < refs.length; index++) {
    const ref = refs[index] || {};
    const name = typeof ref.name === 'string' ? ref.name.trim() : '';
    const row = ref.ingredient_id
      ? await db.prepare('SELECT id, name, unit_cost, base_unit, in_stock FROM ingredients WHERE id = ?').get(ref.ingredient_id)
      : name ? await db.prepare('SELECT id, name, unit_cost, base_unit, in_stock FROM ingredients WHERE name = ?').get(name) : null;
    if (row) found.push({ index, ref, row });
    else missing.push({ index, ref, similar: name ? await findSimilarIngredients(db, name) : [] });
  }
  return { found, missing };
}

async function updateIngredientAllergensTx(tx, ingredientId) {
  const { updateIngredientAllergens } = require('../allergenDetector');
  return updateIngredientAllergens(ingredientId, tx);
}

const keywordRegex = (keyword) => new RegExp(`\\b${keyword.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');

/** Allergen keywords for `allergens` that match an ingredient name (as detection does). */
async function keywordsMatching(db, name, allergens) {
  if (!allergens.length) return [];
  const rows = await db.prepare(
    `SELECT keyword, allergen FROM allergen_keywords WHERE allergen IN (${allergens.map(() => '?').join(',')})`
  ).all(...allergens);
  return rows.filter(r => keywordRegex(r.keyword).test(name));
}

/**
 * Re-run allergen detection on every ingredient whose name contains `keyword`,
 * then refresh the dishes using the ones that changed.
 * Returns [{ id, name, gained, lost }] for ingredients whose allergens changed.
 */
async function recheckIngredientsNamed(tx, keyword) {
  const candidates = await tx.prepare('SELECT id, name FROM ingredients WHERE name ILIKE ?')
    .all(`%${keyword.replace(/[\\%_]/g, '\\$&')}%`);
  const changed = [];
  for (const ing of candidates) {
    const before = (await tx.prepare('SELECT allergen FROM ingredient_allergens WHERE ingredient_id = ?').all(ing.id)).map(r => r.allergen);
    await updateIngredientAllergensTx(tx, ing.id);
    const after = (await tx.prepare('SELECT allergen FROM ingredient_allergens WHERE ingredient_id = ?').all(ing.id)).map(r => r.allergen);
    const gained = after.filter(a => !before.includes(a));
    const lost = before.filter(a => !after.includes(a));
    if (gained.length || lost.length) changed.push({ id: ing.id, name: ing.name, gained, lost });
  }
  if (changed.length) {
    const dishes = await tx.prepare(
      `SELECT DISTINCT dish_id FROM dish_ingredients WHERE ingredient_id IN (${changed.map(() => '?').join(',')})`
    ).all(...changed.map(c => c.id));
    for (const d of dishes) await refreshDishAllergenRows(tx, d.dish_id);
  }
  return changed;
}

/** Error text for a bad allergen list, or null. */
function allergenListError(list) {
  if (!Array.isArray(list)) return 'allergens must be a list (use [] for none).';
  const bad = list.filter(a => !EU_ALLERGENS.includes(a));
  return bad.length ? `Unknown allergen${bad.length > 1 ? 's' : ''}: ${bad.join(', ')}. Use: ${EU_ALLERGENS.join(', ')}.` : null;
}

/** Names of ingredients new to PlateStack whose rows give no allergens. */
async function newIngredientsWithoutAllergens(db, rows) {
  const given = new Set(rows.filter(r => r.name && Array.isArray(r.allergens)).map(r => r.name.toLowerCase()));
  const fresh = await newIngredientNames(db, rows);
  return fresh.filter(n => !given.has(n.toLowerCase()));
}

function allergensRequiredResult(names) {
  return {
    success: false,
    message: `Nothing was saved. Give allergens for ingredients new to PlateStack (the EU 14 each contains, [] if none): ${names.join(', ')}.`,
    need_allergens_for: names,
  };
}

/**
 * Set the allergens Claude assigns to an ingredient (source 'ai'). Replaces
 * Claude's previous suggestions; leaves keyword-detected ('auto') and
 * chef-set ('manual') rows alone. Marks the ingredient as checked.
 */
async function setClaudeAllergens(tx, ingredientId, allergens) {
  const list = [...new Set(allergens)];
  // Keyword detection first, so an allergen both find stays 'auto' and only
  // what Claude alone adds is left for the chef to confirm.
  await updateIngredientAllergensTx(tx, ingredientId);
  if (list.length) {
    await tx.prepare(
      `DELETE FROM ingredient_allergens WHERE ingredient_id = ? AND source = 'ai' AND allergen NOT IN (${list.map(() => '?').join(',')})`
    ).run(ingredientId, ...list);
  } else {
    await tx.prepare("DELETE FROM ingredient_allergens WHERE ingredient_id = ? AND source = 'ai'").run(ingredientId);
  }
  for (const a of list) {
    await tx.prepare("INSERT INTO ingredient_allergens (ingredient_id, allergen, source) VALUES (?, ?, 'ai') ON CONFLICT DO NOTHING")
      .run(ingredientId, a);
  }
  await tx.prepare('UPDATE ingredients SET allergens_checked_at = NOW() WHERE id = ?').run(ingredientId);
}

/** Apply the allergens given on recipe rows to their ingredients (call after saveIngredients). */
async function applyClaudeAllergens(tx, rows) {
  const byName = new Map();
  for (const r of rows) {
    if (r.name && Array.isArray(r.allergens)) {
      const key = r.name.toLowerCase();
      byName.set(key, { name: r.name, allergens: [...(byName.get(key)?.allergens || []), ...r.allergens] });
    }
  }
  for (const { name, allergens } of byName.values()) {
    const ing = await tx.prepare('SELECT id FROM ingredients WHERE name = ?').get(name);
    if (ing) await setClaudeAllergens(tx, ing.id, allergens);
  }
}

async function isDayPhase(id) {
  const { getDayPhases } = require('../today');
  return (await getDayPhases()).some(p => p.id === id);
}

async function dayPhaseError(id) {
  const { getDayPhases } = require('../today');
  const phases = await getDayPhases();
  return `No day phase "${id}". Phases: ${phases.map(p => `${p.id} (${p.name})`).join(', ')}.`;
}

/** A course by id, checked against the menu if one was named. Returns the course or { error }. */
async function findCourse(db, input) {
  const course = await db.prepare(`
    SELECT c.id, c.name, c.menu_id, m.name AS menu_name
    FROM menu_courses c JOIN menus m ON m.id = c.menu_id
    WHERE c.id = ? AND m.deleted_at IS NULL`).get(input.course_id);
  if (!course) return { error: 'Course not found. lookup_menu shows course ids.' };
  if (input.menu_id || input.menu_name) {
    const menu = await resolveMenu(db, input);
    if (!menu || menu.menuId !== course.menu_id) return { error: `Course ${input.course_id} is not on that menu.` };
  }
  return course;
}

async function resolveDish(db, input) {
  if (input.dish_id) {
    const dish = await db.prepare('SELECT id, name FROM dishes WHERE id = ? AND deleted_at IS NULL').get(input.dish_id);
    return dish ? { dishId: dish.id, dishName: dish.name } : null;
  }
  const dish = await matchByName(db, 'dishes', input.dish_name, 'deleted_at IS NULL');
  return dish ? { dishId: dish.id, dishName: dish.name } : null;
}

/**
 * Find one row by name: an exact (case-insensitive) match, else the only row
 * whose name contains it. Several partial matches return null rather than
 * guess, since the caller is about to change that row.
 */
async function matchByName(db, table, name, where = 'TRUE') {
  const text = typeof name === 'string' ? name.trim() : '';
  if (!text) return null;
  const exact = await db.prepare(`SELECT id, name FROM ${table} WHERE name ILIKE ? AND ${where} ORDER BY id LIMIT 1`)
    .get(text.replace(/[\\%_]/g, '\\$&'));
  if (exact) return exact;
  const partial = await db.prepare(`SELECT id, name FROM ${table} WHERE name ILIKE ? AND ${where} ORDER BY id LIMIT 2`)
    .all(`%${text.replace(/[\\%_]/g, '\\$&')}%`);
  return partial.length === 1 ? partial[0] : null;
}

async function resolveMenu(db, input) {
  if (input.menu_id) {
    const menu = await db.prepare('SELECT id, name FROM menus WHERE id = ? AND deleted_at IS NULL').get(input.menu_id);
    return menu ? { menuId: menu.id, menuName: menu.name } : null;
  }
  const menu = await matchByName(db, 'menus', input.menu_name, 'deleted_at IS NULL');
  return menu ? { menuId: menu.id, menuName: menu.name } : null;
}

async function resolveIngredient(db, input) {
  if (input.ingredient_id) {
    const ing = await db.prepare('SELECT id, name FROM ingredients WHERE id = ?').get(input.ingredient_id);
    return ing ? { ingredientId: ing.id, ingredientName: ing.name } : null;
  }
  const ing = await matchByName(db, 'ingredients', input.ingredient_name);
  return ing ? { ingredientId: ing.id, ingredientName: ing.name } : null;
}

function getNextMonday() {
  const t = today();
  const day = new Date(t + 'T12:00:00Z').getUTCDay();
  return clockAddDays(t, day === 0 ? 1 : 8 - day);
}

function getWeekEnd(weekStart) {
  return clockAddDays(weekStart, 6);
}

/**
 * Execute a tool handler
 * @param {string} toolName
 * @param {Object} input - tool input parameters
 * @param {Object} opts - { preview: bool, pageContext?, broadcast? }
 */
async function executeToolHandler(toolName, input, opts) {
  const handler = handlers[toolName];
  if (!handler) {
    return { description: `Unknown tool: ${toolName}`, message: `I don't know how to do that yet.` };
  }
  return await handler(input, opts || {});
}

/** Every tool definition that has a handler (used by the Claude connector, services/mcp). */
function getImplementedTools() {
  return TOOL_REGISTRY.filter(tool => typeof handlers[tool.name] === 'function');
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PACK_UNITS = ['g', 'kg', 'ml', 'L', 'each'];
const ORDER_ITEM_STATUSES = ['to_buy', 'ordered', 'have'];

/** A link into the app, for Claude to hand to the chef. */
function appLink(path) {
  const base = (process.env.APP_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/+$/, '');
  return `${base}${path}`;
}

/**
 * How much to scale a menu to `covers`: { factor, covers } or { error }.
 * Without covers, the menu as entered (factor 1, its expected covers).
 */
async function coversFactor(db, menuId, covers) {
  const menu = await db.prepare('SELECT expected_covers FROM menus WHERE id = ?').get(menuId);
  const expected = menu && menu.expected_covers > 0 ? menu.expected_covers : null;
  if (covers === undefined || covers === null) return { factor: 1, covers: expected || undefined };
  if (typeof covers !== 'number' || !Number.isFinite(covers) || covers <= 0) return { error: 'covers must be a number above 0.' };
  if (!expected) return { error: 'The menu has no expected covers, so it cannot be scaled to a number of covers. Set them with update_menu, or plan by batches.' };
  return { factor: covers / expected, covers };
}

function ingredientsNotFoundResult(missing) {
  return {
    success: false,
    message: `Nothing was saved. Not found: ${missing.map(m => m.ref.name || m.ref.ingredient_id).join(', ')}. Use exact names or ingredient ids.`,
    not_found: missing.map(m => ({ name: m.ref.name, ingredient_id: m.ref.ingredient_id, similar: m.similar })),
  };
}

/** An order and its lines ({ order, items }), or null. Also the undo snapshot shape. */
async function snapshotOrder(db, orderId) {
  if (!orderId) return null;
  const order = await db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(orderId);
  if (!order) return null;
  const items = await db.prepare('SELECT * FROM purchase_order_items WHERE order_id = ? ORDER BY sort_order, id').all(orderId);
  return { order, items };
}

async function insertOrderItems(tx, orderId, lines) {
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    await tx.prepare(`
      INSERT INTO purchase_order_items (order_id, ingredient_id, name, quantity, unit, packs, pack_label, supplier, category, est_cost, note, status, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(orderId, l.ingredient_id, l.name, l.quantity, l.unit, l.packs, l.pack_label, l.supplier, l.category, l.est_cost, l.note, l.status || 'to_buy', i);
  }
}

module.exports = {
  TOOL_REGISTRY,
  getImplementedTools,
  executeToolHandler,
};
