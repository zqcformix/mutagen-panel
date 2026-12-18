'use strict';

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./ignore-rules'));
  else root.SyncDiagnostics = factory(root.IgnoreRules);
})(typeof globalThis === 'object' ? globalThis : this, function (rulesApi) {
  function remapSources(before, sources, after) {
    const queues = new Map();
    before.forEach(function (rule, index) {
      if (!queues.has(rule)) queues.set(rule, []);
      queues.get(rule).push(sources[index] || 'unknown');
    });
    return after.map(function (rule) { return queues.get(rule)?.shift() || 'manual'; });
  }

  /** An explicit, reviewable migration; existing sessions never change just because templates do. */
  function planTemplateUpdate(rules, sources, template, options = {}) {
    const next = [];
    const origins = [];
    rules.forEach(function (rule, index) {
      let pattern = rule;
      if (template.id === 'harmony' && sources[index] !== 'manual') {
        if (['/.clang-format', '/.clang-tidy', '/.clangd'].includes(rule)) return;
        if (rule === '/.cache') pattern = '.cache';
        if (rule === '.clangd' && !options.localClangd && ['preset', 'template:harmony'].includes(sources[index])) return;
      }
      next.push(pattern);
      origins.push(pattern === rule ? (sources[index] || 'unknown') : 'template:' + template.id);
    });
    const additions = template.rules.concat(template.id === 'harmony' && options.localClangd ? ['.clangd'] : []);
    additions.forEach(function (rule) {
      if (rules.some(function (existing, index) { return existing === '/' + rule && sources[index] === 'manual'; })) return;
      if (!next.includes(rule)) {
        next.push(rule);
        origins.push(rule === '.clangd' ? 'preset' : 'template:' + template.id);
      }
    });
    return { rules: next, sources: origins, diff: rulesApi.diffRules(rules, next) };
  }

  function sourceLabel(source) {
    if (source === 'manual') return '手动添加';
    if (source === 'preset') return '可选 / 常用规则';
    if (source === 'global') return '全局 / 配置文件';
    if (source === 'vcs') return '忽略版本库开关';
    const template = rulesApi.IGNORE_TEMPLATES.find(function (item) { return source === 'template:' + item.id; });
    return template ? template.name + ' 模板' : '来源未记录';
  }

  function create(ui) {
    const { openLayer, modalHead, icon, esc, api, toast } = ui;
    const codeList = function (values) {
      return values.length ? values.map(function (value) { return '<code class="badge mono">' + esc(value) + '</code>'; }).join(' ') : '<span class="muted">无</span>';
    };
    const diffHtml = function (before, after) {
      const diff = rulesApi.diffRules(before, after);
      return '<dl class="diag-diff"><dt>新增规则</dt><dd>' + codeList(diff.added) + '</dd><dt>移除规则</dt><dd>' + codeList(diff.removed) + '</dd></dl>'
        + (diff.reordered ? '<p class="help">规则顺序发生变化；后面的规则可能覆盖前面的匹配结果。</p>' : '');
    };

    function openImport({ text, onApply }) {
      openLayer({
        size: 'lg',
        html: modalHead('导入忽略规则', '每行一条，路径中的空格会完整保留。也可粘贴包含 --ignore 参数的命令。', 'filter')
          + '<div class="modal-body"><label class="field">待导入内容<textarea class="input mono diag-text" data-d="text" spellcheck="false"></textarea></label>'
          + '<div data-d="preview" class="diag-preview" aria-live="polite"></div></div>'
          + '<div class="modal-foot"><span class="note">规则顺序及重复项会保留</span><button class="btn" data-close>取消</button><button class="btn btn-primary" data-d="apply">追加规则</button></div>',
        mount(panel, layer) {
          const q = function (name) { return panel.querySelector('[data-d="' + name + '"]'); };
          let parsed = [];
          q('text').value = text || '';
          function render() {
            try {
              parsed = rulesApi.parseIgnoreRules(q('text').value);
              q('preview').innerHTML = '<p class="help">解析出 ' + parsed.length + ' 条规则：</p><ol class="diag-rule-preview">' + parsed.map(function (rule) { return '<li><code>' + esc(rule) + '</code></li>'; }).join('') + '</ol>';
              q('apply').disabled = parsed.length === 0;
            } catch (error) {
              parsed = [];
              q('preview').innerHTML = '<div class="form-error">' + esc(error.message) + '</div>';
              q('apply').disabled = true;
            }
          }
          q('text').addEventListener('input', render);
          q('apply').addEventListener('click', function () { if (parsed.length) { onApply(parsed); layer.close(); } });
          render();
        },
      });
    }

    function openIgnores({ session, draft, sources = [], onApply }) {
      let alive = true;
      let actual = session?._panel?.effectiveIgnores || null;
      let actualError = '';
      let actualFresh = false;
      const original = (draft?.ignores || session?._panel?.spec?.ignores || []).slice();
      let workRules = original.slice();
      let workSources = sources.slice();
      const canEdit = !!draft && typeof onApply === 'function';
      openLayer({
        size: 'lg',
        onClose() { alive = false; },
        html: modalHead('忽略规则检查', session ? esc(session._panel.title) : '检查编辑中的规则', 'filter')
          + '<div class="modal-body">'
          + '<div class="form-grid"><label class="field">相对同步根目录的路径<input class="input mono" data-d="path" placeholder="MyApp/entry/build/output.hap" spellcheck="false"></label>'
          + '<label class="field">路径类型<select class="input" data-d="type"><option value="file">文件</option><option value="directory">目录</option></select></label></div>'
          + '<p class="help">结果仅说明是否被忽略。文件存在性、连接、权限和冲突仍需查看会话状态。</p>'
          + '<div data-d="results" class="diag-results" aria-live="polite"></div>'
          + (session ? '<div class="diag-inline"><span data-d="actual-state" class="help"></span><button class="btn btn-xs" data-d="reload">刷新生效规则</button></div>' : '')
          + (canEdit ? '<details class="diag-section"><summary>编辑规则与查看变更</summary><p class="help">每行一条；可调整顺序。带 ! 的例外规则保留原顺序。</p>'
            + '<textarea class="input mono diag-text" data-d="editor" spellcheck="false"></textarea><button class="btn btn-sm" data-d="use-text">预览文本修改</button><div data-d="edit-error"></div>'
            + '<div data-d="diff"></div></details>'
            + '<details class="diag-section"><summary>对比与更新项目模板</summary><div class="diag-inline"><select class="input" data-d="template">'
            + rulesApi.IGNORE_TEMPLATES.map(function (item) { return '<option value="' + esc(item.id) + '">' + esc(item.name) + '</option>'; }).join('')
            + '</select><label class="check" data-d="clangd-label"><input type="checkbox" data-d="clangd">忽略本机生成的 .clangd</label></div>'
            + '<p class="help" data-d="template-note"></p><div data-d="template-diff"></div><button class="btn btn-sm" data-d="template-apply">采用以上模板变更</button></details>' : '')
          + '<details class="diag-section" open><summary>' + (canEdit ? '草稿规则及来源' : '当前会话生效规则及来源') + '</summary><div data-d="rules"></div></details>'
          + '<p class="help">新建 / 重建会话时会重新读取 Mutagen 全局配置。旧会话的配置不会随模板自动更新。</p></div>'
          + '<div class="modal-foot"><span class="note">' + (canEdit ? '应用后仍需在编辑窗口保存会话' : '这里只读取配置') + '</span><button class="btn" data-close>关闭</button>'
          + (canEdit ? '<button class="btn btn-primary" data-d="apply">应用到编辑草稿</button>' : '') + '</div>',
        mount(panel, layer) {
          const q = function (name) { return panel.querySelector('[data-d="' + name + '"]'); };
          function resultHtml(label, result) {
            const state = result.status === 'ignored' ? '被忽略' : result.status === 'sync' ? '规则未排除' : '暂不能确定';
            const reasons = [result.reason].concat(result.warnings || []).filter(Boolean);
            const matches = result.matches || [];
            return '<section class="diag-result"><strong>' + esc(label) + '</strong><span class="pill ' + (result.status === 'unknown' ? 'pill-warn' : 'pill-ok') + '">' + state + '</span>'
              + (result.rule ? '<p>命中 <code>' + esc(result.rule) + '</code> · ' + esc(sourceLabel(result.source)) + '</p>' : '')
              + reasons.map(function (reason) { return '<p class="help">' + esc(reason) + '</p>'; }).join('')
              + (matches.length > 1 ? '<details><summary>匹配过程（' + matches.length + '）</summary><ol class="diag-rule-preview">' + matches.map(function (match) {
                return '<li><code>' + esc(match.rule || match.pattern || '') + '</code> · ' + esc(sourceLabel(match.source)) + '</li>';
              }).join('') + '</ol></details>' : '') + '</section>';
          }
          function render() {
            if (!alive) return;
            const input = q('path').value.trim();
            const kind = q('type').value === 'directory';
            let results = '';
            if (input && actual) results += resultHtml(actualFresh ? '当前会话生效规则' : '上次读取的会话规则', rulesApi.explainPath(input, { rules: actual.rules, sources: actual.sources, ignoreVcs: actual.ignoreVcs, syntax: actual.syntax, isDirectory: kind }));
            if (input && canEdit) {
              const globals = actual ? actual.rules.filter(function (_, index) { return actual.sources[index] === 'global'; }) : [];
              const incompleteReasons = [];
              if (!actualFresh) incompleteReasons.push(session ? '尚未成功读取当前会话配置' : '新会话的全局配置尚未读取');
              if (actual && !actual.configSeparated) incompleteReasons.push('无法从生效规则中可靠分离全局配置与本会话规则');
              results += resultHtml('编辑草稿中的规则', rulesApi.explainPath(input, {
                rules: globals.concat(workRules), sources: globals.map(function () { return 'global'; }).concat(workSources),
                ignoreVcs: !!draft.ignoreVcs, isDirectory: kind, extraArgs: draft.extraArgs || '',
                syntax: actual?.syntax || 'mutagen', complete: !incompleteReasons.length, incompleteReasons,
              }));
              if (!session) results += '<p class="help">此预览只包含编辑草稿，尚未包含创建时读取的全局配置。</p>';
              else if (globals.length) results += '<p class="help">草稿预览沿用当前会话已读取的全局规则；全局文件后来发生的修改会在重建时生效。</p>';
            }
            q('results').innerHTML = input ? (results || '<p class="help">尚未读取到会话生效规则。</p>') : '<p class="help">输入路径，查看命中规则及原因。</p>';
            if (session) q('actual-state').textContent = actualError || (actualFresh ? '已从 Mutagen 读取 · ' + new Date(actual.capturedAt).toLocaleTimeString('zh-CN') : '正在读取会话生效规则…');
            const list = canEdit ? workRules : (actual?.rules || []);
            const origins = canEdit ? workSources : (actual?.sources || []);
            q('rules').innerHTML = list.length ? '<ol class="diag-rule-list">' + list.map(function (rule, index) {
              return '<li><code>' + esc(rule) + '</code><span>' + esc(sourceLabel(origins[index])) + '</span></li>';
            }).join('') + '</ol>' : '<p class="help">没有忽略规则</p>';
            if (canEdit) {
              q('diff').innerHTML = diffHtml(original, workRules);
              templatePreview();
            }
          }
          function templatePreview() {
            let edited;
            try {
              const rules = rulesApi.parseIgnoreRules(q('editor').value);
              edited = { rules, sources: remapSources(workRules, workSources, rules) };
              q('edit-error').textContent = '';
            } catch (error) {
              q('edit-error').textContent = error.message;
              q('template-diff').textContent = '请先修正规则文本。';
              q('template-apply').disabled = true;
              return;
            }
            const template = rulesApi.IGNORE_TEMPLATES.find(function (item) { return item.id === q('template').value; });
            const harmony = template.id === 'harmony';
            q('clangd-label').classList.toggle('hidden', !harmony);
            q('template-note').textContent = harmony
              ? '将旧模板或来源未记录的 /.cache 改为各层级 .cache，移除 /.clang-format、/.clang-tidy。明确手动添加的规则保留原范围；本机 .clangd 选项只调整模板 / 可选规则。请核对下方变更。'
              : template.desc;
            const plan = planTemplateUpdate(edited.rules, edited.sources, template, { localClangd: q('clangd').checked });
            q('template-diff').innerHTML = diffHtml(edited.rules, plan.rules);
            q('template-apply').disabled = !plan.diff.changed;
          }
          if (canEdit) {
            q('editor').value = rulesApi.formatIgnoreRules(workRules);
            q('editor').addEventListener('input', templatePreview);
            q('template').value = workRules.some(function (rule) { return ['oh_modules', '.hvigor'].includes(rule); }) ? 'harmony' : rulesApi.IGNORE_TEMPLATES[0].id;
            q('clangd').checked = workRules.includes('/.clangd') || workRules.includes('.clangd');
            q('use-text').addEventListener('click', function () {
              try {
                const next = rulesApi.parseIgnoreRules(q('editor').value);
                workSources = remapSources(workRules, workSources, next);
                workRules = next;
                q('edit-error').textContent = '';
                render();
              } catch (error) { q('edit-error').textContent = error.message; }
            });
            q('template').addEventListener('change', templatePreview);
            q('clangd').addEventListener('change', templatePreview);
            q('template-apply').addEventListener('click', function () {
              let edited;
              try { edited = rulesApi.parseIgnoreRules(q('editor').value); }
              catch (error) { q('edit-error').textContent = error.message; return; }
              workSources = remapSources(workRules, workSources, edited);
              workRules = edited;
              const template = rulesApi.IGNORE_TEMPLATES.find(function (item) { return item.id === q('template').value; });
              const plan = planTemplateUpdate(workRules, workSources, template, { localClangd: q('clangd').checked });
              workRules = plan.rules;
              workSources = plan.sources;
              q('editor').value = rulesApi.formatIgnoreRules(workRules);
              q('edit-error').textContent = '';
              render();
            });
            q('apply').addEventListener('click', function () {
              try {
                // Unpreviewed edits must not be silently discarded when Apply is pressed.
                const next = rulesApi.parseIgnoreRules(q('editor').value);
                workSources = remapSources(workRules, workSources, next);
                onApply({ rules: next, sources: workSources });
                layer.close();
              } catch (error) { q('edit-error').textContent = error.message; }
            });
          }
          q('path').addEventListener('input', render);
          q('type').addEventListener('change', render);
          async function reload() {
            q('reload').disabled = true;
            try {
              const result = await api('GET', '/api/sessions/' + encodeURIComponent(session.identifier) + '/ignores');
              if (!alive) return;
              actual = result;
              actualFresh = true;
              actualError = '';
            } catch (error) { actualFresh = false; actualError = '读取失败：' + error.message + (actual ? '。下方保留上次状态。' : ''); }
            finally { if (alive) { q('reload').disabled = false; render(); } }
          }
          render();
          if (session) { q('reload').addEventListener('click', reload); reload(); }
        },
      });
    }

    function openHarmony({ path }) {
      if (!String(path || '').trim()) { toast('请先选择本地项目目录', 'warn'); return; }
      let alive = true;
      openLayer({
        size: 'lg',
        onClose() { alive = false; },
        html: modalHead('鸿蒙本机配置检测', '扫描本地目录内的 build-profile.json5', 'shield')
          + '<div class="modal-body"><p class="mono diag-path">' + esc(path) + '</p><div data-d="result" aria-live="polite">正在检查配置…</div>'
          + '<details class="diag-section"><summary>如何处理共享配置与本机签名</summary><p>将 SDK、模块、构建选项维护在共享模板中；本机签名路径和密码单独保存，由项目脚本在本机生成最终配置。</p>'
          + '<p class="help">这是需要项目脚本配合的方案。Mutagen 按文件路径同步，不能只排除 JSON 中的签名字段。若整个 build-profile.json5 设为本机生成文件，请同时维护可同步的公共模板。</p></details></div>'
          + '<div class="modal-foot"><span class="note">只读检查，结果隐藏路径值和密码</span><button class="btn" data-close>关闭</button></div>',
        async mount(panel) {
          const box = panel.querySelector('[data-d="result"]');
          try {
            const result = await api('POST', '/api/diagnostics/harmony', { path });
            if (!alive) return;
            const summary = result.summary || {};
            box.innerHTML = '<p>已检查 <strong>' + esc(summary.scannedFiles || 0) + '</strong> 个配置文件，发现 <strong>' + esc(summary.issueCount || 0) + '</strong> 项需留意的配置。</p>'
              + (result.files || []).map(function (file) {
                return '<section class="diag-file"><strong class="mono">' + esc(file.path) + '</strong>'
                  + (file.status !== 'ok' ? '<p class="help">未完成检查：' + esc(file.error?.message || file.status) + '</p>' : '')
                  + (file.findings || []).map(function (finding) { return '<div class="diag-finding"><code>' + esc(finding.field) + '</code><span class="muted">第 ' + esc(finding.line) + ' 行</span><p>' + esc(finding.message) + '</p></div>'; }).join('')
                  + (file.status === 'ok' && !file.findings.length ? '<p class="help">未发现本机路径或签名凭据字段。</p>' : '') + '</section>';
              }).join('')
              + (result.warnings || []).map(function (warning) { return '<p class="help">' + esc(warning.path ? warning.path + '：' : '') + esc(warning.message) + '</p>'; }).join('')
              + (result.truncated ? '<div class="notice">已达到扫描上限，结果不完整。请选择更具体的工程目录后重新检查。</div>' : '')
              + (!(result.files || []).length ? '<p class="help">当前扫描范围内未找到 build-profile.json5。</p>' : '');
          } catch (error) { if (alive) box.innerHTML = '<div class="form-error">' + esc(error.message) + '</div>'; }
        },
      });
    }

    return { openImport, openIgnores, openHarmony };
  }

  return { create, planTemplateUpdate, remapSources, sourceLabel };
});
