'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const {
  IGNORE_TEMPLATES, IGNORE_OPTIONAL_RULES, parseIgnoreRules, formatIgnoreRules,
  explainPath, diffRules, templateOn, ruleSources,
} = require('../public/ignore-rules');

test('rule lists preserve internal spaces, order, and duplicate negation overrides', () => {
  const text = '# Build artifacts\r\n\r\ncache folder\r\n*.log\r\n!important.log\r\n*.log\r\n';
  assert.deepEqual(parseIgnoreRules(text), ['cache folder', '*.log', '!important.log', '*.log']);
  assert.equal(explainPath('important.log', { rules: parseIgnoreRules(text) }).status, 'ignored');
  assert.deepEqual(parseIgnoreRules(formatIgnoreRules(parseIgnoreRules(text))), parseIgnoreRules(text));
});

test('formatted rules round-trip without interpreting literal comments, flags, or quotes', () => {
  const rules = [
    '#private', 'build', '--ignore=archive', '-i archive',
    '"quoted"', "'quoted'", "'leading", "trailing'", 'one"two', "one'two",
    '\\#literal', 'cache\\ folder', 'name\\\\tail', '\\"quoted\\"', "a\\'b", 'trailing\\',
    ' leading space', 'trailing space ', '\tleading-tab', '\uFEFFliteral-bom',
    '#private', '!keep.log', '#private',
  ];
  assert.deepEqual(parseIgnoreRules(formatIgnoreRules(rules)), rules);
  assert.equal(formatIgnoreRules(['build', '*.log', 'cache folder']), 'build\n*.log\ncache folder');
});

test('literal command-shaped rules survive copying, editing and importing', () => {
  const rules = [
    'mutagen sync create --ignore foo',
    '"mutagen" sync create --ignore foo',
    "'mutagen' sync create --ignore foo",
    'x"mutagen" sync create --ignore foo',
    'mutagen sync create --ignore "quoted folder"',
    '"D:\\tools\\mutagen.exe" sync create -i foo',
    "& 'D:\\tools\\mutagen.exe' sync create --ignore foo",
    'mutagen sync create --ignore foo',
  ];
  for (const rule of rules) assert.deepEqual(parseIgnoreRules(formatIgnoreRules([rule])), [rule], rule);
  assert.deepEqual(parseIgnoreRules(formatIgnoreRules(rules)), rules);
  assert.deepEqual(parseIgnoreRules(formatIgnoreRules(['build', ...rules, '#private'])), ['build', ...rules, '#private']);
  assert.deepEqual(parseIgnoreRules('"mutagen" sync create --ignore foo local remote'), ['foo']);
  assert.deepEqual(parseIgnoreRules("'mutagen' sync create --ignore foo local remote"), ['foo']);
});

test('only full-line comments are stripped from unquoted rule lists', () => {
  assert.deepEqual(parseIgnoreRules('  # comment\nnotes # archive\n\\#literal\n"quoted folder" # command-style comment'), [
    'notes # archive', '\\#literal', 'quoted folder',
  ]);
  assert.equal(explainPath('#literal', { rules: ['\\#literal'] }).status, 'ignored');
});

test('pasted commands support long and short flags, quoted spaces, and inline comments', () => {
  const input = 'mutagen sync create --mode two-way-safe --ignore "cache folder" -i \'!cache folder/keep.txt\' --ignore=logs -i=tmp --ignore "*.log" local remote:/work # --ignore ignored';
  assert.deepEqual(parseIgnoreRules(input), ['cache folder', '!cache folder/keep.txt', 'logs', 'tmp', '*.log']);
  assert.deepEqual(parseIgnoreRules('--ignore "a b" -i "c d" --ignore=e'), ['a b', 'c d', 'e']);
  assert.deepEqual(parseIgnoreRules('-i"a b" -i\'c d\''), ['a b', 'c d']);
  assert.throws(() => parseIgnoreRules('--ignore build\ncache folder'), { code: 'IGNORE_COMMAND' });
});

test('Windows executable paths and line continuations in pasted commands are supported', () => {
  const input = '& "D:\\tools\\mutagen.exe" sync create `\n --ignore "cache folder" `\n -i "build" "D:\\project" server:/project';
  assert.deepEqual(parseIgnoreRules(input), ['cache folder', 'build']);
  assert.deepEqual(parseIgnoreRules('mutagen sync create --ignore \\#literal local remote'), ['\\#literal']);
});

test('commas are rejected explicitly instead of changing a path into several rules', () => {
  for (const input of ['foo,bar', 'folder, with spaces', '--ignore "a,b"', 'mutagen sync create -i a,b local remote']) {
    assert.throws(() => parseIgnoreRules(input), (error) => error.code === 'IGNORE_COMMA' && /不会.*拆分/.test(error.message));
  }
});

test('broken flag values and quotes fail with actionable errors', () => {
  assert.throws(() => parseIgnoreRules('--ignore'), { code: 'IGNORE_MISSING_VALUE' });
  assert.throws(() => parseIgnoreRules('-i --ignore=build'), { code: 'IGNORE_MISSING_VALUE' });
  assert.throws(() => parseIgnoreRules('--ignore='), { code: 'IGNORE_EMPTY' });
  assert.throws(() => parseIgnoreRules('--ignore "cache folder'), { code: 'IGNORE_QUOTE' });
  assert.throws(() => parseIgnoreRules('"cache folder'), { code: 'IGNORE_QUOTE' });
  assert.throws(() => parseIgnoreRules('bad\0name'), { code: 'IGNORE_CONTROL' });
});

test('HarmonyOS template covers nested project caches and preserves shared tooling configuration', () => {
  const template = IGNORE_TEMPLATES.find((item) => item.id === 'harmony');
  assert.ok(templateOn(template, template.rules));
  for (const file of ['.cache/cache.bin', 'ProjectA/.cache/cache.bin', 'ProjectB/entry/build/result.hap', 'ProjectA/oh_modules/a/index.ets', 'ProjectB/.hvigor/cache.json']) {
    assert.equal(explainPath(file, { rules: template.rules }).status, 'ignored', file);
  }
  for (const file of ['ProjectA/.clang-format', 'ProjectA/.clang-tidy', 'ProjectA/.clangd', 'ProjectA/build-profile.json5', 'ProjectA/oh-package-lock.json5', 'ProjectA/entry/src/main/ets/Index.ets']) {
    assert.equal(explainPath(file, { rules: template.rules }).status, 'sync', file);
  }
  const clangd = IGNORE_OPTIONAL_RULES.find((item) => item.rule === '.clangd');
  assert.ok(clangd);
  assert.equal(explainPath('ProjectA/.clangd', { rules: [...template.rules, clangd.rule] }).status, 'ignored');
});

test('leaf names apply at all depths while slash-prefixed paths are root relative', () => {
  assert.equal(explainPath('ProjectA/entry/build/output.bin', { rules: ['build'] }).status, 'ignored');
  assert.equal(explainPath('ProjectA/entry/build/output.bin', { rules: ['/build'] }).status, 'sync');
  assert.equal(explainPath('build/output.bin', { rules: ['/build'] }).status, 'ignored');
  assert.equal(explainPath('a/b/cache', { rules: ['b/cache'] }).status, 'sync');
  assert.equal(explainPath('b/cache', { rules: ['b/cache'] }).status, 'ignored');
});

test('directory-only rules do not match files with the same name', () => {
  assert.equal(explainPath('cache', { rules: ['cache/'], isDirectory: false }).status, 'sync');
  assert.equal(explainPath('cache', { rules: ['cache/'], isDirectory: true }).status, 'ignored');
  assert.equal(explainPath('cache/', { rules: ['cache/'] }).status, 'ignored');
  assert.equal(explainPath('nested/cache/file', { rules: ['cache/'] }).status, 'ignored');
  assert.equal(explainPath('cache', { rules: ['cache/'] }).status, 'unknown');
});

test('negations cannot restore a child when an ignored parent stops traversal', () => {
  const result = explainPath('build/keep.txt', { rules: ['build', '!build/keep.txt'] });
  assert.equal(result.status, 'ignored');
  assert.equal(result.blockedByParent, 'build');
  assert.equal(result.rule, 'build');
  assert.match(result.reason, /不再遍历/);
  assert.equal(explainPath('build/keep.txt', { rules: ['build/*', '!build/keep.txt'] }).status, 'sync');
  assert.equal(explainPath('build/keep.txt', { rules: ['build', '!build', 'build/*', '!build/keep.txt'] }).status, 'sync');
});

test('last matching rule determines ignoredness without dropping repeated rules', () => {
  const first = explainPath('logs/important.log', { rules: ['*.log', '!important.log'] });
  assert.equal(first.status, 'sync');
  assert.equal(first.rule, '!important.log');
  const result = explainPath('logs/important.log', { rules: ['*.log', '!important.log', '*.log'] });
  assert.equal(result.status, 'ignored');
  assert.equal(result.ruleIndex, 2);
  assert.deepEqual(result.matches.map((item) => item.ruleIndex), [0, 1, 2]);
});

test('globstars match zero or multiple directories and ordinary stars stay in one component', () => {
  for (const file of ['cache.bin', 'a/cache.bin', 'a/b/cache.bin']) {
    assert.equal(explainPath(file, { rules: ['**/cache.bin'] }).status, 'ignored', file);
  }
  assert.equal(explainPath('a/b/cache.bin', { rules: ['a/*.bin'] }).status, 'sync');
  assert.equal(explainPath('a/b/cache.bin', { rules: ['a/**/*.bin'] }).status, 'ignored');
  assert.equal(explainPath('a/b/cache.bin', { rules: ['a/**.bin'] }).status, 'sync');
  // doublestar.Match permits a trailing /** to match its base itself.
  assert.equal(explainPath('cache', { rules: ['cache/**'] }).status, 'ignored');
  assert.equal(explainPath('cache', { rules: ['cache/**/**'] }).status, 'sync');
  assert.equal(explainPath('cache/file.bin', { rules: ['cache/**/**'] }).status, 'ignored');
});

test('question marks and simple character classes match Unicode characters', () => {
  assert.equal(explainPath('item-猫.txt', { rules: ['item-?.txt'] }).status, 'ignored');
  assert.equal(explainPath('item-😀.txt', { rules: ['item-?.txt'] }).status, 'ignored');
  assert.equal(explainPath('item-12.txt', { rules: ['item-?.txt'] }).status, 'sync');
  assert.equal(explainPath('a/run.pyc', { rules: ['*.py[cod]'] }).status, 'ignored');
  assert.equal(explainPath('a/run.py', { rules: ['*.py[cod]'] }).status, 'sync');
  assert.equal(explainPath('file7.log', { rules: ['file[0-9].log'] }).status, 'ignored');
  assert.equal(explainPath('filea.log', { rules: ['file[!0-9].log'] }).status, 'ignored');
  assert.equal(explainPath('filea.log', { rules: ['file[^0-9].log'] }).status, 'ignored');
  assert.equal(explainPath('file7.log', { rules: ['file[!0-9].log'] }).status, 'sync');
  // The pinned doublestar version evaluates a negated class against the whole
  // path, including separators; a basename-only approximation would miss this.
  assert.equal(explainPath('a/b', { rules: ['a[^x]b'] }).status, 'ignored');
});

test('ordinary escaped metacharacters are literal', () => {
  assert.equal(explainPath('notes[1].txt', { rules: ['notes\\[1].txt'] }).status, 'ignored');
  assert.equal(explainPath('notes1.txt', { rules: ['notes\\[1].txt'] }).status, 'sync');
  assert.equal(explainPath('!important.log', { rules: ['\\!important.log'] }).status, 'ignored');
});

test('pattern cleanup follows the upstream root/leaf distinction', () => {
  assert.equal(explainPath('nested/cache/file', { rules: ['./cache'] }).status, 'ignored');
  assert.equal(explainPath('nested/cache/file', { rules: ['/./cache'] }).status, 'sync');
  assert.equal(explainPath('cache/file', { rules: ['/one/../cache//'] }).status, 'ignored');
  assert.equal(explainPath('a/b/file', { rules: ['a//b/'] }).status, 'ignored');
});

test('VCS option follows v0.18.1 directory wrapper including its non-overridable behavior', () => {
  for (const name of ['.git', '.svn', '.hg', '.bzr', '_darcs']) {
    const result = explainPath(`project/${name}/config`, { rules: [`!${name}`], ignoreVcs: true });
    assert.equal(result.status, 'ignored', name);
    assert.equal(result.source, 'vcs');
    assert.equal(result.blockedByParent, `project/${name}`);
  }
  assert.equal(explainPath('.git', { rules: [], ignoreVcs: true, isDirectory: false }).status, 'sync');
  assert.equal(explainPath('.git', { rules: [], ignoreVcs: true }).status, 'unknown');
  assert.equal(explainPath('.git/config', { rules: [], ignoreVcs: false }).status, 'sync');
});

test('preview preserves explicit provenance and does not infer it from a template match', () => {
  const result = explainPath('entry/build/a.hap', { rules: ['build'], sources: ['template:harmony'] });
  assert.equal(result.source, 'template:harmony');
  assert.equal(result.matches[0].source, 'template:harmony');
  assert.equal(explainPath('entry/build/a.hap', { rules: ['build'] }).source, 'unknown');
  assert.ok(ruleSources('build').some((source) => source.type === 'template' && source.id === 'harmony'));
  assert.ok(ruleSources('.clangd').some((source) => source.type === 'optional'));
});

test('unsupported rules, invalid patterns and alternative syntax never report sync', () => {
  for (const rule of ['{foo,bar}', 'cache/{name}', 'broken[', '[]', '\\', '/', '!', 'a/[z-a]', 'a/[b/c]', '***']) {
    const result = explainPath('src/Index.ets', { rules: [rule] });
    assert.equal(result.status, 'unknown', rule);
    assert.equal(result.ignored, null);
    assert.equal(result.unsupported.length, 1);
  }
  const docker = explainPath('src/file', { rules: [], syntax: 'docker' });
  assert.equal(docker.status, 'unknown');
  assert.match(docker.reason, /docker/);
});

test('incomplete global configuration or extra ignore arguments produce unknown with a reason', () => {
  for (const extraArgs of ['--configuration-file extra.yml', '-c "extra config.yml"', '--ignore=hidden', '--ignore-syntax docker', '--ignore-vcs', '--no-ignore-vcs', '-i hidden']) {
    const result = explainPath('src/file', { rules: [], extraArgs });
    assert.equal(result.status, 'unknown', extraArgs);
    assert.equal(result.incomplete, true);
    assert.ok(result.warnings.length);
  }
  assert.equal(explainPath('file', { rules: [], complete: false }).status, 'unknown');
  assert.equal(explainPath('file', { rules: [], extraArgs: '--max-staging-file-size 500MB' }).status, 'sync');
});

test('relative Windows queries are normalized, but paths outside the root are not guessed', () => {
  const result = explainPath('entry\\build\\app.hap', { rules: ['build'] });
  assert.equal(result.status, 'ignored');
  assert.equal(result.path, 'entry/build/app.hap');
  assert.ok(result.warnings.length);
  for (const invalid of ['C:\\project\\file', '/root/file', '../file', 'a/../../file', '', '.', 'file\0name']) {
    assert.equal(explainPath(invalid, { rules: [] }).status, 'unknown', invalid);
  }
});

test('rule differences account for repeated entries and changed order', () => {
  assert.deepEqual(diffRules(['*.log', '!keep.log', '*.log'], ['*.log', '!keep.log']), {
    added: [], removed: ['*.log'], reordered: false, changed: true,
  });
  assert.deepEqual(diffRules(['*.log', '!keep.log'], ['!keep.log', '*.log']), {
    added: [], removed: [], reordered: true, changed: true,
  });
  assert.deepEqual(diffRules(['a', 'b'], ['b', 'a', 'c']), {
    added: ['c'], removed: [], reordered: true, changed: true,
  });
  assert.deepEqual(diffRules(['a', 'a'], ['a', 'a']), {
    added: [], removed: [], reordered: false, changed: false,
  });
});

test('expensive glob combinations stop with unknown instead of blocking the browser', () => {
  const result = explainPath('a'.repeat(2000), { rules: [('*a').repeat(1000)] });
  assert.equal(result.status, 'unknown');
  assert.equal(result.ignored, null);
  assert.match(result.reason, /复杂/);
});

test('the same module loads as a browser global without CommonJS', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/ignore-rules.js'), 'utf8'), context);
  assert.equal(context.IgnoreRules.explainPath('module/build/a.hap', { rules: ['build'] }).status, 'ignored');
  assert.equal(context.IgnoreRules.parseIgnoreRules('cache folder').length, 1);
});
