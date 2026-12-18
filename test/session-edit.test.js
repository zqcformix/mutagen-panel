'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const specs = require('../lib/spec');
const { normalizeRuleSources } = require('../lib/ignore-state');

const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const originalSpec = () => specs.normalizeSpec({
  remote: { host: '', port: '', path: path.resolve('/tmp/remote-project') },
  local: { path: path.resolve('/tmp/local-project') },
  ignores: ['old-cache'],
});
const clone = (value) => JSON.parse(JSON.stringify(value));

// Run the real server orchestration against a daemon model. The model asserts that
// an edit never has both old and replacement sessions running at the same time.
function harness(options = {}) {
  const events = [];
  const calls = [];
  const history = { baseline: 'original-merge-history' };
  const daemon = new Map([['sync_old', { identifier: 'sync_old', paused: !!options.paused, history }]]);
  const oldMeta = { title: 'Original', groupId: 'existing', order: 7, custom: 'preserve-me', spec: originalSpec() };
  let durable = { sync_old: clone(oldMeta) };
  let saves = 0;
  let lists = 0;
  let createArgs;
  const failures = new Map(Object.entries(options.failures || {}));
  const hit = (key, effect) => {
    const failure = failures.get(key);
    if (failure) failures.delete(key);
    if (failure !== 'before') effect();
    if (failure) throw new Error(`${key} failed`);
  };
  const checkSingleWriter = () => assert.ok([...daemon.values()].filter((s) => !s.paused).length <= 1, 'both sessions started');
  const store = {
    data: { sessions: { sync_old: clone(oldMeta) } },
    save() {
      events.push('save');
      saves++;
      if ((options.failSaves || []).includes(saves)) throw new Error(`save ${saves} failed`);
      durable = clone(store.data.sessions);
    },
  };
  class HttpError extends Error {
    constructor(status, message, code) { super(message); this.status = status; this.code = code; }
  }
  const context = vm.createContext({
    specs, store, HttpError, normalizeRuleSources,
    PANEL_LABELS: { 'managed-by': 'mutagen-panel' },
    findSession: (id) => ({ ...daemon.get(id), paused: options.cachedPaused ?? daemon.get(id).paused }),
    ensureMeta: (id) => store.data.sessions[id],
    specOf: () => originalSpec(),
    resolveGroupId: async () => 'updated',
    requireSsh: async () => { events.push('ssh'); if (options.preflightFails) throw new Error('preflight failed'); },
    ensureLocalRoots: async () => events.push('roots'),
    setOp: (id, text) => events.push(text ? 'busy' : 'idle'),
    nextOrder: () => 99,
    publish: () => events.push('publish'),
    kick: async () => events.push('refresh'),
    badRequest: (message) => new HttpError(400, message),
    parseCreatedId: (out) => {
      const m = /Created session (sync_[A-Za-z0-9]+)/.exec(out || '');
      if (!m) throw new Error('unrecognized output');
      return m[1];
    },
    mgMust: async (args) => {
      args = Array.from(args);
      calls.push(args);
      const command = args[1];
      if (command === 'list') {
        events.push('list');
        lists++;
        if ((options.failLists || []).includes(lists)) throw new Error('list failed');
        return { stdout: JSON.stringify([...daemon.values()]) };
      }
      if (command === 'create') {
        events.push('create');
        createArgs = args;
        hit('create', () => {
          const labels = {};
          let paused = false;
          for (let i = 2; i < args.length; i++) {
            if (args[i] === '--label') {
              const [k, ...value] = args[++i].split('=');
              labels[k] = value.join('=');
            } else if (args[i] === '--paused' || args[i] === '--paused=true') paused = true;
            else if (args[i] === '--paused=false') paused = false;
          }
          daemon.set('sync_new', { identifier: 'sync_new', paused, labels });
          checkSingleWriter();
          assert.equal(paused, true, 'replacement must be created paused');
        });
        return { out: options.unrecognizedOutput ? 'Created a session successfully' : 'Created session sync_new' };
      }
      const id = args[2];
      events.push(`${command}:${id}`);
      hit(`${command}:${id}`, () => {
        if (command === 'terminate') daemon.delete(id);
        else {
          assert.ok(daemon.has(id), `unknown session ${id}`);
          daemon.get(id).paused = command === 'pause';
        }
        checkSingleWriter();
      });
      return { out: '' };
    },
  });
  vm.runInContext(source.slice(source.indexOf('async function editSession('), source.indexOf('async function waitForCycle(')), context);
  const edit = (body = {}) => context.editSession('sync_old', {
    title: 'Updated', spec: { ...originalSpec(), ignores: ['new-cache'] }, ...body,
  });
  return { edit, events, calls, daemon, history, store, oldMeta, get durable() { return durable; }, get createArgs() { return createArgs; } };
}

test('replacement is paused and durably recorded before old history is removed', async () => {
  const h = harness();
  const result = await h.edit();
  assert.equal(result.id, 'sync_new');
  assert.equal(result.recreated, true);
  assert.equal(result.warning, undefined);
  assert.ok(h.events.indexOf('pause:sync_old') < h.events.indexOf('create'));
  assert.ok(h.events.indexOf('create') < h.events.indexOf('save'));
  assert.ok(h.events.indexOf('save') < h.events.indexOf('terminate:sync_old'));
  assert.ok(h.events.indexOf('terminate:sync_old') < h.events.indexOf('resume:sync_new'));
  assert.equal(h.daemon.get('sync_new').paused, false);
  assert.ok(!h.daemon.has('sync_old'));
  assert.deepEqual(Object.keys(h.durable), ['sync_new']);
  assert.equal(h.durable.sync_new.custom, 'preserve-me');
  assert.equal(h.durable.sync_new.order, 7);
});

test('an originally paused session stays paused throughout replacement', async () => {
  const h = harness({ paused: true });
  await h.edit();
  assert.equal(h.daemon.get('sync_new').paused, true);
  assert.ok(!h.events.some((e) => e.startsWith('resume:')));
  assert.ok(!h.events.includes('pause:sync_old'));
});

test('freshly paused daemon state overrides a stale running cache', async () => {
  const h = harness({ paused: true, cachedPaused: false });
  await h.edit();
  assert.equal(h.daemon.get('sync_new').paused, true);
  assert.ok(!h.events.some((e) => e.startsWith('resume:')));
  assert.ok(!h.events.includes('pause:sync_old'));
});

test('freshly running daemon state overrides a stale paused cache', async () => {
  const h = harness({ paused: false, cachedPaused: true });
  await h.edit();
  assert.ok(h.events.indexOf('pause:sync_old') < h.events.indexOf('create'));
  assert.equal(h.daemon.get('sync_new').paused, false);
});

test('failed initial state read does not pause, create or terminate any session', async () => {
  const h = harness({ failLists: [1] });
  await assert.rejects(h.edit(), /list failed/);
  assert.deepEqual(h.calls.map((args) => args[1]), ['list']);
  assert.equal(h.daemon.get('sync_old').paused, false);
  assert.equal(h.daemon.get('sync_old').history, h.history);
  assert.deepEqual(clone(h.store.data.sessions.sync_old), h.oldMeta);
});

test('metadata-only changes preserve session ID and merge history without daemon calls', async () => {
  const h = harness();
  const result = await h.edit({ spec: originalSpec() });
  assert.equal(result.recreated, false);
  assert.equal(result.id, 'sync_old');
  assert.deepEqual(h.calls, []);
  assert.equal(h.daemon.get('sync_old').history, h.history);
  assert.equal(h.durable.sync_old.custom, 'preserve-me');
  assert.equal(h.durable.sync_old.title, 'Updated');
});

test('metadata-only write failure restores in-memory metadata', async () => {
  const h = harness({ failSaves: [1] });
  await assert.rejects(h.edit({ spec: originalSpec() }), /save 1 failed/);
  assert.deepEqual(clone(h.store.data.sessions.sync_old), h.oldMeta);
  assert.deepEqual(h.calls, []);
});

for (const failure of ['before', 'after']) {
  test(`create failure ${failure} its side effect preserves the original ID/history and cleans staged sessions`, async () => {
    const h = harness({ failures: { create: failure } });
    await assert.rejects(h.edit(), /原会话及同步历史已保留/);
    assert.equal(h.daemon.get('sync_old').history, h.history);
    assert.equal(h.daemon.get('sync_old').paused, false);
    assert.ok(!h.daemon.has('sync_new'));
    assert.ok(!h.events.includes('terminate:sync_old'));
    assert.deepEqual(clone(h.store.data.sessions.sync_old), h.oldMeta);
  });
}

test('failed creation preserves an already paused original session', async () => {
  const h = harness({ paused: true, failures: { create: 'after' } });
  await assert.rejects(h.edit(), /仍保持暂停/);
  assert.equal(h.daemon.get('sync_old').paused, true);
  assert.ok(!h.events.some((e) => e.startsWith('resume:')));
});

test('changed CLI success wording is recovered from a unique label without leaking a session', async () => {
  const h = harness({ unrecognizedOutput: true });
  const result = await h.edit();
  assert.equal(result.id, 'sync_new');
  assert.deepEqual([...h.daemon.keys()], ['sync_new']);
});

test('failed verification list cleans up the replacement on a fresh read and restores the original', async () => {
  const h = harness({ failLists: [2] });
  await assert.rejects(h.edit(), /原会话及同步历史已保留/);
  assert.equal(h.daemon.get('sync_old').history, h.history);
  assert.equal(h.daemon.get('sync_old').paused, false);
  assert.ok(!h.daemon.has('sync_new'));
});

test('unavailable daemon leaves the original and staged replacement paused for inspection', async () => {
  const h = harness({ failLists: [2, 3] });
  await assert.rejects(h.edit(), /未自动恢复运行/);
  assert.equal(h.daemon.get('sync_old').paused, true);
  assert.equal(h.daemon.get('sync_new').paused, true);
  assert.ok(!h.events.some((e) => e.startsWith('resume:')));
});

test('metadata persistence failure aborts before terminating the original', async () => {
  const h = harness({ failSaves: [1] });
  await assert.rejects(h.edit(), /原会话及同步历史已保留/);
  assert.equal(h.daemon.get('sync_old').history, h.history);
  assert.equal(h.daemon.get('sync_old').paused, false);
  assert.ok(!h.daemon.has('sync_new'));
  assert.ok(!h.events.includes('terminate:sync_old'));
  assert.deepEqual(h.durable, { sync_old: h.oldMeta });
});

test('failed old termination rolls back while its original history still exists', async () => {
  const h = harness({ failures: { 'terminate:sync_old': 'before' } });
  await assert.rejects(h.edit(), /原会话及同步历史已保留/);
  assert.equal(h.daemon.get('sync_old').history, h.history);
  assert.equal(h.daemon.get('sync_old').paused, false);
  assert.ok(!h.daemon.has('sync_new'));
  assert.deepEqual(h.durable, { sync_old: h.oldMeta });
});

test('old termination timeout after taking effect is reconciled before starting the replacement', async () => {
  const h = harness({ failures: { 'terminate:sync_old': 'after' } });
  const result = await h.edit();
  assert.equal(result.id, 'sync_new');
  assert.equal(h.daemon.get('sync_new').paused, false);
  assert.ok(!h.events.includes('resume:sync_old'));
});

test('ambiguous old termination retains staged metadata and avoids starting either session', async () => {
  const h = harness({ failures: { 'terminate:sync_old': 'after' }, failLists: [3, 4] });
  await assert.rejects(h.edit(), /未自动恢复运行/);
  assert.equal(h.daemon.get('sync_new').paused, true);
  assert.ok(h.durable.sync_new);
  assert.ok(!h.events.some((e) => e.startsWith('resume:')));
});

test('failed rollback cleanup does not resume the old session alongside an uncertain replacement', async () => {
  const h = harness({ failures: { create: 'after', 'terminate:sync_new': 'before' } });
  await assert.rejects(h.edit(), /未自动恢复运行/);
  assert.equal(h.daemon.get('sync_old').paused, true);
  assert.equal(h.daemon.get('sync_new').paused, true);
  assert.ok(!h.events.some((e) => e.startsWith('resume:')));
});

for (const failure of ['before', 'after']) {
  test(`replacement resume failure ${failure} starting leaves a usable paused replacement with a warning`, async () => {
    const h = harness({ failures: { 'resume:sync_new': failure } });
    const result = await h.edit();
    assert.equal(result.id, 'sync_new');
    assert.match(result.warning, /新会话已暂停/);
    assert.equal(h.daemon.get('sync_new').paused, true);
    assert.ok(!h.daemon.has('sync_old'));
    assert.ok(!h.events.includes('resume:sync_old'));
    assert.ok(h.durable.sync_new);
  });
}

test('failed cleanup write retains already durable replacement and reports partial success', async () => {
  const h = harness({ failSaves: [2] });
  const result = await h.edit();
  assert.match(result.warning, /旧会话记录清理写入失败/);
  assert.ok(h.durable.sync_new);
  assert.equal(h.daemon.get('sync_new').paused, false);
});

test('extra arguments cannot override the required paused creation state', async () => {
  const h = harness();
  await h.edit({ spec: { ...originalSpec(), ignores: ['new-cache'], extraArgs: '--paused=false' } });
  assert.ok(h.createArgs.indexOf('--paused=true') > h.createArgs.indexOf('--paused=false'));
});

test('end-of-options argument is rejected before pausing the original', async () => {
  const h = harness();
  await assert.rejects(h.edit({ spec: { ...originalSpec(), ignores: ['new-cache'], extraArgs: '--' } }), /不能包含 --/);
  assert.deepEqual(h.calls, []);
  assert.equal(h.daemon.get('sync_old').paused, false);
});

test('SSH preflight failures do not interrupt the original session', async () => {
  const h = harness({ preflightFails: true });
  await assert.rejects(h.edit(), /preflight failed/);
  assert.deepEqual(h.calls, []);
  assert.equal(h.daemon.get('sync_old').paused, false);
});
