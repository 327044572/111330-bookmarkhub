'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const PLUGIN_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PLUGIN_DIR, '..', '..');

const { validateManifest } = require(path.join(REPO_ROOT, 'src', 'pluginManifest'));
const {
  MOZLZ4_MAGIC,
  decompressMozLz4,
  compressMozLz4,
  parseChromiumBookmarks,
  parseFirefoxJson,
  parseNetscapeHtml,
  parseCsvBookmarks,
  parseJsonBookmarks,
  readFirefoxSqlite,
  parseBookmarkFile
} = require('../lib/parsers');
const { discoverBrowsers } = require('../lib/browsers');
const {
  CATEGORIES,
  canonicalizeUrl,
  deduplicateBookmarks,
  categorizeBookmark,
  autoCategorizeAll,
  moveBookmarksToFolder,
  renameFolder,
  deleteBookmarksByIds,
  assignUniqueIds
} = require('../lib/organizer');
const { LinkChecker } = require('../lib/link_checker');
const {
  exportNetscapeHtml,
  exportJson,
  exportCsv,
  exportMarkdown,
  createBackupSnapshot,
  writeChromiumBookmarks
} = require('../lib/exporter');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name} — ${(err && err.stack) || err}`);
  }
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeChromiumJson(entries) {
  return {
    checksum: '',
    version: 1,
    roots: {
      bookmark_bar: {
        type: 'folder',
        name: '书签栏',
        children: entries
      },
      other: { type: 'folder', name: '其他书签', children: [] },
      synced: { type: 'folder', name: '移动设备书签', children: [] }
    }
  };
}

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function run() {
  console.log('=== com.111330.bookmarkhub 单元测试 ===\n');
  const tmpRoot = makeTempDir('bmhub-unit-');

  try {
    await test('manifest 通过 validateManifest 校验且字段符合规范', () => {
      const raw = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'manifest.json'), 'utf8'));
      const m = validateManifest(raw, PLUGIN_DIR);
      assert.strictEqual(m.id, 'com.111330.bookmarkhub');
      assert.strictEqual(m.version, '1.0.0');
      assert.strictEqual(m.standalone, true);
      assert.strictEqual(m.minAppVersion, '2.13.0');
      assert.deepStrictEqual(m.platforms, ['windows']);
      assert.strictEqual(m.icon, 'icon.png');
      assert.ok(m.permissions.includes('membership:read'));
      assert.ok(m.permissions.includes('events:subscribe'));
      const iconStat = fs.statSync(path.join(PLUGIN_DIR, 'icon.png'));
      assert.ok(iconStat.size > 0 && iconStat.size <= 256 * 1024);
    });

    await test('Chromium Bookmarks JSON 解析（嵌套目录 + WebKit 时间戳 + 中文）', () => {
      const json = makeChromiumJson([
        {
          type: 'folder',
          name: '前端开发',
          children: [
            {
              type: 'url',
              name: 'React 官方文档',
              url: 'https://react.dev/learn?utm_source=chrome',
              date_added: '13350000000000000'
            }
          ]
        },
        {
          type: 'url',
          name: 'GitHub',
          url: 'https://github.com/',
          date_added: '13340000000000000'
        }
      ]);
      const items = parseChromiumBookmarks(json, { browser: 'Google Chrome', profile: 'Default' });
      assert.strictEqual(items.length, 2);
      assert.strictEqual(items[0].folder, '书签栏 / 前端开发');
      assert.strictEqual(items[0].title, 'React 官方文档');
      assert.ok(items[0].addDate > 1700000000000);
      assert.strictEqual(items[1].browser, 'Google Chrome');
    });

    await test('mozLz40 压缩解压往返（字面量 + 长重复 + 重叠回溯 + 异常头拒绝）', () => {
      const ffObj = {
        guid: 'root________',
        title: '',
        typeCode: 2,
        root: 'placesRoot',
        children: [
          {
            guid: 'toolbar_____',
            title: 'Bookmarks Toolbar',
            typeCode: 2,
            root: 'toolbarFolder',
            children: Array.from({ length: 40 }, (_, i) => ({
              title: `重复测试书签条目 ${i % 5} — 人工智能开发工具集`,
              typeCode: 1,
              uri: `https://example.com/item/${i}?spm=abc.123`,
              dateAdded: 1700000000000000 + i * 1000
            }))
          }
        ]
      };
      const rawBuf = Buffer.from(JSON.stringify(ffObj), 'utf8');
      const compressed = compressMozLz4(rawBuf);
      assert.ok(compressed.subarray(0, 8).equals(MOZLZ4_MAGIC));
      assert.ok(compressed.length < rawBuf.length, `expected compression: ${compressed.length} < ${rawBuf.length}`);
      const decompressed = decompressMozLz4(compressed);
      assert.ok(decompressed.equals(rawBuf));

      const parsed = parseFirefoxJson(decompressed.toString('utf8'), { browser: 'Firefox', profile: 'abc.default' });
      assert.strictEqual(parsed.length, 40);
      assert.strictEqual(parsed[0].folder, '书签栏');

      // Overlapping manual LZ4 block check: "a" followed by offset=1, matchLen=10 => "a" * 11
      const overlapExpected = Buffer.from('aaaaaaaaaaa', 'ascii');
      const overlapHdr = Buffer.alloc(12);
      MOZLZ4_MAGIC.copy(overlapHdr, 0);
      overlapHdr.writeUInt32LE(overlapExpected.length, 8);
      // token: litLen=1 (0x10) | matchLen-4=6 (0x06) => 0x16, lit='a', offset=1
      const overlapBlock = Buffer.from([0x16, 0x61, 0x01, 0x00]);
      assert.ok(decompressMozLz4(Buffer.concat([overlapHdr, overlapBlock])).equals(overlapExpected));

      // Bad magic rejected
      assert.throws(() => decompressMozLz4(Buffer.from('badmagic00000000')));
      // Oversized declared output rejected
      const huge = Buffer.alloc(12);
      MOZLZ4_MAGIC.copy(huge, 0);
      huge.writeUInt32LE(200 * 1024 * 1024, 8);
      assert.throws(() => decompressMozLz4(huge));
    });

    await test('Firefox places.sqlite 临时拷贝只读解析（不改动原文件）', () => {
      let hasPython = false;
      try {
        execFileSync('python', ['-c', 'import sqlite3'], { shell: false, stdio: 'ignore' });
        hasPython = true;
      } catch (e) { hasPython = false; }
      if (!hasPython) {
        console.log('    (跳过 Python sqlite 合成库测试：未安装 python)');
        return;
      }
      const dbPath = path.join(tmpRoot, 'places.sqlite');
      const seedPy = [
        'import sqlite3, sys',
        'con = sqlite3.connect(sys.argv[1])',
        'cur = con.cursor()',
        'cur.execute("CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT)")',
        'cur.execute("CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER, parent INTEGER, title TEXT, dateAdded INTEGER, lastModified INTEGER)")',
        'cur.execute("INSERT INTO moz_places VALUES (10, \'https://openai.com/docs\')")',
        'cur.execute("INSERT INTO moz_places VALUES (11, \'place:sort=8&maxResults=10\')")',
        'cur.execute("INSERT INTO moz_bookmarks VALUES (1, 2, NULL, 0, \'root\', 0, 0)")',
        'cur.execute("INSERT INTO moz_bookmarks VALUES (2, 2, NULL, 1, \'toolbar\', 0, 0)")',
        'cur.execute("INSERT INTO moz_bookmarks VALUES (3, 2, NULL, 2, \'AI资料\', 0, 0)")',
        'cur.execute("INSERT INTO moz_bookmarks VALUES (4, 1, 10, 3, \'OpenAI 文档\', 1700000000000000, 1700000000000000)")',
        'cur.execute("INSERT INTO moz_bookmarks VALUES (5, 1, 11, 2, \'最近访问\', 0, 0)")',
        'con.commit(); con.close()'
      ].join('\n');
      execFileSync('python', ['-c', seedPy, dbPath], { shell: false });
      const beforeBuf = fs.readFileSync(dbPath);
      const res = readFirefoxSqlite(dbPath, { browser: 'Firefox', profile: 'test.default' });
      assert.strictEqual(res.ok, true, res.error);
      assert.strictEqual(res.bookmarks.length, 1);
      assert.strictEqual(res.bookmarks[0].title, 'OpenAI 文档');
      assert.strictEqual(res.bookmarks[0].folder, '书签栏 / AI资料');
      assert.ok(fs.readFileSync(dbPath).equals(beforeBuf), 'original places.sqlite must not change');
    });

    await test('Netscape HTML 导出转义 + 重新导入往返一致性', () => {
      const input = assignUniqueIds([
        {
          id: '1',
          title: 'R&D <Guide> "2026" & \'Tips\'',
          url: 'https://example.com/search?a=1&b=2&tag=x',
          folder: '工作 / 研发 & 文档',
          addDate: 1700000000000
        },
        {
          id: '2',
          title: '正常书签',
          url: 'https://github.com/openai',
          folder: '开发',
          addDate: 1700000100000
        },
        {
          id: '3',
          title: '危险脚本链接应过滤',
          url: 'javascript:alert(1)',
          folder: '未分类',
          addDate: 1700000200000
        }
      ]);
      const html = exportNetscapeHtml(input);
      assert.ok(html.includes('<!DOCTYPE NETSCAPE-Bookmark-file-1>'));
      assert.ok(html.includes('R&amp;D &lt;Guide&gt; &quot;2026&quot; &amp; &#39;Tips&#39;'));
      assert.ok(!html.includes('javascript:alert(1)'));

      const reparsed = parseNetscapeHtml(html, { browser: 'HTML' });
      assert.strictEqual(reparsed.length, 2);
      const item1 = reparsed.find((b) => b.url.includes('example.com'));
      assert.strictEqual(item1.title, 'R&D <Guide> "2026" & \'Tips\'');
      assert.strictEqual(item1.url, 'https://example.com/search?a=1&b=2&tag=x');
      assert.strictEqual(item1.folder, '工作 / 研发 & 文档');
    });

    await test('JSON / CSV (UTF-8 BOM) / Markdown 导出与解析往返', () => {
      const items = [
        { title: '逗号, "引号" 标题', url: 'https://example.com/a', folder: '测试/子目录', browser: 'Edge', sources: ['Edge'], tags: ['tag1', 'tag2'], addDate: 1700000000000, status: 'ok', statusLabel: '正常', httpStatus: 200 },
        { title: 'Dead Link', url: 'https://example.com/dead', folder: '测试', browser: 'Chrome', status: 'dead', statusLabel: '死链', httpStatus: 404 }
      ];
      const csv = exportCsv(items, { excludeDead: true });
      assert.strictEqual(csv.charCodeAt(0), 0xFEFF);
      const parsedCsv = parseCsvBookmarks(csv);
      assert.strictEqual(parsedCsv.length, 1);
      assert.strictEqual(parsedCsv[0].title, '逗号, "引号" 标题');
      assert.strictEqual(parsedCsv[0].folder, '测试 / 子目录');

      const jsonStr = exportJson(items, { excludeDead: false });
      const parsedJson = parseJsonBookmarks(jsonStr);
      assert.strictEqual(parsedJson.length, 2);

      const md = exportMarkdown(items, { excludeDead: false });
      assert.ok(md.includes('[逗号, "引号" 标题](https://example.com/a)'));
      assert.ok(md.includes('`[死链]`'));
    });

    await test('URL 规范化、跨浏览器合并去重（优选最佳标题与目录）与相近检测', () => {
      assert.strictEqual(
        canonicalizeUrl('http://example.com:80/docs/?utm_source=x&b=2&spm=1.2&fbclid=zzz&a=1#'),
        canonicalizeUrl('https://example.com/docs?a=1&b=2')
      );
      const raw = [
        { id: '1', title: '无标题', url: 'http://react.dev/learn/?utm_source=edge&fbclid=123', folder: '书签栏', browser: 'Edge', sources: ['Edge'], addDate: 1700000200000 },
        { id: '2', title: 'React 官方入门教程与核心概念', url: 'https://react.dev/learn', folder: '开发 / 前端', browser: 'Chrome', sources: ['Chrome'], addDate: 1700000100000 },
        { id: '3', title: '另一参数页面', url: 'https://react.dev/learn?version=18', folder: '开发', browser: 'Firefox', sources: ['Firefox'], addDate: 1700000300000 }
      ];
      const res = deduplicateBookmarks(raw);
      assert.strictEqual(res.stats.inputCount, 3);
      assert.strictEqual(res.stats.uniqueCount, 2);
      assert.strictEqual(res.stats.duplicatesRemoved, 1);
      assert.strictEqual(res.stats.nearGroupCount, 1);
      const merged = res.unique.find((b) => b.canonicalUrl === 'https://react.dev/learn');
      assert.strictEqual(merged.title, 'React 官方入门教程与核心概念');
      assert.strictEqual(merged.folder, '开发 / 前端');
      assert.deepStrictEqual(merged.sources.sort(), ['Chrome', 'Edge']);
      assert.strictEqual(merged.addDate, 1700000100000);
    });

    await test('智能规则自动分类覆盖全部 10 个类别 + 文件夹操作', () => {
      const samples = [
        { id: 'a', title: 'DeepSeek', url: 'https://chat.deepseek.com/', folder: '书签栏' },
        { id: 'b', title: 'GitHub', url: 'https://github.com/torvalds/linux', folder: '其他书签' },
        { id: 'c', title: 'Figma', url: 'https://www.figma.com/', folder: '未分类' },
        { id: 'd', title: '哔哩哔哩', url: 'https://www.bilibili.com/', folder: '未分类' },
        { id: 'e', title: 'MDN', url: 'https://developer.mozilla.org/', folder: '未分类' },
        { id: 'f', title: '京东', url: 'https://www.jd.com/', folder: '未分类' },
        { id: 'g', title: 'IT之家', url: 'https://www.ithome.com/', folder: '未分类' },
        { id: 'h', title: '知乎', url: 'https://www.zhihu.com/', folder: '未分类' },
        { id: 'i', title: 'TinyPNG 图片压缩', url: 'https://tinypng.com/', folder: '未分类' },
        { id: 'j', title: '随机个人小站', url: 'https://random-xyz-000.invalid/', folder: '自定义目录' }
      ];
      const expected = ['AI', '开发', '设计', '影音娱乐', '学习文档', '购物', '资讯', '社交', '工具', '未分类'];
      samples.forEach((s, idx) => assert.strictEqual(categorizeBookmark(s), expected[idx], s.url));
      assert.strictEqual(CATEGORIES.length, 10);

      const catRes = autoCategorizeAll(samples, { mode: 'onlyUncategorized' });
      assert.strictEqual(catRes.updated, 9);
      assert.strictEqual(catRes.bookmarks[9].folder, '自定义目录');

      const moved = moveBookmarksToFolder(catRes.bookmarks, ['a'], 'AI / 模型');
      assert.strictEqual(moved.moved, 1);
      assert.strictEqual(moved.bookmarks[0].folder, 'AI / 模型');

      const renamed = renameFolder(moved.bookmarks, 'AI / 模型', '人工智能');
      assert.strictEqual(renamed.renamed, 1);
      assert.strictEqual(renamed.bookmarks[0].folder, '人工智能');

      const deleted = deleteBookmarksByIds(renamed.bookmarks, ['a', 'b']);
      assert.strictEqual(deleted.removed, 2);
      assert.strictEqual(deleted.bookmarks.length, 8);
    });

    await test('本地 HTTP Mock 实测 LinkChecker（200/301跨域名/403/401/405回退GET/404/410/超时/中止）', async () => {
      const targetSrv = await startMockServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('ok target');
      });
      const mainSrv = await startMockServer((req, res) => {
        if (req.url === '/ok') {
          res.writeHead(200); return res.end('ok');
        }
        if (req.url === '/redirect-domain') {
          // 127.0.0.1 -> localhost simulates cross-domain redirect
          res.writeHead(301, { Location: `http://localhost:${targetSrv.port}/landed` });
          return res.end();
        }
        if (req.url === '/forbidden') {
          res.writeHead(403); return res.end('bot blocked');
        }
        if (req.url === '/unauth') {
          res.writeHead(401); return res.end('login required');
        }
        if (req.url === '/head-405-get-200') {
          if (req.method === 'HEAD') { res.writeHead(405); return res.end(); }
          res.writeHead(200); return res.end('ok via get');
        }
        if (req.url === '/head-405-get-405') {
          res.writeHead(405); return res.end('method not allowed');
        }
        if (req.url === '/missing') {
          res.writeHead(404); return res.end('not found');
        }
        if (req.url === '/gone') {
          res.writeHead(410); return res.end('gone');
        }
        if (req.url === '/slow') {
          setTimeout(() => {
            try { res.writeHead(200); res.end('too late'); } catch (e) { /* destroyed */ }
          }, 1500);
          return;
        }
        res.writeHead(404); res.end();
      });

      try {
        const base = `http://127.0.0.1:${mainSrv.port}`;
        const checker = new LinkChecker();
        const items = [
          { id: 'ok', url: `${base}/ok` },
          { id: 'redir', url: `${base}/redirect-domain` },
          { id: 'f403', url: `${base}/forbidden` },
          { id: 'f401', url: `${base}/unauth` },
          { id: 'fb', url: `${base}/head-405-get-200` },
          { id: 'f405', url: `${base}/head-405-get-405` },
          { id: 'f404', url: `${base}/missing` },
          { id: 'f410', url: `${base}/gone` },
          { id: 'slow', url: `${base}/slow` },
          { id: 'skip', url: 'chrome://settings' }
        ];
        const summary = await checker.checkAll(items, { concurrency: 6, timeoutMs: 350, perDomainDelayMs: 0, maxPerDomain: 6 });
        const byId = new Map(summary.results.map((r) => [r.id, r]));
        assert.strictEqual(byId.get('ok').status, 'ok');
        assert.strictEqual(byId.get('redir').status, 'redirect');
        assert.strictEqual(byId.get('redir').redirectedDomain, true);
        assert.ok(byId.get('redir').finalUrl.includes(`localhost:${targetSrv.port}/landed`));
        assert.strictEqual(byId.get('f403').status, 'auth_blocked');
        assert.strictEqual(byId.get('f401').status, 'auth_blocked');
        assert.strictEqual(byId.get('fb').status, 'ok');
        assert.strictEqual(byId.get('fb').methodUsed, 'GET');
        assert.strictEqual(byId.get('f405').status, 'auth_blocked');
        assert.strictEqual(byId.get('f404').status, 'dead');
        assert.strictEqual(byId.get('f410').status, 'dead');
        assert.strictEqual(byId.get('slow').status, 'timeout');
        assert.strictEqual(byId.get('skip').status, 'skipped');

        // Cancel test
        const cancelItems = Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, url: `${base}/slow` }));
        const p = checker.checkAll(cancelItems, { concurrency: 4, timeoutMs: 5000, perDomainDelayMs: 0, maxPerDomain: 4 });
        setTimeout(() => checker.cancel(), 80);
        const cancelRes = await p;
        assert.strictEqual(cancelRes.canceled, true);
      } finally {
        mainSrv.server.close();
        targetSrv.server.close();
      }
    });

    await test('合成多浏览器目录只读发现（Chrome/Edge/Brave/Vivaldi/Opera/360/QQ/Firefox）', () => {
      const fakeLocal = path.join(tmpRoot, 'Local');
      const fakeRoaming = path.join(tmpRoot, 'Roaming');
      const writeBm = (file, title, url) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(makeChromiumJson([{ type: 'url', name: title, url }])), 'utf8');
      };

      writeBm(path.join(fakeLocal, 'Google', 'Chrome', 'User Data', 'Default', 'Bookmarks'), 'Chrome书签', 'https://a.example/');
      writeBm(path.join(fakeLocal, 'Google', 'Chrome', 'User Data', 'Profile 1', 'Bookmarks'), 'Chrome多配置', 'https://b.example/');
      fs.writeFileSync(path.join(fakeLocal, 'Google', 'Chrome', 'User Data', 'Profile 1', 'Preferences'), JSON.stringify({ profile: { name: '工作账号' } }));
      writeBm(path.join(fakeLocal, 'Microsoft', 'Edge', 'User Data', 'Default', 'Bookmarks'), 'Edge书签', 'https://c.example/');
      writeBm(path.join(fakeLocal, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default', 'Bookmarks'), 'Brave', 'https://d.example/');
      writeBm(path.join(fakeLocal, 'Vivaldi', 'User Data', 'Default', 'Bookmarks'), 'Vivaldi', 'https://e.example/');
      writeBm(path.join(fakeRoaming, 'Opera Software', 'Opera Stable', 'Bookmarks'), 'Opera', 'https://f.example/');
      writeBm(path.join(fakeRoaming, '360se6', 'User Data', 'Default', 'Bookmarks'), '360安全', 'https://g.example/');
      writeBm(path.join(fakeLocal, '360Chrome', 'Chrome', 'User Data', 'Default', 'Bookmarks'), '360极速', 'https://h.example/');
      writeBm(path.join(fakeLocal, 'Tencent', 'QQBrowser', 'User Data', 'Default', 'Bookmarks'), 'QQ浏览器', 'https://i.example/');

      const ffBackup = path.join(fakeRoaming, 'Mozilla', 'Firefox', 'Profiles', 'xyz.default-release', 'bookmarkbackups', 'bookmarks-2026-12-22.jsonlz4');
      fs.mkdirSync(path.dirname(ffBackup), { recursive: true });
      const ffJson = JSON.stringify({
        root: 'placesRoot',
        typeCode: 2,
        children: [{ root: 'toolbarFolder', typeCode: 2, children: [{ typeCode: 1, title: 'FF书签', uri: 'https://ff.example/' }] }]
      });
      fs.writeFileSync(ffBackup, compressMozLz4(Buffer.from(ffJson, 'utf8')));

      const chromeBmPath = path.join(fakeLocal, 'Google', 'Chrome', 'User Data', 'Default', 'Bookmarks');
      const mtimeBefore = fs.statSync(chromeBmPath).mtimeMs;
      const discovered = discoverBrowsers({ env: { LOCALAPPDATA: fakeLocal, APPDATA: fakeRoaming } });
      assert.strictEqual(discovered.readOnly, true);
      assert.strictEqual(discovered.count, 10, `expected 10 sources, got ${discovered.count}`);
      assert.strictEqual(fs.statSync(chromeBmPath).mtimeMs, mtimeBefore);

      // parseBookmarkFile on .jsonlz4
      const ffParsed = parseBookmarkFile(ffBackup);
      assert.strictEqual(ffParsed.format, 'firefox-jsonlz4');
      assert.strictEqual(ffParsed.bookmarks[0].title, 'FF书签');
    });

    await test('显式写回 Chromium 书签前强制生成 .bak 时间戳快照并可还原', () => {
      const target = path.join(tmpRoot, 'synthetic-browser', 'Bookmarks');
      const backupDir = path.join(tmpRoot, 'synthetic-backups');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const origContent = JSON.stringify(makeChromiumJson([{ type: 'url', name: 'Original', url: 'https://orig.example/' }]), null, 2);
      fs.writeFileSync(target, origContent, 'utf8');

      const snap = createBackupSnapshot(target, backupDir);
      assert.ok(fs.existsSync(snap.backupPath));
      assert.ok(/\.bak$/.test(snap.backupPath));

      const writeRes = writeChromiumBookmarks(target, [
        { title: 'Cleaned', url: 'https://clean.example/', folder: '开发', addDate: 1700000000000 }
      ], { backupDir });
      assert.ok(writeRes.backup && fs.existsSync(writeRes.backup.backupPath));
      assert.strictEqual(fs.readFileSync(writeRes.backup.backupPath, 'utf8'), origContent);

      const reparsed = parseChromiumBookmarks(fs.readFileSync(target, 'utf8'));
      assert.strictEqual(reparsed.length, 1);
      assert.strictEqual(reparsed[0].title, 'Cleaned');
      assert.strictEqual(reparsed[0].folder, '书签栏 / 开发');
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log(`\n单元测试汇总: ${passed} 通过, ${failed} 失败`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
