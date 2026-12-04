// Run: node --test .tests/zcode-acp/launch.test.mjs
//
// Why: the engine runs on what it finds on this computer — the CLI bundled with the ZCode desktop
// app, a Node.js that can run the bridge, and two paths the user may set in the plugin's settings.
// A wrong answer here starts the wrong program or reports the wrong reason for not starting, so:
//   - the settings file is read strictly, and a file that cannot be read stops detection instead
//     of silently switching to something else;
//   - a path from the settings is used as it is and is never replaced by auto-detection when it
//     stops working;
//   - a runtime has to prove it can run the bridge before it is used;
//   - nothing of a real installation is needed: every test has its own fake app and settings.
// Tests that start a runtime are skipped on a Node.js older than 22, where the plugin itself
// falls back to the runtime built into the ZCode app.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  asar, configPath, fakeZcode, isWin, load, needsRuntime, pluginCopy, pluginFiles, root, sameProgram,
  sandbox, sandboxEnv, withHome, writeSettings,
} from './helpers.mjs';

const launch = load('zcode-launch.js');
const noZcodeAnywhere = isWin ? 'the registry and the standard folders of this Windows machine may hold a real ZCode' : false;
const REASONS = ['bridge-missing', 'config-invalid', 'custom-path-unavailable', 'not-installed', 'runtime-missing'];

/** A sandbox with its own settings folder and a fake ZCode app. */
function setting(t) {
  const box = sandbox(t);
  const env = sandboxEnv(box);
  const app = fakeZcode(box);
  return { box, env, app };
}

describe('the settings file', () => {
  test('no file yet means everything is detected automatically', (t) => {
    const { env } = setting(t);
    assert.deepEqual(launch.readConfig(env), { kind: 'none', zcodePath: null, nodePath: null, locale: null });
    assert.equal(fs.existsSync(configPath(env)), false, 'nothing is written by reading');
  });

  test('saved settings are read back exactly', (t) => {
    const { env, app } = setting(t);
    const saved = launch.writeConfig({ zcodePath: app.cli, nodePath: process.execPath, locale: 'zh-CN' }, env);
    assert.equal(saved.ok, true);
    assert.deepEqual(launch.readConfig(env), { kind: 'ok', zcodePath: app.cli, nodePath: process.execPath, locale: 'zh-CN' });
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath(env), 'utf8')), { zcodePath: app.cli, nodePath: process.execPath, locale: 'zh-CN' });
    assert.deepEqual(fs.readdirSync(path.dirname(configPath(env))), ['config.json'], 'the save leaves no temporary file behind');
  });

  test('an empty path means auto-detect', (t) => {
    const { env } = setting(t);
    assert.equal(launch.writeConfig({ zcodePath: '', nodePath: '' }, env).ok, true);
    assert.deepEqual(launch.readConfig(env), { kind: 'ok', zcodePath: null, nodePath: null, locale: null });
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath(env), 'utf8')), { zcodePath: '', nodePath: '' });
    assert.equal(launch.writeConfig({}, env).ok, true);
    assert.equal(launch.readConfig(env).kind, 'ok');
  });

  test('a file that cannot be read is reported, and never repaired behind the user\'s back', (t) => {
    const { env } = setting(t);
    const file = configPath(env);
    const broken = [
      '{ not json',
      '[]',
      '"text"',
      JSON.stringify({ zcodePath: 'relative/path' }),
      JSON.stringify({ nodePath: 42 }),
      JSON.stringify({ zcodePath: { nested: 'not a path' } }),
      'x'.repeat(16 * 1024 + 1),
    ];
    for (const text of broken) {
      writeSettings(env, text);
      assert.equal(launch.readConfig(env).kind, 'invalid', text.slice(0, 40));
      assert.equal(launch.saveLocale('en', env).kind, 'invalid', 'a save does not overwrite it');
      assert.equal(fs.readFileSync(file, 'utf8'), text, 'the file is left as it was');
      assert.equal(launch.findZcode(launch.readConfig(env), env).reason, 'config-invalid', 'nothing is detected in its place');
    }
    fs.rmSync(file);
    fs.mkdirSync(file); // a folder where the file should be
    assert.equal(launch.readConfig(env).kind, 'invalid');
  });

  test('what cannot be saved is not saved', (t) => {
    const { env, app } = setting(t);
    for (const input of [{ zcodePath: 'relative' }, { nodePath: 42 }, { zcodePath: null, nodePath: 'bin/node' }, { zcodePath: 'a\u0000b' }]) {
      assert.equal(launch.writeConfig(input, env).ok, false, JSON.stringify(input));
    }
    assert.equal(launch.writeConfig({ zcodePath: 'relative' }, env).error, 'not-absolute');
    assert.equal(fs.existsSync(configPath(env)), false, 'nothing was written');
    // Something stands where the settings folder has to be.
    const file = configPath(env);
    fs.writeFileSync(path.dirname(file), '');
    assert.deepEqual(launch.writeConfig({ zcodePath: app.cli }, env), { ok: false, error: 'write-failed' });
    assert.equal(fs.statSync(path.dirname(file)).isFile(), true, 'what was in the way is left alone');
    fs.rmSync(path.dirname(file));
    assert.equal(launch.writeConfig({ zcodePath: app.cli }, env).ok, true, 'and saving works again once it is gone');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['config.json']);
  });
});

describe('where the settings live', () => {
  test('per user and per machine, in the folder the system names for them', (t) => {
    const box = sandbox(t);
    const env = sandboxEnv(box);
    withHome(t, env.HOME);
    const file = launch.configFilePath(env);
    assert.equal(file, path.join(isWin ? env.LOCALAPPDATA : env.XDG_CONFIG_HOME, 'cindy-zcode-acp', 'config.json'));
    // Without that folder: the home folder of the account.
    const fallback = launch.configFilePath(isWin ? { ...env, LOCALAPPDATA: 'relative' } : { HOME: env.HOME });
    assert.equal(fallback, path.join(env.HOME, ...(isWin ? ['AppData', 'Local'] : ['.config']), 'cindy-zcode-acp', 'config.json'));
    assert.equal(launch.configFilePath(isWin ? { LOCALAPPDATA: path.join(box.dir, 'elsewhere') } : { XDG_CONFIG_HOME: path.join(box.dir, 'elsewhere') }),
      path.join(box.dir, 'elsewhere', 'cindy-zcode-acp', 'config.json'));
  });

  test('the language of the last page visit is remembered with the paths', (t) => {
    const { env, app } = setting(t);
    launch.writeConfig({ zcodePath: app.cli, nodePath: null, locale: 'zh-CN' }, env);
    assert.equal(launch.readConfig(env).locale, 'zh-CN');
    assert.equal(launch.saveLocale('en', env).locale, 'en');
    assert.deepEqual(launch.readConfig(env), { kind: 'ok', zcodePath: app.cli, nodePath: null, locale: 'en' }, 'the paths survive the save');
    for (const nothing of [undefined, null, '']) assert.equal(launch.saveLocale(nothing, env).locale, 'en', 'nothing is not a language');
    assert.equal(launch.saveLocale('en', env).locale, 'en');
  });
});

describe('a path typed in the settings', () => {
  test('is cleaned up: trimmed, unquoted, with ~ expanded', (t) => {
    const { env, app } = setting(t);
    withHome(t, env.HOME);
    assert.deepEqual(launch.cleanPathInput(`  "${app.cli}"  `), { ok: true, path: app.cli });
    assert.deepEqual(launch.cleanPathInput(`'${app.cli}'`), { ok: true, path: app.cli });
    // As the address bar of a file manager hands a path over: with a separator at the end.
    assert.deepEqual(launch.cleanPathInput(app.install + path.sep), { ok: true, path: app.install });
    assert.deepEqual(launch.cleanPathInput(app.cli + path.sep), { ok: true, path: app.cli });
    assert.deepEqual(launch.cleanPathInput(path.parse(app.cli).root), { ok: true, path: path.parse(app.cli).root }, 'a drive or share on its own keeps its separator');
    assert.deepEqual(launch.cleanPathInput('~'), { ok: true, path: env.HOME });
    assert.deepEqual(launch.cleanPathInput(path.join('~', 'ZCode', 'resources', '..', 'resources')), { ok: true, path: path.join(env.HOME, 'ZCode', 'resources') });
    if (isWin) assert.deepEqual(launch.cleanPathInput('~\\ZCode'), { ok: true, path: path.join(env.HOME, 'ZCode') });
    assert.deepEqual(launch.cleanPathInput(undefined), { ok: true, path: null });
    assert.deepEqual(launch.cleanPathInput(null), { ok: true, path: null });
    for (const empty of ['', '   ', '""']) assert.deepEqual(launch.cleanPathInput(empty), { ok: true, path: null });
  });

  test('has to be a complete path', (t) => {
    const { app } = setting(t);
    const rejected = ['zcode.cjs', 'bin/zcode', path.join('..', 'zcode'), 'C:zcode', 'a\u0000b', 'a\u001fb', 'a\u007fb', 'x'.repeat(1025), 42, {}, true];
    for (const value of rejected) assert.deepEqual(launch.cleanPathInput(value), { ok: false, error: 'not-absolute' }, String(value));
    assert.deepEqual(launch.cleanPathInput(app.cli), { ok: true, path: app.cli });
    if (isWin) {
      // Without a drive: relative to the current drive, so not complete.
      assert.deepEqual(launch.cleanPathInput(path.sep + path.join('ZCode', 'zcode.cjs')), { ok: false, error: 'not-absolute' });
      assert.equal(launch.cleanPathInput('\\\\server\\share\\ZCode\\zcode.cjs').ok, true, 'a network share is a complete path');
    } else {
      assert.deepEqual(launch.cleanPathInput(path.sep + path.join('opt', 'ZCode', 'zcode.cjs')), { ok: true, path: path.join(path.sep, 'opt', 'ZCode', 'zcode.cjs') });
    }
  });
});

describe('finding ZCode', () => {
  test('automatically: the CLI bundled with the desktop app', (t) => {
    const box = sandbox(t);
    const env = sandboxEnv(box);
    const app = fakeZcode(box);
    let expected;
    if (isWin) {
      // A per-user install, where the ZCode installer puts the app for the current account.
      expected = path.join(env.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs');
      fs.mkdirSync(path.dirname(expected), { recursive: true });
      fs.copyFileSync(app.cli, expected);
      env.ProgramFiles = box.folder('Program Files'); // nowhere else on this machine
    } else {
      // A CLI install: a JavaScript entry on PATH.
      expected = path.join(env.PATH, 'zcode.cjs');
      fs.copyFileSync(app.cli, expected);
    }
    assert.deepEqual(launch.findZcode({ kind: 'none' }, env), { ok: true, path: expected, configured: false });
    if (!isWin) {
      // A `zcode` that is not a JavaScript entry is skipped: on Linux that is the desktop app,
      // and starting it would open its window.
      fs.rmSync(expected);
      fs.writeFileSync(path.join(env.PATH, 'zcode'), '#!/bin/sh\nexec zcode-bin "$@"\n');
      assert.equal(launch.findZcode({ kind: 'none' }, env).reason, 'not-installed');
    }
  });

  test('there is none: that is the reason given', { skip: noZcodeAnywhere }, (t) => {
    const { env } = setting(t);
    assert.deepEqual(launch.findZcode({ kind: 'none' }, env), { ok: false, reason: 'not-installed' });
  });

  test('from the settings: the file, or any of the folders around it', (t) => {
    const { env, app } = setting(t);
    for (const value of [app.cli, path.join(app.resources, 'glm'), app.resources, app.install]) {
      assert.deepEqual(launch.findZcode({ kind: 'ok', zcodePath: value }, env), { ok: true, path: app.cli, configured: true }, value);
    }
  });

  test('from the settings: a path that does not work is reported, never replaced', (t) => {
    const { box, env, app } = setting(t);
    const spare = path.join(box.dir, 'spare.cjs');
    fs.copyFileSync(app.cli, spare);
    fs.rmSync(app.cli);
    const configured = { kind: 'ok', zcodePath: app.cli };
    assert.deepEqual(launch.findZcode(configured, env), { ok: false, reason: 'custom-path-unavailable', configuredPath: app.cli });
    // The same CLI is right there on PATH: auto-detection is not asked.
    fs.copyFileSync(spare, path.join(env.PATH, 'zcode.cjs'));
    assert.equal(launch.findZcode(configured, env).reason, 'custom-path-unavailable');
    assert.equal(launch.findZcode({ kind: 'ok', zcodePath: spare }, env).path, spare, 'a path that works is used as it is');
  });
});

describe('the runtime', () => {
  test('this Node.js can run the bridge', { skip: needsRuntime }, () => {
    assert.deepEqual(launch.checkRuntimePath(process.execPath), { path: process.execPath, electron: false, version: process.versions.node });
  });

  test('a file that cannot run it is not a runtime', (t) => {
    const box = sandbox(t);
    const env = sandboxEnv(box);
    const text = path.join(box.dir, 'node.txt');
    fs.writeFileSync(text, 'this is not a program');
    for (const value of [text, path.join(box.dir, 'gone', 'node.exe'), 42, box.dir, undefined]) assert.equal(launch.checkRuntimePath(value, env), null, String(value));
    assert.equal(launch.findRuntime({ kind: 'ok', nodePath: text }, { ok: true, path: 'somewhere' }, env).reason, 'custom-path-unavailable');
  });

  test('is looked for on PATH when nothing is configured', { skip: needsRuntime }, (t) => {
    const box = sandbox(t);
    const env = sandboxEnv(box);
    const onPath = path.join(env.PATH, isWin ? 'node.exe' : 'node');
    sameProgram(process.execPath, onPath);
    const found = launch.findRuntime({ kind: 'none' }, { ok: false }, env);
    assert.equal(found.ok, true);
    assert.equal(found.path, onPath);
    assert.equal(found.electron, false);
    assert.equal(found.version, process.versions.node);
    // What the settings name is used first, whatever else is around.
    const chosen = path.join(box.dir, 'chosen-runtime.bin');
    sameProgram(process.execPath, chosen);
    const configured = launch.findRuntime({ kind: 'ok', nodePath: chosen }, { ok: false }, env);
    assert.equal(configured.ok, true);
    assert.equal(configured.path, chosen);
    assert.equal(configured.version, process.versions.node);
    assert.equal(configured.configured, true);
  });

  test('has to run the bridge\'s check, not just print a version', { skip: isWin ? 'a shell script cannot stand in for a program on Windows' : needsRuntime }, (t) => {
    const box = sandbox(t);
    const env = sandboxEnv(box);
    const script = (body) => {
      const file = path.join(box.dir, 'runtime.sh');
      fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
      fs.chmodSync(file, 0o755);
      return file;
    };
    assert.equal(launch.checkRuntimePath(script('printf 20.0.0'), env), null, 'Node.js 20 cannot run the bridge');
    assert.equal(launch.checkRuntimePath(script('printf "not a version"'), env), null);
    assert.equal(launch.checkRuntimePath(script('exit 3'), env), null);
    // The check is a program in its own right: a launcher that hands everything to this Node.js passes it.
    const wrapper = script(`exec "${process.execPath}" "$@"`);
    assert.deepEqual(launch.checkRuntimePath(wrapper, env), { path: wrapper, electron: true, version: process.versions.node });
  });
});

describe('what an engine process needs', () => {
  test('is found from the settings, the plugin and the app', { skip: needsRuntime }, (t) => {
    const box = sandbox(t);
    const env = sandboxEnv(box);
    const app = fakeZcode(box);
    launch.writeConfig({ zcodePath: app.cli, nodePath: process.execPath, locale: 'zh-CN' }, env);

    const resolved = launch.resolveLaunch(root, { env });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.zcodePath, app.cli);
    assert.equal(resolved.zcodeConfigured, true);
    assert.equal(resolved.bridge, path.join(root, 'adapter', 'dist', 'zcode-acp-server.mjs'));
    assert.equal(resolved.command, process.execPath);
    assert.deepEqual(resolved.args, [resolved.bridge], 'the runtime is started with the bridge and nothing else');
    assert.deepEqual(resolved.runtime, { path: process.execPath, electron: false, version: process.versions.node });
    assert.equal(resolved.runtimeConfigured, true);
    assert.equal(resolved.version, app.version);
    assert.equal(resolved.locale, 'zh-CN');
    assert.equal(resolved.config.kind, 'ok');

    // What the bridge and the ZCode CLI need to find each other.
    assert.equal(resolved.env.ZCODE_BIN, app.cli);
    assert.equal(resolved.env.ZCODE_NODE, process.execPath);
    assert.equal(resolved.env.ZCODE_ACP_RUNTIME, 'node');
    assert.equal(resolved.env.ZCODE_ACP_MODE, 'build', 'it starts in the mode that asks before it changes files');
    assert.equal(resolved.env.ZCODE_ACP_LANG, 'zh');
    assert.equal(resolved.env.NODE_PATH.split(path.delimiter)[0], path.join(root, 'adapter', 'vendor'));
    assert.equal('ELECTRON_RUN_AS_NODE' in resolved.env, false, 'a plain Node.js is started as such');
    assert.equal(resolved.env.PATH, env.PATH, 'the environment Cindy gave is passed on');
  });

  test('is not found when part of the bundled bridge is gone', { skip: needsRuntime }, (t) => {
    const box = sandbox(t);
    const env = sandboxEnv(box);
    const app = fakeZcode(box);
    launch.writeConfig({ zcodePath: app.cli, nodePath: process.execPath }, env);
    for (const missing of ['bridge', 'keyring']) {
      const resolved = launch.resolveLaunch(pluginCopy(box, { missing }), { env });
      assert.equal(resolved.ok, false, missing);
      assert.equal(resolved.reason, 'bridge-missing', missing);
      assert.equal(resolved.failed, 'bridge', missing);
    }
  });

  test('names what is missing, with what the settings said', (t) => {
    const box = sandbox(t);
    const env = sandboxEnv(box);
    const app = fakeZcode(box);
    const gone = path.join(app.resources, 'glm', 'zcode.cjs');
    fs.rmSync(gone);
    launch.writeConfig({ zcodePath: gone, nodePath: null }, env);
    const noZcode = launch.resolveLaunch(pluginFiles(box), { env });
    assert.equal(noZcode.ok, false);
    assert.equal(noZcode.reason, 'custom-path-unavailable');
    assert.equal(noZcode.failed, 'zcode');
    assert.equal(noZcode.zcodePath, gone);

    const text = path.join(box.dir, 'not-a-runtime.txt');
    fs.writeFileSync(text, 'not a program');
    fs.writeFileSync(gone, '// the CLI is back\n');
    launch.writeConfig({ zcodePath: app.cli, nodePath: text }, env);
    const noRuntime = launch.resolveLaunch(pluginFiles(box), { env });
    assert.equal(noRuntime.ok, false);
    assert.equal(noRuntime.reason, 'custom-path-unavailable');
    assert.equal(noRuntime.failed, 'runtime');
    assert.equal(noRuntime.zcodePath, app.cli);
    assert.equal(noRuntime.nodePath, text);

    writeSettings(env, '{ broken');
    const broken = launch.resolveLaunch(pluginFiles(box), { env });
    assert.equal(broken.ok, false);
    assert.equal(broken.reason, 'config-invalid');
  });

  test('the bridge answers in the remembered language', () => {
    const environment = (options) => launch.bridgeEnvironment(root, path.join('ZCode', 'zcode.cjs'), { path: 'node', electron: false }, {}, options);
    assert.equal(environment({ locale: 'zh-CN' }).ZCODE_ACP_LANG, 'zh');
    assert.equal(environment({ locale: 'zh-TW' }).ZCODE_ACP_LANG, 'zh');
    assert.equal(environment({ locale: 'en' }).ZCODE_ACP_LANG, 'en');
    assert.equal(environment({ locale: 'ja' }).ZCODE_ACP_LANG, 'en', 'the bridge has Chinese and English only');
    assert.equal('ZCODE_ACP_LANG' in environment({}), false);
  });

  test('the bridge never starts a remote-access hub, and a plain Node.js stays plain', () => {
    const runtime = { path: 'node', electron: false };
    const environment = launch.bridgeEnvironment(root, 'zcode.cjs', runtime, {
      ZCODE_ACP_HUB_PORT: '7777', ZCODE_ACP_REMOTE_TOKEN: 'x', ZCODE_ACP_MODE: 'yolo', NODE_PATH: path.join('elsewhere', 'modules'), MY_OWN: 'kept',
    }, {});
    for (const name of Object.keys(environment)) assert.equal(/^ZCODE_ACP_(REMOTE|HUB)/.test(name), false, `${name} would open the bridge's remote-access hub`);
    assert.equal(environment.ZCODE_ACP_MODE, 'build', 'the bridge always starts in the mode that asks first');
    assert.deepEqual(environment.NODE_PATH.split(path.delimiter), [path.join(root, 'adapter', 'vendor'), path.join('elsewhere', 'modules')], 'the vendored keyring comes first, the rest is kept');
    assert.equal(environment.MY_OWN, 'kept');
    assert.equal('ELECTRON_RUN_AS_NODE' in environment, false);
    assert.equal('ELECTRON_NO_ATTACH_CONSOLE' in environment, false);

    // The ZCode app as the runtime: started as Node, without a window.
    const asNode = launch.bridgeEnvironment(root, 'zcode.cjs', { path: 'ZCode.exe', electron: true }, {}, {});
    assert.equal(asNode.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(asNode.ELECTRON_NO_ATTACH_CONSOLE, '1');
  });

  test('the version is read from the app without running it', (t) => {
    const { app } = setting(t);
    const archive = path.join(app.resources, 'app.asar');
    assert.equal(launch.desktopVersion(app.cli), app.version);
    fs.rmSync(archive);
    assert.equal(launch.desktopVersion(app.cli), null);
    // An app that does not carry its version in the archive has it in Info.plist (macOS).
    fs.writeFileSync(path.join(app.resources, 'Info.plist'), `<plist><dict><key>CFBundleShortVersionString</key>\n  <string>${app.version}-beta</string></dict></plist>`);
    assert.equal(launch.desktopVersion(app.cli), `${app.version}-beta`);
    fs.rmSync(path.join(app.resources, 'Info.plist'));
    assert.equal(launch.desktopVersion(app.cli), null, 'a standalone CLI install has no app version');
    fs.writeFileSync(archive, Buffer.concat([Buffer.from([1, 2, 3, 4]), Buffer.alloc(64)]));
    assert.equal(launch.desktopVersion(app.cli), null, 'an archive that is not one is not an error');
    fs.writeFileSync(archive, asar({ 'other.json': '{"version":"1.0.0"}' }));
    assert.equal(launch.desktopVersion(app.cli), null, 'the version has to be in package.json');
    fs.writeFileSync(archive, asar({ 'package.json': '{"name":"zcode"}' }));
    assert.equal(launch.desktopVersion(app.cli), null);
    // The archive is read as the plain file it is, also where a runtime shows every .asar as a folder.
    assert.equal(launch.desktopVersion(path.join('no', 'such', 'zcode.cjs')), null);
  });

  test('a started process is stopped, and stopping what is gone is harmless', async (t) => {
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    t.after(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } });
    const exited = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the process was not stopped')), 15_000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    launch.stopProcess(child, 'SIGKILL');
    launch.stopProcess(child, 'SIGKILL');
    launch.stopProcess(null);
    launch.stopProcess({ pid: undefined });
    await exited;
  });
});

describe('why the engine cannot run', () => {
  test('is said in both languages, in English for everyone else', () => {
    for (const reason of REASONS) {
      assert.ok(launch.message(reason, 'en').length > 20, reason);
      assert.ok(launch.message(reason, 'zh-CN').length > 5, reason);
      assert.notEqual(launch.message(reason, 'en'), launch.message(reason, 'zh-CN'), reason);
      for (const other of [undefined, null, '', 'ja', 'ko', 'fr', 'zh-TW', 'en-US']) assert.equal(launch.message(reason, other), launch.message(reason, 'en'), `${reason} in ${other}`);
    }
    assert.equal(launch.message('something-new', 'en'), '');
  });

  test('covers every reason the launcher gives', () => {
    const given = new Set();
    for (const file of ['zcode-launch.js', 'zcode-acp.js']) {
      for (const match of fs.readFileSync(path.join(root, file), 'utf8').matchAll(/reason: '([a-z-]+)'/g)) given.add(match[1]);
    }
    assert.deepEqual([...given].sort(), REASONS);
    // A failed model listing names its own reasons; the worker's answer carries their texts.
    const worker = fs.readFileSync(path.join(root, 'worker.js'), 'utf8');
    for (const reason of ['no-models', 'probe-failed']) assert.match(worker, new RegExp(`reason: '${reason}'`));
  });
});
