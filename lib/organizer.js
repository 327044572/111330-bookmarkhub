'use strict';

const crypto = require('crypto');

const TRACKING_EXACT_PARAMS = new Set([
  'spm', 'spm_id_from', 'fbclid', 'gclid', 'yclid', 'dclid', 'msclkid',
  'mc_cid', 'mc_eid', 'igshid', 'si', 'ref_src', 'ref_url', 'mkt_tok',
  '_hsenc', '_hsmi', '_openstat', 's_kwcid', 'share_id', 'share_source',
  'share_medium', 'share_plat', 'share_from', 'share_session_id', 'share_tag',
  'vd_source', 'from', 'isappinstalled', 'wxfrom', 'wx_header', 'scene',
  'clicktime', 'enterid', 'subscene', 'pass_ticket', 'chksm', 'mpshare'
]);

const GENERIC_FOLDERS = new Set([
  '', '未分类', '书签栏', '其他书签', '移动书签', '移动设备书签', '书签菜单',
  'bookmarks bar', 'other bookmarks', 'mobile bookmarks', 'bookmarks menu',
  'bookmarks', 'favorites', '收藏夹', '收藏栏', '新建文件夹', 'default', '未命名文件夹'
]);

const GENERIC_TITLES = new Set([
  '', '无标题', 'untitled', 'new tab', '新标签页', 'home', '首页', 'index', 'loading', '加载中'
]);

const CATEGORIES = [
  'AI',
  '开发',
  '设计',
  '影音娱乐',
  '学习文档',
  '购物',
  '资讯',
  '社交',
  '工具',
  '未分类'
];

const CATEGORY_RULES = [
  {
    category: 'AI',
    domains: [
      'openai.com', 'chatgpt.com', 'anthropic.com', 'claude.ai', 'gemini.google.com',
      'aistudio.google.com', 'huggingface.co', 'deepseek.com', 'kimi.moonshot.cn',
      'moonshot.cn', 'qwen.ai', 'tongyi.aliyun.com', 'chatglm.cn', 'zhipuai.cn',
      'perplexity.ai', 'midjourney.com', 'civitai.com', 'replicate.com', 'openrouter.ai',
      'siliconflow.cn', 'poe.com', 'coze.com', 'coze.cn', 'dify.ai', 'ollama.com',
      'cursor.com', 'cursor.sh', 'v0.dev', 'grok.com', 'x.ai', 'mistral.ai', 'groq.com'
    ],
    keywords: [
      'chatgpt', 'openai', 'claude', 'gemini', 'llm', 'gpt-', 'deepseek', 'hugging face',
      'prompt', '大模型', '人工智能', 'ai工具', 'ai助手', '智能体', 'agent', 'rag',
      'stable diffusion', 'midjourney', 'comfyui', 'lora', 'ollama', '向量数据库'
    ]
  },
  {
    category: '开发',
    domains: [
      'github.com', 'gitlab.com', 'gitee.com', 'stackoverflow.com', 'npmjs.com',
      'pypi.org', 'crates.io', 'pkg.go.dev', 'hub.docker.com', 'docker.com',
      'vercel.com', 'netlify.com', 'cloudflare.com', 'console.cloud.google.com',
      'aws.amazon.com', 'azure.microsoft.com', 'codepen.io', 'codesandbox.io',
      'jsfiddle.net', 'leetcode.com', 'leetcode.cn', 'juejin.cn', 'csdn.net',
      'cnblogs.com', 'segmentfault.com', 'oschina.net', 'v2ex.com', 'npmjs.org',
      'nodejs.org', 'python.org', 'rust-lang.org', 'typescriptlang.org', 'vuejs.org',
      'react.dev', 'nextjs.org', 'tailwindcss.com', 'electronjs.org', 'visualstudio.com',
      'jetbrains.com', 'postman.com', 'localhost', '127.0.0.1'
    ],
    keywords: [
      'github', 'git', 'api', 'sdk', '源码', '开源', '编程', '代码', '前端', '后端',
      '全栈', '算法', '数据结构', 'docker', 'kubernetes', 'linux', 'nginx', 'redis',
      'mysql', 'postgres', 'sqlite', 'node.js', 'typescript', 'javascript', 'python',
      'rust', 'golang', 'java', 'c++', 'electron', 'vscode', 'webpack', 'vite', 'graphql'
    ]
  },
  {
    category: '设计',
    domains: [
      'figma.com', 'dribbble.com', 'behance.net', 'canva.com', 'canva.cn',
      'zcool.com.cn', 'huaban.com', 'pinterest.com', 'unsplash.com', 'pexels.com',
      'pixabay.com', 'iconfont.cn', 'iconpark.oceanengine.com', 'lucide.dev',
      'coolors.co', 'colorhunt.co', 'fonts.google.com', 'adobe.com', 'sketch.com',
      'framer.com', 'mastergo.com', 'js.design', 'lanhuapp.com', 'ui8.net', 'freepik.com'
    ],
    keywords: [
      'figma', 'ui设计', 'ux', '平面设计', '海报', '配色', '字体', '图标', 'icon',
      '插画', '原型', '素材', '壁纸', '矢量', 'svg', 'mockup', '样机', '摄影图库',
      'photoshop', 'illustrator', 'blender', '站酷', '花瓣'
    ]
  },
  {
    category: '影音娱乐',
    domains: [
      'bilibili.com', 'youtube.com', 'youtu.be', 'vimeo.com', 'twitch.tv',
      'netflix.com', 'douban.com', 'movie.douban.com', 'iqiyi.com', 'youku.com',
      'v.qq.com', 'mgtv.com', 'douyu.com', 'huya.com', 'acfun.cn', 'spotify.com',
      'music.163.com', 'y.qq.com', 'music.apple.com', 'soundcloud.com', 'steam',
      'steampowered.com', 'epicgames.com', 'nintendo.com', 'pixiv.net'
    ],
    keywords: [
      '视频', '电影', '番剧', '动漫', '音乐', '歌单', '播客', '直播', '游戏',
      'bilibili', 'b站', 'youtube', 'netflix', 'spotify', 'steam', '影视', '纪录片', 'mv'
    ]
  },
  {
    category: '学习文档',
    domains: [
      'developer.mozilla.org', 'mdn.io', 'docs.python.org', 'learn.microsoft.com',
      'coursera.org', 'edx.org', 'udemy.com', 'khanacademy.org', 'icourse163.org',
      'xuetangx.com', 'wikipedia.org', 'baike.baidu.com', 'arxiv.org', 'scholar.google.com',
      'notion.so', 'notion.site', 'yuque.com', 'feishu.cn', 'wolai.com', 'read.douban.com',
      'z-library', 'weread.qq.com', 'runoob.com', 'w3schools.com', 'zh.javascript.info',
      'liaoxuefeng.com', 'oi-wiki.org', 'roadmap.sh', 'geeksforgeeks.org', 'freecodecamp.org'
    ],
    keywords: [
      '文档', '教程', '指南', '手册', '课程', '学习', '论文', '百科', '维基',
      'documentation', 'docs', 'tutorial', 'guide', 'reference', 'wiki', 'course',
      'handbook', 'spec', '规范', '笔记', '知识库', '电子书', '公开课'
    ]
  },
  {
    category: '购物',
    domains: [
      'taobao.com', 'tmall.com', 'jd.com', 'pinduoduo.com', 'amazon.com', 'amazon.cn',
      'ebay.com', 'aliexpress.com', 'suning.com', 'smzdm.com', 'vip.com', 'dangdang.com',
      'apple.com.cn', 'mi.com', 'vmall.com', 'xianyu.com', 'goofish.com', '1688.com',
      'ikea.cn', 'etsy.com', 'bestbuy.com'
    ],
    keywords: [
      '淘宝', '天猫', '京东', '拼多多', '亚马逊', '值得买', '优惠券', '折扣',
      '购物车', '旗舰店', '商品', '比价', '二手', '闲鱼', '海淘', '购物', '商城'
    ]
  },
  {
    category: '资讯',
    domains: [
      'news.ycombinator.com', '36kr.com', 'ithome.com', 'sspai.com', 'huxiu.com',
      'geekpark.net', 'infoq.cn', 'infoq.com', 'techcrunch.com', 'theverge.com',
      'arstechnica.com', 'wired.com', 'bloomberg.com', 'reuters.com', 'bbc.com',
      'nytimes.com', 'wsj.com', 'caixin.com', 'thepaper.cn', 'guancha.cn', 'sina.com.cn',
      '163.com', 'qq.com', 'sohu.com', 'ifeng.com', 'solidot.org', 'ruanyifeng.com',
      'medium.com', 'substack.com'
    ],
    keywords: [
      '新闻', '资讯', '日报', '周刊', '快讯', '财经', '科技报道', '博客', '专栏',
      'news', 'newsletter', 'daily', 'weekly', 'digest', 'hacker news', '观察'
    ]
  },
  {
    category: '社交',
    domains: [
      'zhihu.com', 'weibo.com', 'xiaohongshu.com', 'x.com', 'twitter.com',
      'facebook.com', 'instagram.com', 'linkedin.com', 'reddit.com', 'discord.com',
      'telegram.org', 't.me', 'threads.net', 'mastodon.social', 'bsky.app',
      'tieba.baidu.com', 'ngabbs.com', 'qzone.qq.com', 'wx.qq.com'
    ],
    keywords: [
      '知乎', '微博', '小红书', '推特', '论坛', '社区', '贴吧', '社交', '讨论',
      'reddit', 'discord', 'telegram', 'twitter', '问答', '圈子'
    ]
  },
  {
    category: '工具',
    domains: [
      'translate.google.com', 'deepl.com', 'fanyi.baidu.com', 'fanyi.youdao.com',
      'tinypng.com', 'iloveimg.com', 'ilovepdf.com', 'smallpdf.com', 'remove.bg',
      'excalidraw.com', 'draw.io', 'diagrams.net', 'processon.com', 'xmind.net',
      'regex101.com', 'jsonformatter.org', 'tool.chinaz.com', 'ip138.com', 'speedtest.net',
      'bitwarden.com', '1password.com', 'mail.google.com', 'mail.qq.com', 'outlook.live.com',
      'pan.baidu.com', 'alipan.com', 'aliyundrive.com', 'drive.google.com', 'dropbox.com',
      'onedrive.live.com', 'lanzou', 'wolframalpha.com', 'caniuse.com', 'convertio.co',
      '111330.com', 'notion.so', 'trello.com', 'airtable.com'
    ],
    keywords: [
      '在线工具', '转换器', '翻译', '压缩', '去水印', '抠图', 'pdf', '二维码',
      '正则', '格式化', '网盘', '云盘', '邮箱', '测速', '画板', '流程图', '思维导图',
      'calculator', 'converter', 'generator', 'formatter', 'compressor', '效率', '工具箱'
    ]
  }
];

function canonicalizeUrl(rawUrl, options = {}) {
  const opts = Object.assign({
    stripTracking: true,
    ignoreProtocol: true,
    ignoreTrailingSlash: true,
    ignoreWww: false,
    ignoreHash: false
  }, options);

  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  let u;
  try {
    u = new URL(trimmed);
  } catch (e) {
    return trimmed.toLowerCase();
  }
  const scheme = u.protocol.toLowerCase();
  if (scheme !== 'http:' && scheme !== 'https:') {
    return trimmed;
  }

  const normalizedScheme = opts.ignoreProtocol ? 'https:' : scheme;
  let host = u.hostname.toLowerCase();
  if (opts.ignoreWww && host.startsWith('www.')) {
    host = host.slice(4);
  }
  let port = u.port;
  if ((scheme === 'http:' && port === '80') || (scheme === 'https:' && port === '443')) {
    port = '';
  }

  let pathname = u.pathname.replace(/\/{2,}/g, '/');
  if (!pathname) pathname = '/';
  if (opts.ignoreTrailingSlash && pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.replace(/\/+$/, '') || '/';
  }

  const params = [];
  for (const [k, v] of u.searchParams.entries()) {
    const kl = k.toLowerCase();
    if (opts.stripTracking && (kl.startsWith('utm_') || TRACKING_EXACT_PARAMS.has(kl))) {
      continue;
    }
    params.push([k, v]);
  }
  params.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const qs = params.length ? `?${new URLSearchParams(params).toString()}` : '';

  let hash = u.hash || '';
  if (opts.ignoreHash) {
    hash = '';
  } else if (hash === '#') {
    hash = '';
  }

  return `${normalizedScheme}//${host}${port ? `:${port}` : ''}${pathname}${qs}${hash}`;
}

function computeNearKey(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    let host = u.hostname.toLowerCase();
    if (host.startsWith('www.')) host = host.slice(4);
    let pathname = u.pathname.replace(/\/{2,}/g, '/');
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.replace(/\/+$/, '') || '/';
    return `${host}${pathname}`;
  } catch (e) {
    return '';
  }
}

function isGenericFolder(folder) {
  const parts = String(folder || '').split('/').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) return true;
  return parts.every((p) => GENERIC_FOLDERS.has(p));
}

function titleScore(title, url) {
  const t = String(title || '').trim();
  if (!t) return -10;
  const low = t.toLowerCase();
  if (GENERIC_TITLES.has(low)) return -5;
  if (t === url || /^https?:\/\//i.test(t)) return 0;
  let score = 20;
  const len = t.length;
  if (len >= 4 && len <= 60) score += 20;
  else if (len > 60 && len <= 120) score += 10;
  // Prefer readable titles with CJK or spaces rather than slug fragments
  if (/[\u4e00-\u9fa5]/.test(t)) score += 6;
  if (/\s/.test(t)) score += 3;
  // Penalize noisy notification prefixes like "(3) ..."
  if (/^\(\d+\)\s*/.test(t)) score -= 4;
  return score;
}

function folderScore(folder) {
  const f = String(folder || '').trim();
  if (!f || f === '未分类') return 0;
  if (isGenericFolder(f)) return 5;
  const depth = f.split('/').map((s) => s.trim()).filter(Boolean).length;
  return 20 + Math.min(depth, 4) * 5;
}

function mergeGroup(items, canonicalUrl) {
  const sortedByTitle = items.slice().sort((a, b) => titleScore(b.title, b.url) - titleScore(a.title, a.url));
  const sortedByFolder = items.slice().sort((a, b) => folderScore(b.folder) - folderScore(a.folder));
  const best = Object.assign({}, sortedByTitle[0]);

  best.title = sortedByTitle[0].title;
  best.folder = sortedByFolder[0].folder;
  best.folderParts = best.folder.split('/').map((s) => s.trim()).filter(Boolean);
  // Prefer https URL when identical
  const httpsOne = items.find((i) => /^https:\/\//i.test(i.url));
  if (httpsOne && /^http:\/\//i.test(best.url)) {
    best.url = httpsOne.url;
  }

  const sources = new Set();
  const tags = new Set();
  let minAdd = 0;
  let maxMod = 0;
  for (const it of items) {
    for (const s of (Array.isArray(it.sources) && it.sources.length ? it.sources : [it.browser || '导入'])) {
      if (s) sources.add(s);
    }
    for (const tg of (it.tags || [])) {
      if (tg) tags.add(tg);
    }
    if (it.addDate > 0 && (minAdd === 0 || it.addDate < minAdd)) minAdd = it.addDate;
    if (it.lastModified > maxMod) maxMod = it.lastModified;
  }
  best.sources = Array.from(sources);
  best.tags = Array.from(tags);
  best.addDate = minAdd;
  best.lastModified = maxMod;
  best.canonicalUrl = canonicalUrl;
  best.mergedCount = items.length;
  best.id = best.id || `bm_${crypto.createHash('sha1').update(canonicalUrl).digest('hex').slice(0, 12)}`;
  // Keep latest known link check status if any item was already checked
  const checkedOne = items.find((i) => i.status && i.status !== 'unchecked');
  if (checkedOne && (!best.status || best.status === 'unchecked')) {
    best.status = checkedOne.status;
    best.statusLabel = checkedOne.statusLabel;
    best.httpStatus = checkedOne.httpStatus;
    best.finalUrl = checkedOne.finalUrl;
  }
  return best;
}

function deduplicateBookmarks(bookmarks, options = {}) {
  const list = Array.isArray(bookmarks) ? bookmarks : [];
  const groups = new Map();

  for (const bm of list) {
    if (!bm || !bm.url) continue;
    const key = canonicalizeUrl(bm.url, options);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(bm);
  }

  const unique = [];
  const exactDuplicates = [];
  let duplicatesRemoved = 0;
  const byBrowser = {};

  for (const bm of list) {
    const b = (bm && bm.browser) || '未知';
    byBrowser[b] = (byBrowser[b] || 0) + 1;
  }

  for (const [key, items] of groups.entries()) {
    const merged = mergeGroup(items, key);
    unique.push(merged);
    if (items.length > 1) {
      duplicatesRemoved += items.length - 1;
      exactDuplicates.push({
        canonicalUrl: key,
        count: items.length,
        removedCount: items.length - 1,
        kept: { id: merged.id, title: merged.title, url: merged.url, folder: merged.folder },
        sources: merged.sources,
        items: items.map((it) => ({
          id: it.id,
          title: it.title,
          url: it.url,
          folder: it.folder,
          browser: it.browser,
          profile: it.profile || ''
        }))
      });
    }
  }

  // Near-duplicate detection (same host + path with different query params)
  const nearMap = new Map();
  for (const bm of unique) {
    const nk = computeNearKey(bm.url);
    if (!nk) continue;
    if (!nearMap.has(nk)) nearMap.set(nk, []);
    nearMap.get(nk).push(bm);
  }
  const nearDuplicates = [];
  for (const [nearKey, items] of nearMap.entries()) {
    if (items.length < 2) continue;
    nearDuplicates.push({
      nearKey,
      count: items.length,
      items: items.map((it) => ({
        id: it.id,
        title: it.title,
        url: it.url,
        folder: it.folder,
        sources: it.sources
      }))
    });
  }

  exactDuplicates.sort((a, b) => b.count - a.count);
  nearDuplicates.sort((a, b) => b.count - a.count);

  return {
    unique,
    exactDuplicates,
    nearDuplicates,
    stats: {
      inputCount: list.length,
      uniqueCount: unique.length,
      duplicatesRemoved,
      exactGroupCount: exactDuplicates.length,
      nearGroupCount: nearDuplicates.length,
      byBrowser
    }
  };
}

function categorizeBookmark(bm) {
  const urlStr = String((bm && bm.url) || '').toLowerCase();
  const titleStr = String((bm && bm.title) || '').toLowerCase();
  let host = '';
  try {
    host = new URL(urlStr).hostname.toLowerCase();
  } catch (e) { /* keep empty */ }

  // Pass 1: strong domain match
  for (const rule of CATEGORY_RULES) {
    for (const dom of rule.domains) {
      if (host === dom || host.endsWith(`.${dom}`) || (dom.includes('/') && urlStr.includes(dom)) || (dom === 'lanzou' && host.includes('lanzou')) || (dom === 'z-library' && host.includes('z-lib'))) {
        return rule.category;
      }
    }
  }
  // Pass 2: keyword match in title + URL
  const haystack = `${titleStr} ${urlStr}`;
  let bestCat = '未分类';
  let bestScore = 0;
  for (const rule of CATEGORY_RULES) {
    let score = 0;
    for (const kw of rule.keywords) {
      if (haystack.includes(kw.toLowerCase())) {
        score += kw.length >= 4 ? 2 : 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestCat = rule.category;
    }
  }
  return bestCat;
}

function autoCategorizeAll(bookmarks, options = {}) {
  const mode = options.mode || 'onlyUncategorized'; // 'onlyUncategorized' | 'replace' | 'prefix'
  let updated = 0;
  const counts = {};
  const list = (Array.isArray(bookmarks) ? bookmarks : []).map((bm) => {
    const cat = categorizeBookmark(bm);
    counts[cat] = (counts[cat] || 0) + 1;
    const next = Object.assign({}, bm, { category: cat });
    const isGeneric = isGenericFolder(bm.folder);
    if (mode === 'replace') {
      if (next.folder !== cat) {
        next.folder = cat;
        next.folderParts = [cat];
        updated++;
      }
    } else if (mode === 'prefix') {
      if (cat !== '未分类' && !String(bm.folder || '').startsWith(cat)) {
        const sub = isGeneric ? '' : String(bm.folder || '').trim();
        next.folder = sub ? `${cat} / ${sub}` : cat;
        next.folderParts = next.folder.split('/').map((s) => s.trim()).filter(Boolean);
        updated++;
      }
    } else {
      // onlyUncategorized: preserve custom folders, fill generic/root folders
      if (isGeneric && cat !== '未分类' && next.folder !== cat) {
        next.folder = cat;
        next.folderParts = [cat];
        updated++;
      }
    }
    return next;
  });
  return { bookmarks: list, updated, counts };
}

function buildFolderTree(bookmarks) {
  const map = new Map();
  for (const bm of (Array.isArray(bookmarks) ? bookmarks : [])) {
    const folder = String((bm && bm.folder) || '未分类').trim() || '未分类';
    map.set(folder, (map.get(folder) || 0) + 1);
  }
  return Array.from(map.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => {
      if (a.name === '未分类') return 1;
      if (b.name === '未分类') return -1;
      return b.count - a.count || a.name.localeCompare(b.name, 'zh-CN');
    });
}

function moveBookmarksToFolder(bookmarks, ids, targetFolder) {
  const idSet = new Set(Array.isArray(ids) ? ids : [ids]);
  const cleanFolder = String(targetFolder || '').split(/[\\/]+/).map((s) => s.trim()).filter(Boolean).join(' / ') || '未分类';
  let moved = 0;
  const list = (Array.isArray(bookmarks) ? bookmarks : []).map((bm) => {
    if (!idSet.has(bm.id)) return bm;
    moved++;
    return Object.assign({}, bm, {
      folder: cleanFolder,
      folderParts: cleanFolder.split(' / ').filter(Boolean)
    });
  });
  return { bookmarks: list, moved, folder: cleanFolder };
}

function renameFolder(bookmarks, oldName, newName) {
  const from = String(oldName || '').trim();
  const to = String(newName || '').split(/[\\/]+/).map((s) => s.trim()).filter(Boolean).join(' / ') || '未分类';
  let renamed = 0;
  const list = (Array.isArray(bookmarks) ? bookmarks : []).map((bm) => {
    if (String(bm.folder || '').trim() !== from) return bm;
    renamed++;
    return Object.assign({}, bm, {
      folder: to,
      folderParts: to.split(' / ').filter(Boolean)
    });
  });
  return { bookmarks: list, renamed, folder: to };
}

function deleteBookmarksByIds(bookmarks, ids) {
  const idSet = new Set(Array.isArray(ids) ? ids : [ids]);
  const list = Array.isArray(bookmarks) ? bookmarks : [];
  const remaining = list.filter((bm) => !idSet.has(bm.id));
  return { bookmarks: remaining, removed: list.length - remaining.length };
}

function assignUniqueIds(bookmarks) {
  const used = new Set();
  return (Array.isArray(bookmarks) ? bookmarks : []).map((bm, idx) => {
    let id = String((bm && bm.id) || '').trim();
    if (!id || used.has(id)) {
      id = `bm_${crypto.createHash('sha1').update(`${bm.url}\n${bm.folder || ''}\n${idx}`).digest('hex').slice(0, 12)}`;
      let salt = 1;
      while (used.has(id)) {
        id = `bm_${crypto.createHash('sha1').update(`${bm.url}\n${bm.folder || ''}\n${idx}\n${salt++}`).digest('hex').slice(0, 12)}`;
      }
    }
    used.add(id);
    return Object.assign({}, bm, { id });
  });
}

module.exports = {
  CATEGORIES,
  canonicalizeUrl,
  computeNearKey,
  isGenericFolder,
  deduplicateBookmarks,
  categorizeBookmark,
  autoCategorizeAll,
  buildFolderTree,
  moveBookmarksToFolder,
  renameFolder,
  deleteBookmarksByIds,
  assignUniqueIds
};
