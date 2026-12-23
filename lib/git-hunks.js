'use strict';

// Split the actual tree produced by merge-tree. Everything between conflicts,
// including changes contributed by either parent, stays byte-for-byte intact.
function splitConflictText(text, snapshot) {
  if (/[\0\uFFFD]/.test(text)) return null;
  const hunks = [];
  const gaps = [];
  let start = 0, local, width, separator;
  const markers = /^(<{3,} |>{3,} |={3,}(?=\r?$))([^\n]*)\n/gm;
  for (const match of text.matchAll(markers)) {
    const [line, token, raw] = match;
    const label = raw.replace(/\r$/, '');
    const size = token.trim().length;
    const end = match.index + line.length;
    if (token[0] === '<') {
      if (width || label !== snapshot.local) return null;
      gaps.push(text.slice(start, match.index));
      width = size;
      start = end;
    } else if (token[0] === '=') {
      if (!width) continue;
      if (size !== width || separator) return null;
      local = text.slice(start, match.index);
      separator = true;
      start = end;
    } else {
      if (!separator || size !== width || label !== snapshot.remote) return null;
      hunks.push({ local, remote: text.slice(start, match.index) });
      start = end;
      width = 0;
      separator = false;
    }
  }
  if (width || !hunks.length) return null;
  gaps.push(text.slice(start));
  return { gaps, hunks };
}

async function readHunks(repo, snapshot, f) {
  if (!f.contentConflict || f.binary || !f[2] || !f[3] || f[2].name ||
      ![f[2], f[3]].every(v => /^100(644|755)$/.test(v.mode))) return null;
  const entry = await repo.git(['ls-tree', '-l', '-z', snapshot.tree, '--', f.path],
    { options: ['--literal-pathspecs'] });
  const match = /^(100(?:644|755)) blob ([a-f0-9]+) +(\d+)\t([^\0]+)\0$/.exec(entry.stdout);
  if (!match || match[4] !== f.path || Number(match[3]) > 8 * 1024 * 1024) return null;
  const { stdout } = await repo.git(['cat-file', 'blob', match[2]]);
  const plan = splitConflictText(stdout, snapshot);
  if (!plan) return null;
  // Git inserts a newline before a marker even if that side ended without one.
  if (!plan.gaps.at(-1)) {
    const last = plan.hunks.at(-1);
    for (const [side, stage] of [['local', 2], ['remote', 3]]) {
      if (!last[side]) continue;
      const original = (await repo.git(['cat-file', 'blob', f[stage].oid])).stdout;
      if (!original.endsWith('\n')) {
        const value = last[side].replace(/\r?\n$/, '');
        if (!original.endsWith(value)) return null;
        last[side] = value;
      }
    }
  }
  return { ...plan, mode: match[1] };
}

function describeHunks(plan) {
  const context = (text, before) => {
    const lines = (before ? text.slice(-500) : text.slice(0, 500)).replace(/\r?\n$/, '').split(/\r?\n/);
    return (before ? lines.slice(-2) : lines.slice(0, 2)).join('\n');
  };
  return plan.hunks.map(({ local, remote }, i) => ({
    before: context(plan.gaps[i], true), local, remote, after: context(plan.gaps[i + 1], false),
  }));
}

async function writeHunks(repo, plan, choices) {
  const parts = [plan.gaps[0]];
  for (const [i, hunk] of plan.hunks.entries()) parts.push(hunk[choices[i]], plan.gaps[i + 1]);
  const result = await repo.git(['hash-object', '-w', '--no-filters', '--stdin'], { input: parts.join('') });
  const oid = result.stdout.trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) throw new Error('无法确认分段合并结果。');
  return { mode: plan.mode, oid };
}

module.exports = { readHunks, describeHunks, writeHunks };
