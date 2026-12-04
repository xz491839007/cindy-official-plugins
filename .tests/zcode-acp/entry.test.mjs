// Run: node --test .tests/zcode-acp/entry.test.mjs
//
// Why: zcode-acp.js is what Cindy starts for every task that runs with the ZCode engine. It is
// the one place where Cindy's traffic meets ZCode's, so:
//   - a task whose files are on another computer is refused before anything starts;
//   - without a usable ZCode it says why and exits, instead of hanging;
//   - everything Cindy and the bridge say to each other gets through, with the three rewrites of
//     zcode-relay.js (mode ids, the folder of the session, Cindy's briefing behind the request)
//     and nothing else changed;
//   - however the entry ends, the bridge does not outlive it, and Cindy keeps the last of what
//     the bridge said.
// The bridge is the stub (stub-bridge.mjs), copied into a scratch copy of the plugin; the tests
// play Cindy. No ZCode is started and no prompt reaches a model.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fakeZcode, isWin, load, needsRuntime, Peer, pluginCopy, sandbox, sandboxEnv, sleep } from './helpers.mjs';

const launch = load('zcode-launch.js');
const when = { timeout: 120_000, skip: needsRuntime };
/** The folder of a task as Cindy writes it, and as this computer spells it. */
const cindyFolder = process.platform === 'win32' ? 'D:/work/project/../zcode' : '/tmp/work/project/../zcode';
const nativeFolder = process.platform === 'win32' ? 'D:\\work\\zcode' : '/tmp/work/zcode';
const SESSION = 'stub-session-1';

function world(t) {
  const box = sandbox(t);
  const env = sandboxEnv(box);
  const app = fakeZcode(box);
  const plugin = pluginCopy(box);
  const log = path.join(box.dir, 'bridge.log');
  launch.writeConfig({ zcodePath: app.cli, nodePath: process.execPath, locale: 'en' }, env);
  return { box, env, app, plugin, log };
}

function startEntry(w, args = []) {
  const entry = Peer.start(process.execPath, [path.join(w.plugin, 'zcode-acp.js'), ...args], { cwd: w.box.dir, env: { ...w.env, STUB_BRIDGE_LOG: w.log } });
  w.box.onRemoval(() => entry.close());
  return entry;
}

const entries = (w) => (fs.existsSync(w.log) ? fs.readFileSync(w.log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const asked = (w) => entries(w).filter((entry) => entry.method);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (alive(pid) && Date.now() < deadline) await sleep(50);
  return !alive(pid);
};
const CAPABILITIES = { fs: { readTextFile: false, writeTextFile: false }, terminal: false, subagents: {}, elicitation: { form: {} } };
/** What Cindy does first with an engine. */
async function handshake(entry) {
  entry.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: CAPABILITIES, clientInfo: { name: 'cindy', version: '0.0.0' } } });
  return entry.until((message) => message.id === 1, 20_000);
}

describe('what the entry refuses or cannot do', () => {
  test('a task whose files are on another computer is refused before anything starts', async (t) => {
    const w = world(t);
    fs.rmSync(w.app.cli);
    const entry = startEntry(w, ['--cindy-remote-workspace']);
    const exit = await entry.finished(15_000);
    assert.equal(exit.code, 78);
    assert.match(entry.stderr, /runs tasks on this computer only/);
    assert.match(entry.stderr, /another computer/);
    assert.equal(fs.existsSync(w.log), false, 'no bridge was started');
  });

  test('a login kept in a separate account directory is refused the same way', async (t) => {
    for (const args of [['--cindy-account-dir', path.join('C:', 'elsewhere')], ['--cindy-account-dir=C:\\elsewhere']]) {
      const w = world(t);
      const entry = startEntry(w, args);
      const exit = await entry.finished(15_000);
      assert.equal(exit.code, 78, args.join(' '));
      assert.match(entry.stderr, /account directory/);
      assert.equal(fs.existsSync(w.log), false);
    }
  });

  test('without a usable ZCode it says why, in the language of the settings, and exits', async (t) => {
    const w = world(t);
    fs.rmSync(w.app.cli);
    let entry = startEntry(w);
    let exit = await entry.finished(15_000);
    assert.equal(exit.code, 127);
    assert.match(entry.stderr, /The path set in the plugin settings was not found or cannot run/);
    assert.equal(fs.existsSync(w.log), false, 'no bridge was started');

    launch.writeConfig({ zcodePath: w.app.cli, nodePath: process.execPath, locale: 'zh-CN' }, w.env);
    entry = startEntry(w);
    exit = await entry.finished(15_000);
    assert.equal(exit.code, 127);
    assert.match(entry.stderr, /插件设置里填写的路径不存在或无法运行/);

    // The language is a setting too, and lives in the file that cannot be read: this one is English.
    fs.writeFileSync(launch.configFilePath(w.env), '{ broken');
    entry = startEntry(w);
    exit = await entry.finished(15_000);
    assert.equal(exit.code, 127);
    assert.match(entry.stderr, /The plugin settings file could not be read/);
  });

  test('without any ZCode on the computer it says so', { skip: isWin ? 'the registry of this Windows machine holds a real ZCode' : false }, async (t) => {
    const w = world(t);
    fs.rmSync(launch.configFilePath(w.env));
    const entry = startEntry(w);
    const exit = await entry.finished(15_000);
    assert.equal(exit.code, 127);
    assert.match(entry.stderr, /ZCode was not found on this computer/);
  });
});

describe('the relay between Cindy and the bridge', () => {
  test('starts the bridge on the configured runtime, with the plugin\'s environment for it', when, async (t) => {
    const w = world(t);
    const entry = startEntry(w);
    assert.equal((await handshake(entry)).result.agentInfo.name, 'stub-bridge');
    const started = entries(w).find((entry_) => entry_.started).started;
    assert.equal(started.script, path.join(w.plugin, 'adapter', 'dist', 'zcode-acp-server.mjs'));
    assert.deepEqual(started.execArgv, [], 'the runtime is started with the bridge and nothing else');
    assert.equal(started.cwd, w.box.dir, 'it works where the task works');
    assert.equal(started.env.ZCODE_BIN, w.app.cli);
    assert.equal(started.env.ZCODE_NODE, process.execPath);
    assert.equal(started.env.ZCODE_ACP_RUNTIME, 'node');
    assert.equal(started.env.ZCODE_ACP_MODE, 'build', 'in the mode that asks before it changes files');
    assert.equal(started.env.ZCODE_HOME, w.env.ZCODE_HOME);
    assert.equal('ELECTRON_RUN_AS_NODE' in started.env, false);
  });

  test('carries ACP both ways with the three rewrites, and changes nothing else', when, async (t) => {
    const w = world(t);
    const entry = startEntry(w);
    await handshake(entry);

    // 1. The folder of the session reaches ZCode as this computer spells it, which is a change
    //    only on Windows; elsewhere it is passed on exactly as Cindy wrote it.
    entry.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: cindyFolder, mcpServers: [] } });
    const created = await entry.until((message) => message.id === 2, 20_000);
    assert.equal(created.result.sessionId, SESSION);
    assert.deepEqual(asked(w).find((item) => item.method === 'session/new').params, { cwd: isWin ? nativeFolder : cindyFolder, mcpServers: [] });

    // 2. Working modes: ZCode's ids become Cindy's on the way here …
    const mode = created.result.configOptions.find((option) => option.category === 'mode');
    assert.equal(mode.currentValue, 'default');
    assert.deepEqual(mode.options.map((option) => [option.value, option.name]), [['default', 'Build'], ['acceptEdits', 'Edit'], ['plan', 'Plan']]);
    // … and Cindy's become ZCode's on the way back.
    entry.send({ jsonrpc: '2.0', id: 3, method: 'session/set_mode', params: { sessionId: SESSION, modeId: 'acceptEdits' } });
    await entry.until((message) => message.id === 3, 20_000);
    entry.send({ jsonrpc: '2.0', id: 4, method: 'session/set_config_option', params: { sessionId: SESSION, configId: 'mode', value: 'default' } });
    await entry.until((message) => message.id === 4, 20_000);
    entry.send({ jsonrpc: '2.0', id: 5, method: 'session/set_config_option', params: { sessionId: SESSION, configId: 'thought', value: 'low' } });
    await entry.until((message) => message.id === 5, 20_000);
    assert.deepEqual(asked(w).filter((item) => item.method !== 'session/new' && item.method !== 'initialize').map((item) => item.params), [
      { sessionId: SESSION, modeId: 'edit' },
      { sessionId: SESSION, configId: 'mode', value: 'build' },
      { sessionId: SESSION, configId: 'thought', value: 'low' }, // not a working mode: not renamed
    ]);

    entry.send({ jsonrpc: '2.0', id: 6, method: 'test/notify', params: { sessionId: SESSION, update: { sessionUpdate: 'current_mode_update', currentModeId: 'edit' } } });
    const update = await entry.until((message) => message.method === 'session/update', 20_000);
    assert.equal(update.params.update.currentModeId, 'acceptEdits');

    // 3. Cindy's briefing goes behind the request in the first message of the task.
    const briefing = { type: 'text', text: '# Maker Memory\n\n…memory rules, plugin roster, skills…' };
    const request = { type: 'text', text: '修复会话标题不对的问题' };
    entry.send({ jsonrpc: '2.0', id: 7, method: 'session/prompt', params: { sessionId: SESSION, prompt: [briefing, request] } });
    await entry.until((message) => message.id === 7, 20_000);
    const first = asked(w).filter((item) => item.method === 'session/prompt')[0].params.prompt;
    assert.deepEqual(first, [request, briefing]);
    entry.send({ jsonrpc: '2.0', id: 8, method: 'session/prompt', params: { sessionId: SESSION, prompt: [briefing, request] } });
    await entry.until((message) => message.id === 8, 20_000);
    const second = asked(w).filter((item) => item.method === 'session/prompt')[1].params.prompt;
    assert.deepEqual(second, [briefing, request], 'a later message is passed on as it came');

    // 4. Nothing else is touched, down to the bytes.
    const line = `${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'test/raw', params: { text: '汉字 "quoted" \\ é \n\t tab' } })}\r\n`;
    entry.write(line);
    const echoed = await entry.until((message) => message.id === 9, 20_000);
    assert.equal(echoed.result.line, line.trimEnd(), 'the line reached the bridge as it was written');
    const fromBridge = `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '汉字 é — \\"q\\" \\\\' } } } })}\r\n`;
    let raw = '';
    entry.child.stdout.on('data', (chunk) => { raw += chunk; });
    entry.send({ jsonrpc: '2.0', id: 10, method: 'test/emit', params: { line: fromBridge } });
    await entry.until((message) => message.id === 10, 20_000);
    assert.equal(raw.includes(fromBridge), true, 'a message with nothing to rewrite keeps its bytes and its line ending');
  });

  test('a question of the bridge reaches Cindy and is answered only by Cindy', when, async (t) => {
    const w = world(t);
    const entry = startEntry(w);
    await handshake(entry);
    entry.send({ jsonrpc: '2.0', id: 21, method: 'test/ask-client' });
    const question = await entry.until((message) => message.method === 'session/request_permission', 20_000);
    assert.equal(question.id, 9001);
    assert.deepEqual(question.params.options, [{ optionId: 'allow', name: 'Allow' }]);
    entry.send({ jsonrpc: '2.0', id: question.id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
    const answer = await entry.until((message) => message.id === 21, 20_000);
    assert.equal(answer.result.answer.result.outcome.optionId, 'allow', 'the entry added nothing and changed nothing');
  });
});

describe('how the entry ends', () => {
  test('when the bridge exits by itself, Cindy keeps the rest and the entry exits with the same code', when, async (t) => {
    const w = world(t);
    const entry = startEntry(w);
    await handshake(entry);
    entry.send({ jsonrpc: '2.0', id: 30, method: 'test/exit', params: { code: 3, lastWords: 'the last thing the bridge said' } });
    const last = await entry.until((message) => message.method === 'session/update', 20_000);
    assert.equal(last.params.update.content.text, 'the last thing the bridge said');
    const exit = await entry.finished(15_000);
    assert.equal(exit.code, 3);
  });

  test('when Cindy closes its side, the entry and the bridge end', when, async (t) => {
    const w = world(t);
    const entry = startEntry(w);
    await handshake(entry);
    const pid = entries(w).find((item) => item.started).pid;
    entry.endInput();
    const exit = await entry.finished(15_000);
    assert.deepEqual(exit, { code: 0, signal: null });
    assert.equal(await gone(pid), true, 'the bridge left with the entry');
  });

  test('when the entry is killed without a chance to clean up, the bridge still does not survive it', when, async (t) => {
    const w = world(t);
    const entry = startEntry(w);
    await handshake(entry);
    const pid = entries(w).find((item) => item.started).pid;
    entry.child.kill(isWin ? 'SIGKILL' : 'SIGTERM');
    await entry.finished(15_000);
    assert.equal(await gone(pid), true);
  });
});
