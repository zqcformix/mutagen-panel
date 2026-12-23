'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { remoteKeyOf } = require('../lib/spec');

const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const view = vm.runInNewContext(
  source.slice(source.indexOf('const fmtBytes ='), source.indexOf('const timeAgo =')) +
  source.slice(source.indexOf('const STATUS_TEXT ='), source.indexOf('const CATS =')) + '\nvm', { hue: () => 0 });

function session(direction, receiver, progress, mode = 'one-way-safe') {
  const remoteKey = remoteKeyOf({}, { direction, conflict: 'safe' });
  const s = { mode, status: 'staging-' + receiver, alpha: { protocol: 'local' }, beta: { protocol: 'local' }, _panel: { remoteKey } };
  s[remoteKey].protocol = 'ssh';
  s[receiver].stagingProgress = progress;
  return s;
}

test('one-way transfers stage on beta and label uploads and downloads correctly', () => {
  for (const mode of ['one-way-safe', 'one-way-replica']) {
    const upload = view(session('to-remote', 'beta', null, mode));
    assert.match(upload.modeLabel, /本地→服务器/);
    assert.equal(upload.status.detail, '正在上传到服务器…');
    const download = view(session('to-local', 'beta', null, mode));
    assert.match(download.modeLabel, /服务器→本地/);
    assert.equal(download.status.detail, '正在从服务器下载到本地…');
  }
});

test('two-way progress uses the receiver and distinguishes batch counts from current file size', () => {
  const s = session('two-way', 'alpha', {
    expectedFiles: 10, receivedFiles: 3, expectedSize: 512, receivedSize: 512, totalReceivedSize: 2048,
  }, 'two-way-safe');
  s.beta.stagingProgress = { expectedFiles: 1, expectedSize: 1024, receivedSize: 512 };
  assert.equal(view(s).status.detail, '正在上传到服务器 · 3/10 个文件 · 已传输 2.0 KB');
  assert.equal(view(s).status.pct, 30);
  s.status = 'staging-beta';
  assert.equal(view(s).status.detail, '正在从服务器下载到本地 · 512 B / 1.0 KB');
  assert.equal(view(s).status.pct, 50);
  s.alpha.protocol = 'local';
  assert.doesNotMatch(view(s).status.detail, /服务器/);
});
