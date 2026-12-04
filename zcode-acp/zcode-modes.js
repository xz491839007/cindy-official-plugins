'use strict';

/*
 * Working-mode names, and how they meet Cindy.
 *
 * ZCode's modes are plan / build / edit / guarded / yolo. Cindy only understands its own permission
 * modes — default, acceptEdits, auto, plan — and ignores other names. ZCode itself treats
 * `default` as build ("ask before changes") and `acceptEdits` as edit, so the engine entry renames
 * those three ids in both directions (zcode-relay.js) and the plugin advertises them as Cindy modes.
 * guarded ("ask when there's risk") and yolo ("full access") have no Cindy equivalent: Cindy always
 * offers its own Full access, which approves every permission request instead.
 */

const ZCODE_TO_CINDY = Object.freeze({ build: 'default', edit: 'acceptEdits', plan: 'plan' });
const CINDY_TO_ZCODE = Object.freeze({ default: 'build', acceptEdits: 'edit', plan: 'plan' });
/** Shown by Cindy in place of the bridge's lower-case option names. */
const CINDY_NAMES = Object.freeze({ default: 'Build', acceptEdits: 'Edit', plan: 'Plan' });

/**
 * What the plugin publishes for the engine when the bridge offers all three: Cindy's own order,
 * as in its built-in engines (Full access is appended by Cindy itself).
 */
const MODES = Object.freeze(['default', 'acceptEdits', 'plan']);
/** Cindy reasoning levels, low → high; only these are reported as a model's `efforts`. */
const EFFORTS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

module.exports = { CINDY_NAMES, CINDY_TO_ZCODE, EFFORTS, MODES, ZCODE_TO_CINDY };
