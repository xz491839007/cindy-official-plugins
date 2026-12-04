// Run: node --test .tests/zcode-acp/relay.test.mjs
//
// Why: Cindy and ZCode disagree on three things, and the engine entry settles each on the way
// through (zcode-relay.js):
//   - working modes: ZCode says build / edit / plan, Cindy says default / acceptEdits / plan;
//   - the folder of a session: Cindy writes forward slashes, and the ZCode desktop app looks a
//     folder's sessions up by its own spelling — a session that reached ZCode the Cindy way was
//     kept but never listed in the app;
//   - the first message of a task: Cindy puts its briefing in front of the request, and ZCode
//     names the session after the first 1,200 characters of that message.
// Everything else must pass byte for byte. Nothing is started here.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { load } from './helpers.mjs';

const relay = load('zcode-relay.js');
const modes = load('zcode-modes.js');

const clone = (value) => JSON.parse(JSON.stringify(value));
const fresh = () => ({ zcodeIds: new Set(), optionIds: new Set(['mode']), prompted: false });
/** The folder of a session as Cindy writes it, and as this computer spells it. */
const cindyFolder = process.platform === 'win32' ? 'D:/work/project/../zcode' : '/tmp/work/project/../zcode';
const nativeFolder = process.platform === 'win32' ? 'D:\\work\\zcode' : '/tmp/work/zcode';

/** Runs chunks through a relay and returns what comes out. */
async function through(direction, state, chunks) {
  const stream = relay.createRelay(direction, state);
  const out = [];
  stream.on('data', (chunk) => out.push(chunk));
  const ended = once(stream, 'end');
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  await ended;
  return Buffer.concat(out);
}
const line = (message, ending = '\n') => Buffer.from(`${JSON.stringify(message)}${ending}`, 'utf8');

/** Another platform for one test: zcode-relay.js reads `process.platform` when it is called. */
function withPlatform(t, platform) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  t.after(() => Object.defineProperty(process, 'platform', original));
}

describe('working modes', () => {
  test("ZCode's ids become Cindy's in everything Cindy reads", () => {
    const state = fresh();
    const message = {
      result: {
        configOptions: [{
          id: 'mode', category: 'mode', currentValue: 'build',
          options: [{ value: 'build', name: 'build' }, { value: 'edit', name: 'edit' }, { value: 'plan', name: 'ZCode plan' }, { value: 'yolo', name: 'yolo' }],
        }],
        modes: { currentModeId: 'edit', availableModes: [{ id: 'plan', name: 'plan' }, { id: 'yolo', name: 'yolo' }] },
      },
    };
    assert.equal(relay.renameToCindy(message, state), true);
    const mode = message.result.configOptions[0];
    assert.equal(mode.currentValue, 'default');
    assert.deepEqual(mode.options.map((option) => option.value), ['default', 'acceptEdits', 'plan', 'yolo']);
    // An option named after its id gets Cindy's name; a name of the bridge's own is kept.
    assert.deepEqual(mode.options.map((option) => option.name), ['Build', 'Edit', 'ZCode plan', 'yolo']);
    assert.equal(message.result.modes.currentModeId, 'acceptEdits');
    assert.deepEqual(message.result.modes.availableModes.map((entry) => entry.id), ['plan', 'yolo']);
    assert.deepEqual([...state.zcodeIds].sort(), ['build', 'edit', 'plan'], 'these are the ids the bridge advertised');
    assert.deepEqual([...state.optionIds], ['mode']);
  });

  test("a mode update notification is renamed too", () => {
    const state = fresh();
    const update = { params: { update: { sessionUpdate: 'current_mode_update', currentModeId: 'build' } } };
    assert.equal(relay.renameToCindy(update, state), true);
    assert.equal(update.params.update.currentModeId, 'default');

    const options = { params: { update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode', category: 'mode', currentValue: 'plan', options: [] }] } } };
    assert.equal(relay.renameToCindy(options, state), true);
    assert.equal(options.params.update.configOptions[0].currentValue, 'plan');
  });

  test('messages without a working mode are left alone', () => {
    const state = fresh();
    for (const message of [
      { result: { configOptions: [{ id: 'thought', category: 'thought_level', currentValue: 'high', options: [{ value: 'high' }] }] } },
      { params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'default and edit' } } } },
      { params: { update: { sessionUpdate: 'current_mode_update', currentModeId: 'yolo' } } },
      { id: 1, result: {} }, {}, { result: null },
    ]) {
      const before = clone(message);
      assert.equal(relay.renameToCindy(message, state), false);
      assert.deepEqual(message, before);
    }
    assert.equal([...state.zcodeIds].length, 0);
  });

  test("Cindy's ids become ZCode's on the way back", () => {
    const state = fresh();
    relay.renameToCindy({ result: { configOptions: [{ id: 'mode', category: 'mode', options: [{ value: 'build' }, { value: 'edit' }, { value: 'plan' }] }] } }, state);

    const setMode = { method: 'session/set_mode', params: { modeId: 'acceptEdits' } };
    assert.equal(relay.renameToZCode(setMode, state), true);
    assert.equal(setMode.params.modeId, 'edit');

    const asOption = { method: 'session/set_config_option', params: { sessionId: 's', configId: 'mode', value: 'default' } };
    assert.equal(relay.renameToZCode(asOption, state), true);
    assert.equal(asOption.params.value, 'build');

    // The older name of the same request, and an option that is not the mode.
    const legacy = { method: 'session/setConfigOption', params: { sessionId: 's', configId: 'mode', value: 'plan' } };
    assert.equal(relay.renameToZCode(legacy, state), false, 'plan has the same id on both sides');
    assert.equal(legacy.params.value, 'plan');
    const thought = { method: 'session/set_config_option', params: { sessionId: 's', configId: 'thought', value: 'high' } };
    assert.equal(relay.renameToZCode(thought, state), false);
    assert.equal(thought.params.value, 'high');
    const unrelated = { method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: 'edit' }] } };
    assert.equal(relay.renameToZCode(unrelated, state), false);
  });

  test('the option that carries the mode is the one the bridge advertised', () => {
    const state = fresh();
    relay.renameToCindy({ result: { configOptions: [{ id: 'permission-mode', category: 'mode', options: [{ value: 'build' }, { value: 'edit' }] }] } }, state);
    const request = { method: 'session/set_config_option', params: { configId: 'permission-mode', value: 'acceptEdits' } };
    assert.equal(relay.renameToZCode(request, state), true);
    assert.equal(request.params.value, 'edit');
  });

  test("a bridge that speaks Cindy's ids itself is passed on untouched", () => {
    const state = fresh(); // nothing advertised as ZCode's so far
    const request = { method: 'session/set_mode', params: { modeId: 'acceptEdits' } };
    assert.equal(relay.renameToZCode(request, state), false);
    assert.equal(request.params.modeId, 'acceptEdits');
  });

  test('the two tables are each other\'s inverse, in the order Cindy shows', () => {
    for (const [zcode, cindy] of Object.entries(modes.ZCODE_TO_CINDY)) assert.equal(modes.CINDY_TO_ZCODE[cindy], zcode);
    assert.deepEqual(modes.MODES, ['default', 'acceptEdits', 'plan']);
    assert.deepEqual(Object.keys(modes.ZCODE_TO_CINDY).sort(), ['build', 'edit', 'plan']);
    assert.deepEqual(Object.keys(modes.CINDY_TO_ZCODE).sort(), [...modes.MODES].sort());
    for (const mode of modes.MODES) assert.equal(typeof modes.CINDY_NAMES[mode], 'string');
    const ranks = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    assert.deepEqual(modes.EFFORTS, ranks);
  });
});

describe('the folder of a session', () => {
  test('a session gets the folder spelled the way this computer spells it', (t) => {
    withPlatform(t, 'win32');
    for (const method of relay.FOLDER_METHODS) {
      const message = { method, params: { cwd: cindyFolder, mcpServers: [] } };
      assert.equal(relay.nativeFolder(message), true, method);
      assert.equal(message.params.cwd, nativeFolder);
      assert.deepEqual(message.params.mcpServers, [], 'the rest of the request is not touched');
    }
    assert.deepEqual([...relay.FOLDER_METHODS].sort(), ['session/load', 'session/new', 'session/resume']);
  });

  test('a folder that is already native, relative or absent is left alone', (t) => {
    withPlatform(t, 'win32');
    for (const cwd of [nativeFolder, 'work/zcode', '', undefined, null, 42, 'D:zcode']) {
      const message = { method: 'session/new', params: { cwd } };
      assert.equal(relay.nativeFolder(message), false, String(cwd));
      assert.equal(message.params.cwd, cwd);
    }
    const without = { method: 'session/new', params: { mcpServers: [] } };
    assert.equal(relay.nativeFolder(without), false);
    // Other requests may name a folder; they are not rewritten.
    const prompt = { method: 'session/prompt', params: { cwd: cindyFolder, prompt: [] } };
    assert.equal(relay.nativeFolder(prompt), false);
    assert.equal(prompt.params.cwd, cindyFolder);
  });

  test('on macOS and Linux the folder is passed on as Cindy wrote it', (t) => {
    withPlatform(t, 'linux');
    const message = { method: 'session/new', params: { cwd: cindyFolder } };
    assert.equal(relay.nativeFolder(message), false);
    assert.equal(message.params.cwd, cindyFolder);
  });

  test('goes through the line relay in pieces, with its line ending kept', async (t) => {
    // Windows is put on here, so that this runs the same way on every computer.
    withPlatform(t, 'win32');
    const newSession = { jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: cindyFolder, mcpServers: [] } };
    const whole = line(newSession, '\r\n');
    const cut = 30;
    const out = await through('to-agent', fresh(), [whole.subarray(0, cut), whole.subarray(cut, cut + 7), whole.subarray(cut + 7)]);
    assert.equal(out.toString('utf8'), line({ ...newSession, params: { cwd: nativeFolder, mcpServers: [] } }, '\r\n').toString('utf8'));
  });
});

describe("Cindy's briefing in the first message", () => {
  const briefing = { type: 'text', text: '# Maker Memory\n\n…rules of the memory…\n\n插件召回规则：…' };
  const request = { type: 'text', text: '把这几个问题修复下' };
  const prompt = (...blocks) => ({ method: 'session/prompt', params: { sessionId: 's', prompt: blocks } });

  test('goes behind what the user wrote, in the same message', () => {
    const state = fresh();
    const message = prompt(briefing, request);
    assert.equal(relay.putBriefingLast(message, state), true);
    assert.deepEqual(message.params.prompt, [request, briefing]);
    assert.equal(state.prompted, true);

    const state2 = fresh();
    const attachment = { type: 'resource_link', uri: 'file:///notes.md', name: 'notes.md' };
    const message2 = prompt(briefing, request, attachment);
    assert.equal(relay.putBriefingLast(message2, state2), true);
    assert.deepEqual(message2.params.prompt, [request, attachment, briefing]);
  });

  test('is recognised by each of its parts: the briefing is one block whose first line varies', () => {
    assert.ok(relay.BRIEFING_MARKERS.length >= 2);
    assert.equal(new Set(relay.BRIEFING_MARKERS).size, relay.BRIEFING_MARKERS.length);
    for (const marker of relay.BRIEFING_MARKERS) {
      const state = fresh();
      const block = { type: 'text', text: `Something else first.\n\n${marker} …more of the briefing…` };
      const message = prompt(block, request);
      assert.equal(relay.putBriefingLast(message, state), true, marker);
      assert.deepEqual(message.params.prompt, [request, block], marker);
    }
  });

  test('is not guessed from the position alone', () => {
    const cases = [
      prompt(request, briefing), // the request comes first: nothing to move
      prompt({ type: 'resource_link', uri: 'file:///a', name: 'a' }, request), // the first block is not text
      prompt(briefing), // one block only
      prompt({ type: 'text', text: 'A request that starts a task' }, request),
      { method: 'session/prompt', params: { sessionId: 's', prompt: 'not a list' } },
      { method: 'session/prompt', params: { sessionId: 's' } },
      { method: 'session/update', params: { sessionId: 's', prompt: [briefing, request] } },
      {},
    ];
    for (const message of cases) {
      const before = clone(message);
      assert.equal(relay.putBriefingLast(message, fresh()), false);
      assert.deepEqual(message, before);
    }
  });

  test('a briefing in a later message stays where it is', () => {
    const state = fresh();
    const later = { method: 'session/prompt', params: { sessionId: 's', prompt: [briefing, request] } };
    assert.equal(relay.putBriefingLast(later, { prompted: true }), false);
    assert.deepEqual(later.params.prompt, [briefing, request]);
  });
});

describe('the line relay', () => {
  const text = '汉字 é — \\ "quoted" \n\tend';

  test('a line with nothing to rewrite is forwarded byte for byte', async () => {
    const state = fresh();
    // Carries a marker, is parsed, and has nothing to move: the original bytes go out, \r included.
    const untouched = line({ jsonrpc: '2.0', id: 7, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text }] } }, '\r\n');
    // Carries no marker, so it is not even parsed.
    const opaque = line({ jsonrpc: '2.0', id: 8, method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }, '\r\n');
    assert.equal(opaque.includes(13), true, 'the line ends with CRLF');
    const out = await through('to-agent', state, [untouched, opaque]);
    assert.deepEqual(out, Buffer.concat([untouched, opaque]));

    const last = line({ jsonrpc: '2.0', id: 9, result: { stopReason: 'end_turn' } });
    const back = await through('to-cindy', state, [opaque, last]);
    assert.deepEqual(back, Buffer.concat([opaque, last]));
  });

  test('a line that arrives in pieces is reassembled, rewritten and closed with its own line ending', async () => {
    // Cindy's briefing moves behind the request: a rewriting that every computer makes.
    const briefing = { type: 'text', text: '# Maker Memory\n\n…rules of the memory…' };
    const request = { type: 'text', text: '把这几个问题修复下' };
    const firstMessage = (id, prompt, ending = '\r\n') => line({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: 's', prompt } }, ending);
    const whole = firstMessage(1, [briefing, request]);
    // The first cut falls one byte into the character "…", which takes three.
    const cut = whole.indexOf(Buffer.from('…', 'utf8')) + 1;
    assert.equal(whole[cut] & 0xc0, 0x80, 'the cut is inside a character');
    const out = await through('to-agent', fresh(), [whole.subarray(0, cut), whole.subarray(cut, cut + 7), whole.subarray(cut + 7)]);
    assert.equal(out.toString('utf8'), firstMessage(1, [request, briefing]).toString('utf8'));

    // A line without its newline is flushed when the input ends, and gets one.
    const tail = firstMessage(2, [briefing, request], '\n').subarray(0, -1);
    assert.equal(tail.includes(13), false);
    const out2 = await through('to-agent', fresh(), [tail]);
    assert.equal(out2.toString('utf8'), `${firstMessage(2, [request, briefing], '\n').toString('utf8')}`);
  });

  test('text that does not parse or makes no sense is forwarded unchanged', async () => {
    const state = fresh();
    const pieces = [
      'not json at all, but it mentions session/prompt\n',
      '[1, 2, 3]\n',
      'null\n',
      '{"jsonrpc":"2.0","id":3,"method":"session/new","params":"a string"}\n',
      '{"jsonrpc":"2.0","id":4,"method":"session/new","params":{"cwd":42}}\n',
      '{"jsonrpc":"2.0","id":5,"method":"set_mode","params":null}\n',
      '{"jsonrpc":"2.0","id":6,"method":"session/prompt","params":{"prompt":[{"type":"text","text":"# Maker Memory"}]}}\n',
    ];
    const out = await through('to-agent', state, pieces.map((piece) => Buffer.from(piece, 'utf8')));
    assert.equal(out.toString('utf8'), pieces.join(''));
  });

  test('one state serves both directions: what the bridge advertised decides what goes back', async () => {
    const state = fresh();
    const advertised = line({ jsonrpc: '2.0', id: 1, result: { sessionId: 's', configOptions: [{ id: 'mode', category: 'mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }, { value: 'edit', name: 'edit' }, { value: 'plan', name: 'plan' }] }] } });
    const toCindy = await through('to-cindy', state, [advertised]);
    const reply = JSON.parse(toCindy.toString('utf8'));
    assert.deepEqual(reply.result.configOptions[0].options.map((option) => option.value), ['default', 'acceptEdits', 'plan']);

    const toAgent = await through('to-agent', state, [line({ jsonrpc: '2.0', id: 2, method: 'session/set_mode', params: { modeId: 'acceptEdits' } })]);
    assert.equal(JSON.parse(toAgent.toString('utf8')).params.modeId, 'edit');
  });

  test('every rewriting that applies runs, each with its own effect', () => {
    const state = fresh();
    const message = { method: 'session/set_mode', params: { modeId: 'acceptEdits' } };
    assert.equal(relay.toZCode(message, state), false, 'nothing was advertised yet');
    state.zcodeIds.add('edit');
    assert.equal(relay.toZCode(message, state), true);
    assert.equal(message.params.modeId, 'edit');

    const first = { method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: '# Maker Memory …' }, { type: 'text', text: 'go' }] } };
    assert.equal(relay.toZCode(first, state), true);
    assert.equal(state.prompted, true);
    assert.equal(relay.toZCode(first, state), false, 'and only once per session');
  });
});
