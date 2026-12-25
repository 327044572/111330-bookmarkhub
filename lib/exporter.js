'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const WEBKIT_EPOCH_DIFF_MS = 11644473600000;

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeCsvCell(value) {
  const s = String(value === undefined || value === null ? '' : value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function escapeMarkdownText(value) {
  return String(value || '').replace(/([\[\]\\])/g, '\\$1').replace(/[\r\n]+/g, ' ').trim();
}

function sanitizeExportUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const p = u.protocol.toLowerCase();
    if (p === 'http:' || p === 'https:' || p === 'ftp:' || p === 'file:') return raw;
    return '';
  } catch (e) {
    return '';
  }
}

function msToUnixSec(ms) {
  const n = Number(ms) || 0;
  return n > 0 ? Math.floor(n / 1000) : Math.floor(Date.now() / 1000);
}

function msToChromeTime(ms) {
  const n = Number(ms) || Date.now();
  return String(Math.round(n + WEBKIT_EPOCH_DIFF_MS) * 1000);
}

function filterForExport(bookmarks, options = {}) {
  const list = Array.isArray(bookmarks) ? bookmarks : [];
  if (options.excludeDead) {
    return list.filter((bm) => bm && bm.status !== 'dead');
  }
  return list.filter((bm) => bm && bm.url);
}

function buildNestedTree(bookmarks) {
  const root = { name: '', folders: new Map(), items: [] };
  for (const bm of bookmarks) {
    const parts = String(bm.folder || '未分类')
      .split(/[\\/]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    let node = root;
    for (const part of parts) {
      if (!node.folders.has(part)) {
        node.folders.set(part, { name: part, folders: new Map(), items: [] });
      }
      node = node.folders.get(part);
    }
    node.items.push(bm);
  }
  return root;
}

function exportNetscapeHtml(bookmarks, options = {}) {
  const list = filterForExport(bookmarks, options);
  const title = options.title || 'Bookmarks';
  const root = buildNestedTree(list);
  const nowSec = Math.floor(Date.now() / 1000);

  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file.',
    '     It will be read and overwritten.',
    '     DO NOT EDIT! -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    `<TITLE>${escapeHtml(title)}</TITLE>`,
    `<H1>${escapeHtml(title)}</H1>`,
    '<DL><p>'
  ];

  const writeNode = (node, indent) => {
    const pad = '    '.repeat(indent);
    const folderNames = Array.from(node.folders.keys()).sort((a, b) => a.localeCompare(b, 'zh-CN'));
    for (const name of folderNames) {
      const child = node.folders.get(name);
      lines.push(`${pad}<DT><H3 ADD_DATE="${nowSec}" LAST_MODIFIED="${nowSec}">${escapeHtml(name)}</H3>`);
      lines.push(`${pad}<DL><p>`);
      writeNode(child, indent + 1);
      lines.push(`${pad}</DL><p>`);
    }
    for (const bm of node.items) {
      const safeHref = options.allowUnsafeSchemes ? String(bm.url || '') : (sanitizeExportUrl(bm.url) || '');
      if (!safeHref) continue;
      const addSec = msToUnixSec(bm.addDate);
      const modAttr = bm.lastModified > 0 ? ` LAST_MODIFIED="${msToUnixSec(bm.lastModified)}"` : '';
      const iconAttr = bm.icon && /^data:image\/(png|jpeg|gif|webp|x-icon);base64,/i.test(bm.icon)
        ? ` ICON="${escapeHtml(bm.icon)}"`
        : '';
      lines.push(`${pad}<DT><A HREF="${escapeHtml(safeHref)}" ADD_DATE="${addSec}"${modAttr}${iconAttr}>${escapeHtml(bm.title || safeHref)}</A>`);
    }
  };

  writeNode(root, 1);
  lines.push('</DL><p>');
  return `${lines.join('\n')}\n`;
}

function exportJson(bookmarks, options = {}) {
  const list = filterForExport(bookmarks, options);
  const payload = {
    app: 'com.111330.bookmarkhub',
    version: '1.0.0',
    exportedAt: new Date().toISOString(),
    count: list.length,
    bookmarks: list.map((bm) => ({
      title: bm.title,
      url: bm.url,
      folder: bm.folder || '未分类',
      browser: bm.browser || '',
      sources: bm.sources || [],
      tags: bm.tags || [],
      addDate: bm.addDate || 0,
      lastModified: bm.lastModified || 0,
      status: bm.status || 'unchecked',
      httpStatus: bm.httpStatus || 0,
      finalUrl: bm.finalUrl || ''
    }))
  };
  return JSON.stringify(payload, null, 2);
}

function exportCsv(bookmarks, options = {}) {
  const list = filterForExport(bookmarks, options);
  const header = ['标题', '网址', '文件夹', '来源', '标签', '添加时间', '检测状态', 'HTTP状态码', '跳转目标'];
  const lines = [header.map(escapeCsvCell).join(',')];
  for (const bm of list) {
    const dt = bm.addDate > 0 ? new Date(bm.addDate).toISOString() : '';
    lines.push([
      bm.title || '',
      bm.url || '',
      bm.folder || '未分类',
      (Array.isArray(bm.sources) && bm.sources.length ? bm.sources.join(' | ') : (bm.browser || '')),
      (Array.isArray(bm.tags) ? bm.tags.join(';') : ''),
      dt,
      bm.statusLabel || bm.status || '',
      bm.httpStatus || '',
      bm.finalUrl || ''
    ].map(escapeCsvCell).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function exportMarkdown(bookmarks, options = {}) {
  const list = filterForExport(bookmarks, options);
  const grouped = new Map();
  for (const bm of list) {
    const folder = bm.folder || '未分类';
    if (!grouped.has(folder)) grouped.set(folder, []);
    grouped.get(folder).push(bm);
  }
  const lines = [
    `# ${options.title || '跨浏览器书签清单'}`,
    '',
    `> 导出时间：${new Date().toLocaleString('zh-CN')} · 共 ${list.length} 条书签 · ${grouped.size} 个文件夹`,
    ''
  ];
  const folders = Array.from(grouped.keys()).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  for (const f of folders) {
    const items = grouped.get(f);
    lines.push(`## ${f} (${items.length})`);
    lines.push('');
    for (const bm of items) {
      const safeUrl = sanitizeExportUrl(bm.url) || bm.url;
      const encodedUrl = String(safeUrl).replace(/\)/g, '%29').replace(/\(/g, '%28');
      const statusSuffix = bm.status && bm.status !== 'unchecked' && bm.status !== 'ok'
        ? ` \`[${bm.statusLabel || bm.status}]\``
        : '';
      lines.push(`- [${escapeMarkdownText(bm.title || safeUrl)}](${encodedUrl})${statusSuffix}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function formatTimestampForFile(d = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
}

function createBackupSnapshot(filePath, backupDir) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`要备份的文件不存在：${filePath}`);
  }
  const dir = backupDir || path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(filePath);
  const stamp = formatTimestampForFile();
  const backupPath = path.join(dir, `${base}.${stamp}.bak`);
  fs.copyFileSync(filePath, backupPath);
  const srcSize = fs.statSync(filePath).size;
  const dstSize = fs.statSync(backupPath).size;
  if (srcSize !== dstSize) {
    throw new Error('备份文件体积校验不一致，已取消写入');
  }
  return {
    backupPath,
    originalPath: path.resolve(filePath),
    bytes: dstSize,
    createdAt: Date.now()
  };
}

function buildChromiumBookmarksObject(bookmarks) {
  let idCounter = 1;
  const nextId = () => String(idCounter++);
  const makeGuid = () => (typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString('hex'));

  const makeFolder = (name, specialGuid) => ({
    children: [],
    date_added: msToChromeTime(Date.now()),
    date_last_used: '0',
    date_modified: msToChromeTime(Date.now()),
    guid: specialGuid || makeGuid(),
    id: nextId(),
    name,
    type: 'folder'
  });

  const bar = makeFolder('书签栏', '0bc5d13f-2cba-5d74-951f-3f233fe6c908');
  const other = makeFolder('其他书签', '82b081ec-3dd3-529c-8475-ab6c344590dd');
  const synced = makeFolder('移动设备书签', '4cf2e351-0e85-532b-bb37-df045d8f8d0f');

  const ensureSubFolder = (parent, parts) => {
    let cur = parent;
    for (const part of parts) {
      let existing = cur.children.find((c) => c.type === 'folder' && c.name === part);
      if (!existing) {
        existing = makeFolder(part);
        cur.children.push(existing);
      }
      cur = existing;
    }
    return cur;
  };

  for (const bm of bookmarks) {
    if (!bm || !bm.url) continue;
    const parts = String(bm.folder || '未分类').split(/[\\/]+/).map((s) => s.trim()).filter(Boolean);
    let rootNode = bar;
    let subParts = parts;
    if (parts[0] === '其他书签' || parts[0] === 'Other Bookmarks') {
      rootNode = other;
      subParts = parts.slice(1);
    } else if (parts[0] === '移动设备书签' || parts[0] === '移动书签') {
      rootNode = synced;
      subParts = parts.slice(1);
    } else if (parts[0] === '书签栏' || parts[0] === 'Bookmarks bar') {
      rootNode = bar;
      subParts = parts.slice(1);
    }
    const target = ensureSubFolder(rootNode, subParts);
    target.children.push({
      date_added: msToChromeTime(bm.addDate),
      date_last_used: '0',
      guid: makeGuid(),
      id: nextId(),
      name: String(bm.title || bm.url),
      type: 'url',
      url: String(bm.url)
    });
  }

  return {
    checksum: '',
    roots: {
      bookmark_bar: bar,
      other,
      synced
    },
    version: 1
  };
}

/**
 * Explicitly writes bookmarks to a Chromium Bookmarks JSON file.
 * Always takes a timestamped .bak snapshot first if the target file exists.
 */
function writeChromiumBookmarks(targetPath, bookmarks, options = {}) {
  const abs = path.resolve(targetPath);
  let backup = null;
  if (fs.existsSync(abs)) {
    backup = createBackupSnapshot(abs, options.backupDir);
  } else {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
  }
  const filtered = filterForExport(bookmarks, options);
  const obj = buildChromiumBookmarksObject(filtered);
  const tmpFile = `${abs}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmpFile, abs);
  return {
    targetPath: abs,
    count: filtered.length,
    backup
  };
}

function renderExport(format, bookmarks, options = {}) {
  const fmt = String(format || 'html').toLowerCase();
  if (fmt === 'html' || fmt === 'netscape') return exportNetscapeHtml(bookmarks, options);
  if (fmt === 'json') return exportJson(bookmarks, options);
  if (fmt === 'csv') return exportCsv(bookmarks, options);
  if (fmt === 'md' || fmt === 'markdown') return exportMarkdown(bookmarks, options);
  throw new Error(`不支持的导出格式：${format}`);
}

function saveExportFile(targetPath, format, bookmarks, options = {}) {
  const abs = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const content = renderExport(format, bookmarks, options);
  const tmpFile = `${abs}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, content, 'utf8');
  fs.renameSync(tmpFile, abs);
  return {
    filePath: abs,
    format,
    bytes: Buffer.byteLength(content, 'utf8'),
    count: filterForExport(bookmarks, options).length
  };
}

module.exports = {
  escapeHtml,
  escapeCsvCell,
  exportNetscapeHtml,
  exportJson,
  exportCsv,
  exportMarkdown,
  renderExport,
  saveExportFile,
  createBackupSnapshot,
  buildChromiumBookmarksObject,
  writeChromiumBookmarks
};
