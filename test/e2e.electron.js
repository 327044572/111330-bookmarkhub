'use strict';

/**
 * 跨浏览器书签搬家与死链清理 Electron 端到端测试
 * 全程使用临时目录与本地 Mock HTTP 服务，绝不触碰真实浏览器书签文件。
 *
 * 用法（需确保未设置 ELECTRON_RUN_AS_NODE）：
 *   npx electron plugins/com.111330.bookmarkhub/test/e2e.electron.js
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { app, shell } = require('electron');

const PLUGIN_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PLUGIN_DIR, '..', '..');
const PLUGIN_ID = 'com.111330.bookmarkhub';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-bookmarkhub-e2e-'));
app.setPath('userData', TMP);
app.setPath('downloads', path.join(TMP, 'Downloads'));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

require(path.join(REPO_ROOT, 'tests', 'helpers', 'isolated-market')).useOfflineMarket();
const pluginManager = require(path.join(REPO_ROOT, 'src', 'pluginManager'));
const pluginRuntime = require(path.join(REPO_ROOT, 'src', 'pluginRuntime'));
const { packPlugin } = require(path.join(REPO_ROOT, 'scripts', 'pack-plugin'));
const { compressMozLz4, parseNetscapeHtml } = require('../lib/parsers');

shell.openPath = async () => '';
shell.showItemInFolder = () => {};
shell.openExternal = async () => {};

let passed = 0;
let failed = 0;
const servers = [];

function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log('  [PASS] ' + name);
  } else {
    failed++;
    console.log('  [FAIL] ' + name + (detail !== undefined ? ' — ' + detail : ''));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 15000, step = 150) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { /* retry */ }
    await sleep(step);
  }
  return null;
}

const pluginWindow = () => pluginRuntime.listWindows(PLUGIN_ID).find((w) => w && !w.isDestroyed()) || null;
const js = (win, code) => win.webContents.executeJavaScript(code, true);
const invoke = (win, name, payload) => js(win,
  `Kit.invoke(${JSON.stringify(name)}, ${JSON.stringify(payload === undefined ? {} : payload)})
    .then((data) => ({ data }), (e) => ({ error: e.message, code: e.code }))`);

function startServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      servers.push(srv);
      resolve(srv.address().port);
    });
  });
}

async function main() {
  console.log('=== 跨浏览器书签搬家与死链清理 Electron E2E 测试 ===\n');

  const packed = packPlugin(PLUGIN_DIR, { out: path.join(TMP, 'dist') });
  check('packPlugin 打包成功且零告警', !!packed && fs.existsSync(packed.file) && packed.warnings.length === 0,
    JSON.stringify({ size: packed && packed.size, warnings: packed && packed.warnings }));
  check('打包包含公共底座且体积 < 300 KB', !!packed && packed.kit === true && packed.size < 300 * 1024,
    `${packed && packed.size} bytes`);

  const record = await pluginManager.install({ zipPath: packed.file, meta: null, sourceType: 'file' });
  check('按正式流程安装成功', !!record && record.id === PLUGIN_ID);

  pluginManager.markStandaloneSession(PLUGIN_ID, true);
  pluginRuntime.ensureStandalone(pluginManager.get(PLUGIN_ID));

  let win = await waitFor(pluginWindow, 20000);
  check('打开程序后出现插件窗口', !!win);

  // Start local mock HTTP servers for link-checking E2E
  const targetPort = await startServer((req, res) => {
    res.writeHead(200); res.end('moved here');
  });
  const port = await startServer((req, res) => {
    if (req.url.startsWith('/ok')) { res.writeHead(200); return res.end('ok'); }
    if (req.url === '/redir') {
      res.writeHead(301, { Location: `http://localhost:${targetPort}/dest` });
      return res.end();
    }
    if (req.url === '/auth') { res.writeHead(403); return res.end('waf'); }
    res.writeHead(404); res.end('gone');
  });

  if (win) {
    const ready = await waitFor(() => js(win, 'window.__appReady === true'), 20000);
    check('页面初始化完成 (window.__appReady)', !!ready);

    const me = await invoke(win, 'me');
    check('未登录离线模式 me 返回 loggedIn: false', !!me.data && me.data.loggedIn === false, JSON.stringify(me));

    const hasBridge = await js(win, `!!(window.__bookmarkFiles && typeof window.__bookmarkFiles.getPathForFile === 'function')`);
    check('preload 暴露拖放路径桥接 (__bookmarkFiles)', hasBridge);

    // 切换全部 3 个页签确认正常渲染
    for (const view of ['scan', 'check', 'export']) {
      await js(win, `document.querySelector('.kit-tab[data-view="${view}"]').click(); true`);
      await sleep(200);
      const info = await js(win, `(() => {
        const el = document.querySelector('#view-${view}');
        if (!el) return null;
        return { display: getComputedStyle(el).display, height: Math.round(el.getBoundingClientRect().height) };
      })()`);
      check(`页签「${view}」切换后可见`, !!info && info.display !== 'none' && info.height > 0, JSON.stringify(info));
    }

    // 准备合成多浏览器文件（绝不触碰真实浏览器配置！）
    const synDir = path.join(TMP, 'synthetic-browsers');
    const chromeFile = path.join(synDir, 'Local', 'Google', 'Chrome', 'User Data', 'Default', 'Bookmarks');
    const edgeFile = path.join(synDir, 'Local', 'Microsoft', 'Edge', 'User Data', 'Default', 'Bookmarks');
    const ffFile = path.join(synDir, 'Roaming', 'Mozilla', 'Firefox', 'Profiles', 'demo.default', 'bookmarkbackups', 'bm.jsonlz4');
    const htmlFile = path.join(synDir, 'legacy.html');

    fs.mkdirSync(path.dirname(chromeFile), { recursive: true });
    fs.mkdirSync(path.dirname(edgeFile), { recursive: true });
    fs.mkdirSync(path.dirname(ffFile), { recursive: true });

    fs.writeFileSync(chromeFile, JSON.stringify({
      version: 1,
      roots: {
        bookmark_bar: {
          type: 'folder',
          name: '书签栏',
          children: [
            { type: 'url', name: '本地正常页 — 完整标题', url: `http://127.0.0.1:${port}/ok` },
            { type: 'url', name: 'GitHub & OpenAI', url: `http://127.0.0.1:${port}/redir` }
          ]
        }
      }
    }), 'utf8');

    fs.writeFileSync(edgeFile, JSON.stringify({
      version: 1,
      roots: {
        bookmark_bar: {
          type: 'folder',
          name: '书签栏',
          children: [
            { type: 'url', name: '无标题', url: `http://127.0.0.1:${port}/ok/?utm_source=edge&fbclid=xyz` },
            { type: 'url', name: '需登录反爬站', url: `http://127.0.0.1:${port}/auth` }
          ]
        }
      }
    }), 'utf8');

    const ffJson = JSON.stringify({
      root: 'placesRoot',
      typeCode: 2,
      children: [{
        root: 'toolbarFolder',
        typeCode: 2,
        children: [{ typeCode: 1, title: '失效404页面', uri: `http://127.0.0.1:${port}/dead404` }]
      }]
    });
    fs.writeFileSync(ffFile, compressMozLz4(Buffer.from(ffJson, 'utf8')));
    fs.writeFileSync(htmlFile, `<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p><DT><A HREF="https://chatgpt.com/">ChatGPT AI</A></DL><p>`, 'utf8');

    // 测试只读发现合成浏览器目录
    const discRes = await invoke(win, 'browsers:discover', {
      env: { LOCALAPPDATA: path.join(synDir, 'Local'), APPDATA: path.join(synDir, 'Roaming') }
    });
    check('browsers:discover 只读发现合成 Chrome/Edge/Firefox',
      !!discRes.data && discRes.data.readOnly === true && discRes.data.count === 3,
      JSON.stringify(discRes.data && discRes.data.count));

    // 导入 4 个合成书签文件（含无扩展名 Bookmarks、jsonlz4、HTML；共 2+2+1+1 = 6 条）
    const impRes = await invoke(win, 'files:importPaths', { paths: [chromeFile, edgeFile, ffFile, htmlFile] });
    check('files:importPaths 成功导入全部 4 个格式文件',
      !!impRes.data && impRes.data.importedCount === 6 && impRes.data.errors.length === 0,
      JSON.stringify(impRes.data && { imported: impRes.data.importedCount, errors: impRes.data.errors }));

    // 去重预览与合并
    const prevRes = await invoke(win, 'bookmarks:dedupPreview', { options: { stripTracking: true, ignoreProtocol: true, ignoreTrailingSlash: true } });
    check('去重预览检出 1 条跨浏览器重复',
      !!prevRes.data && prevRes.data.stats.duplicatesRemoved === 1,
      JSON.stringify(prevRes.data && prevRes.data.stats));

    const applyRes = await invoke(win, 'bookmarks:dedupApply', { options: { stripTracking: true, ignoreProtocol: true, ignoreTrailingSlash: true } });
    check('合并去重后剩余 5 条且保留最佳标题',
      !!applyRes.data && applyRes.data.state.bookmarks.length === 5
      && applyRes.data.state.bookmarks.some((b) => b.title === '本地正常页 — 完整标题'),
      JSON.stringify(applyRes.data && applyRes.data.state.bookmarks.map((b) => b.title)));

    // 智能自动分类
    const catRes = await invoke(win, 'bookmarks:autoCategorize', { mode: 'onlyUncategorized' });
    check('智能分类将 chatgpt.com 归入 AI',
      !!catRes.data && catRes.data.state.bookmarks.some((b) => b.url.includes('chatgpt.com') && b.folder === 'AI'));

    // 仅检测本地 Mock 服务链接（离线隔离，不访问外部站点）
    const localIds = catRes.data.state.bookmarks
      .filter((b) => b.url.includes(`127.0.0.1:${port}`))
      .map((b) => b.id);
    const chkStart = await invoke(win, 'check:start', { ids: localIds, concurrency: 6, timeoutMs: 3000, perDomainDelayMs: 0, maxPerDomain: 6 });
    check('check:start 异步启动成功', !!chkStart.data && chkStart.data.started === true && chkStart.data.total === 4);

    const doneState = await waitFor(async () => {
      const s = await invoke(win, 'state:get');
      if (!s.data || s.data.checking) return null;
      const c = s.data.checkCounts || {};
      if ((c.ok || 0) >= 1 && (c.dead || 0) >= 1 && (c.auth_blocked || 0) >= 1 && (c.redirect || 0) >= 1) {
        return s.data;
      }
      return null;
    }, 15000, 200);
    check('本地 Mock 死链检测准确区分 正常/已跳转/需登录反爬/死链', !!doneState,
      JSON.stringify(doneState && doneState.checkCounts));

    // 导出 Netscape HTML 并验证转义与回读（5 条排除 1 条死链 = 4 条）
    const outHtml = path.join(TMP, 'exported-bookmarks.html');
    const expRes = await invoke(win, 'export:save', { format: 'html', excludeDead: true, filePath: outHtml });
    check('export:save 成功导出 bookmarks.html 并排除死链',
      !!expRes.data && !expRes.data.canceled && fs.existsSync(outHtml) && expRes.data.saved.count === 4,
      JSON.stringify(expRes.data && expRes.data.saved));
    const reparsed = parseNetscapeHtml(fs.readFileSync(outHtml, 'utf8'));
    check('导出的 HTML 可重新解析且包含转义后的标题',
      reparsed.some((b) => b.title === 'GitHub & OpenAI') && !reparsed.some((b) => b.url.includes('/dead404')));

    // 验证显式写回合成 Chrome Bookmarks 时强制创建 .bak 快照
    const wbRes = await invoke(win, 'export:writeBrowser', {
      targetPath: chromeFile,
      backupDir: path.join(TMP, 'backups'),
      excludeDead: true,
      confirmed: true
    });
    check('export:writeBrowser 写入前自动生成 .bak 快照备份',
      !!wbRes.data && !!wbRes.data.result.backup && fs.existsSync(wbRes.data.result.backup.backupPath));

    // 检查第一页 DOM 渲染
    await js(win, `document.querySelector('.kit-tab[data-view="scan"]').click(); true`);
    const renderedCount = await waitFor(() => js(win, `document.querySelectorAll('#bm-table-wrap tbody tr').length`), 5000);
    check('界面表格渲染已整理书签列表', renderedCount >= 3, String(renderedCount));

    // 关闭窗口 -> 确认进程存活 -> app:open 重开窗口
    win.close();
    await waitFor(() => !pluginWindow(), 8000);
    check('关窗后插件子进程仍在运行', pluginRuntime.isStandaloneRunning(PLUGIN_ID));

    await pluginRuntime.invoke(PLUGIN_ID, null, 'app:open', {});
    win = await waitFor(pluginWindow, 12000);
    check('app:open 成功重新打开插件窗口', !!win);
    if (win) {
      const readyAgain = await waitFor(() => js(win, 'window.__appReady === true'), 15000);
      check('重开窗口后再次初始化就绪', !!readyAgain);
    }
  }

  pluginManager.markStandaloneSession(PLUGIN_ID, false);
  pluginRuntime.disposeStandalone(PLUGIN_ID);
  const stopped = await waitFor(() => !pluginWindow() && !pluginRuntime.isStandaloneRunning(PLUGIN_ID), 12000);
  check('停止后窗口关闭且插件子进程彻底退出（零残留）', !!stopped);

  pluginManager.uninstall(PLUGIN_ID);
  check('卸载后插件已从注册表清除', !pluginManager.get(PLUGIN_ID));
}

function finish() {
  for (const s of servers) {
    try { s.close(); } catch (e) { /* ignore */ }
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  console.log(`\nElectron E2E 汇总: ${passed} 通过, ${failed} 失败`);
  app.exit(failed ? 1 : 0);
}

setTimeout(() => {
  failed++;
  console.log('  [FAIL] 整体超时');
  finish();
}, 120000).unref();

app.whenReady()
  .then(main)
  .catch((e) => {
    failed++;
    console.log('  [FAIL] 异常: ' + ((e && e.stack) || e));
  })
  .then(finish);
