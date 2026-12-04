import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync, gunzipSync } from 'node:zlib';
import { contains, workspaceFor } from './snapshot.mjs';

const DAY = 24 * 60 * 60 * 1000;
const HISTORY_LIMIT = 100;
const HISTORY_BYTES = 128 * 1024 * 1024;

export function codexHome() {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

export function dataDirectory() {
  return customDataDirectory() ?? path.resolve(process.env.PLUGIN_DATA || path.join(codexHome(), 'plugins', 'data', 'turn-files-turn-files-local'));
}

function legacyDataDirectory() {
  return path.join(codexHome(), 'turn-files');
}

function customDataDirectory() {
  const configured = process.env.CODEX_TURN_FILES_DATA;
  if (!configured) return undefined;
  // Older MCP registrations pinned the former default as an environment variable.
  const resolved = path.resolve(configured);
  return path.relative(legacyDataDirectory(), resolved) === '' ? undefined : resolved;
}

function legacyDatabase(directory) {
  const previous = legacyDataDirectory();
  if (customDataDirectory() || path.relative(dataDirectory(), directory) !== '' || path.relative(previous, directory) === '') return undefined;
  const file = path.join(previous, 'records.sqlite');
  return fs.existsSync(file) ? file : undefined;
}

export function hasStore(directory) {
  return fs.existsSync(path.join(directory, 'records.sqlite')) || Boolean(legacyDatabase(directory));
}

function importLegacyRecords(db, directory) {
  const version = () => db.prepare('PRAGMA main.user_version').get().user_version;
  if (version() > 0) return;
  const file = legacyDatabase(directory);
  if (!file) return;
  const uri = pathToFileURL(file);
  uri.searchParams.set('mode', 'ro');
  db.prepare('ATTACH DATABASE ? AS previous').run(uri.href);
  try {
    transaction(db, () => {
      if (version() > 0) return;
      const legacyColumns = table => new Set(db.prepare(`PRAGMA previous.table_info(${table})`).all().map(column => column.name));
      const workspaceEnabled = legacyColumns('workspaces').has('enabled') ? 'enabled' : '1';
      const modelFailed = legacyColumns('turns').has('model_failed') ? 'model_failed' : '0';
      db.exec(`
        INSERT OR IGNORE INTO main.workspaces (root, mode, enabled)
          SELECT root, mode, ${workspaceEnabled} FROM previous.workspaces;
        INSERT OR IGNORE INTO main.turns (id, root, mode, session, turn, status, started, finished, message, summary, baseline, result, model_failed)
          SELECT id, root, mode, session, turn, status, started, finished, message, summary, baseline, result, ${modelFailed} FROM previous.turns;
        PRAGMA main.user_version = 1;
      `);
    });
  } finally {
    db.exec('DETACH DATABASE previous');
  }
}

export function openStore(directory) {
  const file = path.join(directory, 'records.sqlite');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const descriptor = fs.openSync(file, 'a', 0o600);
  fs.closeSync(descriptor);
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 900;
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS workspaces (
      root TEXT PRIMARY KEY, mode TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY, root TEXT NOT NULL, mode TEXT NOT NULL,
      session TEXT NOT NULL, turn TEXT NOT NULL, status TEXT NOT NULL,
      started INTEGER NOT NULL, finished INTEGER, message TEXT, summary TEXT,
      baseline BLOB, result BLOB, model_failed INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS turns_recent ON turns(started DESC, id DESC);
    CREATE INDEX IF NOT EXISTS turns_session ON turns(session);
  `);
  const additions = [
    ['workspaces', 'enabled', 'INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))'],
    ['turns', 'model_failed', 'INTEGER NOT NULL DEFAULT 0'],
  ];
  const missing = ([table, name]) => !db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name);
  if (additions.some(missing)) transaction(db, () => {
    for (const [table, name, definition] of additions.filter(missing)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  });
  try {
    importLegacyRecords(db, directory);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

export function matchWorkspace(db, cwd, { includePaused = false } = {}) {
  const current = fs.realpathSync(cwd);
  const workspace = db.prepare('SELECT root, mode, enabled FROM workspaces ORDER BY length(root) DESC').all()
    .find(workspace => contains(workspace.root, current));
  if (!workspace?.enabled && !includePaused) return undefined;
  if (workspace?.mode === 'git' && path.relative(workspace.root, current) &&
      path.relative(workspace.root, workspaceFor(current).root)) return undefined;
  return workspace;
}

export function enableWorkspace(db, { root, mode }) {
  db.prepare(`INSERT INTO workspaces (root, mode, enabled) VALUES (?, ?, 1)
    ON CONFLICT (root) DO UPDATE SET mode = excluded.mode, enabled = 1`).run(root, mode);
}

export function listWorkspaces(db) {
  return db.prepare('SELECT root, mode, enabled FROM workspaces ORDER BY enabled DESC, root').all()
    .map(workspace => ({ ...workspace, enabled: Boolean(workspace.enabled) }));
}

export function turnKey(session, turn) {
  return createHash('sha256').update(JSON.stringify([session, turn])).digest('hex');
}

export function pack(value) {
  return gzipSync(JSON.stringify(value), { level: 1 });
}

export function unpack(value) {
  return JSON.parse(gunzipSync(value).toString('utf8'));
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    work();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function disableWorkspace(db, root) {
  transaction(db, () => {
    db.prepare('UPDATE workspaces SET enabled = 0 WHERE root = ?').run(root);
    db.prepare(`UPDATE turns SET status = 'incomplete', message = '工作区记录已停用', baseline = NULL
      WHERE root = ? AND status = 'running'`).run(root);
    db.prepare('UPDATE turns SET baseline = NULL WHERE root = ? AND baseline IS NOT NULL').run(root);
  });
}

export function recordModelOutcome(db, id, failed) {
  db.prepare('UPDATE turns SET model_failed = ? WHERE id = ? AND status = ?').run(Number(failed), id, 'running');
}

function expire(db, started, session) {
  db.prepare(`UPDATE turns SET status = 'incomplete', message = '未收到结束事件', baseline = NULL
    WHERE status = 'running' AND (started < ? OR session = ?)`).run(started - DAY, session);
  db.prepare(`UPDATE turns SET baseline = NULL WHERE baseline IS NOT NULL AND status <> 'running'
    AND (started < ? OR session = ?)`).run(started - DAY, session);
}

export function startTurn(db, turn, baseline, error, started) {
  const data = baseline && pack(baseline);
  transaction(db, () => {
    if (readTurn(db, turn.id)) return;
    if (!db.prepare('SELECT 1 FROM workspaces WHERE root = ? AND enabled = 1').get(turn.root)) return;
    expire(db, started, turn.session);
    db.prepare(`INSERT INTO turns (id, root, mode, session, turn, status, started, baseline, message)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(turn.id, turn.root, turn.mode, turn.session, turn.turn, data ? 'running' : 'incomplete', started, data, error);
    prune(db);
  });
}

function prune(db) {
  db.exec("DELETE FROM turns WHERE status <> 'running' AND model_failed = 1");
  db.prepare(`DELETE FROM turns WHERE id IN (
    SELECT id FROM turns WHERE status <> 'running' ORDER BY started DESC, id DESC LIMIT -1 OFFSET ?
  )`).run(HISTORY_LIMIT);
  db.prepare(`DELETE FROM turns WHERE id IN (
    SELECT id FROM (SELECT id, sum(coalesce(length(result), 0) + coalesce(length(baseline), 0))
      OVER (ORDER BY started DESC, id DESC) AS bytes FROM turns WHERE status <> 'running') WHERE bytes > ?
  )`).run(HISTORY_BYTES);
}

export function fileSummary(result) {
  const counts = { added: 0, modified: 0, deleted: 0 };
  for (const file of result.files) counts[file.status] += 1;
  return { counts, warnings: result.warnings };
}

export function finishTurn(db, turn, status, result, message, finished) {
  const data = result && pack(result);
  const summary = result && JSON.stringify(fileSummary(result));
  transaction(db, () => {
    if (!db.prepare('SELECT 1 FROM workspaces WHERE root = ? AND enabled = 1').get(turn.root)) return;
    db.prepare(`UPDATE turns SET status = ?, result = ?, summary = ?, message = ?, finished = ?, model_failed = 0
      WHERE id = ? AND baseline IS NOT NULL AND (finished IS NULL OR finished <= ?)`)
      .run(status, data, summary, message, finished, turn.id, finished);
    prune(db);
  });
}

export function readTurn(db, id) {
  return db.prepare('SELECT * FROM turns WHERE id = ?').get(id);
}

export function publicTurn(row) {
  const expired = row.status === 'running' && row.started < Date.now() - DAY;
  return {
    id: row.id, root: row.root, session: row.session, turn: row.turn,
    started: row.started, finished: row.finished,
    status: expired ? 'incomplete' : row.status,
    message: expired ? '未收到结束事件' : row.message,
    ...row.summary && JSON.parse(row.summary),
  };
}

export function overview(db) {
  const workspaces = listWorkspaces(db);
  const turns = db.prepare(`SELECT id, root, session, turn, status, started, finished, message, summary
    FROM turns WHERE model_failed = 0 ORDER BY started DESC, id DESC LIMIT ?`).all(HISTORY_LIMIT);
  return { workspaces, turns: turns.map(publicTurn) };
}
