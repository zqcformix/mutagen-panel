'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the launcher without opening tabs or starting the real Mutagen daemon.
const ROOT = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const launcher = new vm.Script(source.slice(source.indexOf('async function openBrowser('),
  source.indexOf('function probeExisting(')) + '\nopenBrowser');

async function launch({ code = 0, port = 7790, enabled = true, env = {}, platform = 'win32' } = {}) {
  const searches = [];
  const opened = [];
  const open = launcher.runInNewContext({
    ROOT, path, IS_WIN: platform === 'win32', process: { platform, env },
    config: { openBrowser: enabled }, DEFAULT_CONFIG: { port: 7790 },
    run: async (exe, args, opts) => {
      searches.push({ exe, args, opts });
      return { code };
    },
    spawnDetached: (exe, args) => opened.push({ exe, args: Array.from(args) }),
  });
  const result = await open(`http://127.0.0.1:${port}`, port);
  return { searches, opened, result };
}

test('a focused panel tab does not trigger a second browser launch', async () => {
  const { searches, opened, result } = await launch();
  assert.equal(result, 'focused');
  assert.equal(searches.length, 1);
  assert.equal(searches[0].args.at(-1), 'Mutagen 同步面板');
  assert.equal(opened.length, 0);
});

test('a missing tab, timeout or unavailable helper opens the correct port once', async () => {
  for (const code of [1, -2, -1]) {
    const { searches, opened, result } = await launch({ code, port: 7791 });
    assert.equal(result, 'launched');
    assert.equal(searches[0].args.at(-1), 'Mutagen 同步面板 (:7791)');
    assert.ok(searches[0].opts.timeout > 0);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].args.at(-1), 'http://127.0.0.1:7791');
  }
});

test('disabled browser launch also disables tab switching', async () => {
  for (const options of [{ enabled: false }, { env: { MP_NO_BROWSER: '1' } }]) {
    assert.deepEqual(await launch(options), { searches: [], opened: [], result: 'disabled' });
  }
});

test('non-Windows launches keep using the system browser', async () => {
  for (const [platform, exe] of [['linux', 'xdg-open'], ['darwin', 'open']]) {
    assert.deepEqual(await launch({ platform }), {
      searches: [], opened: [{ exe, args: ['http://127.0.0.1:7790'] }], result: 'launched',
    });
  }
});
