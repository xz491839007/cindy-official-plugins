// Run: node --test .tests/zcode-acp/models.test.mjs
//
// Why: what Cindy shows for the engine — the models with their reasoning levels, and the working
// modes — is read from the lists the ZCode bridge sends. The lists come from somewhere else, so
// the reading is strict: only Cindy's own reasoning levels are reported, a default level counts
// only when it is one of them, and a model needs an id to be listed at all.
// zcode-models.js has no side effects; nothing is started here.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './helpers.mjs';

const catalog = load('zcode-models.js');
const modes = load('zcode-modes.js');

const thought = (current, values) => [{ id: 'thought', category: 'thought_level', currentValue: current, options: values.map((value) => ({ value })) }];

describe('finding an option', () => {
  test('the option of a category, or the first one with one of the fallback ids', () => {
    const options = [{ id: 'other', category: 'other' }, { id: 'mode', category: 'mode' }];
    assert.equal(catalog.findOption(options, 'mode', ['mode']), options[1]);
    assert.equal(catalog.findOption([{ id: 'reasoning_effort' }], 'thought_level', ['thought_level', 'reasoning_effort']).id, 'reasoning_effort');
    assert.equal(catalog.findOption([{ id: 'x' }], 'thought_level', ['thought_level', 'reasoning_effort']), undefined);
  });

  test('a missing or unusable list has no options', () => {
    for (const options of [undefined, null, 'mode', 42]) assert.equal(catalog.findOption(options, 'mode', ['mode']), undefined);
    assert.equal(catalog.findOption([null, 'mode', { id: 'elsewhere' }], 'mode', ['mode']), undefined);
    assert.deepEqual(catalog.findOption([{ id: 'mode' }], 'mode', ['mode']), { id: 'mode' }, 'an option without a category is found by its id');
  });
});

describe('one model of the list', () => {
  const entry = { value: 'account:plan\\GLM-X', name: 'GLM-X', description: 'Fast at code', group: 'Plan' };

  test('id, name, description and group come from the list entry', () => {
    assert.deepEqual(catalog.describeModel(entry, null, 'Account'), { id: 'account:plan\\GLM-X', name: 'GLM-X', description: 'Fast at code', group: 'Plan' });
  });

  test('a name falls back to the id; the group to the account; the rest is left out', () => {
    assert.deepEqual(catalog.describeModel({ value: 'm' }, null, 'Account'), { id: 'm', name: 'm', group: 'Account' });
    assert.deepEqual(catalog.describeModel({ value: 'm', group: '' }, null, 'Account'), { id: 'm', name: 'm', group: 'Account' });
    assert.deepEqual(catalog.describeModel({ value: 'm', name: 42, description: false }, null, undefined), { id: 'm', name: 'm' });
  });

  test('an entry without an id is not a model', () => {
    for (const bad of [undefined, null, {}, { value: '' }, { value: 42 }, { value: '   ' }]) assert.equal(catalog.describeModel(bad, null, 'Plan'), null);
  });

  test('long text is cut, and only text is taken', () => {
    const long = 'x'.repeat(500);
    const model = catalog.describeModel({ value: long, name: long, description: long, group: long }, null, long);
    assert.equal(model.id.length, 256);
    assert.equal(model.name.length, 200);
    assert.equal(model.description.length, 200);
    assert.equal(model.group.length, 200);
    assert.deepEqual(catalog.describeModel({ value: 'm', name: ['no'], description: { no: true } }, null, { no: true }), { id: 'm', name: 'm' });
  });

  test('the reasoning levels are the ones Cindy knows, in Cindy\'s order, with the selected one', () => {
    const model = catalog.describeModel(entry, thought('max', ['max', 'turbo', 'high', 'LOW', 'low']), null);
    assert.deepEqual(model.efforts, ['low', 'high', 'max']);
    assert.equal(model.defaultEffort, 'max');

    const upper = catalog.describeModel(entry, thought('HIGH', ['high', 'max']), null);
    assert.deepEqual(upper.efforts, ['high', 'max']);
    assert.equal(upper.defaultEffort, 'high');
  });

  test('a default level outside the reported ones is not reported as the default', () => {
    const model = catalog.describeModel(entry, thought('turbo', ['high', 'max', 'turbo']), null);
    assert.deepEqual(model.efforts, ['high', 'max']);
    assert.equal(Object.hasOwn(model, 'defaultEffort'), false);
  });

  test('no thought option, or no list, means no reasoning levels', () => {
    for (const list of [null, undefined, [], [{ id: 'mode', category: 'mode' }], thought('high', [])]) {
      const model = catalog.describeModel(entry, list, null);
      assert.equal(Object.hasOwn(model, 'efforts'), false);
      assert.equal(Object.hasOwn(model, 'defaultEffort'), false);
    }
    // An older bridge that calls the option differently is understood too.
    assert.deepEqual(catalog.describeModel(entry, thought('low', ['low', 'high']).map((option) => ({ ...option, category: undefined, id: 'reasoning_effort' })), null).efforts, ['low', 'high']);
  });

  test('nothing in the lists that is not shaped like an option breaks the reading', () => {
    // The first option of the category counts, even when it carries nothing usable.
    const empty = catalog.describeModel(entry, [null, 'text', 7, { category: 'thought_level', options: 'no list' }, { category: 'thought_level', options: [{ value: 'high' }] }], null);
    assert.equal(Object.hasOwn(empty, 'efforts'), false);

    const junk = catalog.describeModel(entry, [null, 'text', 7, { category: 'thought_level', options: [null, 1, { value: 2 }, { value: 'high' }], currentValue: 5 }], null);
    assert.deepEqual(junk.efforts, ['high']);
    assert.equal(Object.hasOwn(junk, 'defaultEffort'), false);
  });
});

describe('the working modes the plugin advertises', () => {
  const modeOption = (...values) => [{ id: 'mode', category: 'mode', options: values.map((value) => ({ value })) }];

  test("Cindy's modes, in Cindy's order, for those the bridge offers", () => {
    assert.deepEqual(catalog.advertisedModes(modeOption('plan', 'yolo', 'edit', 'guarded', 'build')), ['default', 'acceptEdits', 'plan']);
    assert.deepEqual(catalog.advertisedModes(modeOption('plan', 'build')), ['default', 'plan']);
  });

  test('nothing is advertised without a mode option', () => {
    for (const options of [undefined, null, [], [{ id: 'thought', category: 'thought_level', options: [{ value: 'high' }] }], modeOption('yolo', 'guarded')]) {
      assert.deepEqual(catalog.advertisedModes(options), []);
    }
  });

  test('the reading agrees with zcode-modes.js', () => {
    assert.equal(catalog.MAX_MODELS, 200);
    for (const mode of modes.MODES) {
      assert.deepEqual(catalog.advertisedModes(modeOption(modes.CINDY_TO_ZCODE[mode])), [mode]);
    }
  });
});
