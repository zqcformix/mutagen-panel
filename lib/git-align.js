'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { run } = require('./exec');
const { cdExpr, shq } = require('./ssh');
const { explainPath, GIT_LOCAL_RULES } = require('../public/ignore-rules');
const { normalizeEol, lfOptions } = require('./git-eol');
const { ensureAttributes, commitAttributes } = require('./git-attributes');
const { withSavedChanges } = require('./git-stash');
const { prepareMerge, applyMerge, validateHeads } = require('./git-merge');

function stop(message) {
  throw Object.assign(new Error(message), { status: 409, code: 'GIT_ALIGN' });
}

function checkMode(spec, paused) {
  if (spec.direction !== 'two-way' || spec.conflict !== 'safe' || spec.ignoreVcs || paused || spec.extraArgs) {
    stop('Git 对齐需要双向安全模式，请关闭忽略版本库目录并清空额外参数。新建时请取消「创建后先暂停」。');
  }
  if (spec.remote.host.startsWith('-')) stop('SSH 主机格式不正确');
}

function checkRoots(spec, sessions) {
  function overlaps(a, b, api) {
    return [api.relative(a, b), api.relative(b, a)].some(rel =>
      !api.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + api.sep));
  }
  const roots = [spec.local.path];
  if (!spec.remote.host) {
    if (overlaps(spec.local.path, spec.remote.path, path)) stop('两个项目目录不能相同或互相包含。');
    roots.push(spec.remote.path);
  }
  for (const session of sessions) {
    for (const ep of [session.alpha, session.beta]) {
      if ((ep.protocol === 'local' && roots.some(root => overlaps(root, ep.path, path))) ||
          (ep.protocol === 'ssh' && ep.host === spec.remote.host.split('@').pop() && overlaps(spec.remote.path, ep.path, path.posix))) {
        stop('目录与已有会话「' + (session.name || session.identifier) + '」重叠，已取消 Git 对齐。');
      }
    }
  }
}

function checkIncluded(spec, file) {
  if (explainPath(file, { rules: spec.ignores, isDirectory: false, pathStyle: 'posix' }).status !== 'sync') {
    stop('忽略规则排除了 ' + file + ' 或无法判断该路径。请检查规则后再对齐。');
  }
}

const markers = ['index.lock', 'HEAD.lock', 'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD',
  'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START', 'shallow', 'info/sparse-checkout'];

function repository(label, root, { ssh, sshBin, ensureAttributes: manageAttributes }) {
  const remote = !!root.host;
  const invalid = label + '需要已有的完整 Git 仓库根目录，请先结束正在进行的 Git 操作。';
  // Never let Git walk up to a parent repository. Disable hooks and replacement objects.
  const prefix = ['--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=' + (remote || process.platform !== 'win32' ? '/dev/null' : 'NUL'),
    '--git-dir=.git', '--work-tree=.'];
  function command(args) {
    if (!remote) return { file: 'git', args: [...prefix, ...args], cwd: root.path };
    const guard = '[ -d .git ] && [ ! -L .git ] && ' + markers.map(m => '[ ! -e .git/' + m + ' ]').join(' && ');
    const script = cdExpr(root.path) + ' && ' + guard + ' || exit 73; exec git ' + [...prefix, ...args].map(shq).join(' ');
    return { file: sshBin, args: [...ssh.sshArgs(root.host, root.port, ['-T']), script] };
  }

  async function git(args, { allowed = [], options = [], input, index } = {}) {
    const cmd = command([...options, ...args]);
    if (index && remote) stop('独立暂存区只能在本地使用。');
    const env = index ? { ...process.env, GIT_INDEX_FILE: index } : undefined;
    const r = await run(cmd.file, cmd.args, { cwd: cmd.cwd, timeout: 90000, input, env });
    if (r.code === 73) stop(invalid);
    if (r.code !== 0 && !allowed.includes(r.code)) {
      stop(label + ' Git ' + args[0] + ' 失败，请检查仓库和 Git 环境。' + r.stderr.trim().slice(0, 500));
    }
    return r;
  }

  async function inspect(allowUnrelated = false) {
    if (!remote) {
      const dir = path.join(root.path, '.git');
      const stat = await fs.lstat(dir).catch(() => null);
      if (!stat?.isDirectory() || stat.isSymbolicLink()) stop(invalid);
      const files = await fs.readdir(dir);
      if (markers.some(m => files.includes(m)) || (files.includes('info') &&
        (await fs.readdir(path.join(dir, 'info'))).includes('sparse-checkout'))) stop(invalid);
    }
    const r = await git(['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--untracked-files=normal',
      '--ignore-submodules=none']);
    const lines = r.stdout.split(/\r?\n/).filter(Boolean);
    const oid = lines[0]?.match(/^# branch\.oid ([a-f0-9]{40}|[a-f0-9]{64})$/)?.[1];
    const branch = lines[1]?.match(/^# branch\.head (.+)$/)?.[1];
    if (!oid || !branch || branch === '(detached)') stop(label + '需要检出有提交记录的本地分支。');
    // Never exempt staged changes or deletions of the file being managed.
    const probe = allowUnrelated === 'stash';
    const dirty = lines.filter(line => !line.startsWith('# ') && !(!probe && manageAttributes &&
      (line === '? .gitattributes' || /^1 \.M N\.\.\. (?:\S+ ){5}\.gitattributes$/.test(line))));
    // A size-only LF/CRLF change can show as .M even when Git's actual diff is empty.
    const statOnly = dirty.length && dirty.every(line => line.startsWith('1 .M N... ')) &&
      !(await git(['diff', '--no-ext-diff', '--no-textconv', '--stat', '--ignore-submodules=none'])).stdout;
    if (dirty.length && !statOnly) {
      const names = dirty.slice(0, 3).map(line => line.replace(/^(?:1 (?:\S+ ){7}|\? )/, '')).join('、');
      const reason = label + '有未提交的改动或未跟踪文件（' + names.slice(0, 260) + '）。请先提交或妥善保存后再对齐。';
      const attrs = dirty.filter(line => /[ \t]\.gitattributes(?:\t|$)/.test(line));
      if (!allowUnrelated || (!probe && attrs.length) || dirty.some(line => line.startsWith('u ') || /^[12] \S+ S/.test(line))) stop(reason);
      return { oid, branch, dirty: reason, hasAttributes: !!attrs.length, onlyAttributes: attrs.length === dirty.length };
    }
    return { oid, branch };
  }

  async function contains(ancestor, tip) {
    // A missing object on the older end is normal. Only a positive proof authorizes a merge.
    return (await git(['merge-base', '--is-ancestor', ancestor, tip], { allowed: [1, 128] })).code === 0;
  }
  return { label, command, git, inspect, contains };
}

// Stream only the missing history. The binary pack never crosses a text decoder or a shared remote.
async function transfer(source, target, from, to) {
  function start(cmd) {
    const proc = spawn(cmd.file, cmd.args, { cwd: cmd.cwd, windowsHide: true, timeout: 600000 });
    let error = '';
    proc.stderr.on('data', chunk => { if (error.length < 500) error += chunk; });
    const done = new Promise((resolve, reject) => {
      proc.on('error', reject);
      proc.on('close', code => code === 0 ? resolve() : reject(new Error(error.trim() || 'Git 进程退出 ' + code)));
    });
    return { proc, done };
  }
  const send = start(source.command(['pack-objects', '--stdout', '--revs', '--quiet']));
  const receive = start(target.command(['index-pack', '--stdin', '--strict']));
  send.proc.stdin.on('error', () => {});
  send.proc.stdin.end(to + '\n^' + from + '\n');
  receive.proc.stdout.resume();
  try {
    await Promise.all([send.done, receive.done, pipeline(send.proc.stdout, receive.proc.stdin)]);
  } catch (error) {
    send.proc.kill();
    receive.proc.kill();
    stop('Git 提交传输失败，未执行快进。' + error.message.slice(0, 500));
  }
}

async function alignGit(spec, deps = {}) {
  checkMode(spec, deps.paused);
  checkRoots(spec, deps.sessions || []);
  const local = repository('本地', spec.local, deps);
  const remote = repository('服务器', spec.remote, deps);
  const autoCommit = deps.ensureAttributes && deps.commitAttributes === true;
  const inspect = mode => Promise.all([local.inspect(mode), remote.inspect(mode)]);
  const save = deps.autoStash === true;
  let [a, b] = await inspect(save ? 'stash' : autoCommit);
  validateHeads(deps.mergeResolution, a, b);
  if (a.branch !== b.branch) stop('当前分支不同（本地 ' + a.branch + '，服务器 ' + b.branch + '），请先切换到同一分支。');
  for (const file of ['.git/HEAD', '.git/refs/heads/' + a.branch, '.git/objects/pack/example.pack']) checkIncluded(spec, file);
  if (a.oid === b.oid) {
    // No checkout is needed. Do not disturb either stash stack in this case.
    if (save && (a.dirty || b.dirty)) {
      const [left, right] = await inspect(autoCommit);
      if (left.oid !== a.oid || right.oid !== b.oid || left.branch !== a.branch || right.branch !== b.branch) stop('检查期间分支或提交发生变化。');
      [a, b] = [left, right];
    }
    return alignChecked(spec, deps, local, remote, a, b);
  }
  if (!save && (a.dirty || b.dirty)) stop(a.dirty || b.dirty);
  // Compute the committed merge and request choices before stashing any work.
  const [localAhead, remoteAhead] = await Promise.all([local.contains(b.oid, a.oid), remote.contains(a.oid, b.oid)]);
  let merge;
  if (!localAhead && !remoteAhead && deps.autoMerge) {
    merge = await prepareMerge({ local, remote, a, b, transfer, resolution: deps.mergeResolution,
      checkPath: file => checkIncluded(spec, file) });
  } else if (localAhead === remoteAhead || deps.mergeResolution) {
    stop('两端历史已分叉或无法确认先后关系，请检查分支或开启自动合并。');
  }
  if (!a.dirty && !b.dirty) return alignChecked(spec, deps, local, remote, a, b, localAhead, merge);
  return withSavedChanges([{ repo: local, state: a }, { repo: remote, state: b }], async skipAttributes => {
    const [left, right] = await inspect('stash');
    if (left.dirty || right.dirty || left.oid !== a.oid || right.oid !== b.oid || left.branch !== a.branch || right.branch !== b.branch) {
      stop('临时保存后工作区或分支发生变化，已取消对齐。');
    }
    const options = skipAttributes ? { ...deps, ensureAttributes: false } : deps;
    return alignChecked(spec, options, local, remote, left, right, localAhead, merge);
  }, merge?.oid);
}

async function alignChecked(spec, deps, local, remote, a, b, localAhead, merge) {
  const autoCommit = deps.ensureAttributes && deps.commitAttributes === true;
  const pending = a.dirty || b.dirty;
  async function verify(repo, oid) {
    const now = await repo.inspect(!!pending);
    if (now.oid !== oid || now.branch !== a.branch) stop(repo.label + '分支或提交发生变化，已停止对齐，请重新检查。');
  }
  async function finish(result) {
    if (deps.normalizeEol && !pending) {
      try {
        result.eol = await normalizeEol(local, remote, spec, repo => verify(repo, result.to));
      } catch (error) {
        stop('两端提交已对齐至 ' + result.to.slice(0, 8) + '，换行处理未完成，请检查工作区。' + error.message);
      }
    }
    if (deps.ensureAttributes && merge?.selectedAttributes) {
      result.attributes = { skipped: '已按你的选择处理 .gitattributes，本次跳过补齐' };
    } else if (deps.ensureAttributes) {
      try {
        const attributes = await ensureAttributes(local, remote, spec, deps);
        const { content, ...summary } = attributes;
        result.attributes = summary;
        if (autoCommit && attributes.changed) {
          const commit = await commitAttributes({
            local, remote, spec, deps, content, base: result.to, branch: a.branch, transfer,
          });
          if (commit) {
            result.attributes.commit = commit;
            result.to = commit;
          }
        }
      } catch (error) {
        stop('.gitattributes 处理未完成。' + error.message);
      }
    }
    if (pending) result.attributesOnly = true;
    return result;
  }
  if (a.oid === b.oid) return finish({ branch: a.branch, to: a.oid, count: 0 });
  if (merge) {
    await applyMerge({ local, remote, a, b, merge, verify, options: deps.normalizeEol ? lfOptions : [] });
    try {
      return await finish({ branch: a.branch, to: merge.oid, merge, count: 0 });
    } catch (error) {
      error.message = '两端已完成合并（' + merge.oid.slice(0, 8) + '）。' + error.message;
      throw error;
    }
  }

  const [source, target, to, from] = localAhead ? [local, remote, a.oid, b.oid] : [remote, local, b.oid, a.oid];
  const range = from + '..' + to;
  const [changes, commits, endings] = await Promise.all([
    source.git(['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', range]),
    source.git(['rev-list', '--count', range]),
    source.git(['ls-files', '--eol', '-z']),
  ]);
  const changed = new Set(changes.stdout.split('\0').filter(Boolean));
  for (const file of changed) checkIncluded(spec, file);
  // A Windows checkout can produce CRLF even when the leading working tree is LF.
  // Override only for this checkout, never write Git config or rewrite existing files.
  const styles = new Set();
  for (const line of endings.stdout.split('\0')) {
    const tab = line.indexOf('\t');
    if (tab < 0 || !changed.has(line.slice(tab + 1))) continue;
    const style = line.slice(0, tab).match(/^i\/lf\s+w\/(\w+)/)?.[1];
    if (style) styles.add(style);
  }
  const checkout = styles.size === 1 && styles.has('lf') ? lfOptions : [];
  const count = Number(commits.stdout.trim());
  if (!Number.isSafeInteger(count) || count < 1) stop('无法确认 Git 领先提交数。');
  await transfer(source, target, from, to);
  if (!await target.contains(from, to)) stop('目标端未能验证提交历史，已取消快进。');
  await Promise.all([verify(source, to), verify(target, from)]);
  await target.git(['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', '--no-edit', '--no-stat', to], { options: checkout });
  try {
    await Promise.all([verify(source, to), verify(target, to)]);
  } catch (err) {
    stop(target.label + '已执行快进，但复查失败，请检查工作区。' + err.message);
  }
  return finish({ branch: a.branch, from, to, count, source: source.label, target: target.label });
}

function alignmentRules(spec) {
  return GIT_LOCAL_RULES.filter(rule => !spec.ignores.includes(rule));
}

module.exports = { alignGit, alignmentRules, checkMode };
