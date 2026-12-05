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
        model: '整理模型', inherit: '跟随当前会话',
        hint: '仅影响自动整理建议，不切换聊天模型。关闭自动整理时不生效。',
        privacy: '选择其他模型后，本次待整理的会话片段和候选记忆会发给该模型，并可能产生额外费用。复用 DSH 已配置的连接，无需再次填写密钥。',
        refresh: '刷新模型', loading: '正在读取可用模型…',
        filter: '筛选模型', filterHint: '按模型或提供方的名称、ID 搜索', noMatches: '没有匹配的模型，请调整筛选词。',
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
      },
      en: {
        title: 'Long-term memory', summary: 'Store local memories and maintain them from session evidence.',
        mode: 'Memory mode', automatic: 'Automatic', review: 'Confirm each memory', off: 'Disable session memory',
        modeHint: 'Automatic mode saves evidence-backed information. Review mode asks for approval. Explicit memory management remains available when session memory is off.',
        modeInvalid: 'The current mode is invalid. Choose a mode again.',
        model: 'Memory model', inherit: 'Use the current session model',
        hint: 'Only affects automatic memory suggestions. It does not change the chat model and has no effect when automatic memory is off.',
        privacy: 'Choosing another model sends the current review excerpts and candidate memories to that model and may incur additional charges. Existing DSH connections are reused; no additional key is needed.',
        refresh: 'Refresh models', loading: 'Loading available models…',
        filter: 'Filter models', filterHint: 'Search model or provider names and IDs', noMatches: 'No matching models. Try another search.',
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

    /** Stages mode and route together, preserving the form's shared revision fence. */
    function createModelSettingsController({ form, loadCatalog, catalogTimeoutMs = 15000, saveTimeoutMs = 20000, schedule = (callback, delay) => setTimeout(callback, delay), unschedule = timer => clearTimeout(timer) }) {
      let disposed = false;
      let candidates = [];
      let catalogStatus = 'idle';
      let catalogPartial = false;
      let catalogTimedOut = false;
      let catalogGeneration = 0;
      let saveGeneration = 0;
      let draft;
      let draftMode;
      let draftRevision;
      let saving = false;
      let failed = false;
      let conflicted = false;
      let uncertain = false;
      let uncertainRevision;
      let saveTimedOut = false;
      let filter = '';
      let catalogPending;
      let savePending;
      const listeners = new Set();
      const currentRoute = () => copyRoute(form.getSnapshot().value?.memoryModel);
      const desiredRoute = () => draft === undefined ? currentRoute() : copyRoute(draft);
      const currentMode = () => modeFor(form.getSnapshot().value);
      const desiredMode = () => draftMode === undefined ? currentMode() : draftMode;
      const hasDraft = () => draft !== undefined || draftMode !== undefined;
      const matchesCurrent = () => routeKey(desiredRoute()) === routeKey(currentRoute()) && desiredMode() === currentMode();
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
      function publish() {
        if (disposed) return;
        const host = form.getSnapshot();
        const selected = desiredRoute();
        const selectedKey = routeKey(selected);
        const mode = desiredMode();
        const rows = candidates.map(candidate => ({ ...candidate }));
        if (selected !== null && !rows.some(candidate => candidate.key === selectedKey)) {
          rows.push({ ...selected, key: selectedKey, providerName: selected.provider, name: selected.model, available: false });
        }
        const modelDirty = selectedKey !== routeKey(currentRoute());
        const modeDirty = mode !== currentMode();
        const providerIds = new Map();
        const modelIds = new Map();
        for (const row of rows) {
          if (!providerIds.has(row.providerName)) providerIds.set(row.providerName, new Set());
          providerIds.get(row.providerName).add(row.provider);
          const name = JSON.stringify([row.provider, row.name]);
          if (!modelIds.has(name)) modelIds.set(name, new Set());
          modelIds.get(name).add(row.model);
        }
        for (const row of rows) {
          row.providerLabel = providerIds.get(row.providerName).size > 1 ? `${row.providerName} · ${row.provider}` : row.providerName;
          row.label = modelIds.get(JSON.stringify([row.provider, row.name])).size > 1 ? `${row.name} · ${row.model}` : row.name;
        }
        const terms = searchable(filter).trim().split(/\s+/u).filter(Boolean);
        const filteredCandidates = rows.filter(row => terms.every(term => searchable([row.name, row.model, row.providerName, row.provider].join(' ')).includes(term)));
        snapshot = {
          available: host.status === 'ready', writable: host.writable === true,
          dirty: modelDirty || modeDirty, modelDirty, modeDirty, saving, failed, conflicted, uncertain, saveTimedOut,
          invalid: uncertain || conflicted || mode === null || (modelDirty && selected !== null
            && (catalogStatus !== 'ready' || !candidates.some(candidate => candidate.key === selectedKey))),
          mode, savedMode: currentMode(), selected, selectedKey, saved: currentRoute(), candidates: rows, filteredCandidates, filter, catalogStatus, catalogPartial, catalogTimedOut,
        };
        for (const listener of listeners) listener();
      }
      function clearDraft() { draft = undefined; draftMode = undefined; draftRevision = undefined; failed = false; conflicted = false; uncertain = false; uncertainRevision = undefined; saveTimedOut = false; }
      const unsubscribe = form.subscribe(() => {
        if (!saving && hasDraft() && form.getSnapshot().revision !== draftRevision) {
          if (matchesCurrent()) clearDraft();
          else { conflicted = true; uncertain = false; saveTimedOut = false; }
        }
        publish();
      });
      publish();
      async function refreshCatalog() {
        if (disposed) return;
        catalogPending?.cancel();
        const generation = ++catalogGeneration;
        catalogStatus = 'loading';
        catalogPartial = false;
        catalogTimedOut = false;
        publish();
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
          const next = [];
          const seen = new Set();
          for (const group of response.value.groups) {
            if (typeof group?.id !== 'string' || typeof group.name !== 'string' || !Array.isArray(group.models)) throw new Error('invalid catalog');
            for (const model of group.models) {
              const route = { provider: group.id, model: model?.id };
              if (!validRoute(route) || typeof model.name !== 'string') throw new Error('invalid catalog');
              const key = routeKey(route);
              if (seen.has(key)) continue;
              seen.add(key);
              next.push({ ...route, key, providerName: group.name, name: model.name, available: true });
            }
          }
          candidates = next;
          catalogStatus = 'ready';
          catalogPartial = Array.isArray(response.value.failures) && response.value.failures.length > 0;
        } catch {
          if (disposed || generation !== catalogGeneration) return;
          catalogStatus = 'error';
        }
        publish();
      }
      function select(key) {
        const host = form.getSnapshot();
        if (disposed || saving || host.status !== 'ready' || !host.writable) return;
        const candidate = key === '' ? null : candidates.find(candidate => candidate.key === key);
        if (key !== '' && (catalogStatus !== 'ready' || candidate === undefined)) return;
        if (conflicted) clearDraft();
        if (!hasDraft()) draftRevision = host.revision;
        draft = copyRoute(candidate);
        if (!uncertain) failed = false;
        conflicted = false;
        publish();
      }
      function selectMode(mode) {
        const host = form.getSnapshot();
        if (disposed || saving || host.status !== 'ready' || !host.writable || !modes.includes(mode)) return;
        if (conflicted) clearDraft();
        if (!hasDraft()) draftRevision = host.revision;
        draftMode = mode;
        if (!uncertain) failed = false;
        conflicted = false;
        publish();
      }
      async function save() {
        if (disposed || !snapshot.available || !snapshot.writable || !snapshot.dirty || snapshot.invalid || saving) return;
        if (form.getSnapshot().revision !== draftRevision) { conflicted = true; publish(); return; }
        const selected = desiredRoute();
        const mode = desiredMode();
        const revision = draftRevision;
        const ops = [];
        if (snapshot.modeDirty) ops.push({ op: 'set', path: ['memoryMode'], value: mode });
        if (snapshot.modelDirty) ops.push({ op: 'set', path: ['memoryModel'], value: selected });
        const generation = ++saveGeneration;
        saving = true;
        failed = false;
        saveTimedOut = false;
        publish();
        try {
          const pending = bounded(() => form.mutate(ops, revision), saveTimeoutMs);
          savePending = pending;
          const outcome = await pending.promise;
          if (disposed || generation !== saveGeneration) return;
          savePending = undefined;
          if (outcome.cancelled) return;
          const landed = outcome.value === true && routeKey(currentRoute()) === routeKey(selected) && currentMode() === mode;
          saving = false;
          if (landed) clearDraft();
          else { failed = true; uncertain = outcome.timeout === true || outcome.error === true || outcome.value === true; uncertainRevision = revision; saveTimedOut = outcome.timeout === true; }
        } catch {
          if (disposed || generation !== saveGeneration) return;
          saving = false;
          failed = true;
          uncertain = true;
          uncertainRevision = revision;
        }
        publish();
      }
      return {
        getSnapshot: () => snapshot,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        select, selectMode, save, refreshCatalog,
        setFilter(value) { if (!disposed) { filter = String(value).slice(0, 200); publish(); } },
        checkCurrentSnapshot() {
          if (!uncertain || form.getSnapshot().status !== 'ready' || form.getSnapshot().revision === uncertainRevision) return;
          if (matchesCurrent()) clearDraft();
          else { uncertain = false; saveTimedOut = false; conflicted = true; }
          publish();
        },
        ensureCatalog() { if (catalogStatus === 'idle') void refreshCatalog(); },
        discard() { if (!saving && !uncertain) { clearDraft(); publish(); } },
        resetConnection() { catalogPending?.cancel(); savePending?.cancel(); catalogPending = undefined; savePending = undefined; candidates = []; catalogGeneration++; saveGeneration++; saving = false; clearDraft(); catalogStatus = 'idle'; catalogPartial = false; catalogTimedOut = false; publish(); },
        dispose() { disposed = true; catalogPending?.cancel(); savePending?.cancel(); catalogGeneration++; saveGeneration++; unsubscribe(); listeners.clear(); },
      };
    }

    const inject = ['slots', 'locale', 'remote', 'remote.session', 'configForms'];
    function apply(ctx) {
      const controller = createModelSettingsController({
        form: ctx.configForms.get(NAMESPACE), loadCatalog: () => ctx.remote.session.modelCatalog(),
      });
      ctx.effect(() => () => controller.dispose(), 'dsh-ltm: model selector');
      ctx.effect(() => ctx.locale.register(LOCALE, dictionaries), 'dsh-ltm: model selector copy');
      for (const event of ['llm/adapters-updated', 'llm/models-updated', 'settings/document-updated']) {
        ctx.effect(() => ctx.remote.$on(event, () => {
          if (controller.getSnapshot().catalogStatus !== 'idle') void controller.refreshCatalog();
        }), 'dsh-ltm: model catalog invalidation');
      }
      ctx.effect(() => ctx.on('connection/reset', () => { controller.resetConnection(); }), 'dsh-ltm: model catalog connection');

      function ModelSettingsCard(props) {
        const state = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
        const [open, setOpen] = React.useState(false);
        const id = React.useId();
        const t = props.t ?? (key => dictionaries.zh[key] ?? key);
        React.useEffect(() => { if (props.view !== 'summary') controller.ensureCatalog(); }, [props.view, state.catalogStatus]);
        const disabled = !state.available || !state.writable || state.saving;
        React.useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
        if (props.view === 'summary') return t('summary');
        const h = React.createElement;
        const items = [{ id: '', label: t('inherit') }];
        let provider;
        for (const candidate of state.filteredCandidates) {
          if (candidate.provider !== provider) {
            provider = candidate.provider;
            items.push({ type: 'label', id: 'provider:' + candidate.key, text: candidate.providerLabel });
          }
          items.push({ id: candidate.key, label: candidate.label + (candidate.available ? '' : ' · ' + t('unavailableModel')), disabled: !candidate.available || state.catalogStatus !== 'ready' });
        }
        const selected = state.candidates.find(candidate => candidate.key === state.selectedKey);
        const caption = selected ? `${selected.label} · ${selected.providerLabel}${selected.available ? '' : ' · ' + t('unavailableModel')}` : t('inherit');
        const notice = (key, role = 'status') => h('p', { key, role, style: { margin: '8px 0', fontSize: '12px', lineHeight: 1.6 } }, t(key));
        return h(SettingsForm, {
          labels: Object.fromEntries(['unavailable', 'readOnly', 'saveFailed', 'save', 'saving'].map(key => [key, t(key)])),
          state, onSave: () => { void controller.save(); }, onDiscard: controller.discard,
        }, h('section', { style: { padding: '16px 0' } },
          h('label', { htmlFor: id + '-mode', style: { display: 'block', marginBottom: '8px', fontSize: '13px', fontWeight: 500 } }, t('mode')),
          h('select', { id: id + '-mode', value: state.mode ?? '', disabled, 'aria-describedby': id + '-mode-hint', onChange: event => controller.selectMode(event.target.value), style: { maxWidth: '100%', padding: '8px 12px' } },
            state.mode === null ? h('option', { value: '', disabled: true }, t('modeInvalid')) : null,
            ...modes.map(mode => h('option', { key: mode, value: mode }, t(mode)))),
          h('p', { id: id + '-mode-hint', style: { marginBottom: '20px', fontSize: '12px', lineHeight: 1.6 } }, t('modeHint')),
          h('label', { htmlFor: id, style: { display: 'block', marginBottom: '8px', fontSize: '13px', fontWeight: 500 } }, t('model')),
          h('label', { htmlFor: id + '-filter', style: { display: 'block', fontSize: '12px', marginBottom: '6px' } }, t('filter')),
          h('input', { id: id + '-filter', type: 'search', value: state.filter, placeholder: t('filterHint'), maxLength: 200, onChange: event => controller.setFilter(event.target.value), style: { display: 'block', boxSizing: 'border-box', maxWidth: '100%', width: '100%', padding: '8px', marginBottom: '8px' } }),
          h(Menu, {
            portal: true, align: 'start', autoFocus: true, minWidthFromAnchor: true,
            open, onClose: () => setOpen(false), items, selectedId: state.selectedKey,
            onSelect: key => { setOpen(false); controller.select(key); },
            anchor: h('button', {
              id, type: 'button', disabled, 'aria-haspopup': 'menu', 'aria-expanded': open,
              'aria-describedby': id + '-hint', onClick: () => setOpen(!open),
              style: { padding: '8px 12px', border: '.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', maxWidth: '100%', textAlign: 'start', overflowWrap: 'anywhere' },
            }, caption),
          }),
          h('p', { id: id + '-hint', style: { fontSize: '12px', lineHeight: 1.6 } }, t('hint')),
          notice('privacy'),
          h('button', { type: 'button', disabled: state.catalogStatus === 'loading' || state.saving, onClick: () => { void controller.refreshCatalog(); } }, t('refresh')),
          state.catalogStatus === 'loading' ? notice('loading') : null,
          state.catalogStatus === 'error' ? notice(state.catalogTimedOut ? 'catalogTimedOut' : 'catalogFailed', 'alert') : null,
          state.catalogPartial ? notice('partial') : null,
          state.catalogStatus === 'ready' && !state.candidates.some(candidate => candidate.available) ? notice('empty') : null,
          state.catalogStatus === 'ready' && state.candidates.some(candidate => candidate.available) && !state.filteredCandidates.some(candidate => candidate.available) ? notice('noMatches') : null,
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
