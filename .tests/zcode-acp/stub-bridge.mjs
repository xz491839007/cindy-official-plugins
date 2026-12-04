// A stand-in for the ACP bridge the ZCode plugin bundles (adapter/dist/zcode-acp-server.mjs).
//
// The tests copy this file into a scratch copy of the plugin under that path, so worker.js and
// zcode-acp.js run there unchanged. It speaks the same newline-delimited JSON-RPC and never
// starts ZCode: every answer is fixed, and no model is called.
//   STUB_BRIDGE_LOG         a file that receives one JSON line per request and per answer
//   STUB_BRIDGE_STATE_DIR   a folder that plays ~/.zcode: on `session/new` the stub keeps the
//                           alias of the session it handed out there, and — with `node:sqlite` —
//                           a session index, like the real bridge and ZCode do.
// The `test/*` methods exist for the tests only.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const LOG = process.env.STUB_BRIDGE_LOG || '';
const STATE = process.env.STUB_BRIDGE_STATE_DIR || '';
const SESSION = 'stub-session-1';
const MODES = ['build', 'edit', 'plan'];
// STUB_BRIDGE_MODELS=none        an account without any model
// STUB_BRIDGE_FAIL_SWITCH=1     selecting another model fails, as it can for a real account
const MODELS = process.env.STUB_BRIDGE_MODELS === 'none' ? [] : ['account:plan\\Model-One', 'account:plan\\Model-Two'];

/** Writes one line; resolves once it is on its way, so nothing is lost when the stub exits right after. */
const send = (message) => new Promise((resolve) => process.stdout.write(`${JSON.stringify(message)}\n`, resolve));
const note = (entry) => {
  if (LOG) fs.appendFileSync(LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
};

{
  // How the plugin started this stub: the script, the working folder and the variables that matter.
  const names = ['ZCODE_BIN', 'ZCODE_NODE', 'ZCODE_ACP_RUNTIME', 'ZCODE_ACP_MODE', 'ZCODE_ACP_LANG', 'ZCODE_HOME', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE'];
  const vars = {};
  for (const name of names) if (process.env[name] !== undefined) vars[name] = process.env[name];
  note({ started: { script: process.argv[1], execArgv: process.execArgv, cwd: process.cwd(), env: vars } });
}

/** The bridge's provider list and working modes, as they look with `model` selected. */
function configOptions(model) {
  const first = model === MODELS[0];
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: model,
      options: MODELS.map((value, index) => ({
        value,
        name: value.split('\\').pop(),
        description: `The ${value.split('\\').pop()} model`,
        // Only the first entry names its group; the second takes the account's name.
        ...(index === 0 ? { group: 'Plan account' } : {}),
      })),
      _meta: { zcode: { providers: [{ id: 'plan', name: 'Plan', selectable: true }] } },
    },
    { id: 'mode', name: 'Mode', category: 'mode', currentValue: 'build', options: MODES.map((value) => ({ value, name: value })) },
    {
      id: 'thought',
      name: 'Thought',
      category: 'thought_level',
      currentValue: first ? 'high' : 'max',
      options: (first ? ['low', 'high', 'max'] : ['high', 'max', 'turbo']).map((value) => ({ value, name: value })),
    },
  ];
}

/** The real bridge stores an alias for every session it hands out, and never drops a used one. */
function keepAlias(cwd) {
  if (!STATE) return;
  const file = path.join(STATE, 'v2', 'acp-lazy-sessions.json');
  let table = {};
  try {
    table = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* the first alias */
  }
  table[SESSION] = { cwd, createdAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(table, null, 2));
}

/** ZCode notes every session in its index, exactly under the folder it was given. */
function keepIndexRows(cwd) {
  if (!STATE) return;
  const emitWarning = process.emitWarning;
  process.emitWarning = () => {};
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    return; // this runtime has no built-in SQLite: no index to write
  } finally {
    process.emitWarning = emitWarning;
  }
  fs.mkdirSync(path.join(STATE, 'v2'), { recursive: true });
  const db = new DatabaseSync(path.join(STATE, 'v2', 'tasks-index.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS tasks (workspace_key TEXT NOT NULL, task_id TEXT NOT NULL, host_id TEXT, cli_created_at TEXT, title TEXT)');
  const insert = db.prepare('INSERT OR REPLACE INTO tasks (workspace_key, task_id, host_id, cli_created_at, title) VALUES (?, ?, ?, ?, ?)');
  const rows = [
    [cwd, 'probe-task', null, null, 'probe'],
    [cwd.replace(/\\/g, '/'), 'probe-task-forward-slashes', null, null, 'probe'],
    [path.join(STATE, 'other-project'), 'other-task', null, null, 'other'],
    [cwd, 'registered-task', 'desktop-host', null, 'registered'],
  ];
  for (const row of rows) insert.run(...row);
  db.close();
}

let asked = 0;
/** The requests this stub made to its client, by id: the client's answer ends the `test/ask-client` request with that id. */
const outstanding = new Map();
const handlers = {
  initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'stub-bridge', version: '0.0.0' } }),
  'session/new': (params) => {
    keepAlias(params.cwd);
    keepIndexRows(params.cwd);
    return { sessionId: SESSION, configOptions: configOptions(MODELS[0]) };
  },
  'session/load': () => ({ sessionId: SESSION, configOptions: configOptions(MODELS[0]) }),
  'session/set_config_option': (params) => {
    if (process.env.STUB_BRIDGE_FAIL_SWITCH) throw { code: -32000, message: 'cannot switch', data: { details: 'The account does not offer this model right now.' } };
    return { configOptions: configOptions(params.value) };
  },
  'session/set_mode': () => ({}),
  'session/prompt': () => ({ stopReason: 'end_turn' }),
  'test/echo': (params) => ({ params }),
  'test/raw': () => ({ line: handlers.line }),
  'test/notify': (params) => send({ jsonrpc: '2.0', method: 'session/update', params }).then(() => ({})),
  'test/emit': (params) => new Promise((resolve) => process.stdout.write(params.line, resolve)).then(() => ({})),
  'test/ask-client': (params, message) => {
    asked += 1;
    const id = 9000 + asked;
    outstanding.set(id, message.id);
    send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: SESSION, toolCall: { toolCallId: 'call-1' }, options: [{ optionId: 'allow', name: 'Allow' }] } });
    return null; // answered when the client has answered the stub's request
  },
  'test/fail': () => {
    throw { code: -32000, message: 'stub failure', data: { details: 'The stub refused on purpose.' } };
  },
  'test/stderr': (params) => {
    process.stderr.write(params.text);
    return {};
  },
  'test/exit': (params) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: params.lastWords } } } })
    .then(() => { note({ exit: params.code }); process.exit(params.code); }),
  'test/hang': () => null,
};

/** Answers a request; a handler returns `null` when there is no answer (now or ever). */
async function answer(message) {
  const handler = handlers[message.method];
  const id = message.id;
  if (!handler) {
    await send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(message.method).slice(0, 80)}` } });
    return;
  }
  try {
    const result = await handler(message.params || {}, message);
    if (result !== null) await send({ jsonrpc: '2.0', id, result });
  } catch (error) {
    const info = error && typeof error === 'object' && error.code !== undefined ? error : { code: -32603, message: String(error && error.message ? error.message : error) };
    await send({ jsonrpc: '2.0', id, error: { code: info.code, message: info.message, ...(info.data ? { data: info.data } : {}) } });
  }
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  const raw = line.trim();
  if (!raw) return;
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (!message || typeof message !== 'object') return;
  if (typeof message.method === 'string') {
    handlers.line = raw;
    note({ method: message.method, params: message.params });
    if (message.id !== undefined) answer(message);
    return;
  }
  // A reply of the client to a request this stub made.
  if (message.id !== undefined && outstanding.has(message.id)) {
    const owner = outstanding.get(message.id);
    outstanding.delete(message.id);
    note({ clientAnswer: message });
    send({ jsonrpc: '2.0', id: owner, result: { answer: message } });
  }
});

process.stdin.on('end', () => {
  note({ closed: true });
  process.exit(0);
});
