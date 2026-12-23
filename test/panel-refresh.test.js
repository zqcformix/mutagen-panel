'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const script = new vm.Script(app.slice(app.indexOf('let restartPending ='), app.indexOf('const STATUS_TEXT =')) + '\nconnect();');

function page() {
  const streams = [];
  const timers = [];
  const ctx = {
    S: null, connected: false, drag: null, pending: new Set(), layers: [],
    scheduleRender() {}, toast() { ctx.notices++; }, notices: 0,
    location: { reload() { ctx.reloads++; } }, reloads: 0,
    setTimeout(fn) { timers.push(fn); },
    EventSource: class {
      static CLOSED = 2;
      constructor() { streams.push(this); }
      addEventListener(event, callback) { this[event] = callback; }
    },
  };
  script.runInNewContext(ctx);
  function emit(instanceId, daemon = true) {
    streams.at(-1).state({ data: JSON.stringify({ app: { version: '1', instanceId }, mutagen: { daemon } }) });
  }
  return { ctx, streams, timers, emit };
}

test('only a panel restart refreshes the page, once per document even with the same version', () => {
  const { ctx, streams, timers, emit } = page();
  emit('first');
  streams[0].onerror();
  assert.equal(timers.length, 0);
  emit('first', false);
  emit('first');
  assert.equal(ctx.reloads, 0);
  emit('second');
  emit('second');
  emit('third');
  assert.equal(ctx.reloads, 1);
  assert.equal(ctx.notices, 0);
});

test('reconnects a closed event stream and refreshes when upgrading a legacy panel', () => {
  const { ctx, streams, timers, emit } = page();
  emit(undefined);
  streams[0].readyState = 2;
  streams[0].onerror();
  timers.shift()();
  assert.equal(streams.length, 2);
  emit('updated');
  assert.equal(ctx.reloads, 1);
});

test('restart waits for the last edited dialog, pending operations and a live connection', () => {
  const { ctx, streams, timers, emit } = page();
  emit('first');
  ctx.layers.push({ edited: true }, { edited: true });
  emit('second');
  ctx.layers.pop();
  timers.shift()();
  emit('third');
  assert.equal(ctx.notices, 1);
  ctx.layers.pop();
  ctx.pending.add('sync');
  timers.shift()();
  ctx.pending.clear();
  streams[0].onerror();
  timers.shift()();
  assert.equal(ctx.reloads, 0);
  emit('third');
  timers.shift()();
  assert.equal(ctx.reloads, 1);
  assert.equal(timers.length, 0);
});
