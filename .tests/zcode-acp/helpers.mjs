// Shared by the zcode-acp tests.
//
// Nothing here needs ZCode: every test gets a folder tree of its own (sandbox), an environment
// whose paths all point into it (sandboxEnv), and a stand-in for the bundled ACP bridge
// (stub-bridge.mjs). The plugin's own files are copied unchanged into the sandbox, so worker.js
// and zcode-acp.js run there exactly as they ship.
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The plugin as it is in the repository. */
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'zcode-acp');
/** Loads one of the plugin's CommonJS files. */
export const require = createRequire(import.meta.url);
export const load = (name) => require(path.join(root, name));
export const isWin = process.platform === 'win32';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Whether this Node.js can be the plugin's runtime: the bridge needs `node:sqlite` and `node:sea`,
 * which is what zcode-launch.js probes for. Tests that start the worker or the engine entry are
 * skipped on an older Node.js, like the plugin itself falls back to the ZCode app there.
 */
export const runtimeSupported = (() => {
  try {
    require('node:sqlite');
    require('node:sea');
    return Number(process.versions.node.split('.')[0]) >= 22;
  } catch {
    return false;
  }
})();
export const needsRuntime = runtimeSupported ? false : 'needs Node.js 22 or later';

/** `node:sqlite` of this runtime, or null. Loading it raises an "experimental" warning on some versions; that is not the test's to report. */
export function sqlite() {
  const emitWarning = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    return /SQLite is an experimental feature/.test(String(warning && warning.message ? warning.message : warning)) ? undefined : emitWarning.call(process, warning, ...rest);
  };
  try {
    return require('node:sqlite');
  } catch {
    return null;
  } finally {
    process.emitWarning = emitWarning;
  }
}

/**
 * A folder tree for one test; it is removed when the test is over. A process that works in it
 * has to leave first — on Windows it would keep the folder locked — so such a process is ended
 * through `onRemoval`, which runs before the folder goes.
 */
export function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-acp-test-'));
  const leaving = [];
  t.after(async () => {
    for (const end of leaving.reverse()) {
      try {
        await end();
      } catch {
        /* the folder is removed anyway, as far as that is possible */
      }
    }
    for (let attempt = 0; attempt < 15; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      } catch {
        await sleep(200); // Windows: a process that just exited may still hold a file
      }
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return {
    dir,
    /** Registers how a process started in this folder is ended. */
    onRemoval(end) {
      leaving.push(end);
    },
    folder(name) {
      const full = path.join(dir, name);
      fs.mkdirSync(full, { recursive: true });
      return full;
    },
  };
}

/**
 * An environment for a child process that can only see the sandbox: no ZCode, no settings and no
 * Node.js of this computer unless the test puts them there.
 */
export function sandboxEnv(box) {
  const env = {};
  const passthrough = isWin
    ? ['SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']
    : [];
  for (const name of passthrough) if (process.env[name]) env[name] = process.env[name];
  env.PATH = box.folder('bin');
  env.HOME = box.folder('home');
  env.USERPROFILE = env.HOME;
  env.LOCALAPPDATA = box.folder('local');
  env.XDG_CONFIG_HOME = box.folder('config');
  env.ZCODE_HOME = box.folder('zcode-home');
  env.TEMP = box.folder('tmp');
  env.TMP = env.TEMP;
  env.TMPDIR = env.TEMP;
  return env;
}

/** Where the plugin keeps its settings for this environment. */
export function configPath(env) {
  return load('zcode-launch.js').configFilePath(env);
}

/**
 * Makes the home folder of this test process the sandbox's for one test: `~` and the per-user
 * folders come from the operating system (os.homedir()), not from the environment an test hands
 * around, so a test of them has to move the real one out of the way. Tests of a file run one
 * after another, and the real value is put back when the test is over.
 */
export function withHome(t, home) {
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

/** An Electron `app.asar` with text files in it — just what zcode-launch.js reads for the app's version. */
export function asar(files) {
  const header = Buffer.from(JSON.stringify({
    files: Object.fromEntries(Object.entries(files).map(([name, text], index, all) => {
      const before = all.slice(0, index).reduce((sum, [, body]) => sum + Buffer.byteLength(String(body)), 0);
      return [name, { size: Buffer.byteLength(String(text)), offset: String(before) }];
    })),
  }), 'utf8');
  const padding = (4 - (header.length % 4)) % 4;
  const pre = Buffer.alloc(16);
  pre.writeUInt32LE(4, 0);
  pre.writeUInt32LE(8 + header.length + padding, 4);
  pre.writeUInt32LE(4, 8);
  pre.writeUInt32LE(header.length, 12);
  return Buffer.concat([pre, header, Buffer.alloc(padding), ...Object.values(files).map((text) => Buffer.from(String(text), 'utf8'))]);
}

/**
 * A fake ZCode desktop app: the `zcode.cjs` the plugin starts, and the `app.asar` it reads the
 * version from. Nothing in it runs.
 */
export function fakeZcode(box, version = '9.9.9') {
  const resources = path.join(box.dir, 'ZCode', 'resources');
  fs.mkdirSync(path.join(resources, 'glm'), { recursive: true });
  const cli = path.join(resources, 'glm', 'zcode.cjs');
  fs.writeFileSync(cli, '// stands in for the CLI bundled with the ZCode desktop app\n');
  fs.writeFileSync(path.join(resources, 'app.asar'), asar({ 'package.json': JSON.stringify({ name: 'zcode-desktop', version }) }));
  return { cli, resources, install: path.dirname(resources), version };
}

/** Writes the plugin's settings file for a sandbox environment. */
export function writeSettings(env, settings) {
  const file = configPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof settings === 'string' ? settings : `${JSON.stringify(settings, null, 2)}\n`);
  return file;
}

/**
 * A copy of the plugin with only its own files (no bundled bridge).
 */
export function pluginFiles(box) {
  const dir = path.join(box.dir, 'plugin');
  fs.rmSync(dir, { recursive: true, force: true }); // a fresh copy, also when a test makes several
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(root)) {
    const file = path.join(root, name);
    if (fs.statSync(file).isFile()) fs.copyFileSync(file, path.join(dir, name));
  }
  return dir;
}

/**
 * A copy of the plugin whose bundled bridge is replaced by the stub (stub-bridge.mjs). The
 * plugin's own files are copied as they are. `missing` leaves a part of the bridge out.
 */
export function pluginCopy(box, { missing = '' } = {}) {
  const dir = pluginFiles(box);
  const adapter = path.join(dir, 'adapter');
  const keyring = path.join(adapter, 'vendor', '@napi-rs', 'keyring');
  fs.mkdirSync(keyring, { recursive: true });
  fs.mkdirSync(path.join(adapter, 'dist'), { recursive: true });
  if (missing !== 'keyring') fs.writeFileSync(path.join(keyring, 'index.js'), '// stub: nothing loads the credential vault here\n');
  fs.writeFileSync(path.join(adapter, 'VERSION.json'), JSON.stringify({ bridge: { name: 'stub-bridge', version: '0.0.0-stub' } }, null, 2));
  if (missing !== 'bridge') fs.copyFileSync(new URL('./stub-bridge.mjs', import.meta.url), path.join(adapter, 'dist', 'zcode-acp-server.mjs'));
  return dir;
}

/** Makes `file` reach the same program as `target`: a hard link where that works, else a symbolic link, else a copy. */
export function sameProgram(target, file) {
  fs.rmSync(file, { force: true });
  try {
    fs.linkSync(target, file);
    return;
  } catch {
    /* another volume, or no hard links here */
  }
  try {
    fs.symlinkSync(target, file, isWin ? 'file' : undefined);
    return;
  } catch {
    /* no permission for symbolic links */
  }
  fs.copyFileSync(target, file);
}

/** The stub bridge as a script of its own, for tests that use only the ACP client. */
export function stubBridge(box) {
  const file = path.join(box.dir, 'stub-bridge.mjs');
  fs.copyFileSync(new URL('./stub-bridge.mjs', import.meta.url), file);
  return file;
}

/**
 * Talks newline-delimited JSON-RPC to a child process and collects what it says.
 */
export class Peer {
  static start(command, args, options = {}) {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return new Peer(child);
  }

  constructor(child) {
    this.child = child;
    this.messages = [];
    this.queue = [];
    this.waiting = [];
    this.stderr = '';
    this.exit = null;
    this.exited = new Promise((resolve) => { this.resolveExit = resolve; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { this.stderr += chunk; });
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue; // not protocol traffic
        }
        if (message && typeof message === 'object') this.deliver(message);
      }
    });
    child.on('error', (error) => { this.failure = error; });
    child.on('close', (code, signal) => {
      this.exit = { code, signal };
      this.resolveExit(this.exit);
      for (const waiter of this.waiting.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`the process exited (code ${code}, signal ${signal}) before answering; stderr: ${this.stderr.slice(-400)}`));
      }
    });
  }

  get pid() { return this.child.pid; }

  /** Writes a line as given; `text` is sent unchanged when it is passed. */
  send(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  write(text) {
    this.child.stdin.write(text);
  }

  endInput() {
    this.child.stdin.end();
  }

  deliver(message) {
    const waiter = this.waiting.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else {
      this.queue.push(message);
    }
  }

  /** The next message, or a rejection that names what the process said when it did not come. */
  next(timeoutMs = 15_000) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      waiter.timer = setTimeout(() => {
        this.waiting = this.waiting.filter((other) => other !== waiter);
        reject(new Error(`no message within ${timeoutMs} ms${this.exit ? ` (the process exited with ${this.exit.code})` : ''}; stderr: ${this.stderr.slice(-400)}`));
      }, timeoutMs);
      this.waiting.push(waiter);
    });
  }

  /** The next message that satisfies `predicate`. */
  async until(predicate, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const message = await this.next(Math.max(1, deadline - Date.now()));
      if (predicate(message)) return message;
    }
  }

  /** Waits for the process to end on its own and reports how. */
  async finished(timeoutMs = 15_000) {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
    const exit = await Promise.race([this.exited, timeout]);
    clearTimeout(timer);
    return exit;
  }

  /** Makes sure the process is gone, however the test ended. */
  async close() {
    if (!this.exit) {
      try { this.child.stdin.end(); } catch { /* already closed */ }
      if (!await this.finished(4000)) {
        try { this.child.kill('SIGKILL'); } catch { /* already gone */ }
        await this.finished(4000);
      }
    }
    return this.exit;
  }
}
