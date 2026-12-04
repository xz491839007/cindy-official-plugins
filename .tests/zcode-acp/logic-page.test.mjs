// Run: node --test .tests/zcode-acp/logic-page.test.mjs
//
// Why: main.js is the plugin's resident page. It asks the Node worker what ZCode can do and
// publishes the answer to Cindy (`PUT /harnesses`), so the engine shows up in the model picker
// with its models — and never with a wrong answer: a failed detection publishes nothing, a
// failed model listing keeps the previous list, and whatever comes from the worker is cut down
// to what Cindy accepts. It also answers the settings page over a BroadcastChannel.
// The page runs here in a context of its own with a mocked Cindy host; nothing is started.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { root } from './helpers.mjs';

const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

const DETECTED = {
  available: true,
  version: '4.1.2',
  path: '/ZCode/resources/glm/zcode.cjs',
  runtime: { path: '/node/bin/node', kind: 'node', version: '22.0.0' },
  configuredZcodePath: '',
  configuredNodePath: '',
  bridgeVersion: '0.103.1',
};
/** A listing as the worker sends it — with more than Cindy should ever get to see. */
const LISTED = {
  ok: true,
  models: [
    { id: 'account:plan\\GLM-A', name: 'GLM-A', description: 'Fast', group: 'Plan', efforts: ['max', 'low', 'turbo', 'high'], defaultEffort: 'max' },
    { id: 'account:plan\\GLM-B', name: 'GLM-B', efforts: ['low'], defaultEffort: 'xhigh' },
    { id: 'account:plan\\GLM-A', name: 'GLM-A again' },
    { name: 'a model without an id' },
    { id: 'x'.repeat(300), name: 'X' },
  ],
  modes: ['default', 'acceptEdits', 'plan'],
  defaultMode: 'default',
  agentVersion: '0.103.1',
  appVersion: '4.1.2',
  warnings: [],
};
/** The same listing as Cindy gets it. */
const MODELS = [
  { id: 'account:plan\\GLM-A', name: 'GLM-A', description: 'Fast', group: 'Plan', efforts: ['low', 'high', 'max'], defaultEffort: 'max' },
  { id: 'account:plan\\GLM-B', name: 'GLM-B', efforts: ['low'] },
  { id: 'x'.repeat(256), name: 'X' },
];
const MODES = ['default', 'acceptEdits', 'plan'];
const NOT_FOUND = 'ZCode was not found on this computer.';
const NOT_FOUND_ZH = '没有在这台电脑上找到 ZCode。';
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const UNAVAILABLE = { available: false, reason: 'not-installed', message: NOT_FOUND, messages: { en: NOT_FOUND, 'zh-CN': NOT_FOUND_ZH } };

/** Starts the page with a mocked host. `results` scripts what the worker answers, per method. */
function start(t, { saved = null, context = { uiLocale: 'en' }, harnessStatus = 200, harnessDown = false, results = {} } = {}) {
  const host = {
    saved,
    context,
    harnessStatus,
    harnessDown,
    results: { detect: [DETECTED], discover: [LISTED], setConfig: [{ ok: true, detection: DETECTED }], ...results },
    fetchCalls: [],
    nodeCalls: [],
    posted: [],
    listeners: [],
  };
  // An array with several answers hands them out one after the other; anything else is the answer.
  host.answer = (method, params) => {
    const script = host.results[method] ?? [];
    const value = Array.isArray(script) && script.length > 1 ? script.shift() : Array.isArray(script) ? script[0] : script;
    if (value instanceof Error) return Promise.reject(value);
    if (typeof value === 'function') return Promise.resolve({ ok: true, result: value(params) });
    if (value && value.ok === false && value.errorCode !== undefined) return Promise.resolve(value); // the worker itself failed
    return value === undefined ? Promise.reject(new Error(`nothing is scripted for ${method}`)) : Promise.resolve({ ok: true, result: value });
  };
  const response = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
  const sandbox = {
    console,
    fetch(url, init = {}) {
      host.fetchCalls.push({ url, init });
      if (url === '/kv') return Promise.resolve(init.method === 'PUT' ? response(200, {}) : response(host.saved === null ? 404 : 200, host.saved ?? null));
      if (url === '/harnesses') return host.harnessDown ? Promise.reject(new Error('the endpoint is down')) : Promise.resolve(response(host.harnessStatus, {}));
      return Promise.resolve(response(404, null));
    },
    cindy: {
      request: () => Promise.resolve({ ok: true, context: host.context }),
      node: {
        request: (request) => {
          // Kept as plain data of this realm: what the page made belongs to its own context.
          host.nodeCalls.push({ method: request.method, params: plain(request.params), timeoutMs: request.timeoutMs });
          return host.answer(request.method, request.params);
        },
      },
      onHostMessage: (handler) => { host.handler = handler; },
    },
    BroadcastChannel: class {
      constructor(name) { host.channelName = name; }
      addEventListener(type, listener) { host.listeners.push(listener); }
      postMessage(message) { host.posted.push(plain(message)); }
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'main.js' });
  return Object.assign(host, {
    /** What reached Cindy, in order. */
    publishes: () => host.fetchCalls.filter((call) => call.url === '/harnesses').map((call) => JSON.parse(call.init.body)),
    /** What the page last saved for its next start. */
    savedState: () => JSON.parse(host.fetchCalls.filter((call) => call.url === '/kv' && call.init.method === 'PUT').at(-1).init.body),
    snapshots: () => host.posted.filter((message) => message.type === 'snapshot'),
    asked: () => host.nodeCalls.map((call) => call.method),
    /** The settings page sends a message. */
    page: (message) => { for (const listener of host.listeners) listener({ data: message }); },
    /** Cindy sends a host event. */
    host: (message) => host.handler(message),
  });
}

/** Lets the page finish everything it started. */
async function settle() {
  for (let round = 0; round < 12; round += 1) await new Promise((resolve) => setImmediate(resolve));
}
const startSettled = async (t, options) => {
  const host = start(t, options);
  await settle();
  return host;
};

describe('what the page does at start', () => {
  test('detects ZCode, publishes the engine, then reads the models once and publishes them too', async (t) => {
    const host = await startSettled(t);
    assert.equal(host.channelName, 'cindy-zcode-acp');
    assert.deepEqual(host.asked(), ['detect', 'discover']);
    assert.deepEqual(host.nodeCalls[0].params, { locale: 'en' });
    assert.deepEqual(host.publishes(), [
      { harnesses: [{ id: 'zcode', available: true, version: '4.1.2' }] },
      { harnesses: [{ id: 'zcode', available: true, version: '4.1.2', models: MODELS, modes: MODES, defaultMode: 'default' }] },
    ]);
    const state = host.savedState();
    assert.deepEqual(state.models, MODELS, 'only what Cindy accepts is kept');
    assert.deepEqual(state.modes, MODES);
    assert.equal(state.defaultMode, 'default');
    assert.ok(Math.abs(state.modelsListedAt - Date.now()) < 60_000);
    // The page never polls.
    await settle();
    assert.deepEqual(host.asked(), ['detect', 'discover']);
  });

  test('a list saved earlier is published again without waking ZCode, and read afresh when it is old', async (t) => {
    const fresh = await startSettled(t, { saved: { models: MODELS, modes: MODES, defaultMode: 'default', modelsListedAt: Date.now() } });
    assert.deepEqual(fresh.asked(), ['detect'], 'the list was read a moment ago');
    assert.deepEqual(fresh.publishes(), [{ harnesses: [{ id: 'zcode', available: true, version: '4.1.2', models: MODELS, modes: MODES, defaultMode: 'default' }] }]);

    const stale = await startSettled(t, { saved: { models: MODELS, modes: MODES, defaultMode: 'plan', modelsListedAt: Date.now() - 7 * 60 * 60 * 1000 } });
    assert.deepEqual(stale.asked(), ['detect', 'discover'], 'the list is from an earlier session');
    assert.equal(stale.publishes().at(-1).harnesses[0].defaultMode, 'default');
  });

  test('when the detection itself fails, nothing is published', async (t) => {
    const host = await startSettled(t, { results: { detect: new Error('the Node runtime is unavailable') } });
    assert.deepEqual(host.publishes(), []);
    assert.deepEqual(host.asked(), ['detect'], 'the models are not asked for');
    host.page({ type: 'detect-request', reqId: 'later' });
    await settle();
    assert.equal(host.snapshots().at(-1).ok, false);
    assert.equal(host.snapshots().at(-1).error, 'the Node runtime is unavailable');
    host.host({ type: 'harnesses-refresh-requested' });
    await settle();
    assert.deepEqual(host.publishes(), [], 'and a refresh does not change that');
  });

  test('a failure of the worker itself is kept as the error', async (t) => {
    const host = await startSettled(t, { results: { detect: { ok: false, errorCode: 'worker-exited' } } });
    assert.deepEqual(host.publishes(), []);
    host.page({ type: 'detect-request', reqId: 'r' });
    await settle();
    assert.equal(host.snapshots().at(-1).error, 'worker-exited');
  });

  test('at most 200 models are published', async (t) => {
    const many = Array.from({ length: 205 }, (_, index) => ({ id: `m${index}`, name: `Model ${index}` }));
    const host = await startSettled(t, { results: { discover: { ...LISTED, models: many, modes: ['default'] } } });
    const published = host.publishes().at(-1).harnesses[0];
    assert.equal(published.models.length, 200);
    assert.equal(published.models[0].name, 'Model 0');
    assert.deepEqual(published.modes, ['default']);
  });
});

describe('what Cindy is told', () => {
  test('a ZCode that cannot run is published with its reason, in the language of the host', async (t) => {
    const host = await startSettled(t, { results: { detect: { ...UNAVAILABLE, detail: 'looked here and there' } } });
    assert.deepEqual(host.publishes(), [{ harnesses: [{ id: 'zcode', available: false, reason: 'not-installed', message: NOT_FOUND }] }]);
    assert.deepEqual(host.asked(), ['detect'], 'no models are asked for');

    host.host({ type: 'host-context-changed', context: { uiLocale: 'zh-CN' } });
    await settle();
    assert.equal(host.posted.filter((message) => message.type === 'locale-changed').length, 1, 'the settings page hears of it');
    assert.deepEqual(host.publishes().at(-1), { harnesses: [{ id: 'zcode', available: false, reason: 'not-installed', message: NOT_FOUND_ZH }] });
    host.host({ type: 'host-context-changed', context: { uiLocale: 'zh-CN' } });
    await settle();
    assert.equal(host.publishes().length, 2, 'the same language again is not published again');

    host.page({ type: 'detect-request', reqId: 's' });
    await settle();
    const seen = host.snapshots().at(-1);
    assert.equal(seen.result.detail, 'looked here and there', 'what helps diagnosing it goes to the settings page');
    assert.equal(seen.modelsProblem, 'not-installed');
    assert.equal(seen.modelsDetail, 'looked here and there');
  });

  test('the engine is published in Chinese when the host is Chinese from the start', async (t) => {
    const host = await startSettled(t, { context: { uiLocale: 'zh-CN' }, results: { detect: UNAVAILABLE } });
    assert.equal(host.publishes()[0].harnesses[0].message, NOT_FOUND_ZH);
    assert.deepEqual(host.nodeCalls[0].params, { locale: 'zh-CN' });
  });

  test('what the host answered to a publication is kept for the settings page', async (t) => {
    const expected = { 200: 'published', 404: 'unsupported', 405: 'unsupported', 501: 'unsupported', 403: 'not-enabled', 500: 'failed' };
    for (const [status, result] of Object.entries(expected)) {
      const host = await startSettled(t, { harnessStatus: Number(status) });
      host.page({ type: 'detect-request', reqId: 'r' });
      await settle();
      assert.equal(host.snapshots().at(-1).publish.status, result, `HTTP ${status}`);
    }
    const down = await startSettled(t, { harnessDown: true });
    down.page({ type: 'detect-request', reqId: 'r' });
    await settle();
    assert.deepEqual(down.snapshots().at(-1).publish, { status: 'failed' }, 'a request that does not get through');
  });
});

describe('reading the models', () => {
  test('a failed listing keeps the previous list and says why, in the language of the host', async (t) => {
    const host = await startSettled(t);
    const told = host.publishes().at(-1).harnesses[0];
    host.results.discover = { ok: false, reason: 'no-models', messages: { en: 'No model for this account.', 'zh-CN': '这个账号没有模型。' } };
    host.page({ type: 'detect-request', reqId: 'again' }); // the page's "check again" always reads the models
    await settle();
    const snapshot = host.snapshots().at(-1);
    assert.equal(snapshot.reqId, 'again');
    assert.equal(snapshot.modelsProblem, 'no-models');
    assert.equal(snapshot.modelsDetail, 'No model for this account.');
    assert.deepEqual(snapshot.models, MODELS, 'the previous list stays');
    assert.deepEqual(host.publishes().at(-1).harnesses[0], told, 'and so does what Cindy was told');

    host.host({ type: 'host-context-changed', context: { locale: 'zh-CN' } });
    host.page({ type: 'detect-request', reqId: 'again-zh' });
    await settle();
    assert.equal(host.snapshots().at(-1).modelsDetail, '这个账号没有模型。');

    host.results.discover = new Error('the worker went away');
    host.page({ type: 'detect-request', reqId: 'once-more' });
    await settle();
    assert.equal(host.snapshots().at(-1).modelsProblem, 'probe-failed');
    assert.equal(host.snapshots().at(-1).modelsDetail, 'the worker went away');
    assert.deepEqual(host.snapshots().at(-1).models, MODELS);
  });

  test('a list of models without any is reported as such', async (t) => {
    const host = await startSettled(t, { results: { discover: { ...LISTED, models: [] } } });
    assert.deepEqual(host.publishes().at(-1).harnesses[0], { id: 'zcode', available: true, version: '4.1.2', modes: MODES, defaultMode: 'default' }, 'no models are invented');
    host.page({ type: 'detect-request', reqId: 'r' });
    await settle();
    assert.equal(host.snapshots().at(-1).modelsProblem, 'no-models');
  });

  test('working modes Cindy does not know are dropped, and the order of the worker is kept', async (t) => {
    const host = await startSettled(t, { results: { discover: { ...LISTED, modes: ['plan', 'yolo', 'acceptEdits', 'plan', 'default'] } } });
    assert.deepEqual(host.publishes().at(-1).harnesses[0].modes, ['plan', 'acceptEdits', 'default']);
    assert.equal(host.publishes().at(-1).harnesses[0].defaultMode, 'default', 'a default among them is kept');
    host.results.discover = { ...LISTED, modes: ['plan', 'yolo'], defaultMode: 'yolo' };
    host.page({ type: 'detect-request', reqId: 'modes' });
    await settle();
    assert.deepEqual(host.publishes().at(-1).harnesses[0].modes, ['plan']);
    assert.equal(host.publishes().at(-1).harnesses[0].defaultMode, undefined, 'a default Cindy does not have is not passed on');
  });

  test('the model picker reads the models again only when they are ten minutes old or older', async (t) => {
    const host = await startSettled(t, { saved: { models: MODELS, modes: MODES, modelsListedAt: Date.now() - 11 * 60 * 1000 } });
    assert.deepEqual(host.asked(), ['detect'], 'the saved list is recent enough to be reused at start');
    host.host({ type: 'harnesses-refresh-requested' }); // Cindy is about to show a model picker
    await settle();
    assert.deepEqual(host.asked(), ['detect', 'detect', 'discover']);
    host.host({ type: 'harnesses-refresh-requested' });
    await settle();
    assert.deepEqual(host.asked(), ['detect', 'detect', 'discover', 'detect'], 'just read: not again');
  });

  test('only a changed list is published again', async (t) => {
    const host = await startSettled(t);
    assert.equal(host.publishes().length, 2);
    host.page({ type: 'detect-request', reqId: 'same' });
    await settle();
    assert.equal(host.publishes().length, 3, 'the engine itself is published again after a detection');
    host.results.discover = { ...LISTED, models: [{ id: 'only', name: 'Only' }] };
    host.page({ type: 'detect-request', reqId: 'changed' });
    await settle();
    assert.deepEqual(host.publishes().at(-1).harnesses[0].models, [{ id: 'only', name: 'Only' }]);
  });
});

describe('the settings page', () => {
  test('each request is acknowledged and answered once, however often it is resent', async (t) => {
    const host = await startSettled(t);
    const before = host.posted.length;
    host.page({ type: 'detect-request', reqId: 'r1' });
    await settle();
    assert.deepEqual(host.posted.slice(before).filter((message) => message.type === 'ack'), [{ type: 'ack', reqId: 'r1' }]);
    const answered = host.snapshots().filter((message) => message.reqId === 'r1');
    assert.equal(answered.length, 1);
    assert.equal(answered[0].ok, true);
    assert.equal(answered[0].locale, 'en');
    assert.deepEqual(answered[0].models, MODELS);
    assert.deepEqual(answered[0].modes, MODES);
    assert.deepEqual(answered[0].result, DETECTED);
    assert.deepEqual(host.asked(), ['detect', 'discover', 'detect', 'discover'], '"check again" detects and reads the models again');

    const after = host.posted.length;
    host.page({ type: 'detect-request', reqId: 'r1' }); // resent until acknowledged
    await settle();
    assert.equal(host.posted.length, after, 'the same request is not answered twice');
    for (const ignored of [{ type: 'detect-request' }, { type: 'detect-request', reqId: 42 }, { type: 'unknown', reqId: 'u' }, { type: 'snapshot', reqId: 's' }, null, 'text']) host.page(ignored);
    await settle();
    assert.equal(host.posted.length, after);
  });

  test('saves the paths of the page, then detects and lists the models again for them', async (t) => {
    const host = await startSettled(t);
    host.page({ type: 'config-request', reqId: 'c1', zcodePath: ' /chosen/ZCode ', nodePath: '' });
    await settle();
    assert.deepEqual(host.nodeCalls.find((call) => call.method === 'setConfig').params, { zcodePath: ' /chosen/ZCode ', nodePath: '', locale: 'en' });
    assert.deepEqual(host.asked(), ['detect', 'discover', 'detect', 'setConfig', 'discover'], 'what was read for the old paths is not reused');
    const answered = host.snapshots().find((message) => message.reqId === 'c1');
    assert.equal(answered.ok, true);
    assert.equal(Object.hasOwn(answered, 'configError'), false);
    // Twice at start, once for the detection the save starts with, once for what was saved, once for the new models.
    assert.equal(host.publishes().length, 5, 'the engine is published again: the saved paths may have changed what runs');
  });

  test('a path that cannot be saved comes back with the reason and the field', async (t) => {
    const host = await startSettled(t);
    host.results.setConfig = { ok: false, error: 'not-found', field: 'zcodePath' };
    host.page({ type: 'config-request', reqId: 'c2', zcodePath: '/gone', nodePath: '' });
    await settle();
    assert.deepEqual(host.snapshots().find((message) => message.reqId === 'c2').configError, { code: 'not-found', field: 'zcodePath' });
    host.results.setConfig = { ok: false, error: 'something-new' };
    host.page({ type: 'config-request', reqId: 'c3', zcodePath: '/gone', nodePath: '' });
    await settle();
    assert.deepEqual(host.snapshots().find((message) => message.reqId === 'c3').configError, { code: 'failed', field: null }, 'a reason the page does not know is still an error');
    host.results.setConfig = new Error('the worker went away');
    host.page({ type: 'config-request', reqId: 'c4', zcodePath: '/gone', nodePath: '' });
    await settle();
    assert.deepEqual(host.snapshots().find((message) => message.reqId === 'c4').configError, { code: 'failed', field: null });
  });

  test('what the page shows of the worker\'s answer is cut down like what it publishes', async (t) => {
    const host = await startSettled(t, { results: { detect: { ...DETECTED, path: 'p'.repeat(2000), version: 'v'.repeat(100) } } });
    host.page({ type: 'detect-request', reqId: 'r' });
    await settle();
    const result = host.snapshots().at(-1).result;
    assert.equal(result.path.length, 1024);
    assert.equal(result.version.length, 64);
    assert.deepEqual(host.publishes()[0].harnesses[0].version.length, 64);
  });
});
