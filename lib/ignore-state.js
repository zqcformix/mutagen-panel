'use strict';

const { IGNORE_TEMPLATES } = require('../public/ignore-rules');

const validSource = (value) => ['manual', 'preset', 'unknown'].includes(value)
  || IGNORE_TEMPLATES.some((template) => value === `template:${template.id}`);

/** Provenance belongs to panel metadata, never to Mutagen's session configuration. */
function normalizeRuleSources(input, rules, previousSources = [], previousRules = []) {
  if (Array.isArray(input) && input.length === rules.length) {
    return input.map((source) => validSource(source) ? source : 'unknown');
  }
  const previous = new Map();
  previousRules.forEach((rule, index) => {
    if (!previous.has(rule)) previous.set(rule, []);
    previous.get(rule).push(validSource(previousSources[index]) ? previousSources[index] : 'unknown');
  });
  return rules.map((rule) => previous.get(rule)?.shift() || 'unknown');
}

/** Mutagen's public JSON combines global/config-file rules before command-line rules. */
function sessionIgnoreInfo(session, meta = {}) {
  const ignore = session.ignore || {};
  const rules = Array.isArray(ignore.paths) ? ignore.paths : [];
  const stored = meta.spec && Array.isArray(meta.spec.ignores) ? meta.spec.ignores : [];
  const sources = rules.map(() => 'unknown');
  const offset = rules.length - stored.length;
  let configSeparated = false;
  // Extra flags may append ignores or load other configuration. Do not guess their origin.
  if (meta.spec && !meta.spec.extraArgs && offset >= 0 && stored.every((rule, index) => rules[offset + index] === rule)) {
    configSeparated = true;
    for (let index = 0; index < offset; index++) sources[index] = 'global';
    normalizeRuleSources(meta.ignoreSources, stored).forEach((source, index) => { sources[offset + index] = source; });
  }
  return {
    id: session.identifier,
    rules,
    sources,
    ignoreVcs: ignore.vcs === true,
    syntax: ignore.syntax || 'mutagen',
    configSeparated,
  };
}

module.exports = { normalizeRuleSources, sessionIgnoreInfo };
