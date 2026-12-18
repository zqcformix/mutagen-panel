'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { inspectHarmonyText, scanHarmonyConfig, DEFAULT_LIMITS } = require('../lib/harmony-diagnostics');

async function fixture(t) {
  const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'harmony-diagnostics-')));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  return root;
}

async function write(root, relative, text = '{}') {
  const file = path.join(root, relative);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, text);
  return file;
}

const common = `{
  // Public build settings can remain synchronized.
  app: {
    products: [{ name: 'default', compatibleSdkVersion: '6.0.0(20)', compileSdkVersion: '26.0.0', },],
    buildModeSet: [{ name: 'debug' }, { name: 'release' }],
  },
  modules: [{ name: 'entry', srcPath: './entry', targets: [{ name: 'default' }] }],
}`;

test('common Harmony JSON5 with comments, unquoted keys and trailing commas has no local findings', () => {
  assert.deepEqual(inspectHarmonyText(common), { status: 'ok', findings: [], error: null, truncated: false });
});

test('detects drive and UNC paths but not drive-relative paths or URLs', () => {
  const paths = {
    drive: 'C:\\Users\\developer\\sdk', forward: 'D:/SDK/openharmony',
    unc: '\\\\server\\share\\cert.p12', forwardUnc: '//server/share/sdk', extended: '\\\\?\\C:\\SDK',
    relative: 'C:relative', unix: '/opt/sdk', url: 'https://developer.example/sdk', plain: 'A normal description C:/SDK',
  };
  const r = inspectHarmonyText(JSON.stringify(paths));
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.findings.map((f) => f.field), ['[字段1]', '[字段2]', '[字段3]', '[字段4]', '[字段5]']);
  assert.ok(r.findings.every((f) => f.kind === 'windows-absolute-path'));
  assert.ok(!JSON.stringify(r).includes('developer\\\\sdk'));
});

test('signing fields report only field positions and never paths, passwords or raw data', () => {
  const source = JSON.stringify({ app: { signingConfigs: [{
    name: 'signing-name-private', type: 'HarmonyOS', material: {
      certpath: 'C:\\Users\\private-account\\cert-private.cer',
      profile: './private-profile.p7b', storeFile: '/private/keystore.p12',
      storePassword: 'never-return-store-password', keyPassword: 'never-return-key-password',
      keyAlias: 'never-return-private-alias', signAlg: 'SHA256withECDSA',
    },
  }] } }, null, 2);
  const r = inspectHarmonyText(source);
  assert.equal(r.status, 'ok');
  assert.equal(r.findings.length, 5);
  const cert = r.findings.find((f) => f.field.endsWith('.certpath'));
  assert.equal(cert.kind, 'windows-absolute-path');
  assert.equal(cert.signingMaterial, true);
  assert.ok(cert.line > 1 && cert.column > 1);
  assert.equal(r.findings.filter((f) => f.kind === 'signing-material-path').length, 2);
  assert.equal(r.findings.filter((f) => f.kind === 'signing-password').length, 2);
  for (const secret of ['private-account', 'cert-private', 'private-profile', 'keystore.p12', 'never-return', 'signing-name-private']) {
    assert.ok(!JSON.stringify(r).includes(secret), secret);
  }
});

test('a password which happens to look like a Windows path is only classified as a password', () => {
  const r = inspectHarmonyText(JSON.stringify({ signingConfigs: [{ material: { keyPassword: 'C:\\private-secret' } }] }));
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].kind, 'signing-password');
  assert.ok(!JSON.stringify(r).includes('private-secret'));
});

test('empty or null signing passwords are reported without guessing their values', () => {
  const r = inspectHarmonyText("{app:{signingConfigs:[{material:{storePassword:'',keyPassword:null}}]}}");
  assert.equal(r.status, 'ok');
  assert.equal(r.findings.length, 2);
  assert.ok(r.findings.every((f) => f.severity === 'info'));
});

test('comments and strings mentioning configuration keys do not become false signing fields', () => {
  const r = inspectHarmonyText(`{
    /* signingConfigs: [{material: {storePassword: 'fake secret'}}] */
    description: "signingConfigs material certpath C:/not-a-field",
    other: {material: {storePassword: 'not-signing', profile: './something'}},
    app: { products: [{ name: 'default' }] },
  }`);
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.findings, []);
});

test('escaped field names, strings, numeric JSON5 values and line continuation parse as data', () => {
  const text = String.raw`{
    app: {signing\u0043onfigs: [{material:{certpath:'C:\\Users\\Joe\\cert.cer', keyPassword:'keep\
secret'}}]},
    数值: [+1, -.5, 1., 0x10, -Infinity, NaN, 1e-3, true, false, null],
    unicode: '\u4e2d\x41',
  }`;
  const r = inspectHarmonyText(text);
  assert.equal(r.status, 'ok');
  assert.equal(r.findings.length, 2);
  assert.equal(r.findings[0].field, 'app.signingConfigs[0].material.certpath');
});

test('prototype-looking keys remain inert data', () => {
  const r = inspectHarmonyText('{__proto__:{harmonyDiagnosticsPolluted:true}, constructor:{prototype:{x:1}}}');
  assert.equal(r.status, 'ok');
  assert.equal({}.harmonyDiagnosticsPolluted, undefined);
});

test('duplicate keys use the final configuration value and location', () => {
  const replaced = inspectHarmonyText(`{
    app:{signingConfigs:[{material:{keyPassword:'obsolete-secret'}}]},
    app:{products:[]}, sdkPath:'C:/obsolete-sdk', sdkPath:'./portable-sdk',
  }`);
  assert.equal(replaced.status, 'ok');
  assert.deepEqual(replaced.findings, []);
  const active = inspectHarmonyText('{sdkPath:"./portable",\n sdkPath:"D:/active-private-sdk"}');
  assert.equal(active.findings.length, 1);
  assert.equal(active.findings[0].field, 'sdkPath');
  assert.equal(active.findings[0].line, 2);
});

test('custom keys containing secrets are masked even in parent and password field names', () => {
  const source = JSON.stringify({ 'private-account-token-as-key': {
    signingConfigs: [{ material: { 'my-private-token-Password': 'private-value', certpath: 'C:/private-cert' } }],
  } });
  const r = inspectHarmonyText(source);
  assert.equal(r.status, 'ok');
  assert.equal(r.findings.length, 2);
  assert.ok(r.findings.some((f) => f.field.endsWith('.material.certpath')));
  assert.ok(r.findings.every((f) => f.field.startsWith('[字段1].signingConfigs[0]')));
  assert.ok(!JSON.stringify(r).includes('private-'));
});

test('large objects and large custom keys produce bounded anonymous diagnostics', () => {
  const wide = Object.fromEntries(Array.from({length:2000}, (_, i) => ['private-key-' + i, 'C:/private-value-' + i]));
  const result = inspectHarmonyText(JSON.stringify(wide), {maxFindings:3});
  assert.equal(result.status, 'ok');
  assert.equal(result.truncated, true);
  assert.equal(result.findings.length, 3);
  assert.ok(JSON.stringify(result).length < 2000);
  assert.ok(!JSON.stringify(result).includes('private-'));
  const longKey = inspectHarmonyText(JSON.stringify({ ['private-key'.repeat(10000)]: 'C:/private-value' }));
  assert.equal(longKey.status, 'ok');
  assert.equal(longKey.findings[0].field, '[字段1]');
  assert.ok(JSON.stringify(longKey).length < 1000);
});

test('invalid JSON5 is reported with locations and without echoing sensitive tokens', () => {
  for (const source of [
    '{app: {signingConfigs: [neverEchoPrivateToken]}}',
    '{app: { signingConfigs: [{material: {keyPassword: "private-secret"} }] }',
    '{key: "unterminated-private-secret}', '{a: 1, /* private-secret', '{a: "\\uZZZZ"}', '{a: 01}', '{a: true false}',
  ]) {
    const r = inspectHarmonyText(source);
    assert.equal(r.status, 'invalid', source);
    assert.deepEqual(r.findings, []);
    assert.ok(r.error.line >= 1 && r.error.column >= 1);
    assert.ok(!JSON.stringify(r).includes('private-secret'));
    assert.ok(!JSON.stringify(r).includes('neverEchoPrivateToken'));
  }
});

test('executable expressions and non-object roots are rejected without evaluation', () => {
  for (const source of ['{a: (() => 1)()}', '{a: globalThis.harmonyExecuted = true}', '[]', 'true', 'null']) {
    assert.equal(inspectHarmonyText(source).status, 'invalid');
  }
  assert.equal(globalThis.harmonyExecuted, undefined);
});

test('parser nesting and byte limits fail explicitly', () => {
  const deep = '{a:'.repeat(70) + '{}' + '}'.repeat(70);
  assert.equal(inspectHarmonyText(deep).status, 'invalid');
  assert.equal(inspectHarmonyText('{a:"中文中文"}', { maxFileBytes: 16 }).status, 'too-large');
  assert.equal(inspectHarmonyText(null).status, 'invalid');
});

test('finding count is capped and marked incomplete', () => {
  const r = inspectHarmonyText('{a:"C:/private-one", b:"D:/private-two"}', { maxFindings: 1 });
  assert.equal(r.findings.length, 1);
  assert.equal(r.truncated, true);
  assert.ok(!JSON.stringify(r).includes('private-one'));
});

test('scans root and nested projects, skips dependencies and outputs only relative paths', async (t) => {
  const root = await fixture(t);
  await write(root, 'build-profile.json5', common);
  await write(root, 'App One/build-profile.json5', '{sdk:"C:/private-sdk"}');
  await write(root, 'App Two/entry/build-profile.json5', '{}');
  for (const dir of ['node_modules', 'oh_modules', '.git', '.hvigor', 'build', '.cache']) {
    await write(root, `${dir}/build-profile.json5`, '{sdk:"C:/must-not-scan"}');
  }
  await write(root, 'unrelated.json5', '{sdk:"C:/must-not-scan"}');
  const r = await scanHarmonyConfig(root);
  assert.deepEqual(r.files.map((f) => f.path), ['App One/build-profile.json5', 'App Two/entry/build-profile.json5', 'build-profile.json5'].sort((a,b) => a.localeCompare(b)));
  assert.equal(r.summary.scannedFiles, 3);
  assert.equal(r.summary.issueCount, 1);
  assert.equal(r.summary.skippedEntries, 6);
  assert.equal(r.truncated, false);
  assert.ok(!JSON.stringify(r).includes(root));
  assert.ok(!JSON.stringify(r).includes('private-sdk'));
});

test('never opens referenced certificate paths', async (t) => {
  const root = await fixture(t);
  await write(root, 'build-profile.json5', JSON.stringify({ app:{signingConfigs:[{material:{certpath:'/missing/never/open/me.cer',storeFile:'../outside/private.p12'}}]} }));
  const r = await scanHarmonyConfig(root);
  assert.equal(r.files[0].status, 'ok');
  assert.equal(r.summary.issueCount, 2);
  assert.deepEqual(r.warnings, []);
  assert.ok(!JSON.stringify(r).includes('/missing'));
});

test('skips symlinked files and directories and refuses a symlinked root', async (t) => {
  const root = await fixture(t);
  const outside = await fixture(t);
  await write(outside, 'build-profile.json5', '{sdk:"C:/must-not-read-outside"}');
  try {
    await fsp.symlink(outside, path.join(root, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir');
    await fsp.symlink(path.join(outside, 'build-profile.json5'), path.join(root, 'build-profile.json5'), 'file');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') { t.skip('This platform cannot create test symlinks'); return; }
    throw error;
  }
  const r = await scanHarmonyConfig(root);
  assert.equal(r.files.length, 0);
  assert.equal(r.summary.skippedEntries, 2);
  await assert.rejects(scanHarmonyConfig(path.join(root, 'outside-link')), /符号链接/);
  await fsp.mkdir(path.join(outside, 'nested'));
  await assert.rejects(scanHarmonyConfig(path.join(root, 'outside-link', 'nested')), /符号链接/);
});

function makeFifo(t, file) {
  if (process.platform === 'win32') { t.skip('FIFO applies to POSIX filesystems'); return false; }
  const result = spawnSync('mkfifo', [file]);
  if (result.error && result.error.code === 'ENOENT') { t.skip('mkfifo is unavailable'); return false; }
  assert.equal(result.status, 0, String(result.stderr));
  return true;
}

test('does not open a named pipe named build-profile.json5', async (t) => {
  const root = await fixture(t);
  if (!makeFifo(t, path.join(root, 'build-profile.json5'))) return;
  const r = await scanHarmonyConfig(root);
  assert.equal(r.files.length, 0);
  assert.equal(r.summary.visitedEntries, 1);
});

test('a regular file replaced with a FIFO before open cannot block and is reported incomplete', async (t) => {
  const root = await fixture(t);
  const probe = path.join(root, 'probe');
  if (!makeFifo(t, probe)) return;
  await fsp.unlink(probe);
  const file = await write(root, 'build-profile.json5');
  const original = fsp.open;
  let nonblocking = false;
  fsp.open = async (candidate, flags, ...rest) => {
    if (candidate === file) {
      await fsp.unlink(file);
      makeFifo(t, file);
      nonblocking = !!(flags & fs.constants.O_NONBLOCK);
      if (!nonblocking) throw new Error('Avoid blocking the regression test');
    }
    return original(candidate, flags, ...rest);
  };
  let r;
  try { r = await scanHarmonyConfig(root); }
  finally { fsp.open = original; }
  assert.equal(nonblocking, true);
  assert.equal(r.files[0].status, 'unreadable');
  assert.equal(r.truncated, true);
});

test('a queued directory changed into a link is reported incomplete and never inspected', async (t) => {
  const root = await fixture(t);
  const outside = await fixture(t);
  await write(root, 'nested/build-profile.json5');
  await write(outside, 'build-profile.json5', '{sdkPath:"C:/private-outside"}');
  const probe = path.join(root, 'probe-link');
  try { await fsp.symlink(outside, probe, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (error.code === 'EPERM' || error.code === 'EACCES') { t.skip('Cannot create test symlinks'); return; } throw error; }
  await fsp.unlink(probe);
  const nested = path.join(root, 'nested');
  const original = fsp.lstat;
  let replaced = false;
  fsp.lstat = async (candidate, ...rest) => {
    if (candidate === nested && !replaced) {
      replaced = true;
      await fsp.rename(nested, path.join(outside, 'moved'));
      await fsp.symlink(outside, nested, process.platform === 'win32' ? 'junction' : 'dir');
    }
    return original(candidate, ...rest);
  };
  let r;
  try { r = await scanHarmonyConfig(root); }
  finally { fsp.lstat = original; }
  assert.equal(replaced, true);
  assert.equal(r.files.length, 0);
  assert.equal(r.truncated, true);
  assert.ok(r.warnings.some((w) => w.kind === 'directory-changed'));
  assert.ok(!JSON.stringify(r).includes('private-outside'));
});

test('depth limit scans the chosen project and explicitly reports omitted subprojects', async (t) => {
  const root = await fixture(t);
  await write(root, 'build-profile.json5');
  await write(root, 'nested/build-profile.json5');
  const r = await scanHarmonyConfig(root, { maxDepth: 0 });
  assert.deepEqual(r.files.map((f) => f.path), ['build-profile.json5']);
  assert.equal(r.truncated, true);
  assert.ok(r.warnings.some((w) => w.kind === 'depth-limit'));
});

test('file and directory entry limits bound discovery and report incompleteness', async (t) => {
  const root = await fixture(t);
  await write(root, 'one/build-profile.json5');
  await write(root, 'two/build-profile.json5');
  const byFiles = await scanHarmonyConfig(root, { maxFiles: 1 });
  assert.equal(byFiles.files.length, 1);
  assert.equal(byFiles.truncated, true);
  assert.ok(byFiles.warnings.some((w) => w.kind === 'file-limit'));
  const byEntries = await scanHarmonyConfig(root, { maxEntries: 1 });
  assert.equal(byEntries.summary.visitedEntries, 1);
  assert.equal(byEntries.truncated, true);
});

test('large and malformed files remain explicit results and do not stop other projects', async (t) => {
  const root = await fixture(t);
  await write(root, 'large/build-profile.json5', '{value:"' + 'private-secret'.repeat(30) + '"}');
  await write(root, 'broken/build-profile.json5', '{value: private-secret}');
  await write(root, 'valid/build-profile.json5', '{}');
  const r = await scanHarmonyConfig(root, { maxFileBytes: 64 });
  assert.equal(r.files.find((f) => f.path.startsWith('large')).status, 'too-large');
  assert.equal(r.files.find((f) => f.path.startsWith('broken')).status, 'invalid');
  assert.equal(r.files.find((f) => f.path.startsWith('valid')).status, 'ok');
  assert.equal(r.summary.issueCount, 2);
  assert.ok(!JSON.stringify(r).includes('private-secret'));
});

test('rejects missing, relative or file roots with a client error', async (t) => {
  const root = await fixture(t);
  const file = await write(root, 'build-profile.json5');
  for (const candidate of ['', './relative', file, path.join(root, 'missing')]) {
    await assert.rejects(scanHarmonyConfig(candidate), (error) => error.status === 400 && error.code === 'HARMONY_ROOT');
  }
});

test('invalid UTF-8 is reported explicitly instead of silently replacing bytes', async (t) => {
  const root = await fixture(t);
  await write(root, 'build-profile.json5', Buffer.from([0x7b, 0x61, 0x3a, 0x22, 0xff, 0x22, 0x7d]));
  const r = await scanHarmonyConfig(root);
  assert.equal(r.files[0].status, 'invalid');
  assert.match(r.files[0].error.message, /UTF-8/);
  assert.deepEqual(r.files[0].findings, []);
});

test('callers cannot raise hard limits through options', async (t) => {
  const root = await fixture(t);
  const r = await scanHarmonyConfig(root, { maxDepth: 999, maxFiles: 99999, maxFileBytes: 999999999 });
  assert.equal(r.limits.maxDepth, DEFAULT_LIMITS.maxDepth);
  assert.equal(r.limits.maxFiles, DEFAULT_LIMITS.maxFiles);
  assert.equal(r.limits.maxFileBytes, DEFAULT_LIMITS.maxFileBytes);
});
