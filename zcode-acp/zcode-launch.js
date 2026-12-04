'use strict';

/*
 * Finds what the ZCode engine needs and how to start it.
 *
 * Shared by worker.js (status and model discovery) and zcode-acp.js (the per-task engine entry).
 * They run as separate processes, so the few user settings live in a small per-user file
 * (readConfig / writeConfig), not in a process.
 *
 *   ZCode CLI     the `zcode.cjs` bundle shipped inside the ZCode desktop app (or a CLI install)
 *   runtime       Node.js 22+ to run the bundled ACP bridge; when none is installed, the ZCode
 *                 app's own Electron binary is used as Node
 *   bridge        adapter/dist/zcode-acp-server.mjs, produced by build/build-adapter.mjs
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const WIN = process.platform === 'win32';
const CONFIG_DIR_NAME = 'cindy-zcode-acp';
const MAX_CONFIG_BYTES = 16 * 1024;
const MAX_PATH_LENGTH = 1024;
/** The bridge's own requirement (zcode-acp-server "engines"); it also needs node:sqlite. */
const MIN_NODE_MAJOR = 22;
const PROBE_TIMEOUT_MS = 5_000;

/** Build output of build/build-adapter.mjs, relative to the plugin directory. */
const BRIDGE_ENTRY = path.join('adapter', 'dist', 'zcode-acp-server.mjs');
const BRIDGE_VENDOR = path.join('adapter', 'vendor');

const ZCODE_WEBSITE = 'https://zcode.z.ai';

/**
 * Why the engine cannot run, in both languages:
 *   not-installed             no ZCode CLI on this computer
 *   custom-path-unavailable   a path from the settings does not exist or cannot run
 *   config-invalid            the settings file is unreadable
 *   runtime-missing           no Node.js 22+, and the ZCode app cannot stand in as Node
 *   bridge-missing            the bundled bridge is gone (install the plugin again)
 */
const TEXT = {
  'not-installed': {
    en: `ZCode was not found on this computer. Install the ZCode desktop app from ${ZCODE_WEBSITE} and sign in.`,
    'zh-CN': `没有在这台电脑上找到 ZCode。请安装 ZCode 桌面版并登录：${ZCODE_WEBSITE}`,
  },
  'custom-path-unavailable': {
    en: 'The path set in the plugin settings was not found or cannot run. Fix it or switch back to auto-detect.',
    'zh-CN': '插件设置里填写的路径不存在或无法运行，请修改或恢复自动检测。',
  },
  'config-invalid': {
    en: 'The plugin settings file could not be read. Open the plugin settings and save them again.',
    'zh-CN': '插件设置文件无法读取，请打开插件设置重新保存一次。',
  },
  'runtime-missing': {
    en: 'No Node.js 22 or later was found, and the ZCode app cannot be used as the runtime. Install Node.js 22+.',
    'zh-CN': '没有找到 Node.js 22 及以上版本，也无法借用 ZCode 自带的运行时。请安装 Node.js 22 或更高版本。',
  },
  'bridge-missing': {
    en: 'The bridge bundled with the plugin is missing. Install the plugin again.',
    'zh-CN': '插件内置的桥接程序缺失，请重新安装插件。',
  },
};

/** The message for a reason in one language, always in English when that language is not available. */
function message(reason, locale) {
  const entry = TEXT[reason] || {};
  return entry[locale === 'zh-CN' ? 'zh-CN' : 'en'] || entry.en || '';
}

function isFile(value) {
  try {
    return fs.statSync(value).isFile();
  } catch {
    return false;
  }
}

/**
 * Stops a started process. Windows ends the whole tree with taskkill (a stopped parent does not
 * take its children with it); elsewhere the signal goes to the process itself.
 */
function stopProcess(child, signal = 'SIGTERM') {
  if (!child || !child.pid) return;
  if (WIN) {
    const taskkill = path.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'taskkill.exe');
    try {
      execFileSync(isFile(taskkill) ? taskkill : 'taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore', timeout: 5000, windowsHide: true,
      });
    } catch {
      // already gone, or not allowed; nothing else to do
    }
    return;
  }
  try {
    child.kill(signal);
  } catch {
    // already gone
  }
}

/** Windows: `C:\…` or `\\server\share\…` (never drive-relative such as `\bin`); elsewhere: absolute. */
function isFullAbsolute(value) {
  if (WIN) return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(value);
  return path.isAbsolute(value);
}

function homeDir() {
  try {
    const home = os.homedir();
    return home && path.isAbsolute(home) ? home : null;
  } catch {
    return null;
  }
}

/**
 * Checks a path typed by the user. `{ ok: true, path }` with `path` null for an empty value
 * ("auto"); `{ ok: false, error: 'not-absolute' }` for anything that is not a clean absolute path.
 */
function cleanPathInput(raw) {
  if (raw === undefined || raw === null) return { ok: true, path: null };
  if (typeof raw !== 'string') return { ok: false, error: 'not-absolute' };
  let value = raw.trim();
  const quoted = /^(["'])(.*)\1$/.exec(value);
  if (quoted) value = quoted[2].trim();
  if (!value) return { ok: true, path: null };
  // eslint-disable-next-line no-control-regex
  if (value.length > MAX_PATH_LENGTH || /[\u0000-\u001f\u007f]/.test(value)) return { ok: false, error: 'not-absolute' };
  if (value === '~' || value.startsWith('~/') || (WIN && value.startsWith('~\\'))) {
    const home = homeDir();
    if (!home) return { ok: false, error: 'not-absolute' };
    value = home + value.slice(1);
  }
  if (!isFullAbsolute(value)) return { ok: false, error: 'not-absolute' };
  const normalized = path.normalize(value);
  // A trailing separator, as the address bar of a file manager hands it over, is not part of the path.
  return { ok: true, path: normalized === path.parse(normalized).root ? normalized : normalized.replace(/[\\/]+$/, '') };
}

/* ───────────────────────── settings file ───────────────────────── */

/** Per-user, machine-local; kept across plugin updates and removed by nobody but the user. */
function configFilePath(env = process.env) {
  let base;
  if (WIN) {
    base = env.LOCALAPPDATA && isFullAbsolute(env.LOCALAPPDATA) ? env.LOCALAPPDATA : null;
    if (!base) {
      const home = homeDir();
      base = home ? path.join(home, 'AppData', 'Local') : null;
    }
  } else {
    base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : null;
    if (!base) {
      const home = homeDir();
      base = home ? path.join(home, '.config') : null;
    }
  }
  return base ? path.join(base, CONFIG_DIR_NAME, 'config.json') : null;
}

const EMPTY_CONFIG = Object.freeze({ kind: 'none', zcodePath: null, nodePath: null, locale: null });

/**
 * Reads the settings file:
 *   kind 'none'     no file yet — everything is auto-detected
 *   kind 'ok'       zcodePath / nodePath are null (auto) or absolute paths; locale is the last UI language
 *   kind 'invalid'  unreadable or malformed; nothing is auto-detected in that case (the user must fix it)
 */
function readConfig(env = process.env) {
  const file = configFilePath(env);
  if (!file) return { ...EMPTY_CONFIG, kind: 'invalid' };
  let text;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return { ...EMPTY_CONFIG, kind: 'invalid' };
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return error && error.code === 'ENOENT' ? { ...EMPTY_CONFIG } : { ...EMPTY_CONFIG, kind: 'invalid' };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ...EMPTY_CONFIG, kind: 'invalid' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ...EMPTY_CONFIG, kind: 'invalid' };
  const zcode = cleanPathInput(data.zcodePath);
  const node = cleanPathInput(data.nodePath);
  if (!zcode.ok || !node.ok) return { ...EMPTY_CONFIG, kind: 'invalid' };
  const locale = typeof data.locale === 'string' && data.locale ? data.locale.slice(0, 16) : null;
  return { kind: 'ok', zcodePath: zcode.path, nodePath: node.path, locale };
}

/** Validates and atomically saves the settings (an empty path means auto-detect). */
function writeConfig(input, env = process.env) {
  const file = configFilePath(env);
  if (!file) return { ok: false, error: 'write-failed' };
  const zcode = cleanPathInput(input && input.zcodePath);
  const node = cleanPathInput(input && input.nodePath);
  if (!zcode.ok || !node.ok) return { ok: false, error: zcode.error || node.error };
  const locale = typeof (input && input.locale) === 'string' && input.locale ? String(input.locale).slice(0, 16) : null;
  const data = { zcodePath: zcode.path || '', nodePath: node.path || '', ...(locale ? { locale } : {}) };
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    return { ok: true, config: readConfig(env) };
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* nothing to clean */
    }
    return { ok: false, error: 'write-failed' };
  }
}

/** Remembers the host UI language so the bridge can answer in it; best effort, never fails. */
function saveLocale(locale, env = process.env) {
  const current = readConfig(env);
  if (current.kind === 'invalid' || !locale || current.locale === locale) return current;
  const saved = writeConfig({ zcodePath: current.zcodePath, nodePath: current.nodePath, locale }, env);
  return saved.ok ? saved.config : current;
}

/* ───────────────────────── ZCode CLI ───────────────────────── */

function pathSearch(env) {
  const value = env.PATH ?? env.Path ?? env.path;
  return typeof value === 'string' ? value : '';
}

/** First existing file among `names` in the directories of PATH. */
function findOnPath(env, names) {
  for (const raw of pathSearch(env).split(path.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * A `zcode` JavaScript entry on PATH (a CLI install). Native launchers and shell shims are
 * skipped on purpose: on Linux `zcode` on PATH is the desktop app, and starting it would open the GUI.
 */
function zcodeOnPath(env) {
  const names = WIN ? ['zcode.cjs', 'zcode.mjs', 'zcode.js'] : ['zcode', 'zcode.cjs', 'zcode.mjs', 'zcode.js'];
  const found = findOnPath(env, names);
  if (!found) return null;
  if (WIN || /\.(?:cjs|mjs|js)$/i.test(found)) return found;
  try {
    return /\.(?:cjs|mjs|js)$/i.test(fs.realpathSync.native(found)) ? found : null;
  } catch {
    return null;
  }
}

/** The `zcode.cjs` bundled with the ZCode desktop app, in the usual install locations. */
function desktopCandidates(env) {
  const home = homeDir();
  if (WIN) {
    const local = env.LOCALAPPDATA && path.isAbsolute(env.LOCALAPPDATA) ? env.LOCALAPPDATA : path.join(home || '', 'AppData', 'Local');
    const programFiles = env.ProgramFiles && path.isAbsolute(env.ProgramFiles) ? env.ProgramFiles : path.join(env.SystemDrive || 'C:', 'Program Files');
    return [
      path.join(local, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'),
      path.join(programFiles, 'ZCode', 'resources', 'glm', 'zcode.cjs'),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
      path.join(home || '', 'Applications/ZCode.app/Contents/Resources/glm/zcode.cjs'),
    ];
  }
  return [
    '/opt/ZCode/resources/glm/zcode.cjs',
    '/usr/share/zcode/resources/glm/zcode.cjs',
    '/usr/lib/zcode/glm/zcode.cjs',
  ];
}

/** Windows only: install folders from the Uninstall registry entries whose display name is ZCode. */
function registryInstallDirs(env) {
  if (!WIN) return [];
  const reg = path.join(env.SystemRoot || env.WINDIR || 'C:\\Windows', 'System32', 'reg.exe');
  const roots = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  const dirs = [];
  for (const root of roots) {
    let text = '';
    try {
      text = execFileSync(isFile(reg) ? reg : 'reg', ['query', root, '/s', '/f', 'ZCode', '/d'], {
        encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...env },
      });
    } catch {
      continue;
    }
    for (const section of text.split(/\r?\n(?=HKEY_)/)) {
      if (!/DisplayName\s+REG_\w+\s+.*ZCode/i.test(section)) continue;
      const match = /InstallLocation\s+REG_\w+\s+(.+)/i.exec(section);
      const dir = match && match[1].trim();
      if (dir && isFullAbsolute(dir)) dirs.push(path.normalize(dir.replace(/[\\/]+$/, '')));
    }
  }
  const unique = [];
  for (const dir of dirs) {
    const key = WIN ? dir.toLowerCase() : dir;
    if (!unique.some((item) => item.key === key)) unique.push({ key, dir });
  }
  return unique.map((item) => item.dir);
}

/** A settings path may point at the file, or at the install, `resources` or `glm` folder. */
function resolveConfiguredZcode(value) {
  if (isFile(value)) return value;
  for (const relative of [['resources', 'glm', 'zcode.cjs'], ['glm', 'zcode.cjs'], ['zcode.cjs']]) {
    const inside = path.join(value, ...relative);
    if (isFile(inside)) return inside;
  }
  return null;
}

/**
 * The ZCode CLI the engine will use.
 *   `{ ok: true, path, configured }` or `{ ok: false, reason, configuredPath? }`.
 * A configured path is never replaced by auto-detection when it does not work.
 */
function findZcode(config, env = process.env) {
  if (config.kind === 'invalid') return { ok: false, reason: 'config-invalid' };
  if (config.zcodePath) {
    const resolved = resolveConfiguredZcode(config.zcodePath);
    return resolved ? { ok: true, path: resolved, configured: true } : { ok: false, reason: 'custom-path-unavailable', configuredPath: config.zcodePath };
  }
  const candidates = [
    zcodeOnPath(env),
    ...desktopCandidates(env),
    ...registryInstallDirs(env).map((dir) => path.join(dir, 'resources', 'glm', 'zcode.cjs')),
  ];
  const found = candidates.find((candidate) => candidate && isFile(candidate));
  return found ? { ok: true, path: found, configured: false } : { ok: false, reason: 'not-installed' };
}

/* ───────────────────────── runtime ───────────────────────── */

/** What the bridge and the ZCode CLI need from Node; exits non-zero on a runtime that lacks it. */
const RUNTIME_CHECK = "new (require('node:sqlite').DatabaseSync)(':memory:');require('node:sea');process.stdout.write(process.versions.node)";

/**
 * Cindy hands plugin processes a small environment without the usual Windows variables. They are
 * not secrets, and the ZCode CLI expects them, so the standard values are filled back in.
 */
function supplementEnv(env) {
  if (!WIN) return env;
  const systemRoot = env.SystemRoot || env.WINDIR;
  const drive = env.SystemDrive || (systemRoot && path.isAbsolute(systemRoot) ? path.parse(systemRoot).root.replace(/[\\/]$/, '') : 'C:');
  const set = (name, value) => {
    if (!env[name] && value) env[name] = value;
  };
  if (systemRoot && path.isAbsolute(systemRoot)) {
    set('SystemRoot', systemRoot);
    set('WINDIR', systemRoot);
    const cmd = path.join(systemRoot, 'System32', 'cmd.exe');
    if (isFile(cmd)) set('ComSpec', cmd);
  }
  set('SystemDrive', drive);
  set('PATHEXT', '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC');
  for (const [name, folder] of [['ProgramFiles', 'Program Files'], ['ProgramFiles(x86)', 'Program Files (x86)'], ['ProgramData', 'ProgramData']]) {
    const full = path.join(drive, folder);
    try {
      if (!env[name] && fs.statSync(full).isDirectory()) env[name] = full;
    } catch {
      /* not present on this machine */
    }
  }
  try {
    set('USERNAME', os.userInfo().username);
  } catch {
    /* unknown; the CLI falls back to the profile path */
  }
  return env;
}

/**
 * Starts a candidate as Node and checks it has what the bridge needs; returns the Node version.
 * `candidate.electron` selects the first way to start it. A plain node.exe ignores
 * ELECTRON_RUN_AS_NODE, so an unknown executable is tried that way first: starting an Electron app
 * without it would open its window.
 */
function probeRuntime(candidate, env) {
  const attempts = candidate.electron === undefined ? [true, false] : [candidate.electron];
  for (const asElectron of attempts) {
    const probeEnv = supplementEnv({ ...env });
    if (asElectron) {
      probeEnv.ELECTRON_RUN_AS_NODE = '1';
      probeEnv.ELECTRON_NO_ATTACH_CONSOLE = '1';
    }
    try {
      const output = execFileSync(candidate.path, ['-e', RUNTIME_CHECK], {
        encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: probeEnv,
      });
      const version = output.trim().slice(-32);
      if (/^\d+\.\d+\.\d+$/.test(version) && Number(version.split('.')[0]) >= MIN_NODE_MAJOR) {
        return { path: candidate.path, electron: asElectron, version };
      }
    } catch (error) {
      // A program that had to be killed after the timeout does not act as a console runtime.
      // Starting it a second way would only wait again (and may have opened a window already).
      if (error && (error.killed || error.code === 'ETIMEDOUT')) return null;
    }
  }
  return null;
}

/** The desktop app's own executable, which can run as Node with ELECTRON_RUN_AS_NODE. */
function electronCandidate(zcodePath) {
  const install = path.dirname(path.dirname(path.dirname(zcodePath))); // <install>/resources/glm/zcode.cjs
  if (WIN) return path.join(install, 'ZCode.exe');
  if (process.platform === 'darwin') {
    const macos = path.join(install, 'Contents', 'MacOS');
    let executable = null;
    try {
      const plist = fs.readFileSync(path.join(install, 'Contents', 'Info.plist'), 'utf8');
      const match = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
      if (match) executable = match[1].trim();
    } catch {
      /* fall back to the product name */
    }
    for (const name of [executable, 'ZCode', 'zcode']) {
      if (name && isFile(path.join(macos, name))) return path.join(macos, name);
    }
    return null;
  }
  for (const name of ['zcode', 'zcode-bin', 'ZCode']) {
    if (isFile(path.join(install, name))) return path.join(install, name);
  }
  return null;
}

/**
 * Checks an executable chosen by the user: null when it cannot run the bridge, otherwise
 * `{ path, electron, version }`. A plain `node` is started as such; anything else (the ZCode app,
 * another Electron-based app) first as Node, then as itself.
 */
function checkRuntimePath(file, env = process.env) {
  if (typeof file !== 'string' || !isFile(file)) return null;
  return probeRuntime({ path: file, electron: /^node(?:\.exe)?$/i.test(path.basename(file)) ? false : undefined }, env);
}

/**
 * Node for the bridge: the configured path, else a Node.js 22+ on this computer, else the ZCode
 * app run as Node. `{ ok: true, path, electron, version, configured }` or `{ ok: false, reason }`.
 */
function findRuntime(config, zcode, env = process.env) {
  if (config.kind === 'invalid') return { ok: false, reason: 'config-invalid' };
  if (config.nodePath) {
    const probed = checkRuntimePath(config.nodePath, env);
    return probed ? { ok: true, ...probed, configured: true } : { ok: false, reason: 'custom-path-unavailable' };
  }
  const candidates = [];
  const node = (candidatePath) => ({ path: candidatePath, electron: false });
  if (WIN) {
    const programFiles = env.ProgramFiles && path.isAbsolute(env.ProgramFiles) ? env.ProgramFiles : path.join(env.SystemDrive || 'C:', 'Program Files');
    candidates.push(node(findOnPath(env, ['node.exe'])), node(path.join(programFiles, 'nodejs', 'node.exe')));
  } else if (process.platform === 'darwin') {
    candidates.push(node(findOnPath(env, ['node'])), node('/opt/homebrew/bin/node'), node('/usr/local/bin/node'));
  } else {
    candidates.push(node(findOnPath(env, ['node'])), node('/usr/bin/node'), node('/usr/local/bin/node'));
  }
  if (zcode && zcode.ok) candidates.push({ path: electronCandidate(zcode.path), electron: true });
  for (const candidate of candidates) {
    if (!candidate.path || !isFile(candidate.path)) continue;
    const probed = probeRuntime(candidate, env);
    if (probed) return { ok: true, ...probed };
  }
  return { ok: false, reason: 'runtime-missing' };
}

/* ───────────────────────── versions ───────────────────────── */

/**
 * Cindy starts plugin scripts in an Electron-based runtime whose `fs` opens every `.asar` as a
 * folder. `original-fs` is the unpatched module there; plain Node.js has neither.
 */
const RAW_FS = (() => {
  try {
    return require('original-fs');
  } catch {
    return null;
  }
})();

/** `package.json#version` inside an Electron app.asar header, read without unpacking or running it. */
function asarPackageVersion(asarPath) {
  const io = RAW_FS || fs;
  let fd;
  // The archive is read as the plain file it is. `process.noAsar` turns the folder view off for the
  // moments of this read (plain Node.js ignores it); nothing awaits in between, so it cannot affect
  // another file operation.
  const noAsar = process.noAsar;
  process.noAsar = true;
  try {
    fd = io.openSync(asarPath, 'r');
    const pre = Buffer.alloc(16);
    if (io.readSync(fd, pre, 0, 16, 0) < 16) return null;
    const headerPickleSize = pre.readUInt32LE(4);
    const headerStringSize = pre.readUInt32LE(12);
    if (!headerStringSize || headerStringSize > 16 * 1024 * 1024) return null;
    const headerBuffer = Buffer.alloc(headerStringSize);
    if (io.readSync(fd, headerBuffer, 0, headerStringSize, 16) < headerStringSize) return null;
    const entry = JSON.parse(headerBuffer.toString('utf8')).files?.['package.json'];
    const size = entry && typeof entry.size === 'number' ? entry.size : 0;
    const offset = entry ? Number(entry.offset) : NaN;
    if (!(size > 0 && size <= 1024 * 1024) || !Number.isFinite(offset) || offset < 0) return null;
    const data = Buffer.alloc(size);
    if (io.readSync(fd, data, 0, size, 8 + headerPickleSize + offset) < size) return null;
    const version = JSON.parse(data.toString('utf8')).version;
    return typeof version === 'string' && version.trim() ? version.trim().slice(0, 64) : null;
  } catch {
    return null;
  } finally {
    process.noAsar = noAsar;
    if (fd !== undefined) {
      try {
        io.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

/** Version of the ZCode desktop app that ships this CLI, or null for a standalone CLI install. */
function desktopVersion(zcodePath) {
  const resources = path.dirname(path.dirname(zcodePath)); // <install>/resources | <install>/Contents/Resources
  const fromAsar = asarPackageVersion(path.join(resources, 'app.asar'));
  if (fromAsar) return fromAsar;
  try {
    const plist = fs.readFileSync(path.join(resources, 'Info.plist'), 'utf8');
    const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
    return match ? match[1].trim().slice(0, 64) : null;
  } catch {
    return null;
  }
}

function bridgeVersion(pluginDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(pluginDir, 'adapter', 'VERSION.json'), 'utf8')).bridge.version || null;
  } catch {
    return null;
  }
}

/* ───────────────────────── putting it together ───────────────────────── */

/**
 * Everything an engine process needs, or the reason it cannot run.
 *   `{ ok: true, bridge, command, args, env, zcodePath, runtime, version, locale, config }`
 *   `{ ok: false, reason, failed: 'zcode' | 'runtime' | 'bridge', config, zcodePath?, nodePath? }`
 */
function resolveLaunch(pluginDir, options = {}) {
  const env = options.env || process.env;
  const config = readConfig(env);
  const base = { config, zcodePath: config.zcodePath || undefined, nodePath: config.nodePath || undefined };
  const zcode = findZcode(config, env);
  if (!zcode.ok) return { ok: false, reason: zcode.reason, failed: 'zcode', ...base };
  const runtime = findRuntime(config, zcode, env);
  if (!runtime.ok) return { ok: false, reason: runtime.reason, failed: 'runtime', ...base, zcodePath: zcode.path };
  const bridge = path.join(pluginDir, BRIDGE_ENTRY);
  if (!isFile(bridge) || !isFile(path.join(pluginDir, BRIDGE_VENDOR, '@napi-rs', 'keyring', 'index.js'))) {
    return { ok: false, reason: 'bridge-missing', failed: 'bridge', ...base, zcodePath: zcode.path };
  }
  return {
    ok: true,
    ...base,
    zcodePath: zcode.path,
    zcodeConfigured: zcode.configured,
    bridge,
    command: runtime.path,
    args: [bridge],
    env: bridgeEnvironment(pluginDir, zcode.path, runtime, env, { locale: config.locale }),
    runtime: { path: runtime.path, electron: runtime.electron, version: runtime.version },
    runtimeConfigured: Boolean(runtime.configured),
    version: desktopVersion(zcode.path),
    locale: config.locale || null,
  };
}

/**
 * The bridge's environment: the environment Cindy gave this process, plus what the bridge and the
 * ZCode CLI need to find each other. Nothing here is downloaded or installed at run time.
 */
function bridgeEnvironment(pluginDir, zcodePath, runtime, baseEnv, options = {}) {
  const env = supplementEnv({ ...baseEnv });
  const vendor = path.join(pluginDir, BRIDGE_VENDOR);
  env.NODE_PATH = env.NODE_PATH ? vendor + path.delimiter + env.NODE_PATH : vendor;
  // Run on the Node chosen above; never re-exec into bun or whatever else is on PATH.
  env.ZCODE_ACP_RUNTIME = 'node';
  // Start in ZCode's "ask before changes" mode. Cindy then switches build / edit / plan to match
  // the task's permission mode (see zcode-modes.js) and approves or shows each permission request.
  env.ZCODE_ACP_MODE = 'build';
  env.ZCODE_BIN = zcodePath;
  env.ZCODE_NODE = runtime.path;
  if (options.locale) env.ZCODE_ACP_LANG = /^zh\b/i.test(options.locale) ? 'zh' : 'en';
  if (runtime.electron) {
    env.ELECTRON_RUN_AS_NODE = '1';
    env.ELECTRON_NO_ATTACH_CONSOLE = '1';
  }
  // A task engine serves exactly one task over stdio; the bridge's remote-access hub is not started.
  for (const name of Object.keys(env)) {
    if (/^ZCODE_ACP_(REMOTE|HUB)/.test(name)) delete env[name];
  }
  return env;
}

module.exports = {
  bridgeEnvironment,
  bridgeVersion,
  checkRuntimePath,
  cleanPathInput,
  configFilePath,
  desktopCandidates,
  desktopVersion,
  findOnPath,
  findRuntime,
  findZcode,
  isFile,
  message,
  readConfig,
  registryInstallDirs,
  resolveConfiguredZcode,
  resolveLaunch,
  saveLocale,
  stopProcess,
  supplementEnv,
  writeConfig,
};
