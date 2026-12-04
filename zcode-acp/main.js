/*
 * ZCode - logic page (browser sandbox, launch: resident).
 *
 * Keeps Cindy's engine list up to date for the ZCode agent on this computer. On start, when the
 * settings page asks, and when Cindy opens a model picker, it runs the Node worker's `detect`
 * (is ZCode here and can it run?) and `discover` (which models and modes does it offer?) and
 * publishes the result with `PUT /harnesses`. It never polls.
 *
 * Settings page protocol (BroadcastChannel 'cindy-zcode-acp'):
 *   page -> { type: 'detect-request', reqId }                       (resent until acknowledged)
 *   page -> { type: 'config-request', reqId, zcodePath, nodePath }  (resent until acknowledged)
 *   main -> { type: 'ack', reqId }
 *   main -> { type: 'snapshot', reqId?, ...state }                  (reqId when it answers a request)
 *   main -> { type: 'locale-changed' }
 */
(function () {
  'use strict';

  const CHANNEL_NAME = 'cindy-zcode-acp';
  const HARNESS_ID = 'zcode';
  const DETECT_TIMEOUT_MS = 30000;
  /** Listing starts the ZCode backend and switches a probe session through every model. */
  const MODELS_TIMEOUT_MS = 110000;
  /** Cindy itself asks for a refresh at most every 10 minutes per plugin. */
  const MODELS_MIN_INTERVAL_MS = 10 * 60 * 1000;
  /** A list older than this is read again the next time the plugin starts. */
  const MODELS_STALE_MS = 6 * 60 * 60 * 1000;
  const MAX_MODELS = 200;
  const MAX_REMEMBERED_REQUESTS = 32;
  /** Cindy reasoning levels, low → high (zcode-modes.js reports the same set). */
  const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const MODE_IDS = ['default', 'acceptEdits', 'auto', 'plan'];

  let locale = 'en';
  let lastResult = null;
  let lastError = null;
  let lastPublish = null;
  let lastCheckedAt = 0;
  let detectInflight = null;

  /** The engine's models and working modes, kept in /kv so a restart republishes them without starting ZCode. */
  let models = null;
  let modes = null;
  let defaultMode = null;
  let modelsListedAt = 0;
  /** Why the last listing did not produce a list: a worker reason such as `no-models` or `probe-failed`. */
  let modelsProblem = null;
  let modelsDetail = null;
  let modelsInflight = null;

  let seenRequests = [];
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

  function shortString(value, max) {
    return typeof value === 'string' && value ? value.slice(0, max) : undefined;
  }

  function sanitizeModels(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
      if (out.length >= MAX_MODELS) break;
      const entry = item && typeof item === 'object' ? item : {};
      const id = shortString(entry.id, 256);
      const name = shortString(entry.name, 200);
      if (!id || !name || seen.has(id)) continue;
      seen.add(id);
      const model = { id, name };
      const description = shortString(entry.description, 200);
      const group = shortString(entry.group, 200);
      if (description) model.description = description;
      if (group) model.group = group;
      const efforts = Array.isArray(entry.efforts) ? EFFORTS.filter((level) => entry.efforts.includes(level)) : [];
      if (efforts.length) {
        model.efforts = efforts;
        if (efforts.includes(entry.defaultEffort)) model.defaultEffort = entry.defaultEffort;
      }
      out.push(model);
    }
    return out;
  }

  function sanitizeModes(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.filter((mode, index) => MODE_IDS.includes(mode) && raw.indexOf(mode) === index);
  }

  const stateLoaded = fetch('/kv')
    .then((response) => (response.ok ? response.json() : null))
    .then((saved) => {
      if (!saved || typeof saved !== 'object') return;
      models = sanitizeModels(saved.models);
      modes = sanitizeModes(saved.modes);
      defaultMode = modes.includes(saved.defaultMode) ? saved.defaultMode : null;
      modelsListedAt = typeof saved.modelsListedAt === 'number' ? saved.modelsListedAt : 0;
    })
    .catch(() => {
      /* start without a saved list */
    });

  function saveState() {
    const state = { models: models || [], modes: modes || [], modelsListedAt };
    if (defaultMode) state.defaultMode = defaultMode;
    return fetch('/kv', { method: 'PUT', body: JSON.stringify(state) }).catch(() => {
      /* best effort */
    });
  }

  /**
   * The status texts of the engine (why ZCode cannot run) exist in Chinese and English; any other
   * host language gets English. The settings page has the four languages of the plugin repository
   * and reads the host language itself.
   */
  function pickLocale(context) {
    const value = context && (context.uiLocale || context.locale);
    return typeof value === 'string' && value.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
  }

  function refreshLocale() {
    return Promise.resolve()
      .then(() => cindy.request({ kind: 'app-context' }))
      .then((response) => {
        if (response && response.ok && response.context) locale = pickLocale(response.context);
      })
      .catch(() => {
        /* keep the previous language */
      });
  }

  /* ───────────────────────── publishing ───────────────────────── */

  /** What Cindy shows for the engine: availability, the ZCode version, its modes and models. */
  function harnessEntry() {
    const result = lastResult;
    const entry = { id: HARNESS_ID, available: Boolean(result && result.available) };
    if (!entry.available) {
      entry.reason = result && result.reason ? result.reason : 'not-detected';
      const messages = (result && result.messages) || {};
      const message = shortString(messages[locale], 200) || shortString(messages.en, 200) || shortString(result && result.message, 200);
      if (message) entry.message = message;
    }
    const version = shortString(result && result.version, 64);
    if (entry.available && version) entry.version = version;
    if (entry.available && models && models.length) entry.models = models;
    if (entry.available && modes && modes.length) {
      entry.modes = modes;
      if (defaultMode) entry.defaultMode = defaultMode;
    }
    return entry;
  }

  function publish() {
    return fetch('/harnesses', {
      method: 'PUT',
      body: JSON.stringify({ harnesses: [harnessEntry()] }),
    }).then((response) => {
      if (response.ok) return { status: 'published' };
      // Older Cindy: no /harnesses endpoint, the request falls through to static files.
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        return { status: 'unsupported', httpStatus: response.status };
      }
      // This Cindy knows the endpoint but has not enabled the harnesses declaration
      // for this install (not approved yet, or the field is not recognized).
      if (response.status === 403) return { status: 'not-enabled', httpStatus: 403 };
      return { status: 'failed', httpStatus: response.status };
    }, () => ({ status: 'failed' }));
  }

  /* ───────────────────────── detection ───────────────────────── */

  function sanitizeResult(raw) {
    const result = {
      available: raw.available === true,
      version: shortString(raw.version, 64),
      path: shortString(raw.path, 1024),
      configuredZcodePath: shortString(raw.configuredZcodePath, 1024) || '',
      configuredNodePath: shortString(raw.configuredNodePath, 1024) || '',
      bridgeVersion: shortString(raw.bridgeVersion, 64),
    };
    if (raw.runtime && typeof raw.runtime === 'object') {
      result.runtime = {
        path: shortString(raw.runtime.path, 1024),
        kind: raw.runtime.kind === 'electron' ? 'electron' : 'node',
        version: shortString(raw.runtime.version, 32),
      };
    }
    if (!result.available) {
      result.reason = shortString(raw.reason, 64) || 'not-detected';
      result.message = shortString(raw.message, 200);
      if (raw.messages && typeof raw.messages === 'object') {
        result.messages = { en: shortString(raw.messages.en, 200), 'zh-CN': shortString(raw.messages['zh-CN'], 200) };
      }
      result.detail = shortString(raw.detail, 300);
    }
    return result;
  }

  function snapshot(reqId) {
    return {
      type: 'snapshot',
      ...(reqId ? { reqId } : {}),
      ok: lastError === null && lastResult !== null,
      locale,
      result: lastResult,
      error: lastError,
      publish: lastPublish,
      checkedAt: lastCheckedAt,
      models: models || [],
      modes: modes || [],
      defaultMode,
      modelsListedAt,
      modelsProblem,
      modelsDetail,
      modelsInflight: Boolean(modelsInflight),
    };
  }

  /** Asks the worker whether ZCode is here and runnable, then republishes the engine. */
  function detect() {
    if (detectInflight) return detectInflight;
    const run = Promise.resolve()
      .then(() => cindy.node.request({ method: 'detect', params: { locale }, timeoutMs: DETECT_TIMEOUT_MS }))
      .catch((error) => ({ ok: false, message: String((error && error.message) || error) }))
      .then((response) => {
        lastCheckedAt = Date.now();
        if (!response || response.ok !== true || !response.result || typeof response.result !== 'object') {
          // Detection itself failed (the Node runtime is unavailable). Publish nothing: Cindy keeps
          // the last state or "unknown" instead of a wrong answer.
          lastError = shortString(response && (response.message || response.errorCode), 300) || 'detect failed';
          return null;
        }
        lastError = null;
        lastResult = sanitizeResult(response.result);
        if (!lastResult.available) {
          modelsProblem = lastResult.reason;
          modelsDetail = lastResult.detail || null;
        }
        return publish().then((published) => {
          lastPublish = published;
        });
      })
      .then(
        (value) => {
          if (detectInflight === run) detectInflight = null;
          return value;
        },
        (error) => {
          if (detectInflight === run) detectInflight = null;
          lastError = String((error && error.message) || error);
          return null;
        },
      );
    detectInflight = run;
    return run;
  }

  /**
   * Reads the engine's models and modes, then republishes when they changed and tells the
   * settings page. A failed listing keeps the previous list.
   *   'if-missing'  only when no list was saved
   *   'if-stale'    only when the last listing is older than MODELS_MIN_INTERVAL_MS
   *   'force'       always (the settings page's "check again", a start with an old list)
   */
  function refreshModels(mode) {
    if (modelsInflight) return modelsInflight;
    if (!lastResult || !lastResult.available) return Promise.resolve();
    if (mode === 'if-missing' && models && models.length) return Promise.resolve();
    if (mode === 'if-stale' && Date.now() - modelsListedAt < MODELS_MIN_INTERVAL_MS) return Promise.resolve();
    const run = Promise.resolve()
      .then(() => cindy.node.request({ method: 'discover', params: {}, timeoutMs: MODELS_TIMEOUT_MS }))
      .then((response) => {
        const result = response && response.ok === true && response.result && typeof response.result === 'object' ? response.result : null;
        if (!result || result.ok !== true) {
          modelsProblem = shortString(result && result.reason, 64) || 'probe-failed';
          const messages = (result && result.messages) || {};
          modelsDetail = shortString(messages[locale], 200) || shortString(messages.en, 200)
            || shortString(result && result.detail, 300) || shortString(result && result.message, 300)
            || shortString(response && (response.message || response.errorCode), 300) || null;
          return null;
        }
        const nextModels = sanitizeModels(result.models);
        const nextModes = sanitizeModes(result.modes);
        const nextDefault = nextModes.includes(result.defaultMode) ? result.defaultMode : null;
        const changed = JSON.stringify(nextModels) !== JSON.stringify(models || [])
          || JSON.stringify(nextModes) !== JSON.stringify(modes || [])
          || nextDefault !== defaultMode;
        models = nextModels;
        modes = nextModes;
        defaultMode = nextDefault;
        modelsListedAt = Date.now();
        modelsProblem = nextModels.length ? null : 'no-models';
        modelsDetail = null;
        return saveState().then(() => (changed ? publish() : null));
      }, (error) => {
        modelsProblem = 'probe-failed';
        modelsDetail = shortString(String((error && error.message) || error), 300);
        return null;
      })
      .then((published) => {
        if (published) lastPublish = published;
        if (modelsInflight === run) modelsInflight = null;
        broadcast(snapshot());
      });
    modelsInflight = run;
    return run;
  }

  /** Detection plus a fresh model list — the settings page's "check again". */
  function check(reqId) {
    return detect()
      .then(() => refreshModels('force'))
      .then(() => broadcast(snapshot(reqId)));
  }

  /* ───────────────────────── settings page ───────────────────────── */

  const CONFIG_ERROR_TEXT = {
    'not-absolute': { en: 'Paths must be absolute. Leave a field empty to detect automatically.', 'zh-CN': '路径必须是从盘符或 / 开头的完整路径；留空表示自动检测。' },
    'not-found': { en: 'That path does not exist.', 'zh-CN': '这个路径不存在。' },
    'not-runnable': { en: 'That program cannot run the ZCode bridge (Node.js 22+ is needed).', 'zh-CN': '这个程序无法运行 ZCode 桥接（需要 Node.js 22 及以上版本）。' },
    'write-failed': { en: 'The settings could not be saved.', 'zh-CN': '设置无法保存。' },
    failed: { en: 'The settings could not be saved.', 'zh-CN': '设置无法保存。' },
  };

  function applyConfig(reqId, input) {
    const paths = input && typeof input === 'object' ? input : {};
    return detect()
      .then(() => cindy.node.request({
        method: 'setConfig',
        params: {
          zcodePath: typeof paths.zcodePath === 'string' ? paths.zcodePath : '',
          nodePath: typeof paths.nodePath === 'string' ? paths.nodePath : '',
          locale,
        },
        timeoutMs: DETECT_TIMEOUT_MS,
      }))
      .catch((error) => ({ ok: false, message: String((error && error.message) || error) }))
      .then((response) => {
        const result = response && response.ok === true && response.result && typeof response.result === 'object' ? response.result : null;
        if (!result || result.ok !== true) {
          const code = result && CONFIG_ERROR_TEXT[result.error] ? result.error : 'failed';
          const error = { code, field: shortString(result && result.field, 32) || null };
          broadcast({ ...snapshot(reqId), configError: error });
          return;
        }
        // The saved paths change what the engine starts: forget everything read from the previous one.
        modelsInflight = null;
        models = null;
        modes = null;
        defaultMode = null;
        modelsListedAt = 0;
        modelsProblem = null;
        modelsDetail = null;
        lastError = null;
        lastResult = sanitizeResult(result.detection);
        lastCheckedAt = Date.now();
        broadcast(snapshot());
        return publish().then((published) => {
          lastPublish = published;
          return refreshModels('force');
        }).then(() => {
          broadcast(snapshot(reqId));
        });
      });
  }

  function remember(reqId) {
    if (typeof reqId !== 'string' || !reqId) return false;
    if (seenRequests.includes(reqId)) return false;
    seenRequests.push(reqId);
    if (seenRequests.length > MAX_REMEMBERED_REQUESTS) seenRequests.shift();
    return true;
  }

  function broadcast(message) {
    if (channel) {
      try {
        channel.postMessage(message);
      } catch (error) {
        // the page may already be gone
      }
    }
  }

  if (channel) {
    channel.addEventListener('message', (event) => {
      const data = event.data;
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;
      if (!['detect-request', 'config-request'].includes(data.type)) return;
      const reqId = typeof data.reqId === 'string' ? data.reqId : null;
      if (!reqId || !remember(reqId)) return; // resent every few hundred ms until acknowledged
      broadcast({ type: 'ack', reqId });
      try {
        if (data.type === 'config-request') {
          applyConfig(reqId, data);
        } else {
          check(reqId);
        }
      } catch (error) {
        lastError = String((error && error.message) || error);
        broadcast(snapshot(reqId));
      }
    });
  }

  cindy.onHostMessage((message) => {
    if (message && message.type === 'harnesses-refresh-requested') {
      // Cindy is about to show a model picker.
      detect().then(() => refreshModels('if-stale'));
      return;
    }
    if (message && message.type === 'host-context-changed') {
      const next = pickLocale(message.context);
      if (channel) broadcast({ type: 'locale-changed' });
      if (next === locale) return;
      locale = next;
      // The engine's status message is published in the host language.
      if (lastResult && !lastResult.available) publish().then((published) => { lastPublish = published; });
      return;
    }
  });

  stateLoaded
    .then(refreshLocale)
    .then(() => detect())
    .then((published) => {
      // A saved list is reused; it is read again when it has not been refreshed for a while.
      if (published === null) return undefined;
      return refreshModels(Date.now() - modelsListedAt > MODELS_STALE_MS ? 'force' : 'if-missing');
    })
    .catch(() => {
      /* nothing was published; the settings page and the picker refresh start detection again */
    });
})();
