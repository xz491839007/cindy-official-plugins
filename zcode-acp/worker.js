'use strict';

/*
 * Node worker of the ZCode plugin (JSON-RPC over stdio; main.js starts it).
 *
 *   detect({ locale? })                      -> whether the engine can run here, and with what
 *   discover()                              -> the models and modes the bridge offers right now
 *   setConfig({ zcodePath, nodePath, locale? }) -> save the settings (an empty path means auto-detect)
 *
 * Nothing here runs a task or calls a model. `discover` opens a throw-away bridge session in a
 * scratch folder, switches it through the models to read each model's reasoning levels, and
 * closes it. What the probe leaves behind is removed again: the alias the bridge keeps for it
 * (forgetProbeAlias) and its rows in ZCode's session index (zcode-index.js).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const launch = require('./zcode-launch');
const index = require('./zcode-index');
const catalog = require('./zcode-models');
const { AcpClient, AcpError } = require('./zcode-acp-client');

const { findOption } = catalog;
const PLUGIN_DIR = __dirname;
const INIT_TIMEOUT_MS = 30_000;
const SESSION_TIMEOUT_MS = 60_000;
const SWITCH_TIMEOUT_MS = 45_000;
const LOG_PREFIX = '[zcode-acp]';

function pluginVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'ghost.json'), 'utf8')).version || '0';
  } catch {
    return '0';
  }
}

const CLIENT_INFO = { name: 'cindy-zcode-acp', version: pluginVersion() };

function log(text) {
  try {
    process.stderr.write(`${LOG_PREFIX} ${text}\n`);
  } catch {
    // stderr is diagnostics only
  }
}

/** The bridge answers in Chinese or English only; every other host language gets English. */
function pickLocale(value) {
  return value === 'zh-CN' ? 'zh-CN' : 'en';
}

function text(value, max) {
  return typeof value === 'string' && value ? value.slice(0, max) : undefined;
}

function describe(error) {
  return String((error && error.message) || error || 'unknown error').slice(0, 300);
}

/* ───────────────────────── detection ───────────────────────── */

/** Why the engine cannot run, in both languages, plus the little that helps diagnosing it. */
function unavailable(resolved) {
  const config = (resolved && resolved.config) || {};
  const result = {
    available: false,
    reason: resolved.reason,
    message: launch.message(resolved.reason, 'en'),
    messages: { en: launch.message(resolved.reason, 'en'), 'zh-CN': launch.message(resolved.reason, 'zh-CN') },
  };
  if (config.zcodePath) result.configuredZcodePath = config.zcodePath;
  if (config.nodePath) result.configuredNodePath = config.nodePath;
  if (resolved.reason === 'custom-path-unavailable') {
    const failed = resolved.failed === 'runtime' ? config.nodePath : resolved.failed === 'zcode' ? config.zcodePath : null;
    if (failed) result.detail = `The configured path does not work: ${failed}`.slice(0, 300);
  }
  return result;
}

/**
 * Whether the engine can run here and with what. `path`, `runtime` and the `configured*` fields
 * are for the plugin's settings page; main.js publishes only version, modes and models.
 */
function status() {
  const config = launch.readConfig();
  const resolved = launch.resolveLaunch(PLUGIN_DIR);
  if (!resolved.ok) return unavailable(resolved);
  return {
    available: true,
    version: resolved.version || undefined,
    path: resolved.zcodePath,
    runtime: {
      path: resolved.runtime.path,
      kind: resolved.runtime.electron ? 'electron' : 'node',
      version: resolved.runtime.version,
    },
    configuredZcodePath: config.zcodePath || '',
    configuredNodePath: config.nodePath || '',
    bridgeVersion: launch.bridgeVersion(PLUGIN_DIR),
  };
}

/* ───────────────────────── model discovery ───────────────────────── */

const children = new Set();
let discoverInflight = null;

/** The name of the account the listed models belong to, when the bridge lists exactly one. */
function singleProviderName(modelOption) {
  const meta = modelOption._meta && modelOption._meta.zcode;
  const providers = meta && Array.isArray(meta.providers) ? meta.providers.filter((item) => item && item.selectable !== false) : [];
  return providers.length === 1 ? text(providers[0].name, 200) : undefined;
}

/**
 * Removes the alias the bridge stored for the probe session.
 *
 * The bridge keeps an alias for every session it hands out (in `acp-lazy-sessions.json` under the
 * ZCode data folder) and never drops the alias of a session that was used at all. Selecting the
 * models uses the probe session, so without this every discovery would leave one more dead alias
 * in that file. Only the alias of this plugin's own probe session is removed, and only while the
 * file still reads as it did a moment ago: a bridge of a running task may store its own session
 * at the same moment, and that write must never be overwritten.
 */
function forgetProbeAlias(env, sessionId, probeDir) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  // The same folder the bridge uses (its utils.zcodeHomeDir).
  const file = path.join(env.ZCODE_HOME || path.join(env.HOME || env.USERPROFILE || '~', '.zcode'), 'v2', 'acp-lazy-sessions.json');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return; // not there: nothing was stored, or this bridge keeps its aliases elsewhere
    }
    let table;
    try {
      table = JSON.parse(text);
    } catch {
      return;
    }
    const record = table && typeof table === 'object' && !Array.isArray(table) ? table[sessionId] : null;
    if (!record || typeof record !== 'object') return;
    if (typeof record.cwd !== 'string' || path.normalize(record.cwd) !== path.normalize(probeDir)) return; // not this plugin's probe session
    delete table[sessionId];
    const tmp = `${file}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(table, null, 2), { mode: 0o600 });
      if (fs.readFileSync(file, 'utf8') !== text) {
        fs.rmSync(tmp, { force: true });
        continue; // someone wrote in the meantime: start over from the new content
      }
      fs.renameSync(tmp, file);
      return;
    } catch {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // nothing to clean
      }
      return;
    }
  }
}

/** The probe's rows in ZCode's session index (why they exist: zcode-index.js) go away with it. */
function forgetProbeRows(probeDir) {
  const result = index.removeUnregistered([probeDir]);
  if (result.ok) {
    if (result.removed) log(`removed ${result.removed} unused session row(s) of the probe from ZCode's index`);
  } else {
    log(`could not remove the probe's session rows from ZCode's index: ${result.reason}`);
  }
}

async function runDiscover() {
  const resolved = launch.resolveLaunch(PLUGIN_DIR);
  if (!resolved.ok) return unavailable(resolved);
  // The probe session belongs to a scratch folder, not to any of the user's projects.
  const configFile = launch.configFilePath();
  const probeDir = configFile ? path.join(path.dirname(configFile), 'probe') : path.join(os.tmpdir(), 'cindy-zcode-acp-probe');
  try {
    fs.mkdirSync(probeDir, { recursive: true });
  } catch (error) {
    return { ok: false, reason: 'probe-failed', message: `Could not create the probe folder: ${describe(error)}` };
  }
  const started = Date.now();
  let client;
  try {
    client = AcpClient.start(resolved.command, resolved.args, { cwd: probeDir, env: resolved.env }, CLIENT_INFO);
  } catch (error) {
    return { ok: false, reason: 'probe-failed', message: `Could not start the bridge: ${describe(error)}` };
  }
  children.add(client.child);
  log('discovering models');
  let sessionId = null;
  try {
    const initialized = await client.initialize(INIT_TIMEOUT_MS);
    const created = await client.request('session/new', { cwd: probeDir, mcpServers: [] }, SESSION_TIMEOUT_MS);
    sessionId = created && created.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new AcpError('session/new returned no session');

    // The list that comes with session/new is the bridge's provider registry. (The bridge may
    // republish it once a background probe finishes; that republish is not waited for — selecting
    // each model below reads its values from a live session anyway.)
    let options = Array.isArray(created.configOptions) ? created.configOptions : [];
    const timing = [`session ${Date.now() - started} ms`];

    const modelOption = findOption(options, 'model', ['model']);
    const entries = modelOption && Array.isArray(modelOption.options) ? modelOption.options : [];
    if (!entries.length) {
      return {
        ok: false,
        reason: 'no-models',
        message: 'ZCode offers no model for this account. Open the ZCode desktop app, sign in, then refresh.',
        messages: {
          en: 'ZCode offers no model for this account. Open the ZCode desktop app, sign in, then refresh.',
          'zh-CN': 'ZCode 当前账号没有可用模型。请打开 ZCode 桌面版确认已登录，然后重新检测。',
        },
      };
    }
    const current = typeof modelOption.currentValue === 'string' ? modelOption.currentValue : undefined;
    const provider = singleProviderName(modelOption);
    const models = [];
    const warnings = [];
    for (const entry of entries.slice(0, catalog.MAX_MODELS)) {
      const model = catalog.describeModel(entry, null, provider);
      if (!model || models.some((known) => known.id === model.id)) continue;
      // Reasoning levels are published for the current model only, so every other model is
      // selected once. That makes ZCode note the probe session in its session index; a session
      // that never gets a prompt leaves no conversation behind.
      let list = entry.value === current ? options : null;
      if (entry.value !== current) {
        try {
          const switched = await client.request('session/set_config_option', { sessionId, configId: modelOption.id, value: entry.value }, SWITCH_TIMEOUT_MS);
          if (switched && Array.isArray(switched.configOptions)) list = switched.configOptions;
          options = list || options;
        } catch (error) {
          warnings.push(`${model.name}: ${describe(error)}`);
        }
        timing.push(`${model.name} ${Date.now() - started} ms`);
      }
      models.push(catalog.describeModel(entry, list, provider));
    }
    const available = catalog.advertisedModes(options);
    log(`discovered ${models.length} model(s) in ${Date.now() - started} ms (${timing.join(', ')})${warnings.length ? `; ${warnings.length} could not be read` : ''}`);
    return {
      ok: true,
      models,
      modes: available,
      defaultMode: available.includes('default') ? 'default' : available[0],
      agentVersion: initialized && initialized.agentInfo ? text(initialized.agentInfo.version, 64) : undefined,
      appVersion: resolved.version || undefined,
      warnings,
    };
  } catch (error) {
    log(`discovery failed: ${describe(error)}`);
    const lastLine = client.stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop();
    return {
      ok: false,
      reason: 'probe-failed',
      message: describe(error),
      detail: lastLine ? `${describe(error)} | ${lastLine}`.slice(0, 300) : describe(error),
    };
  } finally {
    children.delete(client.child);
    await client.close();
    forgetProbeAlias(resolved.env, sessionId, probeDir);
    forgetProbeRows(probeDir);
  }
}

/** One discovery at a time; concurrent callers share it. */
function discover() {
  if (!discoverInflight) {
    discoverInflight = runDiscover().finally(() => {
      discoverInflight = null;
    });
  }
  return discoverInflight;
}

/* ───────────────────────── settings ───────────────────────── */

const CONFIG_ERRORS = ['not-absolute', 'not-found', 'not-runnable', 'write-failed'];

let configQueue = Promise.resolve();

/** Saves the settings, then reports what the engine looks like with them. */
async function applyConfig(params) {
  const input = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  const current = launch.readConfig();
  const usable = current.kind !== 'invalid' ? current : { zcodePath: null, nodePath: null, locale: null };
  const zcode = launch.cleanPathInput(input.zcodePath === undefined ? usable.zcodePath || '' : input.zcodePath);
  const node = launch.cleanPathInput(input.nodePath === undefined ? usable.nodePath || '' : input.nodePath);
  if (!zcode.ok || !node.ok) return { ok: false, error: 'not-absolute' };
  // A saved path is used as it is (never replaced by auto-detection), so it has to work first.
  if (zcode.path && !launch.resolveConfiguredZcode(zcode.path)) return { ok: false, error: 'not-found', field: 'zcodePath' };
  if (node.path && !launch.checkRuntimePath(node.path)) {
    return { ok: false, error: launch.isFile(node.path) ? 'not-runnable' : 'not-found', field: 'nodePath' };
  }
  const locale = input.locale === undefined ? usable.locale : input.locale;
  const saved = launch.writeConfig({ zcodePath: zcode.path, nodePath: node.path, locale: typeof locale === 'string' ? pickLocale(locale) : null });
  if (!saved.ok) return { ok: false, error: CONFIG_ERRORS.includes(saved.error) ? saved.error : 'write-failed' };
  return { ok: true, detection: status() };
}

/** Runs after any discovery that started with the previous settings, one save at a time. */
function setConfig(params) {
  const run = Promise.allSettled([discoverInflight, configQueue]).then(() => applyConfig(params));
  configQueue = run.catch(() => undefined);
  return run;
}

/** `detect`: the status, remembering the host language the page reports (for the bridge's prompts). */
function detect(params) {
  const requested = params && params.locale;
  if (typeof requested === 'string' && requested) launch.saveLocale(pickLocale(requested));
  return status();
}

/* ───────────────────────── JSON-RPC over stdio ───────────────────────── */

const METHODS = {
  detect: (params) => detect(params),
  discover: () => discover(),
  setConfig: (params) => setConfig(params),
};

function send(message) {
  const line = JSON.stringify(message);
  if (Buffer.byteLength(line) > 1024 * 1024) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Result too large' } });
    return;
  }
  process.stdout.write(`${line}\n`);
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async (line) => {
  const raw = line.trim();
  if (!raw) return;
  let request;
  try {
    request = JSON.parse(raw);
  } catch {
    return;
  }
  if (!request || typeof request !== 'object' || Array.isArray(request)) return;
  if (typeof request.id !== 'number' && typeof request.id !== 'string') return; // a notification; nothing to answer
  const method = METHODS[request.method];
  if (!method) {
    send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `Method not found: ${String(request.method).slice(0, 80)}` } });
    return;
  }
  try {
    send({ jsonrpc: '2.0', id: request.id, result: await method(request.params) });
  } catch (error) {
    send({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: describe(error) } });
  }
});

function stopChildren() {
  for (const child of children) launch.stopProcess(child, 'SIGKILL');
  children.clear();
}

/** The host closes stdin when it stops the worker; a discovery still running must not outlive it. */
function shutdown() {
  stopChildren();
  process.exit(0);
}

process.stdin.on('end', shutdown);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, shutdown);
process.on('exit', stopChildren);
