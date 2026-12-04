// Run: node --test .tests/zcode-acp/worker.test.mjs
//
// Why: worker.js answers the plugin's settings page and the logic page: is ZCode here and can it
// run (detect), which models and modes does it offer (discover), and it saves the two paths of
// the settings (setConfig). The model listing is the delicate part — it starts the bundled bridge
// and switches a throw-away session through the models, which makes ZCode note that session in
// its data. It must never send a prompt, must leave nothing of the session behind, and must
// report a reason rather than fail when the bridge cannot help.
// The bridge is the stub (stub-bridge.mjs), copied into a scratch copy of the plugin; no ZCode
// is started and no model is called. The tests need a Node.js 22+ to be the bridge's runtime.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { asar, fakeZcode, load, needsRuntime, Peer, pluginCopy, sameProgram, sandbox, sandboxEnv, sqlite } from './helpers.mjs';

const launch = load('zcode-launch.js');
const DatabaseSync = sqlite()?.DatabaseSync;
const when = { timeout: 120_000, skip: needsRuntime };

/** A plugin copy with the stub bridge, a fake ZCode app, settings that work, and ZCode's data folder. */
function world(t) {
  const box = sandbox(t);
  const env = sandboxEnv(box);
  const app = fakeZcode(box);
  const plugin = pluginCopy(box);
  launch.writeConfig({ zcodePath: app.cli, nodePath: process.execPath, locale: 'en' }, env);
  const log = path.join(box.dir, 'bridge.log');
  const state = env.ZCODE_HOME; // where the stub plays ~/.zcode, and where the plugin looks for ZCode's data
  // The alias of a session that belongs to somebody else: it has to survive every listing.
  const aliases = path.join(state, 'v2', 'acp-lazy-sessions.json');
  fs.mkdirSync(path.dirname(aliases), { recursive: true });
  fs.writeFileSync(aliases, JSON.stringify({ 'someone-elses-session': { cwd: path.join(state, 'another-task'), createdAt: '2026-01-01T00:00:00.000Z' } }, null, 2));
  return { box, env, app, plugin, log, state, aliases, probeDir: path.join(path.dirname(launch.configFilePath(env)), 'probe') };
}

function startWorker(w, extra = {}) {
  const worker = Peer.start(process.execPath, [path.join(w.plugin, 'worker.js')], {
    cwd: w.box.dir,
    env: { ...w.env, STUB_BRIDGE_LOG: w.log, STUB_BRIDGE_STATE_DIR: w.state, ...extra },
  });
  w.box.onRemoval(() => worker.close());
  return worker;
}

const ask = (peer, id, method, params) => {
  peer.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
  return peer.until((message) => message.id === id, 60_000);
};
const entries = (w) => (fs.existsSync(w.log) ? fs.readFileSync(w.log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const asked = (w) => entries(w).filter((entry) => entry.method).map((entry) => entry.method);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Puts a fake ZCode CLI and this Node.js on the sandbox's PATH, as a user would have them installed. */
function installOnPath(w) {
  const cli = path.join(w.env.PATH, 'zcode.cjs');
  fs.copyFileSync(w.app.cli, cli);
  const node = path.join(w.env.PATH, process.platform === 'win32' ? 'node.exe' : 'node');
  sameProgram(process.execPath, node);
  return { cli, node };
}

describe('detection', () => {
  test('says whether the engine can run here, and with what', when, async (t) => {
    const w = world(t);
    const worker = startWorker(w);
    assert.deepEqual(await ask(worker, 'd1', 'detect', { locale: 'zh-CN' }), {
      jsonrpc: '2.0',
      id: 'd1',
      result: {
        available: true,
        version: w.app.version,
        path: w.app.cli,
        runtime: { path: process.execPath, kind: 'node', version: process.versions.node },
        configuredZcodePath: w.app.cli,
        configuredNodePath: process.execPath,
        bridgeVersion: '0.0.0-stub',
      },
    });
    assert.equal(launch.readConfig(w.env).locale, 'zh-CN', 'the language of the page is kept for the bridge');
    assert.equal(fs.existsSync(w.log), false, 'nothing was started: detection only looks');
  });

  test('names the reason when the engine cannot run', when, async (t) => {
    const w = world(t);
    const gone = path.join(w.box.dir, 'uninstalled', 'resources', 'glm', 'zcode.cjs');
    launch.writeConfig({ zcodePath: gone, nodePath: process.execPath, locale: 'en' }, w.env);
    const worker = startWorker(w);
    const reply = await ask(worker, 'd1', 'detect');
    assert.equal(reply.result.available, false);
    assert.equal(reply.result.reason, 'custom-path-unavailable');
    assert.equal(reply.result.configuredZcodePath, gone);
    assert.equal(reply.result.detail, `The configured path does not work: ${gone}`);
    assert.match(reply.result.messages.en, /settings/);
    assert.match(reply.result.messages['zh-CN'], /插件设置/);
    assert.equal(reply.result.message, reply.result.messages.en);
    assert.equal(fs.existsSync(w.log), false, 'no bridge was started for it');
  });

  test('a settings file that cannot be read stops detection; saving the settings is the way out', when, async (t) => {
    const w = world(t);
    fs.writeFileSync(launch.configFilePath(w.env), '{ broken');
    const worker = startWorker(w);
    for (const [id, method] of [['d1', 'detect'], ['m1', 'discover']]) {
      const reply = await ask(worker, id, method);
      assert.equal(reply.result.available, false, method);
      assert.equal(reply.result.reason, 'config-invalid', method);
      assert.match(reply.result.messages.en, /settings file could not be read/);
      assert.match(reply.result.messages['zh-CN'], /插件设置文件无法读取/);
    }
    assert.equal(fs.readFileSync(launch.configFilePath(w.env), 'utf8'), '{ broken', 'nothing rewrites the file on its own');
    assert.equal(fs.existsSync(w.log), false, 'and no bridge is started on a guess');
    // The message tells the user to open the plugin settings and save them again.
    const saved = await ask(worker, 'c1', 'setConfig', { zcodePath: w.app.cli, nodePath: process.execPath });
    assert.equal(saved.result.ok, true);
    assert.equal(saved.result.detection.available, true);
    assert.deepEqual(launch.readConfig(w.env), { kind: 'ok', zcodePath: w.app.cli, nodePath: process.execPath, locale: null });
    assert.equal((await ask(worker, 'd2', 'detect')).result.available, true);
  });

  test('keeps the language of the page for the bridge: Chinese, or English for anything else', when, async (t) => {
    const w = world(t);
    const worker = startWorker(w);
    // The logic page (main.js) hands over its own two languages; anything else still gets an answer.
    for (const [given, kept] of [['zh-CN', 'zh-CN'], ['en', 'en'], ['ja', 'en'], ['ko', 'en'], ['fr', 'en']]) {
      await ask(worker, `d-${given}`, 'detect', { locale: given });
      assert.equal(launch.readConfig(w.env).locale, kept, given);
    }
  });
});

describe('the model listing', () => {
  test('reads models and modes without a prompt, and leaves nothing of its session behind', when, async (t) => {
    const w = world(t);
    const worker = startWorker(w);
    const reply = await ask(worker, 'm1', 'discover');
    assert.equal(reply.result.ok, true);
    assert.deepEqual(reply.result.models, [
      {
        id: 'account:plan\\Model-One',
        name: 'Model-One',
        description: 'The Model-One model',
        group: 'Plan account',
        efforts: ['low', 'high', 'max'],
        defaultEffort: 'high',
      },
      {
        id: 'account:plan\\Model-Two',
        name: 'Model-Two',
        description: 'The Model-Two model',
        group: 'Plan', // no group of its own: the account it belongs to
        efforts: ['high', 'max'], // "turbo" is not a reasoning level Cindy knows
        defaultEffort: 'max',
      },
    ]);
    assert.deepEqual(reply.result.modes, ['default', 'acceptEdits', 'plan']);
    assert.equal(reply.result.defaultMode, 'default');
    assert.equal(reply.result.agentVersion, '0.0.0');
    assert.equal(reply.result.appVersion, w.app.version);
    assert.deepEqual(reply.result.warnings, []);

    // What the bridge was started with, and what it was asked.
    const log = entries(w);
    assert.deepEqual(log.filter((entry) => entry.started).length, 1, 'one bridge for the listing');
    const started = log.find((entry) => entry.started).started;
    assert.equal(started.script, path.join(w.plugin, 'adapter', 'dist', 'zcode-acp-server.mjs'));
    assert.deepEqual(started.execArgv, [], 'the runtime is started with the bridge and nothing else');
    assert.equal(started.cwd, w.probeDir, 'the session belongs to a scratch folder, not to any project');
    assert.equal(started.env.ZCODE_BIN, w.app.cli);
    assert.equal(started.env.ZCODE_NODE, process.execPath);
    assert.equal(started.env.ZCODE_ACP_MODE, 'build');
    assert.equal(started.env.ZCODE_HOME, w.state);
    assert.equal('ELECTRON_RUN_AS_NODE' in started.env, false);
    assert.deepEqual(asked(w), ['initialize', 'session/new', 'session/set_config_option']);
    assert.deepEqual(log.find((entry) => entry.method === 'session/new').params, { cwd: w.probeDir, mcpServers: [] });
    // The reasoning levels are published for the current model only, so every other one is selected once.
    assert.deepEqual(log.filter((entry) => entry.method === 'session/set_config_option').map((entry) => entry.params), [
      { sessionId: 'stub-session-1', configId: 'model', value: 'account:plan\\Model-Two' },
    ]);

    // What the listing left in ZCode's data is gone again, and nothing else there is.
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(w.aliases, 'utf8'))), ['someone-elses-session']);
    if (DatabaseSync) {
      const db = new DatabaseSync(path.join(w.state, 'v2', 'tasks-index.sqlite'));
      try {
        assert.deepEqual(db.prepare('SELECT task_id FROM tasks ORDER BY task_id').all().map((row) => row.task_id), ['other-task', 'registered-task']);
      } finally {
        db.close();
      }
    }
    assert.equal(log.some((entry) => entry.closed), true, 'the bridge was let go');
    assert.equal(alive(started.pid), false, 'and is gone');
  });

  test('lists once however many callers ask at the same time', when, async (t) => {
    const w = world(t);
    const worker = startWorker(w);
    worker.send({ jsonrpc: '2.0', id: 'a', method: 'discover' });
    worker.send({ jsonrpc: '2.0', id: 'b', method: 'discover' });
    const first = await worker.until((message) => message.id === 'a', 60_000);
    const second = await worker.until((message) => message.id === 'b', 60_000);
    assert.equal(first.result.ok, true);
    assert.equal(second.result.ok, true);
    assert.deepEqual(second.result.models, first.result.models);
    assert.deepEqual(asked(w), ['initialize', 'session/new', 'session/set_config_option']);
    assert.equal(entries(w).filter((entry) => entry.started).length, 1);
  });

  test('a model whose reasoning levels cannot be read is listed without them, and it is said', when, async (t) => {
    const w = world(t);
    const worker = startWorker(w, { STUB_BRIDGE_FAIL_SWITCH: '1' });
    const reply = await ask(worker, 'm1', 'discover');
    assert.equal(reply.result.ok, true);
    assert.deepEqual(reply.result.models.map((model) => [model.name, model.efforts]), [['Model-One', ['low', 'high', 'max']], ['Model-Two', undefined]]);
    assert.deepEqual(reply.result.warnings, ['Model-Two: The account does not offer this model right now.']);
  });

  test('an account without any model is said so, in both languages', when, async (t) => {
    const w = world(t);
    const worker = startWorker(w, { STUB_BRIDGE_MODELS: 'none' });
    const reply = await ask(worker, 'm1', 'discover');
    assert.equal(reply.result.ok, false);
    assert.equal(reply.result.reason, 'no-models');
    assert.match(reply.result.messages.en, /no model/);
    assert.match(reply.result.messages['zh-CN'], /没有可用模型/);
    assert.equal(reply.result.message, reply.result.messages.en);
    assert.equal(asked(w).includes('session/prompt'), false);
  });

  test('a bridge that cannot help is reported, not thrown', when, async (t) => {
    const w = world(t);
    fs.writeFileSync(path.join(w.plugin, 'adapter', 'dist', 'zcode-acp-server.mjs'), "process.stderr.write('stub: no backend today\\n'); process.exit(1);\n");
    const worker = startWorker(w);
    const reply = await ask(worker, 'm1', 'discover');
    assert.equal(reply.result.ok, false);
    assert.equal(reply.result.reason, 'probe-failed');
    assert.match(reply.result.message, /bridge exited/);
    assert.equal(typeof reply.result.detail, 'string');
    // The worker is still there for the next request.
    assert.equal((await ask(worker, 'd1', 'detect')).result.available, true);
  });
});

describe('saving settings', () => {
  test('saves a path only when it works, and names the field that does not', when, async (t) => {
    const w = world(t);
    const worker = startWorker(w);
    assert.deepEqual((await ask(worker, 'c1', 'setConfig', { zcodePath: 'relative/path' })).result, { ok: false, error: 'not-absolute' });
    assert.deepEqual((await ask(worker, 'c2', 'setConfig', { zcodePath: path.join(w.box.dir, 'missing', 'zcode.cjs') })).result, { ok: false, error: 'not-found', field: 'zcodePath' });
    const notRuntime = path.join(w.box.dir, 'not-a-runtime.txt');
    fs.writeFileSync(notRuntime, 'this is not a program');
    assert.deepEqual((await ask(worker, 'c3', 'setConfig', { nodePath: notRuntime })).result, { ok: false, error: 'not-runnable', field: 'nodePath' });
    assert.deepEqual((await ask(worker, 'c4', 'setConfig', { nodePath: path.join(w.box.dir, 'gone', 'node.exe') })).result, { ok: false, error: 'not-found', field: 'nodePath' });
    assert.equal(launch.readConfig(w.env).zcodePath, w.app.cli, 'nothing of that was saved');

    // A folder that holds the CLI is accepted as it is, and used from then on.
    const moved = path.join(w.box.dir, 'Elsewhere');
    fs.mkdirSync(path.join(moved, 'resources', 'glm'), { recursive: true });
    fs.writeFileSync(path.join(moved, 'resources', 'glm', 'zcode.cjs'), '// the CLI\n');
    fs.writeFileSync(path.join(moved, 'resources', 'app.asar'), asar({ 'package.json': '{"name":"zcode-desktop","version":"7.7.7"}' }));
    const saved = await ask(worker, 'c5', 'setConfig', { zcodePath: moved, nodePath: process.execPath });
    assert.equal(saved.result.ok, true);
    assert.deepEqual(launch.readConfig(w.env), { kind: 'ok', zcodePath: moved, nodePath: process.execPath, locale: 'en' });
    assert.deepEqual(saved.result.detection, {
      available: true,
      version: '7.7.7',
      path: path.join(moved, 'resources', 'glm', 'zcode.cjs'),
      runtime: { path: process.execPath, kind: 'node', version: process.versions.node },
      configuredZcodePath: moved,
      configuredNodePath: process.execPath,
      bridgeVersion: '0.0.0-stub',
    });
  });

  test('empty paths hand detection back to the computer', when, async (t) => {
    const w = world(t);
    const onPath = installOnPath(w);
    const worker = startWorker(w);
    const saved = await ask(worker, 'c1', 'setConfig', { zcodePath: '', nodePath: '' });
    assert.equal(saved.result.ok, true);
    assert.deepEqual(launch.readConfig(w.env), { kind: 'ok', zcodePath: null, nodePath: null, locale: 'en' });
    const found = saved.result.detection;
    assert.equal(found.available, true);
    assert.equal(found.configuredZcodePath, '');
    assert.equal(found.configuredNodePath, '');
    assert.equal(found.path, onPath.cli);
    assert.equal(found.runtime.path, onPath.node);
    assert.equal(found.runtime.kind, 'node');
  });
});

describe('the protocol of the worker', () => {
  test('answers what it knows, ignores the rest, and leaves when its input closes', when, async (t) => {
    const w = world(t);
    const worker = startWorker(w);
    worker.write('this is not json\n\n   \n');
    worker.send({ jsonrpc: '2.0', method: 'detect' }); // a notification: nothing to answer
    worker.send({ jsonrpc: '2.0', id: 'n1', method: 'fly', params: {} });
    assert.deepEqual(await worker.next(), { jsonrpc: '2.0', id: 'n1', error: { code: -32601, message: 'Method not found: fly' } });
    assert.equal((await ask(worker, 'n2', 'detect', 'not an object')).result.available, true);
    worker.endInput();
    assert.deepEqual(await worker.finished(15_000), { code: 0, signal: null });
  });
});
