'use strict';

/*
 * The ACP relay between Cindy and the ZCode bridge (used by zcode-acp.js). A line is parsed only
 * when it can carry something this plugin rewrites; everything else is forwarded byte for byte.
 *
 *   to Cindy   ZCode's mode ids become Cindy's (build → default, edit → acceptEdits).
 *   to ZCode   Cindy's mode ids become ZCode's; the folder of a session is spelled the way this
 *              computer and the ZCode desktop app spell it; Cindy's briefing goes behind the
 *              user's message.
 */

const path = require('node:path');
const { Transform } = require('node:stream');

const modes = require('./zcode-modes');

const NEWLINE = Buffer.from('\n');

/** Requests that name the folder a session works in. */
const FOLDER_METHODS = ['session/new', 'session/load', 'session/resume'];

/**
 * What Cindy's briefing for plugin engines is made of (Cindy 0.1.155). The briefing is one text
 * block joined from the parts that apply to a task, so its first line varies: a task in a folder
 * with memory starts with the memory rules, a task elsewhere with the plugin roster. A first block
 * that contains any of these is Cindy's briefing.
 */
const BRIEFING_MARKERS = [
  '# Maker Memory', // memory rules
  '插件召回规则：', // plugin roster
  '<cindy-skills>', // skill list
  'Cindy Orca teams have independent Worker sessions', // Orca discovery
  '<cindy-extra-reference-directories>', // directory grants
  '<cindy-extra-writable-directories>',
  '<cindy-directory-grants-update>',
  '[Context restored after compaction:', // the briefing repeated after a compaction
];

/* ───────────────────────── mode ids ───────────────────────── */

/**
 * Renames mode ids in a message on its way to Cindy. Returns whether anything changed.
 * `state.zcodeIds` collects the ZCode ids this bridge actually advertises (the inbound side only
 * translates those), `state.optionIds` the config option that carries the mode.
 */
function renameToCindy(message, state) {
  let changed = false;
  const cindyId = (value) => {
    const mapped = modes.ZCODE_TO_CINDY[value];
    if (!mapped) return value;
    state.zcodeIds.add(value);
    changed = true;
    return mapped;
  };
  const options = (list) => {
    if (!Array.isArray(list)) return;
    for (const option of list) {
      if (!option || option.category !== 'mode') continue;
      state.optionIds.add(String(option.id));
      if (typeof option.currentValue === 'string') option.currentValue = cindyId(option.currentValue);
      if (!Array.isArray(option.options)) continue;
      for (const entry of option.options) {
        if (!entry || typeof entry.value !== 'string' || !modes.ZCODE_TO_CINDY[entry.value]) continue;
        const before = entry.value;
        entry.value = cindyId(before);
        if (entry.name === before) entry.name = modes.CINDY_NAMES[entry.value];
      }
    }
  };
  const result = message.result;
  if (result && typeof result === 'object') {
    options(result.configOptions);
    const modeList = result.modes;
    if (modeList && typeof modeList === 'object') {
      if (typeof modeList.currentModeId === 'string') modeList.currentModeId = cindyId(modeList.currentModeId);
      if (Array.isArray(modeList.availableModes)) {
        for (const entry of modeList.availableModes) if (entry && typeof entry.id === 'string') entry.id = cindyId(entry.id);
      }
    }
  }
  const update = message.params && message.params.update;
  if (update && typeof update === 'object') {
    if (update.sessionUpdate === 'config_option_update') options(update.configOptions);
    else if (update.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string') {
      update.currentModeId = cindyId(update.currentModeId);
    }
  }
  return changed;
}

/**
 * Renames Cindy's mode ids in a request on its way to the bridge. Returns whether anything changed.
 * Only ids this bridge advertised as ZCode's are translated, so a bridge that ever speaks Cindy's
 * ids itself is passed on untouched.
 */
function renameToZCode(message, state) {
  const params = message.params;
  if (!params || typeof params !== 'object' || typeof message.method !== 'string') return false;
  const zcodeId = (value) => (typeof value === 'string' && state.zcodeIds.has(modes.CINDY_TO_ZCODE[value]) ? modes.CINDY_TO_ZCODE[value] : value);
  let field = null;
  if (message.method === 'session/set_mode') field = 'modeId';
  else if (message.method === 'session/set_config_option' || message.method === 'session/setConfigOption') {
    if (state.optionIds.has(String(params.configId))) field = 'value';
  }
  if (!field) return false;
  const next = zcodeId(params[field]);
  if (next === params[field]) return false;
  params[field] = next;
  return true;
}

/* ───────────────────────── folder of a session ───────────────────────── */

/**
 * Spells the folder of a new or resumed session the way this computer does. Returns whether it
 * changed.
 *
 * Cindy writes paths with forward slashes (`D:/work`). ZCode stores the folder exactly as it
 * receives it, and its desktop app asks for the sessions of a folder by that exact string, as it
 * spells the folder itself (`D:\work`). A session created with Cindy's spelling is kept, but the
 * ZCode app never finds it, even when that folder is opened there. ZCode itself does not mind
 * either spelling.
 */
function nativeFolder(message) {
  if (process.platform !== 'win32') return false;
  const params = message.params;
  if (!params || typeof params !== 'object' || typeof message.method !== 'string') return false;
  if (!FOLDER_METHODS.includes(message.method)) return false;
  const folder = params.cwd;
  if (typeof folder !== 'string' || !folder || !path.isAbsolute(folder)) return false;
  const native = path.resolve(folder);
  if (native === folder) return false;
  params.cwd = native;
  return true;
}

/* ───────────────────────── Cindy's briefing ───────────────────────── */

/**
 * Moves Cindy's briefing behind the user's message in the first prompt of a session. Returns
 * whether anything changed.
 *
 * Cindy cannot hand a plugin engine its system prompt, so it puts its briefing (memory rules,
 * plugin roster, skills, directory grants) in front of the first message. ZCode names a session
 * after the first 1,200 characters of that message, which then are briefing text rather than the
 * request. The briefing stays in the same message, only after what the user wrote. A first prompt
 * that does not begin with Cindy's briefing is left alone.
 */
function putBriefingLast(message, state) {
  if (message.method !== 'session/prompt') return false;
  const first = !state.prompted;
  state.prompted = true;
  const prompt = message.params && message.params.prompt;
  if (!first || !Array.isArray(prompt) || prompt.length < 2) return false;
  const lead = prompt[0];
  if (!lead || lead.type !== 'text' || typeof lead.text !== 'string') return false;
  if (!BRIEFING_MARKERS.some((marker) => lead.text.includes(marker))) return false;
  prompt.push(prompt.shift());
  return true;
}

/* ───────────────────────── the line relay ───────────────────────── */

/** One request on its way to the bridge, with every rewriting that applies to it. */
function toZCode(message, state) {
  // Every step runs, whatever the earlier ones changed: each has its own side effects.
  let changed = renameToZCode(message, state);
  changed = nativeFolder(message) || changed;
  return putBriefingLast(message, state) || changed;
}

/**
 * A line relay that rewrites what it can. A line is parsed only when it mentions a field that can
 * be rewritten; every other line — and anything that does not parse — is forwarded byte for byte.
 */
function createRelay(direction, state) {
  const toCindy = direction === 'to-cindy';
  // Substrings that only occur outside JSON strings (a quote inside one is escaped), so a line is
  // parsed only when it can carry something this relay rewrites.
  const markers = toCindy
    ? ['"configOptions"', '"current_mode_update"', '"modes"']
    : ['set_config_option', 'setConfigOption', 'set_mode', 'session/new', 'session/load', 'session/resume', 'session/prompt'];
  let pending = Buffer.alloc(0);

  /** Forwards one complete line, rewritten only when something in it changed. */
  const forward = (line) => {
    const original = () => {
      relay.push(line);
      relay.push(NEWLINE);
    };
    if (!markers.some((marker) => line.includes(marker))) {
      original();
      return;
    }
    // A trailing \r is not part of the JSON; it is put back after a rewritten line.
    const body = line.length && line[line.length - 1] === 13 ? line.subarray(0, line.length - 1) : line;
    const tail = body.length === line.length ? NEWLINE : Buffer.from('\r\n');
    let message = null;
    try {
      message = JSON.parse(body.toString('utf8'));
    } catch {
      // not JSON: forwarded unchanged below
    }
    let changed = false;
    if (message && typeof message === 'object') {
      try {
        changed = toCindy ? renameToCindy(message, state) : toZCode(message, state);
      } catch {
        changed = false;
      }
    }
    if (!changed) {
      original();
      return;
    }
    relay.push(Buffer.from(JSON.stringify(message), 'utf8'));
    relay.push(tail);
  };

  const relay = new Transform({
    transform(chunk, encoding, callback) {
      try {
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        let start = 0;
        for (let index = pending.indexOf(10); index !== -1; index = pending.indexOf(10, start)) {
          forward(pending.subarray(start, index));
          start = index + 1;
        }
        pending = pending.subarray(start);
        callback();
      } catch (error) {
        callback(error);
      }
    },
    flush(callback) {
      try {
        if (pending.length) forward(pending);
        pending = Buffer.alloc(0);
        callback();
      } catch (error) {
        callback(error);
      }
    },
  });
  return relay;
}

module.exports = {
  BRIEFING_MARKERS,
  FOLDER_METHODS,
  createRelay,
  nativeFolder,
  putBriefingLast,
  renameToCindy,
  renameToZCode,
  toZCode,
};
