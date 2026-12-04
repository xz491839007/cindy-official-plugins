/*
 * Settings page of the ZCode plugin (rendered by Cindy from settings.html).
 *
 * The page has no Node and no direct access to ZCode. It asks the plugin's logic page
 * (main.js, woken with /wake) over BroadcastChannel 'cindy-zcode-acp' and renders the snapshots it
 * sends back:
 *   page -> { type: 'detect-request', reqId }                       detect ZCode and list its models
 *   page -> { type: 'config-request', reqId, zcodePath, nodePath }  save the two paths (empty = auto)
 *   main -> { type: 'ack', reqId }
 *   main -> { type: 'snapshot', reqId?, ... }                       the state; reqId when it answers
 *   main -> { type: 'locale-changed' }
 * Requests are resent until acknowledged; main.js answers each reqId once.
 */
(function () {
  'use strict';

  const CHANNEL_NAME = 'cindy-zcode-acp';
  const HARNESS_ID = 'zcode';
  const RESEND_MS = 650;
  /** Listing models starts the ZCode backend; it normally takes a few seconds. */
  const ANSWER_TIMEOUT_MS = 120000;

  const TEXT = {
    en: {
      badgeReady: 'Ready',
      badgeUnavailable: 'Unavailable',
      badgeChecking: 'Checking…',
      badgeListing: 'Listing models',
      checking: 'Detecting ZCode on this computer…',
      listing: 'Reading the models ZCode offers…',
      error: 'Detection failed:',
      'fact-zcode': 'ZCode',
      'fact-runtime': 'Runtime',
      'fact-models': 'Models',
      'fact-unknown': 'Not detected yet',
      'runtime-electron': 'runtime built into the ZCode app',
      'runtime-node': 'Node.js',
      'models-count': '{count} models',
      'models-efforts': 'reasoning levels',
      'models-listed': 'read {time}',
      'models-none': 'None available',
      'no-models': 'ZCode offers no model for the signed-in account. Open the ZCode desktop app, check that you are signed in, then check again.',
      'probe-failed': 'The models could not be read. Check again in a moment.',
      'zcode-path-label': 'ZCode path',
      'node-path-label': 'Node.js runtime',
      'paths-note': 'Leave a field empty to detect it automatically. Set the ZCode path when the desktop app is installed somewhere unusual; set the runtime only if the automatic choice is wrong.',
      'zcode-placeholder': 'Auto-detect',
      'save': 'Save',
      saving: 'Saving…',
      saved: 'Saved.',
      auto: 'Use auto-detect',
      'config-not-absolute': 'Enter a complete path (starting with a drive letter or /), or leave the field empty.',
      'config-not-found': 'That path does not exist.',
      'config-not-runnable': 'That program cannot run the ZCode bridge. Node.js 22 or later is needed.',
      'config-write-failed': 'The settings could not be saved.',
      'config-failed': 'The settings could not be saved.',
      recheck: 'Check again',
      manage: 'Manage in Model Providers',
      'manage-hint': 'Manage this engine in Settings → Model Providers → ZCode.',
      'usage-note': 'Tasks run with the ZCode desktop app’s login and plan on this computer. ZCode lists sessions per folder: open the task’s folder in the ZCode app to find the task there. Unless a task uses Full access, ZCode asks before it changes files.',
      'bridge-link': 'About the open-source bridge',
      'publish-unsupported': 'This Cindy version cannot show engines provided by plugins.',
      'publish-not-enabled': 'The engine is not enabled for this plugin yet. Reinstall or update the plugin and allow the “execution engine” permission.',
    },
    'zh-CN': {
      badgeReady: '可用',
      badgeUnavailable: '不可用',
      badgeChecking: '正在检测…',
      badgeListing: '正在读取模型',
      checking: '正在检测本机的 ZCode…',
      listing: '正在读取 ZCode 提供的模型…',
      error: '检测失败：',
      'fact-zcode': 'ZCode',
      'fact-runtime': '运行时',
      'fact-models': '模型',
      'fact-unknown': '尚未检测',
      'runtime-electron': 'ZCode 自带运行时',
      'runtime-node': 'Node.js',
      'models-count': '{count} 个模型',
      'models-efforts': '思考档位',
      'models-listed': '{time} 读取',
      'models-none': '暂无可用模型',
      'no-models': 'ZCode 当前账号没有可用模型。请打开 ZCode 桌面版确认已登录，然后重新检测。',
      'probe-failed': '读取模型失败，请稍后重新检测。',
      'zcode-path-label': 'ZCode 路径',
      'node-path-label': 'Node.js 运行时',
      'paths-note': '留空表示自动检测。ZCode 桌面版安装在非常见位置时填写 ZCode 路径；运行时仅在自动选择不对时才需要填写。',
      'zcode-placeholder': '自动检测',
      'save': '保存',
      saving: '正在保存…',
      saved: '已保存。',
      auto: '恢复自动',
      'config-not-absolute': '请填写完整路径（以盘符或 / 开头），或留空。',
      'config-not-found': '这个路径不存在。',
      'config-not-runnable': '这个程序无法运行 ZCode 桥接，需要 Node.js 22 及以上版本。',
      'config-write-failed': '设置无法保存。',
      'config-failed': '设置无法保存。',
      recheck: '重新检测',
      manage: '在「模型供应商」中管理',
      'manage-hint': '请到 设置 → 模型供应商 → ZCode 管理此引擎。',
      'usage-note': '任务使用本机 ZCode 桌面版的登录与套餐额度运行。ZCode 按文件夹列出会话：在 ZCode 应用里打开任务所在的文件夹，就能看到这个任务。除非任务使用「全部允许」，ZCode 修改文件前会先请求确认。',
      'bridge-link': '了解开源桥接程序',
      'publish-unsupported': '当前 Cindy 版本不支持插件提供的执行引擎。',
      'publish-not-enabled': '这个插件的执行引擎权限尚未启用。请重新安装或更新插件，并允许「提供执行引擎」。',
    },
    ja: {
      badgeReady: '利用可能',
      badgeUnavailable: '利用不可',
      badgeChecking: '確認中…',
      badgeListing: 'モデル一覧を取得中',
      checking: 'このコンピューターの ZCode を確認しています…',
      listing: 'ZCode が提供するモデルを読み取っています…',
      error: '検出に失敗しました：',
      'fact-zcode': 'ZCode',
      'fact-runtime': 'ランタイム',
      'fact-models': 'モデル',
      'fact-unknown': '未検出',
      'runtime-electron': 'ZCode アプリ内蔵ランタイム',
      'runtime-node': 'Node.js',
      'models-count': '{count} 個のモデル',
      'models-efforts': '推論レベル',
      'models-listed': '{time} に取得',
      'models-none': '利用可能なモデルはありません',
      'no-models': 'サインイン中のアカウントで利用できる ZCode のモデルがありません。ZCode デスクトップアプリを開いてサインインを確認し、もう一度確認してください。',
      'probe-failed': 'モデルを読み取れませんでした。しばらくしてからもう一度お試しください。',
      'zcode-path-label': 'ZCode のパス',
      'node-path-label': 'Node.js ランタイム',
      'paths-note': '空欄にすると自動検出します。ZCode デスクトップアプリを通常と異なる場所にインストールしている場合は ZCode のパスを、自動選択が正しくない場合にのみランタイムを設定してください。',
      'zcode-placeholder': '自動検出',
      save: '保存',
      saving: '保存中…',
      saved: '保存しました。',
      auto: '自動検出に戻す',
      'config-not-absolute': '完全なパス（ドライブ文字または / で始まる）を入力するか、空欄にしてください。',
      'config-not-found': 'そのパスは存在しません。',
      'config-not-runnable': 'そのプログラムでは ZCode ブリッジを実行できません。Node.js 22 以降が必要です。',
      'config-write-failed': '設定を保存できませんでした。',
      'config-failed': '設定を保存できませんでした。',
      recheck: 'もう一度確認',
      manage: '「モデルプロバイダー」で管理',
      'manage-hint': '設定 → モデルプロバイダー → ZCode でこのエンジンを管理します。',
      'usage-note': 'タスクはこのコンピューターの ZCode デスクトップアプリのログインとプラン残量で実行されます。ZCode はフォルダーごとにセッションを一覧表示するため、ZCode アプリでタスクのフォルダーを開くとタスクが見つかります。タスクが「フルアクセス」を使うのでない限り、ZCode はファイルを変更する前に確認を求めます。',
      'bridge-link': 'オープンソース ブリッジについて',
      'publish-unsupported': 'このバージョンの Cindy は、プラグインが提供する実行エンジンを表示できません。',
      'publish-not-enabled': 'このプラグインの実行エンジンはまだ有効になっていません。プラグインを再インストールまたは更新し、「実行エンジンの提供」を許可してください。',
    },
    ko: {
      badgeReady: '사용 가능',
      badgeUnavailable: '사용 불가',
      badgeChecking: '확인 중…',
      badgeListing: '모델 목록 읽는 중',
      checking: '이 컴퓨터의 ZCode를 확인하고 있습니다…',
      listing: 'ZCode에서 제공하는 모델을 읽고 있습니다…',
      error: '감지 실패:',
      'fact-zcode': 'ZCode',
      'fact-runtime': '런타임',
      'fact-models': '모델',
      'fact-unknown': '아직 감지되지 않음',
      'runtime-electron': 'ZCode 앱 내장 런타임',
      'runtime-node': 'Node.js',
      'models-count': '모델 {count}개',
      'models-efforts': '추론 단계',
      'models-listed': '{time}에 읽음',
      'models-none': '사용 가능한 모델 없음',
      'no-models': '로그인한 계정에서 사용할 수 있는 ZCode 모델이 없습니다. ZCode 데스크톱 앱을 열어 로그인 상태를 확인한 뒤 다시 확인하세요.',
      'probe-failed': '모델을 읽지 못했습니다. 잠시 후 다시 확인하세요.',
      'zcode-path-label': 'ZCode 경로',
      'node-path-label': 'Node.js 런타임',
      'paths-note': '비워 두면 자동으로 감지합니다. ZCode 데스크톱 앱이 일반적이지 않은 위치에 설치되어 있으면 ZCode 경로를, 자동 선택이 맞지 않을 때만 런타임을 설정하세요.',
      'zcode-placeholder': '자동 감지',
      save: '저장',
      saving: '저장 중…',
      saved: '저장했습니다.',
      auto: '자동 감지로 되돌리기',
      'config-not-absolute': '전체 경로(드라이브 문자 또는 /로 시작)를 입력하거나 비워 두세요.',
      'config-not-found': '해당 경로가 존재하지 않습니다.',
      'config-not-runnable': '해당 프로그램으로는 ZCode 브리지를 실행할 수 없습니다. Node.js 22 이상이 필요합니다.',
      'config-write-failed': '설정을 저장할 수 없습니다.',
      'config-failed': '설정을 저장할 수 없습니다.',
      recheck: '다시 확인',
      manage: '“모델 공급자”에서 관리',
      'manage-hint': '설정 → 모델 공급자 → ZCode에서 이 엔진을 관리합니다.',
      'usage-note': '작업은 이 컴퓨터의 ZCode 데스크톱 앱 로그인과 요금제 사용량으로 실행됩니다. ZCode는 폴더별로 세션을 표시하므로, ZCode 앱에서 작업의 폴더를 열면 작업을 찾을 수 있습니다. 작업이 “전체 허용”을 사용하지 않으면 ZCode는 파일을 변경하기 전에 확인을 요청합니다.',
      'bridge-link': '오픈소스 브리지 안내',
      'publish-unsupported': '이 Cindy 버전은 플러그인이 제공하는 실행 엔진을 표시할 수 없습니다.',
      'publish-not-enabled': '이 플러그인의 실행 엔진이 아직 활성화되지 않았습니다. 플러그인을 다시 설치하거나 업데이트하고 “실행 엔진 제공”을 허용하세요.',
    },
  };

  const $ = (id) => document.getElementById(id);
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
  const fill = (template, values) => template.replace(/\{(\w+)\}/g, (match, key) => (values[key] !== undefined ? values[key] : match));

  let text = TEXT.en;
  let locale = 'en';
  let snapshot = null;
  /** The request the page is waiting to have answered: `{ type, reqId, ...fields }`. */
  let pending = null;
  let resendTimer = null;
  let answerTimer = null;
  /** The user typed in a path field: do not overwrite it with the stored value. */
  let dirty = false;

  /* ───────────────────────── language ───────────────────────── */

  /** The page is written in the four languages Cindy's plugin repository requires; any other host language gets English. */
  function pickLocale(context) {
    const value = String((context && (context.uiLocale || context.locale)) || '').toLowerCase();
    if (value.startsWith('zh')) return 'zh-CN';
    if (value.startsWith('ja')) return 'ja';
    if (value.startsWith('ko')) return 'ko';
    return 'en';
  }

  function renderStaticText() {
    text = TEXT[locale] || TEXT.en;
    document.documentElement.lang = locale;
    for (const element of document.querySelectorAll('[data-text]')) {
      const value = text[element.dataset.text];
      if (typeof value === 'string') element.textContent = value;
    }
    $('zcode-input').placeholder = text['zcode-placeholder'];
    $('node-input').placeholder = text['zcode-placeholder'];
  }

  function loadLocale() {
    return fetch('/app-context')
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        locale = pickLocale(data && data.context);
        renderStaticText();
        render();
      })
      .catch(() => {
        renderStaticText();
      });
  }

  /* ───────────────────────── rendering ───────────────────────── */

  function setBadge(label, tone) {
    $('badge').textContent = label;
    $('badge').dataset.tone = tone || '';
  }

  function statusMessage(result) {
    if (!result || result.available) return '';
    const messages = result.messages || {};
    return messages[locale] || messages.en || result.message || '';
  }

  function formatTime(timestamp) {
    try {
      return new Date(timestamp).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function render() {
    const result = snapshot && snapshot.result;
    const listing = Boolean(snapshot && snapshot.modelsInflight);
    const waiting = Boolean(pending) || !snapshot;

    if (!snapshot || (!result && waiting)) setBadge(text.badgeChecking, '');
    else if (listing) setBadge(text.badgeListing, '');
    else if (result && result.available) setBadge(text.badgeReady + (result.version ? ` · ${result.version}` : ''), 'success');
    else setBadge(text.badgeUnavailable, 'error');

    // Status line: what is happening, or why the engine cannot run.
    const note = $('status-note');
    note.dataset.tone = '';
    if (snapshot && snapshot.error) {
      note.textContent = `${text.error} ${snapshot.error}`;
      note.dataset.tone = 'error';
    } else if (!snapshot) {
      note.textContent = text.checking;
    } else if (listing) {
      note.textContent = text.listing;
    } else if (result && !result.available) {
      const message = statusMessage(result);
      note.textContent = message || '';
      note.dataset.tone = message ? 'error' : '';
    } else {
      note.textContent = '';
    }
    note.hidden = !note.textContent;

    // Facts.
    $('zcode-path').textContent = result && result.path ? result.path : result && !result.available ? '—' : text['fact-unknown'];
    const runtime = result && result.runtime;
    $('runtime').textContent = !result || !result.available
      ? text['fact-unknown']
      : runtime
        ? `${runtime.kind === 'electron' ? text['runtime-electron'] : text['runtime-node']} ${runtime.version || ''}`.trim()
        : text['fact-unknown'];

    const models = (snapshot && snapshot.models) || [];
    const modelsCell = $('models');
    modelsCell.textContent = '';
    if (listing) {
      modelsCell.textContent = text.listing;
    } else if (!snapshot || (!result && waiting)) {
      modelsCell.textContent = text['fact-unknown'];
    } else if (result && !result.available) {
      modelsCell.textContent = '—';
    } else if (!models.length) {
      const problem = snapshot.modelsProblem;
      modelsCell.textContent = snapshot.modelsDetail || text[problem] || text['models-none'];
    } else {
      const names = models.slice(0, 8).map((model) => model.name).join(', ') + (models.length > 8 ? ' …' : '');
      const efforts = [...new Set(models.flatMap((model) => model.efforts || []))];
      const parts = [names];
      if (efforts.length) parts.push(`${text['models-efforts']} ${efforts.join(' / ')}`);
      if (snapshot.modelsListedAt) parts.push(fill(text['models-listed'], { time: formatTime(snapshot.modelsListedAt) }));
      modelsCell.textContent = `${fill(text['models-count'], { count: models.length })} — ${parts.join(' · ')}`;
    }

    const detail = $('detail');
    const publish = snapshot && snapshot.publish;
    const detailParts = [];
    if (publish && publish.status === 'unsupported') detailParts.push(text['publish-unsupported']);
    if (publish && publish.status === 'not-enabled') detailParts.push(text['publish-not-enabled']);
    if (result && result.detail) detailParts.push(result.detail);
    detail.textContent = detailParts.join(' ');
    detail.hidden = !detail.textContent;

    // Path fields show the stored settings; the placeholder shows what auto-detect found.
    if (!dirty) {
      $('zcode-input').value = (result && result.configuredZcodePath) || '';
      $('node-input').value = (result && result.configuredNodePath) || '';
    }
    const configured = Boolean((result && result.configuredZcodePath) || (result && result.configuredNodePath));
    $('zcode-input').placeholder = !configured && result && result.path ? result.path : text['zcode-placeholder'];
    $('node-input').placeholder = !configured && result && result.runtime && result.runtime.kind === 'node' && result.runtime.path
      ? result.runtime.path
      : text['zcode-placeholder'];

    $('versions').textContent = result && result.bridgeVersion ? `zcode-acp-server ${result.bridgeVersion} ·` : '';

    const busy = waiting || listing || !channel;
    $('save').disabled = busy || !snapshot || !result;
    $('save').textContent = pending && pending.type === 'config-request' ? text.saving : text.save;
    $('auto').disabled = busy || !configured;
    $('auto').hidden = !configured;
    $('recheck').disabled = busy || !channel;
  }

  /* ───────────────────────── talking to main.js ───────────────────────── */

  function stopWaiting() {
    clearInterval(resendTimer);
    clearTimeout(answerTimer);
    resendTimer = null;
    answerTimer = null;
    pending = null;
    render();
  }

  /** Wakes the logic page and keeps sending a request until it is acknowledged. */
  function request(message) {
    stopWaiting();
    pending = message;
    const send = () => {
      if (channel) channel.postMessage(message);
    };
    // The logic page is resident, but wake it anyway: the call is idempotent and returns at once when it runs.
    fetch('/wake').catch(() => {}).then(send, send);
    resendTimer = setInterval(() => {
      if (!pending) return;
      send();
    }, RESEND_MS);
    answerTimer = setTimeout(() => {
      // Nothing came back: keep what is on screen and let the user try again.
      if (pending && pending.type === 'config-request') setConfigHint(text['config-failed']);
      stopWaiting();
    }, ANSWER_TIMEOUT_MS);
    render();
  }

  function setConfigHint(message) {
    $('config-hint').textContent = message || '';
  }

  /** Random bytes from the Web Crypto API, so an answer can be matched to the request it belongs to. */
  function newRequestId() {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    return `settings-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  }

  function detectAgain() {
    setConfigHint('');
    request({ type: 'detect-request', reqId: newRequestId() });
  }

  function savePaths(zcodePath, nodePath) {
    setConfigHint('');
    request({ type: 'config-request', reqId: newRequestId(), zcodePath, nodePath });
  }

  if (channel) {
    channel.addEventListener('message', (event) => {
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'ack' && pending && data.reqId === pending.reqId) {
        // Received: the answer follows when the work is done.
        clearInterval(resendTimer);
        resendTimer = null;
        return;
      }
      if (data.type === 'locale-changed') {
        loadLocale();
        return;
      }
      if (data.type !== 'snapshot') return;
      const answers = Boolean(pending) && data.reqId === pending.reqId;
      if (answers) {
        if (pending.type === 'config-request') {
          dirty = false;
          setConfigHint(data.configError ? text[`config-${data.configError.code}`] || text['config-failed'] : text.saved);
          const field = data.configError && data.configError.field === 'nodePath' ? $('node-input') : $('zcode-input');
          if (data.configError) field.focus();
        }
        stopWaiting();
      }
      // A snapshot only counts when detection itself worked; otherwise keep what is on screen.
      if (typeof data.ok === 'boolean' && (data.ok || data.reqId || !snapshot)) snapshot = data;
      render();
    });
  }

  /* ───────────────────────── controls ───────────────────────── */

  for (const id of ['zcode-input', 'node-input']) {
    $(id).addEventListener('input', () => {
      dirty = true;
      setConfigHint('');
      $('save').disabled = !snapshot || !channel;
    });
    $(id).addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !$('save').disabled) $('save').click();
    });
  }
  $('save').addEventListener('click', () => savePaths($('zcode-input').value.trim(), $('node-input').value.trim()));
  $('auto').addEventListener('click', () => {
    dirty = false;
    savePaths('', '');
  });
  $('recheck').addEventListener('click', detectAgain);

  // "Manage in Model Providers": only where this Cindy supports it (GET answers 405 there).
  fetch('/harnesses/open-settings')
    .then((response) => {
      $('manage').hidden = response.status !== 405;
    })
    .catch(() => {});
  $('manage').addEventListener('click', () => {
    // Has to follow the click directly: Cindy only honours the user gesture it just saw.
    fetch('/harnesses/open-settings', { method: 'POST', body: JSON.stringify({ id: HARNESS_ID }) })
      .then((response) => {
        $('hint').textContent = response.ok ? '' : text['manage-hint'];
      })
      .catch(() => {
        $('hint').textContent = text['manage-hint'];
      });
  });

  renderStaticText();
  render();
  loadLocale().then(detectAgain);
})();
