'use strict';

const fs = require('node:fs/promises');
const { withTemporaryIndex } = require('./git-index');
const path = require('node:path');
const { run } = require('./exec');
const { cdExpr } = require('./ssh');
const { GIT_ATTRIBUTES, explainPath } = require('../public/ignore-rules');

const file = '.gitattributes';

// Place defaults before narrower exceptions. Git resolves each attribute separately, last match wins.
function completeAttributes(text) {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = text.slice(bom.length);
  const newline = body.match(/\r?\n/)?.[0] || '\n';
  const lines = body.match(/[^\n]*\n|[^\n]+$/g) || [];
  const patterns = new Map();
  let first = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    first = Math.min(first, i);
    const [token, ...attrs] = line.split(/\s+#/)[0].split(/\s+/);
    const pattern = token.replace(/^"([^"]+)"$/, '$1');
    const entry = patterns.get(pattern) || { attrs: new Set() };
    entry.index = i;
    for (const attr of attrs) entry.attrs.add(attr);
    patterns.set(pattern, entry);
  }
  const add = [];
  let count = 0;
  for (const rule of GIT_ATTRIBUTES) {
    const [pattern, textAttr, eolAttr] = rule.split(' ');
    const match = patterns.get(pattern);
    if (!match) {
      add.push(rule);
      count++;
      continue;
    }
    const attrs = [...match.attrs];
    if (attrs.some(a => /^(binary|-text|!text|[-!]?crlf(?:=.*)?|filter=.+)$/.test(a))) continue;
    const missing = [];
    if (!attrs.some(a => /^text(?:=|$)/.test(a))) missing.push(textAttr);
    if (!attrs.some(a => /^[-!]?eol(?:=|$)/.test(a))) missing.push(eolAttr);
    if (!missing.length) continue;
    lines[match.index] = lines[match.index].replace(/(?=[ \t]+#|[ \t]*\r?\n?$)/, ' ' + missing.join(' '));
    count++;
  }
  if (add.length) {
    // Insert batch defaults after an existing global rule so they take precedence.
    const index = patterns.has('*') ? patterns.get('*').index + 1 : first;
    const separator = index && !lines[index - 1].endsWith('\n') ? newline : '';
    lines.splice(index, 0, separator + add.join(newline) + newline);
  }
  return { text: bom + lines.join(''), count };
}

async function readAttributes(root, deps) {
  if (!root.host) {
    const name = path.join(root.path, file);
    const stat = await fs.lstat(name).catch(err => {
      if (err.code !== 'ENOENT') throw err;
    });
    if (!stat) return null;
    if (!stat.isFile() || stat.size > 1048576) throw new Error('本地文件不是普通文件或超过 1 MiB。');
    return fs.readFile(name, 'utf8');
  }
  const command = cdExpr(root.path) + ' || exit 1; ' +
    'if [ -L .gitattributes ]; then exit 1; elif [ ! -e .gitattributes ]; then printf absent; ' +
    'elif [ -f .gitattributes ] && [ "$(wc -c < .gitattributes)" -le 1048576 ]; then printf "file:"; cat .gitattributes; else exit 1; fi';
  const r = await run(deps.sshBin, [...deps.ssh.sshArgs(root.host, root.port, ['-T']), command]);
  if (r.code === 0 && r.stdout === 'absent') return null;
  if (r.code !== 0 || !r.stdout.startsWith('file:')) throw new Error('无法读取服务器普通文件，或文件超过 1 MiB。');
  return r.stdout.slice(5);
}

// A full-context patch fails if the working copy changed after inspection. No --index or --cached.
function patchFor(before, after) {
  const lines = text => text?.match(/[^\n]*\n|[^\n]+$/g) || [];
  const old = lines(before);
  const next = lines(after);
  const mark = (list, sign) => list.map(s => sign + s + (s.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')).join('');
  return 'diff --git a/.gitattributes b/.gitattributes\n' +
    (before === null ? 'new file mode 100644\n--- /dev/null\n' : '--- a/.gitattributes\n') +
    '+++ b/.gitattributes\n@@ -' + (old.length ? 1 : 0) + ',' + old.length + ' +1,' + next.length + ' @@\n' +
    mark(old, '-') + mark(next, '+');
}

async function ensureAttributes(local, remote, spec, deps) {
  if (explainPath(file, { rules: spec.ignores, isDirectory: false }).status !== 'sync') {
    return { skipped: '同步规则排除了 .gitattributes' };
  }
  const repos = [local, remote];
  const roots = [spec.local, spec.remote];
  const originals = await Promise.all(roots.map(root => readAttributes(root, deps)));
  if (originals.some(s => s && /[\0\uFFFD]|\r(?!\n)/.test(s))) throw new Error('仅支持 UTF-8 文本和 LF 或 CRLF 换行。');
  const canonical = s => s.replace(/\r\n/g, '\n');
  const base = originals[0] ?? originals[1] ?? '';
  const plans = originals.map(s => completeAttributes(s ?? base));
  if (canonical(plans[0].text) !== canonical(plans[1].text)) {
    throw new Error('两端已有的 .gitattributes 内容不同，请先合并自定义规则。');
  }
  const jobs = [];
  for (const [i, plan] of plans.entries()) {
    if (originals[i] === plan.text) continue;
    const input = patchFor(originals[i], plan.text);
    const apply = (...flags) => repos[i].git(['apply', '--whitespace=nowarn', ...flags], {
      input, options: ['-c', 'core.autocrlf=false', '-c', 'core.eol=' + (plan.text.includes('\r\n') ? 'crlf' : 'lf'),
        '-c', 'apply.ignoreWhitespace=no'],
    });
    jobs.push({ i, apply });
  }
  await Promise.all(jobs.map(job => job.apply('--check')));
  if (jobs.length && deps.commitAttributes) {
    // Fail before writing the files if the local repository cannot author the commit.
    const ignored = await local.git(['check-ignore', '-q', '--', file], { allowed: [1] });
    if (!ignored.code) throw new Error('本地 Git 已忽略 .gitattributes，未写入或提交。');
    try {
      await Promise.all(['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT'].map(key =>
        local.git(['var', key], { options: ['-c', 'user.useConfigOnly=true'] })));
    } catch {
      throw new Error('无法确认本地 Git 提交身份，请检查 user.name 和 user.email，或取消自动提交。');
    }
  }
  for (const { i, apply } of jobs) {
    if (await readAttributes(roots[i], deps) !== originals[i]) throw new Error('文件在检查后发生变化，请重试。');
    await apply();
    if (canonical(await readAttributes(roots[i], deps)) !== canonical(plans[i].text)) {
      throw new Error(repos[i].label + '写入后复查失败。');
    }
  }
  return { changed: jobs.length, created: originals.every(s => s === null), count: Math.max(...plans.map(p => p.count)),
    content: canonical(plans[0].text) };
}

// Build from the common commit, never from the user's staging area. The detached
// object is validated and transferred before either branch is advanced.
async function buildCommit(local, base, content) {
  return withTemporaryIndex(local, base, async git => {
    await git(['add', '--', file]);
    const tree = (await git(['write-tree'])).trim();
    const paths = await git(['diff-tree', '--no-commit-id', '--no-renames', '--name-only', '-r', '-z', base, tree]);
    if (!paths) return null;
    if (paths !== file + '\0') throw new Error('提交包含其他路径，已停止。');
    const blob = await git(['cat-file', 'blob', tree + ':' + file]);
    if (blob.replace(/\r\n/g, '\n') !== content) throw new Error('暂存内容与补齐结果不同，已停止。');
    const result = await git(['commit-tree', tree, '-p', base, '-m', 'chore: configure line endings in .gitattributes'], {
      options: ['-c', 'user.useConfigOnly=true'],
    });
    const oid = result.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) throw new Error('无法确认新提交。');
    return oid;
  });
}

async function commitAttributes({ local, remote, spec, deps, content, base, branch, transfer }) {
  const check = async (repo, root) => {
    const [state, text, staged] = await Promise.all([
      repo.inspect(true),
      readAttributes(root, deps),
      repo.git(['diff', '--cached', '--quiet', '--no-ext-diff', base, '--', file], { allowed: [1] }),
    ]);
    if (state.branch !== branch || state.oid !== base || staged.code || text?.replace(/\r\n/g, '\n') !== content) {
      throw new Error(repo.label + '分支或 .gitattributes 已发生变化，已停止自动提交。');
    }
  };
  await Promise.all([check(local, spec.local), check(remote, spec.remote)]);
  const oid = await buildCommit(local, base, content);
  if (!oid) return null;
  await transfer(local, remote, base, oid);
  await Promise.all([check(local, spec.local), check(remote, spec.remote)]);
  // Compare-and-swap the selected branch. Only refresh this one index entry;
  // leave all working files and every other staged blob in place.
  const ref = 'refs/heads/' + branch;
  const advance = async repo => {
    await repo.git(['update-ref', '-m', 'commit: configure .gitattributes', ref, oid, base]);
    await repo.git(['restore', '--staged', '--source=' + oid, '--', file]);
    const head = (await repo.git(['rev-parse', 'HEAD'])).stdout.trim();
    if (head !== oid) throw new Error(repo.label + '分支发生变化。');
  };
  try {
    await advance(local);
    await advance(remote);
  } catch (err) {
    throw new Error('提交 ' + oid.slice(0, 8) + ' 已生成，但未能确认两端都已更新，请检查两端的分支和暂存区。' + err.message);
  }
  return oid;
}

module.exports = { completeAttributes, ensureAttributes, commitAttributes };
