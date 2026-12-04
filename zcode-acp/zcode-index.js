'use strict';

/*
 * The session index of the ZCode desktop app, as far as this plugin has to care for it.
 *
 * ZCode keeps one index of all sessions (`tasks-index.sqlite` in its data folder), whatever made
 * them. The desktop app lists a session only after it registered the session itself, which it
 * does for the folders opened in the app; rows written by the backend of this plugin's bridge wait
 * unregistered until then (and are found only under the folder's native spelling, see
 * zcode-relay.js).
 *
 * The session of the model listing is different: its folder is a scratch folder that nobody opens
 * in the app, so its row in the index — one per listing, without any conversation — would stay
 * there for good. It is invisible in the app; this module removes it again. Only rows
 * that were never registered and lie in a folder named by the caller are deleted, and only when
 * the index looks as this plugin expects; anything else is left alone.
 */

const fs = require('node:fs');
const path = require('node:path');

const TABLE = 'tasks';
const COLUMNS = ['workspace_key', 'host_id', 'cli_created_at'];
const BUSY_TIMEOUT_MS = 3_000;
const SQLITE_WARNING = /SQLite is an experimental feature/;

/**
 * The SQLite that comes with the runtime. Loading it raises one "experimental feature" warning.
 * That is not this plugin's to report, so it is kept off the worker's stderr; every other warning
 * passes as usual.
 */
function sqliteModule() {
  const emitWarning = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    return SQLITE_WARNING.test(String(warning && warning.message ? warning.message : warning)) ? undefined : emitWarning.call(process, warning, ...rest);
  };
  try {
    return require('node:sqlite');
  } finally {
    process.emitWarning = emitWarning;
  }
}

/** `~/.zcode/v2/tasks-index.sqlite`, or wherever `ZCODE_HOME` puts it (the same rule the bridge uses). */
function indexPath(env = process.env) {
  const home = env.ZCODE_HOME || path.join(env.HOME || env.USERPROFILE || '~', '.zcode');
  return path.join(home, 'v2', 'tasks-index.sqlite');
}

/** The folder as given, and with forward slashes: ZCode stores a folder exactly as it received it. */
function folderSpellings(folder) {
  return [...new Set([folder, folder.replace(/\\/g, '/')])];
}

/**
 * Removes the index rows of never-registered sessions in the given folders.
 *   `{ ok: true, removed }`            how many rows were deleted
 *   `{ ok: false, reason }`            the index could not be read or does not look as expected;
 *                                      nothing was changed
 */
function removeUnregistered(folders, env = process.env) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = sqliteModule());
  } catch (error) {
    return { ok: false, reason: `this runtime has no built-in SQLite (${error && error.code ? error.code : 'unavailable'})` };
  }
  const keys = (Array.isArray(folders) ? folders : []).filter((folder) => typeof folder === 'string' && folder).flatMap(folderSpellings);
  const file = indexPath(env);
  if (!keys.length || !fs.existsSync(file)) return { ok: true, removed: 0 };
  let db = null;
  try {
    db = new DatabaseSync(file);
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const columns = db.prepare(`PRAGMA table_info(${TABLE})`).all().map((column) => column.name);
    if (!COLUMNS.every((column) => columns.includes(column))) return { ok: false, reason: 'the index has changed and is not touched' };
    db.exec('BEGIN IMMEDIATE');
    const result = db.prepare(`DELETE FROM ${TABLE} WHERE host_id IS NULL AND cli_created_at IS NULL AND workspace_key IN (${keys.map(() => '?').join(', ')})`).run(...keys);
    db.exec('COMMIT');
    return { ok: true, removed: Number(result.changes) || 0 };
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // nothing was open
    }
    return { ok: false, reason: String((error && error.message) || error).slice(0, 200) };
  } finally {
    try {
      if (db) db.close();
    } catch {
      // already closed
    }
  }
}

module.exports = { folderSpellings, indexPath, removeUnregistered };
