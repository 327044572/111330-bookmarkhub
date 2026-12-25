'use strict';

const fs = require('fs');
const path = require('path');
const electron = require('electron');
const { createApp } = require('./kit/main/app');
const { parseBookmarkFile } = require('./lib/parsers');
const { discoverBrowsers, importFromSource } = require('./lib/browsers');
const {
  CATEGORIES,
  deduplicateBookmarks,
  autoCategorizeAll,
  buildFolderTree,
  moveBookmarksToFolder,
  renameFolder,
  deleteBookmarksByIds,
  assignUniqueIds
} = require('./lib/organizer');
const { LinkChecker } = require('./lib/link_checker');
const {
  renderExport,
  saveExportFile,
  writeChromiumBookmarks,
  createBackupSnapshot
} = require('./lib/exporter');
const { BookmarkStore } = require('./lib/store');

function computeCheckCounts(bookmarks) {
  const counts = {
    all: 0,
    ok: 0,
    redirect: 0,
    auth_blocked: 0,
    dead: 0,
    timeout: 0,
    error: 0,
    skipped: 0,
    canceled: 0,
    unchecked: 0
  };
  for (const bm of bookmarks) {
    counts.all++;
    const st = bm && bm.status ? bm.status : 'unchecked';
    if (counts[st] !== undefined) counts[st]++;
    else counts.unchecked++;
  }
  return counts;
}

function buildStateSummary(store, checker) {
  const st = store.get();
  const bookmarks = st.bookmarks || [];
  const folders = buildFolderTree(bookmarks);
  const dedup = deduplicateBookmarks(bookmarks);
  const checkCounts = computeCheckCounts(bookmarks);
  const sourceSet = new Set();
  for (const bm of bookmarks) {
    if (Array.isArray(bm.sources) && bm.sources.length) {
      for (const s of bm.sources) sourceSet.add(s);
    } else if (bm.browser) {
      sourceSet.add(bm.browser);
    }
  }
  return {
    bookmarks,
    folders,
    categories: CATEGORIES,
    sources: st.sources || [],
    backups: st.backups || [],
    exports: st.exports || [],
    checking: checker.isRunning(),
    checkCounts,
    lastCheck: st.lastCheck,
    stats: {
      total: bookmarks.length,
      sourceCount: sourceSet.size,
      folderCount: folders.length,
      pendingDuplicates: dedup.stats.duplicatesRemoved,
      nearGroupCount: dedup.stats.nearGroupCount,
      deadCount: checkCounts.dead
    }
  };
}

function exportFormatMeta(format) {
  const fmt = String(format || 'html').toLowerCase();
  if (fmt === 'json') {
    return { ext: 'json', name: 'bookmarks-clean.json', filters: [{ name: 'JSON 文件', extensions: ['json'] }] };
  }
  if (fmt === 'csv') {
    return { ext: 'csv', name: 'bookmarks-clean.csv', filters: [{ name: 'CSV 表格', extensions: ['csv'] }] };
  }
  if (fmt === 'md' || fmt === 'markdown') {
    return { ext: 'md', name: 'bookmarks-clean.md', filters: [{ name: 'Markdown 文档', extensions: ['md'] }] };
  }
  return { ext: 'html', name: 'bookmarks.html', filters: [{ name: 'Netscape 书签 HTML', extensions: ['html', 'htm'] }] };
}

module.exports = createApp({
  title: '跨浏览器书签搬家与死链清理',
  page: 'ui/index.html',
  width: 1180,
  height: 760,
  minWidth: 920,
  minHeight: 620,
  tools: [],
  setup(app) {
    const store = new BookmarkStore(app.dataDir);
    const checker = new LinkChecker();
    let activeRunId = 0;

    // 挂载本地 preload.js 以支持 Electron 32+ 拖放文件路径解析
    app.openWindow = function openBookmarkHubWindow() {
      if (app.win && !app.win.isDestroyed()) {
        if (app.win.isMinimized()) app.win.restore();
        app.win.show();
        app.win.focus();
        return app.win;
      }
      const iconPath = path.join(app.dir, app.spec.icon || app.manifest.icon || 'icon.png');
      const win = new electron.BrowserWindow({
        width: app.spec.width,
        height: app.spec.height,
        minWidth: app.spec.minWidth,
        minHeight: app.spec.minHeight,
        title: app.title(),
        show: true,
        autoHideMenuBar: true,
        backgroundColor: '#f8fafc',
        icon: fs.existsSync(iconPath) ? iconPath : undefined,
        webPreferences: {
          preload: path.join(app.dir, 'preload.js'),
          partition: app.ctx.partition || undefined,
          contextIsolation: true,
          nodeIntegration: false,
          spellcheck: false,
          additionalArguments: [`--kit-plugin-id=${app.id}`]
        }
      });
      win.on('closed', () => {
        if (app.win === win) app.win = null;
      });
      Promise.resolve()
        .then(() => win.loadFile(path.join(app.dir, app.spec.page)))
        .catch((err) => {
          if (app.active && !win.isDestroyed()) {
            app.log('加载窗口页面失败:', (err && err.message) || err);
          }
        });
      app.win = win;
      return win;
    };

    app.onDispose(() => {
      try { checker.cancel(); } catch (e) { /* ignore */ }
      try { store.flush(); } catch (e) { /* ignore */ }
    });

    // 账号状态（离线可完整使用本地功能）
    app.handle('me', async () => {
      if (!app.ctx.host.supports('membership:read')) return { loggedIn: false };
      return app.ctx.host.license.session();
    });
    if (app.ctx.host.supports('membership:read') && app.ctx.host.supports('events:subscribe')) {
      const off = app.ctx.host.on('license:changed', (event) => app.emit('license', event));
      app.onDispose(off);
    }

    app.handle('state:get', async () => buildStateSummary(store, checker));

    app.handle('browsers:discover', async (payload) => {
      const res = discoverBrowsers({
        env: payload.env,
        customSpecs: payload.customSpecs,
        firefoxRoots: payload.firefoxRoots
      });
      store.get().sources = res.sources;
      store.scheduleSave();
      return res;
    });

    app.handle('browsers:import', async (payload) => {
      const sources = Array.isArray(payload.sources) ? payload.sources : [];
      if (!sources.length) {
        return { importedCount: 0, errors: [], state: buildStateSummary(store, checker) };
      }
      const existing = store.get().bookmarks.slice();
      const added = [];
      const errors = [];
      const importedSources = [];

      for (const src of sources) {
        try {
          const result = importFromSource(src);
          added.push(...result.bookmarks);
          importedSources.push({
            browser: src.browser,
            profile: src.profile,
            format: result.format,
            count: result.bookmarks.length
          });
        } catch (err) {
          errors.push({
            browser: src && src.browser,
            profile: src && src.profile,
            filePath: src && src.filePath,
            error: (err && err.message) || String(err)
          });
        }
      }

      const merged = assignUniqueIds(existing.concat(added));
      store.setBookmarks(merged);
      store.flush();
      return {
        importedCount: added.length,
        importedSources,
        errors,
        state: buildStateSummary(store, checker)
      };
    });

    app.handle('files:pickAndImport', async () => {
      const files = await app.pickFiles({
        title: '选择书签文件（只读导入）',
        multi: true,
        filters: [
          { name: '书签文件', extensions: ['html', 'htm', 'json', 'jsonlz4', 'csv', 'sqlite', 'sqlite3', 'db'] },
          { name: '所有文件 (含无扩展名 Bookmarks)', extensions: ['*'] }
        ]
      });
      if (!files.length) return { canceled: true, importedCount: 0, errors: [], state: buildStateSummary(store, checker) };
      return importPathsList(files, '');
    });

    function importPathsList(paths, browserHint) {
      const existing = store.get().bookmarks.slice();
      const added = [];
      const details = [];
      const errors = [];
      for (const fp of paths) {
        if (!fp) continue;
        try {
          const parsed = parseBookmarkFile(fp, browserHint ? { browser: browserHint } : {});
          added.push(...parsed.bookmarks);
          details.push({ filePath: fp, format: parsed.format, count: parsed.bookmarks.length });
        } catch (err) {
          errors.push({ filePath: fp, error: (err && err.message) || String(err) });
        }
      }
      const merged = assignUniqueIds(existing.concat(added));
      store.setBookmarks(merged);
      store.flush();
      return {
        canceled: false,
        importedCount: added.length,
        details,
        errors,
        state: buildStateSummary(store, checker)
      };
    }

    app.handle('files:importPaths', async (payload) => {
      const paths = Array.isArray(payload.paths) ? payload.paths : (payload.path ? [payload.path] : []);
      return importPathsList(paths, payload.browser || '');
    });

    app.handle('bookmarks:update', async (payload) => {
      const id = String(payload.id || '');
      const patch = payload.patch || {};
      let updatedItem = null;
      const nextList = store.get().bookmarks.map((bm) => {
        if (bm.id !== id) return bm;
        const next = Object.assign({}, bm);
        if (patch.title !== undefined) next.title = String(patch.title).trim() || next.url;
        if (patch.url !== undefined && String(patch.url).trim()) {
          next.url = String(patch.url).trim();
          // URL changed -> mark unchecked so user can re-verify
          if (next.url !== bm.url) {
            next.status = 'unchecked';
            next.statusLabel = '未检测';
            next.httpStatus = 0;
            next.finalUrl = '';
          }
        }
        if (patch.folder !== undefined) {
          const clean = String(patch.folder || '').split(/[\\/]+/).map((s) => s.trim()).filter(Boolean).join(' / ') || '未分类';
          next.folder = clean;
          next.folderParts = clean.split(' / ').filter(Boolean);
        }
        if (patch.tags !== undefined) {
          next.tags = Array.isArray(patch.tags)
            ? patch.tags.map((t) => String(t).trim()).filter(Boolean)
            : String(patch.tags || '').split(/[,，;；]/).map((t) => t.trim()).filter(Boolean);
        }
        next.lastModified = Date.now();
        updatedItem = next;
        return next;
      });
      if (!updatedItem) {
        const err = new Error('未找到指定书签');
        err.code = 'NOT_FOUND';
        throw err;
      }
      store.setBookmarks(nextList);
      return { item: updatedItem, state: buildStateSummary(store, checker) };
    });

    app.handle('bookmarks:move', async (payload) => {
      const ids = Array.isArray(payload.ids) ? payload.ids : (payload.id ? [payload.id] : []);
      const res = moveBookmarksToFolder(store.get().bookmarks, ids, payload.folder);
      store.setBookmarks(res.bookmarks);
      return { moved: res.moved, folder: res.folder, state: buildStateSummary(store, checker) };
    });

    app.handle('bookmarks:renameFolder', async (payload) => {
      const res = renameFolder(store.get().bookmarks, payload.oldName, payload.newName);
      store.setBookmarks(res.bookmarks);
      return { renamed: res.renamed, folder: res.folder, state: buildStateSummary(store, checker) };
    });

    app.handle('bookmarks:delete', async (payload) => {
      const ids = Array.isArray(payload.ids) ? payload.ids : (payload.id ? [payload.id] : []);
      const res = deleteBookmarksByIds(store.get().bookmarks, ids);
      store.setBookmarks(res.bookmarks);
      return { removed: res.removed, state: buildStateSummary(store, checker) };
    });

    app.handle('bookmarks:clear', async () => {
      checker.cancel();
      store.clearAll();
      store.flush();
      return { state: buildStateSummary(store, checker) };
    });

    app.handle('bookmarks:dedupPreview', async (payload) => {
      const opts = payload.options || {};
      const res = deduplicateBookmarks(store.get().bookmarks, opts);
      return {
        exactDuplicates: res.exactDuplicates.slice(0, 300),
        nearDuplicates: res.nearDuplicates.slice(0, 200),
        stats: res.stats
      };
    });

    app.handle('bookmarks:dedupApply', async (payload) => {
      const opts = payload.options || {};
      const res = deduplicateBookmarks(store.get().bookmarks, opts);
      store.setBookmarks(assignUniqueIds(res.unique));
      store.get().lastDedupStats = Object.assign({ appliedAt: Date.now() }, res.stats);
      store.flush();
      return {
        stats: res.stats,
        state: buildStateSummary(store, checker)
      };
    });

    app.handle('bookmarks:autoCategorize', async (payload) => {
      const mode = payload.mode || 'onlyUncategorized';
      const res = autoCategorizeAll(store.get().bookmarks, { mode });
      store.setBookmarks(res.bookmarks);
      store.flush();
      return {
        updated: res.updated,
        counts: res.counts,
        state: buildStateSummary(store, checker)
      };
    });

    app.handle('check:start', async (payload) => {
      const all = store.get().bookmarks;
      let targets = all;
      if (Array.isArray(payload.ids) && payload.ids.length > 0) {
        const idSet = new Set(payload.ids);
        targets = all.filter((bm) => idSet.has(bm.id));
      } else if (payload.onlyUnchecked) {
        targets = all.filter((bm) => !bm.status || bm.status === 'unchecked');
      }
      if (!targets.length) {
        return { started: false, runId: activeRunId, total: 0, message: '没有需要检测的书签' };
      }

      const runId = ++activeRunId;
      const byId = new Map(all.map((bm) => [bm.id, bm]));
      let lastEmit = 0;

      // 异步执行避免旧版客户端 IPC 超时，进度与结果通过事件推送
      Promise.resolve().then(async () => {
        const summary = await checker.checkAll(targets, {
          concurrency: payload.concurrency,
          timeoutMs: payload.timeoutMs,
          perDomainDelayMs: payload.perDomainDelayMs !== undefined ? payload.perDomainDelayMs : 120,
          maxPerDomain: payload.maxPerDomain || 2,
          onProgress: (prog) => {
            if (runId !== activeRunId) return;
            const cur = prog.current;
            const target = byId.get(cur.id);
            if (target) {
              target.status = cur.status;
              target.statusLabel = cur.statusLabel;
              target.httpStatus = cur.httpStatus || 0;
              target.initialStatus = cur.initialStatus || 0;
              target.finalUrl = cur.finalUrl || '';
              target.redirectedDomain = !!cur.redirectedDomain;
              target.methodUsed = cur.methodUsed || '';
              target.latencyMs = cur.latencyMs || 0;
              target.errorCode = cur.errorCode || '';
              target.errorMessage = cur.errorMessage || '';
              target.checkedAt = cur.checkedAt || Date.now();
            }
            const now = Date.now();
            if (now - lastEmit >= 120 || prog.done === prog.total || prog.canceled) {
              lastEmit = now;
              app.emit('check:progress', {
                runId,
                done: prog.done,
                total: prog.total,
                counts: prog.counts,
                canceled: prog.canceled,
                current: cur
              });
            }
          }
        });

        if (runId !== activeRunId) return;
        store.get().lastCheck = {
          finishedAt: Date.now(),
          total: summary.total,
          checked: summary.checked,
          canceled: summary.canceled,
          counts: summary.counts
        };
        store.flush();
        app.emit('check:done', {
          runId,
          summary: store.get().lastCheck,
          state: buildStateSummary(store, checker)
        });
      }).catch((err) => {
        if (runId !== activeRunId) return;
        app.log('死链检测异常:', (err && err.message) || err);
        app.emit('check:done', {
          runId,
          error: (err && err.message) || String(err),
          state: buildStateSummary(store, checker)
        });
      });

      return { started: true, runId, total: targets.length };
    });

    app.handle('check:cancel', async () => {
      return checker.cancel();
    });

    app.handle('check:applyRedirects', async (payload) => {
      const idSet = Array.isArray(payload.ids) && payload.ids.length ? new Set(payload.ids) : null;
      let updated = 0;
      const next = store.get().bookmarks.map((bm) => {
        if (bm.status !== 'redirect' || !bm.finalUrl) return bm;
        if (idSet && !idSet.has(bm.id)) return bm;
        updated++;
        return Object.assign({}, bm, {
          url: bm.finalUrl,
          finalUrl: '',
          status: 'ok',
          statusLabel: '正常',
          redirectedDomain: false,
          errorMessage: `已更新自原跳转链`,
          lastModified: Date.now()
        });
      });
      store.setBookmarks(next);
      return { updated, state: buildStateSummary(store, checker) };
    });

    app.handle('export:preview', async (payload) => {
      const format = payload.format || 'html';
      const content = renderExport(format, store.get().bookmarks, {
        excludeDead: !!payload.excludeDead,
        title: 'Bookmarks'
      });
      const maxLen = 16000;
      return {
        format,
        totalBytes: Buffer.byteLength(content, 'utf8'),
        truncated: content.length > maxLen,
        preview: content.slice(0, maxLen)
      };
    });

    app.handle('export:save', async (payload) => {
      const format = payload.format || 'html';
      const meta = exportFormatMeta(format);
      let filePath = payload.filePath ? String(payload.filePath).trim() : '';
      if (!filePath) {
        const res = await electron.dialog.showSaveDialog(app.win || undefined, {
          title: '导出书签文件',
          defaultPath: path.join(app.downloadDir(), meta.name),
          filters: meta.filters
        });
        if (!res || res.canceled || !res.filePath) {
          return { canceled: true };
        }
        filePath = res.filePath;
      }
      const saved = saveExportFile(filePath, format, store.get().bookmarks, {
        excludeDead: !!payload.excludeDead,
        title: payload.title || 'Bookmarks'
      });
      store.recordExport({
        filePath: saved.filePath,
        format: saved.format,
        bytes: saved.bytes,
        count: saved.count,
        createdAt: Date.now()
      });
      return { canceled: false, saved, state: buildStateSummary(store, checker) };
    });

    app.handle('export:writeBrowser', async (payload) => {
      const targetPath = String(payload.targetPath || '').trim();
      if (!targetPath || !path.isAbsolute(targetPath)) {
        throw new Error('目标浏览器书签文件路径无效');
      }
      if (!payload.confirmed) {
        throw new Error('写回浏览器书签文件前必须经过用户明确确认');
      }
      const backupDir = payload.backupDir ? path.resolve(payload.backupDir) : store.backupsDir;
      const result = writeChromiumBookmarks(targetPath, store.get().bookmarks, {
        excludeDead: payload.excludeDead !== false,
        backupDir
      });
      if (result.backup) {
        store.recordBackup(result.backup);
      }
      store.flush();
      return { result, state: buildStateSummary(store, checker) };
    });

    app.handle('backups:list', async () => ({
      backupsDir: store.backupsDir,
      backups: store.get().backups || []
    }));

    app.handle('backups:restore', async (payload) => {
      const backupPath = String(payload.backupPath || '').trim();
      const targetPath = String(payload.targetPath || '').trim();
      if (!backupPath || !fs.existsSync(backupPath)) throw new Error('备份快照文件不存在');
      if (!targetPath || !path.isAbsolute(targetPath)) throw new Error('恢复目标路径无效');
      let safetyBackup = null;
      if (fs.existsSync(targetPath)) {
        safetyBackup = createBackupSnapshot(targetPath, store.backupsDir);
        store.recordBackup(safetyBackup);
      }
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.copyFileSync(backupPath, targetPath);
      store.flush();
      return { restoredTo: targetPath, safetyBackup, state: buildStateSummary(store, checker) };
    });

    app.handle('backups:openDir', async () => {
      fs.mkdirSync(store.backupsDir, { recursive: true });
      await app.openDir(store.backupsDir);
      return { dir: store.backupsDir };
    });
  }
});
