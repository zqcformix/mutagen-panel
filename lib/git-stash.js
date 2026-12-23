'use strict';

const { randomUUID } = require('node:crypto');

async function latest(repo) {
  const r = await repo.git(['log', '-1', '--no-show-signature', '--format=%H%x00%P%x00%s', 'refs/stash']);
  const [oid, parents, subject] = r.stdout.trim().split('\0');
  return { oid, parent: parents?.split(' ')[0], subject };
}

async function current(repo, state, allowed) {
  const now = await repo.inspect('stash');
  if (now.branch !== state.branch || !allowed.includes(now.oid)) throw new Error('分支或提交发生变化');
  return now;
}

async function save(entry) {
  const { repo, state, marker } = entry;
  const now = await current(repo, state, [state.oid]);
  if (!now.dirty) return;
  entry.attempted = true;
  // A failed SSH call can still have saved a stash. Identify it even on failure.
  let failure;
  try {
    await repo.git(['stash', 'push', '--include-untracked', '--message', marker], {
      options: ['-c', 'submodule.recurse=false'],
    });
  } catch (error) {
    failure = error;
  }
  const top = await latest(repo);
  if (!top.subject?.endsWith(marker) || top.parent !== state.oid || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(top.oid)) {
    throw new Error(repo.label + '无法确认本次保存的 Git stash。');
  }
  entry.oid = top.oid;
  if (failure) throw failure;
  if ((await current(repo, state, [state.oid])).dirty) throw new Error(repo.label + '保存后仍有改动。');
}

async function restore(entry, allowed, allowGeneratedAttributes) {
  const { repo, state, oid } = entry;
  const now = await current(repo, state, allowed);
  if (now.dirty && !(allowGeneratedAttributes && now.onlyAttributes)) throw new Error('工作区仍有改动，请人工检查');
  // Apply by immutable object ID. Keep the backup until both machines have restored their index.
  await repo.git(['stash', 'apply', '--index', oid], { options: ['-c', 'submodule.recurse=false'] });
  const conflicts = await repo.git(['ls-files', '--unmerged', '-z']);
  if (conflicts.stdout) throw new Error('存在未合并文件');
}

function recoveryError(message) {
  return Object.assign(new Error(message), { status: 409, code: 'GIT_RESTORE' });
}

async function withSavedChanges(sides, align, mergeOid) {
  const entries = sides.filter(s => s.state.dirty).map(s => ({ ...s, marker: 'mp-align-' + randomUUID() }));
  const skipAttributes = entries.some(entry => entry.state.hasAttributes);
  let result, failure;
  try {
    for (const entry of entries) await save(entry);
    result = await align(skipAttributes);
  } catch (err) {
    failure = err;
  }

  const problems = [];
  const allowed = result ? [result.to] : [...sides.map(side => side.state.oid), mergeOid].filter(Boolean);
  for (const entry of entries) {
    if (!entry.attempted) continue;
    if (!entry.oid) {
      problems.push(entry.repo.label + '无法确认保存结果，请在 git stash list 中查找 ' + entry.marker);
      continue;
    }
    try {
      await restore(entry, allowed, !!result?.attributes?.changed && !result.attributes.commit);
    } catch (err) {
      problems.push(entry.repo.label + '未能完整恢复：' + err.message);
    }
  }
  if (problems.length) {
    const refs = entries.filter(e => e.oid).map(e => e.repo.label + ' ' + e.oid).join('，');
    throw recoveryError([failure?.message, ...problems, refs && '保留的 Git stash 备份：' + refs,
      '请检查 git status 和 git stash list，确认已恢复的内容后再处理冲突。'].filter(Boolean).join(' '));
  }

  const retained = [];
  for (const entry of entries.filter(e => e.oid)) {
    try {
      const top = await latest(entry.repo);
      if (top.oid !== entry.oid || !top.subject.endsWith(entry.marker)) throw new Error('stash 已变化');
      await entry.repo.git(['stash', 'drop', '--quiet', 'stash@{0}']);
    } catch {
      // Never remove a different stash if the stack has changed.
      retained.push(entry.repo.label + ' ' + entry.oid);
    }
  }
  const saved = entries.filter(e => e.oid).map(e => e.repo.label);
  if (failure) {
    if (saved.length) failure.message += ' 已恢复' + saved.join('和') + '的改动。';
    if (retained.length) failure.message += ' 请核对备份：' + retained.join('，');
    throw failure;
  }
  result.restored = saved;
  if (retained.length) result.retained = retained;
  if (skipAttributes) result.attributes = { skipped: '.gitattributes 有未提交改动，本次保留原修改并跳过规则补齐' };
  return result;
}

module.exports = { withSavedChanges };
