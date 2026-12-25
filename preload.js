'use strict';

require('./kit/preload');

const { contextBridge, webUtils } = require('electron');

contextBridge.exposeInMainWorld('__bookmarkFiles', {
  getPathForFile(file) {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        const p = webUtils.getPathForFile(file);
        if (p) return String(p);
      }
    } catch (e) { /* ignore */ }
    return file && typeof file.path === 'string' ? file.path : '';
  }
});
