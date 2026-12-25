'use strict';

const http = require('http');
const https = require('https');

const STATUS_LABELS = {
  ok: '正常',
  redirect: '已跳转',
  auth_blocked: '需登录/反爬',
  dead: '死链',
  timeout: '超时',
  error: '异常',
  skipped: '跳过',
  canceled: '已取消',
  unchecked: '未检测'
};

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HEAD_FALLBACK_CODES = new Set([400, 403, 405, 406, 501]);
const AUTH_BLOCKED_CODES = new Set([401, 403, 405, 429, 451]);
const DEAD_HTTP_CODES = new Set([404, 410]);
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const DEAD_NET_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ERR_INVALID_URL']);

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(cleanup, ms);
    const onAbort = () => cleanup();
    function cleanup() {
      clearTimeout(t);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }
    if (signal) {
      if (signal.aborted) return cleanup();
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function sameDomain(hostA, hostB) {
  const a = String(hostA || '').toLowerCase().replace(/^www\./, '');
  const b = String(hostB || '').toLowerCase().replace(/^www\./, '');
  return a === b;
}

class LinkChecker {
  constructor(options = {}) {
    this.defaults = Object.assign({
      concurrency: 12,
      timeoutMs: 6000,
      maxRedirects: 5,
      perDomainDelayMs: 120,
      maxPerDomain: 2,
      userAgent: DEFAULT_UA,
      rejectUnauthorized: false
    }, options);
    this.activeController = null;
    this.activeSockets = new Set();
    this.running = false;
  }

  isRunning() {
    return this.running;
  }

  cancel() {
    if (this.activeController && !this.activeController.signal.aborted) {
      this.activeController.abort();
    }
    for (const req of Array.from(this.activeSockets)) {
      try { req.destroy(new Error('ABORTED')); } catch (e) { /* ignore */ }
    }
    this.activeSockets.clear();
    return { canceled: true };
  }

  requestOnce(urlStr, method, timeoutMs, signal, opts) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        const err = new Error('ABORTED');
        err.code = 'ABORTED';
        return reject(err);
      }
      let parsed;
      try {
        parsed = new URL(urlStr);
      } catch (e) {
        const err = new Error('无效 URL');
        err.code = 'ERR_INVALID_URL';
        return reject(err);
      }
      const mod = parsed.protocol === 'https:' ? https : http;
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        this.activeSockets.delete(req);
        fn(val);
      };

      const headers = {
        'User-Agent': opts.userAgent || DEFAULT_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Connection': 'close'
      };
      if (method === 'GET') {
        headers.Range = 'bytes=0-1023';
      }

      const req = mod.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        rejectUnauthorized: opts.rejectUnauthorized === true
      }, (res) => {
        const statusCode = Number(res.statusCode) || 0;
        const location = res.headers && res.headers.location ? String(res.headers.location) : '';
        const serverHeader = res.headers && res.headers.server ? String(res.headers.server) : '';
        const cfMitigated = res.headers && (res.headers['cf-mitigated'] || res.headers['x-waf-status']);
        // Do not buffer full bodies: abort body stream after headers arrive.
        try { res.destroy(); } catch (e) { /* ignore */ }
        done(resolve, { statusCode, location, serverHeader, cfMitigated: !!cfMitigated, method });
      });

      this.activeSockets.add(req);

      const onAbort = () => {
        try { req.destroy(); } catch (e) { /* ignore */ }
        const err = new Error('ABORTED');
        err.code = 'ABORTED';
        done(reject, err);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        try { req.destroy(); } catch (e) { /* ignore */ }
        const err = new Error(`请求超时 (${timeoutMs}ms)`);
        err.code = 'ETIMEDOUT';
        done(reject, err);
      }, timeoutMs);

      req.on('error', (err) => {
        if (signal && signal.aborted) {
          const ae = new Error('ABORTED');
          ae.code = 'ABORTED';
          done(reject, ae);
          return;
        }
        done(reject, err);
      });

      req.end();
    });
  }

  async fetchWithFallback(urlStr, opts, signal) {
    let methodUsed = 'HEAD';
    let resp;
    try {
      resp = await this.requestOnce(urlStr, 'HEAD', opts.timeoutMs, signal, opts);
      if (HEAD_FALLBACK_CODES.has(resp.statusCode)) {
        methodUsed = 'GET';
        resp = await this.requestOnce(urlStr, 'GET', opts.timeoutMs, signal, opts);
      }
    } catch (err) {
      if (err && (err.code === 'ABORTED' || err.code === 'ETIMEDOUT' || err.code === 'ERR_INVALID_URL')) {
        throw err;
      }
      // Some servers abruptly reset HEAD requests; fallback to GET once.
      if (err && (err.code === 'ECONNRESET' || err.code === 'HPE_INVALID_CONSTANT' || err.code === 'EPIPE')) {
        methodUsed = 'GET';
        resp = await this.requestOnce(urlStr, 'GET', opts.timeoutMs, signal, opts);
      } else {
        throw err;
      }
    }
    return Object.assign({}, resp, { methodUsed });
  }

  async checkSingle(item, opts, signal) {
    const startAt = Date.now();
    const rawUrl = String((item && item.url) || '').trim();
    const baseResult = {
      id: item && item.id,
      url: rawUrl,
      status: 'unchecked',
      statusLabel: STATUS_LABELS.unchecked,
      httpStatus: 0,
      initialStatus: 0,
      finalUrl: '',
      redirectChain: [],
      redirectedDomain: false,
      methodUsed: '',
      latencyMs: 0,
      errorCode: '',
      errorMessage: '',
      checkedAt: Date.now()
    };

    let initialParsed;
    try {
      initialParsed = new URL(rawUrl);
    } catch (e) {
      return Object.assign(baseResult, {
        status: 'dead',
        statusLabel: STATUS_LABELS.dead,
        errorCode: 'ERR_INVALID_URL',
        errorMessage: '网址格式无效',
        latencyMs: Date.now() - startAt
      });
    }

    if (initialParsed.protocol !== 'http:' && initialParsed.protocol !== 'https:') {
      return Object.assign(baseResult, {
        status: 'skipped',
        statusLabel: STATUS_LABELS.skipped,
        errorMessage: `跳过非网页协议 (${initialParsed.protocol})`,
        latencyMs: Date.now() - startAt
      });
    }

    let currentUrl = initialParsed.href;
    let initialStatus = 0;
    let lastMethod = '';
    const redirectChain = [];
    const visited = new Set([currentUrl]);

    try {
      for (let hop = 0; hop <= opts.maxRedirects; hop++) {
        if (signal && signal.aborted) {
          return Object.assign(baseResult, {
            status: 'canceled',
            statusLabel: STATUS_LABELS.canceled,
            latencyMs: Date.now() - startAt
          });
        }
        const resp = await this.fetchWithFallback(currentUrl, opts, signal);
        lastMethod = resp.methodUsed;
        if (hop === 0) initialStatus = resp.statusCode;

        if (REDIRECT_CODES.has(resp.statusCode)) {
          if (!resp.location) {
            return Object.assign(baseResult, {
              status: 'redirect',
              statusLabel: STATUS_LABELS.redirect,
              httpStatus: resp.statusCode,
              initialStatus,
              finalUrl: currentUrl,
              redirectChain,
              methodUsed: lastMethod,
              errorMessage: '返回重定向状态码但缺少 Location 头',
              latencyMs: Date.now() - startAt
            });
          }
          let nextUrl;
          try {
            nextUrl = new URL(resp.location, currentUrl).href;
          } catch (e) {
            return Object.assign(baseResult, {
              status: 'dead',
              statusLabel: STATUS_LABELS.dead,
              httpStatus: resp.statusCode,
              initialStatus,
              redirectChain,
              errorMessage: `无效跳转地址：${resp.location}`,
              latencyMs: Date.now() - startAt
            });
          }
          redirectChain.push({ from: currentUrl, to: nextUrl, code: resp.statusCode });
          if (visited.has(nextUrl)) {
            return Object.assign(baseResult, {
              status: 'error',
              statusLabel: STATUS_LABELS.error,
              httpStatus: resp.statusCode,
              initialStatus,
              finalUrl: nextUrl,
              redirectChain,
              methodUsed: lastMethod,
              errorCode: 'REDIRECT_LOOP',
              errorMessage: '检测到循环重定向',
              latencyMs: Date.now() - startAt
            });
          }
          visited.add(nextUrl);
          currentUrl = nextUrl;
          if (hop === opts.maxRedirects) {
            return Object.assign(baseResult, {
              status: 'error',
              statusLabel: STATUS_LABELS.error,
              httpStatus: resp.statusCode,
              initialStatus,
              finalUrl: currentUrl,
              redirectChain,
              methodUsed: lastMethod,
              errorCode: 'TOO_MANY_REDIRECTS',
              errorMessage: `超过最大重定向次数 (${opts.maxRedirects})`,
              latencyMs: Date.now() - startAt
            });
          }
          continue;
        }

        const finalParsed = new URL(currentUrl);
        const domainChanged = redirectChain.length > 0 && !sameDomain(initialParsed.hostname, finalParsed.hostname);

        if (resp.statusCode >= 200 && resp.statusCode < 300) {
          if (domainChanged) {
            return Object.assign(baseResult, {
              status: 'redirect',
              statusLabel: STATUS_LABELS.redirect,
              httpStatus: resp.statusCode,
              initialStatus,
              finalUrl: currentUrl,
              redirectChain,
              redirectedDomain: true,
              methodUsed: lastMethod,
              latencyMs: Date.now() - startAt
            });
          }
          return Object.assign(baseResult, {
            status: 'ok',
            statusLabel: STATUS_LABELS.ok,
            httpStatus: resp.statusCode,
            initialStatus,
            finalUrl: redirectChain.length ? currentUrl : '',
            redirectChain,
            redirectedDomain: false,
            methodUsed: lastMethod,
            latencyMs: Date.now() - startAt
          });
        }

        if (AUTH_BLOCKED_CODES.has(resp.statusCode) || (resp.statusCode === 503 && (resp.cfMitigated || /cloudflare/i.test(resp.serverHeader)))) {
          return Object.assign(baseResult, {
            status: 'auth_blocked',
            statusLabel: STATUS_LABELS.auth_blocked,
            httpStatus: resp.statusCode,
            initialStatus,
            finalUrl: redirectChain.length ? currentUrl : '',
            redirectChain,
            redirectedDomain: domainChanged,
            methodUsed: lastMethod,
            errorMessage: `HTTP ${resp.statusCode}（需登录验证或触发反爬拦截，建议人工确认）`,
            latencyMs: Date.now() - startAt
          });
        }

        if (DEAD_HTTP_CODES.has(resp.statusCode)) {
          return Object.assign(baseResult, {
            status: 'dead',
            statusLabel: STATUS_LABELS.dead,
            httpStatus: resp.statusCode,
            initialStatus,
            finalUrl: redirectChain.length ? currentUrl : '',
            redirectChain,
            redirectedDomain: domainChanged,
            methodUsed: lastMethod,
            errorMessage: `HTTP ${resp.statusCode}（页面不存在或已永久移除）`,
            latencyMs: Date.now() - startAt
          });
        }

        return Object.assign(baseResult, {
          status: 'error',
          statusLabel: STATUS_LABELS.error,
          httpStatus: resp.statusCode,
          initialStatus,
          finalUrl: redirectChain.length ? currentUrl : '',
          redirectChain,
          redirectedDomain: domainChanged,
          methodUsed: lastMethod,
          errorMessage: `HTTP ${resp.statusCode}`,
          latencyMs: Date.now() - startAt
        });
      }
    } catch (err) {
      const code = (err && err.code) || '';
      if (code === 'ABORTED' || (signal && signal.aborted)) {
        return Object.assign(baseResult, {
          status: 'canceled',
          statusLabel: STATUS_LABELS.canceled,
          latencyMs: Date.now() - startAt
        });
      }
      if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'TIMEOUT') {
        return Object.assign(baseResult, {
          status: 'timeout',
          statusLabel: STATUS_LABELS.timeout,
          errorCode: code,
          errorMessage: `请求超时（>${opts.timeoutMs}ms）`,
          latencyMs: Date.now() - startAt
        });
      }
      if (DEAD_NET_CODES.has(code)) {
        return Object.assign(baseResult, {
          status: 'dead',
          statusLabel: STATUS_LABELS.dead,
          errorCode: code,
          errorMessage: code === 'ENOTFOUND' || code === 'EAI_AGAIN'
            ? `域名无法解析 (${code})`
            : `连接被拒绝或地址无效 (${code})`,
          latencyMs: Date.now() - startAt
        });
      }
      return Object.assign(baseResult, {
        status: 'error',
        statusLabel: STATUS_LABELS.error,
        errorCode: code,
        errorMessage: (err && err.message) || String(err),
        latencyMs: Date.now() - startAt
      });
    }
    return baseResult;
  }

  async checkAll(items, options = {}) {
    if (this.running) {
      this.cancel();
    }
    const opts = Object.assign({}, this.defaults, options);
    opts.concurrency = Math.max(1, Math.min(50, Number(opts.concurrency) || 12));
    opts.timeoutMs = Math.max(500, Math.min(30000, Number(opts.timeoutMs) || 6000));
    opts.perDomainDelayMs = Math.max(0, Math.min(5000, Number(opts.perDomainDelayMs) || 0));
    opts.maxPerDomain = Math.max(1, Math.min(10, Number(opts.maxPerDomain) || 2));

    const list = Array.isArray(items) ? items : [];
    const total = list.length;
    const results = new Array(total);
    const counts = { ok: 0, redirect: 0, auth_blocked: 0, dead: 0, timeout: 0, error: 0, skipped: 0, canceled: 0 };

    const controller = new AbortController();
    this.activeController = controller;
    this.running = true;

    const domainActive = new Map();
    const domainLastAt = new Map();
    const pendingIndices = list.map((_, i) => i);
    let done = 0;

    const getHost = (idx) => {
      try { return new URL(String(list[idx].url || '')).hostname.toLowerCase(); } catch (e) { return ''; }
    };

    const pickNextIndex = () => {
      for (let i = 0; i < pendingIndices.length; i++) {
        const idx = pendingIndices[i];
        const host = getHost(idx);
        const active = domainActive.get(host) || 0;
        if (!host || active < opts.maxPerDomain) {
          pendingIndices.splice(i, 1);
          return { idx, host, deferred: false };
        }
      }
      if (pendingIndices.length > 0) {
        return { idx: -1, host: '', deferred: true };
      }
      return null;
    };

    const worker = async () => {
      while (!controller.signal.aborted) {
        const next = pickNextIndex();
        if (!next) break;
        if (next.deferred) {
          await sleep(25, controller.signal);
          continue;
        }
        const { idx, host } = next;
        if (host) {
          domainActive.set(host, (domainActive.get(host) || 0) + 1);
          if (opts.perDomainDelayMs > 0) {
            const last = domainLastAt.get(host) || 0;
            const wait = opts.perDomainDelayMs - (Date.now() - last);
            if (wait > 0) await sleep(wait, controller.signal);
            domainLastAt.set(host, Date.now());
          }
        }

        let res;
        try {
          if (controller.signal.aborted) {
            res = { id: list[idx].id, url: list[idx].url, status: 'canceled', statusLabel: STATUS_LABELS.canceled, latencyMs: 0, checkedAt: Date.now() };
          } else {
            res = await this.checkSingle(list[idx], opts, controller.signal);
          }
        } finally {
          if (host) {
            const cur = (domainActive.get(host) || 1) - 1;
            if (cur <= 0) domainActive.delete(host);
            else domainActive.set(host, cur);
          }
        }

        results[idx] = res;
        if (counts[res.status] !== undefined) counts[res.status]++;
        done++;
        if (typeof opts.onProgress === 'function') {
          opts.onProgress({ done, total, current: res, counts: Object.assign({}, counts), canceled: controller.signal.aborted });
        }
      }
    };

    const workers = [];
    const count = Math.min(opts.concurrency, total);
    for (let i = 0; i < count; i++) workers.push(worker());
    await Promise.all(workers);

    const canceled = controller.signal.aborted;
    this.running = false;
    if (this.activeController === controller) this.activeController = null;

    const finalResults = [];
    for (let i = 0; i < total; i++) {
      if (results[i]) finalResults.push(results[i]);
    }
    return {
      total,
      checked: finalResults.filter((r) => r.status !== 'canceled').length,
      canceled,
      counts,
      results: finalResults
    };
  }
}

module.exports = {
  STATUS_LABELS,
  LinkChecker
};
