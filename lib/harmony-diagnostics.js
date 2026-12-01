'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { TextDecoder } = require('node:util');

const DEFAULT_LIMITS = Object.freeze({ maxDepth: 5, maxFiles: 100, maxEntries: 5000, maxFileBytes: 256 * 1024, maxFindings: 200, maxDurationMs: 10000 });
const SKIP_DIRS = new Set(['node_modules', 'oh_modules', '.git', '.hg', '.svn', '.hvigor', 'build', '.cache', '.idea', '.cxx', '.preview', '.test', '.appanalyzer']);
// Only known schema names may be echoed. Arbitrary user keys can themselves contain a credential.
const SAFE_FIELD_NAMES = new Set(['app', 'modules', 'products', 'buildmodeset', 'buildoption', 'strictmode', 'targets', 'signingconfigs', 'material', 'certpath', 'certfile', 'profile', 'profilepath', 'storefile', 'keystore', 'keystorepath', 'certificate', 'certificatepath', 'storepassword', 'keypassword', 'password', 'passphrase', 'sdkpath', 'srcpath', 'path']);

function limitsFor(options = {}) {
  const input = options && typeof options === 'object' ? options : {};
  const limits = {};
  for (const [key, fallback] of Object.entries(DEFAULT_LIMITS)) {
    const value = input[key];
    limits[key] = Number.isInteger(value) && value >= (key === 'maxDepth' ? 0 : 1) ? Math.min(value, fallback) : fallback;
  }
  return limits;
}

class ConfigSyntaxError extends Error {
  constructor(message, line, column) {
    super(message);
    this.line = line;
    this.column = column;
  }
}

/** A bounded data parser: comments, quoted/unquoted keys, strings and trailing commas; never evaluates code. */
function parseConfig(text) {
  let i = 0;
  let line = 1;
  let column = 1;
  const at = () => ({ line, column });
  const fail = (message, position = at()) => { throw new ConfigSyntaxError(message, position.line, position.column); };
  const take = () => {
    const char = text[i++];
    if (char === '\n' || char === '\u2028' || char === '\u2029') { line += 1; column = 1; }
    else if (char === '\r') { if (text[i] !== '\n') line += 1; column = 1; }
    else column += 1;
    return char;
  };
  function skip() {
    for (;;) {
      while (i < text.length && /\s|\uFEFF/u.test(text[i])) take();
      if (text.slice(i, i + 2) === '//') {
        while (i < text.length && !/[\r\n\u2028\u2029]/u.test(text[i])) take();
      } else if (text.slice(i, i + 2) === '/*') {
        const start = at();
        take(); take();
        while (i < text.length && text.slice(i, i + 2) !== '*/') take();
        if (i >= text.length) fail('配置注释未结束', start);
        take(); take();
      } else return;
    }
  }
  function readString() {
    const position = at();
    const quote = take();
    let value = '';
    while (i < text.length) {
      const char = take();
      if (char === quote) return { kind: 'string', value, ...position };
      if (char === '\n' || char === '\r') fail('字符串中存在未转义的换行', position);
      if (char !== '\\') { value += char; continue; }
      if (i >= text.length) fail('字符串转义未结束', position);
      const escaped = take();
      const simple = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
      if (escaped === '\r') { if (text[i] === '\n') take(); }
      else if (escaped === '\n' || escaped === '\u2028' || escaped === '\u2029') { /* line continuation */ }
      else if (escaped === 'u' || escaped === 'x') {
        const width = escaped === 'u' ? 4 : 2;
        const hex = text.slice(i, i + width);
        if (hex.length !== width || !/^[0-9a-f]+$/i.test(hex)) fail('字符串包含无效的字符转义', position);
        for (let n = 0; n < width; n += 1) take();
        value += String.fromCharCode(parseInt(hex, 16));
      } else if (escaped === '0' && !/[0-9]/.test(text[i] || '')) value += '\0';
      else if (/[0-9]/.test(escaped)) fail('字符串包含无效的数字转义', position);
      else value += Object.hasOwn(simple, escaped) ? simple[escaped] : escaped;
    }
    fail('配置字符串未结束', position);
  }
  function readKey() {
    if (text[i] === '"' || text[i] === "'") return readString().value;
    const match = /^(?:[$_\p{ID_Start}]|\\u[0-9a-fA-F]{4})(?:[$\u200C\u200D\p{ID_Continue}]|\\u[0-9a-fA-F]{4})*/u.exec(text.slice(i));
    if (!match) fail('对象字段名称无效');
    const name = match[0].replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (!/^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u.test(name)) fail('对象字段名称无效');
    for (let n = 0; n < match[0].length; n += 1) take();
    return name;
  }
  function value(depth) {
    skip();
    const position = at();
    if (depth > 64) fail('配置嵌套层数超过检测上限');
    if (text[i] === '"' || text[i] === "'") return readString();
    if (text[i] === '{' || text[i] === '[') {
      const object = take() === '{';
      const close = object ? '}' : ']';
      const children = [];
      const properties = object ? new Map() : null;
      skip();
      while (text[i] !== close) {
        if (i >= text.length) fail('配置结构未结束', position);
        const key = object ? readKey() : children.length;
        if (object) { skip(); if (take() !== ':') fail('字段名称后缺少冒号'); }
        const node = value(depth + 1);
        if (object) properties.set(key, node); // JSON5 object values follow the last occurrence of a key.
        else children.push({ key, node });
        skip();
        if (text[i] === close) break;
        if (take() !== ',') fail('配置项之间缺少逗号');
        skip();
      }
      take();
      return { kind: object ? 'object' : 'array', children: object ? Array.from(properties, ([key, node]) => ({ key, node })) : children, ...position };
    }
    const literal = /^(?:true|false|null|[+-]?(?:Infinity|NaN|0[xX][0-9a-fA-F]+|(?:(?:0|[1-9][0-9]*)(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?))/.exec(text.slice(i));
    if (!literal) fail('配置中存在不支持或无效的值');
    for (let n = 0; n < literal[0].length; n += 1) take();
    return { kind: literal[0] === 'null' ? 'null' : 'literal', ...position };
  }
  const root = value(0);
  skip();
  if (i < text.length) fail('配置末尾存在多余内容');
  if (root.kind !== 'object') fail('build-profile.json5 顶层必须是对象', { line: 1, column: 1 });
  return root;
}

function fieldName(parts, anonymousKeys) {
  return parts.map((part, index) => {
    if (typeof part === 'number') return `[${part}]`;
    if (SAFE_FIELD_NAMES.has(part.toLowerCase())) return (index ? '.' : '') + part;
    if (!anonymousKeys.has(part)) anonymousKeys.set(part, anonymousKeys.size + 1);
    return `[字段${anonymousKeys.get(part)}]`;
  }).join('');
}

function isWindowsAbsolute(value) {
  return /^[a-z]:[\\/]/i.test(value) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(value);
}

/** Results contain field locations and classifications only: no values, private keys, passwords or certificate contents. */
function inspectHarmonyText(text, options = {}) {
  const limits = limitsFor(options);
  const result = { status: 'ok', findings: [], error: null, truncated: false };
  if (typeof text !== 'string') return { ...result, status: 'invalid', error: { message: '配置内容不是文本', line: 1, column: 1 } };
  if (Buffer.byteLength(text, 'utf8') > limits.maxFileBytes) {
    return { ...result, status: 'too-large', error: { message: '配置文件超过检测大小上限', line: null, column: null } };
  }
  let tree;
  try { tree = parseConfig(text); }
  catch (error) {
    if (!(error instanceof ConfigSyntaxError)) throw error;
    return { ...result, status: 'invalid', error: { message: error.message, line: error.line, column: error.column } };
  }
  const anonymousKeys = new Map();
  const add = (node, parts, finding) => {
    if (result.findings.length >= limits.maxFindings) { result.truncated = true; return; }
    result.findings.push({ ...finding, field: fieldName(parts, anonymousKeys), line: node.line, column: node.column });
  };
  function visit(node, parts) {
    const signingIndex = parts.indexOf('signingConfigs');
    const inMaterial = signingIndex >= 0 && parts.indexOf('material', signingIndex + 1) >= 0;
    const key = String(parts[parts.length - 1] || '');
    if (inMaterial && /(?:password|passphrase)$/i.test(key)) {
      const empty = node.kind === 'null' || (node.kind === 'string' && !node.value);
      add(node, parts, { kind: 'signing-password', severity: empty ? 'info' : 'warning', message: empty ? '存在空的签名密码字段；请由本机配置提供。' : '存在签名密码字段；建议由本机配置提供，检测结果不展示其内容。' });
      return;
    }
    if (node.kind === 'string') {
      const value = node.value.trim();
      const signingMaterial = inMaterial && /^(?:certpath|certfile|profile|profilepath|storefile|keystore|keystorepath|certificate|certificatepath)$/i.test(key);
      if (value && isWindowsAbsolute(value)) {
        add(node, parts, { kind: 'windows-absolute-path', severity: 'warning', signingMaterial, message: signingMaterial ? '签名材料使用 Windows 绝对路径；在其他电脑或 VPS 上需使用对应的本机路径。' : '配置使用 Windows 绝对路径；请确认其他同步端的路径是否适用。' });
      } else if (value && signingMaterial) {
        add(node, parts, { kind: 'signing-material-path', severity: 'info', message: '配置引用了签名材料；请单独管理本机签名文件，并确认构建时可访问。' });
      }
    }
    if (node.children) for (const child of node.children) visit(child.node, [...parts, child.key]);
  }
  visit(tree, []);
  return result;
}

function rootError(message) {
  const error = new Error(message);
  error.status = 400;
  error.code = 'HARMONY_ROOT';
  return error;
}

async function checkRoot(root) {
  if (typeof root !== 'string' || !root.trim() || !path.isAbsolute(root)) throw rootError('请选择有效的本地项目绝对路径');
  const absolute = path.resolve(root);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  for (const part of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try { stat = await fsp.lstat(current); }
    catch { throw rootError('无法读取本地项目目录，请检查路径和访问权限'); }
    if (stat.isSymbolicLink()) throw rootError('检测目录及其父目录不能是符号链接');
    if (!stat.isDirectory()) throw rootError('请选择本地项目目录');
  }
  return absolute;
}

async function readConfig(file, limits) {
  let handle;
  const changed = () => ({ status: 'unreadable', findings: [], error: { message: '配置文件无法读取或已发生变化', line: null, column: null }, truncated: true });
  try {
    const directory = path.dirname(file);
    const physical = await fsp.realpath(directory);
    if ((process.platform === 'win32' ? physical.toLowerCase() !== directory.toLowerCase() : physical !== directory)) return changed();
    const before = await fsp.lstat(file);
    if (!before.isFile() || before.isSymbolicLink()) return changed();
    if (before.size > limits.maxFileBytes) return { status: 'too-large', findings: [], error: { message: '配置文件超过检测大小上限', line: null, column: null }, truncated: false };
    // O_NONBLOCK prevents a regular-file-to-FIFO race from blocking before fstat can reject it.
    handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) return changed();
    // A fixed buffer also bounds files which grow between stat and read.
    const buffer = Buffer.alloc(limits.maxFileBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total > limits.maxFileBytes) return { status: 'too-large', findings: [], error: { message: '配置文件超过检测大小上限', line: null, column: null }, truncated: false };
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, total)); }
    catch { return { status: 'invalid', findings: [], error: { message: '配置文件不是有效的 UTF-8 文本', line: null, column: null }, truncated: false }; }
    return inspectHarmonyText(text, limits);
  } catch {
    return changed();
  } finally { if (handle) await handle.close().catch(() => {}); }
}

/** Read only local project metadata. Does not follow links or open any referenced signing material. */
async function scanHarmonyConfig(root, options = {}) {
  const limits = limitsFor(options);
  const absolute = await checkRoot(root);
  const result = { files: [], summary: { scannedFiles: 0, issueCount: 0, skippedEntries: 0, visitedEntries: 0 }, truncated: false, limits, warnings: [] };
  const queue = [{ dir: absolute, depth: 0 }];
  let nextDirectory = 0;
  const started = Date.now();
  const relative = (file) => path.relative(absolute, file).split(path.sep).join('/') || '.';
  const warn = (kind, file, message) => {
    if (result.warnings.length < 50) result.warnings.push({ kind, path: relative(file), message });
  };
  let stop = false;
  while (nextDirectory < queue.length && !stop) {
    const { dir, depth } = queue[nextDirectory++];
    if (Date.now() - started >= limits.maxDurationMs) { result.truncated = true; warn('time-limit', dir, '检测达到时间上限；可进入具体工程后再次检测。'); break; }
    try {
      const stat = await fsp.lstat(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        result.summary.skippedEntries += 1; result.truncated = true;
        warn('directory-changed', dir, '此目录已改变类型或变为链接，未继续检测。');
        continue;
      }
      // Recheck that queued directories have not been redirected outside the chosen root.
      const physical = await fsp.realpath(dir);
      const equal = process.platform === 'win32' ? physical.toLowerCase() === dir.toLowerCase() : physical === dir;
      if (!equal) {
        result.summary.skippedEntries += 1; result.truncated = true;
        warn('directory-changed', dir, '此目录的实际位置已发生变化，未继续检测。');
        continue;
      }
      const handle = await fsp.opendir(dir);
      for await (const entry of handle) {
        if (result.summary.visitedEntries >= limits.maxEntries || Date.now() - started >= limits.maxDurationMs) {
          result.truncated = true; stop = true;
          warn('scan-limit', dir, '检测达到目录项或时间上限；可进入具体工程后再次检测。');
          break;
        }
        result.summary.visitedEntries += 1;
        const file = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) { result.summary.skippedEntries += 1; continue; }
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) { result.summary.skippedEntries += 1; continue; }
          if (depth >= limits.maxDepth) {
            result.summary.skippedEntries += 1; result.truncated = true;
            if (!result.warnings.some((w) => w.kind === 'depth-limit')) warn('depth-limit', dir, '部分子目录超过检测深度；可进入具体工程后再次检测。');
          } else queue.push({ dir: file, depth: depth + 1 });
        } else if (entry.isFile() && entry.name === 'build-profile.json5') {
          if (result.files.length >= limits.maxFiles) { result.truncated = true; stop = true; warn('file-limit', dir, '检测达到配置文件数量上限；可进入具体工程后再次检测。'); break; }
          const inspected = await readConfig(file, limits);
          if (inspected) {
            result.files.push({ path: relative(file), ...inspected });
            result.truncated ||= inspected.truncated;
          } else result.summary.skippedEntries += 1;
        }
      }
    } catch {
      result.summary.skippedEntries += 1;
      result.truncated = true;
      warn('directory-unreadable', dir, '此目录无法读取或已发生变化，未继续检测。');
    }
  }
  result.files.sort((a, b) => a.path.localeCompare(b.path));
  result.summary.scannedFiles = result.files.length;
  result.summary.issueCount = result.files.reduce((count, file) => count + file.findings.length + (file.status === 'ok' ? 0 : 1), 0);
  return result;
}

module.exports = { inspectHarmonyText, scanHarmonyConfig, DEFAULT_LIMITS };
