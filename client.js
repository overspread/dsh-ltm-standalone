/* Browser entry: keep Host imports and credentials out of this module. */
window.__ModuleLoader__.load({
  id: '@overspread/dsh-ltm',
  factory: require => {
    const React = require('react');
    const { Menu, SettingsForm } = require('@deepseek-ai/dsh-client-ui-primitives/client');
    const NAMESPACE = 'dsh-ltm-standalone';
    const LOCALE = 'settings.dsh-ltm';
    const dictionaries = {
      zh: {
        title: '长期记忆', summary: '本地保存长期记忆，并按会话来源整理和更新。',
        mode: '整理模式', automatic: '自动整理', review: '逐条确认', off: '关闭会话整理',
        modeHint: '自动整理直接保存有依据的新信息；逐条确认需你同意。关闭后仍可显式管理已有记忆。',
        modeInvalid: '当前模式配置不可用，请重新选择。',
        markdown: '同步到 Markdown',
        markdownHint: '仅同步后续实际保存的记忆；关闭不会删除已有文件。',
        markdownPath: '记录文件：', markdownNotConfigured: '未配置路径，开启后仍不会生成文件。',
        model: '整理模型', inherit: '跟随当前会话', selected: '已选择', provider: '提供方',
        hint: '仅影响自动整理建议，不切换聊天模型。关闭自动整理时不生效。',
        privacy: '选择其他模型后，本次待整理的会话片段和候选记忆会发给该模型，并可能产生额外费用。复用 DSH 已配置的连接，无需再次填写密钥。',
        refresh: '刷新模型', loading: '正在读取可用模型…',
        filterHint: '按模型或提供方的名称、ID 搜索', clearFilter: '清空筛选', noMatches: '没有匹配的模型，请调整筛选词。',
        catalogFailed: '暂时无法读取模型列表，请刷新后重试。',
        catalogTimedOut: '读取模型列表超时，请点击“刷新模型”重试。',
        partial: '部分提供方暂时不可用，已显示其余模型。',
        empty: '当前没有可选择的模型。你仍可跟随当前会话。',
        unavailableModel: '当前不可用',
        conflict: '设置已在其他位置更新，请重新选择后保存。',
        invalid: '该模型已不可用，请刷新列表或选择其他模型。',
        unavailable: '插件尚未加载，暂时无法设置。', readOnly: '当前部署不允许修改设置。',
        saveFailed: '未能确认保存结果，请刷新页面后核对当前设置。', save: '保存', saving: '保存中…',
        saveTimedOut: '保存超时，结果尚未确认。请重新连接或刷新页面核对设置，暂不重复保存。',
        uncertain: '保存结果尚未确认。可以核对当前已同步的设置；仍未同步时请重新连接或刷新页面。',
        checkCurrent: '核对已同步设置',
        saveRejected: '保存未被接受，草稿已保留。请核对后重试。',
        saveUpdated: '当前设置已变化，请核对后重新选择。',
      },
      en: {
        title: 'Long-term memory', summary: 'Store local memories and maintain them from session evidence.',
        mode: 'Memory mode', automatic: 'Automatic', review: 'Confirm each memory', off: 'Disable session memory',
        modeHint: 'Automatic mode saves evidence-backed information. Review mode asks for approval. Explicit memory management remains available when session memory is off.',
        modeInvalid: 'The current mode is invalid. Choose a mode again.',
        markdown: 'Sync to Markdown',
        markdownHint: 'Only future memories actually saved are synchronized. Turning this off does not delete existing files.',
        markdownPath: 'Record file:', markdownNotConfigured: 'No path is configured; enabling sync will not create a file.',
        model: 'Memory model', inherit: 'Use the current session model', selected: 'Selected', provider: 'Provider',
        hint: 'Only affects automatic memory suggestions. It does not change the chat model and has no effect when automatic memory is off.',
        privacy: 'Choosing another model sends the current review excerpts and candidate memories to that model and may incur additional charges. Existing DSH connections are reused; no additional key is needed.',
        refresh: 'Refresh models', loading: 'Loading available models…',
        filterHint: 'Search model or provider names and IDs', clearFilter: 'Clear search', noMatches: 'No matching models. Try another search.',
        catalogFailed: 'Unable to load models. Refresh to try again.',
        catalogTimedOut: 'Loading models timed out. Select Refresh models to try again.',
        partial: 'Some providers are unavailable. Other models are shown.',
        empty: 'No models are currently listed. You can still use the current session model.',
        unavailableModel: 'Currently unavailable',
        conflict: 'Settings changed elsewhere. Select the model again before saving.',
        invalid: 'This model is unavailable. Refresh or choose another model.',
        unavailable: 'This plugin is not loaded, so it cannot be configured.', readOnly: 'This deployment stores settings read-only.',
        saveFailed: 'Could not confirm the save. Reload the page and check the current setting.', save: 'Save', saving: 'Saving…',
        saveTimedOut: 'Saving timed out and the result is unknown. Reconnect or reload to check settings before saving again.',
        uncertain: 'The save is unconfirmed. Check the settings already synchronized here, or reconnect or reload if they have not updated.',
        checkCurrent: 'Check synchronized settings',
        saveRejected: 'The save was not accepted. Your edits are kept; check them and retry.',
        saveUpdated: 'Settings have changed. Check the current values and choose again.',
      },
    };

    const routeKey = route => route === null ? '' : JSON.stringify([route.provider, route.model]);
    const validRoute = route => route !== null && typeof route === 'object'
      && typeof route.provider === 'string' && route.provider.length > 0
      && typeof route.model === 'string' && route.model.length > 0;
    const copyRoute = route => validRoute(route) ? { provider: route.provider, model: route.model } : null;
    const modes = ['automatic', 'review', 'off'];
    const modeFor = value => {
      if (value?.memoryMode !== null && value?.memoryMode !== undefined) return modes.includes(value.memoryMode) ? value.memoryMode : null;
      const review = value?.sessionMemoryEnabled ?? false;
      const automatic = value?.automaticMemoryEnabled ?? !review;
      if (typeof review !== 'boolean' || typeof automatic !== 'boolean' || (review && automatic)) return null;
      return review ? 'review' : automatic ? 'automatic' : 'off';
    };
    const searchable = value => String(value).normalize('NFKC').toLocaleLowerCase();
    const settingsCss = [
      '.dsh-ltm-settings { display: grid; grid-template-columns: minmax(0, 1fr) auto; max-width: 640px; padding: 16px 0 8px; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.5; }',
      '.dsh-ltm-settings > * { grid-column: 1 / -1; min-width: 0; }',
      '.dsh-ltm-label { display: block; margin: 0 0 8px; font-size: 13px; font-weight: 500; }',
      '.dsh-ltm-mode { box-sizing: border-box; width: 192px; max-width: 100%; min-height: 40px; padding: 8px 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: inherit; font: inherit; }',
      '.dsh-ltm-copy { margin: 8px 0 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.65; overflow-wrap: anywhere; }',
      '.dsh-ltm-mode-hint { margin-bottom: 24px; }',
      '.dsh-ltm-markdown { display: flex; align-items: center; gap: 8px; min-height: 24px; margin: 0; font-weight: 500; }',
      '.dsh-ltm-markdown input { flex: none; width: 16px; height: 16px; margin: 0; accent-color: var(--dsw-alias-label-primary); }',
      '.dsh-ltm-path { margin-bottom: 24px; }',
      '.dsh-ltm-settings > .dsh-ltm-model-label { grid-column: 1; align-self: center; margin: 0; }',
      '.dsh-ltm-settings > .dsh-ltm-refresh { grid-column: 2; }',
      '.dsh-ltm-refresh { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 32px; margin: 0 -8px 4px 0; padding: 6px 8px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer; transition: background-color 140ms ease, color 140ms ease; }',
      '.dsh-ltm-refresh svg { flex: none; width: 14px; height: 14px; }',
      '.dsh-ltm-picker { position: relative; display: grid; min-width: 0; }',
      '.dsh-ltm-model-anchor { display: flex; min-width: 0; width: 100%; }',
      '.dsh-ltm-anchor-field { position: relative; display: flex; min-width: 0; width: 100%; }',
      '.dsh-ltm-model-input { display: block; box-sizing: border-box; width: 100%; min-width: 0; min-height: 44px; padding: 10px 38px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); font: inherit; text-overflow: ellipsis; transition: border-color 140ms ease; }',
      '.dsh-ltm-model-input.dsh-ltm-has-filter { padding-right: 72px; }',
      '.dsh-ltm-clear { position: absolute; right: 32px; top: 50%; display: flex; align-items: center; justify-content: center; width: 32px; height: 32px; padding: 0; transform: translateY(-50%); border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }',
      '.dsh-ltm-clear svg { width: 14px; height: 14px; }',
      '.dsh-ltm-model-input::placeholder { color: var(--dsw-alias-label-secondary); opacity: 1; }',
      '.dsh-ltm-model-input::-webkit-search-cancel-button, .dsh-ltm-model-input::-webkit-search-decoration { -webkit-appearance: none; appearance: none; }',
      '.dsh-ltm-model-input[aria-expanded=true] { border-color: var(--dsw-alias-border-selected); }',
      '.dsh-ltm-picker-icon { position: absolute; top: 50%; width: 16px; height: 16px; transform: translateY(-50%); color: var(--dsw-alias-label-secondary); pointer-events: none; }',
      '.dsh-ltm-search-icon { left: 14px; }',
      '.dsh-ltm-chevron { right: 14px; transition: transform 140ms ease; }',
      '.dsh-ltm-picker[data-open=true] .dsh-ltm-chevron { transform: translateY(-50%) rotate(180deg); }',
      '.dsh-ltm-picker:has(input:disabled) .dsh-ltm-picker-icon, .dsh-ltm-model-input:disabled, .dsh-ltm-mode:disabled, .dsh-ltm-refresh:disabled { opacity: .5; cursor: not-allowed; }',
      '.dsh-ltm-settings :is(input, select, button):focus-visible { outline: 2px solid var(--dsw-alias-label-secondary); outline-offset: 2px; }',
      '.dsh-ltm-settings .dsh-ltm-model-input:focus-visible { outline-offset: -1px; }',
      '.dsh-ltm-model-list { --dsh-menu-row-height: 36px; padding: 6px; max-width: min(640px, calc(100vw - 24px)); }',
      '.dsh-ltm-model-list [role=menuitem] { min-height: 36px; padding: 8px 10px; border-radius: var(--dsw-radius-sm); font-size: 13px; line-height: 20px; }',
      '.dsh-ltm-model-list [role=presentation] > [role=presentation] { padding: 8px 10px 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 500; }',
      '.dsh-ltm-model-list [role=menuitem] > svg { color: var(--dsw-alias-label-secondary); }',
      '.dsh-ltm-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }',
      '.dsh-ltm-list-status { order: -1; padding: 8px 10px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; }',
      '.dsh-ltm-list-status[data-error=true] { color: var(--dsw-alias-state-error-primary); }',
      '.dsh-ltm-notice[role=alert] { color: var(--dsw-alias-state-error-primary); }',
      '@media (hover: hover) { .dsh-ltm-refresh:hover:not(:disabled), .dsh-ltm-clear:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); } .dsh-ltm-model-input:hover:not(:disabled), .dsh-ltm-mode:hover:not(:disabled) { border-color: var(--dsw-alias-border-l4); } }',
      '@media (pointer: coarse) { .dsh-ltm-refresh, .dsh-ltm-mode { min-height: 44px; } .dsh-ltm-markdown { min-height: 44px; } .dsh-ltm-model-list { --dsh-menu-row-height: 44px; } .dsh-ltm-model-list [role=menuitem] { min-height: 44px; } .dsh-ltm-clear { width: 44px; height: 44px; } .dsh-ltm-model-input.dsh-ltm-has-filter { padding-right: 82px; } }',
      '@media (prefers-reduced-motion: reduce) { .dsh-ltm-refresh, .dsh-ltm-model-input, .dsh-ltm-chevron { transition: none; } }',
    ].join('\n');

    /** Stages mode, route and Markdown sync behind the form's shared revision fence. */
    function createModelSettingsController({ form, loadCatalog, catalogTimeoutMs = 15000, saveTimeoutMs = 20000, schedule = (callback, delay) => setTimeout(callback, delay), unschedule = timer => clearTimeout(timer) }) {
      let disposed = false;
      let candidates = new Map();
      let catalogStatus = 'idle';
      let catalogPartial = false;
      let catalogTimedOut = false;
      let catalogGeneration = 0;
      let saveGeneration = 0;
      let draft;
      let draftMode;
      let draftMarkdownEnabled;
      let draftRevision;
      let saving = false;
      let failed = false;
      let conflicted = false;
      let uncertain = false;
      let uncertainRevision;
      let uncertainOps;
      let saveTimedOut = false;
      let saveIssue = null;
      let filter = '';
      let catalogPending;
      let catalogRefreshQueued = false;
      let savePending;
      let activeSave;
      let catalogView;
      let filteredView;
      const listeners = new Set();
      const currentRoute = () => copyRoute(form.getSnapshot().value?.memoryModel);
      const desiredRoute = () => draft === undefined ? currentRoute() : copyRoute(draft);
      const currentMode = () => modeFor(form.getSnapshot().value);
      const desiredMode = () => draftMode === undefined ? currentMode() : draftMode;
      const currentMarkdownEnabled = () => form.getSnapshot().value?.sessionMemoryMarkdownEnabled ?? true;
      const desiredMarkdownEnabled = () => draftMarkdownEnabled === undefined ? currentMarkdownEnabled() : draftMarkdownEnabled;
      const hasDraft = () => draft !== undefined || draftMode !== undefined || draftMarkdownEnabled !== undefined;
      const matchesCurrent = () => routeKey(desiredRoute()) === routeKey(currentRoute()) && desiredMode() === currentMode() && desiredMarkdownEnabled() === currentMarkdownEnabled();
      const matchesSubmitted = ops => ops.every(op => op.path[0] === 'memoryModel'
        ? routeKey(currentRoute()) === routeKey(op.value)
        : op.path[0] === 'memoryMode' ? currentMode() === op.value : currentMarkdownEnabled() === op.value);
      function bounded(operation, delay) {
        let cancel;
        const promise = new Promise(resolve => {
          let settled = false;
          let timer;
          const finish = result => {
            if (settled) return;
            settled = true;
            if (timer !== undefined) unschedule(timer);
            resolve(result);
          };
          cancel = () => finish({ cancelled: true });
          timer = schedule(() => finish({ timeout: true }), delay);
          try { Promise.resolve(operation()).then(value => finish({ value }), () => finish({ error: true })); }
          catch { finish({ error: true }); }
        });
        return { promise, cancel: () => cancel() };
      }
      let snapshot;
      function getCatalogView(selected, selectedKey) {
        const extraKey = selected !== null && !candidates.has(selectedKey) ? selectedKey : null;
        if (catalogView?.source === candidates && catalogView.extraKey === extraKey) return catalogView;
        const rows = Array.from(candidates.values(), candidate => ({ ...candidate }));
        if (extraKey !== null) rows.push({ ...selected, key: selectedKey, providerName: selected.provider, name: selected.model, available: false });
        const providerIds = new Map();
        const modelIds = new Map();
        for (const row of rows) {
          if (!providerIds.has(row.providerName)) providerIds.set(row.providerName, new Set());
          providerIds.get(row.providerName).add(row.provider);
          const name = JSON.stringify([row.provider, row.name]);
          if (!modelIds.has(name)) modelIds.set(name, new Set());
          modelIds.get(name).add(row.model);
        }
        const searchText = new Map();
        for (const row of rows) {
          row.providerLabel = providerIds.get(row.providerName).size > 1 ? `${row.providerName} · ${row.provider}` : row.providerName;
          row.label = modelIds.get(JSON.stringify([row.provider, row.name])).size > 1 ? `${row.name} · ${row.model}` : row.name;
          searchText.set(row.key, searchable([row.name, row.model, row.providerName, row.provider].join(' ')));
          Object.freeze(row);
        }
        catalogView = { source: candidates, extraKey, rows: Object.freeze(rows), searchText };
        return catalogView;
      }
      function publish() {
        if (disposed) return;
        const host = form.getSnapshot();
        const selected = desiredRoute();
        const selectedKey = routeKey(selected);
        const mode = desiredMode();
        const markdownEnabled = desiredMarkdownEnabled();
        const view = getCatalogView(selected, selectedKey);
        const rows = view.rows;
        const modelDirty = selectedKey !== routeKey(currentRoute());
        const modeDirty = mode !== currentMode();
        const markdownDirty = markdownEnabled !== currentMarkdownEnabled();
        if (filteredView?.view !== view || filteredView.filter !== filter) {
          const terms = searchable(filter).trim().split(/\s+/u).filter(Boolean);
          filteredView = { view, filter, rows: Object.freeze(rows.filter(row => terms.every(term => view.searchText.get(row.key).includes(term)))) };
        }
        const filteredCandidates = filteredView.rows;
        snapshot = {
          available: host.status === 'ready', writable: host.writable === true,
          dirty: modelDirty || modeDirty || markdownDirty, modelDirty, modeDirty, markdownDirty, saving, failed, conflicted, uncertain, saveTimedOut, saveIssue,
          invalid: uncertain || conflicted || mode === null || (modelDirty && selected !== null
            && (catalogStatus !== 'ready' || !candidates.has(selectedKey))),
          mode, savedMode: currentMode(), markdownEnabled, savedMarkdownEnabled: currentMarkdownEnabled(),
          markdownPath: typeof host.value?.sessionMemoryMarkdownPath === 'string' && host.value.sessionMemoryMarkdownPath.length > 0 ? host.value.sessionMemoryMarkdownPath : null,
          selected, selectedKey, saved: currentRoute(), candidates: rows, filteredCandidates, filter, catalogStatus, catalogPartial, catalogTimedOut,
        };
        for (const listener of listeners) listener();
      }
      function clearDraft() { draft = undefined; draftMode = undefined; draftMarkdownEnabled = undefined; draftRevision = undefined; failed = false; conflicted = false; uncertain = false; uncertainRevision = undefined; uncertainOps = undefined; saveTimedOut = false; saveIssue = null; }
      function releaseEmptyDraft() { if (!uncertain && matchesCurrent()) clearDraft(); }
      const unsubscribe = form.subscribe(() => {
        if (saving && activeSave !== undefined && matchesSubmitted(activeSave.ops)) activeSave.observed = true;
        if (!saving && hasDraft() && form.getSnapshot().revision !== draftRevision) {
          if (matchesCurrent()) clearDraft();
          else { conflicted = true; uncertain = false; saveTimedOut = false; }
        }
        publish();
      });
      publish();
      async function refreshCatalog() {
        if (disposed) return;
        catalogRefreshQueued = false;
        catalogPending?.cancel();
        const generation = ++catalogGeneration;
        catalogStatus = 'loading';
        catalogPartial = false;
        catalogTimedOut = false;
        publish();
        if (disposed || generation !== catalogGeneration) return;
        try {
          const pending = bounded(loadCatalog, catalogTimeoutMs);
          catalogPending = pending;
          const outcome = await pending.promise;
          if (disposed || generation !== catalogGeneration) return;
          catalogPending = undefined;
          if (outcome.cancelled) return;
          if (outcome.timeout) { catalogTimedOut = true; throw new Error('catalog timeout'); }
          if (outcome.error) throw new Error('catalog unavailable');
          const response = outcome.value;
          if (!response?.ok || !Array.isArray(response.value?.groups)) throw new Error('catalog unavailable');
          const next = new Map();
          for (const group of response.value.groups) {
            if (typeof group?.id !== 'string' || typeof group.name !== 'string' || !Array.isArray(group.models)) throw new Error('invalid catalog');
            for (const model of group.models) {
              const route = { provider: group.id, model: model?.id };
              if (!validRoute(route) || typeof model.name !== 'string') throw new Error('invalid catalog');
              const key = routeKey(route);
              if (next.has(key)) continue;
              next.set(key, { ...route, key, providerName: group.name, name: model.name, available: true });
            }
          }
          candidates = next;
          catalogStatus = 'ready';
          catalogPartial = Array.isArray(response.value.failures) && response.value.failures.length > 0;
        } catch {
          if (disposed || generation !== catalogGeneration) return;
          catalogStatus = 'error';
        }
        const refreshAgain = catalogRefreshQueued;
        catalogRefreshQueued = false;
        publish();
        if (refreshAgain && !disposed && generation === catalogGeneration) void refreshCatalog();
      }
      function invalidateCatalog() {
        if (disposed || catalogStatus === 'idle') return;
        if (catalogStatus === 'loading') { catalogRefreshQueued = true; return; }
        void refreshCatalog();
      }
      function editDraft(change) {
        const host = form.getSnapshot();
        if (disposed || saving || host.status !== 'ready' || !host.writable) return;
        if (conflicted) clearDraft();
        if (!hasDraft()) draftRevision = host.revision;
        change();
        if (!uncertain) { failed = false; saveIssue = null; }
        conflicted = false;
        releaseEmptyDraft();
        publish();
      }
      function select(key) {
        const candidate = key === '' ? null : candidates.get(key);
        if (key !== '' && (catalogStatus !== 'ready' || candidate === undefined)) return;
        editDraft(() => { draft = copyRoute(candidate); });
      }
      function selectMode(mode) {
        if (modes.includes(mode)) editDraft(() => { draftMode = mode; });
      }
      function selectMarkdownEnabled(enabled) {
        if (typeof enabled === 'boolean') editDraft(() => { draftMarkdownEnabled = enabled; });
      }
      async function save() {
        if (disposed || !snapshot.available || !snapshot.writable || !snapshot.dirty || snapshot.invalid || saving) return;
        if (form.getSnapshot().revision !== draftRevision) { conflicted = true; publish(); return; }
        const selected = desiredRoute();
        const mode = desiredMode();
        const markdownEnabled = desiredMarkdownEnabled();
        const revision = draftRevision;
        const ops = [];
        if (snapshot.modeDirty) ops.push({ op: 'set', path: ['memoryMode'], value: mode });
        if (snapshot.modelDirty) ops.push({ op: 'set', path: ['memoryModel'], value: selected });
        if (snapshot.markdownDirty) ops.push({ op: 'set', path: ['sessionMemoryMarkdownEnabled'], value: markdownEnabled });
        const generation = ++saveGeneration;
        saving = true;
        failed = false;
        saveTimedOut = false;
        saveIssue = null;
        const submission = { ops, observed: false };
        activeSave = submission;
        publish();
        if (disposed || generation !== saveGeneration) return;
        try {
          const pending = bounded(() => form.mutate(ops, revision), saveTimeoutMs);
          savePending = pending;
          const outcome = await pending.promise;
          if (disposed || generation !== saveGeneration) return;
          savePending = undefined;
          if (outcome.cancelled) return;
          const landed = outcome.value === true && matchesSubmitted(ops);
          saving = false;
          activeSave = undefined;
          uncertainOps = undefined;
          if (landed) clearDraft();
          else if (outcome.value === true && submission.observed) {
            failed = true; conflicted = true; uncertain = false; saveIssue = 'updated';
          }
          else {
            failed = true;
            uncertain = outcome.timeout === true || outcome.error === true || outcome.value === true;
            saveIssue = uncertain ? 'unknown' : 'rejected';
            uncertainOps = uncertain ? ops : undefined;
            uncertainRevision = revision;
            saveTimedOut = outcome.timeout === true;
            if (outcome.value === false && form.getSnapshot().revision !== revision) {
              if (matchesCurrent()) clearDraft();
              else conflicted = true;
            }
          }
        } catch {
          if (disposed || generation !== saveGeneration) return;
          saving = false;
          activeSave = undefined;
          failed = true;
          uncertain = true;
          uncertainOps = ops;
          saveIssue = 'unknown';
          uncertainRevision = revision;
        }
        publish();
      }
      return {
        getSnapshot: () => snapshot,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        select, selectMode, selectMarkdownEnabled, save, refreshCatalog, invalidateCatalog,
        setFilter(value) { if (!disposed) { filter = String(value).slice(0, 200); publish(); } },
        checkCurrentSnapshot() {
          if (!uncertain || form.getSnapshot().status !== 'ready' || form.getSnapshot().revision === uncertainRevision) return;
          if (uncertainOps !== undefined && matchesSubmitted(uncertainOps)) clearDraft();
          else { uncertain = false; saveTimedOut = false; conflicted = true; saveIssue = 'updated'; }
          publish();
        },
        ensureCatalog() { if (catalogStatus === 'idle') void refreshCatalog(); },
        discard() { if (!saving && !uncertain) { clearDraft(); publish(); } },
        resetConnection() { catalogPending?.cancel(); savePending?.cancel(); catalogPending = undefined; catalogRefreshQueued = false; savePending = undefined; activeSave = undefined; candidates = new Map(); catalogView = undefined; filteredView = undefined; catalogGeneration++; saveGeneration++; saving = false; clearDraft(); catalogStatus = 'idle'; catalogPartial = false; catalogTimedOut = false; publish(); },
        dispose() { disposed = true; catalogRefreshQueued = false; catalogPending?.cancel(); savePending?.cancel(); catalogGeneration++; saveGeneration++; unsubscribe(); listeners.clear(); },
      };
    }

    const inject = ['slots', 'locale', 'remote', 'remote.models', 'configForms'];
    function apply(ctx) {
      const controller = createModelSettingsController({
        form: ctx.configForms.get(NAMESPACE), loadCatalog: () => ctx.remote.models.catalog(),
      });
      ctx.effect(() => () => controller.dispose(), 'dsh-ltm: model selector');
      ctx.effect(() => ctx.locale.register(LOCALE, dictionaries), 'dsh-ltm: model selector copy');
      for (const event of ['llm/adapters-updated', 'llm/models-updated', 'settings/document-updated']) {
        ctx.effect(() => ctx.remote.$on(event, controller.invalidateCatalog), 'dsh-ltm: model catalog invalidation');
      }
      ctx.effect(() => ctx.on('connection/reset', () => { controller.resetConnection(); }), 'dsh-ltm: model catalog connection');

      function ModelListStatus({ filter, message, error }) {
        const marker = React.useRef(null);
        React.useLayoutEffect(() => {
          // Menu renders its public children directly in the scrolling viewport.
          const viewport = marker.current?.parentElement;
          if (viewport) viewport.scrollTop = 0;
        }, [filter]);
        return React.createElement('div', { ref: marker, role: 'status', 'aria-live': 'polite', 'aria-atomic': true, hidden: !message, 'data-error': error, className: 'dsh-ltm-list-status' }, message);
      }

      function ModelSettingsCard(props) {
        const state = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
        const [open, setOpen] = React.useState(false);
        const inputRef = React.useRef(null);
        const composingRef = React.useRef(false);
        const compositionEnterRef = React.useRef(false);
        const id = React.useId();
        const t = props.t ?? (key => dictionaries.zh[key] ?? key);
        React.useEffect(() => { if (props.view !== 'summary') controller.ensureCatalog(); }, [props.view, state.catalogStatus]);
        const disabled = !state.available || !state.writable || state.saving;
        React.useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
        if (props.view === 'summary') return t('summary');
        const h = React.createElement;
        const itemLabel = (label, providerLabel, selected) => h('span', null, label,
          h('span', { className: 'dsh-ltm-sr-only' }, (providerLabel ? ', ' + t('provider') + ': ' + providerLabel : '') + (selected ? ', ' + t('selected') : '')));
        const items = [{ id: '', label: itemLabel(t('inherit'), null, state.selectedKey === '') }];
        let provider;
        for (const candidate of state.filteredCandidates) {
          if (candidate.provider !== provider) {
            provider = candidate.provider;
            items.push({ type: 'label', id: 'provider:' + candidate.key, text: candidate.providerLabel });
          }
          items.push({ id: candidate.key, label: itemLabel(candidate.label + (candidate.available ? '' : ' · ' + t('unavailableModel')), candidate.providerLabel, candidate.key === state.selectedKey), disabled: !candidate.available || state.catalogStatus !== 'ready' });
        }
        const selected = state.candidates.find(candidate => candidate.key === state.selectedKey);
        const caption = selected ? `${selected.label} · ${selected.providerLabel}${selected.available ? '' : ' · ' + t('unavailableModel')}` : t('inherit');
        const closePicker = () => { setOpen(false); controller.setFilter(''); };
        const openPicker = () => { if (!disabled) { if (!open) controller.setFilter(''); setOpen(true); } };
        const selectModel = key => { controller.select(key); closePicker(); };
        const hasFilter = open && state.filter.length > 0;
        const clearFilter = () => { controller.setFilter(''); setOpen(true); inputRef.current?.focus(); };
        const catalogNotice = state.catalogStatus === 'loading' ? 'loading'
          : state.catalogStatus === 'error' ? state.catalogTimedOut ? 'catalogTimedOut' : 'catalogFailed'
          : state.catalogStatus === 'ready' && !state.candidates.some(candidate => candidate.available) ? 'empty'
          : state.catalogStatus === 'ready' && !state.filteredCandidates.some(candidate => candidate.available) ? 'noMatches'
          : state.catalogPartial ? 'partial' : null;
        const onCompositionStart = () => { composingRef.current = true; compositionEnterRef.current = false; };
        const onCompositionEnd = () => {
          composingRef.current = false; compositionEnterRef.current = true;
          setTimeout(() => { compositionEnterRef.current = false; }, 0);
        };
        const onModelKeyUp = event => {
          if (!event || event.key === 'Enter' || event.keyCode === 13 || event.keyCode === 229) compositionEnterRef.current = false;
        };
        const onModelKeyDown = event => {
          // IME commit may emit compositionend before the Enter keydown; consume that Enter once.
          if (composingRef.current || compositionEnterRef.current) {
            if (event.key === 'Enter' || event.keyCode === 13 || event.keyCode === 229) { event.preventDefault(); event.stopPropagation(); }
            return;
          }
          if (event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229 || event.ctrlKey || event.altKey || event.metaKey) return;
          if (event.key === 'Escape') {
            if (!open) { event.preventDefault(); event.stopPropagation(); }
            return;
          }
          if (event.key === 'Enter' && event.repeat) { event.preventDefault(); event.stopPropagation(); return; }
          if (['Home', 'End', 'Tab'].includes(event.key)) {
            event.stopPropagation();
            if (event.key === 'Tab' && open && (!hasFilter || event.shiftKey)) closePicker();
            return;
          }
          if (!open && ['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) {
            event.preventDefault(); event.stopPropagation(); openPicker(); return;
          }
          if (open && event.key === 'Enter') {
            event.preventDefault(); event.stopPropagation();
            const item = state.filter.trim() ? items.find(item => item.type !== 'label' && item.id !== '' && !item.disabled) : items.find(item => item.id === state.selectedKey && !item.disabled);
            if (item) selectModel(item.id);
          }
        };
        const icon = (className, ...paths) => h('svg', { className, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: false }, ...paths.map(d => h('path', { key: d, d })));
        const notice = (key, role = 'status') => h('p', { key, role, className: 'dsh-ltm-copy dsh-ltm-notice' }, t(key));
        return h(SettingsForm, {
          labels: {
            unavailable: t('unavailable'), readOnly: t('readOnly'), save: t('save'), saving: t('saving'),
            saveFailed: t(state.saveIssue === 'rejected' ? 'saveRejected' : state.saveIssue === 'updated' ? 'saveUpdated' : 'saveFailed'),
          },
          state, onSave: () => { void controller.save(); }, onDiscard: controller.discard,
        }, h('section', { className: 'dsh-ltm-settings' },
          h('style', null, settingsCss),
          h('label', { htmlFor: id + '-mode', className: 'dsh-ltm-label' }, t('mode')),
          h('select', { id: id + '-mode', value: state.mode ?? '', disabled, 'aria-describedby': id + '-mode-hint', onChange: event => controller.selectMode(event.target.value), className: 'dsh-ltm-mode' },
            state.mode === null ? h('option', { value: '', disabled: true }, t('modeInvalid')) : null,
            ...modes.map(mode => h('option', { key: mode, value: mode }, t(mode)))),
          h('p', { id: id + '-mode-hint', className: 'dsh-ltm-copy dsh-ltm-mode-hint' }, t('modeHint')),
          h('label', { htmlFor: id + '-markdown', className: 'dsh-ltm-markdown' },
            h('input', { id: id + '-markdown', type: 'checkbox', checked: state.markdownEnabled, disabled, 'aria-describedby': id + '-markdown-hint', onChange: event => controller.selectMarkdownEnabled(event.target.checked) }), t('markdown')),
          h('p', { id: id + '-markdown-hint', className: 'dsh-ltm-copy' }, t('markdownHint')),
          h('p', { className: 'dsh-ltm-copy dsh-ltm-path' }, t('markdownPath')+' '+(state.markdownPath ?? t('markdownNotConfigured'))),
          h('label', { htmlFor: id, className: 'dsh-ltm-label dsh-ltm-model-label' }, t('model')),
          h('button', { type: 'button', className: 'dsh-ltm-refresh', disabled: state.catalogStatus === 'loading' || state.saving, onClick: () => { void controller.refreshCatalog(); } }, icon('', 'M20 7v5h-5', 'M4 17v-5h5', 'M6.1 7a7 7 0 0 1 11.55-1.6L20 8', 'M4 16l2.35 2.6A7 7 0 0 0 17.9 17'), t('refresh')),
          h('div', { className: 'dsh-ltm-picker', 'data-open': open }, h(Menu, {
            portal: true, align: 'start', autoFocus: false, minWidthFromAnchor: true, maxVisibleRows: 8,
            className: 'dsh-ltm-model-anchor', listClassName: 'dsh-ltm-model-list',
            open, onClose: closePicker, items, selectedId: state.selectedKey, onSelect: selectModel,
            returnFocus: () => inputRef.current,
            anchor: h('div', { className: 'dsh-ltm-anchor-field' }, h('input', {
              ref: inputRef,
              id, type: 'search', disabled, value: open ? state.filter : caption, placeholder: t('filterHint'), maxLength: 200, autoComplete: 'off',
              'aria-haspopup': 'menu', 'aria-expanded': open, 'aria-describedby': id + '-hint',
              onClick: openPicker, onFocus: event => event.currentTarget.select(), onKeyDown: onModelKeyDown, onKeyUp: onModelKeyUp,
              onCompositionStart, onCompositionEnd,
              onChange: event => { controller.setFilter(event.target.value); if (!disabled) setOpen(true); },
              className: 'dsh-ltm-model-input' + (hasFilter ? ' dsh-ltm-has-filter' : ''),
            }), hasFilter ? h('button', {
              type: 'button', className: 'dsh-ltm-clear', disabled, 'aria-label': t('clearFilter'),
              onPointerDown: event => event.preventDefault(), onClick: clearFilter,
              onKeyDown: event => {
                if (event.key === 'Tab') {
                  event.stopPropagation();
                  if (!event.shiftKey) { inputRef.current?.focus(); closePicker(); }
                }
              },
            }, icon('', 'm8 8 8 8', 'm16 8-8 8')) : null),
          }, h(ModelListStatus, { filter: state.filter, message: catalogNotice ? t(catalogNotice) : null, error: state.catalogStatus === 'error' })), icon('dsh-ltm-picker-icon dsh-ltm-search-icon', 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13Z', 'm16 16 4 4'), icon('dsh-ltm-picker-icon dsh-ltm-chevron', 'm8 10 4 4 4-4')),
          h('p', { id: id + '-hint', className: 'dsh-ltm-copy' }, t('hint')),
          notice('privacy'),
          !open && catalogNotice ? notice(catalogNotice, state.catalogStatus === 'error' ? 'alert' : 'status') : null,
          state.uncertain ? notice(state.saveTimedOut ? 'saveTimedOut' : 'uncertain', 'alert') : null,
          state.uncertain ? h('button', { type: 'button', onClick: controller.checkCurrentSnapshot }, t('checkCurrent')) : null,
          state.conflicted ? notice('conflict', 'alert') : state.mode === null ? notice('modeInvalid', 'alert') : state.invalid && !state.uncertain ? notice('invalid', 'alert') : null,
        ));
      }
      ctx.effect(() => ctx.configForms.whileServed([NAMESPACE], () => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config', key: '@overspread/dsh-ltm', locale: LOCALE,
      }, ModelSettingsCard))), 'dsh-ltm: model settings page');
    }
    return { inject, apply, createModelSettingsController };
  },
});
