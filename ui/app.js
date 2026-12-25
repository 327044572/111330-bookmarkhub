(async () => {
  'use strict';

  const { $, $$, h, clear, invoke, on, toast, modal, confirm, busy, handleError, formatBytes, formatTime } = window.Kit;

  const STATUS_BADGE_MAP = {
    ok: { cls: 'ok', label: '正常' },
    redirect: { cls: 'info', label: '已跳转' },
    auth_blocked: { cls: 'warn', label: '需登录/反爬' },
    dead: { cls: 'danger', label: '死链' },
    timeout: { cls: 'warn', label: '超时' },
    error: { cls: 'danger', label: '异常' },
    skipped: { cls: '', label: '跳过' },
    canceled: { cls: '', label: '已取消' },
    unchecked: { cls: '', label: '未检测' }
  };

  const state = {
    activeView: 'scan',
    bookmarks: [],
    folders: [],
    categories: [],
    sources: [],
    selectedSources: new Set(),
    backups: [],
    checkCounts: {},
    stats: {},
    activeFolder: '__ALL__',
    browserFilter: '',
    searchText: '',
    selectedIds: new Set(),
    checkFilter: 'all',
    checkSearch: '',
    checking: false,
    dedupPreview: null,
    draggingIds: []
  };

  function statusBadge(status, labelOverride) {
    const meta = STATUS_BADGE_MAP[status] || STATUS_BADGE_MAP.unchecked;
    return h('span', { class: `kit-badge ${meta.cls}` }, labelOverride || meta.label);
  }

  function switchView(view) {
    state.activeView = view;
    for (const btn of $$('.kit-tab[data-view]')) {
      btn.classList.toggle('active', btn.dataset.view === view);
    }
    for (const sec of $$('.kit-view')) {
      sec.classList.toggle('active', sec.id === `view-${view}`);
    }
    if (view === 'check') renderCheckTable();
    if (view === 'export') {
      renderWritebackTargets();
      renderBackups();
    }
  }

  function applyState(nextState) {
    if (!nextState) return;
    state.bookmarks = Array.isArray(nextState.bookmarks) ? nextState.bookmarks : [];
    state.folders = Array.isArray(nextState.folders) ? nextState.folders : [];
    state.categories = Array.isArray(nextState.categories) ? nextState.categories : [];
    if (Array.isArray(nextState.sources) && nextState.sources.length) {
      state.sources = nextState.sources;
    }
    state.backups = Array.isArray(nextState.backups) ? nextState.backups : [];
    state.checkCounts = nextState.checkCounts || {};
    state.stats = nextState.stats || {};
    state.checking = !!nextState.checking;

    // Prune deleted ids from selection
    const validIds = new Set(state.bookmarks.map((b) => b.id));
    for (const id of Array.from(state.selectedIds)) {
      if (!validIds.has(id)) state.selectedIds.delete(id);
    }
    if (state.activeFolder !== '__ALL__' && !state.folders.some((f) => f.name === state.activeFolder)) {
      state.activeFolder = '__ALL__';
    }

    renderKpis();
    renderBrowserFilter();
    renderFolderList();
    renderFolderDatalist();
    renderBookmarkTable();
    renderCheckCounters();
    renderCheckButtons();
    renderCheckTable();
    renderWritebackTargets();
    renderBackups();
  }

  function renderKpis() {
    const s = state.stats || {};
    $('#kpi-total').textContent = String(s.total || 0);
    $('#kpi-sources').textContent = String(s.sourceCount || 0);
    $('#kpi-folders').textContent = String(s.folderCount || 0);
    $('#kpi-dups').textContent = String(s.pendingDuplicates || 0);
    $('#kpi-dead').textContent = String(s.deadCount || 0);

    const setBadge = (sel, count) => {
      const el = $(sel);
      if (!el) return;
      el.textContent = String(count || 0);
      el.classList.toggle('kit-hidden', !count);
    };
    setBadge('#tab-count-bookmarks', s.total || 0);
    setBadge('#tab-count-dead', s.deadCount || 0);
    setBadge('#tab-count-dups', s.pendingDuplicates || 0);
  }

  function renderBrowserFilter() {
    const sel = $('#bm-browser-filter');
    const prev = state.browserFilter;
    const names = new Set();
    for (const bm of state.bookmarks) {
      if (bm.browser) names.add(bm.browser);
    }
    clear(sel);
    sel.append(h('option', { value: '' }, '全部来源'));
    for (const n of Array.from(names).sort((a, b) => a.localeCompare(b, 'zh-CN'))) {
      sel.append(h('option', { value: n }, n));
    }
    if (names.has(prev)) sel.value = prev;
    else {
      sel.value = '';
      state.browserFilter = '';
    }
  }

  function renderFolderDatalist() {
    const dl = $('#bm-folder-datalist');
    clear(dl);
    const set = new Set(state.categories.concat(state.folders.map((f) => f.name)));
    for (const name of set) {
      dl.append(h('option', { value: name }));
    }
  }

  function bindFolderDropTarget(el, folderName) {
    el.addEventListener('dragover', (e) => {
      if (!state.draggingIds.length) return;
      e.preventDefault();
      el.classList.add('drag-over');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
    el.addEventListener('drop', async (e) => {
      el.classList.remove('drag-over');
      if (!state.draggingIds.length) return;
      e.preventDefault();
      const ids = state.draggingIds.slice();
      state.draggingIds = [];
      try {
        const res = await invoke('bookmarks:move', { ids, folder: folderName });
        applyState(res.state);
        toast(`已移动 ${res.moved} 条书签到「${res.folder}」`, 'ok');
      } catch (err) {
        handleError(err);
      }
    });
  }

  function renderFolderList() {
    const wrap = $('#folder-list');
    clear(wrap);
    const allBtn = h('button', {
      class: `bm-folder-item ${state.activeFolder === '__ALL__' ? 'active' : ''}`,
      onClick: () => {
        state.activeFolder = '__ALL__';
        renderFolderList();
        renderBookmarkTable();
      }
    },
      h('span', { class: 'bm-folder-name' }, '全部书签'),
      h('span', { class: 'bm-folder-count' }, String(state.bookmarks.length)));
    wrap.append(allBtn);

    for (const f of state.folders) {
      const btn = h('button', {
        class: `bm-folder-item ${state.activeFolder === f.name ? 'active' : ''}`,
        title: `${f.name}（双击重命名，拖入书签可移动至此）`,
        onClick: () => {
          state.activeFolder = f.name;
          renderFolderList();
          renderBookmarkTable();
        },
        onDblclick: () => promptRenameFolder(f.name)
      },
        h('span', { class: 'bm-folder-name' }, f.name),
        h('span', { class: 'bm-folder-count' }, String(f.count)));
      bindFolderDropTarget(btn, f.name);
      wrap.append(btn);
    }
  }

  async function promptRenameFolder(oldName) {
    const input = h('input', { class: 'kit-input', value: oldName, placeholder: '输入新文件夹名称' });
    const ok = await modal({
      title: '重命名文件夹',
      body: h('div', { class: 'kit-field' },
        h('label', null, `将「${oldName}」重命名为：`),
        input),
      actions: [
        { text: '取消', value: false },
        { text: '保存', kind: 'primary', value: true }
      ]
    });
    if (!ok) return;
    const newName = input.value.trim();
    if (!newName || newName === oldName) return;
    try {
      const res = await invoke('bookmarks:renameFolder', { oldName, newName });
      if (state.activeFolder === oldName) state.activeFolder = res.folder;
      applyState(res.state);
      toast(`已重命名 ${res.renamed} 条书签的文件夹`, 'ok');
    } catch (err) {
      handleError(err);
    }
  }

  function filteredBookmarks() {
    const q = state.searchText.trim().toLowerCase();
    return state.bookmarks.filter((bm) => {
      if (state.activeFolder !== '__ALL__' && bm.folder !== state.activeFolder) return false;
      if (state.browserFilter && bm.browser !== state.browserFilter) return false;
      if (q) {
        const hay = `${bm.title} ${bm.url} ${bm.folder} ${(bm.sources || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function updateBatchBar() {
    const bar = $('#bm-batch-bar');
    const count = state.selectedIds.size;
    bar.classList.toggle('kit-hidden', count === 0);
    $('#bm-batch-count').textContent = `已选 ${count} 条`;
    $('#bm-selection-info').textContent = count > 0 ? `已选 ${count} 条` : `共 ${filteredBookmarks().length} 条`;
  }

  async function openEditModal(bm) {
    const titleEl = h('input', { class: 'kit-input', value: bm.title });
    const urlEl = h('input', { class: 'kit-input', value: bm.url });
    const folderEl = h('input', { class: 'kit-input', value: bm.folder, list: 'bm-folder-datalist' });
    const tagsEl = h('input', { class: 'kit-input', value: (bm.tags || []).join(', '), placeholder: '逗号分隔多个标签' });

    const body = h('div', { class: 'kit-stack', style: { gap: '10px' } },
      h('div', { class: 'kit-field' }, h('label', null, '标题'), titleEl),
      h('div', { class: 'kit-field' }, h('label', null, '网址'), urlEl),
      h('div', { class: 'kit-field' }, h('label', null, '文件夹'), folderEl),
      h('div', { class: 'kit-field' }, h('label', null, '标签'), tagsEl));

    const ok = await modal({
      title: '编辑书签',
      body,
      actions: [
        { text: '取消', value: false },
        { text: '保存修改', kind: 'primary', value: true }
      ]
    });
    if (!ok) return;
    try {
      const res = await invoke('bookmarks:update', {
        id: bm.id,
        patch: {
          title: titleEl.value,
          url: urlEl.value,
          folder: folderEl.value,
          tags: tagsEl.value
        }
      });
      applyState(res.state);
      toast('已更新书签', 'ok');
    } catch (err) {
      handleError(err);
    }
  }

  function renderBookmarkTable() {
    const wrap = $('#bm-table-wrap');
    clear(wrap);
    const list = filteredBookmarks();
    updateBatchBar();

    if (!state.bookmarks.length) {
      wrap.append(h('div', { class: 'kit-empty' },
        h('div', { class: 'kit-empty-title' }, '尚未导入任何书签'),
        h('div', null, '点击上方「一键扫描本机浏览器」只读扫描 Chrome / Edge / Brave / Vivaldi / Opera / 360 / QQ / Firefox，或直接拖拽书签文件进来。')));
      return;
    }

    if (!list.length) {
      wrap.append(h('div', { class: 'kit-empty' },
        h('div', { class: 'kit-empty-title' }, '没有匹配的书签'),
        h('div', null, '尝试调整搜索关键词、来源浏览器或文件夹筛选。')));
      return;
    }

    const displayLimit = 400;
    const shown = list.slice(0, displayLimit);
    const allChecked = shown.length > 0 && shown.every((b) => state.selectedIds.has(b.id));

    const masterCheck = h('input', {
      type: 'checkbox',
      checked: allChecked,
      onChange: (e) => {
        if (e.target.checked) shown.forEach((b) => state.selectedIds.add(b.id));
        else shown.forEach((b) => state.selectedIds.delete(b.id));
        renderBookmarkTable();
      }
    });

    const tbody = h('tbody');
    for (const bm of shown) {
      const rowCheck = h('input', {
        type: 'checkbox',
        checked: state.selectedIds.has(bm.id),
        onChange: (e) => {
          if (e.target.checked) state.selectedIds.add(bm.id);
          else state.selectedIds.delete(bm.id);
          updateBatchBar();
        }
      });

      const tr = h('tr', {
        class: 'bm-row-draggable',
        draggable: 'true',
        onDragstart: (e) => {
          state.draggingIds = state.selectedIds.has(bm.id)
            ? Array.from(state.selectedIds)
            : [bm.id];
          tr.classList.add('dragging');
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', bm.id);
          }
        },
        onDragend: () => {
          tr.classList.remove('dragging');
          state.draggingIds = [];
        }
      },
        h('td', { style: { width: '36px' } }, rowCheck),
        h('td', null,
          h('div', { class: 'bm-row-title', title: bm.title }, bm.title),
          h('div', { class: 'bm-row-url', title: bm.url }, bm.url)),
        h('td', { style: { width: '165px' } },
          h('button', {
            class: 'bm-folder-tag',
            title: `点击修改文件夹：${bm.folder}`,
            onClick: () => openEditModal(bm)
          }, bm.folder)),
        h('td', { style: { width: '120px' } },
          h('span', { class: 'kit-muted', style: { fontSize: '12px' }, title: (bm.sources || []).join('\n') },
            (bm.sources && bm.sources.length > 1) ? `${bm.sources[0]} +${bm.sources.length - 1}` : (bm.sources && bm.sources[0]) || bm.browser)),
        h('td', { style: { width: '98px' } }, statusBadge(bm.status, bm.statusLabel)),
        h('td', { style: { width: '130px', whiteSpace: 'nowrap' } },
          h('div', { class: 'kit-row', style: { gap: '4px' } },
            h('button', { class: 'kit-btn sm ghost', onClick: () => openEditModal(bm) }, '编辑'),
            h('button', {
              class: 'kit-btn sm ghost danger',
              onClick: async () => {
                try {
                  const res = await invoke('bookmarks:delete', { ids: [bm.id] });
                  applyState(res.state);
                } catch (err) {
                  handleError(err);
                }
              }
            }, '删除'))));
      tbody.append(tr);
    }

    const table = h('table', { class: 'kit-table' },
      h('thead', null,
        h('tr', null,
          h('th', { style: { width: '36px' } }, masterCheck),
          h('th', null, '标题与网址'),
          h('th', { style: { width: '165px' } }, '文件夹'),
          h('th', { style: { width: '120px' } }, '来源'),
          h('th', { style: { width: '98px' } }, '状态'),
          h('th', { style: { width: '130px' } }, '操作'))),
      tbody);

    wrap.append(table);
    if (list.length > displayLimit) {
      wrap.append(h('div', { class: 'kit-muted', style: { padding: '8px 14px', fontSize: '12px' } },
        `仅展示前 ${displayLimit} 条（共匹配 ${list.length} 条），请输入搜索词或按文件夹筛选。`));
    }
  }

  function renderDiscoveredSources() {
    const panel = $('#sources-panel');
    const grid = $('#sources-grid');
    clear(grid);
    panel.classList.remove('kit-hidden');
    $('#sources-summary').textContent = `发现 ${state.sources.length} 个书签文件 · 全程只读扫描`;

    if (!state.sources.length) {
      grid.append(h('div', { class: 'kit-muted' }, '未在默认目录检测到本机浏览器书签文件，可点击「导入文件」或直接拖拽文件导入。'));
      return;
    }

    for (const src of state.sources) {
      const checked = state.selectedSources.has(src.id);
      const cb = h('input', {
        type: 'checkbox',
        checked,
        onChange: (e) => {
          if (e.target.checked) state.selectedSources.add(src.id);
          else state.selectedSources.delete(src.id);
        }
      });
      const countText = src.estimatedCount >= 0 ? `${src.estimatedCount} 条` : formatBytes(src.sizeBytes);
      const card = h('label', { class: 'bm-source-card' },
        cb,
        h('div', { class: 'bm-source-body' },
          h('div', { class: 'bm-source-title' }, `${src.browser} · ${src.profile}`),
          h('div', { class: 'bm-source-meta' },
            h('span', { class: 'kit-badge ok' }, '只读'),
            h('span', null, src.format),
            h('span', null, countText)),
          h('div', { class: 'bm-source-path', title: src.filePath }, src.filePath)));
      grid.append(card);
    }
  }

  // ---------------- 页签 2：死链检测 ----------------

  function renderCheckCounters() {
    const c = state.checkCounts || {};
    $('#cnt-all').textContent = String(c.all || 0);
    $('#cnt-dead').textContent = String(c.dead || 0);
    $('#cnt-auth').textContent = String(c.auth_blocked || 0);
    $('#cnt-redirect').textContent = String(c.redirect || 0);
    $('#cnt-timeout').textContent = String(c.timeout || 0);
    $('#cnt-error').textContent = String(c.error || 0);
    $('#cnt-ok').textContent = String(c.ok || 0);
    $('#cnt-skipped').textContent = String(c.skipped || 0);
  }

  function renderCheckButtons() {
    const c = state.checkCounts || {};
    $('#btn-check-start').classList.toggle('kit-hidden', state.checking);
    $('#btn-check-cancel').classList.toggle('kit-hidden', !state.checking);
    $('#btn-clean-dead').disabled = state.checking || !(c.dead > 0);
    $('#btn-apply-redirects').disabled = state.checking || !(c.redirect > 0);
    $('#btn-recheck-failed').disabled = state.checking || !((c.timeout || 0) + (c.error || 0) > 0);
  }

  function renderCheckTable() {
    const wrap = $('#chk-table-wrap');
    clear(wrap);
    const q = state.checkSearch.trim().toLowerCase();
    const list = state.bookmarks.filter((bm) => {
      const st = bm.status || 'unchecked';
      if (state.checkFilter !== 'all' && st !== state.checkFilter) return false;
      if (q) {
        const hay = `${bm.title} ${bm.url} ${bm.finalUrl || ''} ${bm.errorMessage || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    $('#chk-summary-sub').textContent = `当前筛选 ${list.length} 条`;

    if (!list.length) {
      wrap.append(h('div', { class: 'kit-empty' },
        h('div', { class: 'kit-empty-title' }, '暂无匹配检测结果'),
        h('div', null, state.bookmarks.length ? '点击「开始检测」高并发检测死链，或切换状态筛选。' : '请先在「书签扫描与整理」导入书签。')));
      return;
    }

    const tbody = h('tbody');
    for (const bm of list.slice(0, 400)) {
      const detail = bm.status === 'redirect' && bm.finalUrl
        ? h('div', { class: 'bm-redirect-note', title: bm.finalUrl }, `-> ${bm.finalUrl}`)
        : (bm.errorMessage ? h('div', { class: 'bm-err-note', title: bm.errorMessage }, bm.errorMessage) : h('span', { class: 'kit-muted' }, '-'));

      tbody.append(h('tr', null,
        h('td', { style: { width: '110px' } }, statusBadge(bm.status, bm.statusLabel)),
        h('td', { class: 'num kit-mono', style: { width: '68px' } }, bm.httpStatus ? String(bm.httpStatus) : '-'),
        h('td', { class: 'num kit-mono', style: { width: '74px' } }, bm.latencyMs ? `${bm.latencyMs}ms` : '-'),
        h('td', null,
          h('div', { class: 'bm-row-title', title: bm.title }, bm.title),
          h('div', { class: 'bm-row-url', title: bm.url }, bm.url)),
        h('td', { style: { width: '260px' } }, detail),
        h('td', { style: { width: '132px', whiteSpace: 'nowrap' } },
          h('div', { class: 'kit-row', style: { gap: '4px' } },
            h('button', {
              class: 'kit-btn sm ghost',
              onClick: () => invoke('kit:open.external', { url: bm.url }).catch(handleError)
            }, '访问'),
            h('button', {
              class: 'kit-btn sm ghost danger',
              onClick: async () => {
                try {
                  const res = await invoke('bookmarks:delete', { ids: [bm.id] });
                  applyState(res.state);
                } catch (err) {
                  handleError(err);
                }
              }
            }, '删除')))));
    }

    wrap.append(h('table', { class: 'kit-table' },
      h('thead', null,
        h('tr', null,
          h('th', { style: { width: '110px' } }, '判定'),
          h('th', { class: 'num', style: { width: '68px' } }, '状态码'),
          h('th', { class: 'num', style: { width: '74px' } }, '耗时'),
          h('th', null, '书签标题与网址'),
          h('th', { style: { width: '260px' } }, '跳转目标 / 原因'),
          h('th', { style: { width: '132px' } }, '操作'))),
      tbody));
  }

  // ---------------- 页签 3：去重与导出搬家 ----------------

  function readDedupOptions() {
    return {
      stripTracking: $('#opt-strip-tracking').checked,
      ignoreProtocol: $('#opt-ignore-protocol').checked,
      ignoreTrailingSlash: $('#opt-ignore-slash').checked,
      ignoreWww: $('#opt-ignore-www').checked,
      ignoreHash: $('#opt-ignore-hash').checked
    };
  }

  async function runDedupPreview() {
    try {
      const res = await invoke('bookmarks:dedupPreview', { options: readDedupOptions() });
      state.dedupPreview = res;
      const st = res.stats || {};
      const statsBar = $('#dedup-stats-bar');
      statsBar.classList.remove('kit-hidden');
      statsBar.textContent = `总计 ${st.inputCount || 0} 条 · 去重后保留 ${st.uniqueCount || 0} 条 · 可节省 ${st.duplicatesRemoved || 0} 条精确重复（${st.exactGroupCount || 0} 组）· 另发现 ${st.nearGroupCount || 0} 组相近链接`;
      $('#btn-dedup-apply').disabled = !(st.duplicatesRemoved > 0);
      $('#tab-count-dups').textContent = String(st.duplicatesRemoved || 0);
      $('#tab-count-dups').classList.toggle('kit-hidden', !(st.duplicatesRemoved > 0));
      $('#kpi-dups').textContent = String(st.duplicatesRemoved || 0);

      const wrap = $('#dedup-preview-wrap');
      clear(wrap);
      if (!res.exactDuplicates.length && !res.nearDuplicates.length) {
        wrap.append(h('div', { class: 'kit-empty', style: { padding: '24px' } }, '当前书签库非常干净，没有发现重复链接。'));
        return;
      }

      const tbody = h('tbody');
      for (const grp of res.exactDuplicates.slice(0, 120)) {
        tbody.append(h('tr', null,
          h('td', { style: { width: '80px' } }, h('span', { class: 'kit-badge brand' }, `重复 x${grp.count}`)),
          h('td', null,
            h('div', { class: 'bm-row-title', title: grp.kept.title }, grp.kept.title),
            h('div', { class: 'bm-row-url', title: grp.canonicalUrl }, grp.canonicalUrl)),
          h('td', { style: { width: '160px' } }, h('span', { class: 'bm-folder-tag' }, grp.kept.folder)),
          h('td', { style: { width: '220px' } }, h('span', { class: 'kit-muted', style: { fontSize: '12px' } }, grp.sources.join('、')))));
      }
      if (res.exactDuplicates.length) {
        wrap.append(h('table', { class: 'kit-table' },
          h('thead', null,
            h('tr', null,
              h('th', { style: { width: '80px' } }, '合并'),
              h('th', null, '保留最佳标题与规范网址'),
              h('th', { style: { width: '160px' } }, '保留文件夹'),
              h('th', { style: { width: '220px' } }, '涉及来源'))),
          tbody));
      } else {
        wrap.append(h('div', { class: 'kit-muted', style: { padding: '14px' } },
          `无精确重复；另有 ${res.nearDuplicates.length} 组同域名路径但参数不同的相近链接未自动合并。`));
      }
    } catch (err) {
      handleError(err);
    }
  }

  function renderWritebackTargets() {
    const sel = $('#writeback-target-select');
    const prev = sel.value;
    clear(sel);
    const writable = state.sources.filter((s) => s.writableTarget);
    if (!writable.length) {
      sel.append(h('option', { value: '' }, '请先在第一页扫描本机浏览器，选择要写回的 Chromium Bookmarks 目标…'));
      return;
    }
    sel.append(h('option', { value: '' }, '请选择写回目标（默认不写回，写入前强制创建 .bak 快照）…'));
    for (const s of writable) {
      sel.append(h('option', { value: s.filePath }, `${s.browser} · ${s.profile} — ${s.filePath}`));
    }
    if (prev && writable.some((s) => s.filePath === prev)) sel.value = prev;
  }

  function renderBackups() {
    const wrap = $('#backups-list-wrap');
    clear(wrap);
    if (!state.backups.length) {
      wrap.append(h('div', { class: 'kit-muted', style: { fontSize: '12px' } }, '尚无写入快照记录。'));
      return;
    }
    const tbody = h('tbody');
    for (const bk of state.backups.slice(0, 20)) {
      tbody.append(h('tr', null,
        h('td', { style: { width: '150px', fontSize: '12px' } }, formatTime(bk.createdAt)),
        h('td', { class: 'kit-mono', style: { fontSize: '11.5px' }, title: bk.backupPath }, bk.backupPath),
        h('td', { class: 'num', style: { width: '80px', fontSize: '12px' } }, formatBytes(bk.bytes)),
        h('td', { style: { width: '84px' } },
          h('button', {
            class: 'kit-btn sm',
            onClick: async () => {
              const ok = await confirm({
                title: '确认恢复快照',
                message: `确定将快照恢复到：\n${bk.originalPath}\n恢复前会再次备份当前文件。`,
                okText: '确认恢复',
                danger: true
              });
              if (!ok) return;
              try {
                const res = await invoke('backups:restore', { backupPath: bk.backupPath, targetPath: bk.originalPath });
                applyState(res.state);
                toast('已恢复快照', 'ok');
              } catch (err) {
                handleError(err);
              }
            }
          }, '恢复'))));
    }
    wrap.append(h('table', { class: 'kit-table' },
      h('thead', null,
        h('tr', null,
          h('th', { style: { width: '150px' } }, '时间'),
          h('th', null, '快照路径 (.bak)'),
          h('th', { class: 'num', style: { width: '80px' } }, '大小'),
          h('th', { style: { width: '84px' } }, '操作'))),
      tbody));
  }

  // ---------------- 事件绑定 ----------------

  function bindUi() {
    for (const btn of $$('.kit-tab[data-view]')) {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    }

    // 扫描本机浏览器（只读）
    $('#btn-discover-browsers').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const res = await invoke('browsers:discover');
      state.sources = res.sources || [];
      state.selectedSources = new Set(state.sources.filter((s) => s.format !== 'firefox-sqlite').map((s) => s.id));
      renderDiscoveredSources();
      renderWritebackTargets();
      toast(`只读扫描完成，共发现 ${state.sources.length} 个浏览器书签来源`, state.sources.length ? 'ok' : 'warn');
    }));

    $('#btn-sources-toggle-all').addEventListener('click', () => {
      if (state.selectedSources.size === state.sources.length) state.selectedSources.clear();
      else state.selectedSources = new Set(state.sources.map((s) => s.id));
      renderDiscoveredSources();
    });

    $('#btn-sources-close').addEventListener('click', () => {
      $('#sources-panel').classList.add('kit-hidden');
    });

    $('#btn-import-selected-sources').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const selected = state.sources.filter((s) => state.selectedSources.has(s.id));
      if (!selected.length) return toast('请先勾选至少一个浏览器来源', 'warn');
      const res = await invoke('browsers:import', { sources: selected });
      applyState(res.state);
      const errMsg = res.errors && res.errors.length ? `，${res.errors.length} 个失败` : '';
      toast(`已只读导入 ${res.importedCount} 条书签${errMsg}`, res.errors && res.errors.length ? 'warn' : 'ok');
    }));

    // 手动文件导入
    $('#btn-import-files').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const res = await invoke('files:pickAndImport');
      if (res.canceled) return;
      applyState(res.state);
      const errMsg = res.errors && res.errors.length ? `，${res.errors.length} 个失败` : '';
      toast(`已导入 ${res.importedCount} 条书签${errMsg}`, res.errors && res.errors.length ? 'warn' : 'ok');
    }));

    // 自动分类
    $('#btn-auto-categorize').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const mode = $('#autocat-mode').value;
      const res = await invoke('bookmarks:autoCategorize', { mode });
      applyState(res.state);
      toast(`智能分类完成，共整理 ${res.updated} 条书签`, 'ok');
    }));

    // 清空工作区
    $('#btn-clear-all').addEventListener('click', async () => {
      if (!state.bookmarks.length) return;
      const ok = await confirm({
        title: '清空工作区',
        message: '仅清空本工具工作区列表，不会修改您任何真实浏览器的书签文件。确定继续吗？',
        okText: '确认清空',
        danger: true
      });
      if (!ok) return;
      const res = await invoke('bookmarks:clear');
      state.selectedIds.clear();
      applyState(res.state);
      toast('已清空工作区', 'ok');
    });

    // 新建分类文件夹并移入选中书签
    $('#btn-new-folder').addEventListener('click', async () => {
      const input = h('input', { class: 'kit-input', placeholder: '例如：AI / 常用工具' });
      const ok = await modal({
        title: '新建文件夹并移动选中项',
        body: h('div', { class: 'kit-field' },
          h('label', null, '输入文件夹名称（支持「一级 / 二级」层级）：'),
          input),
        actions: [
          { text: '取消', value: false },
          { text: '确定', kind: 'primary', value: true }
        ]
      });
      if (!ok) return;
      const name = input.value.trim();
      if (!name) return;
      if (!state.selectedIds.size) return toast('请先勾选要移入该文件夹的书签', 'warn');
      const res = await invoke('bookmarks:move', { ids: Array.from(state.selectedIds), folder: name });
      state.activeFolder = res.folder;
      applyState(res.state);
      toast(`已移动 ${res.moved} 条到「${res.folder}」`, 'ok');
    });

    $('#bm-search').addEventListener('input', (e) => {
      state.searchText = e.target.value;
      renderBookmarkTable();
    });
    $('#bm-browser-filter').addEventListener('change', (e) => {
      state.browserFilter = e.target.value;
      renderBookmarkTable();
    });

    $('#btn-batch-move').addEventListener('click', async () => {
      const folder = $('#bm-move-target').value.trim();
      if (!folder) return toast('请输入目标文件夹名称', 'warn');
      const res = await invoke('bookmarks:move', { ids: Array.from(state.selectedIds), folder });
      state.selectedIds.clear();
      applyState(res.state);
      toast(`已移动 ${res.moved} 条到「${res.folder}」`, 'ok');
    });

    $('#btn-batch-delete').addEventListener('click', async () => {
      const count = state.selectedIds.size;
      if (!count) return;
      const ok = await confirm({
        title: '批量删除书签',
        message: `确定从工作区删除选中的 ${count} 条书签？`,
        okText: '删除',
        danger: true
      });
      if (!ok) return;
      const res = await invoke('bookmarks:delete', { ids: Array.from(state.selectedIds) });
      state.selectedIds.clear();
      applyState(res.state);
      toast(`已删除 ${res.removed} 条书签`, 'ok');
    });

    $('#btn-batch-clear').addEventListener('click', () => {
      state.selectedIds.clear();
      renderBookmarkTable();
    });

    // 死链检测
    $('#btn-check-start').addEventListener('click', async () => {
      if (!state.bookmarks.length) return toast('请先导入书签', 'warn');
      const payload = {
        concurrency: Number($('#chk-concurrency').value) || 12,
        timeoutMs: (Number($('#chk-timeout').value) || 6) * 1000,
        perDomainDelayMs: Number($('#chk-delay').value),
        onlyUnchecked: $('#chk-only-unchecked').checked
      };
      try {
        const res = await invoke('check:start', payload);
        if (!res.started) {
          toast(res.message || '没有可检测项', 'warn');
          return;
        }
        state.checking = true;
        renderCheckButtons();
        $('#chk-progress-bar').className = 'kit-progress';
        $('#chk-progress-bar').firstChild.style.width = '0%';
        $('#chk-progress-num').textContent = `0 / ${res.total}`;
        $('#chk-progress-text').textContent = `正在并发检测 ${res.total} 条书签…`;
      } catch (err) {
        handleError(err);
      }
    });

    $('#btn-check-cancel').addEventListener('click', async () => {
      await invoke('check:cancel');
      $('#chk-progress-text').textContent = '正在中止剩余请求…';
    });

    for (const chip of $$('#chk-status-pills .kit-chip[data-status]')) {
      chip.addEventListener('click', () => {
        state.checkFilter = chip.dataset.status;
        for (const el of $$('#chk-status-pills .kit-chip[data-status]')) {
          el.classList.toggle('active', el === chip);
        }
        renderCheckTable();
      });
    }

    $('#chk-search').addEventListener('input', (e) => {
      state.checkSearch = e.target.value;
      renderCheckTable();
    });

    $('#btn-clean-dead').addEventListener('click', async () => {
      const deadIds = state.bookmarks.filter((b) => b.status === 'dead').map((b) => b.id);
      if (!deadIds.length) return;
      const ok = await confirm({
        title: '一键清理死链',
        message: `将清理 ${deadIds.length} 条已确认死链（404 / 410 / 域名无法解析等），不会删除「需登录/反爬」条目。确认继续？`,
        okText: '清理死链',
        danger: true
      });
      if (!ok) return;
      const res = await invoke('bookmarks:delete', { ids: deadIds });
      applyState(res.state);
      toast(`已清理 ${res.removed} 条死链`, 'ok');
    });

    $('#btn-apply-redirects').addEventListener('click', async () => {
      const res = await invoke('check:applyRedirects', {});
      applyState(res.state);
      toast(`已将 ${res.updated} 条跳转链接更新为目标地址`, 'ok');
    });

    $('#btn-recheck-failed').addEventListener('click', async () => {
      const ids = state.bookmarks.filter((b) => b.status === 'timeout' || b.status === 'error').map((b) => b.id);
      if (!ids.length) return;
      const res = await invoke('check:start', {
        ids,
        concurrency: Number($('#chk-concurrency').value) || 8,
        timeoutMs: Math.max(8, Number($('#chk-timeout').value) || 6) * 1000,
        perDomainDelayMs: Number($('#chk-delay').value)
      });
      if (res.started) {
        state.checking = true;
        renderCheckButtons();
        $('#chk-progress-text').textContent = `正在重试 ${res.total} 条异常/超时链接…`;
      }
    });

    // 检测进度推送
    on('check:progress', (p) => {
      if (!p) return;
      const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
      $('#chk-progress-bar').firstChild.style.width = `${pct}%`;
      $('#chk-progress-num').textContent = `${p.done} / ${p.total}`;
      const c = p.counts || {};
      $('#chk-progress-text').textContent =
        `正常 ${c.ok || 0} · 跳转 ${c.redirect || 0} · 需登录/反爬 ${c.auth_blocked || 0} · 死链 ${c.dead || 0} · 超时 ${c.timeout || 0}`;
    });

    on('check:done', (payload) => {
      state.checking = false;
      if (payload && payload.state) applyState(payload.state);
      else renderCheckButtons();
      if (payload && payload.error) {
        $('#chk-progress-text').textContent = `检测异常：${payload.error}`;
        toast(`检测失败：${payload.error}`, 'danger');
      } else if (payload && payload.summary) {
        const s = payload.summary;
        const c = s.counts || {};
        $('#chk-progress-text').textContent = s.canceled
          ? `已取消检测：完成 ${s.checked}/${s.total} 条`
          : `检测完成：正常 ${c.ok || 0} · 已跳转 ${c.redirect || 0} · 需登录/反爬 ${c.auth_blocked || 0} · 死链 ${c.dead || 0} · 超时 ${c.timeout || 0}`;
        toast(s.canceled ? '已停止死链检测' : `检测完成，共检出 ${c.dead || 0} 条死链`, s.canceled ? 'warn' : 'ok');
      }
    });

    // 去重
    for (const id of ['opt-strip-tracking', 'opt-ignore-protocol', 'opt-ignore-slash', 'opt-ignore-www', 'opt-ignore-hash']) {
      $(`#${id}`).addEventListener('change', () => runDedupPreview());
    }
    $('#btn-dedup-preview').addEventListener('click', () => runDedupPreview());
    $('#btn-dedup-apply').addEventListener('click', async () => {
      const res = await invoke('bookmarks:dedupApply', { options: readDedupOptions() });
      applyState(res.state);
      await runDedupPreview();
      toast(`合并去重完成，共节省 ${res.stats.duplicatesRemoved} 条重复书签`, 'ok');
    });

    // 导出与预览
    for (const btn of $$('[data-export-format]')) {
      btn.addEventListener('click', (e) => busy(e.currentTarget, async () => {
        const format = btn.dataset.exportFormat;
        const res = await invoke('export:save', {
          format,
          excludeDead: $('#exp-exclude-dead').checked
        });
        if (res.canceled) return;
        applyState(res.state);
        toast(`已导出 ${res.saved.count} 条书签到 ${res.saved.filePath}`, 'ok', 3600);
      }));
    }

    for (const btn of $$('[data-preview-format]')) {
      btn.addEventListener('click', (e) => busy(e.currentTarget, async () => {
        const format = btn.dataset.previewFormat;
        const res = await invoke('export:preview', {
          format,
          excludeDead: $('#exp-exclude-dead').checked
        });
        await modal({
          title: `导出预览 · ${format.toUpperCase()}（共 ${formatBytes(res.totalBytes)}${res.truncated ? '，已截断预览' : ''}）`,
          wide: true,
          body: h('pre', { class: 'bm-preview-pre' }, res.preview),
          actions: [{ text: '关闭', kind: 'primary', value: true }]
        });
      }));
    }

    // 可选写回 Chromium 浏览器（强制备份）
    $('#btn-writeback-browser').addEventListener('click', async () => {
      const targetPath = $('#writeback-target-select').value;
      if (!targetPath) return toast('请先选择目标 Chromium Bookmarks 文件', 'warn');
      if (!state.bookmarks.length) return toast('当前工作区没有可写回的书签', 'warn');
      const ok = await confirm({
        title: '确认备份并写回浏览器',
        message: `即将写回：\n${targetPath}\n\n请确认已完全关闭该浏览器。写入前将自动生成带时间戳的 .bak 快照备份。`,
        okText: '确认备份并写回',
        danger: true
      });
      if (!ok) return;
      try {
        const res = await invoke('export:writeBrowser', {
          targetPath,
          excludeDead: $('#exp-exclude-dead').checked,
          confirmed: true
        });
        applyState(res.state);
        toast(`已创建快照并写回 ${res.result.count} 条书签`, 'ok', 3600);
      } catch (err) {
        handleError(err);
      }
    });

    $('#btn-open-backups').addEventListener('click', () => invoke('backups:openDir').catch(handleError));

    // 全局文件拖放导入
    const overlay = $('#drop-overlay');
    let dragDepth = 0;
    document.addEventListener('dragenter', (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
        dragDepth++;
        overlay.classList.remove('kit-hidden');
      }
    });
    document.addEventListener('dragover', (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
        e.preventDefault();
      }
    });
    document.addEventListener('dragleave', () => {
      if (dragDepth > 0) dragDepth--;
      if (dragDepth === 0) overlay.classList.add('kit-hidden');
    });
    document.addEventListener('drop', async (e) => {
      if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
      e.preventDefault();
      dragDepth = 0;
      overlay.classList.add('kit-hidden');
      const paths = [];
      for (const file of Array.from(e.dataTransfer.files)) {
        const p = (window.__bookmarkFiles && window.__bookmarkFiles.getPathForFile(file)) || file.path || '';
        if (p) paths.push(p);
      }
      if (!paths.length) return;
      try {
        const res = await invoke('files:importPaths', { paths });
        applyState(res.state);
        toast(`已只读导入 ${res.importedCount} 条书签`, res.errors && res.errors.length ? 'warn' : 'ok');
      } catch (err) {
        handleError(err);
      }
    });
  }

  async function refreshAccount() {
    const el = $('#footer-account');
    if (!el) return;
    try {
      const s = await invoke('me');
      if (!s || !s.loggedIn) {
        el.textContent = '客户端未登录（本地书签搬家与死链检测离线可用）';
        return;
      }
      const plan = s.membership && s.membership.active ? `会员：${s.membership.planName || '有效'}` : '普通用户';
      el.textContent = `客户端账号：${(s.user && s.user.displayName) || '已登录'}（${plan}${s.offline ? '，离线' : ''}）`;
    } catch (e) {
      el.textContent = '';
    }
  }

  // 启动
  await window.Kit.init();
  bindUi();
  on('license', () => refreshAccount());
  const initialState = await invoke('state:get');
  applyState(initialState);
  await refreshAccount();
  window.__appReady = true;
})();
