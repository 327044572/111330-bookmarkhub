'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const MOZLZ4_MAGIC = Buffer.from('mozLz40\0', 'ascii');
const MAX_MOZLZ4_OUTPUT = 64 * 1024 * 1024;
const WEBKIT_EPOCH_DIFF_MS = 11644473600000;

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

function makeBookmarkId(url, folder, idx) {
  const h = crypto.createHash('sha1').update(`${url}\n${folder}\n${idx || 0}`).digest('hex').slice(0, 12);
  return `bm_${h}`;
}

function chromeTimeToMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // Chrome/Chromium timestamps are microseconds since 1601-01-01
  if (n > 1e15) {
    const ms = Math.round(n / 1000 - WEBKIT_EPOCH_DIFF_MS);
    return ms > 0 && ms < 4102444800000 ? ms : 0;
  }
  return unixLikeToMs(n);
}

function firefoxTimeToMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // Firefox places/jsonlz4 timestamps are microseconds since Unix epoch
  if (n > 1e14) return Math.round(n / 1000);
  return unixLikeToMs(n);
}

function unixLikeToMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n > 1e12) return Math.round(n);
  if (n > 1e9) return Math.round(n * 1000);
  return 0;
}

function normalizeFolderParts(parts) {
  return (Array.isArray(parts) ? parts : [parts])
    .flatMap((p) => String(p || '').split(/[\\/]+/))
    .map((p) => p.trim())
    .filter(Boolean);
}

function normalizeFolderString(folder) {
  const parts = normalizeFolderParts(folder);
  return parts.length ? parts.join(' / ') : '未分类';
}

function makeItem({ title, url, folderParts, browser, profile, sourceFile, addDate, lastModified, tags, icon, status, statusLabel, httpStatus, finalUrl }) {
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl) return null;
  const parts = normalizeFolderParts(folderParts);
  const folder = parts.length ? parts.join(' / ') : '未分类';
  const cleanTitle = String(title || '').trim() || cleanUrl;
  const cleanTags = Array.isArray(tags)
    ? tags.map((t) => String(t || '').trim()).filter(Boolean)
    : String(tags || '').split(/[,，;；]/).map((t) => t.trim()).filter(Boolean);
  return {
    id: makeBookmarkId(cleanUrl, folder, 0),
    title: cleanTitle,
    url: cleanUrl,
    folder,
    folderParts: parts,
    browser: String(browser || '手动导入'),
    profile: String(profile || ''),
    sources: [profile ? `${browser || '手动导入'} (${profile})` : String(browser || '手动导入')],
    sourceFile: String(sourceFile || ''),
    addDate: Number(addDate) || 0,
    lastModified: Number(lastModified) || 0,
    tags: Array.from(new Set(cleanTags)),
    icon: String(icon || ''),
    status: status || 'unchecked',
    statusLabel: statusLabel || '未检测',
    httpStatus: httpStatus || 0,
    finalUrl: finalUrl || ''
  };
}

/**
 * Pure Node decoder for Firefox bookmarkbackups/*.jsonlz4 (mozLz40\0 + uint32 LE + raw LZ4 block).
 */
function decompressMozLz4(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 12) {
    throw new Error('jsonlz4 文件过短，格式无效');
  }
  if (!buf.subarray(0, 8).equals(MOZLZ4_MAGIC)) {
    throw new Error('不是有效的 mozLz40 文件头');
  }
  const expectedSize = buf.readUInt32LE(8);
  if (expectedSize > MAX_MOZLZ4_OUTPUT) {
    throw new Error(`jsonlz4 解压体积过大 (${expectedSize} 字节)，已拒绝`);
  }
  const out = Buffer.allocUnsafe(expectedSize);
  let ip = 12;
  let op = 0;

  while (ip < buf.length) {
    const token = buf[ip++];
    let litLen = token >>> 4;
    if (litLen === 15) {
      let b;
      do {
        if (ip >= buf.length) throw new Error('jsonlz4 字面量长度截断');
        b = buf[ip++];
        litLen += b;
      } while (b === 255);
    }
    if (ip + litLen > buf.length) throw new Error('jsonlz4 字面量数据截断');
    if (op + litLen > expectedSize) throw new Error('jsonlz4 解压输出溢出（字面量）');
    buf.copy(out, op, ip, ip + litLen);
    ip += litLen;
    op += litLen;

    if (ip >= buf.length) break;

    if (ip + 2 > buf.length) throw new Error('jsonlz4 偏移字段截断');
    const offset = buf.readUInt16LE(ip);
    ip += 2;
    if (offset === 0 || offset > op) throw new Error(`jsonlz4 非法回溯偏移: ${offset}`);

    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let b;
      do {
        if (ip >= buf.length) throw new Error('jsonlz4 匹配长度截断');
        b = buf[ip++];
        matchLen += b;
      } while (b === 255);
    }
    if (op + matchLen > expectedSize) throw new Error('jsonlz4 解压输出溢出（匹配）');

    // Byte-by-byte copy handles overlapping matches accurately (offset < matchLen).
    let src = op - offset;
    for (let i = 0; i < matchLen; i++) {
      out[op++] = out[src++];
    }
  }

  if (op !== expectedSize) {
    throw new Error(`jsonlz4 解压长度不匹配：预期 ${expectedSize}，实际 ${op}`);
  }
  return out;
}

/**
 * Pure Node encoder for Firefox mozLz40\0 format (hash-table LZ4 block compression).
 */
function compressMozLz4(input) {
  const src = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const n = src.length;
  const header = Buffer.alloc(12);
  MOZLZ4_MAGIC.copy(header, 0);
  header.writeUInt32LE(n, 8);
  if (n === 0) return header;

  const chunks = [];
  const writeLenExt = (len) => {
    while (len >= 255) {
      chunks.push(Buffer.from([255]));
      len -= 255;
    }
    chunks.push(Buffer.from([len]));
  };
  const emitLiterals = (start, end) => {
    const litLen = end - start;
    const token = (Math.min(litLen, 15) << 4);
    chunks.push(Buffer.from([token]));
    if (litLen >= 15) writeLenExt(litLen - 15);
    if (litLen > 0) chunks.push(src.subarray(start, end));
  };

  if (n < 13) {
    emitLiterals(0, n);
    return Buffer.concat([header, ...chunks]);
  }

  const hashSize = 1 << 14;
  const hashTable = new Int32Array(hashSize).fill(-1);
  const hash4 = (pos) => {
    const v = src.readUInt32LE(pos);
    return ((Math.imul(v, 2654435761) >>> 18) & (hashSize - 1));
  };

  let anchor = 0;
  let ip = 0;
  const limit = n - 12; // Leave tail room for valid LZ4 ending literals

  while (ip <= limit) {
    const h = hash4(ip);
    const ref = hashTable[h];
    hashTable[h] = ip;

    if (ref >= 0 && ip - ref <= 0xffff && ip - ref > 0
      && src[ref] === src[ip] && src[ref + 1] === src[ip + 1]
      && src[ref + 2] === src[ip + 2] && src[ref + 3] === src[ip + 3]) {
      const litLen = ip - anchor;
      let matchLen = 4;
      const maxMatch = (n - 5) - ip;
      while (matchLen < maxMatch && src[ref + matchLen] === src[ip + matchLen]) {
        matchLen++;
      }

      const litCode = Math.min(litLen, 15);
      const matchCode = Math.min(matchLen - 4, 15);
      chunks.push(Buffer.from([(litCode << 4) | matchCode]));
      if (litLen >= 15) writeLenExt(litLen - 15);
      if (litLen > 0) chunks.push(src.subarray(anchor, ip));

      const offBuf = Buffer.allocUnsafe(2);
      offBuf.writeUInt16LE(ip - ref, 0);
      chunks.push(offBuf);

      if (matchLen >= 19) writeLenExt(matchLen - 19);
      ip += matchLen;
      anchor = ip;
      if (ip <= limit) {
        hashTable[hash4(ip - 2)] = ip - 2;
      }
      continue;
    }
    ip++;
  }

  emitLiterals(anchor, n);
  return Buffer.concat([header, ...chunks]);
}

function decodeHtmlEntities(str) {
  return String(str || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, ent) => {
    const low = ent.toLowerCase();
    if (low === 'amp') return '&';
    if (low === 'lt') return '<';
    if (low === 'gt') return '>';
    if (low === 'quot') return '"';
    if (low === 'apos') return "'";
    if (low === 'nbsp') return ' ';
    if (low.startsWith('#x')) {
      const code = parseInt(low.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : m;
    }
    if (low.startsWith('#')) {
      const code = parseInt(low.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : m;
    }
    return m;
  });
}

function parseTagAttrs(attrText) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(String(attrText || '')))) {
    attrs[m[1].toLowerCase()] = decodeHtmlEntities(m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4]));
  }
  return attrs;
}

const CHROMIUM_ROOT_LABELS = {
  bookmark_bar: '书签栏',
  other: '其他书签',
  synced: '移动设备书签'
};

function parseChromiumBookmarks(input, meta = {}) {
  const data = typeof input === 'string' ? JSON.parse(stripBom(input)) : input;
  if (!data || typeof data !== 'object' || !data.roots || typeof data.roots !== 'object') {
    throw new Error('不是有效的 Chromium Bookmarks JSON（缺少 roots 字段）');
  }
  const results = [];
  const browser = meta.browser || 'Chromium';
  const profile = meta.profile || '';
  const sourceFile = meta.sourceFile || '';

  const walk = (node, folderParts) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'url' && node.url) {
      const item = makeItem({
        title: node.name,
        url: node.url,
        folderParts,
        browser,
        profile,
        sourceFile,
        addDate: chromeTimeToMs(node.date_added),
        lastModified: chromeTimeToMs(node.date_modified || node.date_last_used)
      });
      if (item) results.push(item);
      return;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (!child || typeof child !== 'object') continue;
        if (child.type === 'folder' || (!child.url && Array.isArray(child.children))) {
          const nextName = String(child.name || '').trim();
          walk(child, nextName ? folderParts.concat(nextName) : folderParts);
        } else {
          walk(child, folderParts);
        }
      }
    }
  };

  for (const [rootKey, rootNode] of Object.entries(data.roots)) {
    if (!rootNode || typeof rootNode !== 'object') continue;
    const label = CHROMIUM_ROOT_LABELS[rootKey] || String(rootNode.name || rootKey).trim();
    walk(rootNode, label ? [label] : []);
  }
  return results;
}

const FIREFOX_ROOT_LABELS = {
  placesRoot: '',
  toolbarFolder: '书签栏',
  menuFolder: '书签菜单',
  unfiledFolder: '其他书签',
  mobileFolder: '移动书签'
};

function parseFirefoxJson(input, meta = {}) {
  const data = typeof input === 'string' ? JSON.parse(stripBom(input)) : input;
  if (!data || typeof data !== 'object') {
    throw new Error('不是有效的 Firefox 书签 JSON');
  }
  const results = [];
  const browser = meta.browser || 'Firefox';
  const profile = meta.profile || '';
  const sourceFile = meta.sourceFile || '';

  const walk = (node, folderParts) => {
    if (!node || typeof node !== 'object') return;
    // Skip tags container and smart query places: URIs
    if (node.root === 'tagsFolder') return;
    const isUri = node.typeCode === 1 || node.type === 'text/x-moz-place';
    const isFolder = node.typeCode === 2 || node.type === 'text/x-moz-place-container' || Array.isArray(node.children);
    if (isUri && node.uri) {
      const uri = String(node.uri).trim();
      if (/^place:/i.test(uri)) return;
      const item = makeItem({
        title: node.title,
        url: uri,
        folderParts,
        browser,
        profile,
        sourceFile,
        addDate: firefoxTimeToMs(node.dateAdded),
        lastModified: firefoxTimeToMs(node.lastModified),
        tags: node.tags || ''
      });
      if (item) results.push(item);
      return;
    }
    if (isFolder && Array.isArray(node.children)) {
      let nextParts = folderParts;
      if (node.root && Object.prototype.hasOwnProperty.call(FIREFOX_ROOT_LABELS, node.root)) {
        const mapped = FIREFOX_ROOT_LABELS[node.root];
        nextParts = mapped ? folderParts.concat(mapped) : folderParts;
      } else {
        const name = String(node.title || '').trim();
        if (name) nextParts = folderParts.concat(name);
      }
      for (const child of node.children) walk(child, nextParts);
    }
  };

  walk(data, []);
  return results;
}

function parseNetscapeHtml(htmlInput, meta = {}) {
  const html = stripBom(htmlInput);
  const browser = meta.browser || 'HTML 导入';
  const profile = meta.profile || '';
  const sourceFile = meta.sourceFile || '';
  const results = [];

  const tokenRe = /<(\/?)(dl|h3|a)\b([^>]*)>|([^<]+)/gi;
  const folderStack = [];
  let pendingFolder = null;
  let inH3 = false;
  let h3Text = '';
  let inA = false;
  let aAttrs = null;
  let aText = '';

  let m;
  while ((m = tokenRe.exec(html))) {
    const isClose = m[1] === '/';
    const tag = m[2] ? m[2].toLowerCase() : '';
    const rawAttrs = m[3] || '';
    const text = m[4];

    if (text !== undefined) {
      if (inH3) h3Text += text;
      else if (inA) aText += text;
      continue;
    }

    if (tag === 'h3' && !isClose) {
      inH3 = true;
      h3Text = '';
    } else if (tag === 'h3' && isClose) {
      if (inH3) {
        pendingFolder = decodeHtmlEntities(h3Text).trim();
        inH3 = false;
      }
    } else if (tag === 'dl' && !isClose) {
      if (pendingFolder !== null) {
        folderStack.push(pendingFolder || '未命名文件夹');
        pendingFolder = null;
      } else if (folderStack.length > 0) {
        folderStack.push('');
      }
    } else if (tag === 'dl' && isClose) {
      if (folderStack.length > 0) folderStack.pop();
      pendingFolder = null;
    } else if (tag === 'a' && !isClose) {
      inA = true;
      aAttrs = parseTagAttrs(rawAttrs);
      aText = '';
    } else if (tag === 'a' && isClose) {
      if (inA && aAttrs && aAttrs.href) {
        const parts = folderStack.filter(Boolean);
        const item = makeItem({
          title: decodeHtmlEntities(aText).trim(),
          url: aAttrs.href,
          folderParts: parts,
          browser,
          profile,
          sourceFile,
          addDate: unixLikeToMs(aAttrs.add_date),
          lastModified: unixLikeToMs(aAttrs.last_modified),
          tags: aAttrs.tags || '',
          icon: aAttrs.icon || ''
        });
        if (item) results.push(item);
      }
      inA = false;
      aAttrs = null;
      aText = '';
    }
  }
  return results;
}

function parseCsvRows(text) {
  const input = stripBom(text);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.length > 0)) rows.push(row);
  return rows;
}

function parseCsvBookmarks(csvInput, meta = {}) {
  const rows = parseCsvRows(csvInput);
  if (!rows.length) return [];
  const header = rows[0].map((h) => String(h || '').trim().toLowerCase());
  const findCol = (aliases) => header.findIndex((h) => aliases.includes(h));

  const titleCol = findCol(['title', 'name', '标题', '名称', '书签标题']);
  const urlCol = findCol(['url', 'href', 'link', '网址', '链接']);
  const folderCol = findCol(['folder', 'category', 'dir', 'path', '文件夹', '分类', '目录']);
  const browserCol = findCol(['browser', 'source', '来源', '来源浏览器', '浏览器']);
  const tagsCol = findCol(['tags', 'tag', '标签']);
  const dateCol = findCol(['adddate', 'add_date', 'added', 'created', '添加时间', '创建时间']);

  if (urlCol < 0) {
    throw new Error('CSV 缺少网址列（需要 url / href / link / 网址 / 链接）');
  }

  const results = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const url = (r[urlCol] || '').trim();
    if (!url) continue;
    const rawDate = dateCol >= 0 ? (r[dateCol] || '').trim() : '';
    const parsedDate = rawDate ? (Number.isFinite(Number(rawDate)) ? unixLikeToMs(rawDate) : (Date.parse(rawDate) || 0)) : 0;
    const item = makeItem({
      title: titleCol >= 0 ? r[titleCol] : url,
      url,
      folderParts: folderCol >= 0 ? r[folderCol] : '未分类',
      browser: (browserCol >= 0 && r[browserCol]) ? r[browserCol] : (meta.browser || 'CSV 导入'),
      profile: meta.profile || '',
      sourceFile: meta.sourceFile || '',
      tags: tagsCol >= 0 ? r[tagsCol] : '',
      addDate: parsedDate
    });
    if (item) results.push(item);
  }
  return results;
}

function parseJsonBookmarks(input, meta = {}) {
  const data = typeof input === 'string' ? JSON.parse(stripBom(input)) : input;
  if (Array.isArray(data)) {
    return data
      .map((entry) => makeItem({
        title: entry && (entry.title || entry.name),
        url: entry && (entry.url || entry.href || entry.uri),
        folderParts: entry && (entry.folderParts || entry.folder || entry.category || '未分类'),
        browser: (entry && entry.browser) || meta.browser || 'JSON 导入',
        profile: (entry && entry.profile) || meta.profile || '',
        sourceFile: meta.sourceFile || '',
        addDate: entry && unixLikeToMs(entry.addDate || entry.dateAdded || entry.date_added),
        lastModified: entry && unixLikeToMs(entry.lastModified || entry.date_modified),
        tags: entry && entry.tags
      }))
      .filter(Boolean);
  }
  if (data && typeof data === 'object') {
    if (data.roots && typeof data.roots === 'object') {
      return parseChromiumBookmarks(data, meta);
    }
    if (Array.isArray(data.bookmarks)) {
      return parseJsonBookmarks(data.bookmarks, meta);
    }
    if (Array.isArray(data.children) && (data.root || data.typeCode !== undefined || data.guid)) {
      return parseFirefoxJson(data, meta);
    }
  }
  throw new Error('无法识别的 JSON 书签格式');
}

const FIREFOX_SQL = `
SELECT b.id, b.parent, b.type, b.title, b.dateAdded, b.lastModified, p.url
FROM moz_bookmarks b
LEFT JOIN moz_places p ON b.fk = p.id
ORDER BY b.id ASC
`;

function buildBookmarksFromFirefoxRows(rows, meta = {}) {
  const byId = new Map();
  for (const r of rows) {
    byId.set(Number(r.id), r);
  }
  const ROOT_TITLE_MAP = {
    menu: '书签菜单',
    toolbar: '书签栏',
    unfiled: '其他书签',
    mobile: '移动书签',
    'Bookmarks Menu': '书签菜单',
    'Bookmarks Toolbar': '书签栏',
    'Other Bookmarks': '其他书签',
    'Mobile Bookmarks': '移动书签'
  };
  const folderPath = (parentId) => {
    const parts = [];
    const seen = new Set();
    let curId = Number(parentId);
    while (curId > 0 && !seen.has(curId)) {
      seen.add(curId);
      const node = byId.get(curId);
      if (!node || Number(node.parent) === 0) break;
      const raw = String(node.title || '').trim();
      if (raw && raw !== 'root' && raw !== 'tags') {
        parts.unshift(ROOT_TITLE_MAP[raw] || raw);
      }
      curId = Number(node.parent);
    }
    return parts;
  };
  const results = [];
  for (const r of rows) {
    if (Number(r.type) !== 1 || !r.url) continue;
    const uri = String(r.url).trim();
    if (/^place:/i.test(uri)) continue;
    const parts = folderPath(r.parent);
    if (parts.some((p) => p === 'tags')) continue;
    const item = makeItem({
      title: r.title,
      url: uri,
      folderParts: parts,
      browser: meta.browser || 'Firefox',
      profile: meta.profile || '',
      sourceFile: meta.sourceFile || '',
      addDate: firefoxTimeToMs(r.dateAdded),
      lastModified: firefoxTimeToMs(r.lastModified)
    });
    if (item) results.push(item);
  }
  return results;
}

const PY_FIREFOX_READER = [
  'import sys, json, sqlite3, urllib.parse, os',
  'p = os.path.abspath(sys.argv[1]).replace("\\\\", "/")',
  'uri = "file:" + urllib.parse.quote(p, safe="/:") + "?mode=ro"',
  'con = sqlite3.connect(uri, uri=True)',
  'con.row_factory = sqlite3.Row',
  'cur = con.cursor()',
  'cur.execute("SELECT b.id, b.parent, b.type, b.title, b.dateAdded, b.lastModified, p.url FROM moz_bookmarks b LEFT JOIN moz_places p ON b.fk = p.id ORDER BY b.id ASC")',
  'rows = [dict(r) for r in cur.fetchall()]',
  'con.close()',
  'sys.stdout.buffer.write(json.dumps(rows, ensure_ascii=False).encode("utf-8"))'
].join('\n');

function querySqliteRowsReadOnly(tempDb) {
  // 1) Node 22.5+ built-in node:sqlite
  try {
    const nodeSqlite = require('node:sqlite');
    if (nodeSqlite && typeof nodeSqlite.DatabaseSync === 'function') {
      const db = new nodeSqlite.DatabaseSync(tempDb, { readOnly: true });
      try {
        return { engine: 'node:sqlite', rows: db.prepare(FIREFOX_SQL).all() };
      } finally {
        db.close();
      }
    }
  } catch (e) { /* unavailable */ }

  // 2) better-sqlite3 if installed in host/runtime
  try {
    const Database = require('better-sqlite3');
    const db = new Database(tempDb, { readonly: true, fileMustExist: true });
    try {
      return { engine: 'better-sqlite3', rows: db.prepare(FIREFOX_SQL).all() };
    } finally {
      db.close();
    }
  } catch (e) { /* unavailable */ }

  // 3) sqlite3 CLI (shell: false)
  try {
    const out = execFileSync('sqlite3', ['-json', '-readonly', tempDb, FIREFOX_SQL], {
      shell: false,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { engine: 'sqlite3-cli', rows: JSON.parse(out || '[]') };
  } catch (e) { /* unavailable */ }

  // 4) python / python3 stdlib sqlite3 (shell: false)
  for (const pyBin of ['python', 'python3']) {
    try {
      const out = execFileSync(pyBin, ['-c', PY_FIREFOX_READER, tempDb], {
        shell: false,
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      return { engine: pyBin, rows: JSON.parse(out || '[]') };
    } catch (e) { /* try next */ }
  }

  return { engine: null, rows: null };
}

/**
 * Safely copies Firefox places.sqlite (+ optional WAL/SHM) to a temp dir and reads read-only.
 */
function readFirefoxSqlite(sqlitePath, meta = {}) {
  if (!sqlitePath || !fs.existsSync(sqlitePath)) {
    return { ok: false, engine: null, bookmarks: [], error: 'places.sqlite 文件不存在' };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bmhub-ff-'));
  try {
    const tempDb = path.join(tmpDir, 'places.sqlite');
    fs.copyFileSync(sqlitePath, tempDb);
    for (const ext of ['-wal', '-shm']) {
      const sidecar = sqlitePath + ext;
      if (fs.existsSync(sidecar)) {
        try { fs.copyFileSync(sidecar, tempDb + ext); } catch (e) { /* ignore optional sidecar */ }
      }
    }
    const { engine, rows } = querySqliteRowsReadOnly(tempDb);
    if (!engine) {
      return {
        ok: false,
        engine: null,
        bookmarks: [],
        error: '当前运行环境无可用 SQLite 读取器，请优先使用 Firefox bookmarkbackups/*.jsonlz4 备份文件'
      };
    }
    const bookmarks = buildBookmarksFromFirefoxRows(rows, Object.assign({}, meta, { sourceFile: sqlitePath }));
    return { ok: true, engine, bookmarks, error: '' };
  } catch (err) {
    return { ok: false, engine: null, bookmarks: [], error: (err && err.message) || String(err) };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

function parseBookmarkFile(filePath, meta = {}) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`书签文件不存在：${abs}`);
  }
  const base = path.basename(abs).toLowerCase();
  const ext = path.extname(abs).toLowerCase();
  const fileMeta = Object.assign({}, meta, { sourceFile: abs });

  if (ext === '.jsonlz4') {
    const buf = fs.readFileSync(abs);
    const jsonBuf = decompressMozLz4(buf);
    return {
      format: 'firefox-jsonlz4',
      bookmarks: parseFirefoxJson(jsonBuf.toString('utf8'), Object.assign({ browser: 'Firefox' }, fileMeta))
    };
  }
  if (ext === '.sqlite' || ext === '.sqlite3' || ext === '.db' || base === 'places.sqlite') {
    const res = readFirefoxSqlite(abs, Object.assign({ browser: 'Firefox' }, fileMeta));
    if (!res.ok) throw new Error(res.error);
    return { format: `firefox-sqlite (${res.engine})`, bookmarks: res.bookmarks };
  }
  if (ext === '.html' || ext === '.htm') {
    const text = fs.readFileSync(abs, 'utf8');
    return { format: 'netscape-html', bookmarks: parseNetscapeHtml(text, fileMeta) };
  }
  if (ext === '.csv') {
    const text = fs.readFileSync(abs, 'utf8');
    return { format: 'csv', bookmarks: parseCsvBookmarks(text, fileMeta) };
  }

  // Default: inspect content for JSON (Chromium Bookmarks has no extension!) or HTML
  const buf = fs.readFileSync(abs);
  if (buf.length >= 8 && buf.subarray(0, 8).equals(MOZLZ4_MAGIC)) {
    const jsonBuf = decompressMozLz4(buf);
    return {
      format: 'firefox-jsonlz4',
      bookmarks: parseFirefoxJson(jsonBuf.toString('utf8'), Object.assign({ browser: 'Firefox' }, fileMeta))
    };
  }
  const text = stripBom(buf.toString('utf8'));
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const data = JSON.parse(text);
    const format = data && data.roots ? 'chromium-json'
      : (data && Array.isArray(data.children) ? 'firefox-json' : 'json');
    return { format, bookmarks: parseJsonBookmarks(data, fileMeta) };
  }
  if (/<!doctype\s+netscape|<dl\b|<a\s+href=/i.test(text)) {
    return { format: 'netscape-html', bookmarks: parseNetscapeHtml(text, fileMeta) };
  }
  if (ext === '.json') {
    return { format: 'json', bookmarks: parseJsonBookmarks(text, fileMeta) };
  }
  throw new Error(`不支持的书签文件格式：${path.basename(abs)}`);
}

module.exports = {
  MOZLZ4_MAGIC,
  chromeTimeToMs,
  firefoxTimeToMs,
  normalizeFolderParts,
  normalizeFolderString,
  decodeHtmlEntities,
  decompressMozLz4,
  compressMozLz4,
  parseChromiumBookmarks,
  parseFirefoxJson,
  parseNetscapeHtml,
  parseCsvBookmarks,
  parseJsonBookmarks,
  readFirefoxSqlite,
  buildBookmarksFromFirefoxRows,
  parseBookmarkFile
};
