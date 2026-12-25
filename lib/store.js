'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_STATE = () => ({
  bookmarks: [],
  sources: [],
  backups: [],
  exports: [],
  lastCheck: null,
  lastDedupStats: null,
  updatedAt: 0
});

class BookmarkStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'bookmarkhub-state.json');
    this.backupsDir = path.join(dataDir, 'backups');
    this.state = DEFAULT_STATE();
    this.saveTimer = null;
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          this.state = Object.assign(DEFAULT_STATE(), parsed);
          if (!Array.isArray(this.state.bookmarks)) this.state.bookmarks = [];
          if (!Array.isArray(this.state.sources)) this.state.sources = [];
          if (!Array.isArray(this.state.backups)) this.state.backups = [];
          if (!Array.isArray(this.state.exports)) this.state.exports = [];
        }
      }
    } catch (e) {
      this.state = DEFAULT_STATE();
    }
    return this.state;
  }

  get() {
    return this.state;
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 200);
    if (typeof this.saveTimer.unref === 'function') this.saveTimer.unref();
  }

  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      this.state.updatedAt = Date.now();
      const tmp = `${this.filePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(this.state), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (e) { /* ignore transient write error */ }
  }

  setBookmarks(bookmarks) {
    this.state.bookmarks = Array.isArray(bookmarks) ? bookmarks : [];
    this.scheduleSave();
    return this.state.bookmarks;
  }

  recordBackup(entry) {
    this.state.backups.unshift(entry);
    if (this.state.backups.length > 50) this.state.backups.length = 50;
    this.scheduleSave();
  }

  recordExport(entry) {
    this.state.exports.unshift(entry);
    if (this.state.exports.length > 50) this.state.exports.length = 50;
    this.scheduleSave();
  }

  clearAll() {
    this.state.bookmarks = [];
    this.state.lastCheck = null;
    this.state.lastDedupStats = null;
    this.scheduleSave();
  }
}

module.exports = { BookmarkStore };
