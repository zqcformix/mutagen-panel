'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

// Build a tree in isolation. Neither prepared merges nor rule commits may use
// paths from the developer's real index.
async function withTemporaryIndex(local, base, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-git-index-'));
  const index = path.join(dir, 'index');
  const git = async (args, opts = {}) => (await local.git(args, { ...opts, index })).stdout;
  try {
    await git(['read-tree', base]);
    return await fn(git);
  } finally {
    await fs.rm(index, { force: true });
    await fs.rm(index + '.lock', { force: true });
    await fs.rmdir(dir);
  }
}

module.exports = { withTemporaryIndex };
