/* Shared by the browser and Node. No filesystem access or runtime dependencies. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.IgnoreRules = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const IGNORE_PRESETS = ['node_modules', 'oh_modules', '.idea', '.vscode', 'target', 'build', 'dist', 'out', '__pycache__', '.venv', '*.log', '.DS_Store', '.gradle', 'logs', 'tmp'];
  // Leaf patterns already match at any depth. Keep shared tool configuration in sync.
  const IGNORE_TEMPLATES = [
    {
      id: 'android', name: 'Android',
      desc: 'Android Studio / Gradle：构建产物、Gradle 和 Kotlin 缓存、IDE 配置、原生编译缓存，以及记录本机 SDK 路径的 local.properties',
      rules: ['build', '.gradle', '.kotlin', '.idea', '*.iml', 'local.properties', '.externalNativeBuild', '.cxx', 'captures', '.DS_Store'],
    },
    {
      id: 'harmony', name: 'HarmonyOS',
      desc: 'DevEco Studio / hvigor：ohpm 依赖、构建产物、各层级缓存、测试与分析输出、自动生成的 BuildProfile.ets，以及本机 local.properties；保留共享的 .clang-format 和 .clang-tidy',
      rules: ['oh_modules', 'node_modules', 'build', '.hvigor', '.idea', 'local.properties', '.cxx', '.preview', '.test', '.appanalyzer', '.cache', 'BuildProfile.ets'],
      optionalRules: ['.clangd'],
    },
    {
      id: 'ios', name: 'iOS',
      desc: 'Xcode / CocoaPods / SwiftPM：构建产物、DerivedData、个人 Xcode 状态和 Pods 依赖',
      rules: ['build', 'DerivedData', 'xcuserdata', '*.xcuserstate', 'Pods', '.build', '.DS_Store'],
    },
    {
      id: 'flutter', name: 'Flutter',
      desc: 'Flutter / Dart：构建产物、.dart_tool、插件清单，以及 Android、iOS 子工程的依赖和本机配置',
      rules: ['build', '.dart_tool', '.flutter-plugins', '.flutter-plugins-dependencies', '.pub-cache', '.gradle', '.idea', '*.iml', 'local.properties', 'Pods', '.DS_Store'],
    },
    {
      id: 'node', name: '前端 / Node.js',
      desc: 'npm / pnpm / Vite / Next.js 等：依赖、打包产物、框架缓存、测试覆盖率和日志',
      rules: ['node_modules', 'dist', '.next', '.nuxt', '.turbo', '.cache', '.parcel-cache', 'coverage', '*.log'],
    },
    {
      id: 'java', name: 'Java',
      desc: 'Maven / Gradle / IntelliJ IDEA：编译输出、Gradle 缓存、IDE 配置、class 文件和运行日志',
      rules: ['target', 'build', '.gradle', 'out', '.idea', '*.iml', '*.class', 'logs'],
    },
    {
      id: 'python', name: 'Python',
      desc: 'Python：字节码缓存、虚拟环境、测试和类型检查缓存、打包元数据',
      rules: ['__pycache__', '*.pyc', '.venv', 'venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '*.egg-info', '.ipynb_checkpoints'],
    },
  ];
  const IGNORE_OPTIONAL_RULES = [{
    id: 'harmony-clangd', templateId: 'harmony', rule: '.clangd', name: '本机 clangd 配置',
    desc: '仅在 .clangd 由本机工具生成、包含本机路径时启用；匹配每个子工程。手写的共享 .clangd 配置应参与同步。',
  }];
  const VCS_DIRECTORIES = ['.git', '.svn', '.hg', '.bzr', '_darcs'];
  const GIT_ATTRIBUTES = ['* text=auto eol=lf', '*.bat text eol=crlf', '*.cmd text eol=crlf'];
  // A Git fast-forward creates a different index and reflog on each machine.
  const GIT_LOCAL_RULES = [
    '/.git/index', '/.git/logs', '/.git/COMMIT_EDITMSG', '/.git/ORIG_HEAD',
    '/.git/FETCH_HEAD', '/.git/refs/remotes', '/.git/refs/stash', '/.git/config', '/.git/hooks', '/.git/**/*.lock',
  ];

  class IgnoreRuleError extends Error {
    constructor(message, code, line) {
      super(line ? `第 ${line} 行：${message}` : message);
      this.name = 'IgnoreRuleError';
      this.code = code;
      this.line = line || null;
      this.status = 400;
    }
  }

  // This only tokenizes pasted text; it never evaluates shell substitutions.
  // A backslash is retained unless it quotes a quote/space, so glob escapes survive.
  function commandTokens(text) {
    const tokens = [];
    let value = '', quote = '', active = false, quoted = false, line = 1, startLine = 1;
    const emit = () => {
      if (active) tokens.push({ value, quoted, line: startLine });
      value = ''; active = false; quoted = false;
    };
    for (let i = 0; i < text.length; i++) {
      const c = text[i], next = text[i + 1];
      if (quote) {
        if (c === quote) {
          if (quote === "'" && next === "'") { value += "'"; i++; }
          else quote = '';
        } else if (quote === '"' && c === '\\' && next === '"') { value += '"'; i++; }
        else if (quote === '"' && c === '`' && next === '"') { value += '"'; i++; }
        else value += c;
        if (c === '\n') line++;
        continue;
      }
      if ((c === '\\' || c === '`' || c === '^') && (next === '\n' || (next === '\r' && text[i + 2] === '\n'))) {
        i += next === '\r' ? 2 : 1; line++; continue;
      }
      if (/\s/.test(c)) { emit(); if (c === '\n') line++; continue; }
      if (c === '#' && !active) {
        while (i < text.length && text[i] !== '\n') i++;
        line++; continue;
      }
      if (!active) { active = true; startLine = line; }
      if (c === '"' || c === "'") { quote = c; quoted = true; }
      else if (c === '\\' && (next === '"' || next === "'" || (next && /\s/.test(next)))) { value += next; i++; }
      else value += c;
    }
    if (quote) throw new IgnoreRuleError('引号未闭合，请检查粘贴的规则或命令', 'IGNORE_QUOTE', startLine);
    emit();
    return tokens;
  }

  function checkRule(value, line, quoted = false) {
    const rule = quoted ? value : value.trim();
    if (!rule) throw new IgnoreRuleError('忽略参数不能为空', 'IGNORE_EMPTY', line);
    if (rule.includes(',')) throw new IgnoreRuleError('规则含有逗号；面板不会将它静默拆分。请将多个规则分别换行，含逗号的文件名暂不支持', 'IGNORE_COMMA', line);
    if (/[\0\r\n]/.test(rule)) throw new IgnoreRuleError('单条规则不能包含换行或空字符', 'IGNORE_CONTROL', line);
    return rule;
  }

  function flagRules(tokens, strict = false) {
    const rules = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i], v = t.value;
      if (v === '--') break;
      if (v === '--ignore' || v === '-i') {
        const next = tokens[++i];
        if (!next || (!next.quoted && next.value.startsWith('-'))) throw new IgnoreRuleError(`${v} 后缺少规则`, 'IGNORE_MISSING_VALUE', t.line);
        rules.push(checkRule(next.value, t.line, next.quoted));
      } else if (v.startsWith('--ignore=')) rules.push(checkRule(v.slice(9), t.line, t.quoted));
      else if (v.startsWith('-i=')) rules.push(checkRule(v.slice(3), t.line, t.quoted));
      else if (v.startsWith('-i') && !v.startsWith('--')) rules.push(checkRule(v.slice(2), t.line, t.quoted));
      else if (strict) throw new IgnoreRuleError('忽略参数列表含无法识别的内容；请使用完整命令，或改为每行一条规则', 'IGNORE_COMMAND', t.line);
    }
    return rules;
  }

  /** One rule per line, full-line # comments, or a pasted mutagen command/flag list.
   * Internal spaces and duplicate rules are significant and are preserved.
   * Inline # in an unquoted rule is literal, as in a gitignore file.
   */
  function parseIgnoreRules(input) {
    const text = String(input == null ? '' : input).replace(/^\uFEFF/, '');
    const first = text.split(/\r?\n/).map((s) => s.trim()).find((s) => s && !s.startsWith('#')) || '';
    // Quoted executables must use the same closing quote. In particular, a
    // single quoted literal containing "mutagen" must not become a command.
    const command = /^(?:&\s+)?(?:"(?:[^"\r\n]*[/\\])?mutagen(?:\.exe)?"|'(?:[^'\r\n]*[/\\])?mutagen(?:\.exe)?'|(?:[^\s"']*[/\\])?mutagen(?:\.exe)?)\s+sync\s+create(?:\s|$)/i.test(first);
    const flagsOnly = /^(?:--ignore(?:[=\s]|$)|-i(?:[="'\s]|$))/.test(first);
    if (command || flagsOnly) return flagRules(commandTokens(text), !command);
    const rules = [];
    for (const [index, raw] of text.split(/\r?\n/).entries()) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      if (/^(?:--ignore(?:[=\s]|$)|-i(?:[="'\s]|$))/.test(line)) {
        rules.push(...flagRules(commandTokens(line), true));
      } else if (/^["']/.test(line)) {
        const ts = commandTokens(line);
        if (ts.length !== 1) throw new IgnoreRuleError('带引号的规则请单独占一行', 'IGNORE_QUOTE', index + 1);
        rules.push(checkRule(ts[0].value, index + 1, true));
      } else rules.push(checkRule(line, index + 1));
    }
    return rules;
  }

  /** Preserve exact rule text when it could be mistaken for a comment, command,
   * or quoting syntax. Single quoted literals preserve backslashes; doubled
   * apostrophes round-trip through commandTokens without shell evaluation.
   */
  const formatIgnoreRules = (rules) => rules.map((rule) => {
    try {
      const parsed = parseIgnoreRules(rule);
      if (parsed.length === 1 && parsed[0] === rule) return rule;
    } catch { /* Quote text that the list parser would otherwise reject. */ }
    return "'" + rule.replace(/'/g, "''") + "'";
  }).join('\n');
  const templateOn = (template, rules) => {
    const t = typeof template === 'string' ? IGNORE_TEMPLATES.find((x) => x.id === template) : template;
    return !!t && t.rules.every((rule) => rules.includes(rule));
  };

  /** Candidate membership only. A matching template never proves actual provenance. */
  function ruleSources(rule) {
    const candidates = IGNORE_TEMPLATES.filter((t) => t.rules.includes(rule)).map((t) => ({ type: 'template', id: t.id, name: t.name }));
    for (const option of IGNORE_OPTIONAL_RULES) if (option.rule === rule) candidates.push({ type: 'optional', id: option.id, name: option.name });
    if (IGNORE_PRESETS.includes(rule)) candidates.push({ type: 'preset', id: rule, name: '常用规则' });
    return candidates;
  }

  function diffRules(before, after) {
    const count = (rules) => {
      const counts = new Map();
      for (const rule of rules) counts.set(rule, (counts.get(rule) || 0) + 1);
      return counts;
    };
    const subtract = (a, b) => {
      const remaining = count(b), out = [], shared = [];
      for (const rule of a) {
        if (remaining.get(rule)) { remaining.set(rule, remaining.get(rule) - 1); shared.push(rule); }
        else out.push(rule);
      }
      return { out, shared };
    };
    const left = subtract(before, after), right = subtract(after, before);
    return {
      added: right.out, removed: left.out,
      reordered: left.shared.some((r, i) => r !== right.shared[i]),
      changed: before.length !== after.length || before.some((r, i) => r !== after[i]),
    };
  }

  // Semantics checked against Mutagen v0.18.1 (the version used in README):
  // https://github.com/mutagen-io/mutagen/blob/v0.18.1/pkg/synchronization/core/ignore/mutagen/ignore.go
  // https://github.com/mutagen-io/mutagen/blob/v0.18.1/pkg/synchronization/core/ignore/ignore_vcs.go
  // Glob grammar: https://github.com/bmatcuk/doublestar/tree/v4.7.1#patterns
  // This is a conservative preview, not a second synchronization engine. Unsupported
  // syntax returns unknown, and ignored parents stop traversal before child negations.
  function cleanPattern(path) {
    const absolute = path.startsWith('/'), trailing = path.length > 1 && path.endsWith('/'), pieces = [];
    for (const piece of path.split('/')) {
      if (!piece || piece === '.') continue;
      if (piece === '..') {
        if (pieces.length && pieces[pieces.length - 1] !== '..') pieces.pop();
        else if (!absolute) pieces.push(piece);
      } else pieces.push(piece);
    }
    return (absolute ? `/${pieces.join('/')}` : (pieces.join('/') || '.')) + (trailing ? '/' : '');
  }

  function compileComponent(component) {
    if (component === '**') return { recursive: true };
    const chars = Array.from(component), tokens = [];
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i];
      if (c === '*' && chars[i + 1] === '*' && chars[i + 2] === '*') throw new Error('三个以上连续星号暂不支持预览');
      if (c === '*') {
        if (!tokens.length || tokens[tokens.length - 1].type !== '*') tokens.push({ type: '*' });
      } else if (c === '?') tokens.push({ type: '?' });
      else if (c === '{' || c === '}') throw new Error('花括号扩展暂不支持预览');
      else if (c === '\\') {
        if (++i >= chars.length) throw new Error('反斜线转义不完整');
        tokens.push({ type: 'literal', value: chars[i] });
      } else if (c === '[') {
        let j = i + 1, negate = false;
        if (chars[j] === '!' || chars[j] === '^') { negate = true; j++; }
        const values = [];
        for (; j < chars.length && chars[j] !== ']'; j++) {
          let escaped = false;
          if (chars[j] === '\\') { escaped = true; j++; if (j >= chars.length) throw new Error('字符组转义不完整'); }
          values.push({ char: chars[j], escaped });
        }
        if (j >= chars.length || !values.length) throw new Error('字符组未闭合或为空');
        const ranges = [];
        for (let k = 0; k < values.length; k++) {
          const start = values[k].char.codePointAt(0);
          if (k + 2 < values.length && values[k + 1].char === '-' && !values[k + 1].escaped) {
            const end = values[k + 2].char.codePointAt(0);
            if (end < start) throw new Error('倒序字符范围暂不支持预览');
            ranges.push([start, end]); k += 2;
          } else ranges.push([start, start]);
        }
        tokens.push({ type: 'class', negate, ranges }); i = j;
      } else tokens.push({ type: 'literal', value: c });
    }
    return { tokens };
  }

  function compileRule(rule, index, source) {
    if (typeof rule !== 'string' || !rule || /[\0\r\n,]/.test(rule)) throw new Error('规则为空或包含不支持的字符');
    if (rule.length > 2048) throw new Error('规则过长，无法安全预览');
    const negated = rule[0] === '!';
    let pattern = negated ? rule.slice(1) : rule;
    if (!pattern) throw new Error('否定规则不能为空');
    pattern = cleanPattern(pattern);
    if (pattern === '/' || pattern === '//') throw new Error('不能忽略同步根目录');
    const absolute = pattern.startsWith('/');
    if (absolute) pattern = pattern.slice(1);
    const directoryOnly = pattern.endsWith('/');
    if (directoryOnly) pattern = pattern.slice(0, -1);
    // Separators inside character classes or escaped separators require a full
    // doublestar parser. Never silently treat those as ordinary path components.
    if (/\\\//.test(pattern) || /\[[^\]]*\//.test(pattern)) throw new Error('带转义或字符组的路径分隔符暂不支持预览');
    const components = pattern.split('/').map(compileComponent), tokens = [];
    components.forEach((component, i) => {
      if (component.recursive) tokens.push({ type: i === components.length - 1 ? '**' : '**/' });
      else {
        tokens.push(...component.tokens);
        if (i < components.length - 1) tokens.push({ type: 'literal', value: '/' });
      }
    });
    const literal = tokens.every((token) => token.type === 'literal') ? tokens.map((token) => token.value).join('') : null;
    return { rule, ruleIndex: index, source: source || 'unknown', negated, directoryOnly, matchLeaf: !absolute && !pattern.includes('/'), tokens, literal };
  }

  // Dynamic programming avoids exponential regexp backtracking. Classes are
  // evaluated on the whole path because doublestar v4.7.1 can match a slash with
  // a negated class. Treating every class as a basename-only matcher is unsafe.
  function matchPattern(pattern, name, budget) {
    if (pattern.literal != null) return pattern.literal === name;
    const chars = Array.from(name), tokens = pattern.tokens;
    budget.remaining -= tokens.length * (chars.length + 1);
    if (budget.remaining < 0) throw new Error('规则与路径组合过于复杂，已停止预览；请减少规则或缩短查询路径');
    let states = new Uint8Array(chars.length + 1); states[0] = 1;
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      const next = new Uint8Array(chars.length + 1);
      if (token.type === '*') {
        for (let j = 0; j <= chars.length; j++) if (states[j] || (j > 0 && next[j - 1] && chars[j - 1] !== '/')) next[j] = 1;
      } else if (token.type === '**' || token.type === '**/') {
        let reachable = false;
        for (let j = 0; j <= chars.length; j++) {
          reachable = reachable || !!states[j];
          if (states[j] || (reachable && (token.type === '**' || (j > 0 && chars[j - 1] === '/')))) next[j] = 1;
        }
      } else {
        // Upstream permits the exact trailing suffix /** to match zero bytes,
        // including its slash. It does not do so for a suffix such as /**/**.
        if (token.type === 'literal' && token.value === '/' && index === tokens.length - 2 && tokens[index + 1].type === '**') next[chars.length] = states[chars.length];
        for (let j = 0; j < chars.length; j++) {
          if (!states[j]) continue;
          const code = chars[j].codePointAt(0);
          const matched = (token.type === '?' && chars[j] !== '/') || (token.type === 'literal' && token.value === chars[j]) ||
            (token.type === 'class' && token.ranges.some(([a, b]) => code >= a && code <= b) !== token.negate);
          if (matched) next[j + 1] = 1;
        }
      }
      states = next;
    }
    return !!states[chars.length];
  }

  function incompleteConfiguration(options) {
    const reasons = Array.isArray(options.incompleteReasons) ? options.incompleteReasons.slice() : [];
    if (options.complete === false && !reasons.length) reasons.push('尚未取得完整的生效规则；全局配置可能改变结果');
    if (options.extraArgs) {
      try {
        const tokens = commandTokens(String(options.extraArgs)).map((t) => t.value);
        if (tokens.some((t) => /^--(?:ignore(?:[=-]|$)|no-ignore-vcs(?:=|$)|configuration-file(?:=|$))/.test(t) || /^-c/.test(t) || /^-i/.test(t))) {
          reasons.push('额外参数包含忽略设置或配置文件，请以创建后的实际会话配置为准');
        }
      } catch (error) { reasons.push(error.message); }
    }
    return reasons;
  }

  /** status=sync means only "not excluded by these ignore rules". It does not
   * guarantee transfer, file existence, permission, symlink or filesystem support.
   * sources is provenance metadata parallel to rules; missing entries are unknown.
   */
  function explainPath(input, options = {}) {
    const result = {
      path: String(input == null ? '' : input), status: 'unknown', ignored: null,
      rule: null, ruleIndex: null, source: null, matches: [], blockedByParent: null,
      reason: '', warnings: [], unsupported: [], incomplete: false,
    };
    const fail = (reason) => { result.reason = reason; return result; };
    const syntax = options.syntax == null || options.syntax === '' ? 'mutagen' : options.syntax;
    if (syntax !== 'mutagen') return fail(`暂不支持 ${syntax} 忽略语法的预览，无法确定是否同步`);
    const incomplete = incompleteConfiguration(options);
    if (incomplete.length) {
      result.incomplete = true; result.warnings.push(...incomplete);
      return fail('配置尚不完整，无法确定是否同步');
    }
    let path = result.path;
    if (!path || /[\0\r\n]/.test(path) || path.length > 4096) return fail('请填写有效且不超过 4096 字符的相对路径');
    if (/^(?:[A-Za-z]:|[/\\])/.test(path)) return fail('请填写相对于同步根目录的路径，不要输入绝对路径');
    if (path.includes('\\')) {
      if (options.pathStyle === 'posix') return fail('含反斜线的 POSIX 文件名暂不支持预览');
      path = path.replace(/\\/g, '/');
      result.warnings.push('查询路径中的反斜线已按 Windows 路径分隔符处理；规则仍使用 /');
    }
    if (path.split('/').includes('..')) return fail('查询路径不能包含 ..');
    const directoryKnown = typeof options.isDirectory === 'boolean' || path.endsWith('/');
    const directory = typeof options.isDirectory === 'boolean' ? options.isDirectory : path.endsWith('/');
    path = path.split('/').filter((part) => part && part !== '.').join('/');
    result.path = path;
    if (!path) return fail('请填写同步根目录内的文件或目录路径');
    const rules = options.rules || [], sources = Array.isArray(options.sources) ? options.sources : [];
    if (!Array.isArray(rules) || rules.length > 1000) return fail('规则列表无效或超过预览上限（1000 条）');
    const compiled = [];
    rules.forEach((rule, index) => {
      try { compiled.push(compileRule(rule, index, sources[index])); }
      catch (error) { result.unsupported.push({ rule, ruleIndex: index, reason: error.message }); }
    });
    if (result.unsupported.length) {
      result.warnings.push(...result.unsupported.map((x) => `第 ${x.ruleIndex + 1} 条 ${String(x.rule)}：${x.reason}`));
      return fail('存在无效或尚未支持的规则，无法确定是否同步');
    }
    const parts = path.split('/'), budget = { remaining: 2000000 };
    for (let depth = 1; depth <= parts.length; depth++) {
      const currentParts = parts.slice(0, depth), current = currentParts.join('/');
      const isDirectory = depth < parts.length || directory;
      if (depth === parts.length && !directoryKnown && options.ignoreVcs && VCS_DIRECTORIES.includes(currentParts[depth - 1])) {
        return fail('此路径可能是版本库目录；请指定文件或目录，或在目录路径末尾加 /');
      }
      if (options.ignoreVcs && isDirectory && VCS_DIRECTORIES.includes(currentParts[depth - 1])) {
        const match = { path: current, rule: currentParts[depth - 1], ruleIndex: null, source: 'vcs', negated: false };
        result.matches.push(match);
        Object.assign(result, { status: 'ignored', ignored: true, rule: match.rule, source: 'vcs', blockedByParent: depth < parts.length ? current : null });
        result.reason = `版本库目录 ${current} 被“忽略版本库目录”排除；普通否定规则不能覆盖此开关`;
        return result;
      }
      let last = null;
      for (const entry of compiled) {
        if (entry.directoryOnly && !isDirectory && directoryKnown) continue;
        let matched;
        try { matched = matchPattern(entry, current, budget) || (entry.matchLeaf && matchPattern(entry, currentParts[depth - 1], budget)); }
        catch (error) { result.warnings.push(error.message); return fail(error.message); }
        if (!matched) continue;
        if (entry.directoryOnly && !isDirectory) return fail(`规则 ${entry.rule} 只适用于目录；请指定文件或目录，或在目录路径末尾加 /`);
        const match = { path: current, rule: entry.rule, ruleIndex: entry.ruleIndex, source: entry.source, negated: entry.negated };
        result.matches.push(match); last = match;
      }
      if (last && !last.negated) {
        Object.assign(result, { status: 'ignored', ignored: true, rule: last.rule, ruleIndex: last.ruleIndex, source: last.source, blockedByParent: depth < parts.length ? current : null });
        result.reason = depth < parts.length ? `父目录 ${current} 已被规则 ${last.rule} 忽略，Mutagen 不再遍历，子路径否定规则不能恢复它` : `命中忽略规则 ${last.rule}`;
        return result;
      }
      if (depth === parts.length && last) Object.assign(result, { rule: last.rule, ruleIndex: last.ruleIndex, source: last.source });
    }
    result.status = 'sync'; result.ignored = false;
    result.reason = result.rule ? `否定规则 ${result.rule} 使该路径不被忽略` : '未被当前规则排除（仅判断忽略规则）';
    return result;
  }

  return {
    IGNORE_PRESETS, IGNORE_TEMPLATES, IGNORE_OPTIONAL_RULES, VCS_DIRECTORIES, GIT_LOCAL_RULES, GIT_ATTRIBUTES,
    IgnoreRuleError, parseIgnoreRules, formatIgnoreRules, templateOn, ruleSources, diffRules, explainPath,
  };
}));
