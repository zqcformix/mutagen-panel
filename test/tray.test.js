'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { trayStatus, singleOpen } = require('../lib/tray');

const watching = { status: 'watching' };
const paused = { ...watching, paused: true };
const status = (...sessions) => trayStatus({ daemon: true, sessions });

test('tray never reports cached sessions as healthy when Mutagen is unreachable', () => {
  for (const failure of [{ daemon: false }, { listError: 'timeout' }, { versionError: 'missing' }]) {
    const result = trayStatus({ daemon: true, sessions: [watching], ...failure });
    assert.equal(result.color, 'gray');
    assert.equal(result.pause || result.resume, false);
  }
  assert.equal(status().color, 'gray');
});

test('tray counts visible sessions and enables only applicable bulk actions', () => {
  const temp = { paused: true, labels: { 'mp-temp': '1' } };
  assert.deepEqual(status(watching, watching, temp), {
    color: 'green', text: '同步正常 · 2 个会话监视中', pause: true, resume: false,
  });
  assert.deepEqual(status(paused), { color: 'yellow', text: '已暂停 1', pause: false, resume: true });
  const mixed = status(paused, watching, { status: 'staging-alpha' });
  assert.equal(mixed.pause && mixed.resume, true);
  assert.match(mixed.text, /已暂停 1 · 同步中 1 · 监视中 1/);
});

test('tray prioritizes faults and connection issues over active transfers', () => {
  const busy = { status: 'scanning' };
  assert.equal(status(busy, watching).color, 'blue');
  for (const s of [{ status: 'disconnected' }, { status: 'connecting-alpha' }, { ...watching, beta: { connected: false } }]) {
    assert.equal(status(s, busy).color, 'yellow');
  }
  for (const issue of [{ status: 'halted-on-root-deletion' }, { excludedConflicts: 1 },
    { conflicts: [{}] }, { lastError: 'timeout' }, { alpha: { scanProblems: [{}] } },
    { beta: { transitionProblems: [{}] } }]) {
    assert.equal(status({ ...watching, ...issue }, busy, paused).color, 'red');
  }
});

test('concurrent requests share one focus attempt and suppress late launches while Chrome opens', async () => {
  let time = 0;
  const calls = [];
  let finish;
  const open = singleOpen(force => {
    calls.push(force);
    if (calls.length === 1) return new Promise(resolve => { finish = resolve; });
  }, () => time);
  const first = open();
  time += 4000;
  await Promise.all(Array.from({ length: 10 }, () => open()));
  finish();
  await first;
  time += 500;
  await open();
  assert.deepEqual(calls, [false]);
  time += 1500;
  await open();
  await open(true);
  assert.deepEqual(calls, [false, false]);
});

test('tray double-clicks and shortcuts share the guard until the slow page connects', async () => {
  let time = 0;
  const calls = [];
  const open = singleOpen(async manual => {
    calls.push(manual);
    return calls.length === 1 ? 'launched' : 'focused';
  }, () => time);
  for (time = 0; time < 4500; time += 450) await open(true);
  time = 8000;
  await open(false);
  assert.deepEqual(calls, [true]);
  open.pageConnected();
  time = 10000;
  await open(true);
  assert.deepEqual(calls, [true, true]);
});

test('a stalled launch can be retried after a pause, never mid-burst', async () => {
  let time = 0;
  let launches = 0;
  const open = singleOpen(async () => { launches++; return 'launched'; }, () => time);
  for (time = 0; time <= 20000; time += 500) await open(true);
  assert.equal(launches, 1);
  time = 22000;
  await open(true);
  assert.equal(launches, 2);
});

test('disabled automatic launch does not suppress the first manual double-click', async () => {
  const calls = [];
  const open = singleOpen(async manual => {
    calls.push(manual);
    return manual ? 'launched' : 'disabled';
  }, () => 0);
  await open();
  await open(true);
  await open(true);
  assert.deepEqual(calls, [false, true]);
});
