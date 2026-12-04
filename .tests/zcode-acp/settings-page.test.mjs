// Run: node --test .tests/zcode-acp/settings-page.test.mjs
//
// Why: the settings page (settings.html + settings.js) is written by the plugin itself, so it has
// to follow Cindy's rules without the host's help: the text of the page comes in the four
// languages of the plugin repository and never from the browser's language, every sentence that
// the page can show exists in each of them, and whatever the page shows is either what the logic
// page reported or "not detected yet" — never a guess.
// The page runs here in a context of its own with a small fake of the document, of fetch, of the
// BroadcastChannel and of the clock. Nothing is started.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { root } from './helpers.mjs';

const source = fs.readFileSync(path.join(root, 'settings.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'settings.html'), 'utf8');
const LANGUAGES = ['en', 'zh-CN', 'ja', 'ko'];

/** The texts of the page, in every language, straight from the source. */
const TEXT = (() => {
  const start = source.indexOf('const TEXT = ');
  const end = source.indexOf('\n  };\n\n  const $ =', start);
  assert.ok(start > 0 && end > start, 'settings.js keeps its texts in one object');
  return vm.runInNewContext(`(${source.slice(start + 'const TEXT = '.length, end + 4)})`);
})();

/** Just enough of a document for the page: every element with an id or a text key of settings.html. */
function fakeDocument() {
  const byId = new Map();
  const withText = [];
  for (const match of html.matchAll(/<([a-z]+)\b([^>]*)>/g)) {
    const attrs = {};
    for (const attr of match[2].matchAll(/([a-z-]+)(?:="([^"]*)")?/g)) attrs[attr[1]] = attr[2] ?? '';
    if (!('id' in attrs) && !('data-text' in attrs)) continue;
    const element = {
      dataset: {}, textContent: '', hidden: false, disabled: false, value: '', placeholder: '', focused: 0, handlers: {},
      addEventListener(type, listener) { (this.handlers[type] ||= []).push(listener); },
      fire(type, event = {}) { for (const listener of this.handlers[type] || []) listener(event); },
      click() { this.fire('click'); },
      focus() { this.focused += 1; },
    };
    for (const [name, value] of Object.entries(attrs)) {
      if (name === 'data-text') element.dataset.text = value;
      else if (name === 'hidden') element.hidden = true;
      else if (name === 'disabled') element.disabled = true;
      else element[name] = value;
    }
    if ('id' in attrs) byId.set(attrs.id, element);
    if ('data-text' in attrs) withText.push(element);
  }
  return {
    document: {
      documentElement: { lang: '' },
      getElementById: (id) => byId.get(id) || null,
      querySelectorAll: (selector) => (selector === '[data-text]' ? withText : []),
    },
    byId,
    withText,
  };
}

/** A clock the test turns by hand, so that resending and timing out do not take real time. */
function clock() {
  let now = 0;
  let next = 0;
  const timers = new Map();
  const schedule = (fn, ms, every) => {
    next += 1;
    timers.set(next, { at: now + ms, every, fn });
    return next;
  };
  const forget = (id) => timers.delete(id);
  return {
    setTimeout: (fn, ms) => schedule(fn, ms, 0),
    clearTimeout: forget,
    setInterval: (fn, ms) => schedule(fn, ms, ms || 1),
    clearInterval: forget,
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= until).sort((left, right) => left[1].at - right[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        now = timer.at;
        if (timer.every) timer.at += timer.every;
        else timers.delete(id);
        timer.fn();
      }
      now = until;
    },
    pending: () => timers.size,
  };
}

/** The page in its own context. */
function start(t, { context = { uiLocale: 'en' }, contextFails = false, wakeFails = false, manageStatus = 200, openStatus = 200, noChannel = false } = {}) {
  const { document, byId, withText } = fakeDocument();
  const time = clock();
  const host = { context, contextFails, wakeFails, manageStatus, openStatus, fetches: [], posted: [], listeners: [] };
  const response = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
  const sandbox = {
    console,
    document,
    crypto: globalThis.crypto,
    setTimeout: time.setTimeout,
    clearTimeout: time.clearTimeout,
    setInterval: time.setInterval,
    clearInterval: time.clearInterval,
    fetch(url, init = {}) {
      host.fetches.push({ url, init });
      if (url === '/app-context') return host.contextFails ? Promise.reject(new Error('no context')) : Promise.resolve(response(200, { context: host.context }));
      if (url === '/wake') return host.wakeFails ? Promise.reject(new Error('the logic page is asleep')) : Promise.resolve(response(200, {}));
      if (url === '/harnesses/open-settings') return Promise.resolve(response(init.method === 'POST' ? host.openStatus : host.manageStatus, {}));
      return Promise.resolve(response(404, null));
    },
  };
  if (!noChannel) {
    sandbox.BroadcastChannel = class {
      constructor(name) { host.channelName = name; }
      addEventListener(type, listener) { host.listeners.push(listener); }
      postMessage(message) { host.posted.push(JSON.parse(JSON.stringify(message))); }
    };
  }
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'settings.js' });
  return Object.assign(host, {
    /** An element of settings.html by its id. */
    $: (id) => byId.get(id),
    withText,
    time,
    /** The logic page sends a message. */
    hear: (message) => { for (const listener of host.listeners) listener({ data: message }); },
    /** What the page asked of the logic page, by type. */
    requests: (type) => host.posted.filter((message) => message.type === type),
    /** The logic page answers the page's last request with a state of the engine. */
    answer: (state = {}) => host.hear({ ...READY, reqId: host.requests('detect-request').at(-1)?.reqId, ...state }),
  });
}

/** Lets the page finish the requests it started. */
async function settle() {
  for (let round = 0; round < 8; round += 1) await new Promise((resolve) => setImmediate(resolve));
}
const startSettled = async (t, options) => {
  const page = start(t, options);
  await settle();
  return page;
};

const DETECTED = {
  available: true,
  version: '4.1.2',
  path: 'C:\\ZCode\\resources\\glm\\zcode.cjs',
  runtime: { path: 'C:\\node\\node.exe', kind: 'node', version: '22.1.0' },
  configuredZcodePath: '',
  configuredNodePath: '',
  bridgeVersion: '0.103.1',
};
const MODELS = [
  { id: 'glm-54', name: 'GLM-5.4', efforts: ['low', 'high', 'max'] },
  { id: 'glm-53', name: 'GLM-5.3', efforts: ['low', 'high'] },
];
const READY = {
  type: 'snapshot',
  ok: true,
  locale: 'en',
  result: DETECTED,
  models: MODELS,
  modes: ['default', 'acceptEdits', 'plan'],
  modelsProblem: null,
  modelsInflight: false,
  publish: { status: 'published' },
  checkedAt: 1761820800000,
};

describe('the texts of the page', () => {
  test('exist in the four languages of the plugin repository, all of them', () => {
    assert.deepEqual(Object.keys(TEXT).sort(), [...LANGUAGES].sort());
    const keys = Object.keys(TEXT.en).sort();
    for (const language of LANGUAGES) {
      assert.deepEqual(Object.keys(TEXT[language]).sort(), keys, `${language} has the same sentences`);
      for (const key of keys) assert.equal(typeof TEXT[language][key], 'string', `${language}.${key}`);
      assert.ok(Object.values(TEXT[language]).every((text) => text.trim().length > 0), language);
    }
    // Every text of settings.html has a sentence in every language.
    const inHtml = [...html.matchAll(/data-text="([^"]+)"/g)].map((match) => match[1]);
    assert.ok(inHtml.length > 10);
    for (const key of inHtml) for (const language of LANGUAGES) assert.equal(typeof TEXT[language][key], 'string', `${language}.${key} is shown in the page`);
    // The page does not choose its language from the browser.
    assert.doesNotMatch(source, /navigator\.(language|languages)/);
    assert.doesNotMatch(html, /navigator\.(language|languages)/);
    // A reason for a path that could not be saved has its own sentence.
    for (const code of ['not-absolute', 'not-found', 'not-runnable', 'write-failed', 'failed']) {
      for (const language of LANGUAGES) assert.notEqual(TEXT[language][`config-${code}`], undefined, `${language}: ${code}`);
    }
  });

  test('the page is shown in the language Cindy reports, and in English for any other', async (t) => {
    for (const [reported, language] of [['en', 'en'], ['en-US', 'en'], ['zh-CN', 'zh-CN'], ['zh-TW', 'zh-CN'], ['ja', 'ja'], ['ko', 'ko'], ['fr', 'en'], ['', 'en'], [null, 'en']]) {
      const page = await startSettled(t, { context: { uiLocale: reported } });
      assert.equal(page.$('badge').textContent, TEXT[language].badgeChecking, String(reported));
      assert.equal(page.$('save').textContent, TEXT[language].save, String(reported));
      assert.equal(page.withText.every((element) => element.textContent === TEXT[language][element.dataset.text]), true, String(reported));
      // It asked for a detection, whatever the language.
      assert.equal(page.requests('detect-request').length, 1, String(reported));
      assert.equal(page.fetches.filter((call) => call.url === '/app-context').length, 1);
    }
  });

  test('the language also comes through a field named `locale`', async (t) => {
    const page = await startSettled(t, { context: { locale: 'zh-CN' } });
    assert.equal(page.$('save').textContent, TEXT['zh-CN'].save);
  });

  test('without an answer from the host the page is English, and still asks for a detection', async (t) => {
    const page = await startSettled(t, { context: { uiLocale: 'ja' }, contextFails: true });
    assert.equal(page.$('save').textContent, TEXT.en.save);
    assert.equal(page.requests('detect-request').length, 1);
  });
});

describe('asking the logic page', () => {
  test('a request is resent until it is acknowledged, then not any more', async (t) => {
    const page = await startSettled(t);
    const first = page.requests('detect-request')[0];
    assert.match(first.reqId, /^settings-[0-9a-f]{16}$/, 'a random id from the Web Crypto API, so an answer can be matched to its request');
    // First what this Cindy offers, then the language of the host, then the logic page is woken.
    assert.deepEqual(page.fetches.map((call) => call.url), ['/harnesses/open-settings', '/app-context', '/wake']);
    page.time.advance(650);
    page.time.advance(650);
    assert.equal(page.requests('detect-request').length, 3, 'resent every 650 ms');
    assert.equal(page.requests('detect-request')[2].reqId, first.reqId);
    page.hear({ type: 'ack', reqId: 'someone-elses' });
    page.time.advance(650);
    assert.equal(page.requests('detect-request').length, 4, 'an acknowledgement of another request does not count');
    page.hear({ type: 'ack', reqId: first.reqId });
    page.time.advance(60_000);
    assert.equal(page.requests('detect-request').length, 4, 'acknowledged: the answer is waited for');
    assert.equal(page.time.pending(), 1, 'only the time limit is still running');
    page.time.advance(120_000);
    assert.equal(page.time.pending(), 0, 'and gives up after two minutes');
    assert.equal(page.$('config-hint').textContent, '', 'nothing misleading is said for a detection that stayed out');
  });

  test('a new request ids are never alike', async (t) => {
    const page = await startSettled(t);
    const ids = new Set([page.requests('detect-request')[0].reqId]);
    for (let round = 0; round < 30; round += 1) {
      page.$('recheck').click();
      await settle();
      ids.add(page.requests('detect-request').at(-1).reqId);
    }
    assert.equal(ids.size, 31);
  });

  test('without a BroadcastChannel nothing can be asked, and the page says so by its buttons', async (t) => {
    const page = await startSettled(t, { noChannel: true });
    assert.deepEqual(page.posted, []);
    assert.equal(page.$('badge').textContent, TEXT.en.badgeChecking);
    for (const id of ['save', 'auto', 'recheck']) assert.equal(page.$(id).disabled, true, id);
  });

  test('a failing wake-up call does not stop the request', async (t) => {
    const page = await startSettled(t, { wakeFails: true });
    assert.equal(page.requests('detect-request').length, 1);
  });
});

describe('what the page shows', () => {
  test('before the first answer: nothing is claimed', async (t) => {
    const page = await startSettled(t);
    const text = TEXT.en;
    assert.equal(page.$('badge').textContent, text.badgeChecking);
    assert.equal(page.$('status-note').textContent, text.checking);
    assert.equal(page.$('zcode-path').textContent, text['fact-unknown']);
    assert.equal(page.$('runtime').textContent, text['fact-unknown']);
    assert.equal(page.$('models').textContent, text['fact-unknown']);
    assert.equal(page.$('save').disabled, true);
    assert.equal(page.$('auto').hidden, true);
    assert.equal(page.$('manage').hidden, true, 'only where this Cindy can open its own page for the engine');
  });

  test('a working ZCode: version, file, runtime and models as they were found', async (t) => {
    const page = await startSettled(t);
    const listed = Date.now();
    page.answer({ modelsListedAt: listed });
    const text = TEXT.en;
    assert.equal(page.$('badge').textContent, `${text.badgeReady} · 4.1.2`);
    assert.equal(page.$('badge').dataset.tone, 'success');
    assert.equal(page.$('status-note').hidden, true);
    assert.equal(page.$('zcode-path').textContent, DETECTED.path);
    assert.equal(page.$('runtime').textContent, 'Node.js 22.1.0');
    const time = new Date(listed).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit' });
    assert.equal(page.$('models').textContent, '2 models — GLM-5.4, GLM-5.3 · reasoning levels low / high / max · read ' + time);
    assert.equal(page.$('versions').textContent, 'zcode-acp-server 0.103.1 ·');
    // The path fields are empty (auto-detect) and show what auto-detect found.
    assert.equal(page.$('zcode-input').value, '');
    assert.equal(page.$('zcode-input').placeholder, DETECTED.path);
    assert.equal(page.$('node-input').placeholder, DETECTED.runtime.path);
    assert.equal(page.$('save').disabled, false);
    assert.equal(page.$('recheck').disabled, false);
    assert.equal(page.$('auto').hidden, true);
    assert.equal(page.$('detail').hidden, true);
  });

  test('the runtime built into the ZCode app is named as such', async (t) => {
    const page = await startSettled(t, { context: { uiLocale: 'zh-CN' } });
    page.answer({ result: { ...DETECTED, runtime: { path: 'C:\\ZCode\\ZCode.exe', kind: 'electron', version: '24.21.0' } } });
    assert.equal(page.$('runtime').textContent, `${TEXT['zh-CN']['runtime-electron']} 24.21.0`);
  });

  test('a ZCode that cannot run: the reason, in the language of the page, and no models', async (t) => {
    const page = await startSettled(t, { context: { uiLocale: 'zh-CN' } });
    const result = {
      available: false,
      reason: 'custom-path-unavailable',
      message: 'The path set in the plugin settings was not found.',
      messages: { en: 'The path set in the plugin settings was not found.', 'zh-CN': '插件设置里填写的路径不存在或无法运行。' },
      detail: 'The configured path does not work: D:\\gone\\zcode.cjs',
    };
    page.answer({ result, models: [], modelsProblem: 'custom-path-unavailable' });
    const text = TEXT['zh-CN'];
    assert.equal(page.$('badge').textContent, text.badgeUnavailable);
    assert.equal(page.$('badge').dataset.tone, 'error');
    assert.equal(page.$('status-note').textContent, '插件设置里填写的路径不存在或无法运行。');
    assert.equal(page.$('status-note').dataset.tone, 'error');
    assert.equal(page.$('status-note').hidden, false);
    assert.equal(page.$('zcode-path').textContent, '—');
    assert.equal(page.$('runtime').textContent, text['fact-unknown']);
    assert.equal(page.$('models').textContent, '—');
    assert.equal(page.$('detail').textContent, result.detail);
    assert.equal(page.$('detail').hidden, false);
  });

  test('when Cindy cannot show the engine, or has not allowed it yet, the page says which', async (t) => {
    const page = await startSettled(t);
    page.answer({ publish: { status: 'unsupported' } });
    assert.equal(page.$('detail').textContent, TEXT.en['publish-unsupported']);
    page.hear({ ...READY, publish: { status: 'not-enabled' } });
    assert.equal(page.$('detail').textContent, TEXT.en['publish-not-enabled']);
    page.hear({ ...READY, publish: { status: 'published' } });
    assert.equal(page.$('detail').hidden, true);
  });

  test('no models: what the logic page said, or the sentence for the reason', async (t) => {
    const page = await startSettled(t, { context: { uiLocale: 'ja' } });
    page.hear({ ...READY, models: [], modelsProblem: 'no-models' });
    assert.equal(page.$('models').textContent, TEXT.ja['no-models']);
    page.hear({ ...READY, models: [], modelsProblem: 'probe-failed', modelsDetail: '今は読み取れませんでした' });
    assert.equal(page.$('models').textContent, '今は読み取れませんでした', 'what the logic page said comes first');
    page.hear({ ...READY, models: [], modelsProblem: 'a-reason-the-page-does-not-know' });
    assert.equal(page.$('models').textContent, TEXT.ja['models-none']);
  });

  test('while the models are being read, that is what the page says', async (t) => {
    const page = await startSettled(t);
    page.answer({ modelsInflight: true });
    assert.equal(page.$('badge').textContent, TEXT.en.badgeListing);
    assert.equal(page.$('status-note').textContent, TEXT.en.listing);
    assert.equal(page.$('models').textContent, TEXT.en.listing);
    for (const id of ['save', 'auto', 'recheck']) assert.equal(page.$(id).disabled, true, id);
  });

  test('a detection that failed is not shown over what was on screen', async (t) => {
    const page = await startSettled(t);
    page.answer();
    page.hear({ type: 'snapshot', ok: false, error: 'the Node runtime is unavailable', result: null, models: [] });
    assert.equal(page.$('badge').textContent, `${TEXT.en.badgeReady} · 4.1.2`, 'the last good answer stays');
    // With nothing on screen yet it is shown, and so is an answer to a request.
    const fresh = await startSettled(t);
    fresh.hear({ type: 'snapshot', ok: false, error: 'no worker', result: null, models: [] });
    assert.equal(fresh.$('status-note').textContent, `${TEXT.en.error} no worker`);
    fresh.answer();
    fresh.$('recheck').click();
    await settle();
    fresh.hear({ type: 'snapshot', reqId: fresh.requests('detect-request').at(-1).reqId, ok: false, error: 'failed this time', result: null, models: [] });
    assert.equal(fresh.$('status-note').textContent, `${TEXT.en.error} failed this time`);
  });

  test('many models are named up to eight', async (t) => {
    const page = await startSettled(t);
    const models = Array.from({ length: 10 }, (_, index) => ({ id: `m${index}`, name: `Model ${index}` }));
    page.hear({ ...READY, models, modelsListedAt: 0 });
    assert.equal(page.$('models').textContent, '10 models — Model 0, Model 1, Model 2, Model 3, Model 4, Model 5, Model 6, Model 7 …');
  });
});

describe('the two paths of the settings', () => {
  test('what is saved comes from the fields, trimmed; a field being typed in is not overwritten', async (t) => {
    const page = await startSettled(t);
    page.answer({ result: { ...DETECTED, configuredZcodePath: 'D:\\ZCode', configuredNodePath: 'D:\\node\\node.exe' } });
    assert.equal(page.$('zcode-input').value, 'D:\\ZCode');
    assert.equal(page.$('node-input').value, 'D:\\node\\node.exe');
    assert.equal(page.$('auto').hidden, false, 'with a path set, there is a way back to auto-detect');
    assert.equal(page.$('zcode-input').placeholder, TEXT.en['zcode-placeholder'], 'the placeholder only shows what auto-detect found while nothing is set');

    page.$('zcode-input').value = '  E:\\Elsewhere\\ZCode  ';
    page.$('zcode-input').fire('input');
    page.answer();
    assert.equal(page.$('zcode-input').value, '  E:\\Elsewhere\\ZCode  ', 'the user is typing here');
    page.$('save').click();
    await settle();
    const request = page.requests('config-request')[0];
    assert.deepEqual({ zcodePath: request.zcodePath, nodePath: request.nodePath }, { zcodePath: 'E:\\Elsewhere\\ZCode', nodePath: 'D:\\node\\node.exe' });
    assert.equal(page.$('save').textContent, TEXT.en.saving);
    page.time.advance(60_000);
    assert.ok(page.requests('config-request').length > 1, 'resent until acknowledged');
    assert.ok(page.requests('config-request').every((sent) => sent.reqId === request.reqId));
  });

  test('an answer to a saved path: the sentence for the reason, and the field it is about', async (t) => {
    for (const [code, field, hintKey, fieldId] of [['not-found', 'zcodePath', 'config-not-found', 'zcode-input'], ['not-runnable', 'nodePath', 'config-not-runnable', 'node-input'], ['a-new-reason', 'zcodePath', 'config-failed', 'zcode-input']]) {
      const page = await startSettled(t);
      page.answer();
      page.$('save').click();
      await settle();
      page.hear({ ...READY, reqId: page.requests('config-request')[0].reqId, configError: { code, field } });
      assert.equal(page.$('config-hint').textContent, TEXT.en[hintKey], code);
      assert.equal(page.$(fieldId).focused, 1, `${code}: the field it is about gets the focus`);
      assert.equal(page.$(fieldId === 'zcode-input' ? 'node-input' : 'zcode-input').focused, 0);
      assert.equal(page.$('save').textContent, TEXT.en.save);
      assert.equal(page.time.pending(), 0, 'nothing is resent any more');
    }
  });

  test('a saved path: confirmed, and the fields show what the logic page reports now', async (t) => {
    const page = await startSettled(t);
    page.answer();
    page.$('zcode-input').value = 'D:\\ZCode';
    page.$('save').click();
    await settle();
    page.hear({ ...READY, reqId: page.requests('config-request')[0].reqId, result: { ...DETECTED, configuredZcodePath: 'D:\\ZCode' } });
    assert.equal(page.$('config-hint').textContent, TEXT.en.saved);
    assert.equal(page.$('zcode-input').value, 'D:\\ZCode', 'not typed-over any more, so the stored value is shown');
    assert.equal(page.$('auto').hidden, false);

    // The way back to auto-detect saves two empty paths.
    page.$('auto').click();
    await settle();
    const back = page.requests('config-request').at(-1);
    assert.deepEqual({ zcodePath: back.zcodePath, nodePath: back.nodePath }, { zcodePath: '', nodePath: '' });
    assert.notEqual(back.reqId, page.requests('config-request')[0].reqId);
  });

  test('when no answer comes for two minutes, the save is said to have failed', async (t) => {
    const page = await startSettled(t);
    page.answer();
    page.$('save').click();
    await settle();
    page.hear({ type: 'ack', reqId: page.requests('config-request')[0].reqId });
    page.time.advance(119_000);
    assert.equal(page.$('config-hint').textContent, '');
    page.time.advance(2_000);
    assert.equal(page.$('config-hint').textContent, TEXT.en['config-failed']);
    assert.equal(page.$('save').textContent, TEXT.en.save);
    assert.equal(page.$('save').disabled, false, 'and the user can try again');
    assert.equal(page.time.pending(), 0);
  });

  test('Enter in a path field saves, as the button does', async (t) => {
    const page = await startSettled(t);
    page.$('zcode-input').fire('keydown', { key: 'Enter' });
    assert.equal(page.requests('config-request').length, 0, 'nothing to save yet');
    page.answer();
    page.$('node-input').value = 'D:\\node\\node.exe';
    page.$('node-input').fire('keydown', { key: 'Enter' });
    await settle();
    assert.equal(page.requests('config-request').length, 1);
    page.$('node-input').fire('keydown', { key: 'Tab' });
    await settle();
    assert.equal(page.requests('config-request').length, 1);
  });
});

describe('the other controls', () => {
  test('"check again" clears what was said about a path and asks afresh', async (t) => {
    const page = await startSettled(t);
    page.answer();
    page.$('save').click();
    await settle();
    page.hear({ ...READY, reqId: page.requests('config-request')[0].reqId, configError: { code: 'not-found', field: 'zcodePath' } });
    assert.equal(page.$('config-hint').textContent, TEXT.en['config-not-found']);
    page.$('recheck').click();
    await settle();
    assert.equal(page.$('config-hint').textContent, '');
    assert.equal(page.requests('detect-request').length, 2);
  });

  test('the language follows the host when it changes while the page is open', async (t) => {
    const page = await startSettled(t);
    page.answer();
    assert.equal(page.$('badge').textContent, `${TEXT.en.badgeReady} · 4.1.2`);
    page.context = { uiLocale: 'ko' };
    page.hear({ type: 'locale-changed' });
    await settle();
    assert.equal(page.fetches.filter((call) => call.url === '/app-context').length, 2, 'the host is asked again');
    assert.equal(page.$('badge').textContent, `${TEXT.ko.badgeReady} · 4.1.2`);
    assert.equal(page.$('save').textContent, TEXT.ko.save);
  });

  test('"Manage in Model Providers" is offered only where Cindy can open that page', async (t) => {
    const hidden = await startSettled(t, { manageStatus: 200 });
    assert.equal(hidden.$('manage').hidden, true);
    const able = await startSettled(t, { manageStatus: 405, openStatus: 200 });
    assert.equal(able.$('manage').hidden, false);
    able.$('manage').click();
    await settle();
    const call = able.fetches.find((item) => item.url === '/harnesses/open-settings' && item.init.method === 'POST');
    assert.deepEqual(JSON.parse(call.init.body), { id: 'zcode' });
    assert.equal(able.$('hint').textContent, '');
    const failing = await startSettled(t, { manageStatus: 405, openStatus: 500 });
    failing.$('manage').click();
    await settle();
    assert.equal(failing.$('hint').textContent, TEXT.en['manage-hint'], 'when it did not open, the page says where to find it');
  });
});
