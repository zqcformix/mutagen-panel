'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeRuleSources, sessionIgnoreInfo } = require('../lib/ignore-state');
const { normalizeSpec, buildCreateArgs } = require('../lib/spec');
const { IGNORE_TEMPLATES } = require('../public/ignore-rules');
const { planTemplateUpdate, remapSources, sourceLabel } = require('../public/sync-diagnostics');

test('provenance is recorded explicitly, never inferred from a familiar pattern', () => {
  assert.deepEqual(normalizeRuleSources(undefined, ['build', '.cache']), ['unknown', 'unknown']);
  assert.deepEqual(normalizeRuleSources(['manual', 'template:harmony'], ['build', '.cache']), ['manual', 'template:harmony']);
  assert.deepEqual(normalizeRuleSources(['global', 'template:unrecognized'], ['build', '.cache']), ['unknown', 'unknown']);
});

test('source remapping retains repeated patterns in order and recognizes new manual rules', () => {
  const before = ['build', '!build', 'build'];
  const sources = ['template:harmony', 'manual', 'preset'];
  assert.deepEqual(normalizeRuleSources(null, ['!build', 'build', 'build', '.new'], sources, before), ['manual', 'template:harmony', 'preset', 'unknown']);
  assert.deepEqual(remapSources(before, sources, ['!build', 'build', 'build', '.new']), ['manual', 'template:harmony', 'preset', 'manual']);
});

test('effective info separates a known global prefix without changing the engine order', () => {
  const session = { identifier: 'sync_test', ignore: { paths: ['*.tmp', 'build', '!build', 'build'], vcs: true } };
  const meta = { spec: { ignores: ['build', '!build', 'build'], extraArgs: '' }, ignoreSources: ['template:harmony', 'manual', 'preset'] };
  const info = sessionIgnoreInfo(session, meta);
  assert.deepEqual(info.rules, session.ignore.paths);
  assert.deepEqual(info.sources, ['global', 'template:harmony', 'manual', 'preset']);
  assert.equal(info.configSeparated, true);
  assert.equal(info.ignoreVcs, true);
  assert.equal(info.syntax, 'mutagen');
});

test('unknown configuration and extra flags never produce fabricated global provenance', () => {
  const session = { ignore: { paths: ['build', 'extra'], syntax: 'docker' } };
  for (const meta of [{}, { spec: { ignores: ['build'] } }, { spec: { ignores: ['build', 'extra'], extraArgs: '--ignore extra' } }]) {
    const info = sessionIgnoreInfo(session, meta);
    assert.deepEqual(info.sources, ['unknown', 'unknown']);
    assert.equal(info.configSeparated, false);
    assert.equal(info.syntax, 'docker');
  }
});

test('unchanged configuration serializes identically across repeated snapshots', () => {
  const session = { identifier: 'sync_test', ignore: { paths: ['build'] } };
  assert.equal(JSON.stringify(sessionIgnoreInfo(session)), JSON.stringify(sessionIgnoreInfo(session)));
  assert.equal(Object.hasOwn(sessionIgnoreInfo(session), 'capturedAt'), false);
});

test('backend preserves spaces and repeated negation ordering through CLI arguments', () => {
  const spec = normalizeSpec({ remote: { path: '/tmp/remote' }, local: { path: '/tmp/local' }, ignores: 'My Project/cache\nbuild\n!build\nbuild' });
  assert.deepEqual(spec.ignores, ['My Project/cache', 'build', '!build', 'build']);
  const args = buildCreateArgs(spec);
  const passed = args.flatMap((value, index) => value === '--ignore' ? [args[index + 1]] : []);
  assert.deepEqual(passed, spec.ignores);
  assert.throws(() => normalizeSpec({ ...spec, ignores: 'path,with,commas' }), /逗号/);
  assert.throws(() => normalizeSpec({ ...spec, ignores: ['one\ntwo'] }), /一行/);
});

const harmony = IGNORE_TEMPLATES.find((item) => item.id === 'harmony');
test('explicit Harmony migration replaces old root caches and preserves shared configuration', () => {
  const rules = ['/.cache', '/.clang-format', '/.clang-tidy', '/.clangd', 'manual/path', '!build/keep'];
  const plan = planTemplateUpdate(rules, rules.map(() => 'unknown'), harmony, { localClangd: true });
  assert.ok(plan.rules.includes('.cache'));
  assert.ok(plan.rules.includes('.clangd'));
  assert.ok(!plan.rules.some((item) => ['/.cache', '/.clang-format', '/.clang-tidy', '/.clangd'].includes(item)));
  assert.ok(plan.rules.includes('manual/path'));
  assert.ok(plan.rules.includes('!build/keep'));
  assert.equal(plan.sources[plan.rules.indexOf('.cache')], 'template:harmony');
  assert.equal(plan.diff.changed, true);
  assert.deepEqual(rules, ['/.cache', '/.clang-format', '/.clang-tidy', '/.clangd', 'manual/path', '!build/keep']);
});

test('template migration respects deliberately rooted manual rules', () => {
  const rules = ['/.cache', '/.clang-format', '/.clang-tidy', '/.clangd'];
  const plan = planTemplateUpdate(rules, rules.map(() => 'manual'), harmony, { localClangd: true });
  rules.forEach((rule) => assert.ok(plan.rules.includes(rule)));
  assert.ok(!plan.rules.includes('.cache'));
  assert.ok(!plan.rules.includes('.clangd'));
});

test('optional clangd can be disabled without removing manual entries', () => {
  const rules = ['.clangd', '.clangd'];
  const plan = planTemplateUpdate(rules, ['preset', 'manual'], harmony, { localClangd: false });
  assert.equal(plan.rules.filter((item) => item === '.clangd').length, 1);
  assert.equal(plan.sources[plan.rules.indexOf('.clangd')], 'manual');
  assert.equal(sourceLabel('vcs'), '忽略版本库开关');
});
