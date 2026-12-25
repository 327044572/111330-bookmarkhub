'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseBookmarkFile, parseChromiumBookmarks, decompressMozLz4, parseFirefoxJson, readFirefoxSqlite } = require('./parsers');

function safeReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    return null;
  }
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return [];
  }
}

function safeStat(file) {
  try {
    return fs.statSync(file);
  } catch (e) {
    return null;
  }
}

function getChromiumBrowserSpecs(env) {
  const local = env.LOCALAPPDATA || '';
  const roaming = env.APPDATA || '';
  return [
    {
      key: 'chrome',
      name: 'Google Chrome',
      kind: 'chromium',
      roots: [local && path.join(local, 'Google', 'Chrome', 'User Data')].filter(Boolean)
    },
    {
      key: 'edge',
      name: 'Microsoft Edge',
      kind: 'chromium',
      roots: [local && path.join(local, 'Microsoft', 'Edge', 'User Data')].filter(Boolean)
    },
    {
      key: 'brave',
      name: 'Brave',
      kind: 'chromium',
      roots: [local && path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data')].filter(Boolean)
    },
    {
      key: 'vivaldi',
      name: 'Vivaldi',
      kind: 'chromium',
      roots: [local && path.join(local, 'Vivaldi', 'User Data')].filter(Boolean)
    },
    {
      key: 'opera',
      name: 'Opera',
      kind: 'opera',
      roots: [
        roaming && path.join(roaming, 'Opera Software', 'Opera Stable'),
        roaming && path.join(roaming, 'Opera Software', 'Opera GX Stable')
      ].filter(Boolean)
    },
    {
      key: '360se',
      name: '360安全浏览器',
      kind: 'chromium',
      roots: [
        roaming && path.join(roaming, '360se6', 'User Data'),
        local && path.join(local, '360se6', 'User Data')
      ].filter(Boolean)
    },
    {
      key: '360chrome',
      name: '360极速浏览器',
      kind: 'chromium',
      roots: [
        local && path.join(local, '360Chrome', 'Chrome', 'User Data'),
        local && path.join(local, '360ChromeX', 'Chrome', 'User Data')
      ].filter(Boolean)
    },
    {
      key: 'qqbrowser',
      name: 'QQ浏览器',
      kind: 'chromium',
      roots: [
        local && path.join(local, 'Tencent', 'QQBrowser', 'User Data'),
        local && path.join(local, 'Tencent', 'QQBrowser', 'User Data', 'Default')
      ].filter(Boolean)
    }
  ];
}

function readChromiumProfileName(profileDir, fallback) {
  const prefs = safeReadJson(path.join(profileDir, 'Preferences'));
  const custom = prefs && prefs.profile && prefs.profile.name;
  return (typeof custom === 'string' && custom.trim()) ? custom.trim() : fallback;
}

function countChromiumUrlsQuick(filePath) {
  try {
    const items = parseChromiumBookmarks(fs.readFileSync(filePath, 'utf8'));
    return items.length;
  } catch (e) {
    return -1;
  }
}

function discoverChromiumProfiles(spec, seenFiles, sources) {
  for (const root of spec.roots) {
    if (!fs.existsSync(root)) continue;

    // Opera stores Bookmarks directly inside Opera Stable / Opera GX Stable.
    if (spec.kind === 'opera') {
      const directFile = path.join(root, 'Bookmarks');
      const norm = directFile.toLowerCase();
      if (!seenFiles.has(norm) && fs.existsSync(directFile)) {
        const st = safeStat(directFile);
        if (st && st.isFile()) {
          seenFiles.add(norm);
          const profileLabel = /gx/i.test(root) ? 'Opera GX' : 'Default';
          sources.push({
            id: `${spec.key}:${Buffer.from(norm).toString('base64url').slice(0, 12)}`,
            browserKey: spec.key,
            browser: spec.name,
            profile: profileLabel,
            profileDir: root,
            filePath: directFile,
            format: 'chromium-json',
            readOnly: true,
            writableTarget: true,
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
            estimatedCount: countChromiumUrlsQuick(directFile)
          });
        }
      }
      continue;
    }

    // Also handle case where root itself directly contains Bookmarks (e.g. QQBrowser/Default).
    const entries = safeReaddir(root);
    const candidateDirs = [];
    if (fs.existsSync(path.join(root, 'Bookmarks'))) {
      candidateDirs.push({ dir: root, dirName: path.basename(root) });
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (/^(Default|Profile\s+\d+|Guest Profile|System Profile|User\d+)$/i.test(entry.name)) {
        candidateDirs.push({ dir: path.join(root, entry.name), dirName: entry.name });
      }
    }

    for (const { dir, dirName } of candidateDirs) {
      const bmFile = path.join(dir, 'Bookmarks');
      const norm = bmFile.toLowerCase();
      if (seenFiles.has(norm)) continue;
      const st = safeStat(bmFile);
      if (!st || !st.isFile()) continue;
      seenFiles.add(norm);
      const profileName = readChromiumProfileName(dir, dirName);
      sources.push({
        id: `${spec.key}:${Buffer.from(norm).toString('base64url').slice(0, 12)}`,
        browserKey: spec.key,
        browser: spec.name,
        profile: profileName === dirName ? dirName : `${dirName} (${profileName})`,
        profileDir: dir,
        filePath: bmFile,
        format: 'chromium-json',
        readOnly: true,
        writableTarget: true,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        estimatedCount: countChromiumUrlsQuick(bmFile)
      });
    }
  }
}

function discoverFirefoxProfiles(firefoxRoots, seenFiles, sources) {
  for (const root of firefoxRoots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of safeReaddir(root)) {
      if (!entry.isDirectory()) continue;
      const profDir = path.join(root, entry.name);
      const backupsDir = path.join(profDir, 'bookmarkbackups');
      let latestBackup = null;
      if (fs.existsSync(backupsDir)) {
        for (const bf of safeReaddir(backupsDir)) {
          if (!bf.isFile() || !/\.jsonlz4$/i.test(bf.name)) continue;
          const full = path.join(backupsDir, bf.name);
          const st = safeStat(full);
          if (!st) continue;
          if (!latestBackup || st.mtimeMs > latestBackup.mtimeMs || (st.mtimeMs === latestBackup.mtimeMs && bf.name > latestBackup.name)) {
            latestBackup = { full, name: bf.name, st };
          }
        }
      }
      if (latestBackup) {
        const norm = latestBackup.full.toLowerCase();
        if (!seenFiles.has(norm)) {
          seenFiles.add(norm);
          let estimatedCount = -1;
          try {
            const raw = decompressMozLz4(fs.readFileSync(latestBackup.full));
            estimatedCount = parseFirefoxJson(raw.toString('utf8')).length;
          } catch (e) { /* keep -1 */ }
          sources.push({
            id: `firefox:${Buffer.from(norm).toString('base64url').slice(0, 12)}`,
            browserKey: 'firefox',
            browser: 'Firefox',
            profile: entry.name,
            profileDir: profDir,
            filePath: latestBackup.full,
            format: 'firefox-jsonlz4',
            readOnly: true,
            writableTarget: false,
            sizeBytes: latestBackup.st.size,
            mtimeMs: latestBackup.st.mtimeMs,
            estimatedCount
          });
        }
      }

      const sqliteFile = path.join(profDir, 'places.sqlite');
      const sqNorm = sqliteFile.toLowerCase();
      if (!seenFiles.has(sqNorm)) {
        const st = safeStat(sqliteFile);
        if (st && st.isFile()) {
          seenFiles.add(sqNorm);
          sources.push({
            id: `firefox-db:${Buffer.from(sqNorm).toString('base64url').slice(0, 12)}`,
            browserKey: 'firefox',
            browser: 'Firefox (places.sqlite)',
            profile: entry.name,
            profileDir: profDir,
            filePath: sqliteFile,
            format: 'firefox-sqlite',
            readOnly: true,
            writableTarget: false,
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
            estimatedCount: -1
          });
        }
      }
    }
  }
}

/**
 * Strictly read-only discovery of local browser bookmark files.
 * Pass options.env or options.customSpecs to scan synthetic test directories without touching real profiles.
 */
function discoverBrowsers(options = {}) {
  const env = options.env || {
    LOCALAPPDATA: process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    APPDATA: process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  };
  const specs = Array.isArray(options.customSpecs) ? options.customSpecs : getChromiumBrowserSpecs(env);
  const firefoxRoots = Array.isArray(options.firefoxRoots)
    ? options.firefoxRoots
    : [env.APPDATA && path.join(env.APPDATA, 'Mozilla', 'Firefox', 'Profiles')].filter(Boolean);

  const seenFiles = new Set();
  const sources = [];

  for (const spec of specs) {
    if (spec.kind === 'firefox') {
      discoverFirefoxProfiles(spec.roots || [], seenFiles, sources);
    } else {
      discoverChromiumProfiles(spec, seenFiles, sources);
    }
  }
  discoverFirefoxProfiles(firefoxRoots, seenFiles, sources);

  sources.sort((a, b) => a.browser.localeCompare(b.browser, 'zh-CN') || a.profile.localeCompare(b.profile, 'zh-CN'));
  return {
    scannedAt: Date.now(),
    readOnly: true,
    count: sources.length,
    sources
  };
}

function importFromSource(source) {
  if (!source || !source.filePath) {
    throw new Error('无效的书签来源');
  }
  if (source.format === 'firefox-sqlite') {
    const res = readFirefoxSqlite(source.filePath, {
      browser: source.browser || 'Firefox',
      profile: source.profile || ''
    });
    if (!res.ok) throw new Error(res.error);
    return {
      source,
      format: `firefox-sqlite (${res.engine})`,
      bookmarks: res.bookmarks
    };
  }
  const parsed = parseBookmarkFile(source.filePath, {
    browser: source.browser || '浏览器',
    profile: source.profile || ''
  });
  return {
    source,
    format: parsed.format,
    bookmarks: parsed.bookmarks
  };
}

module.exports = {
  getChromiumBrowserSpecs,
  discoverBrowsers,
  importFromSource
};
