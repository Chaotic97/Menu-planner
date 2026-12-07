// Today's view: tasks for a kitchen day grouped by day phase, plus overdue
// work and the "next" task. Shared by GET /api/today and the connector's
// get_today tool.

const { getDb } = require('../db/database');

const DEFAULT_DAY_PHASES = [
  { id: 'admin', name: 'Admin & Planning', start: '12:00', end: '14:30' },
  { id: 'prep', name: 'Prep', start: '14:30', end: '17:00' },
  { id: 'service', name: 'Service', start: '17:00', end: '21:00' },
  { id: 'wrapup', name: 'Wrap-up', start: '21:00', end: '22:30' },
];

async function getDayPhases() {
  const db = await getDb();
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'day_phases'").get();
  if (row) {
    try { return JSON.parse(row.value); } catch { /* fall through */ }
  }
  return DEFAULT_DAY_PHASES;
}

/** Today's tasks by phase, overdue tasks, the next task and progress for `today` (YYYY-MM-DD). */
async function buildToday(today) {
  const db = await getDb();
  const phases = await getDayPhases();

  // Get today's tasks
  const todayTasks = await db.prepare(`
    SELECT t.*, m.name AS menu_name
    FROM tasks t
    LEFT JOIN menus m ON m.id = t.menu_id
    WHERE t.due_date = ?
    ORDER BY
      t.completed ASC,
      t.is_next DESC,
      CASE WHEN t.priority = 'high' THEN 0 WHEN t.priority = 'medium' THEN 1 ELSE 2 END,
      t.sort_order ASC,
      t.created_at DESC
  `).all(today);

  // Get overdue tasks (before today, not completed)
  const overdue = await db.prepare(`
    SELECT t.*, m.name AS menu_name
    FROM tasks t
    LEFT JOIN menus m ON m.id = t.menu_id
    WHERE t.due_date < ? AND t.completed = 0
    ORDER BY
      t.due_date ASC,
      CASE WHEN t.priority = 'high' THEN 0 WHEN t.priority = 'medium' THEN 1 ELSE 2 END,
      t.sort_order ASC
  `).all(today);

  // Find the "next" task (could be today or overdue)
  const nextTask = await db.prepare(`
    SELECT t.*, m.name AS menu_name
    FROM tasks t
    LEFT JOIN menus m ON m.id = t.menu_id
    WHERE t.is_next = 1 AND t.completed = 0
  `).get() || null;

  // Group today's tasks by phase
  const phaseGroups = phases.map(p => ({
    ...p,
    tasks: todayTasks.filter(t => t.day_phase === p.id),
  }));

  // Unscheduled = today's tasks with no phase
  const unscheduled = todayTasks.filter(t => !t.day_phase);

  // Progress
  const total = todayTasks.length;
  const completed = todayTasks.filter(t => t.completed).length;

  return {
    date: today,
    phases: phaseGroups,
    unscheduled,
    overdue,
    next_task: nextTask,
    progress: { total, completed },
  };
}

module.exports = { DEFAULT_DAY_PHASES, getDayPhases, buildToday };
