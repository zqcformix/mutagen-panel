'use strict';

const { withTemporaryIndex } = require('./git-index');
const { readHunks, describeHunks, writeHunks } = require('./git-hunks');

const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
function fail(message, code = 'GIT_ALIGN', merge) {
  throw Object.assign(new Error(message), { status: 409, code, merge });
}

function validateHeads(resolution, a, b) {
  if (resolution && (resolution.local !== a.oid || resolution.remote !== b.oid ||
      resolution.branch !== a.branch || resolution.branch !== b.branch)) {
    fail('选择期间分支或提交已改变，原选择没有应用。请重新检查。', 'GIT_MERGE_STALE');
  }
}

async function importHistory(local, remote, a, b, transfer) {
  const unrelated = '两端没有共同的 Git 提交，无法自动合并。请检查是否选中了同一项目。';
  // Confirmation can reuse the objects imported for the preview.
  if (!await local.contains(b.oid, b.oid)) {
    const [left, right] = await Promise.all([local.git(['rev-list', a.oid]), remote.git(['rev-list', b.oid])]);
    const known = new Set(left.stdout.trim().split(/\r?\n/));
    const common = right.stdout.trim().split(/\r?\n/).find(id => oidPattern.test(id) && known.has(id));
    if (!common) fail(unrelated);
    await transfer(remote, local, common, b.oid);
  }
  const base = await local.git(['merge-base', a.oid, b.oid], { allowed: [1] });
  if (base.code === 1) fail(unrelated);
  if (!oidPattern.test(base.stdout.trim())) fail('无法验证两端的共同提交。');
}

// The NUL-delimited stage list names exact blobs. Never take a blob, mode or
// filesystem path from the client's resolution when constructing the merge.
function parseMerge(r) {
  const fields = r.stdout.split('\0');
  const tree = fields.shift().trim();
  if (!oidPattern.test(tree)) fail('无法读取 Git 合并结果，请检查本地 Git 版本。');
  const files = new Map();
  let n = 0;
  for (; n < fields.length && fields[n]; n++) {
    const m = /^(\d{6}) ([a-f0-9]+) ([123])\t([\s\S]+)$/.exec(fields[n]);
    if (!m || !oidPattern.test(m[2]) || !['100644', '100755', '120000'].includes(m[1]) ||
        /[\uFFFD\r\n\\]/.test(m[4])) fail('合并冲突含有不支持的文件类型或路径。请在 Git 中手动合并。');
    const [, mode, oid, stage, path] = m;
    if (!files.has(path)) files.set(path, { path });
    files.get(path)[stage] = { mode, oid };
  }
  // A rename on both sides is one decision, not two independent deletions.
  for (n++; n < fields.length && fields[n];) {
    const size = Number(fields[n++]);
    if (!Number.isSafeInteger(size) || size < 1 || n + size + 1 >= fields.length) fail('无法核实 Git 冲突信息。');
    const paths = fields.slice(n, n + size);
    n += size;
    const type = fields[n++];
    n++; // localized human-readable message
    const file = size === 1 && files.get(paths[0]);
    if (file && (type === 'CONFLICT (contents)' || type === 'CONFLICT (add/add)')) file.contentConflict = true;
    if (file && (type === 'CONFLICT (binary)' || type === 'CONFLICT (distinct modes)')) file.binary = true;
    if (type === 'CONFLICT (rename/rename)' && size === 3) {
      const [base, ours, theirs] = paths.map(path => files.get(path));
      if (base?.[1] && !base[2] && !base[3] && ours?.[2] && !ours[3] && theirs?.[3] && !theirs[2]) {
        base[2] = { ...ours[2], name: ours.path };
        base[3] = { ...theirs[3], name: theirs.path };
        files.delete(ours.path);
        files.delete(theirs.path);
        continue;
      }
    }
    if (type === 'CONFLICT (rename/delete)' && size === 2 && files.has(paths[0])) continue;
    if (type.startsWith('CONFLICT') && (size !== 1 || !/^CONFLICT \((contents|modify\/delete|binary|distinct modes|add\/add)\)$/.test(type))) {
      fail('遇到复杂的 Git 冲突（' + type + '），请在 Git 中手动合并。两端分支未更新。');
    }
  }
  if (!!r.code !== !!files.size || [...files.values()].some(f => !f[2] && !f[3])) fail('无法确认所有冲突文件，已停止合并。');
  return { tree, files: [...files.values()] };
}

async function preview(local, snapshot, files) {
  let remaining = 320000;
  const conflicts = [];
  for (const f of files) {
    if (f.plan) {
      const hunks = describeHunks(f.plan);
      conflicts.push({ path: f.path, hunks });
      continue;
    }
    let diff = '';
    if (remaining > 0) {
      const targets = f[2]?.name ? [f[2].oid, f[3].oid] : [snapshot.local, snapshot.remote, '--', f.path];
      const { stdout } = await local.git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames',
        '--unified=3', ...targets], { options: ['--literal-pathspecs'] });
      const max = Math.min(remaining, 20000);
      const start = stdout.indexOf('\n@@ ');
      const text = start < 0 ? stdout : stdout.slice(start + 1);
      diff = text.slice(0, max);
      if (text.length > max) diff += '\n… 差异较长，仅展示部分内容';
      remaining -= Math.max(diff.length, 1000);
    }
    conflicts.push({ path: f.path, local: f[2]?.oid || null, remote: f[3]?.oid || null,
      localName: f[2]?.name, remoteName: f[3]?.name, diff });
  }
  fail('两端 Git 历史已分叉，请选择每处冲突要保留的版本。', 'GIT_MERGE_CONFLICT', { ...snapshot, conflicts });
}

async function resolveTree(local, snapshot, files, resolution) {
  let size = 0;
  for (const f of files) {
    f.plan = await readHunks(local, snapshot, f);
    if (!f.plan) continue;
    size += f.plan.gaps.reduce((n, gap) => n + gap.length, 0);
    size += f.plan.hunks.reduce((n, h) => n + h.local.length + h.remote.length + 1024, 0);
    if (size > 16 * 1024 * 1024) fail('冲突文件过大，请在 Git 中处理。', 'GIT_MERGE_MANUAL');
  }
  if (!resolution) return preview(local, snapshot, files);
  const choices = resolution.choices;
  const valid = side => side === 'local' || side === 'remote';
  function complete(f, i) {
    const choice = choices[i];
    if (choice?.path !== f.path) return false;
    if (!f.plan) return valid(choice.keep) && choice.hunks === undefined;
    return choice.keep === undefined && Array.isArray(choice.hunks) &&
      choice.hunks.length === f.plan.hunks.length && choice.hunks.every(valid);
  }
  if (resolution.tree !== snapshot.tree || !Array.isArray(choices) || choices.length !== files.length ||
      !files.every(complete)) {
    fail('冲突内容已变化或选择不完整，未应用任何选择。请重新检查。', 'GIT_MERGE_STALE');
  }
  return withTemporaryIndex(local, snapshot.tree, async git => {
    const entries = [];
    for (const [i, f] of files.entries()) {
      const version = f.plan ? await writeHunks(local, f.plan, choices[i].hunks) : f[choices[i].keep === 'local' ? 2 : 3];
      if (version?.name) {
        const other = f[choices[i].keep === 'local' ? 3 : 2];
        entries.push('0 ' + '0'.repeat(snapshot.tree.length) + '\t' + other.name + '\0');
      }
      const entry = version ? version.mode + ' ' + version.oid : '0 ' + '0'.repeat(snapshot.tree.length);
      entries.push(entry + '\t' + (version?.name || f.path) + '\0');
    }
    await git(['update-index', '-z', '--index-info'], { input: entries.join('') });
    return (await git(['write-tree'])).trim();
  });
}

async function prepareMerge({ local, remote, a, b, transfer, resolution, checkPath }) {
  await importHistory(local, remote, a, b, transfer);
  const result = await local.git(['merge-tree', '--write-tree', '-z', '--messages', a.oid, b.oid],
    { allowed: [1, 129], options: ['-c', 'merge.conflictStyle=merge'] });
  if (result.code === 129) fail('本地 Git 不支持 merge-tree --write-tree，请升级 Git 后再合并。');
  let parsed;
  try {
    parsed = parseMerge(result);
  } catch (err) {
    if (result.code === 1) err.code = 'GIT_MERGE_MANUAL';
    throw err;
  }
  const { tree, files } = parsed;
  const snapshot = { branch: a.branch, local: a.oid, remote: b.oid, tree };
  for (const file of files) {
    checkPath(file.path);
    if (file[2]?.name) { checkPath(file[2].name); checkPath(file[3].name); }
  }
  if (!files.length && resolution) fail('冲突列表已改变，请重新检查。', 'GIT_MERGE_STALE');
  const finalTree = files.length ? await resolveTree(local, snapshot, files, resolution) : tree;
  if (!oidPattern.test(finalTree)) fail('未能生成合并目录。');
  for (const parent of [a.oid, b.oid]) {
    const diff = await local.git(['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', parent, finalTree]);
    for (const file of diff.stdout.split('\0').filter(Boolean)) checkPath(file);
  }
  const commit = await local.git(['commit-tree', finalTree, '-p', a.oid, '-p', b.oid,
    '-m', 'Merge local and server history on ' + a.branch], { options: ['-c', 'user.useConfigOnly=true'] });
  const oid = commit.stdout.trim();
  if (!oidPattern.test(oid)) fail('无法确认合并提交。');
  await transfer(local, remote, b.oid, oid);
  const selectedAttributes = files.some(f => [f.path, f[2]?.name, f[3]?.name].includes('.gitattributes'));
  return { oid, resolved: files.length, selectedAttributes };
}

async function applyMerge({ local, remote, a, b, merge, verify, options }) {
  const sides = [[local, a.oid], [remote, b.oid]];
  await Promise.all(sides.map(async ([repo, parent]) => {
    if (!await repo.contains(parent, merge.oid)) fail(repo.label + '未能验证合并提交。');
    await repo.git(['read-tree', '--dry-run', '-m', '-u', parent, merge.oid]);
  }));
  await Promise.all(sides.map(([repo, parent]) => verify(repo, parent)));
  try {
    for (const [repo, parent] of sides) {
      await verify(repo, parent);
      await repo.git(['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', '--no-edit', '--no-stat', merge.oid], { options });
    }
    await Promise.all(sides.map(([repo]) => verify(repo, merge.oid)));
  } catch (err) {
    fail('合并提交 ' + merge.oid.slice(0, 10) + ' 已生成，未能确认两端都已更新。请检查两端分支。' + err.message,
      'GIT_MERGE_PARTIAL');
  }
}

module.exports = { prepareMerge, applyMerge, validateHeads };
