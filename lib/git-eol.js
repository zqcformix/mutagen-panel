'use strict';

const { explainPath } = require('../public/ignore-rules');

const lfOptions = ['-c', 'core.autocrlf=input', '-c', 'core.eol=lf'];

async function files(repo) {
  const { stdout } = await repo.git(['ls-files', '-v', '--stage', '--eol', '-z']);
  const result = new Map();
  for (const row of stdout.split('\0')) {
    // Only ordinary stage-0 files. Exclude symlinks, submodules, sparse and assume-unchanged entries.
    const m = /^H 100(?:644|755) ([a-f0-9]+) 0\ti\/lf\s+w\/(lf|crlf)\s+attr\/[^\t]*\t(.+)$/.exec(row);
    if (m && !/[\uFFFD"\\\r\n]|[.](bat|cmd)$/i.test(m[3])) {
      result.set(m[3], { oid: m[1], eol: m[2], entry: row.slice(2, row.indexOf('\t')) });
    }
  }
  return result;
}

async function eligible(repo, paths, entries) {
  const attrs = ['text', 'eol', 'crlf', 'ident', 'filter', 'working-tree-encoding'];
  const r = await repo.git(['check-attr', '-z', '--stdin', ...attrs], { input: paths.join('\0') + '\0' });
  const fields = r.stdout.split('\0');
  if (fields.pop() !== '' || fields.length !== paths.length * attrs.length * 3) throw new Error('无法核实 Git 文件属性。');
  const allowed = paths.filter((file, i) => attrs.every((attr, j) => {
    const k = (i * attrs.length + j) * 3;
    if (fields[k] !== file || fields[k + 1] !== attr) return false;
    const value = fields[k + 2];
    if (value === 'unspecified') return true;
    if (attr === 'text') return value === 'set' || value === 'auto';
    if (attr === 'eol') return value === 'lf';
    return false;
  }));
  if (!allowed.length) return new Set();
  // Re-read working bytes through Git's LF conversion, independently of its stat cache.
  const { stdout } = await repo.git(['hash-object', '--stdin-paths'], {
    input: allowed.join('\n') + '\n', options: lfOptions,
  });
  const hashes = stdout.trim().split(/\r?\n/);
  if (hashes.length !== allowed.length) throw new Error('无法核实 Git 文件内容。');
  return new Set(allowed.filter((file, i) => hashes[i] === entries.get(file).oid));
}

async function normalizeEol(local, remote, spec, verify) {
  const [a, b] = await Promise.all([files(local), files(remote)]);
  const candidates = [];
  for (const [file, entry] of a) {
    const other = b.get(file);
    if (other && entry.oid === other.oid && entry.eol !== other.eol &&
        explainPath(file, { rules: spec.ignores, isDirectory: false, pathStyle: 'posix' }).status === 'sync') {
      candidates.push(file);
    }
  }
  let converted = 0;
  if (candidates.length) {
    const [left, right] = await Promise.all([eligible(local, candidates, a), eligible(remote, candidates, b)]);
    const safe = candidates.filter(file => left.has(file) && right.has(file));
    for (const [repo, entries] of [[local, a], [remote, b]]) {
      const paths = safe.filter(file => entries.get(file).eol === 'crlf');
      if (!paths.length) continue;
      await verify(repo);
      // Preserve the exact clean mode, object and stage, invalidating only cached file stats.
      // Otherwise checkout-index can silently skip clean CRLF files even with --force.
      await repo.git(['update-index', '-z', '--index-info'], {
        input: paths.map(file => entries.get(file).entry + '\t' + file + '\0').join(''),
      });
      await repo.git(['checkout-index', '--force', '--index', '-z', '--stdin'], {
        input: paths.join('\0') + '\0', options: lfOptions,
      });
      const after = await files(repo);
      converted += paths.filter(file => after.get(file)?.eol === 'lf').length;
    }
    await Promise.all([verify(local), verify(remote)]);
  }
  return { converted, skipped: candidates.length - converted };
}

module.exports = { normalizeEol, lfOptions };
