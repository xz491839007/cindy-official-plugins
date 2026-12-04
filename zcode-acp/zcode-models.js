'use strict';

/*
 * What the plugin publishes about the models and working modes the ZCode bridge offers, read from
 * the bridge's `configOptions` lists. Pure functions: worker.js does the asking, this file does the
 * reading, so the reading can be checked without ZCode.
 */

const modes = require('./zcode-modes');

const MAX_MODELS = 200;
const MAX_ID_LENGTH = 256;
const MAX_TEXT_LENGTH = 200;

/** A field's text, cut to its limit; anything but a non-blank string is left out. */
const text = (value, max) => (typeof value === 'string' && value.trim() ? value.slice(0, max) : undefined);

/** The option of a category, or failing that the first option with one of the fallback ids. */
function findOption(options, category, fallbackIds) {
  const list = Array.isArray(options) ? options : [];
  for (const option of list) {
    if (option && typeof option === 'object' && option.category === category) return option;
  }
  return list.find((option) => option && typeof option === 'object' && fallbackIds.includes(option.id));
}

/**
 * One model of the bridge's provider list.
 *   entry   the list entry (`value`, `name`, `description`, `group`)
 *   list    the options as they are with this model selected (where its reasoning levels are
 *           published), or null when they could not be read
 *   provider  the account name when the list belongs to a single one (a model without a group of
 *             its own is filed under it)
 */
function describeModel(entry, list, provider) {
  const id = text(entry && entry.value, MAX_ID_LENGTH);
  if (!id) return null;
  const model = { id, name: text(entry.name, MAX_TEXT_LENGTH) || id.slice(0, MAX_TEXT_LENGTH) };
  const description = text(entry.description, MAX_TEXT_LENGTH);
  if (description) model.description = description;
  const group = text(entry.group, MAX_TEXT_LENGTH) || text(provider, MAX_TEXT_LENGTH);
  if (group) model.group = group;
  const effort = list ? findOption(list, 'thought_level', ['thought_level', 'reasoning_effort']) : null;
  const levels = effort && Array.isArray(effort.options) ? effort.options : [];
  const efforts = modes.EFFORTS.filter((level) => levels.some((item) => item && typeof item.value === 'string' && item.value.toLowerCase() === level));
  if (efforts.length) {
    model.efforts = efforts;
    const selected = typeof effort.currentValue === 'string' ? effort.currentValue.toLowerCase() : '';
    if (efforts.includes(selected)) model.defaultEffort = selected;
  }
  return model;
}

/** Cindy's working modes among those the bridge advertises, in Cindy's own order. */
function advertisedModes(options) {
  const modeOption = findOption(options, 'mode', ['mode']);
  const advertised = modeOption && Array.isArray(modeOption.options) ? modeOption.options : [];
  return modes.MODES.filter((mode) => advertised.some((item) => item && modes.ZCODE_TO_CINDY[item.value] === mode));
}

module.exports = { advertisedModes, describeModel, findOption, MAX_MODELS };
