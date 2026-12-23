'use strict';

const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const specs = require('../lib/spec');
const { alignmentRules, checkMode } = require('../lib/git-align');
const { normalizeRuleSources, sessionIgnoreInfo } = require('../lib/ignore-state');

function harness({ paused = false, failure, existingRules = false, mode = 'two-way-safe' } = {}) {
  const spec = specs.normalizeSpec({ local: { path: path.resolve('local') },
    remote: { host: 'test.invalid', path: '/app' }, ignores: ['build'] });
  if (existingRules) spec.ignores.push(...alignmentRules(spec));
  const current = { identifier: 'old', mode, paused, alpha: { protocol: 'ssh', ...spec.remote },
    beta: { protocol: 'local', ...spec.local }, ignore: { paths: ['global', ...spec.ignores] } };
  const meta = { title: 'Test', groupId: 'dev', spec, ignoreSources: ['manual'] };
  const events = [];
  const ctx = vm.createContext({
    specs, alignmentRules, checkGitMode: checkMode, normalizeRuleSources, sessionIgnoreInfo,
    store: { data: { sessions: { old: meta } } }, specOf: () => spec, ssh: {}, config: {}, TEMP_LABEL: 'temp',
    badRequest: message => new Error(message), setOp() {}, kick() { events.push('poll'); },
    addLog(entry) { events.push('log ' + entry.code); },
    mgMust: async args => {
      const op = args[1];
      if (op === 'list') return { stdout: JSON.stringify([current, { identifier: 'other' }]) };
      events.push(op + ' ' + args[2]);
      if (failure === op) throw new Error(op + ' failed');
      if (op === 'pause' && failure !== 'notPaused') current.paused = true;
      if (op === 'resume') current.paused = false;
    },
    alignGit: async (input, deps) => {
      assert.equal(current.paused, true);
      assert.ok(input.ignores.includes('global'));
      assert.equal(deps.sessions.length, 1);
      assert.equal(deps.sessions[0].identifier, 'other');
      assert.equal(deps.normalizeEol, true);
      assert.equal(deps.autoStash, true);
      assert.equal(deps.autoMerge, true);
      events.push('git');
      if (failure === 'manual') throw Object.assign(new Error('manual merge'), { code: 'GIT_MERGE_MANUAL' });
      if (failure === 'merge') {
        if (deps.mergeResolution) return { to: 'abcdef12345', merge: { resolved: 1 } };
        throw Object.assign(new Error('conflict'), { code: 'GIT_MERGE_CONFLICT', merge: { conflicts: [{ path: 'a' }] } });
      }
      if (failure === 'git') throw new Error('dirty');
      if (failure === 'restore') throw Object.assign(new Error('stash kept'), { code: 'GIT_RESTORE' });
      return { to: 'abcdef12345', count: 1 };
    },
    editSession: async (id, body) => {
      events.push('edit');
      assert.equal(current.paused, true);
      assert.equal(body.title, meta.title);
      assert.equal(body.groupId, meta.groupId);
      assert.equal(body.ignoreSources[0], 'manual');
      assert.equal(body.spec.ignores.includes('global'), false);
      assert.ok(body.spec.ignores.includes('/.git/index'));
      if (failure === 'edit') throw new Error('edit failed');
      return { id: 'new' };
    },
  });
  const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  vm.runInContext(src.slice(src.indexOf('async function alignSessionGit('), src.indexOf('async function sessionAction(')), ctx);
  return { events, align: (addRules = false, options = {}) => ctx.alignSessionGit('old',
    { addRules, normalizeEol: true, autoStash: true, autoMerge: true, ...options }) };
}

test('merge waits paused for choices and resumes only a previously running session on confirmation', async () => {
  for (const paused of [true, false]) {
    const { align, events } = harness({ paused, failure: 'merge' });
    let preview;
    await assert.rejects(align(), err => {
      preview = err.merge;
      return err.code === 'GIT_MERGE_CONFLICT';
    });
    assert.equal(preview.paused, true);
    assert.equal(preview.resumeAfterMerge, !paused);
    assert.deepEqual(events, paused ? ['git', 'poll'] : ['pause old', 'git', 'poll']);
    events.length = 0;
    const result = await align(false, { mergeResolution: { choices: [{ path: 'a', keep: 'local' }] },
      resumeAfterMerge: preview.resumeAfterMerge });
    assert.equal(result.paused, paused);
    assert.deepEqual(events, paused ? ['git', 'poll'] : ['git', 'resume old', 'poll']);
  }
});

test('unsupported Git conflicts also keep synchronization paused', async () => {
  const { align, events } = harness({ failure: 'manual' });
  await assert.rejects(align(), /会话保持暂停/);
  assert.deepEqual(events, ['pause old', 'git', 'poll']);
});

test('an existing session retains identity and history unless adding missing rules', async () => {
  for (const existingRules of [true, false]) {
    const { align, events } = harness({ existingRules });
    assert.equal((await align(existingRules)).id, 'old');
    assert.deepEqual(events, ['pause old', 'git', 'resume old', 'poll']);
  }
});

test('adding rules only resumes a replacement if the original was running', async () => {
  for (const paused of [true, false]) {
    const { align, events } = harness({ paused });
    assert.equal((await align(true)).id, 'new');
    assert.deepEqual(events, paused ? ['git', 'edit', 'poll'] : ['pause old', 'git', 'edit', 'resume new', 'poll']);
  }
});

test('check failures restore original state and never edit the session', async () => {
  for (const paused of [true, false]) {
    const { align, events } = harness({ failure: 'git', paused });
    await assert.rejects(align(true), /dirty/);
    assert.deepEqual(events, paused ? ['git', 'poll'] : ['pause old', 'git', 'resume old', 'poll']);
  }
  const { align, events } = harness({ failure: 'notPaused' });
  await assert.rejects(align(), /暂停/);
  assert.ok(!events.includes('git'));
});

test('rebuild or resume errors report the applied Git update', async () => {
  const a = harness({ failure: 'edit' });
  await assert.rejects(a.align(true), /abcdef12.*edit failed/);
  assert.ok(a.events.includes('resume old'));
  const b = harness({ failure: 'resume' });
  assert.match((await b.align(true)).warning, /恢复同步失败/);
});

test('reject one-way or resolved modes before pausing', async () => {
  for (const mode of ['one-way-replica', 'two-way-resolved']) {
    const { align, events } = harness({ mode });
    await assert.rejects(align(), /双向安全/);
    assert.deepEqual(events, []);
  }
});

test('a failed stash restore keeps the existing session paused and records the warning', async () => {
  for (const paused of [true, false]) {
    const { align, events } = harness({ paused, failure: 'restore' });
    await assert.rejects(align(true), /暂停.*stash kept/);
    assert.deepEqual(events, paused ? ['git', 'log 1', 'poll'] : ['pause old', 'git', 'log 1', 'poll']);
  }
});
