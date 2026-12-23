'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { normalizeSpec } = require('../lib/spec');
const { alignGit, alignmentRules, checkMode } = require('../lib/git-align');
const { explainPath } = require('../public/ignore-rules');
const { completeAttributes } = require('../lib/git-attributes');
const defaults = '* text=auto eol=lf\n*.bat text eol=crlf\n*.cmd text eol=crlf\n';

test('session creation is opt-in, stops on a failed check and records the actual ignore rules', async t => {
  const { local, remote, base } = pair(t);
  const body = { spec: { local: { path: local }, remote: { path: remote }, ignores: ['tmp'] }, ignoreSources: ['manual'] };
  const store = { data: { sessions: {} }, save() {} };
  const calls = [];
  const ctx = vm.createContext({
    path, store, specs: require('../lib/spec'), normalizeRuleSources: require('../lib/ignore-state').normalizeRuleSources,
    alignGit, alignmentRules, checkGitMode: checkMode, ssh: {}, config: {}, PANEL_LABELS: {},
    requireSsh() {}, ensureLocalRoots() {}, resolveGroupId() {}, kick() {}, nextOrder: () => 1,
    parseCreatedId: () => 'new', mgMust: async args => {
      calls.push(args);
      if (args[1] === 'list') return { stdout: '[]' };
      assert.equal(git(local, 'rev-parse', 'HEAD'), git(remote, 'rev-parse', 'HEAD'));
      return { out: 'success' };
    },
  });
  const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  vm.runInContext(src.slice(src.indexOf('function creationConfig('), src.indexOf('async function editSession(')), ctx);
  await ctx.createSession(body);
  assert.deepEqual(calls.map(args => args[1]), ['create']);
  assert.deepEqual(store.data.sessions.new.spec.ignores, ['tmp']);
  body.alignGit = true;
  const head = commit(local, 'newer');
  const draft = path.join(remote, 'draft');
  fs.writeFileSync(draft, 'not committed');
  await assert.rejects(ctx.createSession(body), /未提交/);
  assert.equal(git(remote, 'rev-parse', 'HEAD'), base);
  assert.deepEqual(calls.map(args => args[1]), ['create', 'list']);
  fs.unlinkSync(draft);
  const result = await ctx.createSession(body);
  assert.equal(result.git.to, head);
  assert.equal(result.git.attributes.created, true);
  const meta = store.data.sessions.new;
  assert.equal(meta.ignoreSources[0], 'manual');
  assert.equal(meta.ignoreSources.length, meta.spec.ignores.length);
  assert.ok(meta.spec.ignores.includes('/.git/index'));
  assert.ok(calls.at(-1).includes('/.git/index'));
  assert.ok(calls.at(-1).includes('two-way-safe'));
});

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Panel Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function commit(cwd, text) {
  fs.writeFileSync(path.join(cwd, 'code.bin'), Buffer.from([0, 255, ...Buffer.from(text)]));
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-m', text);
  return git(cwd, 'rev-parse', 'HEAD');
}

function pair(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-git-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const local = path.join(root, '本地 project');
  const remote = path.join(root, "server's project");
  git(root, 'init', '-b', 'main', local);
  git(local, 'config', 'user.name', 'Panel Test');
  git(local, 'config', 'user.email', 'test@example.invalid');
  git(local, 'config', 'commit.gpgSign', 'false');
  fs.writeFileSync(path.join(local, '.gitignore'), 'private.txt\n');
  const base = commit(local, 'base');
  git(root, 'clone', '--no-local', local, remote);
  const spec = normalizeSpec({ local: { path: local }, remote: { path: remote } });
  spec.ignores.push(...alignmentRules(spec));
  return { local, remote, spec, base };
}

const mergeOptions = { autoMerge: true, autoStash: true, normalizeEol: true };
function commitFiles(dir, files) {
  for (const [file, value] of Object.entries(files)) {
    if (value === null) git(dir, 'rm', '--', file);
    else fs.writeFileSync(path.join(dir, file), value);
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'change files');
  return git(dir, 'rev-parse', 'HEAD');
}

async function getPreview(spec) {
  let preview;
  await assert.rejects(alignGit(spec, mergeOptions), err => {
    assert.equal(err.code, 'GIT_MERGE_CONFLICT', err.message);
    preview = err.merge;
    return true;
  });
  return preview;
}

test('merge disjoint edits in one file with both parents, then restore dirty work', async t => {
  const { local, remote, spec } = pair(t);
  const middle = '2\n3\n4\n5\n6\n7\n';
  commitFiles(local, { 'file.txt': '1\n' + middle + '8\n' });
  await alignGit(spec);
  const a = commitFiles(local, { 'file.txt': 'LOCAL\n' + middle + '8\n' });
  const b = commitFiles(remote, { 'file.txt': '1\n' + middle + 'REMOTE\n' });
  fs.writeFileSync(path.join(local, 'draft.txt'), 'draft');
  const result = await alignGit(spec, mergeOptions);
  assert.equal(result.merge.resolved, 0);
  assert.deepEqual(result.restored, ['本地']);
  for (const dir of [local, remote]) {
    assert.equal(git(dir, 'rev-parse', 'HEAD'), result.merge.oid);
    assert.equal(git(dir, 'show', '-s', '--format=%P', 'HEAD'), a + ' ' + b);
    assert.equal(git(dir, 'show', 'HEAD:file.txt'), 'LOCAL\n' + middle + 'REMOTE');
    assert.equal(git(dir, 'stash', 'list'), '');
  }
  assert.equal(fs.readFileSync(path.join(local, 'draft.txt'), 'utf8'), 'draft');
});

test('merge two separate conflicts in a file without dropping clean edits from either side', async t => {
  const { local, remote, spec } = pair(t);
  const name = '配置 file.ts';
  const contents = (first, second, top, bottom) => [
    top, 'a', 'b', 'c', 'd', first, 'e', 'f', 'g', 'h', second, 'i', 'j', 'k', 'l', bottom, '',
  ].join('\n');
  commitFiles(local, { [name]: contents('1', '2', 'top', 'bottom') });
  await alignGit(spec);
  git(local, 'config', 'merge.conflictStyle', 'diff3');
  const a = commitFiles(local, { [name]: contents('本地1', '本地2', 'local top', 'bottom') });
  const b = commitFiles(remote, { [name]: contents('远端1', '远端2', 'top', 'remote bottom') });
  fs.writeFileSync(path.join(local, 'draft'), 'saved');
  const preview = await getPreview(spec);
  const hunks = preview.conflicts[0].hunks;
  assert.deepEqual(hunks.map(h => [h.local, h.remote]), [['本地1\n', '远端1\n'], ['本地2\n', '远端2\n']]);
  assert.equal(hunks[0].before, 'c\nd');
  assert.equal(hunks[1].after, 'i\nj');
  const choose = choice => alignGit(spec, { ...mergeOptions, mergeResolution: {
    ...preview, choices: [{ path: name, ...choice }],
  } });
  for (const choice of [{ keep: 'local' }, { hunks: ['local'] }, { hunks: ['remote', 'bad'] }]) {
    await assert.rejects(choose(choice), { code: 'GIT_MERGE_STALE' });
  }
  assert.equal(git(local, 'rev-parse', 'HEAD'), a);
  assert.equal(git(remote, 'rev-parse', 'HEAD'), b);
  assert.equal(git(local, 'stash', 'list'), '');
  const result = await choose({ hunks: ['local', 'remote'] });
  for (const dir of [local, remote]) {
    assert.equal(git(dir, 'rev-parse', 'HEAD'), result.to);
    assert.equal(git(dir, 'show', 'HEAD:' + name), contents('本地1', '远端2', 'local top', 'remote bottom').trim());
  }
  assert.equal(fs.readFileSync(path.join(local, 'draft'), 'utf8'), 'saved');
});

test('merge includes an empty side and preserves CRLF and missing final newline alongside a binary conflict', async t => {
  const { local, remote, spec } = pair(t);
  for (const dir of [local, remote]) {
    git(dir, 'config', 'core.autocrlf', 'false');
    git(dir, 'checkout-index', '-f', '--', '.gitignore');
  }
  const make = (first, last) => 'top\r\n' + first + '1\r\n2\r\n3\r\n4\r\n5\r\n' + last;
  commitFiles(local, { 'doc.txt': make('base\r\n', 'base') });
  await alignGit(spec);
  commitFiles(local, { 'doc.txt': make('', 'local'), 'code.bin': Buffer.from([0, 3]) });
  commitFiles(remote, { 'doc.txt': make('remote\r\n', 'end'), 'code.bin': Buffer.from([0, 4]) });
  const preview = await getPreview(spec);
  const file = preview.conflicts.find(f => f.path === 'doc.txt');
  assert.deepEqual(file.hunks.map(h => [h.local, h.remote]), [['', 'remote\r\n'], ['local', 'end']]);
  const choices = preview.conflicts.map(f => f.hunks ? { path: f.path, hunks: ['local', 'remote'] }
    : { path: f.path, keep: 'remote' });
  await alignGit(spec, { ...mergeOptions, normalizeEol: false, mergeResolution: { ...preview, choices } });
  for (const dir of [local, remote]) {
    assert.equal(git(dir, 'show', 'HEAD:doc.txt'), make('', 'end'));
    assert.equal(fs.readFileSync(path.join(dir, 'doc.txt'), 'utf8'), make('', 'end'));
    assert.deepEqual(fs.readFileSync(path.join(dir, 'code.bin')), Buffer.from([0, 4]));
  }
});

test('merge respects custom marker sizes and never rewrites undecodable bytes as text', async t => {
  const { local, remote, spec } = pair(t);
  commitFiles(local, { '.gitattributes': 'settings.txt conflict-marker-size=12\n' });
  await alignGit(spec);
  const bytes = Buffer.from([0xff, 0xfe, 0x62]);
  commitFiles(local, { 'settings.txt': 'local\n', 'legacy.txt': Buffer.from([0xff, 0xfe, 0x61]) });
  commitFiles(remote, { 'settings.txt': 'remote\n', 'legacy.txt': bytes });
  const preview = await getPreview(spec);
  assert.equal(preview.conflicts.find(f => f.path === 'settings.txt').hunks[0].local, 'local\n');
  assert.equal(preview.conflicts.find(f => f.path === 'legacy.txt').hunks, undefined);
  const choices = preview.conflicts.map(f => f.hunks ? { path: f.path, hunks: ['local'] }
    : { path: f.path, keep: 'remote' });
  await alignGit(spec, { ...mergeOptions, mergeResolution: { ...preview, choices } });
  for (const dir of [local, remote]) {
    assert.equal(git(dir, 'show', 'HEAD:settings.txt'), 'local');
    assert.deepEqual(fs.readFileSync(path.join(dir, 'legacy.txt')), bytes);
  }
});

test('merge preview leaves heads and drafts alone and requires exact per-file choices', async t => {
  const { local, remote, spec } = pair(t);
  const a = commitFiles(local, { 'one.txt': 'left\n', '二 two.txt': 'left\n', 'left-only': 'L' });
  const b = commitFiles(remote, { 'one.txt': 'right\n', '二 two.txt': 'right\n', 'right-only': 'R' });
  fs.writeFileSync(path.join(remote, 'draft'), 'untouched');
  const preview = await getPreview(spec);
  assert.equal(preview.conflicts.length, 2);
  assert.equal(preview.conflicts[0].hunks[0].local, 'left\n');
  assert.equal(preview.conflicts[0].hunks[0].remote, 'right\n');
  const choose = choices => alignGit(spec, { ...mergeOptions, mergeResolution: { ...preview, choices } });
  const choices = preview.conflicts.map(({ path }) => ({ path, hunks: [path === 'one.txt' ? 'remote' : 'local'] }));
  await assert.rejects(choose(choices.slice(0, 1)), /选择不完整/);
  await assert.rejects(choose([{ path: '../bad', keep: 'remote' }, choices[1]]), /选择不完整/);
  assert.equal(git(local, 'rev-parse', 'HEAD'), a);
  assert.equal(git(remote, 'rev-parse', 'HEAD'), b);
  assert.equal(git(remote, 'stash', 'list'), '');
  assert.equal(git(remote, 'status', '--porcelain'), '?? draft');
  const result = await choose(choices);
  assert.equal(result.merge.resolved, 2);
  for (const dir of [local, remote]) {
    assert.equal(git(dir, 'rev-parse', 'HEAD'), result.to);
    assert.equal(git(dir, 'show', 'HEAD:one.txt'), 'right');
    assert.equal(git(dir, 'show', 'HEAD:二 two.txt'), 'left');
    assert.equal(git(dir, 'show', 'HEAD:left-only'), 'L');
    assert.equal(git(dir, 'show', 'HEAD:right-only'), 'R');
  }
  assert.equal(fs.readFileSync(path.join(remote, 'draft'), 'utf8'), 'untouched');
});

test('merge binary and modify/delete conflicts, including explicit deletion', async t => {
  const { local, remote, spec } = pair(t);
  const bytes = Buffer.from([0, 1, 85]);
  commitFiles(local, { '.gitignore': null, 'code.bin': Buffer.from([0, 22]) });
  commitFiles(remote, { '.gitignore': 'different\n', 'code.bin': bytes });
  const preview = await getPreview(spec);
  assert.equal(preview.conflicts.find(f => f.path === '.gitignore').local, null);
  const choices = preview.conflicts.map(({ path }) => ({ path, keep: path === 'code.bin' ? 'remote' : 'local' }));
  await alignGit(spec, { ...mergeOptions, mergeResolution: { ...preview, choices } });
  for (const dir of [local, remote]) {
    assert.equal(fs.existsSync(path.join(dir, '.gitignore')), false);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'code.bin')), bytes);
  }
});

test('merge competing renames as one choice and keep only the selected name', async t => {
  const { local, remote, spec } = pair(t);
  git(local, 'mv', 'code.bin', 'local.bin');
  git(local, 'commit', '-m', 'rename local');
  git(remote, 'mv', 'code.bin', 'server.bin');
  git(remote, 'commit', '-m', 'rename remote');
  const preview = await getPreview(spec);
  assert.equal(preview.conflicts.length, 1);
  assert.equal(preview.conflicts[0].localName, 'local.bin');
  assert.equal(preview.conflicts[0].remoteName, 'server.bin');
  const choices = [{ path: 'code.bin', keep: 'remote' }];
  await alignGit(spec, { ...mergeOptions, mergeResolution: { ...preview, choices } });
  for (const dir of [local, remote]) assert.equal(git(dir, 'ls-files', '--', '*.bin'), 'server.bin');
});

test('merge honors selected deletion even with automatic attributes enabled', async t => {
  const { local, remote, spec } = pair(t);
  commitFiles(local, { '.gitattributes': '# old\n' });
  await alignGit(spec);
  commitFiles(local, { '.gitattributes': null });
  commitFiles(remote, { '.gitattributes': '# new\n' });
  const preview = await getPreview(spec);
  const choices = [{ path: '.gitattributes', keep: 'local' }];
  const result = await alignGit(spec, { ...mergeOptions, ensureAttributes: true, commitAttributes: true,
    mergeResolution: { ...preview, choices } });
  assert.match(result.attributes.skipped, /选择/);
  assert.equal(result.to, result.merge.oid);
  for (const dir of [local, remote]) assert.equal(fs.existsSync(path.join(dir, '.gitattributes')), false);
});

test('merge stops on file/directory conflicts without moving either branch', async t => {
  const { local, remote, spec } = pair(t);
  const a = commitFiles(local, { docs: 'file' });
  fs.mkdirSync(path.join(remote, 'docs'));
  const b = commitFiles(remote, { 'docs/readme': 'other' });
  await assert.rejects(alignGit(spec, mergeOptions), { code: 'GIT_MERGE_MANUAL' });
  assert.equal(git(local, 'rev-parse', 'HEAD'), a);
  assert.equal(git(remote, 'rev-parse', 'HEAD'), b);
});

test('merge choices expire on new commits and unrelated repositories cannot be merged', async t => {
  const { local, remote, spec } = pair(t);
  commit(local, 'local');
  commit(remote, 'server');
  const preview = await getPreview(spec);
  const latest = commit(local, 'new local commit');
  const choices = [{ path: 'code.bin', keep: 'remote' }];
  await assert.rejects(alignGit(spec, { ...mergeOptions, mergeResolution: { ...preview, choices } }), /提交已改变/);
  assert.equal(git(local, 'rev-parse', 'HEAD'), latest);
  git(remote, 'switch', '--orphan', 'unrelated');
  commit(remote, 'other project');
  git(remote, 'branch', '-M', 'main');
  await assert.rejects(alignGit(spec, mergeOptions), /没有共同/);
});

test('attribute defaults fill only missing keys, retain exceptions, formatting, BOM and comments', () => {
  assert.equal(completeAttributes('').text, defaults);
  const text = '\uFEFF# rules\r\n*   text=auto\r\n*.cmd text eol=lf\r\nspecial.cmd -text\r\n*.dat binary';
  const next = completeAttributes(text);
  assert.equal(next.text, '\uFEFF# rules\r\n*   text=auto eol=lf\r\n*.bat text eol=crlf\r\n*.cmd text eol=lf\r\nspecial.cmd -text\r\n*.dat binary');
  assert.equal(next.count, 2);
  assert.equal(completeAttributes(next.text).text, next.text);
  const split = '# test\n* text=auto\n* eol=lf\n*.bat\teol=crlf text\n*.cmd binary\n';
  assert.deepEqual(completeAttributes(split), { text: split, count: 0 });
  assert.equal(completeAttributes('*.bat -text\n*.cmd -text\n* -text').count, 0);
});

test('creating .gitattributes leaves both copies unstaged and repeated alignment is a no-op', async t => {
  const { local, remote, spec, base } = pair(t);
  const opts = { ensureAttributes: true, normalizeEol: true };
  assert.equal((await alignGit(spec, opts)).attributes.created, true);
  assert.equal((await alignGit(spec, opts)).attributes.changed, 0);
  for (const dir of [local, remote]) {
    assert.equal(fs.readFileSync(path.join(dir, '.gitattributes'), 'utf8'), defaults);
    assert.equal(git(dir, 'status', '--porcelain'), '?? .gitattributes');
    assert.equal(git(dir, 'rev-parse', 'HEAD'), base);
  }
});

test('complete partial tracked rules after fast-forward without losing comments or changing the index', async t => {
  const { local, remote, spec } = pair(t);
  const content = '# custom\n* text=auto\n*.cmd text eol=lf\n*.png binary';
  fs.writeFileSync(path.join(local, '.gitattributes'), content);
  const head = commit(local, 'attrs');
  const opts = { ensureAttributes: true, normalizeEol: true };
  const result = await alignGit(spec, opts);
  assert.equal(result.attributes.count, 2);
  assert.equal(result.attributes.changed, 2);
  assert.equal((await alignGit(spec, opts)).attributes.changed, 0);
  for (const dir of [local, remote]) {
    assert.equal(fs.readFileSync(path.join(dir, '.gitattributes'), 'utf8'), completeAttributes(content).text);
    assert.equal(git(dir, 'diff', '--cached', '--stat'), '');
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
    assert.match(git(dir, 'check-attr', 'eol', '--', 'test.cmd'), /eol: lf/);
  }
});

test('one-sided custom rules are preserved, different rules and staged changes are protected', async t => {
  const { local, remote, spec } = pair(t);
  const attr = dir => path.join(dir, '.gitattributes');
  const opts = { ensureAttributes: true };
  const text = '# old\r\n*.txt text eol=crlf\r\n';
  fs.writeFileSync(attr(remote), text);
  await alignGit(spec, opts);
  for (const dir of [local, remote]) assert.equal(fs.readFileSync(attr(dir), 'utf8'), completeAttributes(text).text);
  fs.writeFileSync(attr(local), '*.bin binary\n');
  await assert.rejects(alignGit(spec, opts), /内容不同/);
  assert.equal(fs.readFileSync(attr(local), 'utf8'), '*.bin binary\n');
  assert.equal(fs.readFileSync(attr(remote), 'utf8'), completeAttributes(text).text);
  git(local, 'add', '.gitattributes');
  await assert.rejects(alignGit(spec, opts), /未提交/);
});

test('attributes opt-out and an explicit ignore do not create files', async t => {
  const { local, remote, spec } = pair(t);
  await alignGit(spec, { ensureAttributes: false });
  spec.ignores.push('.gitattributes');
  const result = await alignGit(spec, { ensureAttributes: true });
  assert.ok(result.attributes.skipped);
  for (const dir of [local, remote]) assert.equal(fs.existsSync(path.join(dir, '.gitattributes')), false);
});

const commitRules = { ensureAttributes: true, commitAttributes: true, normalizeEol: true };

test('auto-stash restores each side including partially staged changes and prior stashes', async t => {
  const { local, remote, spec } = pair(t);
  fs.writeFileSync(path.join(local, 'upstream.txt'), 'new\n');
  git(local, 'add', 'upstream.txt');
  git(local, 'commit', '-m', 'ahead');
  const snapshot = dir => ({
    staged: git(dir, 'diff', '--cached', '--binary'),
    unstaged: git(dir, 'diff', '--binary'),
    stack: git(dir, 'stash', 'list', '--format=%H %s'),
    draft: fs.readFileSync(path.join(dir, '草稿.txt'), 'utf8'),
    ignored: fs.readFileSync(path.join(dir, 'private.txt'), 'utf8'),
  });
  const before = [local, remote].map((dir, i) => {
    fs.writeFileSync(path.join(dir, 'code.bin'), Buffer.from([0, 1, i]));
    git(dir, 'stash', 'push', '-m', 'prior');
    fs.writeFileSync(path.join(dir, 'code.bin'), Buffer.from([0, 2, i]));
    git(dir, 'add', 'code.bin');
    fs.appendFileSync(path.join(dir, 'code.bin'), Buffer.from([0, 3, i]));
    fs.writeFileSync(path.join(dir, '草稿.txt'), 'draft ' + i);
    fs.writeFileSync(path.join(dir, 'private.txt'), 'ignored ' + i);
    return snapshot(dir);
  });
  const result = await alignGit(spec, { ...commitRules, autoStash: true });
  assert.deepEqual(result.restored, ['本地', '服务器']);
  for (const [i, dir] of [local, remote].entries()) {
    assert.equal(git(dir, 'rev-parse', 'HEAD'), result.attributes.commit);
    assert.equal(git(dir, 'diff', '--name-only', 'HEAD^', 'HEAD'), '.gitattributes');
    assert.deepEqual(snapshot(dir), before[i]);
  }
});

test('auto-stash keeps both backups and attempts the untouched side after a conflict', async t => {
  const { local, remote, spec } = pair(t);
  const head = commit(remote, 'server changes');
  const original = Buffer.from([0, 1, 23, 4]);
  fs.writeFileSync(path.join(local, 'code.bin'), original);
  fs.writeFileSync(path.join(remote, 'draft'), 'remote draft');
  await assert.rejects(alignGit(spec, { autoStash: true }), err => {
    assert.equal(err.code, 'GIT_RESTORE');
    assert.match(err.message, /本地未能完整恢复/);
    assert.ok(err.message.includes(git(local, 'rev-parse', 'refs/stash')));
    assert.ok(err.message.includes(git(remote, 'rev-parse', 'refs/stash')));
    return true;
  });
  assert.equal(git(local, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(execFileSync('git', ['show', 'refs/stash:code.bin'], { cwd: local, windowsHide: true }), original);
  assert.equal(fs.readFileSync(path.join(remote, 'draft'), 'utf8'), 'remote draft');
});

test('auto-stash restores after an alignment failure and never stashes divergent history', async t => {
  const { local, remote, spec, base } = pair(t);
  commit(local, 'ahead');
  const draft = path.join(remote, 'draft');
  fs.writeFileSync(draft, 'dirty');
  spec.ignores.push('code.bin');
  await assert.rejects(alignGit(spec, { autoStash: true }), /已恢复服务器/);
  assert.equal(git(remote, 'rev-parse', 'HEAD'), base);
  assert.equal(git(remote, 'stash', 'list'), '');
  assert.equal(fs.readFileSync(draft, 'utf8'), 'dirty');
  commit(remote, 'diverged');
  fs.writeFileSync(draft, 'changed');
  await assert.rejects(alignGit(spec, { autoStash: true }), /分叉/);
  assert.equal(git(remote, 'stash', 'list'), '');
  assert.equal(fs.readFileSync(draft, 'utf8'), 'changed');
});

test('auto-stash never commits personal .gitattributes edits as generated rules', async t => {
  const { local, remote, spec } = pair(t);
  const head = commit(remote, 'ahead');
  const attr = path.join(local, '.gitattributes');
  fs.writeFileSync(attr, '*.txt text eol=lf\n');
  git(local, 'add', '.gitattributes');
  const result = await alignGit(spec, { ...commitRules, autoStash: true });
  assert.ok(result.attributes.skipped);
  assert.equal(git(local, 'rev-parse', 'HEAD'), head);
  assert.equal(git(local, 'show', ':.gitattributes'), '*.txt text eol=lf');
  assert.equal(git(local, 'stash', 'list'), '');
});

test('automatic attribute commit is shared and preserves unrelated staged, unstaged and untracked changes', async t => {
  const { local, remote, spec, base } = pair(t);
  function snapshot(dir) {
    return {
      staged: git(dir, 'diff', '--cached', '--binary'),
      unstaged: git(dir, 'diff', '--binary'),
      status: git(dir, 'status', '--porcelain'),
      draft: fs.readFileSync(path.join(dir, 'draft.txt'), 'utf8'),
    };
  }
  const before = [local, remote].map((dir, i) => {
    fs.writeFileSync(path.join(dir, 'code.bin'), Buffer.from([0, 252, i]));
    fs.writeFileSync(path.join(dir, 'staged.txt'), 'staged ' + i + '\n');
    git(dir, 'add', 'code.bin', 'staged.txt');
    fs.appendFileSync(path.join(dir, 'staged.txt'), 'not staged\n');
    fs.writeFileSync(path.join(dir, 'draft.txt'), 'draft ' + i);
    return snapshot(dir);
  });
  const result = await alignGit(spec, commitRules);
  assert.equal(result.attributesOnly, true);
  assert.equal(result.to, result.attributes.commit);
  assert.notEqual(result.to, base);
  const again = await alignGit(spec, commitRules);
  assert.equal(again.to, result.to);
  assert.equal(again.attributes.changed, 0);
  for (const [i, dir] of [local, remote].entries()) {
    assert.equal(git(dir, 'rev-parse', 'HEAD'), result.to);
    assert.equal(git(dir, 'rev-parse', 'HEAD^'), base);
    assert.equal(git(dir, 'diff', '--name-only', 'HEAD^', 'HEAD'), '.gitattributes');
    assert.equal(git(dir, 'show', 'HEAD:.gitattributes'), defaults.trim());
    assert.deepEqual(snapshot(dir), before[i]);
  }
});

test('supplement rules after remote fast-forward and never commit twice', async t => {
  const { local, remote, spec } = pair(t);
  fs.writeFileSync(path.join(remote, '.gitattributes'), '# custom\n* text=auto\n*.cmd text eol=lf\n');
  const prior = commit(remote, 'custom rules and code');
  const result = await alignGit(spec, commitRules);
  assert.equal(result.count, 1);
  assert.equal(result.to, result.attributes.commit);
  assert.notEqual(result.to, prior);
  const again = await alignGit(spec, commitRules);
  assert.equal(again.to, result.to);
  assert.equal(again.attributes.changed, 0);
  assert.equal(again.attributes.commit, undefined);
  for (const dir of [local, remote]) {
    assert.equal(git(dir, 'rev-parse', 'HEAD'), result.to);
    assert.equal(git(dir, 'rev-parse', 'HEAD^'), prior);
    assert.equal(git(dir, 'diff', '--name-only', prior, 'HEAD'), '.gitattributes');
    assert.equal(git(dir, 'status', '--porcelain'), '');
    assert.match(git(dir, 'show', 'HEAD:.gitattributes'), /# custom\n\* text=auto eol=lf/);
  }
});

test('auto-commit does not absorb staged attributes or bypass dirty fast-forward checks', async t => {
  const { local, remote, spec, base } = pair(t);
  fs.writeFileSync(path.join(local, '.gitattributes'), '*.dat binary\n');
  git(local, 'add', '.gitattributes');
  await assert.rejects(alignGit(spec, commitRules), /未提交/);
  assert.equal(git(local, 'show', ':.gitattributes'), '*.dat binary');
  assert.equal(git(local, 'rev-parse', 'HEAD'), base);
  git(local, 'restore', '--staged', '.gitattributes');
  fs.writeFileSync(path.join(local, 'unrelated.txt'), 'draft');
  commit(remote, 'remote change');
  await assert.rejects(alignGit(spec, commitRules), /未提交/);
  assert.equal(git(local, 'rev-parse', 'HEAD'), base);
  assert.equal(fs.existsSync(path.join(remote, '.gitattributes')), false);
});

test('fast-forward either end including binary changes and deletions, then equal commits are a no-op', async t => {
  const { local, remote, spec, base } = pair(t);
  const first = commit(local, 'local changes');
  const result = await alignGit(spec, {});
  assert.deepEqual(result, { branch: 'main', from: base, to: first, count: 1, source: '本地', target: '服务器' });
  assert.equal(git(remote, 'rev-parse', 'HEAD'), first);
  assert.deepEqual(fs.readFileSync(path.join(remote, 'code.bin')), fs.readFileSync(path.join(local, 'code.bin')));
  assert.equal(git(remote, 'status', '--porcelain'), '');
  git(remote, 'rm', '.gitignore');
  commit(remote, 'remove file');
  const last = commit(remote, 'second change');
  const reverse = await alignGit(spec, {});
  assert.equal(reverse.count, 2);
  assert.equal(reverse.target, '本地');
  assert.equal(git(local, 'rev-parse', 'HEAD'), last);
  assert.equal(fs.existsSync(path.join(local, '.gitignore')), false);
  assert.equal((await alignGit(spec, {})).count, 0);
});

test('divergence, different branches and detached HEAD cannot pick a winner', async t => {
  const { local, remote, spec } = pair(t);
  const a = commit(local, 'A');
  const b = commit(remote, 'B');
  await assert.rejects(alignGit(spec, {}), /分叉/);
  assert.equal(git(local, 'rev-parse', 'HEAD'), a);
  assert.equal(git(remote, 'rev-parse', 'HEAD'), b);
  git(remote, 'switch', '-c', 'another');
  await assert.rejects(alignGit(spec, {}), /分支不同/);
  git(remote, 'switch', '--detach');
  await assert.rejects(alignGit(spec, {}), /检出/);
});

test('LF source stays byte-identical on a CRLF checkout without changing its config', async t => {
  const { local, remote, spec } = pair(t);
  git(local, 'config', 'core.autocrlf', 'input');
  git(remote, 'config', 'core.autocrlf', 'true');
  fs.writeFileSync(path.join(local, 'text.txt'), 'one\ntwo\n');
  commit(local, 'add text');
  await alignGit(spec);
  assert.equal(fs.readFileSync(path.join(remote, 'text.txt'), 'utf8'), 'one\ntwo\n');
  assert.equal(git(remote, 'config', '--local', 'core.autocrlf'), 'true');
});

test('overlapping roots and pre-existing sessions are rejected before alignment', async t => {
  const { local, remote, spec, base } = pair(t);
  commit(local, 'new');
  const sessions = [{ name: 'active', alpha: { protocol: 'local', path: path.join(local, 'subdir') } }];
  await assert.rejects(alignGit(spec, { sessions }), /active.*重叠/);
  assert.equal(git(remote, 'rev-parse', 'HEAD'), base);
  await assert.rejects(alignGit({ ...spec, remote: { ...spec.remote, path: local } }), /互相包含/);
});

test('same commit with CRLF on either side only converts verified LF text, preserving user rules', async t => {
  const { local, remote, spec } = pair(t);
  for (const dir of [local, remote]) git(dir, 'config', 'core.autocrlf', 'true');
  fs.writeFileSync(path.join(local, '.gitattributes'), 'native.txt text eol=crlf\n');
  const names = ['one.txt', '二 two.txt', 'skip.txt', 'native.txt', 'script.cmd'];
  for (const file of names) fs.writeFileSync(path.join(local, file), 'a\nb\n');
  const head = commit(local, 'LF text');
  await alignGit(spec);
  for (const file of names) {
    const crlf = file === 'one.txt' ? local : remote;
    fs.writeFileSync(path.join(crlf, file), 'a\r\nb\r\n');
  }
  spec.ignores.push('skip.txt', '.gitignore');
  git(remote, 'add', '.');
  git(local, 'add', '.');
  const result = await alignGit(spec, { normalizeEol: true });
  assert.equal(result.count, 0);
  assert.equal(result.eol.converted, 2);
  for (const dir of [local, remote]) {
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
    assert.equal(git(dir, 'status', '--porcelain'), '');
    for (const file of names.slice(0, 2)) assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), 'a\nb\n');
  }
  for (const file of names.slice(2)) assert.equal(fs.readFileSync(path.join(remote, file), 'utf8'), 'a\r\nb\r\n');
  fs.writeFileSync(path.join(local, 'one.txt'), 'actual edit\r\n');
  await assert.rejects(alignGit(spec, { normalizeEol: true }), /one.txt/);
  assert.equal(fs.readFileSync(path.join(local, 'one.txt'), 'utf8'), 'actual edit\r\n');
});

test('untracked, staged, unstaged, in-progress and ignored changes stay intact', async t => {
  const { local, remote, spec, base } = pair(t);
  commit(local, 'ahead');
  fs.writeFileSync(path.join(remote, 'new'), 'unsaved');
  await assert.rejects(alignGit(spec, {}), /服务器有未提交/);
  git(remote, 'add', 'new');
  await assert.rejects(alignGit(spec, {}), /服务器有未提交/);
  git(remote, 'restore', '--staged', 'new');
  fs.renameSync(path.join(remote, 'new'), path.join(remote, 'private.txt'));
  fs.writeFileSync(path.join(local, 'private.txt'), 'incoming');
  git(local, 'add', '-f', 'private.txt');
  commit(local, 'new tracked file');
  await assert.rejects(alignGit(spec, {}), /merge 失败/);
  assert.equal(fs.readFileSync(path.join(remote, 'private.txt'), 'utf8'), 'unsaved');
  assert.equal(git(remote, 'rev-parse', 'HEAD'), base);
  fs.writeFileSync(path.join(remote, '.git', 'MERGE_HEAD'), base);
  await assert.rejects(alignGit(spec, {}), /正在进行/);
  fs.unlinkSync(path.join(remote, '.git', 'MERGE_HEAD'));
  fs.appendFileSync(path.join(local, 'code.bin'), 'edit');
  await assert.rejects(alignGit(spec, {}), /本地有未提交/);
});

test('respect user ignore rules, reject subfolders, skip mutually exclusive modes', async t => {
  const { local, remote, spec, base } = pair(t);
  for (const key of [{ ignoreVcs: true }, { direction: 'to-remote' }, { conflict: 'local' }, { extraArgs: '--paused' }]) {
    assert.throws(() => checkMode({ ...spec, ...key }), /双向安全/);
  }
  assert.throws(() => checkMode(spec, true), /双向安全/);
  assert.deepEqual(alignmentRules(spec), []);
  for (const file of ['.git/index', '.git/logs/HEAD', '.git/refs/remotes/origin/main', '.git/index.lock']) {
    assert.equal(explainPath(file, { rules: spec.ignores, isDirectory: false }).status, 'ignored');
  }
  commit(local, 'changes');
  spec.ignores.push('*.bin');
  await assert.rejects(alignGit(spec, {}), /code.bin/);
  assert.equal(git(remote, 'rev-parse', 'HEAD'), base);
  spec.remote.path = path.join(remote, 'sub');
  fs.mkdirSync(spec.remote.path);
  await assert.rejects(alignGit(spec, {}), /根目录/);
});

test('SSH command path uses POSIX quoting and streams packs in both directions', async t => {
  const { local, remote, spec } = pair(t);
  const windows = process.platform === 'win32';
  const shell = windows ? path.resolve(git(local, '--exec-path'), '../../../bin/bash.exe') : '/bin/sh';
  if (!fs.existsSync(shell)) return t.skip('POSIX shell required');
  spec.remote.host = 'example.invalid';
  spec.remote.path = remote.replace(/\\/g, '/');
  const deps = { sshBin: shell, ssh: { sshArgs: (host, port, extra) => {
    assert.equal(host, spec.remote.host);
    assert.deepEqual(extra, ['-T']);
    return ['-c'];
  } } };
  const a = commit(local, 'local');
  fs.writeFileSync(path.join(remote, 'draft'), 'draft');
  const restored = await alignGit(spec, { ...deps, autoStash: true });
  assert.deepEqual(restored.restored, ['服务器']);
  assert.equal(fs.readFileSync(path.join(remote, 'draft'), 'utf8'), 'draft');
  assert.equal(git(remote, 'stash', 'list'), '');
  assert.equal(git(remote, 'rev-parse', 'HEAD'), a);
  const b = commit(remote, 'remote');
  await alignGit(spec, deps);
  assert.equal(git(local, 'rev-parse', 'HEAD'), b);
  fs.writeFileSync(path.join(remote, '.gitattributes'), '# remote\n* text=auto\n');
  const result = await alignGit(spec, { ...deps, ensureAttributes: true, commitAttributes: true });
  assert.equal(result.attributes.changed, 2);
  assert.equal(git(remote, 'rev-parse', 'HEAD'), result.attributes.commit);
  assert.equal(git(local, 'rev-parse', 'HEAD'), result.attributes.commit);
  for (const dir of [local, remote]) assert.equal(fs.readFileSync(path.join(dir, '.gitattributes'), 'utf8'), '# remote\n' + defaults);
  const left = commitFiles(local, { 'left.txt': 'local' });
  const right = commitFiles(remote, { 'right.txt': 'remote' });
  const merged = await alignGit(spec, { ...deps, ...mergeOptions });
  for (const dir of [local, remote]) {
    assert.equal(git(dir, 'rev-parse', 'HEAD'), merged.merge.oid);
    assert.equal(git(dir, 'show', '-s', '--format=%P', 'HEAD'), left + ' ' + right);
  }
});
