// Run: node --test .tests/zcode-acp/index.test.mjs
//
// Why: ZCode notes every session in one index (tasks-index.sqlite in its data folder). The
// session the plugin opens to read the model list gets a row there too, although nobody will ever
// open its scratch folder in the ZCode app — the row would stay for good. The plugin removes it
// again, and that removal has to be exact: only rows the ZCode app never registered, only in the
// folders the plugin names itself, and only while the index looks as the plugin expects it.
// Every test works on an index it creates itself.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { load, sandbox, sqlite } from './helpers.mjs';

const index = load('zcode-index.js');
const DatabaseSync = sqlite()?.DatabaseSync;
const needsSqlite = DatabaseSync ? false : 'this Node.js has no built-in SQLite (node:sqlite)';

const COLUMNS = 'workspace_key TEXT NOT NULL, task_id TEXT NOT NULL, host_id TEXT, cli_created_at TEXT, title TEXT';

/** A ZCode data folder with a session index of the real layout. */
function makeIndex(t) {
  const box = sandbox(t);
  const home = box.folder('zcode');
  const file = path.join(home, 'v2', 'tasks-index.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const env = { ZCODE_HOME: home };
  const visit = (work) => {
    const db = new DatabaseSync(file);
    try {
      return work(db);
    } finally {
      db.close();
    }
  };
  return {
    env,
    file,
    home,
    create: (columns = COLUMNS) => visit((db) => db.exec(`CREATE TABLE tasks (${columns})`)),
    insert: (...rows) => visit((db) => {
      const statement = db.prepare('INSERT INTO tasks (workspace_key, task_id, host_id, cli_created_at, title) VALUES (?, ?, ?, ?, ?)');
      for (const row of rows) statement.run(...row);
    }),
    ids: () => visit((db) => db.prepare('SELECT task_id FROM tasks ORDER BY task_id').all().map((row) => row.task_id)),
  };
}

describe('where the index is', () => {
  test('in ZCode\'s data folder: the one ZCODE_HOME names, else one under the home folder', (t) => {
    const box = sandbox(t);
    assert.equal(index.indexPath({ ZCODE_HOME: path.join(box.dir, 'elsewhere') }), path.join(box.dir, 'elsewhere', 'v2', 'tasks-index.sqlite'));
    assert.equal(index.indexPath({ HOME: path.join(box.dir, 'home') }), path.join(box.dir, 'home', '.zcode', 'v2', 'tasks-index.sqlite'));
    assert.equal(index.indexPath({ USERPROFILE: path.join(box.dir, 'profile') }), path.join(box.dir, 'profile', '.zcode', 'v2', 'tasks-index.sqlite'));
    assert.equal(index.indexPath({}), path.join('~', '.zcode', 'v2', 'tasks-index.sqlite'));
  });
});

describe('how ZCode stores the folder of a session', () => {
  test('exactly as it received it, so a folder is looked up as given and with forward slashes', () => {
    assert.deepEqual(index.folderSpellings('C:\\a\\b'), ['C:\\a\\b', 'C:/a/b']);
    assert.deepEqual(index.folderSpellings('C:/a/b'), ['C:/a/b']);
    assert.deepEqual(index.folderSpellings('/a/b'), ['/a/b']);
  });
});

describe('removing the rows of the model listing', () => {
  test('there is no index yet: nothing to remove, and none is made', (t) => {
    const box = sandbox(t);
    const env = { ZCODE_HOME: box.folder('zcode') };
    assert.deepEqual(index.removeUnregistered([path.join(box.dir, 'probe')], env), { ok: true, removed: 0 });
    assert.deepEqual(fs.readdirSync(env.ZCODE_HOME), []);
  });

  test('only rows the app never registered, and only in the folders named', { skip: needsSqlite }, (t) => {
    const zcode = makeIndex(t);
    zcode.create();
    const probe = path.join(zcode.home, 'probe-folder');
    const variant = probe.replace(/\\/g, '/'); // the same folder spelled with forward slashes
    const other = path.join(zcode.home, 'other-folder');
    zcode.insert(
      [probe, 'probe', null, null, 'probe'],
      [variant, 'probe-forward-slashes', null, null, 'probe'],
      [other, 'other-probe', null, null, 'probe'],
      [probe, 'registered-by-the-app', 'desktop-host', null, 'registered'],
      [probe, 'made-by-the-cli', null, '1761820800000', 'cli'],
      [other, 'registered-elsewhere', 'desktop-host', null, 'registered'],
    );
    assert.deepEqual(index.removeUnregistered([probe], zcode.env), { ok: true, removed: 2 });
    assert.deepEqual(zcode.ids(), ['made-by-the-cli', 'other-probe', 'registered-by-the-app', 'registered-elsewhere']);
    assert.deepEqual(index.removeUnregistered([probe], zcode.env), { ok: true, removed: 0 }, 'and nothing more the next time');
  });

  test('the folder as this computer spells it covers its forward-slash spelling too', { skip: needsSqlite }, (t) => {
    const zcode = makeIndex(t);
    zcode.create();
    const probe = path.join(zcode.home, 'probe-folder');
    zcode.insert([probe, 'a', null, null, ''], [probe.replace(/\\/g, '/'), 'b', null, null, ''], [path.join(zcode.home, 'elsewhere'), 'c', null, null, '']);
    assert.deepEqual(index.removeUnregistered([probe], zcode.env), { ok: true, removed: 2 });
    assert.deepEqual(zcode.ids(), ['c']);
  });

  test('several folders at once, and none named', { skip: needsSqlite }, (t) => {
    const zcode = makeIndex(t);
    zcode.create();
    const first = path.join(zcode.home, 'one');
    const second = path.join(zcode.home, 'two');
    zcode.insert([first, 'a', null, null, ''], [second, 'b', null, null, ''], [path.join(zcode.home, 'three'), 'c', null, null, '']);
    assert.deepEqual(index.removeUnregistered([first, second], zcode.env), { ok: true, removed: 2 });
    assert.deepEqual(zcode.ids(), ['c']);
    for (const nothing of [[], [undefined, '', 42, null], 'one', undefined, null]) assert.deepEqual(index.removeUnregistered(nothing, zcode.env), { ok: true, removed: 0 });
    assert.deepEqual(zcode.ids(), ['c']);
  });

  test('an index that does not look as expected is not touched', { skip: needsSqlite }, (t) => {
    // No table of sessions at all.
    const empty = makeIndex(t);
    new DatabaseSync(empty.file).close();
    const result = index.removeUnregistered([path.join(empty.home, 'probe')], empty.env);
    assert.equal(result.ok, false);
    assert.equal(typeof result.reason, 'string');
    const tables = (file) => { const db = new DatabaseSync(file); try { return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name); } finally { db.close(); } };
    assert.deepEqual(tables(empty.file), []);

    // A table of another shape: it may belong to a newer ZCode.
    const changed = makeIndex(t);
    changed.create('id INTEGER PRIMARY KEY, note TEXT');
    const visit = (work) => { const db = new DatabaseSync(changed.file); try { return work(db); } finally { db.close(); } };
    visit((db) => db.exec("INSERT INTO tasks (note) VALUES ('keep me')"));
    assert.deepEqual(index.removeUnregistered([path.join(changed.home, 'probe')], changed.env), { ok: false, reason: 'the index has changed and is not touched' });
    assert.equal(visit((db) => db.prepare('SELECT note FROM tasks').get().note), 'keep me');

    // A file that is not a database.
    const broken = makeIndex(t);
    fs.writeFileSync(broken.file, 'this is not a database');
    const refused = index.removeUnregistered([path.join(broken.home, 'probe')], broken.env);
    assert.equal(refused.ok, false);
    assert.equal(typeof refused.reason, 'string');
    assert.equal(fs.readFileSync(broken.file, 'utf8'), 'this is not a database');
  });
});
