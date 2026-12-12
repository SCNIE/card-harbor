// ============================================================================
// 角色卡仓库 · Card Harbor for TauriTavern / SillyTavern
// ----------------------------------------------------------------------------
// 把 py-work/miss（蜜丝AI）与 py-work/soulai（SoulAI）的抓卡能力搬进酒馆：
//   · 浏览 / 搜索两个站点的角色卡，多选导入角色库（CCv3 + 头像 + 角色书）
//   · 按「内容指纹」判重：站内 id、正文哈希、名称三层，跨来源也能认出来
//   · 记录每个来源的版本号与内容哈希，可检测更新并原地更新已有卡
//   · 可扫描现有角色库建立记录，避免重复导入
//   · 电脑与手机共用同一套界面（抽屉 + 响应式样式）
//
// 网络：站点接口受 CORS 限制，按「Tauri 原生 HTTP → 直连 → 中继」依次尝试。
//   · SoulAI 接口开放 Access-Control-Allow-Origin: *，直连即可
//   · 蜜丝AI 不返回 CORS 头，浏览器直连读不到 → 需要 Tauri HTTP 或中继
// ============================================================================

(function () {
'use strict';

// ------------------------------- 常量 -------------------------------------
var MODULE_ID = 'card-harbor';
var VERSION = '1.9.8';
// 映射版本按来源分开：扩展升级不再把所有来源的旧卡都重导一遍。
// 蜜丝这次改了正文图片的处理（抽出地址、留 Markdown、写进 gallery），
// 所以 1.6.3 只让蜜丝来源的卡按新规则重写一遍。
var MAP_VERSION = {
  missai: '1.8.4',
  soulai: '1.5.0',
  chub: '1.5.0',
  meimo: '1.7.8',
  risu: '1.9.3',
  file: '1.7.3'
};
var DB_KEY = 'card-harbor.db.v1';

var DEFAULTS = {
  source: 'missai',
  missaiHost: 'missai.space',
  soulaiHost: 'gre.iggyj.com',
  soulaiToken: '',
  chubHost: 'gateway.chub.ai',
  risuHost: 'realm.risuai.net',
  risuToken: '',
  meimoHost: 'meimoai15.com',
  meimoCategories: [],
  transport: 'auto',
  relayPrefix: '',
  keepPanel: false,
  trimDesc: true,
  withBook: true,
  updateMode: 'inplace',
  autoCheckOnOpen: false,
  autoUpdate: false,
  pageSize: 20,
  browsePageSize: 50,
  timeout: 25,
  avatarMax: 1024,
  recPageSize: 50,
  recSort: 'updated',
  importConcurrency: 3,
  // 单张卡导入的最长等待（秒）。图多的卡（CG 上百张）本身就要好几分钟，
  // 但不能无限等：超过这个时间就判失败、队列继续往下走，免得整块面板被一张卡锁死。
  importTimeout: 600,
  thumbProxy: true,
  skipConfirm: false,
  uiMode: 'settings',
  // 正文插图存到酒馆本地图片库（user/images/<imgDir>/），并把卡里的地址换成本地路径
  localizeImages: true,
  imgDir: 'card-harbor',
  // 只有头像、没有任何正文插图的卡不写记录（用户明确要求：这种别记）
  recordOnlyWithImages: true,
  // 图库 / 小窗用静帧缩略图（动图只取第一帧），避免几十张 4K 大图一起解码把手机拖卡
  staticThumbs: true,
  // 左下角魔法棒进入面板；小窗常驻展示图库图片
  showWand: false,        // 宿主自带魔法棒，默认不再自造按钮（没有魔法棒时自动兜底显示）
  wandDirect: true,       // 点魔法棒直接开仓库（关掉则只挂在原生扩展菜单里）
  showMini: true,
  miniHidden: false,
  // 调试钩子：'1' 时把 importOne / removeCardImages 这类有副作用的函数挂到 window.__cardHarborDev
  debug: ''
};

var USER_TOKEN = '{{user}}';

function mapVersionOf(site) {
  return MAP_VERSION[site] || VERSION;
}

// 记录上的 mapVer 与当前映射版本一致就算最新；旧版（含 1.4.x 蜜丝卡）需要重写一遍
function mapVersionMatches(site, recVer) {
  return String(recVer || '') === mapVersionOf(site);
}

// ------------------------------- 小工具 -----------------------------------
function log() {
  try {
    console.log.apply(console, ['[角色卡仓库]'].concat([].slice.call(arguments)));
  } catch (e) { /* ignore */ }
}

function warn() {
  try {
    console.warn.apply(console, ['[角色卡仓库]'].concat([].slice.call(arguments)));
  } catch (e) { /* ignore */ }
}

function errMsg(e) {
  if (!e) return '未知错误';
  if (typeof e === 'string') return e;
  return e.message || String(e);
}

// ------------------------------- 运行日志 ---------------------------------
// 为什么要有：手机上开不了 DevTools，桌面端让用户翻控制台也不现实。
// 这里留一份环形日志（时间 / 级别 / 模块 / 消息 / 附加数据），设置页能直接看、能导出。
// 每次请求（含走了哪条通道、状态码、耗时、字节数）都会落一条，出问题一眼能看出断在哪。
var CHLOG = { max: 1500, keep: 500, buf: [], lv: 'debug', timer: null, subs: [], prev: null };
var CHLOG_RANK = { debug: 10, info: 20, warn: 30, error: 40 };
var CHLOG_KEY = 'cardharbor.logs.v1';

function ch2(n, w) {
  n = String(n);
  while (n.length < (w || 2)) n = '0' + n;
  return n;
}

function chStamp(t) {
  var d = new Date(t || Date.now());
  return ch2(d.getHours()) + ':' + ch2(d.getMinutes()) + ':' + ch2(d.getSeconds()) + '.' + ch2(d.getMilliseconds(), 3);
}

function chShortUrl(u, lim) {
  var s = String(u === undefined || u === null ? '' : u).replace(/^https?:\/\//, '');
  lim = lim || 110;
  return s.length > lim ? s.slice(0, lim) + '…' : s;
}

function chArg(v) {
  var s;
  if (v === undefined) return '';
  if (v === null) return 'null';
  if (typeof v === 'string') s = v;
  else if (typeof v === 'number' || typeof v === 'boolean') s = String(v);
  else { try { s = JSON.stringify(v); } catch (e) { s = String(v); } }
  s = String(s).replace(/\s+/g, ' ');
  return s.length > 300 ? s.slice(0, 300) + '…(' + s.length + ')' : s;
}

function chLog(level, tag, msg, data) {
  try {
    level = CHLOG_RANK[level] ? level : 'info';
    if (CHLOG_RANK[level] < CHLOG_RANK[CHLOG.lv]) return;
    var rec = { t: Date.now(), lv: level, tag: String(tag || '-'), msg: String(msg === undefined || msg === null ? '' : msg), data: chArg(data) };
    CHLOG.buf.push(rec);
    if (CHLOG.buf.length > CHLOG.max) CHLOG.buf.splice(0, CHLOG.buf.length - CHLOG.max);
    try {
      var fn = level === 'error' ? console.error : (level === 'warn' ? console.warn : console.log);
      fn.call(console, '[ch:' + rec.tag + '] ' + rec.msg, data === undefined ? '' : data);
    } catch (e1) { /* ignore */ }
    chLogPersistSoon();
    for (var i = 0; i < CHLOG.subs.length; i++) {
      try { CHLOG.subs[i](rec); } catch (e2) { /* ignore */ }
    }
  } catch (e) { /* 日志自己绝不能把主流程搞挂 */ }
}

function chLogLine(r) {
  return chStamp(r.t) + ' [' + r.lv + '] ' + r.tag + '  ' + r.msg + (r.data ? '  ' + r.data : '');
}

function chLogPersistSoon() {
  if (CHLOG.timer) return;
  CHLOG.timer = setTimeout(function () {
    CHLOG.timer = null;
    try {
      var tail = CHLOG.buf.slice(-CHLOG.keep).map(chLogLine);
      localStorage.setItem(CHLOG_KEY, JSON.stringify(tail));
    } catch (e) { /* 存不下就算了，内存里还有 */ }
  }, 1500);
}

function chLogRestore() {
  try {
    var arr = JSON.parse(localStorage.getItem(CHLOG_KEY) || '[]');
    if (Array.isArray(arr) && arr.length) CHLOG.prev = arr.slice(-200);
  } catch (e) { /* ignore */ }
}

function chLogDump() {
  var out = ['# 角色卡仓库 ' + VERSION + ' 运行日志',
    '# 导出时间 ' + new Date().toLocaleString(),
    '# 环境 ' + (typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : ''),
    '# 页面 ' + (typeof location !== 'undefined' ? String(location.origin || '') : ''),
    ''];
  if (CHLOG.prev && CHLOG.prev.length) {
    out.push('--- 上次会话（末尾 ' + CHLOG.prev.length + ' 条）---');
    out.push.apply(out, CHLOG.prev);
    out.push('');
  }
  out.push('--- 本次会话 ---');
  CHLOG.buf.forEach(function (r) { out.push(chLogLine(r)); });
  return out.join('\n');
}

// 计时器：跑完时自动记一条，超过 8 秒的标成 warn（多半是卡在某个通道上）
function chTimer(tag, label) {
  var t0 = Date.now();
  return function (extra) {
    var ms = Date.now() - t0;
    chLog(ms > 8000 ? 'warn' : 'debug', tag, label + ' 用时 ' + ms + 'ms', extra);
    return ms;
  };
}

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms); });
}

function $(id) {
  return document.getElementById(id);
}

function el(tag, cls, text) {
  var n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

function clamp(n, lo, hi) {
  n = Number(n);
  if (isNaN(n)) n = lo;
  return Math.max(lo, Math.min(hi, n));
}

function st() {
  try {
    if (window.SillyTavern && typeof window.SillyTavern.getContext === 'function') {
      return window.SillyTavern.getContext();
    }
  } catch (e) { /* ignore */ }
  return window;
}

function esc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(msg, kind) {
  try {
    if (window.toastr) {
      if (kind === 'error') { toastr.error(msg); return; }
      if (kind === 'warning') { toastr.warning(msg); return; }
      if (kind === 'success') { toastr.success(msg); return; }
      toastr.info(msg);
      return;
    }
  } catch (e) { /* ignore */ }
}

// ------------------------------- 设置 -------------------------------------
var cfg = null;

function extensionStore() {
  var S = st();
  var s = null;
  try { s = (S && S.extensionSettings) || window.extension_settings || null; } catch (e) { s = null; }
  if (!s) {
    s = {};
    try { window.extension_settings = s; } catch (e) { /* ignore */ }
  }
  return s;
}

function ensureSettings() {
  var s = extensionStore();
  var saved = s[MODULE_ID] || {};
  Object.keys(DEFAULTS).forEach(function (k) {
    if (saved[k] === undefined || saved[k] === null) saved[k] = DEFAULTS[k];
  });
  saved.pageSize = clamp(saved.pageSize, 5, 50);
  saved.timeout = clamp(saved.timeout, 8, 90);
  saved.avatarMax = clamp(saved.avatarMax, 256, 2048);
  if ([50, 100, 200].indexOf(Number(saved.recPageSize)) < 0) saved.recPageSize = 50;
  saved.recPageSize = Number(saved.recPageSize);
  if ([50, 100, 200].indexOf(Number(saved.browsePageSize)) < 0) saved.browsePageSize = 50;
  saved.browsePageSize = Number(saved.browsePageSize);
  if (['updated', 'imported', 'importeddesc', 'alpha', 'alphadesc', 'fav', 'used', 'random']
    .indexOf(String(saved.recSort)) < 0) saved.recSort = 'updated';
  if (['auto', 'tauri', 'host', 'direct', 'relay'].indexOf(saved.transport) < 0) saved.transport = 'auto';
  if (['inplace', 'copy'].indexOf(saved.updateMode) < 0) saved.updateMode = 'inplace';
  if (['missai', 'soulai', 'chub', 'meimo', 'risu'].indexOf(saved.source) < 0) saved.source = 'missai';
  // 图片库子目录：只留安全字符，避免 ch_name 带 / 或 .. 写到别的地方
  saved.localizeImages = saved.localizeImages !== false;
  saved.imgDir = String(saved.imgDir === undefined || saved.imgDir === null ? 'card-harbor' : saved.imgDir)
    .replace(/[\\\/:*?"<>|]/g, '').replace(/\.{2,}/g, '').trim().slice(0, 64) || 'card-harbor';
  s[MODULE_ID] = saved;
  cfg = saved;
  return saved;
}

function saveSettings() {
  var S = st();
  try {
    if (S && typeof S.saveSettingsDebounced === 'function') { S.saveSettingsDebounced(); return; }
    if (typeof window.saveSettingsDebounced === 'function') { window.saveSettingsDebounced(); }
  } catch (e) { warn('保存设置失败', e); }
}

// ------------------------------- 记录库 -----------------------------------
// 台账用来判重与检测更新。1.4.5 起主存 IndexedDB：
// 手机 WebView 的 localStorage 只有约 5MB，一扫描大库就写满，报“记录库写入失败”，
// 连删除（同样要落盘）都会失败。内存里始终留一份整库对象，写盘 400ms 防抖合并；
// localStorage 只用于旧数据迁移与 IndexedDB 不可用时的兜底。
var DB = null;
var DB_BACKEND = 'ls';
var DB_IDB = null;
var DB_DIRTY = false;
var DB_TIMER = null;
var DB_RETRY_TIMER = null;
var DB_FAILED_ONCE = false;
var DB_KEY_IDB = 'card-harbor.db';

function emptyDB() {
  return { v: 1, items: {}, trash: [], orphans: [] };
}

function readLSDB() {
  try {
    var raw = window.localStorage.getItem(DB_KEY);
    var o = raw ? JSON.parse(raw) : null;
    if (!o || typeof o !== 'object' || !o.items) return null;
    return o;
  } catch (e) { return null; }
}

function openIDB() {
  return new Promise(function (resolve, reject) {
    try {
      if (!window.indexedDB) { reject(new Error('no-indexeddb')); return; }
      var rq = window.indexedDB.open('card-harbor', 1);
      rq.onupgradeneeded = function () {
        var d = rq.result;
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      };
      rq.onsuccess = function () { resolve(rq.result); };
      rq.onerror = function () { reject(rq.error || new Error('idb-open-failed')); };
      rq.onblocked = function () { reject(new Error('idb-blocked')); };
    } catch (e) { reject(e); }
  });
}

function idbReq(mode, fn) {
  return new Promise(function (resolve, reject) {
    try {
      var tx = DB_IDB.transaction('kv', mode);
      var store = tx.objectStore('kv');
      var rq = fn(store);
      rq.onsuccess = function () { resolve(rq.result); };
      rq.onerror = function () { reject(rq.error || new Error('idb-req-failed')); };
    } catch (e) { reject(e); }
  });
}

function loadDB() {
  if (DB) return DB;
  DB = readLSDB() || emptyDB();
  return DB;
}

// 版本迁移：1.7.6 起「头像」不再算进图片数（/characters/ 下的图一律排除），
// 旧的 imgCount 全是错的，标记成待重算，下次开图库会按新口径补算。
function migrateDB() {
  if (!DB || !DB.items) return;
  var v = Number(DB.v) || 1;
  if (v < 2) {
    Object.keys(DB.items).forEach(function (k) {
      var r = DB.items[k];
      if (r && Number(r.imgCount) > 0) { r.imgChecked = false; }
    });
    DB.v = 2;
    flushDBNow();
    log('记录库迁移到 v2：图片计数按新口径重算');
  }
  if (Number(DB.v) < 3) {
    // v3：头像的本地副本 / 封面也被算成插图过。
    // 只有「算出来有图」的才需要重算；本来 0 的直接认账，别让 500 张卡白读一遍。
    Object.keys(DB.items).forEach(function (k) {
      var r = DB.items[k];
      if (!r) return;
      if (Number(r.imgCount) > 0) { r.imgChecked = false; r.imgVer = 0; }
      else { r.imgChecked = true; r.imgVer = 3; r.imgCount = 0; }
    });
    DB.v = 3;
    flushDBNow();
    log('记录库迁移到 v3：只重算「说有图」的那些，头像副本不再算插图');
  }
}

async function initDB() {
  try {
    DB_IDB = await openIDB();
    var stored = await idbReq('readonly', function (s) { return s.get(DB_KEY_IDB); });
    if (typeof stored === 'string') { try { stored = JSON.parse(stored); } catch (e) { stored = null; } }
    if (stored && stored.items && Object.keys(stored.items).length) {
      // 按条合并而不是整份替换：boot() 里 initDB() 是异步的，
      // 这中间用户点收藏 / 触发的导入已经写进了内存，整份覆盖会把它们抹掉。
      // 两边同一条时取 updatedAt（没有就 at）较新的那份。
      if (!DB || !DB.items) DB = emptyDB();
      var merged = 0;
      Object.keys(stored.items).forEach(function (k) {
        var mine = DB.items[k];
        var theirs = stored.items[k];
        if (!theirs) return;
        if (!mine) { DB.items[k] = theirs; merged++; return; }
        var mt = Number(mine.updatedAt || mine.at || 0);
        var tt = Number(theirs.updatedAt || theirs.at || 0);
        if (tt > mt) { DB.items[k] = theirs; merged++; }
      });
      DB.v = Math.max(Number(DB.v) || 1, Number(stored.v) || 1);
      // 「已删卡保留的图片」也要合并：它是独立于记录的一条数据，只按条合并 items 会把它丢掉
      if (Array.isArray(stored.orphans) && stored.orphans.length) {
        if (!Array.isArray(DB.orphans)) DB.orphans = [];
        var haveO = {};
        DB.orphans.forEach(function (o) { if (o && o.key) haveO[o.key] = 1; });
        stored.orphans.forEach(function (o) {
          if (o && o.key && !haveO[o.key]) { DB.orphans.push(o); haveO[o.key] = 1; merged++; }
        });
      }
      if (merged) {
        scheduleDBWrite();
        log('记录库与 IndexedDB 合并：补进 ' + merged + ' 条');
        try { if (typeof renderRecs === 'function') renderRecs(); } catch (e) { /* UI 还没就绪 */ }
      }
    } else if (DB && DB.items && Object.keys(DB.items).length) {
      scheduleDBWrite();
    }
    DB_BACKEND = 'idb';
    log('记录库已切到 IndexedDB（' + recCount() + ' 条）');
    try { migrateDB(); } catch (eM) { /* ignore */ }
    // 记录库空了也别在启动时狂扫角色库（几百张卡会把手机拖死），
    // 等用户真的打开记录页 / 图库页再补（见 renderLib 与记录页空态）。
    if (recCount() === 0) log('记录库为空，打开记录页时会尝试从角色卡重建');
  } catch (e) {
    DB_BACKEND = 'ls';
    warn('IndexedDB 不可用，记录库继续用 localStorage', e);
  }
}

// 回收站里存的是卡身 JSON，可能几 MB。localStorage 只有 5MB 左右，
// 写副本时如果整份塞进去会把正常的记录挤掉 —— 那就只存台账、不存卡身。
function dbForLS() {
  var s = JSON.stringify(DB);
  if (s.length <= 1200000 || !Array.isArray(DB.trash) || !DB.trash.length) return s;
  try {
    var slim = JSON.parse(s);
    slim.trash = [];
    var out = JSON.stringify(slim);
    if (out.length <= 2400000) return out;
  } catch (e) { /* ignore */ }
  return s;
}

function saveDB() {
  if (!DB) return;
  if (DB_BACKEND === 'idb' && DB_IDB) { scheduleDBWrite(); return; }
  try {
    window.localStorage.setItem(DB_KEY, dbForLS());
  } catch (e) {
    warn('记录库写入失败（可能超出容量）', e);
    if (!DB_FAILED_ONCE) {
      DB_FAILED_ONCE = true;
      toast('记录库写入失败：浏览器存储已满。请先导出记录，再清理旧记录', 'error');
    }
  }
}

function scheduleDBWrite() {
  DB_DIRTY = true;
  if (DB_TIMER) clearTimeout(DB_TIMER);
  DB_TIMER = setTimeout(flushDB, 400);
}

function flushDB() {
  if (DB_DIRTY !== true || !DB || DB_BACKEND !== 'idb' || !DB_IDB) return Promise.resolve(false);
  DB_DIRTY = false;
  if (DB_TIMER) { clearTimeout(DB_TIMER); DB_TIMER = null; }
  var snap = JSON.stringify(DB);
  if (snap.length < 1500000) {
    try { window.localStorage.setItem(DB_KEY, dbForLS()); } catch (e) { /* ignore */ }
  }
  return idbReq('readwrite', function (s) { return s.put(snap, DB_KEY_IDB); }).then(function () {
    return true;
  }).catch(function (e) {
    warn('记录库写入 IndexedDB 失败，回退 localStorage', e);
    // 写失败就别把 dirty 清掉：留着下一次重试，否则这段改动就永久丢了
    DB_DIRTY = true;
    try {
      window.localStorage.setItem(DB_KEY, JSON.stringify(DB));
      return true;
    } catch (e2) {
      if (!DB_FAILED_ONCE) {
        DB_FAILED_ONCE = true;
        toast('记录库写入失败：存储已满，建议先导出记录', 'error');
      }
      if (!DB_RETRY_TIMER) {
        DB_RETRY_TIMER = setTimeout(function () { DB_RETRY_TIMER = null; try { flushDB(); } catch (e3) { /* ignore */ } }, 3000);
      }
      return false;
    }
  });
}

// 强刷：导入 / 删除这种"丢一条就心疼"的动作走这里，不等 400ms 防抖。
function flushDBNow() {
  if (!DB) return Promise.resolve(false);
  DB_DIRTY = true;
  try { return flushDB(); } catch (e) { return Promise.resolve(false); }
}

window.addEventListener('pagehide', function () { try { flushDB(); } catch (e) { /* ignore */ } });
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'hidden') { try { flushDB(); } catch (e) { /* ignore */ } }
  // 回到前台补一次：安卓切后台/杀进程时 IndexedDB 写入可能没落地，这里有兜底机会
  else if (document.visibilityState === 'visible') { try { ensureDBAlive(); } catch (e) { /* ignore */ } }
});

// ------------------------- 记录库自愈（从角色卡反向重建） ---------------------
// 手机 WebView 偶发清掉 localStorage / IndexedDB（换机型、清缓存、系统回收），
// 台账空了但角色卡本身还在 —— 卡里写着 extensions.cardharbor。
// 这里从角色库把所有「扩展导入过的卡」重新登记成记录，记录页 / 图库就不会一片空白。
var REBUILD = { busy: false, at: 0, auto: 0 };

function recSiteOfCard(d) {
  var exts = (d && d.extensions && typeof d.extensions === 'object') ? d.extensions : {};
  var ch = exts.cardharbor || {};
  if (ch.site) return String(ch.site);
  if (ch.id) return 'lib';
  return '';
}

function siteIdOfCard(d, avatar) {
  var exts = (d && d.extensions && typeof d.extensions === 'object') ? d.extensions : {};
  var ch = exts.cardharbor || {};
  if (ch.site && ch.id) return { site: String(ch.site), id: String(ch.id) };
  if (exts.missai && exts.missai.characterID) return { site: 'missai', id: String(exts.missai.characterID) };
  if (exts.chub && exts.chub.id) return { site: 'chub', id: String(exts.chub.id) };
  if (exts.soulai && exts.soulai.id) return { site: 'soulai', id: String(exts.soulai.id) };
  if (exts.meimo && exts.meimo.id) return { site: 'meimo', id: String(exts.meimo.id) };
  if (exts.risu && exts.risu.id) return { site: 'risu', id: String(exts.risu.id) };
  if (avatar) return { site: 'lib', id: String(avatar) };
  return null;
}

async function rebuildRecsFromCards(opts) {
  opts = opts || {};
  if (REBUILD.busy) return 0;
  if (Date.now() - REBUILD.at < 3000) return 0;
  REBUILD.at = Date.now();
  REBUILD.busy = true;
  var added = 0, scanned = 0, cand = 0;
  try {
    var list = charsFromCtx();
    if (!list.length) { try { await refreshCharacterList(); } catch (e) { /* ignore */ } list = charsFromCtx(); }
    if (!list.length) { try { list = await listCharacters(); } catch (e) { list = []; } }
    var total = list.length;
    // 没有正文的浅卡：挑出来单张补读（有上限，别一次拉几百张把手机拖死）
    var shallow = [];
    for (var i = 0; i < total; i++) {
      var c = list[i];
      if (!c || !c.avatar) continue;
      scanned++;
      var d = cardDataOf(c);
      if (!d || !d.name) { shallow.push(String(c.avatar)); continue; }
      var hit = touchRecFromCard(d, String(c.avatar));
      if (hit === 1) { added++; cand++; } else if (hit === 0) cand++;
      if (opts.progress && scanned % 20 === 0) showProgress(scanned, Math.max(total, 1), '重建记录 ' + scanned + ' / ' + total);
      if (scanned % 15 === 0) await sleep(0);   // 让出主线程，别把界面顶住
    }
    var cap = Math.min(shallow.length, opts.limit || 200);
    for (var j = 0; j < cap; j++) {
      if (opts.progress && j % 5 === 0) showProgress(j, Math.max(cap, 1), '重建记录 补读 ' + j + ' / ' + cap);
      try {
        var ch = await fetchCharacterFullLight(shallow[j]);
        var dd = ch ? cardDataOf(ch) : null;
        if (!dd) continue;
        var r = touchRecFromCard(dd, shallow[j]);
        if (r === 1) { added++; cand++; } else if (r === 0) cand++;
      } catch (e) { /* 单张读失败就跳过 */ }
      await sleep(20);   // 串着读卡太猛会把手机拖住，留口气
    }
    if (opts.progress) hideProgress(1500);
    if (added) { flushDBNow(); try { if (typeof renderRecs === 'function' && UI.tab === 'recs') renderRecs(); } catch (e2) { /* ignore */ } }
    if (opts.quiet !== true) {
      flash(added ? ('从角色卡里补回 ' + added + ' 条记录') : ('扫了 ' + scanned + ' 张卡，没有需要补的记录'), 3200, added ? 'success' : 'info');
    }
    log('重建记录：扫描 ' + scanned + ' 张，候选 ' + cand + ' 张，补回 ' + added + ' 条');
  } catch (e) {
    warn('重建记录失败', e);
  } finally {
    REBUILD.busy = false;
    if (typeof hideProgress === 'function') hideProgress(800);
  }
  return added;
}

// 单张卡 → 一条记录。返回 1=新写入 0=已在库里不进 -1=不是扩展导入的卡
function touchRecFromCard(d, avatar) {
  var exts = (d && d.extensions && typeof d.extensions === 'object') ? d.extensions : {};
  var ch = exts.cardharbor;
  if (!ch || (!Array.isArray(ch.images) && !ch.site && !ch.id)) return -1;   // 不是本扩展导入的卡，不碰
  var sid = siteIdOfCard(d, avatar);
  if (!sid) return -1;
  if (getRec(sid.site, sid.id)) return 0;
  var imgs = Array.isArray(ch.images) ? ch.images : [];
  var loc = 0;
  imgs.forEach(function (im) { if (im && im.local) loc++; });
  var rec = {
    site: sid.site,
    id: sid.id,
    name: String(d.name || ''),
    author: String(d.creator || ''),
    avatar: String(avatar || ''),
    url: String(ch.url || ''),
    tags: (d.tags || []).slice(0, 8).map(function (t) { return String(t); }),
    desc: clip(htmlToText(String(d.description || '')).replace(/\s+/g, ' ').trim(), 160),
    imgCount: imgs.length,
    imgLocalized: loc,
    imgLocalFailed: Math.max(0, imgs.length - loc),
    imgChecked: true,
    chars: (d.tags || []).length,
    hasBook: !!d.character_book,
    at: Date.now(),
    updatedAt: Date.now(),
    rebuilt: 1
  };
  putRec(rec);
  return 1;
}

// 启动时对一次账：库里空了就自动从角色卡重建
async function ensureDBAlive() {
  var n = recCount();
  if (n > 0) return n;
  if (REBUILD.auto && Date.now() - REBUILD.auto < 60000) return 0;
  REBUILD.auto = Date.now();
  var added = await rebuildRecsFromCards({ quiet: true });
  if (added) toast('检测到记录库为空，已从角色卡里补回 ' + added + ' 条记录', 'success');
  return added;
}

function recKey(site, id) {
  return String(site) + '|' + String(id);
}

function getRec(site, id) {
  return loadDB().items[recKey(site, id)] || null;
}

function putRec(rec) {
  if (!rec || !rec.site || !rec.id) return null;
  var db = loadDB();
  db.items[recKey(rec.site, rec.id)] = rec;
  saveDB();
  return rec;
}

function delRec(site, id) {
  var db = loadDB();
  delete db.items[recKey(site, id)];
  saveDB();
}

function allRecs() {
  var db = loadDB();
  return Object.keys(db.items).map(function (k) { return db.items[k]; });
}

function recCount() {
  return Object.keys(loadDB().items).length;
}

// ------------------------------- 指纹 -------------------------------------
function fpNorm(s) {
  var t = String(s === undefined || s === null ? '' : s);
  try { t = t.normalize('NFKC'); } catch (e) { /* 老 WebView 没有 normalize */ }
  t = t.toLowerCase();
  try {
    return t.replace(/[^\p{L}\p{N}]+/gu, '');
  } catch (e) {
    return t.replace(/[^\w\u4e00-\u9fa5]+/g, '');
  }
}

function fnv1a(str) {
  var h = 0x811c9dc5;
  for (var i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}

function hash32(str) {
  return ('0000000' + fnv1a(String(str)).toString(16)).slice(-8);
}

function hash64(str) {
  var s = String(str);
  var a = hash32(s);
  var b = hash32(s.length + '#' + s.split('').reverse().join(''));
  return a + b;
}

// 主指纹：名称 + 开场白（跨来源最稳定）
function fpMainOf(name, first) {
  return hash64(fpNorm(name) + '|' + fpNorm(first).slice(0, 2000));
}

// 全指纹：再加正文（同一张卡被作者改过就会变）
function fpFullOf(name, first, desc) {
  return hash64(fpNorm(name) + '|' + fpNorm(first).slice(0, 2000) + '|' + fpNorm(desc).slice(0, 8000));
}

function nameKeyOf(name) {
  return fpNorm(name).slice(0, 40);
}

// 更新判定：来源版本号不同，或内容哈希不同
function isUpdated(rec, info) {
  if (!rec) return false;
  if (info.rev && rec.rev && String(info.rev) !== String(rec.rev)) return true;
  if (rec.hash && info.hash && rec.hash !== info.hash) return true;
  return false;
}

// ------------------------------- 网络 -------------------------------------
var NET = {
  transport: 'pending',
  probe: {}
};

function decodeBuf(buf) {
  try {
    return new TextDecoder('utf-8').decode(buf);
  } catch (e) {
    var bytes = new Uint8Array(buf);
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    try { return decodeURIComponent(escape(s)); } catch (e2) { return s; }
  }
}

function bufToBlob(buf, type) {
  return new Blob([buf], { type: type || 'application/octet-stream' });
}

function tauriAvailable() {
  try {
    var T = window.__TAURI__;
    if (!T) return null;
    if (T.http && typeof T.http.fetch === 'function') return T.http;
    if (T.tauri && T.tauri.http && typeof T.tauri.http.fetch === 'function') return T.tauri.http;
  } catch (e) { /* ignore */ }
  return null;
}

function normalizeTauriResponse(res) {
  if (!res) return null;
  // Tauri v2: 返回 Response 对象
  if (typeof res.arrayBuffer === 'function') {
    return res.arrayBuffer().then(function (ab) {
      return { status: res.status || 200, buf: ab };
    });
  }
  // Tauri v1: { status, data }
  if (res.data !== undefined) {
    var d = res.data;
    var buf;
    if (d instanceof ArrayBuffer) buf = d;
    else if (d && ArrayBuffer.isView(d)) buf = d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);
    else if (typeof d === 'string') buf = new TextEncoder().encode(d).buffer;
    else buf = new TextEncoder().encode(String(d)).buffer;
    return Promise.resolve({ status: res.status || 200, buf: buf });
  }
  return null;
}

async function tauriRequest(url, opt) {
  var http = tauriAvailable();
  if (!http) return null;
  var variants = [{ responseType: 3 }, { responseType: 'binary' }, {}];
  for (var i = 0; i < variants.length; i++) {
    try {
      var conf = {
        method: opt.method || 'GET',
        headers: opt.headers || {},
        body: opt.body === undefined ? null : opt.body
      };
      Object.keys(variants[i]).forEach(function (k) { conf[k] = variants[i][k]; });
      var res = await http.fetch(url, conf);
      var norm = await normalizeTauriResponse(res);
      if (norm) return norm;
    } catch (e) {
      if (i === variants.length - 1) {
        log('Tauri HTTP 请求失败', url, errMsg(e));
      }
    }
  }
  return null;
}

async function directRequest(url, opt) {
  var ctrl = null;
  var timer = null;
  var init = {
    method: opt.method || 'GET',
    headers: opt.headers || {},
    credentials: 'omit',
    mode: 'cors',
    cache: 'no-cache'
  };
  if (opt.body !== undefined && opt.body !== null) init.body = opt.body;
  try {
    if (typeof AbortController === 'function') {
      ctrl = new AbortController();
      init.signal = ctrl.signal;
      timer = setTimeout(function () { try { ctrl.abort(); } catch (e) { /* ignore */ } }, (opt.timeout || cfg.timeout) * 1000);
    }
    var res = await fetch(url, init);
    var buf = await res.arrayBuffer();
    return { status: res.status, buf: buf };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function relayUrl(url) {
  var p = String(cfg.relayPrefix || '').trim();
  if (!p) return '';
  if (p.indexOf('{url}') >= 0) return p.replace('{url}', encodeURIComponent(url));
  return p + encodeURIComponent(url);
}

async function relayRequest(url) {
  var target = relayUrl(url);
  if (!target) return null;
  return directRequest(target, { method: 'GET', headers: {}, timeout: cfg.timeout });
}

// 宿主自带的同源 CORS 代理：TauriTavern 把 /proxy/<encodeURIComponent(上游 URL)> 转发出去，
// 再把上游响应原样还给页面。因为是同源请求，不受上游 Access-Control-Allow-Origin 限制，
// 也不依赖 Tauri 原生 HTTP（手机端 __TAURI__ 里没有 http 模块，只有这个代理能用）。
// 只有它能拿到「原图字节」，动图的多帧必须走这条路，否则会被图片代理压成单帧。
function hostProxyUrl(url) {
  if (!url) return '';
  if (/^\/(?!\/)/.test(url)) return url;
  return '/proxy/' + encodeURIComponent(url);
}

async function hostProxyRequest(url) {
  var target = hostProxyUrl(url);
  if (!target) return null;
  var ctrl = null;
  var timer = null;
  var init = { method: 'GET', cache: 'no-cache' };
  try {
    if (typeof AbortController === 'function') {
      ctrl = new AbortController();
      init.signal = ctrl.signal;
      timer = setTimeout(function () { try { ctrl.abort(); } catch (e) { /* ignore */ } }, (cfg.timeout || 30) * 1000);
    }
    var res = await fetch(target, init);
    var buf = await res.arrayBuffer();
    return { status: res.status, buf: buf, type: res.headers.get('content-type') || '' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 统一请求：返回 { ok, status, buf, text, json, transport }
async function request(url, opt) {
  opt = opt || {};
  var allowRelay = (opt.method || 'GET') === 'GET';
  var order = [];
  if (opt.transport) order = [opt.transport];
  else if (cfg.transport === 'tauri') {
    // 用户选了「只用 Tauri 原生 HTTP」，但手机端的 __TAURI__ 里没有 http 模块：
    // 这种情况直接回退，别让所有请求都死在 tauri:不可用 上（设置项看不出来）。
    if (tauriAvailable()) order = ['tauri'];
    else { order = ['host', 'direct']; warn('Tauri HTTP 不可用，本次按 宿主代理 → 直连 处理'); }
  }
  else if (cfg.transport === 'host') order = allowRelay ? ['host'] : ['direct'];
  else if (cfg.transport === 'direct') order = ['direct'];
  else if (cfg.transport === 'relay') order = allowRelay ? ['relay'] : ['direct'];
  // 手机端的 __TAURI__ 里没有 http 模块，宿主 /proxy 是唯一能绕开上游 CORS 的通道，
  // 而且它返回的是原图字节（动图多帧只有原字节才保得住），所以放在 direct 前面。
  else order = allowRelay ? ['tauri', 'host', 'direct', 'relay'] : ['tauri', 'direct'];

  var errors = [];
  for (var i = 0; i < order.length; i++) {
    var t = order[i];
    var t0 = Date.now();
    try {
      var res = null;
      if (t === 'tauri') res = await tauriRequest(url, opt);
      else if (t === 'host') res = allowRelay ? await hostProxyRequest(url) : null;
      else if (t === 'direct') res = await directRequest(url, opt);
      else if (t === 'relay') res = await relayRequest(url);
      var ms = Date.now() - t0;
      if (!res) {
        errors.push(t + ':不可用');
        chLog('debug', 'net', (opt.method || 'GET') + ' ' + t + ' 不可用 ' + ms + 'ms', chShortUrl(url));
        continue;
      }
      if (res.status >= 400) {
        errors.push(t + ':HTTP ' + res.status);
        var head = '';
        try { head = decodeBuf(res.buf || new ArrayBuffer(0)).slice(0, 160); } catch (eH) { head = ''; }
        chLog('warn', 'net', (opt.method || 'GET') + ' ' + t + ' → HTTP ' + res.status + ' (' + ms + 'ms)', { url: chShortUrl(url), head: head });
        if (res.status === 401 || res.status === 403) {
          return { ok: false, status: res.status, transport: t, error: 'HTTP ' + res.status, buf: res.buf };
        }
        continue;
      }
      NET.transport = t;
      var out = { ok: true, status: res.status, buf: res.buf, transport: t };
      if (opt.want !== 'binary') {
        out.text = decodeBuf(res.buf);
        try { out.json = JSON.parse(out.text); } catch (e) { out.json = null; }
      }
      chLog('debug', 'net', (opt.method || 'GET') + ' ' + t + ' → ' + res.status + ' (' + ms + 'ms, ' +
        (res.buf ? res.buf.byteLength : 0) + 'B' + (out.json === null && opt.want !== 'binary' ? ', 非JSON' : '') + ')', chShortUrl(url));
      return out;
    } catch (e) {
      errors.push(t + ':' + errMsg(e));
      chLog('debug', 'net', (opt.method || 'GET') + ' ' + t + ' 抛错 ' + (Date.now() - t0) + 'ms', { url: chShortUrl(url), err: errMsg(e) });
    }
  }
  chLog('error', 'net', (opt.method || 'GET') + ' 全部通道失败', { url: chShortUrl(url), errors: errors.join(' / ') });
  return { ok: false, error: errors.join(' / '), transport: order[order.length - 1] };
}

async function getJson(url, headers, transport) {
  var r = await request(url, { method: 'GET', headers: headers, want: 'text', transport: transport });
  if (!r.ok) return { ok: false, error: r.error || ('HTTP ' + r.status) };
  if (!r.json) {
    if (!transport) {
      var r2 = await request(url, { method: 'GET', headers: headers, want: 'text', transport: 'direct' });
      if (r2.ok && r2.json) return { ok: true, data: r2.json, transport: r2.transport };
    }
    return { ok: false, error: '返回的不是 JSON' };
  }
  return { ok: true, data: r.json, transport: r.transport };
}

async function postJson(url, obj, headers) {
  var r = await request(url, {
    method: 'POST',
    headers: headers,
    body: JSON.stringify(obj),
    want: 'text'
  });
  if (!r.ok) return { ok: false, error: r.error || ('HTTP ' + r.status) };
  if (!r.json) {
    // 之前这里引用了未定义的 transport：POST 返回非 JSON 时会抛 ReferenceError。
    // 不能拿 GET 去重试详情接口，只按当前 transport 再发一次同样的 POST。
    if (r.transport !== 'direct') {
      var r2 = await request(url, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(obj),
        want: 'text',
        transport: 'direct'
      });
      if (r2.ok && r2.json) return { ok: true, data: r2.json, transport: r2.transport };
    }
    return { ok: false, error: '返回的不是 JSON' };
  }
  return { ok: true, data: r.json, transport: r.transport };
}

async function getBinary(url, headers) {
  var r = await request(url, { method: 'GET', headers: headers, want: 'binary' });
  if (!r.ok) return null;
  return r.buf;
}

// ------------------------------- 文本处理 ---------------------------------
// 具体实现在下面的「HTML → 文本」一节（纯正则，不依赖 DOM，便于离线自测）。

function asArray(v) {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) return v;
  if (typeof v === 'object') {
    if (Array.isArray(v.greetings)) return v.greetings;
    return Object.keys(v).map(function (k) { return v[k]; });
  }
  return [v];
}

function asStrings(v) {
  return asArray(v).map(function (x) {
    if (x === null || x === undefined) return '';
    if (typeof x === 'object') return x.name || x.tagName || x.title || '';
    return String(x);
  }).map(function (s) { return s.trim(); }).filter(Boolean);
}

function splitTagString(s) {
  return String(s || '')
    .split(/[#，,、|;；]+/)
    .map(function (t) { return t.trim(); })
    .filter(Boolean);
}

function uniqTags(list, limit, keepFull) {
  var seen = {};
  var out = [];
  list.forEach(function (t) {
    var s = String(t || '').replace(/^#+/, '').trim();
    if (!keepFull) s = s.slice(0, 16);
    if (!s) return;
    var k = s.toLowerCase();
    if (seen[k]) return;
    seen[k] = true;
    out.push(s);
  });
  return out.slice(0, limit || 10);
}

function clip(s, n) {
  var t = String(s || '');
  return t.length > n ? t.slice(0, n) : t;
}

// 一张卡参与搜索的全部文本：标题、作者、简介、标签（统一小写，便于包含匹配）
function itemSearchText(it) {
  if (!it) return '';
  return [it.name, it.author, it.summary, (it.tags || []).join(' ')]
    .join(' ').toLowerCase();
}

// ------------------------------- 站点：蜜丝AI ------------------------------
var missai = {
  id: 'missai',
  label: '蜜丝AI',
  hosts: ['missai.space', 'missai.me'],
  kinds: [
    { id: 'all', label: '全部' },
    { id: 'ranking_daily', label: '日榜' },
    { id: 'ranking_weekly', label: '周榜' },
    { id: 'ranking_monthly', label: '月榜' },
    { id: 'hot', label: '热度榜' },
    { id: 'featured', label: '精选榜' },
    { id: 'works_latest', label: '最新作品' },
    { id: 'works_hot', label: '热门作品' },
    { id: 'showcase', label: '黄金展示位' },
    { id: 'budget', label: '低消耗专区' }
  ],
  base: function () {
    return 'https://' + String(cfg.missaiHost || 'missai.space').replace(/^https?:\/\//, '');
  },
  headers: function () {
    return {
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9'
    };
  },
  listUrl: function (kind, page, keyword, size, tag) {
    var base = this.base();
    var ps = Number(size) || cfg.pageSize;
    var q = 'page=' + page + '&pageSize=' + ps;
    var kw = String(keyword || '').trim();
    var tg = String(tag || '').trim();
    // 标签筛选只有作品库接口 /works/public 认 tags（单标签精确匹配，逗号多标签返回 0），
    // 榜单接口一律忽略 tags，所以带标签时统一转作品库。
    if (tg) {
      return base + '/api/gva/narratium/works/public?' + q
        + (kw ? ('&keyword=' + encodeURIComponent(kw)) : '')
        + '&tags=' + encodeURIComponent(tg.split(/[ ,，、]+/)[0] || tg);
    }
    // 「全部」= 作品库全量，不指定 sortBy，服务端按默认综合顺序给（目前 2.7 万+ 张）
    if (kind === 'all') {
      return base + '/api/gva/narratium/works/public?' + q
        + (kw ? ('&keyword=' + encodeURIComponent(kw)) : '');
    }
    // 有搜索词时统一走作品库接口：只有它认 keyword（标题、简介、标签都能命中），
    // 榜单接口会忽略 keyword，导致搜「猫」这种一两个字什么都搜不出来。
    if (kw) {
      var hotSort = (kind === 'hot' || kind === 'works_hot' || kind === 'ranking_daily' ||
        kind === 'ranking_weekly' || kind === 'ranking_monthly');
      return base + '/api/gva/narratium/works/public?sortBy=' + (hotSort ? 'hot' : 'latest')
        + '&' + q + '&keyword=' + encodeURIComponent(kw);
    }
    if (kind === 'ranking_daily') return base + '/api/gva/narratium/ranking/new?rankType=daily&' + q;
    if (kind === 'ranking_weekly') return base + '/api/gva/narratium/ranking/new?rankType=weekly&' + q;
    if (kind === 'ranking_monthly') return base + '/api/gva/narratium/ranking/new?rankType=monthly&' + q;
    if (kind === 'hot') return base + '/api/gva/narratium/ranking/hot?' + q;
    if (kind === 'featured') return base + '/api/gva/narratium/ranking/featured?' + q;
    if (kind === 'works_latest') {
      return base + '/api/gva/narratium/works/public?sortBy=latest&' + q
        + (keyword ? ('&keyword=' + encodeURIComponent(keyword)) : '');
    }
    if (kind === 'works_hot') {
      return base + '/api/gva/narratium/works/public?sortBy=hot&' + q
        + (keyword ? ('&keyword=' + encodeURIComponent(keyword)) : '');
    }
    if (kind === 'showcase') return base + '/api/gva/narratium/showcase/list';
    if (kind === 'budget') return base + '/api/gva/narratium/budgetFriendly/list?' + q;
    return base + '/api/gva/narratium/works/public?sortBy=latest&' + q;
  },
  list: async function (kind, page, keyword, size, tag) {
    var url = this.listUrl(kind, page, keyword, size, tag);
    var ps = Number(size) || cfg.pageSize;
    var r = await getJson(url, this.headers());
    if (!r.ok) return { ok: false, error: r.error };
    var j = r.data || {};
    // 有的图床把 code 序列化成字符串 "0"，别把它当失败
    if (j.code !== 0 && j.code !== undefined && j.code !== null && String(j.code) !== '0') {
      return { ok: false, error: '接口 code=' + j.code + ' ' + (j.msg || '') };
    }
    var data = j.data;
    var list = Array.isArray(data) ? data : ((data && (data.list || data.records)) || []);
    var total = (data && data.total) || null;
    return {
      ok: true,
      total: total,
      hasMore: kind === 'showcase' ? false : (total ? page * ps < total : list.length >= ps),
      items: list.map(this.normalizeItem, this).filter(Boolean),
      transport: r.transport
    };
  },
  normalizeItem: function (raw) {
    if (!raw || typeof raw !== 'object') return null;
    var id = raw.characterID || raw.characterId || raw.id;
    if (!id) return null;
    var tags = splitTagString(
      asStrings(raw.tags).join(',')
    ).concat(splitTagString(raw.tagsText || ''));
    return {
      site: 'missai',
      id: String(id),
      name: raw.name || raw.characterName || raw.workName || raw.title || '未命名',
      author: raw.authorName || raw.creator || '',
      summary: String(raw.summary || raw.reason || '').trim(),
      tags: uniqTags(tags, 8, true),
      cover: raw.avatarURL || raw.coverURL || '',
      rev: raw.UpdatedAt || raw.updatedAt || '',
      updated: raw.UpdatedAt || raw.updatedAt || raw.publishedAt || '',
      raw: raw
    };
  },
  detailUrl: function (id) {
    return this.base() + '/api/gva/narratiumCharacter/findNarratiumCharacterByCharacterID?characterID=' + encodeURIComponent(id);
  },
  detail: async function (item) {
    // 完整性校验 + 多通道重试：
    // 手机端 Tauri HTTP 有时只回列表级内容（description 极短，正文图全丢），
    // 而 missai.space 没有 CORS 头，WebView 直连（direct）会被浏览器拦掉。
    // 所以按 auto → host（宿主 /proxy，同源绕 CORS）→ direct 依次重试，
    // 每次取「description 更长」的那份，够长（>=400 字符）就提前收工。
    var box = null;
    var ch = null;
    var transports = [undefined, 'host', 'direct'];
    var waits = [0, 600, 1500];
    var lastErr = '';
    for (var i = 0; i < transports.length; i++) {
      if (waits[i]) await sleep(waits[i]);
      try {
        var r = await getJson(this.detailUrl(item.id), this.headers(), transports[i]);
        if (!r.ok) { lastErr = '取详情失败：' + r.error; continue; }
        var j = r.data || {};
        if (j.code !== 0) { lastErr = '详情接口 code=' + j.code + ' ' + (j.msg || ''); continue; }
        var b = (j.data && typeof j.data === 'object') ? j.data : {};
        var c = b.character || ((b.name || b.description) ? b : null);
        if (!c) { lastErr = '详情里没有角色数据'; continue; }
        var len = String(c.description || '').length;
        if (!ch || len > String(ch.description || '').length) { ch = c; box = b; }
        if (len >= 400) break;
      } catch (e) { lastErr = (e && e.message) || String(e); }
    }
    if (!ch) throw new Error(lastErr || '取详情失败');
    // 世界书 / cgPrototype 是 character 的**同级字段**（原卡结构 {character, worldbook, cgPrototype}），
    // 旧代码只取了 character，世界书整段丢在外面 → 导入后卡没有 character_book。
    if (!Array.isArray(ch.worldbook)) {
      ch.worldbook = Array.isArray(box.worldbook) ? box.worldbook : [];
    }
    if (ch.cgPrototype === undefined) ch.cgPrototype = box.cgPrototype || null;
    return ch;
  }
};

// ------------------------------- 站点：SoulAI -----------------------------
var soulai = {
  id: 'soulai',
  label: 'SoulAI',
  hosts: ['gre.iggyj.com', 'chatclient.cphtq.com', 'chatclient.soul-mates.ai'],
  kinds: [
    { id: 'hall', label: '大厅全部' },
    { id: 'newest', label: '最新上架' },
    { id: 'today', label: '今日上新' },
    { id: 'recommend', label: '官方推荐' },
    { id: 'cherry', label: '优秀作品' }
  ],
  base: function () {
    return 'https://' + String(cfg.soulaiHost || 'gre.iggyj.com').replace(/^https?:\/\//, '');
  },
  headers: function () {
    var h = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/plain, */*',
      'platId': '7',
      'x-timestamp': String(Date.now())
    };
    var token = String(cfg.soulaiToken || '').trim();
    if (token) h.token = token;
    return h;
  },
  listBody: function (kind, page, keyword, size) {
    var payload = { page: page, pageSize: Number(size) || cfg.pageSize };
    if (kind === 'hall') payload.roleType = 1;
    if (kind === 'newest') payload.roleType = 1;
    if (kind === 'cherry') { payload.roleType = 1; payload.cherryPick = 1; }
    if (kind === 'today' || kind === 'recommend') delete payload.page;
    return payload;
  },
  listPath: function (kind) {
    if (kind === 'newest') return '/chat/role/newest/list';
    if (kind === 'today') return '/chat/role/launched/today';
    if (kind === 'recommend') return '/chat/role/latestRecommended';
    return '/chat/role/hall/list';
  },
  list: async function (kind, page, keyword, size) {
    var url = this.base() + this.listPath(kind);
    var ps = Number(size) || cfg.pageSize;
    var r = await postJson(url, this.listBody(kind, page, keyword, size), this.headers());
    if (!r.ok) return { ok: false, error: r.error };
    var j = r.data || {};
    if (j.code !== 1 && j.code !== 0) {
      var msg = j.msg || ('code=' + j.code);
      if (j.code === 102) msg = 'token 失效（102），请重新登录后更新 token';
      return { ok: false, error: msg };
    }
    var data = j.data;
    var list = Array.isArray(data) ? data : ((data && (data.list || data.records)) || []);
    var total = j.total || (data && data.total) || null;
    var items = list.map(this.normalizeItem, this).filter(Boolean);
    if (keyword) {
      var kw = String(keyword).toLowerCase();
      items = items.filter(function (it) {
        return (it.name + ' ' + it.summary + ' ' + it.tags.join(' ')).toLowerCase().indexOf(kw) >= 0;
      });
    }
    return {
      ok: true,
      total: total,
      hasMore: kind === 'today' || kind === 'recommend' ? false
        : (total ? page * ps < total : list.length >= ps),
      items: items,
      transport: r.transport
    };
  },
  normalizeItem: function (raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.id === undefined || raw.id === null) return null;
    return {
      site: 'soulai',
      id: String(raw.id),
      name: raw.roleName || raw.name || '未命名',
      author: raw.author || raw.creatorName || '',
      summary: String(raw.remark || raw.summary || '').trim(),
      tags: uniqTags(splitTagString(raw.aiTags), 8, true),
      cover: raw.roleIcon ? (this.base() + raw.roleIcon) : '',
      rev: raw.updateTime ? String(raw.updateTime) : '',
      updated: raw.updateTime ? String(raw.updateTime) : '',
      raw: raw
    };
  },
  // SoulAI 的搜索接口要 token（未登录返回 102），hall/list 又不认 keyword，
  // 所以改成「连续翻页 + 本地过滤」：一次扫若干页，扫到就返回，还能继续往下扫。
  search: async function (keyword, fromPage, batch, onProgress) {
    var kw = String(keyword || '').trim().toLowerCase();
    if (!kw) return { ok: true, items: [], hasMore: false, scanned: 0, lastPage: fromPage };
    var pages = batch || 6;
    var out = [];
    var scanned = 0;
    var lastPage = fromPage - 1;
    var hasMore = false;
    for (var i = 0; i < pages; i++) {
      var p = fromPage + i;
      var r = await this.list('hall', p, '');
      if (!r.ok) {
        if (out.length) break;
        return r;
      }
      lastPage = p;
      scanned += r.items.length;
      for (var j = 0; j < r.items.length; j++) {
        if (itemSearchText(r.items[j]).indexOf(kw) >= 0) out.push(r.items[j]);
      }
      if (onProgress) onProgress(scanned, out.length);
      hasMore = !!r.hasMore;
      if (!r.hasMore) break;
    }
    return { ok: true, items: out, hasMore: hasMore, scanned: scanned, lastPage: lastPage, total: null };
  },
  detail: async function (item) {
    var base = this.base();
    var headers = this.headers();
    var full = await postJson(base + '/chat/role/role/detail/withSourceReview', { id: Number(item.id) || item.id }, headers);
    if (full.ok && full.data && full.data.code === 1 && full.data.data) {
      return { data: full.data.data, level: 'full' };
    }
    var anon = await postJson(base + '/chat/role/role/info', { id: Number(item.id) || item.id }, headers);
    if (anon.ok && anon.data && (anon.data.code === 1 || anon.data.code === 0) && anon.data.data) {
      return { data: anon.data.data, level: 'anon' };
    }
    throw new Error('取详情失败' + (anon.ok ? '' : '：' + anon.error));
  }
};

// ------------------------------- 站点：Chub.ai -----------------------------
// Chub 的公开网关：/search 列表、/api/characters/{fullPath}?full=true 详情。
// 内容一律不过滤（nsfw=true，任何标签都收），由用户自己决定导入哪些。
var chub = {
  id: 'chub',
  label: 'Chub.ai',
  hosts: ['gateway.chub.ai', 'chub.ai'],
  kinds: [
    { id: 'default', label: '全部' },
    { id: 'trending', label: '热门' },
    { id: 'random', label: '随机' }
  ],
  base: function () {
    return 'https://' + String(cfg.chubHost || 'gateway.chub.ai').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  },
  headers: function () {
    return {
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9'
    };
  },
  listUrl: function (kind, page, keyword, size, tag) {
    var ps = Number(size) || cfg.browsePageSize || 50;
    var tg = String(tag || '').trim();
    // Chub 的 tags 只对 trending/newest/random 生效；sort=default 时服务端会忽略 tags
    // （实测「全部」+tags 返回的仍是全量），所以带标签时把 default 换成 trending。
    var sort = (kind && kind !== 'default') ? kind : (tg ? 'trending' : 'default');
    var q = 'page=' + page + '&first=' + ps + '&sort=' + sort + '&nsfw=true';
    var kw = String(keyword || '').trim();
    if (kw) q += '&search=' + encodeURIComponent(kw);
    // Chub 的 tags 是服务端精确筛选（实测 fantasy 从 940 条缩到 134 条），
    // 多标签逗号是 AND，这里只取第一个词。
    if (tg) q += '&tags=' + encodeURIComponent(tg.split(/[ ,，、]+/)[0] || tg);
    return this.base() + '/search?' + q;
  },
  list: async function (kind, page, keyword, size, tag) {
    var ps = Number(size) || cfg.browsePageSize || 50;
    var url = this.listUrl(kind, page, keyword, size, tag);
    var r = await getJson(url, this.headers());
    if (!r.ok) return { ok: false, error: r.error };
    var d = (r.data && r.data.data) || {};
    var nodes = Array.isArray(d.nodes) ? d.nodes : [];
    var total = Number(d.count) || null;
    return {
      ok: true,
      total: total,
      hasMore: total ? (page * ps < total) : nodes.length >= ps,
      items: nodes.map(this.normalizeItem, this).filter(Boolean),
      transport: r.transport
    };
  },
  normalizeItem: function (raw) {
    if (!raw || typeof raw !== 'object') return null;
    var fp = raw.fullPath || raw.id;
    if (!fp) return null;
    var author = String(fp).split('/')[0] || '';
    var tags = Array.isArray(raw.topics) ? raw.topics : [];
    return {
      site: 'chub',
      id: String(fp),
      name: raw.name || '未命名',
      author: author,
      summary: String(raw.tagline || raw.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200),
      // 列表只展示前 8 个，但不要把每个标签截到 16 字；完整标签已存在卡内和 topics 里。
      tags: uniqTags(tags.map(function (t) { return String(t || ''); }), 8, true),
      cover: raw.avatar_url || '',
      rev: raw.lastActivityAt || '',
      updated: raw.lastActivityAt || raw.createdAt || '',
      raw: raw
    };
  },
  detailUrl: function (id) {
    var seg = String(id).split('/').map(function (s) { return encodeURIComponent(s); }).join('/');
    return this.base() + '/api/characters/' + seg + '?full=true';
  },
  detail: async function (item) {
    var r = await getJson(this.detailUrl(item.id), this.headers());
    if (!r.ok) throw new Error('取详情失败：' + r.error);
    var node = r.data && r.data.node;
    if (!node) throw new Error('详情里没有角色数据');
    var def = node.definition;
    if (typeof def === 'string') {
      try { def = JSON.parse(def); } catch (e) { def = null; }
    }
    if (!def || typeof def !== 'object') throw new Error('这张卡没有公开定义（可能已被隐藏）');
    node.definition = def;
    return node;
  }
};

// ---------------------------- 站点：RisuRealm ------------------------------
// realm.risuai.net 是 RisuAI 的公开角色库，卡片本身就是酒馆同格式（V2 / V3）。
// 官方文档（/help/api）只写了下载端点、并注明「不要调用未文档化接口」，
// 所以这里**不碰它的 /api 列表接口**，浏览走它自己的公开网页（SvelteKit 服务端渲染，
// 卡片是直接写在 HTML 里的，属于公开页面而不是私有接口）：
//   下载：GET /api/v1/download/json-v2/<uuid>?cors=true&access_token=guest  → 标准 V2 卡
//         GET /api/v1/download/png-v2/<uuid>?cors=true&access_token=guest   → 带 chara/ccv3 的 PNG（头像）
// 浏览（实测 2026-12）：
//   GET /                     → 首页 60 张（154KB，60 个 /character/<uuid>）
//   GET /?q=<关键词>           → 搜索，第 1 页 30 张
//   GET /?q=<关键词>&page=2    → 第 2 页有效（第 3 页起视总数而定，空了就停）
//   GET /?q=tag%3A<标签>       → 按标签，和搜索同一条通道
//   GET /?page=2（无 q）        → 站点返回错误页，所以无关键词时只给首页 60 张
// cors=true 是它自己提供的开关，打开后浏览器直连就能读，不需要中继。
// non_commercial=true 让「非商用 + 限制 API」的卡也能下（本扩展非商用）。
var risu = {
  id: 'risu',
  label: 'RisuRealm',
  hosts: ['realm.risuai.net'],
  kinds: [{ id: 'hot', label: '热门（首页）' }],
  _cache: {},
  _home: null,
  host: function () {
    return String(cfg.risuHost || 'realm.risuai.net').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  },
  base: function () { return 'https://' + this.host(); },
  headers: function () {
    return { 'Accept': 'application/json, text/plain, */*' };
  },
  api: function (format, id) {
    var tok = String(cfg.risuToken || '').trim() || 'guest';
    return this.base() + '/api/v1/download/' + format + '/' + encodeURIComponent(id) +
      '?cors=true&non_commercial=true&access_token=' + encodeURIComponent(tok);
  },
  pngUrl: function (id) { return this.api('png-v2', id); },
  listUrl: function (kind, page, keyword) {
    var k = String(kind || '');
    var kw = String(keyword || '').trim();
    // 标签榜单：下拉里选「#tag」时 kind 就是 tag:xxx，和搜索走同一个 q 参数
    if (!kw && k.indexOf('tag:') === 0) kw = k;
    var p = Number(page) || 1;
    var qs = [];
    if (kw) qs.push('q=' + encodeURIComponent(kw));
    if (p > 1) qs.push('page=' + p);
    return this.base() + '/?' + qs.join('&');
  },
  list: async function (kind, page, keyword) {
    var p = Number(page) || 1;
    var kw = String(keyword || '').trim();
    var k = String(kind || '');
    var eff = kw || (/^tag:/.test(k) ? k : '');
    // 没关键词时站点不接受 page>1（会返回错误页），只给首页 60 张
    if (p > 1 && !eff) {
      return {
        ok: true, total: 0, hasMore: false, items: [],
        note: 'RisuRealm 首页只给前几十张、没法直接翻页。想看更多就在上面输入关键词（英文 / 日文效果好，中文支持很差），或从「榜单」里挑一个标签。'
      };
    }
    var url = this.listUrl(kind, p, keyword);
    var r = await request(url, {
      method: 'GET',
      want: 'text',
      headers: { 'Accept': 'text/html,application/xhtml+xml' }
    });
    if (!r.ok) return { ok: false, error: r.error || ('HTTP ' + r.status) };
    var html = String(r.text || '');
    var items = this.parseList(html);
    if (!items.length && /RisuRealm\s*-\s*Error/i.test(html)) {
      return {
        ok: true, total: 0, hasMore: false, items: [],
        note: eff ? ('「' + eff.replace(/^tag:/, '') + '」没有结果，或这一页已经翻到底了。') : 'RisuRealm 返回了错误页，稍后再试。',
        transport: r.transport
      };
    }
    return {
      ok: true,
      total: 0,
      // 站点每页 16~30 张且不给总数：拿满 10 张就认为还有下一页，翻到空页自然停
      hasMore: eff ? items.length >= 10 : false,
      items: items,
      transport: r.transport,
      note: eff ? '' : 'RisuRealm 首页推荐（站点不给更多页，想看更多请搜关键词或选标签）。'
    };
  },
  // 卡片块形状（服务端渲染，实测）：
  //   <a class="border p-4 ..." href="/character/<uuid>">
  //     <img src="https://sv.risuai.xyz/resource/<hash>" alt="名字">
  //     <h2 ...>名字</h2> <span ...>By 作者</span> <p ...>简介</p>
  //   </a>
  parseList: function (html) {
    var h = String(html || '');
    var out = [];
    var seen = {};
    // 卡片块里还嵌着标签小链接（<a href="/?q=tag%3Axxx">），所以不能用懒匹配到 </a>，
    // 否则整块会在第一个标签处被截断。改成「一直到下一张卡片的 <a> 为止」。
    // RisuRealm 的 ID 有两种：UUID（36 位）和 40 位 hex（素材包 / 商城卡都是这种）
    var RISU_ID = '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{40})';
    var re = new RegExp('<a\\b[^>]*href="/character/' + RISU_ID + '"[\\s\\S]*?(?=<a\\b[^>]*href="/character/|$)', 'g');
    var m;
    while ((m = re.exec(h))) {
      var id = String(m[1]).toLowerCase();
      if (seen[id]) continue;
      seen[id] = 1;
      var blk = m[0];
      var imgTag = (/<img\b[^>]*>/i.exec(blk) || [''])[0];
      var nameM = /<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(blk);
      var name = nameM ? htmlToText(nameM[1]).replace(/\s+/g, ' ').trim() : '';
      if (!name && imgTag) name = tagAttr(imgTag, 'alt');
      var byM = /<span\b[^>]*>[\s\S]{0,40}?By\s+([\s\S]*?)<\/span>/i.exec(blk);
      var author = byM ? htmlToText(byM[1]).replace(/\s+/g, ' ').trim() : '';
      var pM = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(blk);
      var summary = pM ? htmlToText(pM[1]).replace(/\s+/g, ' ').trim().slice(0, 200) : '';
      var tags = [];
      var tre = /href="\/\?q=tag(?:%3A|:)([^"]+)"[^>]*>([^<]*)/g;
      var tm;
      while ((tm = tre.exec(blk))) {
        var tg = tm[2] || tm[1];
        try { tg = decodeURIComponent(String(tg || '')); } catch (eT) { /* 保持原样 */ }
        tg = String(tg || '').replace(/\+/g, ' ').trim();
        if (tg && tags.indexOf(tg) < 0) tags.push(tg);
        if (tags.length >= 8) break;
      }
      out.push(this.normalizeItem({
        id: id,
        name: name || '未命名',
        author: author,
        summary: summary,
        tags: tags,
        cover: imgTag ? normalizeImgUrl(tagAttr(imgTag, 'src')) : ''
      }));
    }
    return out;
  },
  normalizeItem: function (raw) {
    if (!raw || !raw.id) return null;
    return {
      site: 'risu',
      id: String(raw.id),
      name: raw.name || '未命名',
      author: raw.author || '',
      summary: raw.summary || '',
      tags: Array.isArray(raw.tags) ? raw.tags : [],
      cover: raw.cover || '',
      rev: '',
      updated: '',
      raw: raw
    };
  },
  // 榜单：首页里每个标签都是 <a href="/?q=tag%3Axxx">，抄下来做成下拉项，
  // 这样 RisuRealm 也能像别的源一样「按榜单翻」，而不是只有搜索框。
  loadKinds: async function (force) {
    var fresh = this._home && (Date.now() - this._home.at) < 5 * 60 * 1000;
    if (!fresh) {
      var r = await request(this.base() + '/', {
        method: 'GET',
        want: 'text',
        headers: { 'Accept': 'text/html,application/xhtml+xml' }
      });
      if (!r.ok) return this.kinds;
      this._home = { at: Date.now(), html: String(r.text || '') };
    } else if (!force) {
      // 已有缓存，直接用
    }
    var html = this._home.html || '';
    var tags = [];
    var seen = {};
    var re = /href="\/\?q=tag(?:%3A|:)([^"&]+)"/g;
    var m;
    while ((m = re.exec(html))) {
      var t = m[1];
      try { t = decodeURIComponent(t); } catch (e) { /* 保持原样 */ }
      t = String(t).replace(/\+/g, ' ').trim();
      if (!t) continue;
      var key = t.toLowerCase();
      if (seen[key]) continue;
      seen[key] = 1;
      tags.push({ id: 'tag:' + t, label: '#' + t });
      if (tags.length >= 40) break;
    }
    return [{ id: 'hot', label: '热门（首页）' }].concat(tags);
  },
  cardPage: function (id) {
    return this.base() + '/character/' + encodeURIComponent(id);
  },
  // 站点上的卡有三类，下载端点完全不同（实测 2026-12）：
  //   · 普通卡           json-v3 / json-v2 = 200，png-v3 = 200
  //   · 只有 V3 的卡      json-v3 = 200，json-v2 = 400（"Invalid response from server"）
  //   · CharX 素材包      json* / png* 全 400/403，只有 charx-v3 = 200（动辄几十 MB 的素材包，
  //                      里面没有酒馆能用的纯文本卡）
  // 以前只打 json-v2，于是「只有 V3 的卡」和「CharX 卡」全被误报成「作者关闭了导出」。
  // 现在按 v3 → v2 → v1 依次试；都失败再看一眼角色页，把失败原因说清楚。
  detail: async function (item) {
    var id = String((item && item.id) || '').trim();
    if (!id) throw new Error('缺少卡片 ID');
    var hit = this._cache[id];
    if (hit && (Date.now() - hit.at) < 60000) return hit.card;
    var last = null;
    var gone = false;
    var formats = ['json-v3', 'json-v2', 'json'];
    for (var i = 0; i < formats.length; i++) {
      var r = await getJson(this.api(formats[i], id), this.headers());
      if (r.ok) {
        var d = r.data;
        if (!d || typeof d !== 'object' || !d.data || typeof d.data !== 'object') {
          last = { error: '返回的不是标准角色卡' };
          continue;
        }
        var card = { spec: 'chara_card_v2', spec_version: '2.0', data: d.data };
        this._cache[id] = { at: Date.now(), card: card };
        return card;
      }
      last = r;
      if (/404/.test(String(r.error || ''))) { gone = true; break; }
      // 400/403 是站点给的确定回答（这张卡在这个格式下没有数据），
      // 换格式也没用，别再 3 个格式 × 3 条通道地重试一遍（否则一张素材包要等十几秒）。
      if (/(?:direct|tauri):HTTP 4\d\d/.test(String(r.error || ''))) break;
    }
    if (gone) throw new Error('RisuRealm 上没有这个 ID（可能已删除或链接不对）');
    var why = '';
    try { why = await this.whyNotImportable(id); } catch (eWhy) { why = ''; }
    if (why) throw new Error(why);
    throw new Error('取卡失败：' + ((last && last.error) || '未知错误'));
  },
  // 下载全挂了才来这儿：读角色页，看它到底提供哪种下载
  whyNotImportable: async function (id) {
    var p = this._probe && this._probe[id];
    if (p && (Date.now() - p.at) < 10 * 60 * 1000) return p.why;
    var r = await request(this.cardPage(id), {
      method: 'GET',
      want: 'text',
      headers: { 'Accept': 'text/html,application/xhtml+xml' }
    });
    var why = '';
    if (r.ok) {
      var html = String(r.text || '');
      var fmts = [];
      var re = /\/api\/v1\/download\/([a-z0-9-]+)\//gi;
      var m;
      while ((m = re.exec(html))) {
        var f = String(m[1]).toLowerCase();
        if (fmts.indexOf(f) < 0) fmts.push(f);
      }
      var hasCharx = fmts.some(function (f) { return f.indexOf('charx') === 0; });
      var hasCard = fmts.some(function (f) { return f.indexOf('json') === 0; });
      if (hasCharx && !hasCard) {
        why = '这张卡是 CharX 素材包（立绘 / 素材 / 模组，动辄几十 MB），RisuRealm 没有提供纯文本卡，酒馆导不进去。换一张吧。';
      } else if (!fmts.length) {
        why = '这张卡没有开放下载（作者没勾导出，或需要登录）。';
      } else {
        why = '这张卡暂时下不下来（站点返回错误），换一张试试。';
      }
    }
    this._probe = this._probe || {};
    this._probe[id] = { at: Date.now(), why: why };
    return why;
  }
};

// ---------------------------- 站点：妹魔都（Meimodu H5）---------------------
// 网页版（uni-app）的公开接口，匿名可读、带完整 CORS，不需要登录/签名：
//   POST /api/role/list          {page,size,categoryId?}   → 每页最多 100 条
//   POST /api/role/query         {id}                      → 单卡详情（带开场白/简介/统计）
//   POST /api/role/category/list {}                        → 分类表（55 个）
//   GET  /api/conf/query                                   → 站点配置（分享域名等）
// 图片一律是相对路径，拼上 https://r2.<当前镜像域名> 就能取；
// 正文里偶尔也有第三方图床的绝对地址（如 img.bian666.cf），照样按外链处理。
var MEIMO_MIRRORS = ['meimoai15.com', 'meimoai14.com'];
var MEIMO_DEFAULT_HOST = 'meimoai15.com';

var meimo = {
  id: 'meimo',
  label: '妹魔都',
  hosts: MEIMO_MIRRORS,
  kinds: [{ id: 'all', label: '全部' }],
  _cats: null,
  host: function () {
    return String(cfg.meimoHost || MEIMO_DEFAULT_HOST).replace(/^https?:\/\//, '').replace(/\/+$/, '');
  },
  base: function () { return 'https://' + this.host(); },
  imgBase: function () { return 'https://r2.' + this.host(); },
  headers: function () {
    // 站点预检只放行 Origin / X-Requested-With / Content-Type / Accept / token，
    // 多加一个 Accept-Language 就会让浏览器的 CORS 预检失败（表现为 Failed to fetch）。
    return {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/plain, */*'
    };
  },
  // 接口里的图片路径有两种：/202507/xxx.jpg（本站 CDN）和完整外链。
  // 统一转成绝对地址，后面的下载 / 本地化 / 换域名都能直接吃。
  absUrl: function (u) {
    var s = String(u === undefined || u === null ? '' : u).trim();
    if (!s) return '';
    if (/^data:/i.test(s)) return s;
    if (/^https?:\/\//i.test(s)) return s;
    if (s.indexOf('//') === 0) return 'https:' + s;
    if (s.charAt(0) === '/') return this.imgBase() + s;
    return this.imgBase() + '/' + s.replace(/^\/+/, '');
  },
  // 把 HTML 里的相对图片地址就地补成 r2 的绝对地址（正文、面板、Markdown 三种写法都覆盖）
  absText: function (text) {
    var s = String(text === undefined || text === null ? '' : text);
    if (!s || s.indexOf('/') < 0) return s;
    var ib = this.imgBase();
    var re = /((?:src|href|data-src|data-original)\s*=\s*["']|\]\()(\/[^"')<> \t]+\.(?:png|jpe?g|gif|webp|avif|bmp))/gi;
    return s.replace(re, function (all, p1, p2) { return p1 + ib + p2; });
  },
  // 分类表：第一次拉一次就缓存，之后切来源直接用
  loadKinds: async function (force) {
    if (this._cats && !force) return this.kinds;
    var r = await this.fetchApi('/api/role/category/list', {});
    if (!r.ok || !r.data || r.data.code !== 200 || !Array.isArray(r.data.data)) return this.kinds;
    var cats = r.data.data.filter(function (c) {
      // 服务端自己也带一条「全部」（id 为 null），丢掉它，下面统一由本地补一条，
      // 免得出现两个「全部」或者少了一条。
      if (!c || c.id === null || c.id === undefined) return false;
      if (String(c.id) === '0') return false;
      var nm = String(c.name || '').trim();
      if (nm === '全部' || nm === '全部角色' || nm === '全部作品') return false;
      return true;
    }).map(function (c) { return { id: String(c.id), label: String(c.name || c.id) }; });
    // 去重（同 id 只留一条），再保证「全部」永远在第一位
    var seen = Object.create(null);
    cats = cats.filter(function (c) {
      if (seen[c.id]) return false;
      seen[c.id] = 1;
      return true;
    });
    this._cats = cats;
    this.kinds = [{ id: 'all', label: '全部' }].concat(cats);
    try { cfg.meimoCategories = cats; } catch (e) { /* ignore */ }
    return this.kinds;
  },
  catName: function (id) {
    var list = this._cats || cfg.meimoCategories || [];
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].id) === String(id)) return list[i].label;
    }
    return '';
  },
  // 话题是对象数组 [{topicId, topicName}]，不是字符串，得单独抽
  topicsOf: function (list) {
    return asArray(list).map(function (t) {
      if (!t) return '';
      if (typeof t === 'string') return t;
      return String(t.topicName || t.name || t.title || '').trim();
    }).filter(Boolean);
  },
  // 镜像会轮换：当前域名连不上时自动试下一个，成功后就把它记成新的默认域名。
  // 只在「网络层失败」时换，接口业务报错（比如卡片已删）不换。
  fetchApi: async function (path, body) {
    var cur = this.host();
    var hosts = [cur].concat(MEIMO_MIRRORS.filter(function (h) {
      return h !== cur && h !== 'meimoai3.com';
    }));
    var lastErr = '';
    for (var i = 0; i < hosts.length; i++) {
      var h = hosts[i];
      var t0 = Date.now();
      var r = await postJson('https://' + h + path, body || {}, this.headers());
      if (r.ok) {
        chLog('debug', 'meimo', path + ' → ' + h + ' 成功 (' + (Date.now() - t0) + 'ms)', {
          code: r.data && r.data.code, transport: r.transport
        });
        if (h !== cur) {
          try {
            cfg.meimoHost = h;
            saveSettings();
            this._cats = null;
            warn('妹魔都主域名不可用，已自动切到 ' + h);
            chLog('warn', 'meimo', '主域名不可用，已切到 ' + h);
          } catch (e) { /* ignore */ }
        }
        return r;
      }
      lastErr = r.error || '';
      chLog('warn', 'meimo', path + ' → ' + h + ' 失败 (' + (Date.now() - t0) + 'ms)', lastErr);
    }
    var msg = lastErr || '所有镜像都连不上';
    if (/HTTP (403|429)/.test(msg)) msg += '（站点在限流/拦请求，等几分钟或换网络再试）';
    chLog('error', 'meimo', path + ' 所有镜像都不通', msg);
    return { ok: false, error: msg };
  },
  list: async function (kind, page, keyword, size) {
    // 服务端每页最多 100 条（传 200 会直接返回 0 条），这里统一夹到 100
    var ps = Math.min(Number(size) || cfg.browsePageSize || 50, 100);
    var body = { page: Number(page) || 1, size: ps };
    if (kind && kind !== 'all' && Number(kind)) body.categoryId = Number(kind);
    var r = await this.fetchApi('/api/role/list', body);
    if (!r.ok) return { ok: false, error: r.error };
    var j = r.data || {};
    if (j.code !== 200) {
      chLog('error', 'meimo', '列表接口业务报错 code=' + j.code, j.message || '');
      return { ok: false, error: '接口 code=' + j.code + ' ' + (j.message || '') };
    }
    var data = j.data || {};
    var list = Array.isArray(data.content) ? data.content : [];
    var items = list.map(this.normalizeItem, this).filter(Boolean);
    chLog('debug', 'meimo', '列表 第' + (Number(page) || 1) + '页 → ' + list.length + ' 条（可用 ' + items.length + ' 条）', {
      kind: kind, transport: r.transport
    });
    return {
      ok: true,
      // 服务端的 total 恒为 0（后端 bug），只能按「本页是否满页」判断还有没有下一页
      total: 0,
      hasMore: list.length >= ps,
      items: items,
      transport: r.transport
    };
  },
  numText: function (n) {
    n = Number(n) || 0;
    if (n >= 100000000) return (n / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
    return String(n);
  },
  normalizeItem: function (raw) {
    if (!raw || typeof raw !== 'object' || raw.id === undefined || raw.id === null) return null;
    var self = this;
    var cats = asArray(raw.categoryIds).map(function (id) { return self.catName(id); }).filter(Boolean);
    var topics = this.topicsOf(raw.topics);
    var tags = uniqTags(cats.concat(topics), 8, true);
    var stats = [];
    if (raw.score !== null && raw.score !== undefined && Number(raw.scoreNum) > 0) {
      stats.push('★' + String(raw.score) + '(' + this.numText(raw.scoreNum) + ')');
    }
    if (raw.playerNum) stats.push('玩 ' + this.numText(raw.playerNum) + '人');
    if (raw.usageNum) stats.push('开 ' + this.numText(raw.usageNum) + '次');
    var author = String(raw.authorName || '').trim();
    return {
      site: 'meimo',
      id: String(raw.id),
      name: String(raw.name || raw.nameEn || '未命名'),
      author: [author, stats.join(' · ')].filter(Boolean).join(' · '),
      summary: String(raw.roleDesc || raw.descEn || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      tags: tags,
      cover: this.absUrl(raw.avatar || ''),
      rev: String(raw.lastUpdateTime || raw.chatVersion || raw.version || ''),
      updated: String(raw.lastUpdateTime || raw.createTime || raw.firstPublicTime || ''),
      raw: raw
    };
  },
  detail: async function (item) {
    var t0 = Date.now();
    var r = await this.fetchApi('/api/role/query', { id: Number(item.id) || item.id });
    if (!r.ok) {
      chLog('error', 'meimo', '详情 #' + item.id + ' 请求失败', r.error);
      throw new Error('取详情失败：' + r.error);
    }
    var j = r.data || {};
    if (j.code !== 200) {
      chLog('error', 'meimo', '详情 #' + item.id + ' 业务报错 code=' + j.code, j.message || '');
      throw new Error('详情接口 code=' + j.code + ' ' + (j.message || ''));
    }
    var d = j.data;
    if (!d || typeof d !== 'object') {
      chLog('error', 'meimo', '详情 #' + item.id + ' 没有角色数据', chArg(r.data).slice(0, 120));
      throw new Error('详情里没有角色数据');
    }
    chLog('debug', 'meimo', '详情 #' + item.id + ' 成功 (' + (Date.now() - t0) + 'ms)', {
      name: d.name, hasFirst: !!String(d.beginning || d.beginningZh || '').trim(),
      personality: d.personality ? 1 : 0, transport: r.transport
    });
    return d;
  },
  // 站内搜索不可用（服务端把 keyword/searchKey 全忽略），沿用 SoulAI 那套：
  // 连续翻页 + 本地按标题/作者/简介/标签过滤，翻到就收，能继续往下扫。
  search: async function (keyword, fromPage, batch, onProgress) {
    var kw = String(keyword || '').trim().toLowerCase();
    if (!kw) return { ok: true, items: [], hasMore: false, scanned: 0, lastPage: fromPage };
    var pages = batch || 6;
    var out = [];
    var scanned = 0;
    var lastPage = fromPage - 1;
    var hasMore = false;
    for (var i = 0; i < pages; i++) {
      var p = fromPage + i;
      var r = await this.list('all', p, '', cfg.browsePageSize);
      if (!r.ok) {
        if (out.length) break;
        return r;
      }
      lastPage = p;
      scanned += r.items.length;
      for (var j = 0; j < r.items.length; j++) {
        if (itemSearchText(r.items[j]).indexOf(kw) >= 0) out.push(r.items[j]);
      }
      if (onProgress) onProgress(scanned, out.length);
      hasMore = !!r.hasMore;
      if (!r.hasMore) break;
    }
    return { ok: true, items: out, hasMore: hasMore, scanned: scanned, lastPage: lastPage, total: null };
  }
};

var SITES = { missai: missai, soulai: soulai, chub: chub, meimo: meimo, risu: risu };

function site() {
  return SITES[cfg.source] || missai;
}

// ------------------------------- HTML → 文本 ---------------------------------
// 与 py-work/miss/missai_to_st.py 的 html_to_text 保持同一套规则：
// 脚本/样式/注释整段丢弃，块级结束与 <br> 转换行，其余标签剥掉，实体解码。
var SCRIPT_STYLE_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
var COMMENT_RE = /<!--[\s\S]*?-->/g;
var BLOCK_END_RE = /<\/(p|div|li|tr|h[1-6]|section|article|header|footer|table|summary|details|ul|ol|pre|blockquote|figure|fieldset)\s*>/gi;
var BR_RE = /<br\s*\/?>/gi;
var TAG_RE = /<[^>]+>/g;
var MARKUP_RE = /<\/?[a-zA-Z][a-zA-Z0-9]*(?:\s[^<>]*)?\/?>/;
var HTML_DOC_RE = /^\s*<(?:!DOCTYPE|html)\b/i;

var ENTITY_MAP = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ldquo: '“', rdquo: '”',
  lsquo: '‘', rsquo: '’', hellip: '…', mdash: '—', ndash: '–', middot: '·', times: '×',
  divide: '÷', laquo: '«', raquo: '»', bull: '•', deg: '°', copy: '©', reg: '®', trade: '™'
};

function unescapeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, function (m, g) {
    if (g.charAt(0) === '#') {
      var code = g.charAt(1).toLowerCase() === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
      try { return String.fromCodePoint(code); } catch (e) { return m; }
    }
    var k = g.toLowerCase();
    return ENTITY_MAP[k] !== undefined ? ENTITY_MAP[k] : m;
  });
}

function escapeHtml(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function htmlToText(v, keepIndent) {
  if (typeof v !== 'string' || !v) return '';
  var t = v.replace(SCRIPT_STYLE_RE, ' ').replace(COMMENT_RE, ' ');
  t = t.replace(BR_RE, '\n').replace(BLOCK_END_RE, '\n').replace(TAG_RE, '');
  t = unescapeEntities(t);
  t = t.replace(/\u00a0/g, ' ');
  if (!keepIndent) t = t.replace(/[ \t]{2,}/g, ' ');
  t = t.replace(/[ \t]+\n/g, '\n');
  t = t.replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

// ---------------------------- 正文图片抽取 --------------------------------
// 蜜丝AI 的插图（立绘 / CG / 整页面板）全塞在 description 的 HTML 里：
//   <img src="https://s3.bmp.ovh/...">、<div style="background-image:url(...)">、![x](url)
// 老逻辑是 htmlToText → TAG_RE 把标签连 src 一起删掉，纯文本卡导入后图就彻底没了；
// 这里先把地址抄出来，正文里留 Markdown、同时写进 extensions.missai.images，
// 扩展再提供「图片」查看入口 —— 两条路都不依赖宿主能不能渲染 HTML。
var IMG_TAG_RE = /<img\b[^>]*>/gi;
var BG_URL_RE = /background(?:-image)?\s*:\s*url\(\s*(?:'([^']*)'|"([^"]*)"|([^)]*?))\s*\)/gi;
var MD_IMG_RE = /!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g;
var DATA_IMG_RE = /data:image\/[a-z0-9.+-]+[;,]/gi;

function tagAttr(tag, name) {
  var re = new RegExp(name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  var m = re.exec(String(tag || ''));
  if (!m) return '';
  var v = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] || ''));
  return unescapeEntities(v).trim();
}

function normalizeImgUrl(u) {
  var s = String(u === undefined || u === null ? '' : u).trim().replace(/^['"\s]+|['"\s]+$/g, '');
  if (!s) return '';
  if (/^\/\//.test(s)) s = 'https:' + s;
  return s;
}

// 收正文里所有能当图片用的地址。data: 内嵌图不进列表 —— 它本来就跟着正文走，
// 再存一份只会把卡成倍撑大；数量单独统计，界面上提示「另有 N 张内嵌图」。
function extractImages(html) {
  var src = String(html === undefined || html === null ? '' : html);
  var out = [];
  var seen = Object.create(null);
  function push(url, alt, kind) {
    var u = normalizeImgUrl(url);
    if (!u || seen[u]) return;
    if (/^data:/i.test(u)) return;
    seen[u] = 1;
    out.push({ url: u, alt: String(alt || '').slice(0, 80), kind: kind || 'img' });
  }
  var m;
  IMG_TAG_RE.lastIndex = 0;
  while ((m = IMG_TAG_RE.exec(src)) !== null) {
    var tag = m[0];
    var u = tagAttr(tag, 'src') || tagAttr(tag, 'data-src') || tagAttr(tag, 'data-original');
    if (!u) {
      var ss = tagAttr(tag, 'srcset');
      if (ss) u = ss.split(',')[0].trim().split(/\s+/)[0];
    }
    push(u, tagAttr(tag, 'alt'), 'img');
  }
  BG_URL_RE.lastIndex = 0;
  while ((m = BG_URL_RE.exec(src)) !== null) push(m[1] || m[2] || m[3], '', 'bg');
  MD_IMG_RE.lastIndex = 0;
  while ((m = MD_IMG_RE.exec(src)) !== null) push(m[2], m[1], 'md');
  return out;
}

function countInlineImages(html) {
  var m = String(html === undefined || html === null ? '' : html).match(DATA_IMG_RE);
  return m ? m.length : 0;
}

function imageBlock(list, limit) {
  if (!list || !list.length) return '';
  var n = Math.min(list.length, limit || 12);
  var lines = [];
  for (var i = 0; i < n; i++) {
    lines.push('![' + (list[i].alt || ('图' + (i + 1))) + '](' + list[i].url + ')');
  }
  return lines.join('\n');
}

function uniqImages(list, limit) {
  var out = [], seen = Object.create(null);
  (list || []).forEach(function (im) {
    if (!im || !im.url || seen[im.url]) return;
    seen[im.url] = 1;
    out.push(im);
  });
  return limit ? out.slice(0, limit) : out;
}

// --------------------------- 本地图片库（user/images） ---------------------
// 酒馆本身有「把 base64 图片存进 user/images/<ch_name>/」的接口：
//   POST /api/images/upload { image: base64, format: 'png', ch_name: '子目录', filename: '名字' }
//   → { path: 'user/images/<子目录>/<名字>.png' }
// 存进去之后用 /user/images/... 就能直接当图片地址用，手机 / 电脑都读得到。
// 导入卡时把正文里的外链图下载下来存进这里，再把卡里的地址换成本地路径，
// 这样图不再依赖 s3.bmp.ovh 之类的外站（掉图、防盗链、过期都影响不到）。
var HOST_DIRS = { resource: '', sep: '\\', ready: false };

async function resolveHostDirs() {
  try {
    var p = window.__TAURI__ && window.__TAURI__.path;
    if (!p || typeof p.resourceDir !== 'function') { HOST_DIRS.ready = true; return; }
    var res = await p.resourceDir();
    HOST_DIRS.resource = String(res || '');
    HOST_DIRS.sep = HOST_DIRS.resource.indexOf('\\') >= 0 ? '\\' : '/';
  } catch (e) { /* 拿不到就只显示酒馆内路径 */ }
  HOST_DIRS.ready = true;
}

function imgLibDir() {
  return String((cfg && cfg.imgDir) || 'card-harbor')
    .replace(/[\\\/:*?"<>|]/g, '').replace(/\.{2,}/g, '').trim().slice(0, 64) || 'card-harbor';
}

// 酒馆内的相对路径（<img src> 能直接用）
function imgLibWebDir() {
  return 'user/images/' + imgLibDir();
}

// 给用户看的磁盘路径：桌面版是 <安装目录>/data/default-user/user/images/<dir>，
// 安卓是 /sdcard/Android/data/com.tauritavern.client/data/default-user/user/images/<dir>。
function imgLibDiskPath() {
  var dir = imgLibDir();
  var android = /Android/i.test(navigator.userAgent || '');
  if (android) {
    return '/sdcard/Android/data/com.tauritavern.client/data/default-user/user/images/' + dir + '/';
  }
  if (!HOST_DIRS.resource) return '';
  var sep = HOST_DIRS.sep;
  return HOST_DIRS.resource + sep + 'data' + sep + 'default-user' + sep + 'user' + sep + 'images' + sep + dir + sep;
}

function imgExtOf(url, contentType, b64) {
  var ct = String(contentType || '').toLowerCase();
  if (ct.indexOf('png') >= 0) return 'png';
  if (ct.indexOf('webp') >= 0) return 'webp';
  if (ct.indexOf('gif') >= 0) return 'gif';
  if (ct.indexOf('jpeg') >= 0 || ct.indexOf('jpg') >= 0) return 'jpg';
  if (ct.indexOf('bmp') >= 0) return 'bmp';
  var m = String(url || '').toLowerCase().match(/\.(png|jpg|jpeg|webp|gif|bmp)(?:$|\?|#)/);
  if (m) return m[1] === 'jpeg' ? 'jpg' : m[1];
  // 有的图床（RisuRealm 的 sv.risuai.xyz 就是）既不给 Content-Type、地址也没有扩展名，
  // 一律按 png 存会把 webp 写成 .png。按内容头认一下。
  var head = String(b64 || '').slice(0, 12);
  if (head.indexOf('UklGR') === 0) return 'webp';       // RIFF
  if (head.indexOf('iVBOR') === 0) return 'png';
  if (head.indexOf('/9j/') === 0) return 'jpg';
  if (head.indexOf('R0lGOD') === 0) return 'gif';
  if (head.indexOf('Qk') === 0) return 'bmp';
  return 'png';
}

// 下载原图字节：三条通道按“能读字节”的顺序试，任何一条成功就用它。
//   1) 直连：外站带 CORS 头时最快，手机 / 电脑都能用；
//   2) wsrv.nl：公共图床代理，带 CORS，s3.bmp.ovh 这类没 CORS 的图靠它；
//      gif 明确要 output=gif，尽量保住动图；
//   3) 宿主 /proxy：同源代理，读小文件没问题，大图在桌面版上会一直不返回，
//      所以放最后、并且只给它一个短超时，不拖住整个导入。
var IMG_DL_TIMEOUT = 12000;
var IMG_DL_CACHE = Object.create(null);
// 同一个图床（域名）第一次是走哪条通道成的，后面都先用它：
// store.story6688.com 这类站直连会被 CORS 拦，每张图都要白等一次超时才轮到 wsrv，
// 200 张就是几十分钟。记住通道后第一下就能命中，速度快一个数量级。
var IMG_HOST_CHANNEL = Object.create(null);
// 下载过的原图（base64）留在内存里复用，但不能无限长：
// 一张 44 图 4K 的 CG 卡光这一份就是上百 MB，手机直接被回收。
// 按总字节给个上限，超了从最早进来的开始丢。
var IMG_DL_BYTES = 0;
var IMG_DL_ORDER = [];
var IMG_DL_MAX_BYTES = 64 * 1024 * 1024;

function imgCacheGet(url) {
  return IMG_DL_CACHE[url] || null;
}

function imgCachePut(url, res) {
  if (!url || !res) return res;
  if (IMG_DL_CACHE[url]) return res;
  IMG_DL_CACHE[url] = res;
  IMG_DL_ORDER.push(url);
  IMG_DL_BYTES += Number(res.bytes) || 0;
  while (IMG_DL_BYTES > IMG_DL_MAX_BYTES && IMG_DL_ORDER.length > 1) {
    var k = IMG_DL_ORDER.shift();
    var v = IMG_DL_CACHE[k];
    if (!v) continue;
    IMG_DL_BYTES -= Number(v.bytes) || 0;
    delete IMG_DL_CACHE[k];
  }
  return res;
}

function imgCacheDel(url) {
  var v = IMG_DL_CACHE[url];
  if (!v) return;
  IMG_DL_BYTES = Math.max(0, IMG_DL_BYTES - (Number(v.bytes) || 0));
  delete IMG_DL_CACHE[url];
  var at = IMG_DL_ORDER.indexOf(url);
  if (at >= 0) IMG_DL_ORDER.splice(at, 1);
}

async function fetchBytesOnce(url, ms) {
  var ctrl = null, timer = null;
  var init = { method: 'GET', cache: 'no-cache' };
  try {
    if (typeof AbortController === 'function') {
      ctrl = new AbortController();
      init.signal = ctrl.signal;
      timer = setTimeout(function () { try { ctrl.abort(); } catch (e) { /* ignore */ } }, ms);
    }
    var res = await fetch(url, init);
    if (!res.ok) return { ok: false, status: res.status };
    var buf = await res.arrayBuffer();
    return { ok: true, status: res.status, buf: buf, type: res.headers.get('content-type') || '' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sleepMs(ms) {
  return new Promise(function (r) { setTimeout(r, Math.max(0, ms) | 0); });
}

// 单轮：三条通道按顺序试一遍，成功就返回
// 图床域名换个镜像还能取：妹魔都只有 r2.meimoai15/14 两个图床活着，
// 镜像域名切到别的（或用户手填了一个老域名）时，r2.<旧域名> 必然连不上，
// 这一类地址在下载失败后自动换图床再试一次，别让整张卡的图全丢。
function imgUrlVariants(url) {
  var out = [url];
  try {
    var m = String(url).match(/^https?:\/\/r2\.([^/]+)\//i);
    if (m) {
      var host = m[1].toLowerCase();
      ['meimoai15.com', 'meimoai14.com'].forEach(function (h) {
        if (h === host) return;
        var alt = String(url).replace(/^https?:\/\/r2\.[^/]+\//i, 'https://r2.' + h + '/');
        if (out.indexOf(alt) < 0) out.push(alt);
      });
    }
  } catch (e) { /* ignore */ }
  return out;
}

async function downloadImageOnce(url) {
  var list = imgUrlVariants(url);
  var last = null;
  for (var i = 0; i < list.length; i++) {
    var r = await downloadImageOnceRaw(list[i]);
    if (r && r.b64) {
      if (i > 0) chLog('warn', 'img', '图床换域名才取到', chShortUrl(list[0], 60) + ' → ' + chShortUrl(list[i], 60));
      return r;
    }
    if (!r || !r.dead) last = r || last;
  }
  return last;
}

async function downloadImageOnceRaw(url) {
  var isGif = /\.gif(?:$|\?|#)/i.test(url);
  var wsrv = 'https://wsrv.nl/?url=' + encodeURIComponent(url) + (isGif ? '&output=gif' : '&n=-1');
  var channels = [
    { name: 'direct', url: url, ms: IMG_DL_TIMEOUT },
    { name: 'wsrv', url: wsrv, ms: IMG_DL_TIMEOUT },
    { name: 'proxy', url: hostProxyUrl(url), ms: 8000 }
  ];
  var host = '';
  try { host = String(url).split('/')[2] || ''; } catch (e) { host = ''; }
  var pref = host ? IMG_HOST_CHANNEL[host] : '';
  if (pref && pref !== 'direct') {
    // 这个域名直连过一次没成，后面的图先走能成的通道，省掉每张一次超时
    channels = channels.filter(function (c) { return c.name !== pref; });
    channels.unshift({ name: pref, url: pref === 'wsrv' ? wsrv : hostProxyUrl(url), ms: pref === 'proxy' ? 8000 : IMG_DL_TIMEOUT });
    channels = channels.filter(function (c, i, a) {
      return a.findIndex(function (x) { return x.name === c.name; }) === i;
    });
  }
  for (var i = 0; i < channels.length; i++) {
    var ch = channels[i];
    if (!ch.url) continue;
    try {
      var r = await fetchBytesOnce(ch.url, ch.ms);
      if (r && r.ok && r.buf && r.buf.byteLength) {
        var res = { b64: bytesToBase64(new Uint8Array(r.buf)), type: r.type || '', bytes: r.buf.byteLength, channel: ch.name };
        if (host) IMG_HOST_CHANNEL[host] = ch.name;
        return res;
      }
      // 源站明确说没有这张图：换通道、重试都是白等，直接收工
      if (r && (r.status === 404 || r.status === 410)) {
        if (host && pref) delete IMG_HOST_CHANNEL[host];
        return { dead: true, status: r.status };
      }
    } catch (e) { /* 换下一条 */ }
  }
  // 记住的通道这回没成（站点抽风 / 图换了 CDN），清掉记忆，下一轮重新摸
  if (host && pref) delete IMG_HOST_CHANNEL[host];
  return null;
}

// 下载原图字节：单轮失败自动重试 3 轮（退避 0.4s / 1.1s / 1.8s）。
// 弱网、图床限流、单张 404 之外抖动，都不该直接放弃 —— 一张卡 40 张图里漏 3 张，
// 用户看到的就是「开场白里有图打不开」。仍然失败的会在卡里标记 localFailed，
// 图库页有「复查缺图」按钮手动补。
async function downloadImageBytes(url, opts) {
  var cached = imgCacheGet(url);
  if (cached) return cached;
  var tries = (opts && opts.tries) || 3;
  for (var t = 0; t < tries; t++) {
    var res = await downloadImageOnce(url);
    if (res && res.dead) return null;   // 404 / 410：别再重试，也别再换通道
    if (res) return imgCachePut(url, res);
    if (t < tries - 1) await sleepMs(400 + t * 700 + Math.random() * 300);
  }
  return null;
}

// 写进酒馆本地图片库，返回可直接用的地址（/user/images/<dir>/<file>）
async function saveImageToLib(b64, format, filename) {
  var ctrl = null, timer = null;
  try {
    var init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: b64, format: format, ch_name: imgLibDir(), filename: filename })
    };
    if (typeof AbortController === 'function') {
      ctrl = new AbortController();
      init.signal = ctrl.signal;
      timer = setTimeout(function () { try { ctrl.abort(); } catch (e) { /* ignore */ } }, 30000);
    }
    var res = await fetch('/api/images/upload', init);
    var txt = await res.text();
    if (!res.ok) return { ok: false, error: 'HTTP ' + res.status + ' ' + txt.slice(0, 80) };
    var j = null;
    try { j = JSON.parse(txt); } catch (e) { j = null; }
    var p = (j && j.path) || '';
    if (!p) return { ok: false, error: '接口没返回路径' };
    return { ok: true, url: '/' + String(p).replace(/^\/+/, '') };
  } catch (e) {
    return { ok: false, error: errMsg(e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 文件名按「来源地址」取摘要：同一张图重复导入会落到同一个名字（幂等、天然去重），
// 不同卡 / 不同图不会互相覆盖。旧写法按「站点 id + 序号」拼，中文名的本地 JSON 卡
// 会被过滤成空、全部塌到 ch_card_1…，只能靠加时间戳兜底，于是老文件越堆越多。
// 扩展名由 /api/images/upload 的 format 自己拼，这里只给主名。
function libFileName(seed, idx) {
  var key = String(seed || '').trim() || String(idx || '');
  return 'ch_' + hash64(key);
}

// 一张卡里所有「非头像」的图片：正文里的插图 + 各来源自己的画廊字段。
// 以前只认 extensions.missai.images，导致 Chub / SoulAI / 蜜丝AI 导入的卡
// 在图库里看不到图、也不会被存到本地。这里统一收口，四个来源走同一套。
function cardImageList(card, mapped) {
  var d = (card && card.data) || {};
  var exts = (d.extensions && typeof d.extensions === 'object') ? d.extensions : {};
  var out = [];
  var seen = {};
  var avatars = {};

  function norm(u) {
    return String(u || '').trim().split('?')[0].split('#')[0];
  }
  function decode(s) { try { return decodeURIComponent(String(s || '')); } catch (e) { return String(s || ''); } }
  // 去目录、去扩展名后的「主名」：头像的本地副本常常换了扩展名（.gif → .png），
  // 光比文件名对不上，比主名才稳。
  function stem(s) {
    return String(s || '').replace(/^.*?[\\\/]/, '').replace(/\.(png|jpe?g|webp|gif|avif|bmp)(?:\.[a-z0-9]+)?$/i, '').toLowerCase();
  }
  function markAvatar(u) {
    var s = norm(u);
    if (!s) return;
    avatars[s.toLowerCase()] = 1;
    avatars[s.split('/').pop().toLowerCase()] = 1;
    avatars[decode(s).toLowerCase()] = 1;
    avatars[decode(s.split('/').pop()).toLowerCase()] = 1;
    var st = stem(decode(s));
    if (st && st.length > 3) avatars['#' + st] = 1;
  }
  markAvatar(mapped && mapped.meta && mapped.meta.avatarUrl);
  // 卡本身的头像字段（/api/characters 返回的是 top-level avatar 文件名）：
  // 之前没登记这个，结果「我们写进清单的头像副本」被当成插图，图库里一堆头像。
  markAvatar(card && card.avatar);
  markAvatar(d.avatar);
  markAvatar(d.avatarUrl);
  markAvatar(mapped && mapped.avatar);
  if (exts.cardharbor) {
    markAvatar(exts.cardharbor.avatar);
    markAvatar(exts.cardharbor.avatarUrl);
    markAvatar(exts.cardharbor.cover);
  }
  ['missai', 'soulai', 'chub', 'meimo', 'risu'].forEach(function (k) {
    var e = exts[k];
    if (!e) return;
    markAvatar(e.avatarURL);
    markAvatar(e.avatarUrl);
    markAvatar(e.avatar);
    markAvatar(e.roleIcon);
    // RisuRealm 的头像就是 png-v2 那张整卡，字段名叫 pngUrl
    markAvatar(e.pngUrl);
  });

  function push(url, kind, alt, src, local) {
    var u = String(url || '').trim();
    if (!u) return;
    if (/^data:/i.test(u)) return;              // 内嵌图跟着正文走，不重复存
    if (/^blob:/i.test(u)) return;
    // 只收真正的地址：老版本把 {url} 对象整个塞进来过，留下了 "[object Object]"，
    // 这种条目下载必然失败，还会把卡里的清单污染掉
    if (!/^(?:https?:)?\/\//i.test(u) && !/^\//.test(u)) return;
    if (/^\[object /i.test(u)) return;
    // 角色卡目录下的图就是头像本体（很多卡把头像用 <img src="/characters/xx.png"> 塞进正文），
    // 这种不是插图，别计数、别进图库、也别算进「这张卡有图」
    if (/^\/characters\//i.test(u)) return;
    var n = norm(u);
    var base = n.split('/').pop().toLowerCase();
    if (avatars[n.toLowerCase()] || avatars[base] || avatars[decode(n).toLowerCase()] || avatars[decode(base)]) return;   // 头像不要
    var st = stem(decode(n));
    if (st && avatars['#' + st]) return;   // 头像换了扩展名 / 换了目录的副本
    if (seen[n]) return;
    seen[n] = 1;
    out.push({ url: u, kind: kind || '', alt: alt || '', src: src || '', local: !!local });
    if (src) seen[norm(src)] = 1;
  }

  // 已经登记过的清单优先（保住了上次可能已经本地化的路径）
  if (exts.cardharbor && Array.isArray(exts.cardharbor.images)) {
    exts.cardharbor.images.forEach(function (im) {
      if (im && im.url) push(im.url, im.kind, im.alt, im.src, im.local);
    });
  }
  if (exts.missai && Array.isArray(exts.missai.images)) {
    exts.missai.images.forEach(function (im) {
      if (im && im.url) push(im.url, im.kind, im.alt, im.src, im.local);
    });
  }

  // SoulAI：roleBgIcon 是画廊，greetingMedia 里带开场配图
  if (exts.soulai) {
    var gal = exts.soulai.gallery;
    if (typeof gal === 'string') gal.split(',').forEach(function (u) { push(u, 'bg', ''); });
    else if (Array.isArray(gal)) gal.forEach(function (u) {
      if (typeof u === 'string') push(u, 'bg', '');
      else if (u && typeof u === 'object') push(u.url || u.src || u.path, 'bg', u.alt || '');
    });
    var gm = exts.soulai.greetingMedia;
    if (Array.isArray(gm)) gm.forEach(function (g) {
      if (g && g.image) push(g.image, 'md', '开场配图');
    });
  }

  // Chub：gallery 可能是字符串数组，也可能是 {sfw:[], nsfw:[]} 这种分栏
  if (exts.chub && exts.chub.gallery) {
    (function walk(v, kind) {
      if (!v) return;
      if (typeof v === 'string') { push(v, kind, ''); return; }
      if (Array.isArray(v)) { v.forEach(function (x) { walk(x, kind); }); return; }
      if (typeof v === 'object') {
        if (v.url || v.path || v.image || v.src) { push(v.url || v.path || v.image || v.src, kind, v.alt || ''); return; }
        Object.keys(v).forEach(function (k) { walk(v[k], kind); });
      }
    })(exts.chub.gallery, 'bg');
  }

  // 正文 / 开场白 / 示例对话里以 HTML 或 Markdown 出现的图
  var textFields = [['description', 'md'], ['first_mes', 'md'], ['mes_example', 'md'],
    ['scenario', 'md'], ['system_prompt', 'md'], ['post_history_instructions', 'md'],
    ['creator_notes', 'md']];
  textFields.forEach(function (pair) {
    extractImages(d[pair[0] || '']).forEach(function (u) { push(u.url, pair[1], u.alt); });
  });
  asArray(d.alternate_greetings).forEach(function (g) {
    extractImages(g).forEach(function (u) { push(u.url, 'md', u.alt); });
  });

  // 世界书 / 角色卡深处：很多「CG100+」「动态CG200」的卡把立绘和 CG 全塞在
  // character_book.entries[].content 或者扩展里的自定义节点里，只扫正文根本扫不到。
  // 这里对整张卡做一次深度遍历，凡是字符串里有 <img>、url(...)、Markdown 图，
  // 或者本身就是图片直链，都收进来；头像字段前面已经登记过，会被 push 挡掉。
  var AVATAR_KEYS = { avatar: 1, avatarURL: 1, avatarUrl: 1, avatar_url: 1, roleIcon: 1, roleBgIcon: 1 };
  var IMG_URL_RE = /^https?:\/\/[^\s"'()<>\\]+\.(?:png|jpe?g|gif|webp|avif|bmp)(?:\.[a-z0-9]+)?(?:[?#][^\s"'()<>\\]*)?$/i;
  var walked = 0;
  function deepScan(v, key, depth) {
    if (v === null || v === undefined) return;
    if (depth > 8 || walked > 4000) return;
    if (typeof v === 'string') {
      walked++;
      if (!v || v.length < 8) return;
      if (AVATAR_KEYS[key]) return;
      if (/^data:/i.test(v)) return;
      var s = v.trim();
      if (IMG_URL_RE.test(s)) { push(s, 'cg', ''); return; }
      if (s.indexOf('<') < 0 && s.indexOf('url(') < 0 && s.indexOf('](') < 0 && s.indexOf('http') < 0) return;
      extractImages(s).forEach(function (u) { push(u.url, 'cg', u.alt); });
      return;
    }
    if (typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (var i = 0; i < v.length; i++) deepScan(v[i], key, depth + 1);
      return;
    }
    Object.keys(v).forEach(function (k) { deepScan(v[k], k, depth + 1); });
  }
  deepScan(d, '', 0);

  return out;
}

// 把一张卡里的正文插图逐张存到本地，并把正文 / 面板 / 清单里的地址换成本地路径。
// 任何一张失败都只是保留原外链，不影响建卡。
async function localizeCardImages(card, mapped) {
  if (!cfg || cfg.localizeImages === false) return { ok: 0, fail: 0, skipped: true };
  var d0 = (card && card.data) || {};
  var exts = (d0.extensions && typeof d0.extensions === 'object') ? d0.extensions : {};
  // 四个来源统一：正文插图 + SoulAI 画廊 / 开场配图 + Chub gallery + 蜜丝AI / 妹魔都的图
  var imgs = cardImageList(card, mapped);
  if (!imgs.length) return { ok: 0, fail: 0, empty: true };
  var cid = (exts.missai && exts.missai.characterID) || (exts.chub && exts.chub.id) ||
    (exts.soulai && exts.soulai.id) || (card.data && card.data.name) || '';
  var map = Object.create(null);
  var okCount = 0, failCount = 0;
  // 先排好要抓的图，再开 3 路并发：CG200 这种卡一张张排队要等到天荒地老
  var order = [];
  for (var i = 0; i < imgs.length; i++) {
    var im = imgs[i];
    var srcUrl = im.src || im.url || '';
    if (!srcUrl || srcUrl.charAt(0) === '/' || /^data:/i.test(srcUrl)) continue;
    if (im.local && /^\//.test(String(im.url || ''))) continue;
    order.push({ im: im, url: srcUrl, idx: i + 1 });
  }
  var total = order.length;
  var done = 0;
  var cursor = 0;
  async function imgWorker() {
    while (cursor < order.length) {
      var job = order[cursor++];
      var dl = await downloadImageBytes(job.url);
      if (!dl) { failCount++; job.im.localFailed = true; done++; continue; }
      var fmt = imgExtOf(job.url, dl.type, dl.b64);
      var name = libFileName(job.url, job.idx);
      var saved = await saveImageToLib(dl.b64, fmt, name);
      if (!saved.ok) {
        // 同名文件已存在时接口会直接失败；换个带时间戳的名字再试一次
        saved = await saveImageToLib(dl.b64, fmt, name + '_' + String(Date.now()).slice(-5));
      }
      if (!saved.ok) { failCount++; job.im.localFailed = true; job.im.localError = saved.error || ''; done++; continue; }
      job.im.src = job.url;      // 保留原外链，方便核对 / 失效时回退
      job.im.url = saved.url;    // 卡里、清单里统一用本地地址
      job.im.local = true;
      delete job.im.localFailed;
      delete job.im.localError;
      map[job.url] = saved.url;
      // 顺手把静帧缩略图做出来（动图只取第一帧），图库/小窗打开就是现成的
      try { primeThumbFromB64(dl.b64, dl.type, saved.url); } catch (eT) { /* ignore */ }
      okCount++;
      done++;
      if (UI.open && total > 1 && (done % 5 === 0 || done === total)) {
        flash('正在存图 ' + done + '/' + total + '…', 1200, 'info');
      }
    }
  }
  var pool = [];
  for (var w = 0; w < Math.min(6, total); w++) pool.push(imgWorker());
  if (pool.length) await Promise.all(pool);
  // 正文里出现的同一地址全部换掉（描述、开场白、备用开场白、示例对话都可能带图）
  var cardData = card.data;
  ['description', 'first_mes', 'mes_example', 'scenario', 'system_prompt', 'post_history_instructions'].forEach(function (k) {
    cardData[k] = swapUrls(cardData[k], map);
  });
  cardData.alternate_greetings = asArray(cardData.alternate_greetings).map(function (g) {
    return swapUrls(g, map);
  });
  // 世界书条目里的图也一起换成本地地址（CG 卡大量图片藏在这里）
  if (cardData.character_book && Array.isArray(cardData.character_book.entries)) {
    cardData.character_book.entries.forEach(function (e) {
      if (!e || typeof e !== 'object') return;
      if (typeof e.content === 'string') e.content = swapUrls(e.content, map);
      if (typeof e.comment === 'string') e.comment = swapUrls(e.comment, map);
    });
  }
  var metaImgs = { imgLocalized: okCount, imgLocalFailed: failCount, imgDir: imgLibDir(), imgCount: imgs.length };
  exts.cardharbor = Object.assign({}, exts.cardharbor || {}, { images: imgs }, metaImgs);
  // 老版本 / 图片查看器只读 extensions.missai.images，这里同步一份，四个来源都能看
  exts.missai = Object.assign({}, exts.missai || {}, { images: imgs }, metaImgs);
  if (mapped && mapped.meta) {
    mapped.meta.imgLocalized = okCount;
    mapped.meta.imgLocalFailed = failCount;
    mapped.meta.imgCount = imgs.length;
  }
  return { ok: okCount, fail: failCount };
}

function swapUrls(text, map) {
  var s = String(text === undefined || text === null ? '' : text);
  if (!s) return s;
  // 先按「整条地址」模糊换（能连查询串一起吃掉，不会留下 ?x=1 这种尾巴）
  s = swapUrlsFuzzy(s, map);
  Object.keys(map).forEach(function (from) {
    if (!from) return;
    var to = map[from];
    s = s.split(from).join(to);
    // HTML 里常见 &amp; 转义的地址，也一起换
    var escFrom = from.replace(/&/g, '&amp;');
    if (escFrom !== from) s = s.split(escFrom).join(to);
  });
  return s;
}

// 精确替换的兜底。开场白里漏掉外链图，八成是地址跟下载时记的 key 差了一点点：
// 带了多余查询串、大小写不同、被 HTML 转义、后面紧跟中文标点。
// 这里按「文件名」再对一遍，basename 命中本地文件就把整条地址换成本地路径。
function urlBaseName(u) {
  var s = String(u || '').split('#')[0].split('?')[0].split('&amp;')[0].split('&')[0];
  var seg = s.split('/').pop() || '';
  try { seg = decodeURIComponent(seg); } catch (e) { /* ignore */ }
  return seg.replace(/[^\w.\-]+/g, '').toLowerCase();
}

function swapUrlsFuzzy(text, map) {
  var s = String(text || '');
  if (!s || s.indexOf('http') < 0) return s;
  var byBase = Object.create(null);
  Object.keys(map).forEach(function (from) {
    var b = urlBaseName(from);
    if (b && b.length > 3) byBase[b] = map[from];
  });
  if (!Object.keys(byBase).length) return s;
  return s.replace(/https?:\/\/[^\s"'<>()\\\]\u3000-\u303f，。！？；：、]+/gi, function (m) {
    if (Object.prototype.hasOwnProperty.call(map, m)) return map[m];
    var b = urlBaseName(m);
    return (b && byBase[b] !== undefined) ? byBase[b] : m;
  });
}

// 已经导入过的卡：不重新抓源站，直接读本地卡，把里面还挂着外链的图存进图片库再写回去。
async function localizeExistingCard(rec) {
  if (!cfg || cfg.localizeImages === false) return { ok: 0, fail: 0, skipped: true };
  var ch = null;
  if (rec.avatar) {
    try { ch = await fetchCharacterFull(rec.avatar); } catch (e) { ch = null; }
  }
  if (!ch) {
    var av = await healRecAvatar(rec);
    if (av) { try { ch = await fetchCharacterFull(av); } catch (e2) { ch = null; } }
  }
  if (!ch) throw new Error('读不到这张卡（可能已被删除）');
  var d = cardDataOf(ch);
  var exts = (d.extensions && typeof d.extensions === 'object') ? d.extensions : {};
  // 四个来源都按同一份清单补存，不再只认 extensions.missai.images
  var imgs = cardImageList({ data: d }, null);
  if (!imgs.length) return { ok: 0, fail: 0, empty: true };
  var card = { data: d };
  var res = await localizeCardImages(card, null);
  if (!res || !res.ok) return res || { ok: 0, fail: 0 };
  var vals = {
    name: d.name,
    creator: d.creator,
    character_version: d.character_version,
    tags: (d.tags || []).slice(),
    creator_notes: d.creator_notes,
    description: d.description,
    personality: d.personality,
    scenario: d.scenario,
    first_mes: d.first_mes,
    mes_example: d.mes_example,
    system_prompt: d.system_prompt,
    post_history_instructions: d.post_history_instructions,
    alternate_greetings: asArray(d.alternate_greetings),
    note: rec.note || '',
    extensions: d.extensions
  };
  await saveRecEdit(rec, ch, vals);
  return res;
}

// 图库页的「补存已有卡」：把记录里还没本地化的图逐张存进来
async function localizeAllExisting() {
  var recs = allRecs().filter(function (r) { return Number(r.imgCount) > 0; });
  if (!recs.length) { flash('没有带正文图的记录', 2600, 'info'); return; }
  var okTotal = 0, failTotal = 0, done = 0;
  for (var i = 0; i < recs.length; i++) {
    var rec = recs[i];
    done++;
    showProgress(done, recs.length, '本地化图片 ' + done + ' / ' + recs.length + '　' + (rec.name || ''));
    try {
      var r = await localizeExistingCard(rec);
      okTotal += Number((r && r.ok) || 0);
      failTotal += Number((r && r.fail) || 0);
    } catch (e) { failTotal++; }
  }
  hideProgress(2500);
  renderLib();
  flash('图片本地化完成：存入 ' + okTotal + ' 张' + (failTotal ? ('，失败 ' + failTotal + ' 张') : ''), 4000, okTotal ? 'success' : 'error');
}

function hasMarkup(v) {
  return typeof v === 'string' && MARKUP_RE.test(v);
}

function isHtmlDocument(v) {
  return typeof v === 'string' && HTML_DOC_RE.test(v);
}

function panelKind(v) {
  if (typeof v !== 'string' || !v.trim()) return '';
  if (isHtmlDocument(v)) return 'document';
  return hasMarkup(v) ? 'fragment' : '';
}

// 把面板 HTML 包成 ```html 围栏 —— 酒馆助手只对渲染成 <pre> 的内容启动 iframe 运行时，
// 不包围栏的带 <script> 面板就是"能看不能点"。判据必须含 '<head>' 带尖括号（<header> 不算）。
var FRONTEND_TOKENS = ['html>', '<head>', '<body'];
var FENCE_LINE_RE = /^(`{3,})/m;

function frontendFence(html) {
  if (typeof html !== 'string' || !html.trim()) return html;
  var body = html;
  var ok = false;
  for (var i = 0; i < FRONTEND_TOKENS.length; i++) {
    if (body.indexOf(FRONTEND_TOKENS[i]) >= 0) { ok = true; break; }
  }
  if (!ok) body = '<body>\n' + body + '\n</body>';
  var fence = '```';
  var re = new RegExp('^(`{3,})', 'gm');
  var m;
  var maxLen = 0;
  while ((m = re.exec(body)) !== null) maxLen = Math.max(maxLen, m[1].length);
  if (maxLen) fence = new Array(maxLen + 2).join('`');
  return fence + 'html\n' + body + '\n' + fence;
}

function shouldFencePanel(panelHtml) {
  if (!panelHtml) return false;
  var s = String(panelHtml);
  var low = s.toLowerCase();
  // 带脚本的面板不包围栏就是"能看不能点"
  if (low.indexOf('<script') >= 0) return true;
  // 文档壳：酒馆助手按这个判定前端卡
  if (/<!doctype|<html\b|<head\b|<body\b/i.test(s)) return true;
  // 只有 <style> 没有 <script> 的面板同样要围栏：
  // 裸着塞进气泡会把 <style> 直接漏到聊天界面上，CSS 还可能把整页布局顶坏
  if (/<style[^>]*>/i.test(s) && /<(?:div|section|main|article|header|footer|nav|aside|span|p|ul|ol|li|table|button|input|select|textarea|label)\b/i.test(s)) return true;
  if (/<link[^>]+rel\s*=\s*["']stylesheet/i.test(s)) return true;
  return false;
}

// 酒馆端最小修复：去控制/零宽字符；vh 系列换算成 px（iframe 里会滚雪球）。
var CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u2028\u2029\ufeff]/g;
var VH_RE = /(\d+(?:\.\d+)?)(vh|dvh|svh|lvh)\b/gi;

function stDoctor(html, pxPerUnit) {
  if (typeof html !== 'string' || !html) return html;
  var t = html.replace(CTRL_RE, '');
  var px = pxPerUnit || 8;
  t = t.replace(VH_RE, function (m, num) {
    var v = Math.max(24, Math.round(parseFloat(num) * px));
    return v + 'px';
  });
  return t;
}

var SHIM_MARK = '__cardHarborInputShim';
var INPUT_SHIM = [
  '<script>/* __cardHarborInputShim */',
  '(function(){',
  '  if (window.__cardHarborInputShim) return;',
  '  window.__cardHarborInputShim = 1;',
  '  window.__chAppend = true;',
  '  function hint(m, ms){ try{ var d=document.createElement("div");',
  '    d.textContent=String(m==null?"":m);',
  '    d.style.cssText="position:fixed;left:50%;bottom:12%;transform:translateX(-50%);max-width:86vw;"',
  '      +"background:rgba(0,0,0,.82);color:#fff;padding:8px 14px;border-radius:10px;font-size:13px;"',
  '      +"z-index:2147483647;pointer-events:none;text-align:center";',
  '    document.body.appendChild(d);',
  '    setTimeout(function(){ if(d.parentNode) d.parentNode.removeChild(d); }, ms||1600); }catch(e){} }',
  '  window.__stHint = hint;',
  '  function deliver(t){ t=String(t==null?"":t); if(!t.trim()) return false;',
  '    try{ var pd=window.parent&&window.parent.document; if(!pd) return false;',
  '      var box=pd.getElementById("send_textarea"); if(!box) return false;',
  '      box.value=(window.__chAppend&&box.value)?(box.value+t):t;',
  '      box.dispatchEvent(new Event("input",{bubbles:true})); try{box.focus();}catch(e){}',
  '      hint("已写入酒馆输入框"); return true; }catch(e){ return false; } }',
  '  window.__stDeliverToInput = deliver;',
  '  try{ if(navigator.clipboard&&navigator.clipboard.writeText){',
  '    var orig=navigator.clipboard.writeText.bind(navigator.clipboard);',
  '    navigator.clipboard.__stOrig=orig;',
  '    navigator.clipboard.writeText=function(t){ if(deliver(t)) return Promise.resolve(); return orig(t); };',
  '  } }catch(e){}',
  '  try{ var oe=document.execCommand?document.execCommand.bind(document):null;',
  '    document.execCommand=function(cmd){ if(String(cmd).toLowerCase()==="copy"){ var t="";',
  '      try{ var el=document.activeElement;',
  '        if(el&&(el.tagName==="TEXTAREA"||el.tagName==="INPUT")&&typeof el.value==="string"){',
  '          t=(el.selectionStart!=null&&el.selectionEnd!=null)?el.value.slice(el.selectionStart,el.selectionEnd):el.value; } }catch(e){}',
  '      if(!t){ try{ t=String(window.getSelection?window.getSelection():""); }catch(e){} }',
  '      if(deliver(t)) return true; return oe?oe(cmd):false; }',
  '      return oe?oe.apply(document,arguments):false; }; }catch(e){}',
  '})();',
  '</script>'
].join('\n');

function injectInputShim(html) {
  if (typeof html !== 'string' || !html) return html;
  if (html.indexOf(SHIM_MARK) >= 0) return html;
  if (!/<(?:html|body|head|button|input|select|form)\b|clipboard|execCommand\s*\(\s*['"]copy/i.test(html)) return html;
  var pats = [/<head[^>]*>/i, /<html[^>]*>/i, /<body[^>]*>/i];
  for (var i = 0; i < pats.length; i++) {
    if (pats[i].test(html)) return html.replace(pats[i], function (m) { return m + INPUT_SHIM; });
  }
  return INPUT_SHIM + html;
}

function trimDescWhenGreetingIsDesc(text, headChars) {
  if (typeof text !== 'string' || !text.trim()) return text;
  var head = headChars || 300;
  var body = text.trim();
  if (body.length <= head + 40) return text;
  return body.slice(0, head).replace(/\s+$/, '') + '……\n\n（完整设定见开场白）';
}

// ------------------------------- 世界书 -----------------------------------
function normKeys(v) {
  if (v === null || v === undefined) return [];
  var out;
  if (Array.isArray(v)) {
    out = v.map(function (x) { return String(x === null || x === undefined ? '' : x).trim(); }).filter(Boolean);
  } else {
    out = splitTagString(v);
  }
  // 源数据里同一条目偶尔会重复写同一个 key，导入后会造成重复触发；
  // 保留第一次出现的位置，只去掉完全相同的后续项。
  return out.filter(function (x, i) { return out.indexOf(x) === i; });
}

function normPosition(v) {
  if (v === 0 || v === '0' || v === null || v === undefined) return 'before_char';
  var s = String(v).toLowerCase();
  return s.indexOf('before') >= 0 ? 'before_char' : 'after_char';
}

function buildBook(entries, name, source) {
  var out = [];
  var dropped = 0;
  var sourceKey = String(source || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'source';
  (entries || []).forEach(function (e, i) {
    if (!e || typeof e !== 'object') { dropped++; return; }
    // 条目正文原样保留：SoulAI 的 <status_bar>、Chub 的 HTML 面板都是正文的一部分，
    // 转成纯文本会破坏占位符与格式。
    var content = typeof e.content === 'string' ? e.content
      : (e.content === null || e.content === undefined ? '' : String(e.content));
    var keys = normKeys(e.keys);
    // name 是 SoulAI/Chub 世界书条目的标题字段，comment 为空时必须用它，否则标题会丢。
    var rawComment = String(e.comment || e.entryName || e.name || '').trim();
    if (!content && !keys.length && !rawComment) { dropped++; return; }
    var comment = rawComment;
    var cs = !!e.caseSensitive;
    var ext = { case_sensitive: cs };
    if (typeof e.selectiveLogic === 'number') ext.selectiveLogic = e.selectiveLogic;
    if (e.depth !== undefined && e.depth !== null) ext.depth = e.depth;
    if (e.probability !== undefined && e.probability !== null) ext.probability = e.probability;
    if (e.extraExtensions && typeof e.extraExtensions === 'object') {
      Object.keys(e.extraExtensions).forEach(function (k) {
        var v = e.extraExtensions[k];
        if (v !== undefined && v !== null) ext[k] = v;
      });
    }
    if (e.entryID !== undefined) ext[sourceKey + '_entry_id'] = e.entryID;
    if (e.useRegex !== undefined) ext.use_regex = !!e.useRegex;
    out.push({
      id: i,
      keys: keys,
      secondary_keys: normKeys(e.secondaryKeys),
      // name 是 V2 规范里的条目标题（酒馆世界书面板就显示它），缺了会显示成一串数字
      name: comment || keys[0] || ('条目 ' + (i + 1)),
      comment: comment || keys[0] || '',
      content: content,
      constant: !!e.constant,
      selective: !!e.selective,
      insertion_order: typeof e.insertionOrder === 'number' ? e.insertionOrder : 100,
      priority: typeof e.priority === 'number' ? e.priority : 10,
      enabled: e.enabled !== false,
      position: normPosition(e.position),
      case_sensitive: cs,
      extensions: ext
    });
  });
  if (!out.length) return null;
  var book = {
    name: name + ' 世界书',
    description: '由' + source + '数据转换',
    entries: out,
    extensions: {}
  };
  if (dropped) book.extensions.dropped_entries = dropped;
  return book;
}

// ------------------------------- 映射：蜜丝AI ------------------------------
// 这一段的规则与 py-work/miss/missai_to_st.py 的 build_st_card() 逐条对齐：
//   description          ← 整页 HTML 转纯文本（脚本/样式/注释丢掉）
//   first_mes            ← firstMes > 展示页 HTML（带 <script> 才围栏）> 第一条备用开场白 > description 正文
//   personality          ← personality，空则 promptData.aiIdentityStylePrompt
//   scenario             ← 只取原卡的 scenario（不再拿 worldview 顶替）
//   system_prompt        ← systemPrompt，空则 promptData.systemPrompt
//   post_history_instructions ← postHistoryInstructions + breakArmorWord + writingStylePrompt + postPrompt
//   creator_notes        ← creatorComment，空则 summary
//   character_book       ← 原卡根上的 worldbook（character 的同级字段）
function pdParts(ch) {
  var pd = ch && ch.promptData;
  if (!pd || typeof pd !== 'object') return { parts: {}, raw: null };
  function g(k) { return typeof pd[k] === 'string' ? pd[k].trim() : ''; }
  var raw = {};
  Object.keys(pd).forEach(function (k) {
    if (typeof pd[k] === 'string' && pd[k].trim()) raw[k] = pd[k];
  });
  return {
    parts: {
      system: g('systemPrompt'),
      identity: g('aiIdentityStylePrompt'),
      world: g('worldViewPrompt'),
      style: g('writingStylePrompt'),
      post: g('postPrompt'),
      breakArmor: g('breakArmorWord')
    },
    raw: raw
  };
}

function appendMissing(desc, sections) {
  var d = String(desc || '');
  sections.forEach(function (pair) {
    var title = pair[0];
    var text = String(pair[1] === null || pair[1] === undefined ? '' : pair[1]).trim();
    if (!text) return;
    if (d.indexOf(text) >= 0) return;
    d += '\n\n【' + title + '】\n' + text;
  });
  return d;
}

function localStamp() {
  var d = new Date();
  function p(n) { return (n < 10 ? '0' : '') + n; }
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function missaiKeys(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    var keys = v.keywords;
    if (Array.isArray(keys)) {
      return keys.map(function (k) { return String(k === null || k === undefined ? '' : k).trim(); }).filter(Boolean);
    }
    return [];
  }
  if (Array.isArray(v)) {
    return v.map(function (k) { return String(k === null || k === undefined ? '' : k).trim(); }).filter(Boolean);
  }
  return [];
}

function missaiPosition(v) {
  if (typeof v === 'boolean') return 'before_char';
  if (typeof v === 'number') return Math.trunc(v) === 1 ? 'after_char' : 'before_char';
  var s = String(v === null || v === undefined ? '' : v).trim().toLowerCase();
  if (s.indexOf('after') >= 0 || s === '1' || s === 'post' || s === 'below') return 'after_char';
  return 'before_char';
}

function missaiInt(v, def) {
  var n = parseInt(v, 10);
  return isNaN(n) ? def : n;
}

function missaiTags(tags) {
  if (tags && typeof tags === 'object' && !Array.isArray(tags)) {
    return Object.keys(tags).sort().map(function (k) { return tags[k]; })
      .filter(function (v) { return typeof v === 'string' && v.trim(); })
      .map(function (v) { return v.trim(); });
  }
  if (Array.isArray(tags)) {
    return tags.filter(function (v) { return typeof v === 'string' && v.trim(); })
      .map(function (v) { return v.trim(); });
  }
  return [];
}

// 蜜丝世界书 → character_book。字段名以 ST 的 convertCharacterBook() 为准：
// keys / secondary_keys / insertion_order / position(before_char|after_char) / enabled / constant / selective，
// 条目级 case_sensitive / selectiveLogic 只从 extensions 里读，所以两处都写。
function buildMissaiBook(worldbook, name) {
  var entries = [];
  var dropped = 0;
  (worldbook || []).forEach(function (e, i) {
    if (!e || typeof e !== 'object') { dropped++; return; }
    var content = typeof e.content === 'string' ? e.content : '';
    if (content.indexOf('<') >= 0) content = htmlToText(content, true);
    var keys = missaiKeys(e.keys);
    var comment = String(e.comment || e.entryName || '').trim();
    if (!keys.length && !comment) comment = '条目 ' + (i + 1);
    var cs = !!e.caseSensitive;
    var ext = { case_sensitive: cs };
    if (typeof e.selectiveLogic === 'number' && !isNaN(e.selectiveLogic)) ext.selectiveLogic = Math.trunc(e.selectiveLogic);
    if (e.entryID !== null && e.entryID !== undefined && e.entryID !== '') ext.missai_entry_id = e.entryID;
    if (e.ID !== null && e.ID !== undefined && e.ID !== '') ext.missai_entry_row_id = e.ID;
    if (e.useRegex !== null && e.useRegex !== undefined && e.useRegex !== '') ext.missai_use_regex = e.useRegex;
    var entry = {
      id: i,
      keys: keys,
      secondary_keys: missaiKeys(e.secondaryKeys),
      comment: comment || (keys.length ? keys[0] : ('条目 ' + (i + 1))),
      content: content,
      constant: !!e.constant,
      selective: !!e.selective,
      insertion_order: missaiInt(e.insertionOrder, 100),
      enabled: e.enabled !== false,
      position: missaiPosition(e.position),
      case_sensitive: cs,
      extensions: ext
    };
    if (entry.content || entry.keys.length) entries.push(entry);
    else dropped++;
  });
  if (!entries.length) return null;
  var book = {
    name: name + ' 世界书',
    description: '由 missai 抓取数据转换',
    entries: entries,
    extensions: {}
  };
  if (dropped) book.extensions.missai_dropped_entries = dropped;
  return book;
}

// ---- 蜜丝图片收集 ---------------------------------------------------------
// 真实数据里 CG 很少老老实实写成 <img src>：常见的是
//   1) customCSS 里几百条 `kg-pic[id="su_d1"]{background-image:url('https://…')}`
//   2) 面板 <script> 里的角色数组 `{ name:'纲手', img:'https://…' }`
//   3) 世界书条目正文 / 简介里的裸链接
// 只扫 <img>/url()/![]() 会漏掉其中一大半，于是「标题写 200 张 CG，导进来只剩几张」。
// 这里补一条「裸地址扫描」，按扩展名兜底，把上面三种写法都收进来。
var IMG_EXT_PATTERN = 'png|jpe?g|webp|gif|avif|bmp';
var IMG_URL_SCAN_RE = new RegExp(
  '(?:https?:)?\\/\\/[^\\s"\'\\\\<>()\\[\\]{}]+?\\.(?:' + IMG_EXT_PATTERN + ')(?:\\?[^\\s"\'\\\\<>()\\[\\]{}]*)?',
  'gi'
);
// 站点自身的 UI 素材（图标 / logo / 占位图）不该进「这张卡的图」，
// 这是「导入的图片跟卡没什么关系」的主要来源之一。
var IMG_NOISE_RE = /(?:^|[\/_.-])(?:favicon|logo|sprite|placeholder|spinner|loader|loading|blank|pixel|1x1)(?:[.](?:png|jpe?g|webp|gif|avif|bmp))?$/i;
var IMG_NOISE_PATH_RE = /\/(?:assets?|static|icons?|img\/ui)\/[^/]*(?:icon|logo|sprite|placeholder|loading)/i;

// 站点给的地址经常是 /uploads/… 这种相对路径，直接交给 fetch 会打到酒馆自己的源上（必 404），
// 头像是这样丢的，正文图也是这样丢的。
function absSiteUrl(u, host) {
  var s = String(u === undefined || u === null ? '' : u).trim().replace(/^['"\s]+|['"\s]+$/g, '');
  if (!s) return '';
  if (/^data:/i.test(s)) return s;
  if (s.indexOf('//') === 0) return 'https:' + s;
  if (/^https?:\/\//i.test(s)) return s;
  if (!host) return s;
  if (s.charAt(0) === '/') return 'https://' + host + s;
  if (/^[\w.-]+\.[a-z]{2,}\//i.test(s)) return 'https://' + s;
  return 'https://' + host + '/' + s.replace(/^\.?\//, '');
}

function urlFileStem(u) {
  var s = String(u || '').split('#')[0].split('?')[0];
  var base = s.split('/').pop() || '';
  try { base = decodeURIComponent(base); } catch (e) { /* ignore */ }
  return base.replace(/\.(?:png|jpe?g|webp|gif|avif|bmp)$/i, '').toLowerCase();
}

function isAvatarLike(u, avatarAbs) {
  if (!u || !avatarAbs) return false;
  if (u === avatarAbs) return true;
  var a = urlFileStem(u);
  var b = urlFileStem(avatarAbs);
  return !!(a && b && a === b && a.length > 3);
}

// 从一个纯文本 / HTML / CSS / JS 片段里收图片地址（含裸链接）
function scanImageUrls(text, host, kind, out, seen) {
  var src = String(text === undefined || text === null ? '' : text);
  if (!src) return out;
  IMG_URL_SCAN_RE.lastIndex = 0;
  var m;
  while ((m = IMG_URL_SCAN_RE.exec(src)) !== null) {
    var raw = m[0];
    if (IMG_NOISE_RE.test(raw) || IMG_NOISE_PATH_RE.test(raw)) continue;
    var u = absSiteUrl(raw, host);
    if (!u || /^data:/i.test(u) || seen[u]) continue;
    seen[u] = 1;
    out.push({ url: u, alt: '', kind: kind || 'cg' });
  }
  return out;
}

// 把一个对象里所有字符串递归扫一遍（cgPrototype / extensions 这种结构事先不知道长什么样）
function scanImageUrlsDeep(value, host, kind, out, seen, depth) {
  depth = depth || 0;
  if (value === null || value === undefined || depth > 4) return out;
  if (typeof value === 'string') {
    // 字符串里可能是一整段 JSON（嵌套一层），先当文本扫，够用
    return scanImageUrls(value, host, kind, out, seen);
  }
  if (Array.isArray(value)) {
    value.forEach(function (v) { scanImageUrlsDeep(v, host, kind, out, seen, depth + 1); });
    return out;
  }
  if (typeof value === 'object') {
    Object.keys(value).forEach(function (k) {
      scanImageUrlsDeep(value[k], host, kind, out, seen, depth + 1);
    });
  }
  return out;
}

function mapMissai(ch) {
  ch = ch || {};
  var rawDesc = String(ch.description || '');
  var kind = panelKind(rawDesc);
  var panelHtml = kind ? rawDesc : '';
  var descText = htmlToText(rawDesc, true);
  var summary = String(ch.summary || '').trim();
  var customCss = String(ch.customCSS || '').trim();
  var pd = pdParts(ch);
  var name = String(ch.name || ch.characterName || '').trim() || '未命名';
  var rawFirst = String(ch.firstMes || '').trim();

  if (!panelHtml && rawDesc.trim() && customCss) {
    panelHtml = '<div class="missai-plain" style="white-space: pre-wrap;">' + escapeHtml(rawDesc) + '</div>';
    kind = 'fragment';
  }
  if (panelHtml && customCss && panelHtml.indexOf(customCss) < 0) {
    if (/<\/head>/i.test(panelHtml)) {
      panelHtml = panelHtml.replace(/<\/head>/i, '<style>\n' + customCss + '\n</style>\n</head>');
    } else {
      panelHtml = '<style>\n' + customCss + '\n</style>\n' + panelHtml;
    }
  }
  if (panelHtml) panelHtml = stDoctor(panelHtml, 8);
  if (panelHtml) panelHtml = injectInputShim(panelHtml);
  // 带 <script> 的面板必须包 ```html 围栏，酒馆助手才会挂 iframe；静态面板不包。
  var panelFenced = false;
  if (panelHtml && shouldFencePanel(panelHtml)) {
    panelHtml = frontendFence(panelHtml);
    panelFenced = true;
  }

  var greetings = asArray(ch.alternateGreetings)
    .map(function (g) { return String(g === null || g === undefined ? '' : g).trim(); })
    .filter(Boolean);

  // 正文 / 开场白里的所有插图：先抄地址，再决定怎么落进卡里。
  // 面板卡靠 HTML 渲染，纯文本卡靠 Markdown，扩展的「图片」入口两边都能读。
  // 「动态CG200」那类卡会把整批 CG 塞进 customCSS 的 url() 和世界书条目里，
  // 只扫正文会漏掉一大半，所以这两处也一起收；面板 <script> 里的 `img:'…'` 数组、
  // 以及 cgPrototype / extensions 这种结构未知的字段，靠裸地址扫描兜底。
  var mhostEarly = String(cfg.missaiHost || 'missai.space').replace(/^https?:\/\//, '');
  var avatarAbs = absSiteUrl(ch.avatarURL, mhostEarly);
  var wbRaw = Array.isArray(ch.worldbook) ? ch.worldbook : [];
  var imgs = [];
  var imgSeen = Object.create(null);
  function acceptImg(im) {
    if (!im) return;
    var u = absSiteUrl(im.url, mhostEarly);
    if (!u || /^data:/i.test(u)) return;
    if (IMG_NOISE_RE.test(u) || IMG_NOISE_PATH_RE.test(u)) return;
    // 站点自己的静态资源（logo / 主题图 / 前端图标）不是这张卡的内容
    var siteRoot = 'https://' + mhostEarly;
    if (mhostEarly && u.indexOf(siteRoot + '/') === 0) {
      var sitePath = u.slice(siteRoot.length);
      if (/^\/(?:assets?|static|theme|themes|ui|dist|images\/ui)\//i.test(sitePath)) return;
    }
    // 头像是头像，不进「这张卡的插图」：以前头像会跟着面板背景图一起被当成 CG。
    if (isAvatarLike(u, avatarAbs)) return;
    if (imgSeen[u]) return;
    imgSeen[u] = 1;
    imgs.push({ url: u, alt: String(im.alt || '').slice(0, 80), kind: im.kind || 'cg' });
  }
  function collectFromText(text, kind) {
    var s = String(text === undefined || text === null ? '' : text);
    if (!s) return;
    extractImages(s).forEach(function (im) { acceptImg(im); });
    var extra = [];
    scanImageUrls(s, mhostEarly, kind || 'cg', extra, Object.create(null));
    extra.forEach(acceptImg);
  }
  collectFromText(rawDesc, 'img');
  collectFromText(rawFirst, 'img');
  collectFromText(greetings.join('\n'), 'img');
  collectFromText(customCss, 'cg');
  collectFromText(ch.resolvedCustomCSS, 'cg');
  collectFromText(ch.mesExample, 'img');
  collectFromText(ch.systemPrompt, 'cg');
  collectFromText(ch.postHistoryInstructions, 'cg');
  collectFromText(ch.scenario, 'img');
  collectFromText(summary, 'img');
  collectFromText(ch.creatorComment, 'img');
  wbRaw.forEach(function (e) {
    if (!e) return;
    collectFromText(e.content, 'cg');
    collectFromText(e.comment, 'cg');
  });
  var deepSeen = Object.create(null);
  scanImageUrlsDeep(ch.cgPrototype, mhostEarly, 'cg', [], deepSeen).forEach(acceptImg);
  scanImageUrlsDeep(ch.extensions, mhostEarly, 'cg', [], deepSeen).forEach(acceptImg);
  scanImageUrlsDeep(ch.quickCommands, mhostEarly, 'cg', [], deepSeen).forEach(acceptImg);
  var inlineImgs = countInlineImages(rawDesc) + countInlineImages(rawFirst);

  // 没有 <script> 的静态图文面板：宿主要么把它当纯文本转义（看不到图），
  // 要么得靠酒馆助手 iframe（手机上不一定装）。这里直接降级成
  // 「正文文字 + Markdown 图片列表」，任何渲染器都能把图显示出来。
  var panelTextualized = false;
  if (panelHtml && !panelFenced && imgs.length) {
    var textHead = descText || summary || '';
    // 以前这里固定只吐 12 张，CG 卡导进来只剩 12 张图；现在按实际数量全吐出来
    panelHtml = (textHead ? (textHead + '\n\n') : '') + imageBlock(imgs, imgs.length);
    kind = kind + '+text';
    panelTextualized = true;
  }

  // 开场白排布：唯一硬目标是 first_mes 不能空。
  var first = '';
  var source = '';
  var alternate = [];
  if (rawFirst) {
    first = rawFirst;
    source = 'firstMes';
    alternate = (panelHtml ? [panelHtml] : []).concat(greetings);
  } else if (panelHtml) {
    first = panelHtml;
    source = 'panel:' + kind;
    alternate = greetings.slice();
  } else if (greetings.length) {
    first = greetings[0];
    source = 'alternateGreetings[0]';
    alternate = greetings.slice(1);
  }
  var descTrimmed = false;
  if (!first) {
    var fallback = descText || summary;
    if (fallback) {
      first = fallback;
      source = 'description-text';
    }
  }

  var description = descText || summary;
  if (source.indexOf('description-text') === 0) {
    var trimmed = trimDescWhenGreetingIsDesc(description, 300);
    if (trimmed !== description) {
      description = trimmed;
      descTrimmed = true;
    }
  }
  var worldView = pd.parts.world;
  if (worldView && description.indexOf(worldView) < 0) {
    description = description ? (description + '\n\n' + worldView) : worldView;
  }

  var personality = String(ch.personality || '').trim() || String(pd.parts.identity || '').trim();
  var systemPrompt = String(ch.systemPrompt || '').trim() || String(pd.parts.system || '').trim();
  var postHistory = [
    String(ch.postHistoryInstructions || '').trim(),
    pd.parts.breakArmor, pd.parts.style, pd.parts.post
  ].filter(Boolean).join('\n\n');

  var mesExample = String(ch.mesExample || '');
  if (mesExample.indexOf('<') >= 0) mesExample = htmlToText(mesExample, true);

  var tags = missaiTags(ch.tags);
  var creator = String(ch.authorName || '').trim();
  var notes = String(ch.creatorComment || '').trim() || summary;

  var wb = Array.isArray(ch.worldbook) ? ch.worldbook : [];
  var book = cfg.withBook ? buildMissaiBook(wb, name) : null;
  var cg = (ch.cgPrototype && typeof ch.cgPrototype === 'object') ? ch.cgPrototype : null;
  var cid = ch.characterID || ch.characterId || '';
  var mhost = String(cfg.missaiHost || '').replace(/^https?:\/\//, '');
  var sourceExt = (ch.extensions && typeof ch.extensions === 'object') ? ch.extensions : {};

  var ext = {
    missai: {
      characterID: cid,
      url: cid ? ('https://' + mhost + '/profile?id=' + cid) : '',
      avatarURL: avatarAbs || '',
      authorName: creator,
      authorID: ch.authorID || 0,
      genderOrientation: ch.genderOrientation || '',
      viewCount: (ch.viewCount === undefined ? null : ch.viewCount),
      publishedAt: ch.publishedAt || '',
      updatedAt: ch.updatedAt || '',
      hasPanel: !!panelHtml,
      panelKind: kind,
      panelChars: panelHtml ? panelHtml.length : 0,
      descriptionIsHtml: isHtmlDocument(rawDesc),
      firstMesSource: source,
      panelFenced: panelFenced,
      panelTextualized: panelTextualized,
      greetingDescTrimmed: descTrimmed,
      // 正文插图清单：扩展的「图片」入口直接读这里，不依赖宿主渲染 HTML。
      // items 只存http(s) 地址（内嵌 data: 图不重复存，避免卡体积翻倍）。
      imgCount: imgs.length,
      inlineImages: inlineImgs,
      images: imgs,
      formatVersion: 8,
      worldBookEntries: wb.length,
      convertedAt: localStamp(),
      converter: 'card-harbor',
      sourceFile: ''
    }
  };
  if (book && book.extensions && book.extensions.missai_dropped_entries) {
    ext.missai.worldBookDroppedEntries = book.extensions.missai_dropped_entries;
  }
  if (pd.raw) {
    ext.missai.promptDataKeys = Object.keys(pd.raw).sort();
    ext.missai.promptData = pd.raw;
  }
  ['orientation', 'type', 'personality', 'source'].forEach(function (key) {
    if (sourceExt[key] !== null && sourceExt[key] !== undefined && sourceExt[key] !== '') {
      ext.missai_source = ext.missai_source || {};
      ext.missai_source[key] = sourceExt[key];
    }
  });
  if (cg && Object.keys(cg).length) ext.missai.cgPrototypeKeys = Object.keys(cg).slice(0, 20);

  var card = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: name,
      description: description,
      personality: personality,
      scenario: String(ch.scenario || ''),
      first_mes: first,
      mes_example: mesExample,
      creator_notes: notes,
      system_prompt: systemPrompt,
      post_history_instructions: postHistory,
      alternate_greetings: alternate,
      character_book: book || undefined,
      tags: tags,
      creator: creator,
      character_version: String(ch.version || '1'),
      extensions: ext
    }
  };
  if (!book) delete card.data.character_book;

  // 与原脚本一致：所有可能被渲染成 HTML 的字段都过一遍体检（去控制符、vh→px、复制 shim），幂等
  ['description', 'first_mes', 'mes_example', 'creator_notes', 'system_prompt',
   'post_history_instructions', 'scenario'].forEach(function (k) {
    var v = card.data[k];
    if (typeof v === 'string' && v) card.data[k] = injectInputShim(stDoctor(v, 8));
  });
  card.data.alternate_greetings = (card.data.alternate_greetings || []).map(function (g) {
    return typeof g === 'string' && g ? injectInputShim(stDoctor(g, 8)) : g;
  });

  return {
    card: card,
    meta: {
      name: name,
      author: creator,
      tags: tags,
      rev: String(ch.updatedAt || ch.UpdatedAt || ''),
      level: 'public',
      panelFenced: panelFenced,
      panelFenceDone: true,
      firstMesSource: source,
      hasBook: !!book,
      imgCount: imgs.length,
      avatarUrl: avatarAbs || '',
      referer: mhost ? ('https://' + mhost + '/') : '',
      note: ''
    }
  };
}

// ------------------------------- 映射：妹魔都 ------------------------------
// 详情接口能给到的信息（匿名就有）：
//   name / nameEn / roleDesc / descEn / beginning / beginningZh / example / exampleZh
//   personality / prologue / avatar / imageUrl（封面，常是动图）/ backgroundUrl
//   categoryIds / topics / authorName / score+scoreNum / usageNum / playerNum / commentNum
//   likeCount / version / createTime / firstPublicTime / lastUpdateTime / equippedBadges
// 注意：beginning 被后端截在 4000 字（VARCHAR 上限），开头可能不完整，卡里会注明。
function meimoCardUrl(id) {
  return 'https://' + meimo.host() + '/#/pages/role/detail?id=' + encodeURIComponent(id);
}

function mapMeimo(ch) {
  ch = ch || {};
  var host = meimo.host();
  var id = String(ch.id || '');
  var name = String(ch.name || ch.nameEn || '').trim() || '未命名';
  var descZh = meimo.absText(String(ch.roleDesc || '').trim());
  var publicDesc = meimo.absText(String(ch.publicDesc || '').trim());
  var descEn = meimo.absText(String(ch.descEn || '').trim());
  // prologue 是 0–5 条"作者提示/玩法说明"，不是开场白，不能当 alternate_greetings
  var prologueList = asArray(ch.prologue).map(function (x) { return String(x === null || x === undefined ? '' : x).trim(); }).filter(Boolean);
  var rawFirst = meimo.absText(String(ch.beginning || '').trim());
  var rawFirstZh = meimo.absText(String(ch.beginningZh || '').trim());
  // example / exampleZh 是两份独立文本，不是"有英文就用英文"的兜底关系
  var rawExample = meimo.absText(String(ch.example || '').trim());
  var rawExampleZh = meimo.absText(String(ch.exampleZh || '').trim());
  var rawPersona = String(ch.personality || ch.personalityZh || '').trim();
  var statusbar = String(ch.statusbar || '').trim();
  var personalityWordCount = Number(ch.personalityWordCount) || 0;

  var creator = String(ch.authorName || '').trim();
  var cats = asArray(ch.categoryIds).map(function (cid) { return meimo.catName(cid); }).filter(Boolean);
  var topics = meimo.topicsOf(ch.topics);
  var tags = uniqTags(cats.concat(topics), 12, true);
  if (!tags.length) tags = ['妹魔都'];

  // 正文图：开场白（原文 + 中文）、简介、示例里出现的全部收进来；
  // 封面（imageUrl，常是 gif）和背景图单独排在前面，图库里能直接看到。
  var cover = meimo.absUrl(ch.imageUrl || '');
  var bg = meimo.absUrl(ch.backgroundUrl || '');
  var imgs = [];
  if (cover) imgs.push({ url: cover, alt: '封面', kind: 'cover' });
  if (bg) imgs.push({ url: bg, alt: '背景', kind: 'bg' });
  imgs = uniqImages(
    imgs.concat(extractImages(descZh))
      .concat(extractImages(rawFirst))
      .concat(extractImages(rawFirstZh))
      .concat(extractImages(rawExample))
  );
  var inlineImgs = countInlineImages(rawFirst) + countInlineImages(rawFirstZh) + countInlineImages(descZh);

  // 开场白只放 beginning / beginningZh。简介不是开场白，不能用 descZh 顶替。
  var first = rawFirst || rawFirstZh;
  // 中文版是同一段开场白的翻译，不是"备用开场白"；放 alternate 会让滑动出现重复剧情
  var alternate = [];
  var firstSource = rawFirst ? 'beginning' : (rawFirstZh ? 'beginningZh' : 'none');

  // 简介：roleDesc 为主；descEn 附后；两者都空时才用 publicDesc 兜底
  var description = descZh || publicDesc || '';
  if (descEn && descEn !== descZh) description = description ? (description + '\n\n' + descEn) : descEn;

  // 两份示例都保留：英文在前、中文在后；只有一份时用它自己
  var mesExample = '';
  if (rawExample && rawExampleZh && rawExample !== rawExampleZh) {
    mesExample = '【原文示例】\n' + rawExample + '\n\n【中文示例】\n' + rawExampleZh;
  } else {
    mesExample = rawExample || rawExampleZh;
  }
  if (mesExample.indexOf('<') >= 0) mesExample = htmlToText(mesExample, true);

  var stats = [];
  if (Number(ch.scoreNum) > 0) stats.push('评分 ' + String(ch.score) + '（' + String(ch.scoreNum) + ' 人）');
  if (ch.usageNum) stats.push('开局 ' + meimo.numText(ch.usageNum) + ' 次');
  if (ch.playerNum) stats.push('玩家 ' + meimo.numText(ch.playerNum) + ' 人');
  if (ch.commentNum) stats.push('评论 ' + meimo.numText(ch.commentNum) + ' 条');
  if (ch.likeCount) stats.push('喜欢 ' + meimo.numText(ch.likeCount));

  var notes = [];
  notes.push('作者：' + (creator || '未知'));
  if (publicDesc && publicDesc !== descZh && description.indexOf(publicDesc) < 0) notes.push('公开简介：' + publicDesc);
  if (prologueList.length) {
    // 一条一行，别用 String(array) 拼成逗号串（那是典型的"内容位置错误"
    notes.push('【作者提示】\n' + prologueList.map(function (x) { return '- ' + x; }).join('\n'));
  }
  if (cats.length) notes.push('分类：' + cats.join('、'));
  if (stats.length) notes.push(stats.join(' · '));
  if (String(ch.firstPublicTime || '').trim()) notes.push('首次公开：' + String(ch.firstPublicTime));
  if (statusbar) {
    notes.push('【状态栏标签】' + statusbar + '\n（这里只有标签名；真正的状态栏模板在作者的世界书条目里，公开接口不返回）');
  }
  if (rawPersona) {
    // 人格正常拿到时什么也不写
  } else if (personalityWordCount > 0) {
    notes.push('注：原站人格设定约 ' + personalityWordCount + ' 字，但公开接口返回 personality=null（未公开），导入卡里人格为空。');
  }
  if (!first) {
    notes.push('注：该卡在原站没有公开开场白（beginning / beginningZh 都为空），first_mes 留空，没有拿简介顶替。');
  }
  if (String(rawFirst || '').length >= 3990 || String(rawFirstZh || '').length >= 3990) {
    notes.push('注：该站接口把开场白截断在 4000 字（beginning 和 beginningZh 都截），原文可能更长。');
  }
  notes.push('来源：妹魔都（' + host + '）　' + meimoCardUrl(id));

  var avatarAbs = meimo.absUrl(ch.avatar || '');
  var ext = {
    missai: {
      characterID: id,
      site: 'meimo',
      url: meimoCardUrl(id),
      avatarURL: avatarAbs,
      authorName: creator,
      images: imgs,
      imgCount: imgs.length,
      inlineImages: inlineImgs,
      cover: cover,
      host: host,
      firstMesSource: firstSource,
      descriptionIsHtml: isHtmlDocument(description),
      formatVersion: 8,
      convertedAt: localStamp(),
      converter: 'card-harbor'
    },
    // 原始统计/时间戳原样留在卡里，以后想核对/做更新检测不用再回站
    meimo: {
        id: id,
        nameEn: String(ch.nameEn || ''),
        originalAuthor: String(ch.originalAuthor || ''),
        authorID: ch.userId === undefined ? null : ch.userId,
        categoryIds: asArray(ch.categoryIds),
        categoryNames: cats,
        topics: topics,
        score: ch.score === undefined ? null : ch.score,
        scoreNum: ch.scoreNum === undefined ? null : ch.scoreNum,
        usageNum: ch.usageNum === undefined ? null : ch.usageNum,
        playerNum: ch.playerNum === undefined ? null : ch.playerNum,
        commentNum: ch.commentNum === undefined ? null : ch.commentNum,
        likeCount: ch.likeCount === undefined ? null : ch.likeCount,
        viewStatus: ch.viewStatus,
        // 以下字段原先完全丢掉：状态栏标签、公开简介、上下文预算、楼层深度
        statusbar: statusbar,
        publicDesc: publicDesc,
        pageDepth: ch.pageDepth === undefined ? null : ch.pageDepth,
        fixedTransferWordCount: ch.fixedTransferWordCount === undefined ? null : ch.fixedTransferWordCount,
        extraFlag: ch.extraFlag === undefined ? null : ch.extraFlag,
        customUsFlag: ch.customUsFlag === undefined ? null : ch.customUsFlag,
        personalityWordCount: personalityWordCount || null,
        prologue: prologueList,
        beginningTruncated: (String(rawFirst || '').length >= 3990 || String(rawFirstZh || '').length >= 3990),
        // beginningZh 常是给 AI 看的另一版（带 <jh-load>/隐藏设定），
        // 不能丢，也不能塞进 alternate_greetings 让用户滑到；原样存进扩展字段
        beginningZh: rawFirstZh,
        originType: ch.originType,
        version: ch.version,
        chatVersion: ch.chatVersion,
        createTime: ch.createTime || '',
        firstPublicTime: ch.firstPublicTime || '',
        lastUpdateTime: ch.lastUpdateTime || '',
        cover: cover,
        backgroundUrl: bg,
        badges: asArray(ch.equippedBadges).map(function (b) { return String((b && b.badgeName) || ''); }).filter(Boolean)
      }
  };

  var card = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: name,
      description: description,
      personality: rawPersona,
      scenario: '',
      first_mes: first,
      mes_example: mesExample,
      creator_notes: notes.join('\n'),
      system_prompt: '',
      post_history_instructions: '',
      alternate_greetings: alternate,
      tags: tags,
      creator: creator,
      character_version: String(ch.version === undefined || ch.version === null || ch.version === '' ? '1' : ch.version),
      extensions: ext
    }
  };

  ['description', 'first_mes', 'mes_example', 'creator_notes'].forEach(function (k) {
    var v = card.data[k];
    if (typeof v === 'string' && v) card.data[k] = injectInputShim(stDoctor(v, 8));
  });
  card.data.alternate_greetings = (card.data.alternate_greetings || []).map(function (g) {
    return typeof g === 'string' && g ? injectInputShim(stDoctor(g, 8)) : g;
  });

  return {
    card: card,
    meta: {
      name: name,
      author: creator,
      tags: tags,
      rev: String(ch.lastUpdateTime || ch.chatVersion || ch.version || ''),
      level: 'public',
      firstMesSource: firstSource,
      hasBook: false,
      bookKnown: false,   // 世界书元数据要登录才拿得到，匿名抓取时未知
      imgCount: imgs.length,
      avatarUrl: avatarAbs,
      referer: meimo.base() + '/',
      note: (!first ? '原站没有公开开场白，first_mes 留空'
        : ((String(rawFirst || '').length >= 3990 || String(rawFirstZh || '').length >= 3990) ? '开场白被服务端截断在 4000 字' : ''))
    }
  };
}

function rawLastTrimmed(s) {
  return String(s || '').trim();
}

// ------------------------------- 映射：SoulAI -----------------------------
function soulaiGreetingText(g) {
  if (!g || typeof g !== 'object') return '';
  var s = String(g.screen || '').trim();
  var m = String(g.message || '').trim();
  if (!s) return m;
  if (!m || s === m) return s;
  if (s.indexOf(m) >= 0) return s;
  if (m.indexOf(s) >= 0) return m;
  return s + '\n\n' + m;
}

function mapSoulai(d, level) {
  var base = 'https://' + String(cfg.soulaiHost || 'gre.iggyj.com');
  function absUrl(p) {
    if (!p) return '';
    var s = String(p);
    return /^https?:/i.test(s) ? s : base + '/' + s.replace(/^\/+/, '');
  }
  var gs = [];
  var gl = d.greetingList || d.greeting || [];
  if (Array.isArray(gl)) gs = gl.filter(function (x) { return x && typeof x === 'object'; });
  var first = soulaiGreetingText(gs[0]);
  var alts = gs.slice(1).map(soulaiGreetingText).filter(Boolean);

  var st = d.aiStatusMenus && typeof d.aiStatusMenus === 'object' ? d.aiStatusMenus : {};
  function stv(k) { return String(st[k] || '').trim(); }
  var statusTxt = ['initialStatus', 'statusRules', 'statusTemplate']
    .map(stv).filter(Boolean).join('\n');

  var desc = [d.aiBackground, d.aiDetailBackground]
    .map(function (x) { return typeof x === 'string' ? x.trim() : ''; })
    .filter(Boolean).join('\n\n');
  var ageGender = [String(d.aiAge || '').trim(), String(d.aiMale || '').trim()].filter(Boolean).join(' ');
  desc = appendMissing(desc, [
    ['简介', d.remark],
    ['外貌', d.aiOutward],
    ['职业', d.aiProfession],
    ['人物关系', d.aiRelation],
    ['年龄性别', ageGender],
    ['状态栏', statusTxt],
    ['其他说明', d.aiNote]
  ]);

  var ex = [];
  (Array.isArray(d.aiAnswerExample) ? d.aiAnswerExample : []).forEach(function (item) {
    if (!item || typeof item !== 'object') return;
    var u = item.userDes || '';
    var r = item.roleDes || '';
    if (u || r) ex.push('{{user}}: ' + u + '\n{{char}}: ' + r);
  });

  var tags = uniqTags(splitTagString(d.aiTags).concat(splitTagString(d.hideTags)), 12, true);
  var name = String(d.roleName || d.name || '').trim() || '未命名';
  var creator = String(d.creatorName || d.author || d.creator || '').trim();
  var wb = Array.isArray(d.aiWorldBook) ? d.aiWorldBook : [];
  var book = cfg.withBook ? buildBook(wb, name, 'SoulAI') : null;
  if (book) {
    // SoulAI 的常驻条目（状态栏/规则/开头）通常没有触发词，源数据里 constant 又是 0。
    // 这种条目在酒馆里既无 keys 又非常量，等于永远不生效，因此这里补成常驻。
    book.entries.forEach(function (e) {
      if (!e.keys.length && e.content) e.constant = true;
    });
  }

  var notes = String(d.publishRemark || '').trim();
  if (level === 'anon') {
    notes = (notes ? notes + '\n\n' : '') + '（本卡由 SoulAI 匿名接口获取：没有世界观、世界书与示例对话；在设置里填 token 后重新导入可获得完整字段）';
  }
  if (!first) {
    notes = (notes ? notes + '\n\n' : '') + '（源数据没有开场白，first_mes 已留空；没有拿简介顶替，避免和正文里的「简介」重复。）';
  }

  var ext = {
    soulai: {
      id: d.id,
      url: base + '/roledetail/' + d.id,
      detailLevel: level,
      avatarURL: absUrl(d.roleIcon),
      gallery: String(d.roleBgIcon || '').split(',').map(function (x) { return absUrl(x.trim()); }).filter(Boolean),
      greetingMedia: gs.map(function (g) {
        return { image: absUrl(g.greeting_image), video: g.greeting_video || '' };
      }),
      outward: d.aiOutward || '',
      profession: d.aiProfession || '',
      relation: d.aiRelation || '',
      age: d.aiAge || '',
      male: d.aiMale || '',
      statusMenus: Object.keys(st).length ? st : null,
      timbreFileName: d.timbreFileName || '',
      reviewRemark: d.reviewRemark || '',
      chatMode: d.chatMode || '',
      relatedVideos: d.relatedVideos || null,
      noGreeting: !first,
      likes: d.likes,
      tokenTimes: d.tokenTimes,
      chatTotalCount: d.chatTotalCount,
      language: d.language,
      roleType: d.roleType,
      createTime: d.createTime,
      updateTime: d.updateTime,
      remark: d.remark || '',
      convertedBy: 'card-harbor ' + VERSION
    }
  };

  var card = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: name,
      description: desc || String(d.remark || '').trim(),
      personality: String(d.aiPersonality || '').trim(),
      scenario: stv('initialStatus'),
      // 源脚本 to_ccv2() 在 greetingList 为空时就是空 first_mes；
      // 之前拿 remark（简介）顶替，会和 description 里的「简介」段落重复。
      first_mes: first,
      mes_example: ex.join('\n\n'),
      creator_notes: notes,
      system_prompt: String(d.aiOtherInstructions || '').trim(),
      post_history_instructions: String(d.aiNote || '').trim(),
      alternate_greetings: alts,
      character_book: book || undefined,
      tags: tags,
      creator: creator,
      character_version: '1',
      extensions: ext
    }
  };
  if (!book) delete card.data.character_book;

  return {
    card: card,
    meta: {
      name: name,
      author: creator,
      tags: tags,
      rev: String(d.updateTime || ''),
      level: level,
      panelFenced: false,
      hasBook: !!book,
      avatarUrl: absUrl(d.roleIcon),
      referer: base + '/',
      note: level === 'anon' ? '匿名字段' : (!first ? '无开场白' : '')
    }
  };
}

// ------------------------------- 映射：Chub.ai -------------------------------
// Chub 的 definition 是拉平的对象（first_message / example_dialogs / embedded_lorebook…），
// 字段名和酒馆 V2 不一样，这里逐项对回去；内容原样保留，不做任何裁剪或过滤。
function chubEntryBehavior(ex) {
  var out = {};
  if (ex.excludeRecursion !== undefined) out.exclude_recursion = !!ex.excludeRecursion;
  if (ex.prevent_recursion !== undefined) out.prevent_recursion = !!ex.prevent_recursion;
  if (ex.useProbability !== undefined) out.useProbability = !!ex.useProbability;
  if (ex.weight !== undefined) out.weight = ex.weight;
  if (ex.group_weight !== undefined) out.group_weight = ex.group_weight;
  if (ex.role !== undefined) out.role = ex.role;
  if (ex.group !== undefined) out.group = ex.group;
  if (ex.vectorized !== undefined) out.vectorized = !!ex.vectorized;
  if (ex.displayIndex !== undefined) out.display_index = ex.displayIndex;
  if (ex.addMemo !== undefined) out.addMemo = !!ex.addMemo;
  if (ex.characterFilter !== undefined) out.character_filter = ex.characterFilter;
  return out;
}

function chubRelatedLorebooks(v) {
  if (!Array.isArray(v)) return [];
  return v.map(function (x) {
    if (x && typeof x === 'object') {
      return {
        id: x.id || x.lorebook_id || null,
        name: String(x.name || x.title || '').trim(),
        fullPath: String(x.fullPath || x.full_path || '').trim()
      };
    }
    return { id: x, name: String(x || ''), fullPath: '' };
  }).filter(function (x) { return x.id !== null || x.name || x.fullPath; });
}

function chubBookEntries(entries) {
  return (entries || []).map(function (e) {
    if (!e || typeof e !== 'object') return null;
    var ex = (e.extensions && typeof e.extensions === 'object') ? e.extensions : {};
    return {
      keys: e.keys,
      secondaryKeys: e.secondary_keys,
      comment: e.comment || e.name || '',
      content: e.content || '',
      constant: !!e.constant,
      selective: !!e.selective,
      insertionOrder: typeof e.insertion_order === 'number' ? e.insertion_order
        : (typeof e.priority === 'number' ? e.priority : 100),
      enabled: e.enabled !== false,
      position: e.position,
      caseSensitive: !!e.case_sensitive,
      selectiveLogic: typeof e.selectiveLogic === 'number' ? e.selectiveLogic : ex.selectiveLogic,
      depth: typeof ex.depth === 'number' ? ex.depth : undefined,
      probability: e.probability,
      entryID: e.id,
      useRegex: (e.use_regex !== undefined ? !!e.use_regex : (ex.use_regex !== undefined ? !!ex.use_regex : undefined)),
      // Chub 条目自己的行为字段（递归、权重、分组、向量化等），
      // 原来只迁了 depth/probability，导入后会退回酒馆默认值。
      extraExtensions: chubEntryBehavior(ex)
    };
  }).filter(Boolean);
}

function mapChub(node) {
  var def = node.definition || {};
  var fullPath = String(node.fullPath || '');
  var creator = fullPath.split('/')[0] || '';
  var name = String(def.name || node.name || '').trim() || '未命名';

  // Chub 的 description 本身就是卡内 HTML（面板、配图、样式），酒馆也会渲染 HTML，
  // 不能像蜜丝整页那样转纯文本，否则图片和排版会全部丢失。
  var desc = String(def.description || '').trim();
  var first = String(def.first_message || '').trim();
  var altRaw = Array.isArray(def.alternate_greetings) ? def.alternate_greetings : [];
  var alts = altRaw.map(function (g) { return String(g || '').trim(); }).filter(Boolean);
  var mesRaw = def.example_dialogs;
  var mes = Array.isArray(mesRaw)
    ? mesRaw.map(function (x) { return String(x || '').trim(); }).filter(Boolean).join('\n\n')
    : String(mesRaw || '').trim();

  var topics = Array.isArray(node.topics) ? node.topics : [];
  var tags = uniqTags(topics.map(function (t) { return String(t || ''); }), 9999, true);
  var relatedLore = chubRelatedLorebooks(
    node.related_lorebooks || def.related_lorebooks || node.relatedLorebooks ||
    (def.extensions && def.extensions.related_lorebooks)
  );

  var lb = def.embedded_lorebook;
  var book = null;
  if (cfg.withBook && lb && Array.isArray(lb.entries) && lb.entries.length) {
    book = buildBook(chubBookEntries(lb.entries), name, 'Chub.ai');
    if (book) {
      if (lb.name) book.name = String(lb.name).trim();
      if (lb.description) book.description = String(lb.description).trim();
    }
  }

  var warnings = [];
  if (relatedLore.length) {
    warnings.push('关联世界书 ' + relatedLore.length + ' 本未导入');
  }

  var ext = {
    chub: {
      fullPath: fullPath,
      url: 'https://chub.ai/characters/' + fullPath,
      id: node.id,
      // 站点上的展示标题（project_name / name）和卡名分开存：
      // 卡名仍用 definition.name，避免把 {{char}} 改成站点标题。
      title: String(node.name || '').trim(),
      projectName: String(def.project_name || '').trim(),
      avatarURL: node.avatar_url || '',
      cardPngUrl: node.max_res_url || '',
      tagline: node.tagline || '',
      starCount: node.starCount,
      nChats: node.nChats,
      nTokens: node.nTokens,
      createdAt: node.createdAt || '',
      lastActivityAt: node.lastActivityAt || '',
      topics: topics,
      nsfwImage: !!node.nsfw_image,
      voice: def.voice || '',
      voiceId: def.voice_id || '',
      boundPreset: def.bound_preset || '',
      hasGallery: !!node.hasGallery,
      gallery: node.gallery || null,
      relatedLorebooks: relatedLore,
      relatedCharacters: node.related_characters || null,
      relatedPrompts: node.related_prompts || null,
      sourceExtensions: def.extensions || null,
      convertedBy: 'card-harbor ' + VERSION
    }
  };
  // Chub 的 depth_prompt 扩展和酒馆是同名的，直接搬过去
  if (def.extensions && def.extensions.depth_prompt) {
    ext.depth_prompt = def.extensions.depth_prompt;
  }

  var card = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: name,
      description: desc,
      personality: String(def.personality || def.tavern_personality || '').trim(),
      scenario: String(def.scenario || '').trim(),
      // 没有 first_message 时不能拿整段 description 顶替开场白，否则开场白会重复整份设定。
      first_mes: first,
      mes_example: mes,
      creator_notes: String(node.tagline || '').trim(),
      system_prompt: String(def.system_prompt || '').trim(),
      post_history_instructions: String(def.post_history_instructions || '').trim(),
      alternate_greetings: alts,
      character_book: book || undefined,
      tags: tags,
      creator: creator,
      character_version: '1',
      extensions: ext
    }
  };
  if (!book) delete card.data.character_book;

  return {
    card: card,
    meta: {
      name: name,
      author: creator,
      tags: tags,
      rev: String(node.lastActivityAt || ''),
      level: 'public',
      panelFenced: false,
      hasBook: !!book,
      avatarUrl: node.avatar_url || '',
      referer: 'https://chub.ai/',
      warnings: warnings,
      note: warnings.length ? warnings[0] : ''
    }
  };
}

// ------------------------------- 映射：RisuRealm ----------------------------
// RisuRealm 下回来的就是标准 V2 卡，字段不需要「翻译」，所以这一层只做四件事：
//   · 原样保留 card.data.extensions（Risu 的 depth_prompt / regex 等都挂在这里）
//   · character_book 走和 Chub 同一条转换（两边都是 V2 条目结构）
//   · 头像用 png-v2：它返回的就是整张卡（带 chara/ccv3 块的 PNG），当头像正合适
//   · 把来源信息塞进 extensions.risu，更新检测和「打开原站」都靠它
// RisuRealm 的正文插图不是 URL，而是**素材名**：
//   <img src="nishino_sfw_school_curious">   /   <img cmd="hayase_school_uniform_smirk">
// 真身写在 data.assets 里：{ name:'nishino_sfw_school_curious', uri:'risustored:<hash>', ext:'png' }
// 对应 https://sv.risuai.xyz/resource/<hash>。
// 酒馆不认素材名，会当相对路径去请求 → 整篇都是破图，这就是「导进去不能用」的主因之一。
var RISU_ASSET_HOST = 'https://sv.risuai.xyz/resource/';

function risuAssetMap(src) {
  var map = {};
  var arr = (src && Array.isArray(src.assets)) ? src.assets : [];
  arr.forEach(function (a) {
    if (!a || typeof a !== 'object') return;
    var nm = String(a.name || '').trim();
    if (!nm) return;
    var uri = String(a.uri || '').trim();
    var m = uri.match(/^risu(?:stored|asset):([0-9a-fA-F]+)$/);
    if (m) map[nm] = RISU_ASSET_HOST + m[1];
    else if (/^https?:\/\//i.test(uri)) map[nm] = uri;
  });
  return map;
}

// 把 <img> 换成酒馆能直接显示的直链；素材名对不上的（作者删了素材 / ccdefault:）整段去掉，
// 免得正文里留一排破图。其它属性（class/style/宽高/alt）保留。
function risuFixImages(text, map, stats) {
  if (typeof text !== 'string' || !text) return text;
  if (text.indexOf('<img') < 0 && text.indexOf('<IMG') < 0) return text;
  return text.replace(/<img\b[^>]*>/gi, function (tag) {
    var raw = tagAttr(tag, 'src') || tagAttr(tag, 'cmd') || '';
    var url = map[raw] || '';
    if (!url) {
      if (/^risu(?:stored|asset):/i.test(raw)) {
        var h = raw.replace(/^risu(?:stored|asset):/i, '');
        if (/^[0-9a-fA-F]+$/.test(h)) url = RISU_ASSET_HOST + h;
      } else if (/^https?:\/\//i.test(raw)) {
        url = raw;
      }
    }
    if (!url) { if (stats) stats.dropped++; return ''; }
    if (stats) stats.fixed++;
    var keep = '';
    ['class', 'style', 'width', 'height', 'alt'].forEach(function (k) {
      var v = tagAttr(tag, k);
      if (v) keep += ' ' + k + '="' + v.replace(/"/g, '&quot;') + '"';
    });
    return '<img src="' + url + '"' + keep + '>';
  });
}

// 卡里当作头像用的素材：优先 type=icon，其次名字是 icon/main 的
function risuIconUrl(src, map) {
  var arr = (src && Array.isArray(src.assets)) ? src.assets : [];
  var pick = null;
  for (var i = 0; i < arr.length; i++) {
    var a = arr[i];
    if (!a || typeof a !== 'object') continue;
    var nm = String(a.name || '').trim();
    var url = map[nm] || '';
    if (!url) continue;
    if (String(a.type || '') === 'icon') return url;
    if (!pick && /^(icon|main|avatar)$/i.test(nm)) pick = url;
  }
  return pick || '';
}

function mapRisu(raw, item) {
  var src = (raw && raw.data && typeof raw.data === 'object') ? raw.data : (raw || {});
  var id = String((item && item.id) || '').trim();
  var name = String(src.name || '').trim() || '未命名';
  var imgStats = { fixed: 0, dropped: 0 };
  var assetMap = risuAssetMap(src);
  function fixText(t) { return risuFixImages(t, assetMap, imgStats); }
  var desc = fixText(String(src.description || '').trim());
  var first = fixText(String(src.first_mes || '').trim());
  var altsRaw = Array.isArray(src.alternate_greetings) ? src.alternate_greetings : [];
  var alts = altsRaw.map(function (g) { return fixText(String(g || '').trim()); }).filter(Boolean);
  var mesRaw = src.mes_example;
  var mes = Array.isArray(mesRaw)
    ? mesRaw.map(function (x) { return fixText(String(x || '').trim()); }).filter(Boolean).join('\n\n')
    : fixText(String(mesRaw || '').trim());
  var notes = fixText(String(src.creator_notes || '').trim());
  var sysPrompt = fixText(String(src.system_prompt || '').trim());
  var postHist = fixText(String(src.post_history_instructions || '').trim());
  var tags = uniqTags((Array.isArray(src.tags) ? src.tags : []).map(function (t) {
    return String(t && typeof t === 'object' ? (t.name || t.title || t.tag || '') : (t || ''));
  }), 9999, true);

  var book = null;
  var cb = src.character_book;
  if (cfg.withBook && cb && Array.isArray(cb.entries) && cb.entries.length) {
    // 世界书条目正文里同样会用素材名放图（CG 卡尤其多），一起换成直链
    var fixedEntries = cb.entries.map(function (e) {
      if (!e || typeof e !== 'object') return e;
      var c = {};
      Object.keys(e).forEach(function (k) { c[k] = e[k]; });
      c.content = fixText(typeof e.content === 'string' ? e.content : String(e.content || ''));
      return c;
    });
    book = buildBook(chubBookEntries(fixedEntries), name, 'RisuRealm');
    if (book) {
      if (cb.name) book.name = String(cb.name).trim();
      if (cb.description) book.description = String(cb.description).trim();
    }
  }

  var warnings = [];
  // 主开场白空着、只有备用开场白的卡（Risu 上不少）：酒馆进去是一片空白，
  // 看着就是「导入了个空卡」。这里把第一条备用开场白顶上来当主开场白。
  if (!first && alts.length) {
    first = alts.shift();
    warnings.push('原卡没有主开场白，已用第一条备用开场白顶上');
  }
  if (!desc && !first) warnings.push('卡里既没有正文也没有开场白');
  if (cb && (!cfg.withBook || !book)) warnings.push('世界书未导入（开关关闭或条目为空）');
  if (imgStats.fixed) warnings.push('卡内 ' + imgStats.fixed + ' 张插图已转成可显示的直链');
  if (imgStats.dropped) warnings.push(imgStats.dropped + ' 张插图找不到素材，已去掉占位');

  // 先搬原 extensions，再挂自己的：不能反过来，否则会把 Risu 的字段盖掉
  var ext = {};
  if (src.extensions && typeof src.extensions === 'object') {
    Object.keys(src.extensions).forEach(function (k) {
      if (k !== 'cardharbor') ext[k] = src.extensions[k];
    });
  }
  ext.risu = {
    id: id,
    url: 'https://' + risu.host() + '/character/' + encodeURIComponent(id),
    pngUrl: id ? risu.pngUrl(id) : '',
    jsonUrl: id ? risu.api('json-v3', id) : '',
    characterVersion: String(src.character_version || ''),
    creator: String(src.creator || ''),
    assets: (Array.isArray(src.assets) ? src.assets.length : 0),
    convertedBy: 'card-harbor ' + VERSION
  };

  var iconUrl = risuIconUrl(src, assetMap);
  var coverUrl = String((item && item.cover) || '');
  // 有些卡（只有 V3 的）根本没有可下载的整卡 PNG，头像得退回素材里的 icon / 列表封面
  var avatarFallbacks = [];
  if (iconUrl) avatarFallbacks.push(iconUrl);
  if (coverUrl && coverUrl !== iconUrl) avatarFallbacks.push(coverUrl);

  var card = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: name,
      description: desc,
      personality: String(src.personality || '').trim(),
      scenario: String(src.scenario || '').trim(),
      first_mes: first,
      mes_example: mes,
      creator_notes: notes,
      system_prompt: sysPrompt,
      post_history_instructions: postHist,
      alternate_greetings: alts,
      character_book: book || undefined,
      tags: tags,
      creator: String(src.creator || '').trim(),
      character_version: String(src.character_version || '1'),
      extensions: ext
    }
  };
  if (!book) delete card.data.character_book;
  // data.assets 是 Risu 自己的素材清单（几百条、带 risustored 伪协议），
  // 酒馆既不用也存不下；素材已经换成直链写进正文，这里不再带走。
  try { delete card.data.assets; } catch (eDa) { /* ignore */ }

  return {
    card: card,
    meta: {
      name: name,
      author: String(src.creator || ''),
      tags: tags,
      rev: String(src.character_version || ''),
      level: 'public',
      panelFenced: false,
      hasBook: !!book,
      avatarUrl: id ? risu.pngUrl(id) : '',
      avatarFallbacks: avatarFallbacks,
      referer: 'https://' + risu.host() + '/',
      warnings: warnings,
      note: warnings.length ? warnings[0] : ''
    }
  };
}

// 面板要不要包围栏（带 <script> 的才包，动态注入到 description 之外不影响）
function applyPanelFence(card, meta) {
  if (!card || !card.data) return card;
  // 蜜丝卡在 mapMissai 里已经按原脚本口径围栏（只包带 <script> 的面板），这里不再二次处理
  if (meta && meta.panelFenceDone) return card;
  function fenceText(t) {
    if (typeof t !== 'string' || !t.trim()) return t;
    if (!shouldFencePanel(t)) return t;
    if (/^\s*```html/i.test(t)) return t;
    return frontendFence(t);
  }
  card.data.first_mes = fenceText(card.data.first_mes);
  card.data.alternate_greetings = (card.data.alternate_greetings || []).map(fenceText);
  if (card.data.extensions && card.data.extensions.missai) {
    // 面板可能落在 first_mes，也可能落在某个备用开场白里，两处都算
    var any = shouldFencePanel(String(card.data.first_mes || ''));
    if (!any) {
      (card.data.alternate_greetings || []).forEach(function (g) {
        if (shouldFencePanel(String(g || ''))) any = true;
      });
    }
    card.data.extensions.missai.panelFenced = any;
    if (card.data.extensions.meimo) card.data.extensions.meimo.panelFenced = any;
  }
  return card;
}

// ------------------------------- 头像 -------------------------------------
function sniffPng(buf) {
  if (!buf || buf.byteLength < 8) return false;
  var b = new Uint8Array(buf, 0, 8);
  return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
}

// APNG 也是 PNG 头，但有些宿主/上传接口只接受普通单帧 PNG；
// 动图头像先转成第一帧静态 PNG，避免“能读出图但建卡后被默认头像占位”。
function isAnimatedPng(buf) {
  if (!sniffPng(buf)) return false;
  var bytes = new Uint8Array(buf);
  var p = 8;
  while (p + 8 <= bytes.length) {
    var len = (bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3];
    var type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    if (type === 'acTL') return true;
    if (type === 'IEND') break;
    p += 12 + len;
  }
  return false;
}

function dataUrlToBlob(dataUrl) {
  var s = String(dataUrl || '');
  var comma = s.indexOf(',');
  if (comma < 0) return null;
  try {
    var bytes = base64Bytes(s.slice(comma + 1));
    return bufToBlob(bytes, 'image/png');
  } catch (e) { return null; }
}

function canvasToPngBlob(canvas) {
  return new Promise(function (resolve) {
    var done = false;
    function finish(blob) {
      if (done) return;
      done = true;
      resolve(blob || null);
    }
    try {
      if (typeof canvas.toBlob === 'function') {
        var timer = setTimeout(function () {
          try { finish(dataUrlToBlob(canvas.toDataURL('image/png'))); } catch (e) { finish(null); }
        }, 1200);
        canvas.toBlob(function (b) {
          clearTimeout(timer);
          if (b) return finish(b);
          try { finish(dataUrlToBlob(canvas.toDataURL('image/png'))); } catch (e) { finish(null); }
        }, 'image/png');
        return;
      }
      finish(dataUrlToBlob(canvas.toDataURL('image/png')));
    } catch (e) { finish(null); }
  });
}

function canvasToPngBlobSync(canvas) {
  try {
    var dataUrl = canvas.toDataURL('image/png');
    return dataUrlToBlob(dataUrl);
  } catch (e) {
    return null;
  }
}

// 逐帧编码是同步 CPU 活，连续几十帧会把 WebView 主线程占死：
// 界面转圈不动、宿主以为请求卡住、用户以为没反应又点一次 → 同一张卡导入两遍。
// 每编几帧让出一次主线程，UI 能刷新，宿主也不会判超时。
function yieldToUi() {
  return new Promise(function (r) { setTimeout(r, 0); });
}

function loadImageElement(blob) {
  return new Promise(function (resolve, reject) {
    var url = URL.createObjectURL(blob);
    var img = new Image();
    img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('图片解码失败')); };
    img.src = url;
  });
}

async function toPngBlob(buf, maxSide) {
  var bytes = buf instanceof Blob ? await buf.arrayBuffer() : buf;
  var srcMime = imageMime(bytes) || 'image/png';
  var blob = buf instanceof Blob ? buf : bufToBlob(bytes, srcMime);
  // 普通 PNG 且体积不大时直接原样上传；APNG 要转第一帧。
  if (sniffPng(bytes) && !isAnimatedPng(bytes) && blob.size < 1200 * 1024) return blob;
  var limit = maxSide || cfg.avatarMax || 1024;
  try {
    var img = null;
    if (typeof createImageBitmap === 'function') {
      try { img = await createImageBitmap(blob); } catch (e) { img = null; }
    }
    if (!img) img = await loadImageElement(blob);
    var w = img.width || img.naturalWidth;
    var h = img.height || img.naturalHeight;
    if (!w || !h) throw new Error('尺寸未知');
    var scale = Math.min(1, limit / Math.max(w, h));
    var cw = Math.max(1, Math.round(w * scale));
    var chh = Math.max(1, Math.round(h * scale));
    var canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = chh;
    var ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('没有 canvas');
    ctx.drawImage(img, 0, 0, cw, chh);
    var out = await canvasToPngBlob(canvas);
    if (out) return out;
  } catch (e) {
    warn('头像转 PNG 失败', e);
  }
  // 普通 PNG 即使体积超过阈值，也仍然是合法 PNG，可以原样上传；
  // 只有 GIF / 动 WebP / APNG / AVIF 不能冒充 PNG。
  if (sniffPng(bytes) && !isAnimatedPng(bytes)) return blob;
  // 不再把 GIF/WebP 原样当 PNG 返回：那会让建卡接口或 PNG 兜底把它当无效图，
  // 最后变成酒馆默认头像。
  return null;
}

function pngChunksOf(buf) {
  var bytes = new Uint8Array(buf);
  var out = [];
  var p = 8;
  if (bytes.length < 8 || !sniffPng(bytes)) return out;
  while (p + 8 <= bytes.length) {
    var len = (bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3];
    var type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    var dataEnd = p + 8 + len;
    if (dataEnd + 4 > bytes.length) break;
    out.push({ type: type, data: bytes.subarray(p + 8, dataEnd) });
    p = dataEnd + 4;
    if (type === 'IEND') break;
  }
  return out;
}

function buildApng(frames, width, height, repeat) {
  if (!frames || !frames.length) return null;
  var sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  var ihdr = frames[0].ihdr;
  if (!ihdr || ihdr.length !== 13) return null;
  var acTL = new Uint8Array(8);
  var acDv = new DataView(acTL.buffer);
  acDv.setUint32(0, frames.length);
  var plays = isFinite(repeat) ? Math.max(0, Math.min(65535, Math.round(repeat))) : 0;
  acDv.setUint32(4, plays);
  var out = [sig, makeChunk('IHDR', ihdr), makeChunk('acTL', acTL)];
  var seq = 0;
  for (var i = 0; i < frames.length; i++) {
    var f = frames[i];
    var fc = new Uint8Array(26);
    var dv = new DataView(fc.buffer);
    dv.setUint32(0, seq++);
    dv.setUint32(4, width);
    dv.setUint32(8, height);
    dv.setUint32(12, 0);
    dv.setUint32(16, 0);
    var delay = Math.max(1, Math.min(65535, Math.round((f.delay || 100) / 10) * 10));
    dv.setUint16(20, delay);
    dv.setUint16(22, 1000);
    fc[24] = 0; // dispose_op: none
    fc[25] = 0; // blend_op: source
    out.push(makeChunk('fcTL', fc));
    if (i === 0) {
      for (var j = 0; j < f.idats.length; j++) out.push(makeChunk('IDAT', f.idats[j]));
    } else {
      for (var k = 0; k < f.idats.length; k++) {
        var fd = new Uint8Array(4 + f.idats[k].length);
        new DataView(fd.buffer).setUint32(0, seq++);
        fd.set(f.idats[k], 4);
        out.push(makeChunk('fdAT', fd));
      }
    }
  }
  out.push(makeChunk('IEND', new Uint8Array(0)));
  var total = 0;
  out.forEach(function (part) { total += part.length; });
  var merged = new Uint8Array(total);
  var at = 0;
  out.forEach(function (part) { merged.set(part, at); at += part.length; });
  return new Blob([merged], { type: 'image/png' });
}

async function encodeApngFromAnimation(buf, maxSide) {
  if (typeof ImageDecoder !== 'function') return null;
  var bytes = buf instanceof Blob ? await buf.arrayBuffer() : buf;
  var mime = imageMime(bytes);
  if (!mime) return null;
  if (isAnimatedPng(bytes)) return bufToBlob(bytes, 'image/png');
  if (mime !== 'image/gif' && mime !== 'image/webp' && mime !== 'image/avif') return null;
  var decoder = null;
  try {
    decoder = new ImageDecoder({ data: bytes, type: mime, preferAnimation: true });
    await decoder.tracks.ready;
    var track = decoder.tracks.selectedTrack;
    if (!track || !track.frameCount || track.frameCount < 2 || !isFinite(track.frameCount)) return null;
    var total = track.frameCount;
    try { console.error('[CHDBG] apng src mime=' + mime + ' frames=' + total + ' bytes=' + bytes.byteLength); } catch (ed1) { /* debug */ }
    var first = await decoder.decode({ frameIndex: 0 });
    var fw = first.image.displayWidth || first.image.codedWidth;
    var fh = first.image.displayHeight || first.image.codedHeight;
    if (!fw || !fh) { first.image.close(); return null; }
    // 帧多的时候抽帧，别在手机上把内存和时间耗光（总时长靠 delay 累加补回去）。
    // 手机端逐帧解码 + canvas 编码极慢：一张 4MB 的 GIF 逐帧转 PNG 能拖到几分钟。
    // 拖太久会出两个后果——(1) 宿主/前端超时，先落一张单帧卡；(2) 编码终于成功后又落一张
    // 动图卡，两张同名卡共存。把抽帧上限压到 40 帧、边长压到 512，编码时间就降到几秒级。
    var APNG_MAX_FRAMES = 40;
    var APNG_MAX_SIDE = 512;
    var step = total > APNG_MAX_FRAMES ? Math.ceil(total / APNG_MAX_FRAMES) : 1;
    var limit = Math.min(maxSide || cfg.avatarMax || 1024, APNG_MAX_SIDE);
    var scale = Math.min(1, limit / Math.max(fw, fh));
    var width = Math.max(1, Math.round(fw * scale));
    var height = Math.max(1, Math.round(fh * scale));
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    var ctx = canvas.getContext('2d');
    if (!ctx) { first.image.close(); return null; }
    var frames = [];
    var repeat = track.repetitionCount;
    for (var i = 0; i < total; i += step) {
      var frame = i === 0 ? first : await decoder.decode({ frameIndex: i });
      var image = frame.image;
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(image, 0, 0, width, height);
      var us = image.duration || 100000;
      image.close();
      var pngBlob = canvasToPngBlobSync(canvas);
      if (!pngBlob) return null;
      var pngBytes = await pngBlob.arrayBuffer();
      var chunks = pngChunksOf(pngBytes);
      var ihdr = null;
      var idats = [];
      chunks.forEach(function (c) {
        if (c.type === 'IHDR') ihdr = c.data;
        else if (c.type === 'IDAT') idats.push(c.data);
      });
      if (!ihdr || !idats.length) return null;
      var delayMs = Math.max(10, Math.round(us / 1000)) * step;
      frames.push({ ihdr: ihdr, idats: idats, delay: delayMs });
      if (frames.length % 4 === 0) await yieldToUi();
    }
    if (!frames.length) return null;
    return buildApng(frames, width, height, repeat);
  } catch (e) {
    warn('头像动图转 APNG 失败', e);
    return null;
  } finally {
    try { if (decoder) decoder.close(); } catch (e2) { /* ignore */ }
  }
}

async function toAnimatedPngBlob(buf, maxSide) {
  try {
    return await encodeApngFromAnimation(buf, maxSide);
  } catch (e) {
    warn('头像动图预编码失败', e);
    return null;
  }
}

// ---------------------------- 图片字节（带回退） ---------------------------
// 背景：卡图主机（store.story6688.com）会对「服务器/脚本发起」的取图请求返回
// Cloudflare 验证页（HTML），于是旧逻辑把 HTML 当成图片存进酒馆，头像变黑块。
// 处理：先验字节头，不是图片就走公共图片代理（wsrv.nl，带 CORS 头、可缩放转码）。
var IMG_PROXY = 'https://wsrv.nl/?url=';

function imageMime(buf) {
  if (!buf || buf.byteLength < 12) return '';
  var b = new Uint8Array(buf, 0, 12);
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  if (b[0] === 0x42 && b[1] === 0x4D) return 'image/bmp';
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70 &&
      b[8] === 0x61 && b[9] === 0x76 && b[10] === 0x69 &&
      (b[11] === 0x66 || b[11] === 0x73)) return 'image/avif';
  return '';
}

function proxyImageUrl(url, w, output) {
  if (!url) return '';
  return IMG_PROXY + encodeURIComponent(url) + '&w=' + (w || 512) + '&output=' + (output || 'webp') + '&n=-1';
}

async function getImageBytes(url, maxSide, headers, output) {
  var buf = null;
  try { buf = await getBinary(url, headers || { 'Accept': 'image/*,*/*' }); } catch (e) { buf = null; }
  if (buf && imageMime(buf)) return buf;
  // 代理只接受原图 URL，不能把站点的 Referer 一起带过去。
  try {
    var buf2 = await getBinary(proxyImageUrl(url, maxSide || 1024, output), { 'Accept': 'image/*,*/*' });
    if (buf2 && imageMime(buf2)) return buf2;
  } catch (e2) { /* ignore */ }
  return null;
}

async function blobIsStaticPng(blob) {
  if (!blob) return false;
  try {
    var bytes = await blob.arrayBuffer();
    return sniffPng(bytes) && !isAnimatedPng(bytes);
  } catch (e) { return false; }
}

async function ensureAvatarPng(blob) {
  if (!blob) return null;
  if (await blobIsStaticPng(blob)) return blob;
  try {
    var png = await toPngBlob(await blob.arrayBuffer(), cfg.avatarMax);
    if (png && await blobIsStaticPng(png)) return png;
  } catch (e) { /* ignore */ }
  return null;
}

// 站点头像（尤其动图）拿不到 / 解不出来的时候，不能让宿主「建一张没有头像的卡」：
// 没头像的卡在原生列表里是一格空白，聊天窗也认不到，看着就像导入失败。
// 这里用卡名现场画一张 512×512 的 PNG（首字 + 由名字散列出的渐变底色），
// 保证 avatar 字段永远有真 PNG 可传。
var PLACEHOLDER_AVATAR_CACHE = {};
async function makePlaceholderAvatar(name) {
  var label = String(name || '').trim();
  var initial = label ? label.charAt(0) : '?';
  var key = initial + '|' + label;
  if (PLACEHOLDER_AVATAR_CACHE[key]) return PLACEHOLDER_AVATAR_CACHE[key];
  try {
    var size = 512;
    var canvas = document.createElement('canvas');
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    canvas.width = size;
    canvas.height = size;
    var ctx = canvas.getContext('2d');
    if (!ctx) return null;
    var h = 0;
    try { h = parseInt(hash32(label || initial), 16) || 0; } catch (eH) { h = 0; }
    var hue = h % 360;
    var g = ctx.createLinearGradient(0, 0, size, size);
    g.addColorStop(0, 'hsl(' + hue + ', 44%, 36%)');
    g.addColorStop(1, 'hsl(' + ((hue + 46) % 360) + ', 48%, 20%)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = 'rgba(255, 255, 255, .94)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '600 ' + Math.round(size * 0.42) + 'px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.fillText(initial, size / 2, size * 0.53);
    var blob = await canvasToPngBlob(canvas);
    if (blob && await blobIsStaticPng(blob)) {
      PLACEHOLDER_AVATAR_CACHE[key] = blob;
      return blob;
    }
  } catch (e) { /* ignore */ }
  return null;
}

// 列表封面小图：站点原图动辄 70~250KB，一页 50 张就是 5MB+，手机端又慢又卡。
// 默认走图片代理要 320px 的 webp（约 18KB/张），代理挂了再回退原图。
function coverThumbUrl(url, w) {
  if (!url) return '';
  if (cfg && cfg.thumbProxy === false) return url;
  if (/^data:/i.test(url)) return url;
  return proxyImageUrl(url, w || 320);
}

// 图片进视口附近才真正发请求（IntersectionObserver），避免一次开 50~200 个图片请求
function lazyCover(img, fullUrl) {
  var thumb = coverThumbUrl(fullUrl, 320);
  img.dataset.full = fullUrl;
  img.setAttribute('decoding', 'async');
  img.loading = 'lazy';
  function start() {
    img.setAttribute('data-stage', thumb === fullUrl ? 'full' : 'thumb');
    img.src = thumb;
    img.onerror = function () {
      if (img.getAttribute('data-stage') === 'thumb' && img.dataset.full) {
        img.setAttribute('data-stage', 'full');
        img.src = img.dataset.full;
        return;
      }
      img.style.display = 'none';
    };
  }
  if (typeof IntersectionObserver !== 'function') { start(); return; }
  var io = new IntersectionObserver(function (entries) {
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].isIntersecting) { io.disconnect(); start(); return; }
    }
  }, { rootMargin: '260px' });
  io.observe(img);
}

// 同一张头像在一次会话里往往会被编码多次（导入失败重试、更新重建、批量补导）。
// APNG 编码一次就要好几秒，把结果按 URL 缓存住，重试时直接复用，不再重算。
var APNG_CACHE = {};

// 逐帧解码+编码是纯 CPU 活：批量导入默认 3 路并发，3 张动图一起编会把手机拖到内存紧张、
// 编码失败、退化成单帧卡。这里把 APNG 编码串成一条队，一张编完再编下一张。
var APNG_LOCK = Promise.resolve();
function withApngLock(fn) {
  var next = APNG_LOCK.then(fn, fn);
  APNG_LOCK = next.then(function () {}, function () {});
  return next;
}

async function fetchAvatar(url, referer) {
  if (!url) return null;
  var headers = { 'Accept': 'image/*,*/*' };
  if (referer) headers.Referer = referer;
  var buf = await getImageBytes(url, cfg.avatarMax, headers);
  var blob = null;
  var animated = null;
  if (buf) {
    try { blob = await toPngBlob(buf, cfg.avatarMax); } catch (e) { blob = null; }
    var cacheKey = String(url);
    var hit = APNG_CACHE[cacheKey];
    if (hit && (Date.now() - hit.at) < 30 * 60 * 1000) {
      animated = hit.blob;
    } else {
      try {
        animated = await withApngLock(function () { return toAnimatedPngBlob(buf, cfg.avatarMax); });
      } catch (e2) { animated = null; }
      APNG_CACHE[cacheKey] = { at: Date.now(), blob: animated || null };
    }
  }
  try { console.error('[CHDBG] avatar bytes=' + (buf ? buf.byteLength : 0) + ' mime=' + imageMime(buf) + ' static=' + (blob ? blob.size : 0) + ' apng=' + (animated ? animated.size : 0) + ' url=' + String(url).slice(-40)); } catch (ed) { /* debug */ }
  if (blob && await blobIsStaticPng(blob)) {
    if (animated) blob.__apng = animated;
    return blob;
  }

  // 动图（GIF / 动 WebP / APNG）在部分 WebView 里解不出第一帧时，
  // 让图片代理直接吐一张单帧 PNG，再走同一条 PNG 校验。
  try {
    var pngBuf = await getBinary(proxyImageUrl(url, cfg.avatarMax, 'png'), { 'Accept': 'image/png,image/*' });
    if (pngBuf && imageMime(pngBuf) === 'image/png') {
      var pngBlob = await toPngBlob(pngBuf, cfg.avatarMax);
      if (pngBlob && await blobIsStaticPng(pngBlob)) {
        if (animated) pngBlob.__apng = animated;
        return pngBlob;
      }
    }
  } catch (e3) { /* ignore */ }

  // 静态 PNG 实在拿不到，但动图本身已经能读：直接把 APNG 交给 APNG 导入路径。
  if (animated) {
    animated.__apng = animated;
    return animated;
  }

  warn('头像最终不是静态 PNG，跳过头像上传', url, buf && imageMime(buf));
  return null;
}

// ------------------------------- 酒馆角色接口 -----------------------------
function jsonHeaders() {
  var h = { 'Content-Type': 'application/json' };
  try {
    var S = st();
    if (S && typeof S.getRequestHeaders === 'function') {
      var hh = S.getRequestHeaders();
      if (hh && typeof hh === 'object') return hh;
    }
  } catch (e) { /* ignore */ }
  try {
    var meta = document.querySelector('meta[name="csrf-token"]');
    if (meta && meta.content) h['X-CSRF-Token'] = meta.content;
  } catch (e) { /* ignore */ }
  return h;
}

function formHeaders() {
  var h = jsonHeaders();
  var out = {};
  Object.keys(h).forEach(function (k) {
    if (String(k).toLowerCase() === 'content-type') return;
    out[k] = h[k];
  });
  return out;
}

async function listCharacters() {
  try {
    var res = await fetch('/api/characters/all', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({})
    });
    if (res.ok) {
      var j = await res.json();
      if (Array.isArray(j)) return j;
    }
  } catch (e) { /* 接口不可用就退回前端列表 */ }
  var S = st();
  return (S && Array.isArray(S.characters)) ? S.characters : [];
}

async function refreshCharacterList() {
  try {
    var S = st();
    if (S && typeof S.getCharacters === 'function') { await S.getCharacters(); return true; }
  } catch (e) { warn('刷新角色列表失败', e); }
  return false;
}

function cardDataOf(c) {
  if (!c) return {};
  if (c.data && typeof c.data === 'object' && c.data.name) return c.data;
  return c;
}

function findCharByAvatar(chars, avatar) {
  if (!avatar) return null;
  var target = String(avatar);
  var tNorm = ensureAvatarFile(target);
  for (var i = 0; i < chars.length; i++) {
    var av = String(chars[i].avatar || '');
    // 老记录里可能存的是不带 .png 的名字（宿主 import 接口就这么回），
    // 所以两边都补一次扩展名再比，不能只做严格字符串相等。
    if (av === target || av === tNorm || ensureAvatarFile(av) === tNorm) return chars[i];
  }
  return null;
}

// 宿主建卡接口有的回纯文件名、有的回 JSON、有的回带引号/路径的串——统一收敛成 avatar 文件名，
// 否则记录里存着一个不存在的 avatar，记录页一点就「角色卡不存在」。
// 头像文件名补扩展名：PNG 导入接口返回的是不带 .png 的名字，直接当文件用会 404
function ensureAvatarFile(name) {
  var s = String(name || '').trim();
  if (!s) return '';
  if (/\.(png|jpe?g|webp)$/i.test(s)) return s;
  return s + '.png';
}

function normalizeAvatar(v) {
  if (v === null || v === undefined) return '';
  var s = String(v).trim();
  if (!s) return '';
  if (s.charAt(0) === '{' || s.charAt(0) === '"') {
    try {
      var j = JSON.parse(s);
      s = (typeof j === 'string')
        ? j
        : String((j && (j.file_name || j.avatar || j.avatar_url || j.name)) || '');
    } catch (e) { /* 不是 JSON 就继续当字符串处理 */ }
  }
  s = s.replace(/^["'\s]+|["'\s]+$/g, '');
  if (/^https?:\/\//i.test(s)) {
    s = s.split('?')[0].split('#')[0].split('/').pop();
  }
  return fixAvatarExt(s);
}

// 宿主的 /api/characters/import 只回「文件主名」，不带 .png；而酒馆的角色列表和
// /characters/<avatar> 取图都按带扩展名的文件名匹配。少写一个 .png 的后果就是
// 列表头像空白 + 扩展里「进入聊天」找不到这张卡，所以统一补齐扩展名。
function fixAvatarExt(s) {
  var v = String(s || '').trim();
  if (!v) return v;
  if (/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(v)) return v;
  return v + '.png';
}

function charsFromCtx() {
  try {
    var S = st();
    if (S && Array.isArray(S.characters) && S.characters.length) return S.characters;
  } catch (e) { /* ignore */ }
  return [];
}

// 删掉一张卡后只在内存列表里摘掉它，不做整库刷新（refreshCharacterList 会重拉几十 MB，手机上很容易闪退）
function dropCharFromCtx(avatar) {
  try {
    var S = st();
    if (!S || !Array.isArray(S.characters) || !avatar) return;
    for (var i = 0; i < S.characters.length; i++) {
      if (String(S.characters[i].avatar || '') === String(avatar)) { S.characters.splice(i, 1); return; }
    }
  } catch (e) { /* ignore */ }
}

// 记录 → 角色库里那张卡：先按 avatar 精确匹配，再按卡名匹配（兼容 avatar 存错/被宿主改名的旧记录）
// 记录 → 角色卡的匹配。手机上前端列表经常是浅数据（没有 first_mes/description），
// 名字还可能被站点加了空格、HTML 实体、全半角差异，所以按 文件 → 全指纹 → 主指纹 → 名字 逐级降级。
function matchRecChar(chars, rec) {
  if (!chars || !chars.length || !rec) return null;
  if (rec.avatar) {
    var c = findCharByAvatar(chars, rec.avatar);
    if (c) return c;
  }
  var fpFull = String(rec.fpFull || '');
  var fpMain = String(rec.fpMain || '');
  if (fpFull || fpMain) {
    for (var j = 0; j < chars.length; j++) {
      var dj = cardDataOf(chars[j]);
      if (!dj.first_mes && !dj.description) continue;
      try {
        if (fpFull && fpFullOf(dj.name, dj.first_mes || '', dj.description || '') === fpFull) return chars[j];
        if (fpMain && fpMainOf(dj.name, dj.first_mes || '') === fpMain) return chars[j];
      } catch (e) { /* ignore */ }
    }
  }
  var target = fpNorm(rec.name || '');
  if (!target) return null;
  for (var i = 0; i < chars.length; i++) {
    var d = cardDataOf(chars[i]);
    if (fpNorm(d.name || chars[i].name || '') === target) return chars[i];
  }
  return null;
}

// 不联网的版本：拿现成列表直接对一次，对上了就顺手把记录里的 avatar 改正。
function healRecAvatarSyncLookup(rec, chars) {
  var hit = matchRecChar(chars, rec);
  if (!hit || !hit.avatar) return '';
  if (String(hit.avatar) !== String(rec.avatar || '')) {
    var prev = (rec.prevAvatars || []).slice();
    if (rec.avatar) prev.push(rec.avatar);
    rec.avatar = hit.avatar;
    rec.prevAvatars = prev.slice(-5);
    putRec(rec);
  }
  return hit.avatar;
}

// 记录里的 avatar 失效时自愈：只用已经加载的前端列表重新绑定（不再整库重拉，避免手机上闪退）
async function healRecAvatar(rec) {
  if (!rec) return '';
  var hit = matchRecChar(charsFromCtx(), rec);
  if (!hit || !hit.avatar) return '';
  if (String(hit.avatar) !== String(rec.avatar || '')) {
    var prev = (rec.prevAvatars || []).slice();
    if (rec.avatar) prev.push(rec.avatar);
    rec.avatar = hit.avatar;
    rec.prevAvatars = prev.slice(-5);
    putRec(rec);
  }
  return hit.avatar;
}

// 导入一条记录时的 avatar 兜底：站点卡片已经建进酒馆，但宿主没回文件名、
// 或者旧记录本来就没绑定，就按 卡名/指纹 在已加载的角色列表里找回一张真实存在的卡。
async function bindAvatarFor(card, hint) {
  var av = normalizeAvatar(hint || '');
  if (av) return av;
  var d = (card && card.data) || {};
  var name = d.name || '';
  if (!name) return '';
  var fake = { name: name, fpMain: fpMainOf(name, d.first_mes || ''), fpFull: fpFullOf(name, d.first_mes || '', d.description || '') };
  var chars = charsFromCtx();
  var hit = matchRecChar(chars, fake);
  if (hit && hit.avatar) return String(hit.avatar);
  // 前端列表是空的（冷启动/大库还没加载完）时，才刷新一次列表再看
  if (!chars.length) {
    try { await refreshCharacterList(); } catch (e) { /* ignore */ }
    hit = matchRecChar(charsFromCtx(), fake);
    if (hit && hit.avatar) return String(hit.avatar);
  }
  var byName = await resolveAvatarByName(name);
  return byName || '';
}

// 同一张站点卡重复导入时，别把用户的收藏/备注/添加时间冲掉
function putRecMerged(rec, opts) {
  if (!rec || !rec.site || !rec.id) return null;
  var o = opts || {};
  var old = getRec(rec.site, rec.id);
  if (old) {
    rec.fav = old.fav;
    rec.favAt = old.favAt;
    rec.note = old.note;
    rec.at = old.at || rec.at;
    rec.usedAt = old.usedAt || rec.usedAt;
    if (!rec.cover) rec.cover = old.cover;
    if (!rec.hash) rec.hash = old.hash;
    if (!(rec.prevAvatars && rec.prevAvatars.length)) rec.prevAvatars = old.prevAvatars || [];
    if (rec.updateAvailable === undefined) rec.updateAvailable = old.updateAvailable;
    // 只有明确取到新头像才算换绑，否则沿用旧记录里的绑定
    if (!rec.avatar) rec.avatar = old.avatar || '';
  }
  // 只有头像、正文里没有任何插图的卡：默认不写台账，免得把整库无图卡灌满记录页。
  // 但「用户亲手从站点导入的卡」必须无损入账 —— 角色库里明明有、记录页却没有，
  // 用户会以为导入失败、也没法在图库/记录里管理它。所以导入链路一律带 {force:true}。
  if (!old && !o.force && cfg.recordOnlyWithImages !== false && !(Number(rec.imgCount) || 0)) {
    log('《' + (rec.name || '') + '》没有正文图，按设置不写记录');
    chLog('info', 'rec', '按「只记录带图的卡」跳过：《' + String(rec.name || rec.id) + '》', { imgCount: rec.imgCount || 0 });
    return null;
  }
  var done = putRec(rec);
  // 这张卡又回来了（重新导入 / 重新登记）：图库里那条「已删卡保留」就该撤掉，
  // 否则同一批图会在图库里出现两次。
  try { dropOrphan(orphanKeyOf(rec.site, rec.id)); } catch (eO) { /* ignore */ }
  chLog('info', 'rec', '写入记录：' + String(rec.site) + ' · 《' + String(rec.name || rec.id) + '》', {
    site: rec.site, id: rec.id, avatar: rec.avatar || '', imgCount: rec.imgCount || 0, force: !!o.force
  });
  flushDBNow();   // 导入/更新这种关键写入立刻落盘，别等防抖被系统杀掉进程
  return done;
}

// 记录里挂着空 avatar（列表显示「无卡」）时，用现成角色列表统一补绑一次。
// 不联网、不整库重拉：找不到就留着，等用户点「修复绑定」再试。
async function healEmptyAvatars() {
  var recs = allRecs().filter(function (r) { return !r.avatar; });
  if (!recs.length) return 0;
  var chars = charsFromCtx();
  if (!chars.length) {
    try { await refreshCharacterList(); } catch (e) { /* ignore */ }
    chars = charsFromCtx();
  }
  if (!chars.length) return 0;
  var fixed = 0;
  recs.forEach(function (r) {
    var hit = matchRecChar(chars, r);
    if (hit && hit.avatar) {
      r.avatar = String(hit.avatar);
      r.prevAvatars = [];
      putRec(r);
      fixed++;
    }
  });
  if (fixed) {
    try { renderRecs(); } catch (e) { /* ignore */ }
    try { if (typeof flushDB === 'function') flushDB().catch(function () {}); } catch (e2) { /* ignore */ }
  }
  return fixed;
}

// ------------------------------- 与酒馆原生列表保持一致 --------------------
var ST_EV_BOUND = false;
var LIB_SYNC_TIMER = null;

function scheduleRender() {
  try { if (UI.tab === 'recs') renderRecs(); } catch (e) { /* ignore */ }
}

// 导入/删除/对账这些「记录库刚变」的场合：节流 1.2 秒重画记录页。
// 批量导入时每张卡都重画会卡，所以合并成一次；结束后再强制重画一次兜底。
var RECS_REFRESH_TIMER = null;
function scheduleRecsRefresh(delay) {
  if (RECS_REFRESH_TIMER) return;
  RECS_REFRESH_TIMER = setTimeout(function () {
    RECS_REFRESH_TIMER = null;
    try { if (UI.tab === 'recs') renderRecs(); } catch (e) { /* ignore */ }
  }, delay || 1200);
}

// 原生列表一变（进列表页 / 删卡 / 改名 / 复制 / 编辑），稍等一下再对账：
// 酒馆自己这会儿还在改 characters 数组，等它改完再比对。
var LIB_SYNC_LAST = 0;

function runLibrarySync() {
  LIB_SYNC_TIMER = null;
  if (UI.busy) { LIB_SYNC_TIMER = setTimeout(runLibrarySync, 1800); return; }
  // 酒馆在浏览角色列表时会反复触发「列表已加载」，几秒内只对一次账
  if (Date.now() - (LIB_SYNC_LAST || 0) < 4000) {
    LIB_SYNC_TIMER = setTimeout(runLibrarySync, 3000);
    return;
  }
  LIB_SYNC_LAST = Date.now();
  scanLibrary().then(function (r) {
    if (r && (r.added || r.removed || r.unbound || r.merged || r.bound)) scheduleRender();
  }).catch(function () { /* ignore */ });
}

// 打开记录页时先做一次轻对账：酒馆里新建的卡立刻补一条记录。
// 只补「扩展里完全没有这张卡（按头像和名字都没有）」的，避免和未绑定的站点记录撞成重复行。
function quickReconcile() {
  try {
    var chars = charsFromCtx();
    if (!chars.length) return;
    var db = loadDB(), byAv = {}, byName = {}, added = 0;
    Object.keys(db.items).forEach(function (k) {
      var rr = db.items[k];
      if (!rr) return;
      if (rr.avatar) byAv[String(rr.avatar)] = rr;
      if (rr.name) byName[fpNorm(rr.name)] = true;
    });
    chars.forEach(function (c) {
      var av = String((c && c.avatar) || '');
      if (!av || byAv[av]) return;
      var d = cardDataOf(c) || {};
      // 本扩展导入过的卡（卡里带 cardharbor 来源标记）：按站点 + id 登记，且不受图片开关限制
      var mk = (d.extensions && d.extensions.cardharbor) || null;
      if (mk && mk.site && mk.id) {
        var ks = recKey(String(mk.site), String(mk.id));
        if (!db.items[ks]) {
          var rs = localRecFromChar(c);
          rs.site = String(mk.site); rs.id = String(mk.id);
          if (mk.name) rs.name = String(mk.name);
          if (mk.url) rs.url = String(mk.url);
          rs.avatar = av;
          rs.recovered = true;
          db.items[ks] = rs;
          added++;
        }
        byAv[av] = db.items[ks];
        return;
      }
      // 同 scanLibrary：没图的原生卡不进台账（开关关掉时才登记）
      if (cfg.recordOnlyWithImages !== false && !cardLooksImageful(d)) return;
      var nm = fpNorm(String(d.name || (c && c.name) || ''));
      if (nm && byName[nm]) return; // 已有这条卡的记录（可能只是还没绑定），交给整库对账去绑
      var rec = localRecFromChar(c);
      db.items[recKey(rec.site, rec.id)] = rec;
      byAv[av] = rec;
      if (nm) byName[nm] = true;
      added++;
    });
    if (added) { saveDB(); flushDB(); scheduleRender(); }
  } catch (e) { /* ignore */ }
}
function scheduleLibrarySync(delay) {
  if (LIB_SYNC_TIMER) return;
  LIB_SYNC_TIMER = setTimeout(runLibrarySync, delay || 1000);
}

function recsHavingAvatar(av) {
  var db = loadDB(), out = [];
  if (!av) return out;
  Object.keys(db.items).forEach(function (k) {
    var r = db.items[k];
    if (r && String(r.avatar || '') === String(av)) out.push(r);
  });
  return out;
}

// 酒馆里删了卡：本地记录跟着删；站点记录解绑保留（能重新导入）
function removeRecForAvatar(av) {
  if (!av) return;
  if (UI.busy) { scheduleLibrarySync(1500); return; }
  var db = loadDB(), changed = false;
  Object.keys(db.items).forEach(function (k) {
    var r = db.items[k];
    if (!r || String(r.avatar || '') !== String(av)) return;
    // 酒馆里这张卡已经没了：本地快照和站点记录都跟着删，保持一致
    delete db.items[k];
    changed = true;
  });
  if (changed) { saveDB(); flushDB(); scheduleRender(); }
}

// 酒馆里改名：记录里的 avatar / 本地记录主键一起换
function renameRecAvatar(oldAv, newAv) {
  if (!oldAv || !newAv || oldAv === newAv) return;
  var db = loadDB(), changed = false;
  var oldKey = recKey('local', oldAv);
  var lr = db.items[oldKey];
  if (lr) {
    delete db.items[oldKey];
    lr.id = String(newAv);
    lr.avatar = String(newAv);
    lr.updatedAt = Date.now();
    db.items[recKey('local', newAv)] = lr;
    changed = true;
  }
  Object.keys(db.items).forEach(function (k) {
    var r = db.items[k];
    if (r && r.site !== 'local' && String(r.avatar || '') === String(oldAv)) {
      var prev = (r.prevAvatars || []).slice();
      prev.push(String(oldAv));
      r.prevAvatars = prev.slice(-5);
      r.avatar = String(newAv);
      changed = true;
    }
  });
  if (changed) { saveDB(); flushDB(); scheduleRender(); }
  else scheduleLibrarySync(500);
}

function localRecFromChar(c) {
  var d = cardDataOf(c || {});
  var av = String((c && c.avatar) || '');
  var name = String(d.name || (c && c.name) || av || '未命名');
  var hasFull = !!(d.first_mes || d.description);
  var fp = hasFull ? fpFullOf(name, d.first_mes || '', d.description || '') : '';
  return {
    site: 'local', id: av, name: name, avatar: av,
    fpMain: hasFull ? fpMainOf(name, d.first_mes || '') : '',
    fpFull: fp, hash: fp,
    at: Date.now(), updatedAt: Date.now(),
    chars: (d.tags || []).length,
    tags: (d.tags || []).slice(0, 8).map(function (t) { return String(t); }),
    desc: d.description ? clip(String(d.description).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), 160) : ''
  };
}

// 酒馆里新建/复制了卡：记录里补一条本地记录（已有任何记录绑着这张卡就不重复加）
function addLocalRecForAvatar(av) {
  if (!av) return;
  if (recsHavingAvatar(av).length) return;
  var c = findCharByAvatar(charsFromCtx(), av);
  if (!c) { scheduleLibrarySync(700); return; }
  var db = loadDB();
  db.items[recKey('local', av)] = localRecFromChar(c);
  saveDB(); flushDB(); scheduleRender();
}

// 酒馆里编辑了卡：把名字/标签/简介快照刷一遍
function refreshRecFromChar(ch) {
  var av = String((ch && ch.avatar) || '');
  if (!av) return;
  var db = loadDB(), changed = false;
  Object.keys(db.items).forEach(function (k) {
    var r = db.items[k];
    if (r && String(r.avatar || '') === av) { if (refreshRecSnapshot(r, ch)) changed = true; }
  });
  if (changed) { saveDB(); scheduleRender(); }
}

function bindStEvents() {
  if (ST_EV_BOUND) return false;
  var S;
  try { S = st(); } catch (e) { return false; }
  if (!S || !S.eventSource || typeof S.eventSource.on !== 'function') return false;
  var ET = S.eventTypes || S.event_types || {};
  if (!ET || !ET.CHARACTER_DELETED) return false;
  ST_EV_BOUND = true;
  try {
    S.eventSource.on(ET.CHARACTER_PAGE_LOADED, function () { scheduleLibrarySync(1200); });
    S.eventSource.on(ET.CHARACTER_DELETED, function (data) {
      var av = '';
      if (data) {
        if (data.character && data.character.avatar) av = data.character.avatar;
        else if (data.avatar) av = data.avatar;
        else if (data.id !== undefined) {
          var c = charsFromCtx()[Number(data.id)];
          av = c && c.avatar;
        }
      }
      if (av) removeRecForAvatar(String(av)); else scheduleLibrarySync(600);
    });
    S.eventSource.on(ET.CHARACTER_RENAMED, function (oldAv, newAv) { renameRecAvatar(oldAv, newAv); });
    S.eventSource.on(ET.CHARACTER_DUPLICATED, function (d) {
      if (d && d.newAvatar) addLocalRecForAvatar(String(d.newAvatar)); else scheduleLibrarySync(700);
    });
    S.eventSource.on(ET.CHARACTER_EDITED, function (d) {
      var ch = d && (d.character || (d.detail && d.detail.character));
      if (!ch || !ch.avatar) { scheduleLibrarySync(700); return; }
      var av = String(ch.avatar);
      // 事件里带的对象可能是保存前的旧值，单读一次拿真内容，顺手把前端列表这一项换掉
      (async function () {
        var f = null;
        try { f = await fetchCharacterFullLight(av); } catch (e1) { f = null; }
        if (f) { await syncCtxChar(av, null, f); refreshRecFromChar(f); }
        else refreshRecFromChar(ch);
      })();
    });
    return true;
  } catch (e) {
    warn('挂酒馆角色事件失败', e);
    return false;
  }
}

// ------------------------------- 导入断点续传 ------------------------------
// 批量导入开始时把队列写进记录库，每完成一张就划掉一张；中途退出/被杀，
// 下次打开会自动接着导剩下的，不会出现「退出重进后没导完」。
function saveJob(items) {
  var db = loadDB();
  db.job = {
    at: Date.now(),
    items: (items || []).map(function (it) {
      return { site: it.site, id: String(it.id), name: it.name || '', rev: it.rev || '', t: it.t || 0 };
    })
  };
  saveDB();
  try { refreshJobBar(); } catch (e) { /* 面板还没建好 */ }
}

function dropJobItem(site, id) {
  var db = loadDB();
  if (!db.job || !db.job.items) return;
  db.job.items = db.job.items.filter(function (x) {
    return !(x.site === site && String(x.id) === String(id));
  });
  if (!db.job.items.length) delete db.job;
  saveDB();
  try { refreshJobBar(); } catch (e) { /* 面板还没建好 */ }
}

function clearJob() {
  var db = loadDB();
  if (db.job) { delete db.job; saveDB(); }
  try { refreshJobBar(); } catch (e) { /* 面板还没建好 */ }
}

// ------------------------------- 回收站 ------------------------------
// 删卡 / 删记录 / 清空记录都是不可逆的，确认框只挡手滑、挡不住后悔。
// 这里在真正删除之前把「记录快照 + 卡身 JSON + 这张卡用到的本地图片文件名」存进记录库，
// 之后在记录页的「回收站」里可以恢复。上限 60 条 / 30 天，超了丢最早的条目
// （只丢备份记录，图片文件不动，宁可占点空间也不误删）。
var TRASH_MAX = 20;
var TRASH_TTL = 30 * 24 * 3600 * 1000;
var TRASH_REC_MAX = 128 * 1024;   // 单张卡身超过 128KB 就不存正文，只留台账

function trashArr() {
  var db = loadDB();
  if (!Array.isArray(db.trash)) db.trash = [];
  var cut = Date.now() - TRASH_TTL;
  var before = db.trash.length;
  while (db.trash.length && (db.trash.length > TRASH_MAX || (db.trash[db.trash.length - 1].at || 0) < cut)) db.trash.pop();
  if (db.trash.length !== before) saveDB();
  return db.trash;
}

function trashPut(entry) {
  var arr = trashArr();
  entry.tid = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  entry.at = Date.now();
  arr.unshift(entry);
  while (arr.length > TRASH_MAX) arr.pop();
  saveDB();
  return entry.tid;
}

function trashFind(tid) {
  var hit = null;
  trashArr().forEach(function (t) { if (t.tid === tid) hit = t; });
  return hit;
}

function trashDrop(tid) {
  var db = loadDB();
  db.trash = trashArr().filter(function (t) { return t.tid !== tid; });
  saveDB();
  return db.trash.length;
}

// 删除前备份一张卡：能读到卡就存卡身（恢复时能重建），读不到就只存台账。
// imgs 记这张卡在本地图片库里的文件名，彻底删除时才拿来清文件。
async function snapshotForDelete(rec) {
  var out = {
    kind: 'rec',
    name: rec.name || '',
    site: rec.site,
    id: String(rec.id),
    avatar: rec.avatar || '',
    rec: JSON.parse(JSON.stringify(rec)),
    imgs: []
  };
  if (!rec.avatar) return out;
  try {
    var full = await fetchCharacterFull(rec.avatar);
    var d = full ? cardDataOf(full) : null;
    if (!d) return out;
    var card = { spec: 'chara_card_v2', data: d };
    var raw = '';
    try { raw = JSON.stringify(card); } catch (eS) { raw = ''; }
    if (raw && raw.length > TRASH_REC_MAX) {
      out.kind = 'rec';
      out.tooBig = true;
      return out;
    }
    out.kind = 'card';
    out.card = card;
    var list = [];
    try { list = cardImageList(card, { meta: {} }) || []; } catch (eL) { list = []; }
    var base = imgLibWebDir() + '/';
    list.forEach(function (im) {
      var s = String((im && im.url) || '');
      var i = s.indexOf(base);
      if (i >= 0) {
        var f = s.slice(i + base.length).split('?')[0].split('#')[0];
        if (f) out.imgs.push(f);
      }
    });
  } catch (e) { /* 备份失败不拦删除 */ }
  return out;
}

// 只存台账（不去拉卡身）：批量很大时用，避免几十次网络往返
function plainTrashEntry(rec) {
  return {
    kind: 'rec',
    name: rec.name || '',
    site: rec.site,
    id: String(rec.id),
    avatar: rec.avatar || '',
    rec: JSON.parse(JSON.stringify(rec)),
    imgs: []
  };
}

// 一次性给一批记录做备份（批量删除 / 清空记录用）
// withCard=false 时不拉卡身，只存台账（记录太多时用，太慢）
async function snapshotMany(recs, withCard) {
  var made = [];
  for (var i = 0; i < recs.length; i++) {
    if (withCard === false) { made.push(plainTrashEntry(recs[i])); continue; }
    try { made.push(await snapshotForDelete(recs[i])); } catch (e) { made.push(plainTrashEntry(recs[i])); }
    if (i % 5 === 4) await sleep(0);
  }
  return made;
}

async function trashRestore(tid) {
  var t = trashFind(tid);
  if (!t) { flash('这条回收站记录已经不在了', 3000, 'warn'); return; }
  var avatar = t.avatar || '';
  var alive = false;
  try {
    alive = !!avatar && charsFromCtx().some(function (c) { return String(c && c.avatar) === String(avatar); });
  } catch (eChk) { alive = false; }
  var rebuilt = false;
  if (!alive && t.card && t.card.data) {
    try {
      var av = await createWithFallback(t.card, null);
      if (av) { avatar = av; rebuilt = true; }
    } catch (e) {
      flash('重建角色卡失败：' + errMsg(e), 4600, 'error');
      return;
    }
  }
  var rec = t.rec || {};
  rec.avatar = avatar || '';
  if (!rec.site || !rec.id) { rec.site = t.site; rec.id = String(t.id); }
  rec.updatedAt = Date.now();
  putRec(rec);
  // 恢复回来后这些图又归这张卡了，图库里那一组「已删卡保留」要撤掉，否则会重复出现
  try { dropOrphan(orphanKeyOf(rec.site, rec.id)); } catch (eO) { /* ignore */ }
  trashDrop(tid);
  invalidateLibrary();
  try { scheduleLibrarySync(400); } catch (eS) { /* ignore */ }
  renderRecs(true);
  try { renderLib(); } catch (eL) { /* ignore */ }
  var tail = rebuilt ? '（角色卡已重建，头像是占位图，可以再改）' : (alive ? '' : '（只恢复了台账，角色卡不在库里）');
  flash('已恢复《' + (rec.name || t.name || '') + '》' + tail, 4600, 'success');
}

async function trashPurge(tid) {
  var t = trashFind(tid);
  if (!t) return;
  var yes = await askConfirm({
    title: '彻底删除这条备份？',
    detailHtml: '《' + esc(t.name || '') + '》' + (t.imgs && t.imgs.length ? ('<br>它在本地图片库里的 ' + t.imgs.length + ' 张图也会一起删掉。') : '') + '<br>这一步不可恢复。',
    okText: '彻底删除',
    cancelText: '保留',
    danger: true
  });
  if (!yes) return;
  var n = 0, kept = 0;
  var arr = (t.imgs || []).slice();
  // 同一个本地文件可能还被别的卡用着（文件名按原图地址去重），这种就不删，免得连累人家
  var shared = sharedLibStems('');
  // 也被「已删卡保留」的那几组引用着：那是用户特意留下的图库，这里也不动
  var inOrphan = Object.create(null);
  loadOrphans().forEach(function (o) {
    ((o && o.images) || []).forEach(function (im) {
      var st = libStemOf((im && (im.url || im.local)) || '');
      if (st) inOrphan[st] = 1;
    });
  });
  for (var i = 0; i < arr.length; i++) {
    var st0 = libStemOf(arr[i]);
    if (shared[st0] || inOrphan[st0]) { kept++; continue; }
    // eslint-disable-next-line no-await-in-loop
    var ok = await deleteLibImage(imgLibWebDir() + '/' + arr[i]);
    if (ok) { n++; try { dropThumb(arr[i]); } catch (eD) { /* ignore */ } }
    if (i % 8 === 7) await sleep(0);
  }
  var left = trashDrop(tid);
  renderTrash();
  flash('已彻底删除' + (n ? ('，清掉 ' + n + ' 张本地图') : '')
    + (kept ? ('，' + kept + ' 张还被别的卡用着、已保留') : '') + (left ? '' : '，回收站已清空'), 3800, 'info');
}

// 回收站弹层：列出来给「恢复 / 彻底删除」
function openTrash() {
  var arr = trashArr();
  var mask = el('div', 'ch-mask ch-mask-gallery');
  var dlg = el('div', 'ch-dialog ch-dialog-gallery ch-dialog-trash');
  var head = el('div', 'ch-dialog-title', '回收站（' + arr.length + '）');
  var tip = el('div', 'ch-dialog-tip', '删除的角色卡和记录会先放这里，留 30 天或最多 ' + TRASH_MAX + ' 条。恢复角色卡时头像是占位图，正文和图片都在。');
  var body = el('div', 'ch-trash-list');
  body.id = 'ch-trash-list';
  var foot = el('div', 'ch-gal-foot');
  var close = el('button', 'ch-btn ch-btn-primary', '关闭');
  close.addEventListener('click', function () { mask.remove(); });
  foot.appendChild(close);
  dlg.appendChild(head);
  dlg.appendChild(tip);
  dlg.appendChild(body);
  dlg.appendChild(foot);
  mask.appendChild(dlg);
  document.body.appendChild(mask);
  mask.addEventListener('click', function (e) { if (e.target === mask) mask.remove(); });
  renderTrash();
}

function renderTrash() {
  var box = $('ch-trash-list');
  if (!box) return;
  box.innerHTML = '';
  var arr = trashArr();
  if (!arr.length) {
    box.appendChild(el('div', 'ch-empty', '回收站是空的'));
    return;
  }
  arr.forEach(function (t) {
    var row = el('div', 'ch-trash-row');
    var main = el('div', 'ch-trash-main');
    var nm = el('div', 'ch-trash-name', (t.kind === 'card' ? '🗂 ' : '📄 ') + (t.name || '(未命名)'));
    var meta = el('div', 'ch-trash-meta', fmtTime(t.at) + ' · ' + (t.kind === 'card' ? '含卡身' : (t.tooBig ? '卡太大只存台账' : '仅台账')) + (t.imgs && t.imgs.length ? (' · 本地图 ' + t.imgs.length + ' 张') : ''));
    main.appendChild(nm);
    main.appendChild(meta);
    var acts = el('div', 'ch-trash-acts');
    var undo = el('button', 'ch-btn ch-btn-mini', '恢复');
    undo.addEventListener('click', function () { undo.disabled = true; trashRestore(t.tid).catch(function () { undo.disabled = false; }); });
    var del = el('button', 'ch-btn ch-btn-mini ch-btn-ghost ch-danger', '彻底删除');
    del.addEventListener('click', function () { del.disabled = true; trashPurge(t.tid).catch(function () { del.disabled = false; }); });
    acts.appendChild(undo);
    acts.appendChild(del);
    row.appendChild(main);
    row.appendChild(acts);
    box.appendChild(row);
  });
}

// ------------------------------- 数据快照 ------------------------------
// 记录库主要靠 IndexedDB，手机 WebView 有被系统清掉的历史。这里每天自动存一份
// 完整记录快照（也在同一个 IDB 里，单独的 key），滚动保留 3 份，随时能恢复/导出。
var SNAP_PREFIX = '__ch_snap_';
var SNAP_KEEP = 3;
var SNAP_EVERY = 24 * 3600 * 1000;

async function snapKeys() {
  if (DB_BACKEND !== 'idb' || !DB_IDB) return [];
  try {
    var keys = await idbReq('readonly', function (s) { return s.getAllKeys(); });
    return (keys || []).map(String).filter(function (k) { return k.indexOf(SNAP_PREFIX) === 0; }).sort();
  } catch (e) { return []; }
}

async function snapWrite(force) {
  if (DB_BACKEND !== 'idb' || !DB_IDB) return '';
  var db = loadDB();
  var now = Date.now();
  if (!force && now - (Number(db.snapAt) || 0) < SNAP_EVERY) return '';
  var payload = { at: now, ver: VERSION, data: exportRecs() };
  var key = SNAP_PREFIX + new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
  try {
    await idbReq('readwrite', function (s) { return s.put(JSON.stringify(payload), key); });
  } catch (e) {
    warn('写快照失败', e);
    return '';
  }
  db.snapAt = now;
  saveDB();
  try {
    var keys = await snapKeys();
    while (keys.length > SNAP_KEEP) {
      var k = keys.shift();
      await idbReq('readwrite', function (s) { return s.delete(k); });
    }
  } catch (e2) { /* ignore */ }
  return key;
}

async function snapRead(key) {
  try {
    var raw = await idbReq('readonly', function (s) { return s.get(key); });
    var obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return obj && obj.data ? obj : null;
  } catch (e) { return null; }
}

async function snapRestoreLatest() {
  var keys = await snapKeys();
  if (!keys.length) { flash('还没有快照，先点「立即备份」', 3600, 'warn'); return; }
  var latest = keys[keys.length - 1];
  var snap = await snapRead(latest);
  if (!snap) { flash('快照读不出来（可能已损坏）', 4000, 'error'); return; }
  var n = Object.keys((snap.data && snap.data.items) || {}).length;
  var yes = await askConfirm({
    title: '用快照恢复记录库？',
    detailHtml: '快照时间：' + esc(fmtTime(snap.at)) + '，含 <b>' + n + '</b> 条记录。<br>按「有则更新、没有则补上」的方式合并，不会删你现在的记录。',
    okText: '恢复',
    cancelText: '取消'
  });
  if (!yes) return;
  var added = 0;
  try { added = importRecs(snap.data, 'merge'); } catch (e) { flash('恢复失败：' + errMsg(e), 4200, 'error'); return; }
  renderRecs(true);
  try { scheduleLibrarySync(600); } catch (e2) { /* ignore */ }
  flash('快照已恢复，合并进 ' + added + ' 条', 4200, 'success');
}

async function doSnapNow(btn) {
  var old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '备份中…'; }
  var key = '';
  try { key = await snapWrite(true); } catch (e) { /* ignore */ }
  if (btn) { btn.disabled = false; btn.textContent = old || '立即备份'; }
  if (key) flash('已备份快照（' + fmtTime(Date.now()) + '）', 3400, 'success');
  else flash('备份失败：IndexedDB 不可用或写入被拒', 4200, 'error');
  fillSnapInfo();
}

async function fillSnapInfo() {
  var elx = $('ch-snap-info');
  if (!elx) return;
  var keys = await snapKeys();
  var db = loadDB();
  var last = Number(db.snapAt) || 0;
  if (!keys.length) { elx.textContent = '还没有快照（每天自动存一份，最多留 3 份）'; return; }
  elx.textContent = '共 ' + keys.length + ' 份快照 · 最近一次：' + (last ? fmtTime(last) : '未知') + ' · 恢复时按合并处理，不会删现有记录';
}

async function doExportSnapshot() {
  var keys = await snapKeys();
  if (!keys.length) { flash('还没有快照', 3000, 'warn'); return; }
  var snap = await snapRead(keys[keys.length - 1]);
  if (!snap) { flash('快照读不出来', 3000, 'error'); return; }
  try {
    var blob = new Blob([JSON.stringify(snap.data, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'card-harbor-snapshot-' + new Date(snap.at).toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 2000);
    flash('快照已导出', 3000, 'success');
  } catch (e) { flash('导出失败：' + errMsg(e), 3600, 'error'); }
}


// 断点续传重试前的保险：这张卡是不是上次已经导进去了？
// 上次的失败很可能发生在“卡已落库 → 回读校验 → 登记记录”这一步，卡其实在库里。
// 这里按卡名/指纹在已加载的角色列表里找回，找到就补登记，不再重新导入。
async function claimJobItem(it) {
  var mapped;
  try { mapped = await buildCardForItem(it); } catch (e) { return ''; }
  if (!mapped || !mapped.card) return '';
  var av = '';
  try { av = await bindAvatarFor(mapped.card, ''); } catch (e2) { return ''; }
  if (!av) return '';
  try { putRecMerged(recFromMapped(it, mapped, av), { force: true }); } catch (e3) { return ''; }
  return av;
}

async function resumeJob(opt) {
  opt = opt || {};
  if (RESUME.running) return;
  var job = loadDB().job;
  if (!job || !job.items || !job.items.length) { refreshJobBar(); return; }
  if (Date.now() - (job.at || 0) > 24 * 3600 * 1000) { clearJob(); flushDB(); refreshJobBar(); return; }
  // 真的开始续传了就把时间戳刷新一次：否则「24 小时过期」是从入队那一刻算的，
  // 用户隔天再打开，断点会被静默丢掉，看起来就像「导到一半的卡没了」。
  job.at = Date.now();
  saveDB();
  if (IMP.running) {
    // 手动批量导入在跑：等它跑完再说（手动点「继续」时也遵守，避免两条队列同时写卡）
    if (opt.manual) flash('正在导入队列，等这批跑完再继续上次的断点', 3600, 'warn');
    else setTimeout(function () { resumeJob().catch(function () {}); }, 4000);
    refreshJobBar();
    return;
  }
  if (UI.busy) {
    // 以前这里无限每 4 秒重排一次，只要 UI.busy 卡住就永远重启续传。
    // 现在最多等 15 次（约一分钟），之后就把断点留在提示条里，等用户自己点「继续」。
    RESUME.wait = (RESUME.wait || 0) + 1;
    if (RESUME.wait > 15 || opt.manual) {
      RESUME.wait = 0;
      refreshJobBar();
      if (opt.manual) flash('别处还有操作在跑，稍后再点「继续」', 3200, 'warn');
      return;
    }
    setTimeout(function () { resumeJob().catch(function () {}); }, 4000);
    return;
  }
  // 角色列表还没加载完就别开工：这时候查重会退回整库拉取，手机上很贵
  if (!charsFromCtx().length && (RESUME.tries || 0) < 3) {
    RESUME.tries = (RESUME.tries || 0) + 1;
    setTimeout(function () { resumeJob().catch(function () {}); }, 3000);
    return;
  }
  RESUME.tries = 0;
  RESUME.wait = 0;
  RESUME.running = true;
  RESUME.token = newToken();
  var tk = RESUME.token;
  var total = job.items.length;
  var ok = 0, bad = 0, stopped = false;
  var t0 = Date.now(), curName = '', curDone = 0;
  UI.busy = true;
  UI.busyAt = Date.now();
  refreshJobBar();
  showProgress(0, total, '继续上次没导完的 ' + total + ' 张…');
  // 每秒刷新一次「已用多久」：即使某张卡真的要导好几分钟，界面也在动，
  // 用户能看出它没死、也知道该不该点停止。
  var tick = setInterval(function () {
    var sec = Math.round((Date.now() - t0) / 1000);
    showProgress(curDone, total, '继续导入 ' + curDone + '/' + total + '：《' + (curName || '') + '》已用 ' + sec + 's（可点停止）');
  }, 1000);
  try {
    while (!tk.aborted) {
      var j = loadDB().job;
      if (!j || !j.items || !j.items.length) break;
      var it = j.items[0];
      curName = it.name || '';
      var r = null;
      // 只在“真的没导成”时才重试：上一轮可能卡已落库、只是登记那一步抛了错，
      // 再导一遍就会多出一张同名同内容的卡。
      if (!getRec(it.site, it.id)) {
        try {
          var reclaimed = await withAbort(claimJobItem(it), tk, 90 * 1000, '《' + curName + '》认领');
          if (reclaimed) r = { ok: true, status: 'skip', msg: '上次已经导入了这张，本次直接认领' };
        } catch (eR) { /* 认领失败 / 超时就走正常导入 */ }
      }
      if (!r && !tk.aborted) {
        var itemTok = newToken();
        try {
          r = await withAbort(importOne(it, { mode: 'skip', token: itemTok }), tk, importItemTimeoutMs(),
            '《' + curName + '》导入', function () { itemTok.aborted = true; });
        } catch (e) {
          itemTok.aborted = true;
          r = { ok: false, status: 'error', msg: errMsg(e) };
        }
      }
      if (!r) { stopped = true; break; }   // 被「停止」打断
      if (r.ok) { ok++; dropJobItem(it.site, it.id); }
      else {
        bad++;
        it.t = (it.t || 0) + 1;
        if (it.t >= 2) dropJobItem(it.site, it.id); else saveDB();
      }
      try { flushDB(); } catch (e2) { /* ignore */ }
      var left = jobRemain();
      curDone = Math.max(curDone, total - left);
      showProgress(curDone, total, '继续导入 ' + curDone + '/' + total + '：《' + (it.name || '') + '》');
    }
  } catch (e3) {
    warn('断点续传异常退出', e3);
  } finally {
    if (tk.aborted) stopped = true;
    clearInterval(tick);
    RESUME.running = false;
    RESUME.token = null;
    UI.busy = false;
    UI.busyAt = 0;
    // 注意：这里不再无条件 clearJob()。剩下的（被停止 / 还没轮到）留在断点里，
    // 提示条上能继续；全部处理完时 dropJobItem 已经把 job 删掉了。
    try { flushDB(); } catch (e4) { /* ignore */ }
    refreshJobBar();
  }
  var remain = jobRemain();
  if (ok || bad) {
    flash('上次没导完的已处理：成功 ' + ok + (bad ? ('，失败 ' + bad) : '') + (remain ? ('，还剩 ' + remain + ' 张') : ''), 5200, bad ? 'warn' : 'success');
  } else if (!stopped && remain) {
    flash('断点里还有 ' + remain + ' 张，点「继续」可以接着导', 4200, 'info');
  }
  if (stopped) flash('已停止续传，剩下 ' + remain + ' 张留在断点里', 4400, 'warn');
  hideProgress(remain ? 2600 : 6000);
  try { renderRecs(); } catch (e5) { /* ignore */ }
}

function formBodyOf(card) {
  var d = card.data || {};
  var fd = new FormData();
  fd.append('json_data', JSON.stringify(card));
  fd.append('ch_name', d.name || '未命名');
  fd.append('description', d.description || '');
  fd.append('personality', d.personality || '');
  fd.append('scenario', d.scenario || '');
  fd.append('first_mes', d.first_mes || '');
  fd.append('mes_example', d.mes_example || '');
  fd.append('creator_notes', d.creator_notes || '');
  fd.append('system_prompt', d.system_prompt || '');
  fd.append('post_history_instructions', d.post_history_instructions || '');
  fd.append('creator', d.creator || '');
  fd.append('character_version', d.character_version || '');
  fd.append('tags', (d.tags || []).join(','));
  (d.alternate_greetings || []).forEach(function (g) { fd.append('alternate_greetings', String(g)); });
  // ST 前端一直会带这一份；和 json_data 里的内容相同，深合并是幂等的，
  // 但万一宿主忽略了 json_data，靠它还能把 extensions 落下去
  if (d.extensions && typeof d.extensions === 'object') {
    fd.append('extensions', JSON.stringify(d.extensions));
  }
  var dp = (d.extensions && d.extensions.depth_prompt) || null;
  if (dp) {
    if (dp.prompt) fd.append('depth_prompt_prompt', dp.prompt);
    if (dp.depth !== undefined) fd.append('depth_prompt_depth', String(dp.depth));
    if (dp.role) fd.append('depth_prompt_role', dp.role);
  }
  return fd;
}

async function createCharacter(card, avatarBlob) {
  var fd = formBodyOf(card);
  var png = await ensureAvatarPng(avatarBlob);
  if (!png) {
    // 原图是动图 / 图床给的不是 PNG：以前这里直接跳过 avatar，
    // 宿主就会建出一张没有头像的卡（原生列表一格空白、聊天窗认不到）。
    if (avatarBlob) warn('头像不是可用的静态 PNG，改用名字生成的占位头像');
    png = await makePlaceholderAvatar((card && card.data && card.data.name) || '');
  }
  if (png) fd.append('avatar', png, 'avatar.png');
  var res = await fetch('/api/characters/create', { method: 'POST', headers: formHeaders(), body: fd });
  if (!res.ok) throw new Error('创建失败 HTTP ' + res.status);
  var txt = (await res.text()).trim();
  return txt || null;
}

async function editCharacter(card, avatarBlob, avatarUrl, oldChar) {
  var fd = formBodyOf(card);
  fd.append('avatar_url', avatarUrl);
  avatarBlob = await ensureAvatarPng(avatarBlob);
  // chat / create_date 在角色对象顶层（ST 的识别契约），不在 data 里；
  // 不传回去的话编辑接口会把它们写空 → 聊天记录就断了
  var old = oldChar || {};
  var chat = old.chat || (old.data && old.data.chat) || '';
  var createDate = old.create_date || (old.data && old.data.create_date) || '';
  if (chat) fd.append('chat', chat);
  if (createDate) fd.append('create_date', createDate);
  if (avatarBlob) fd.append('avatar', avatarBlob, 'avatar.png');
  var res = await fetch('/api/characters/edit', { method: 'POST', headers: formHeaders(), body: fd });
  if (!res.ok) throw new Error('更新失败 HTTP ' + res.status);
  return true;
}

async function deleteCharacter(avatarUrl, keepChats) {
  var res = await fetch('/api/characters/delete', {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ avatar_url: avatarUrl, delete_chats: keepChats ? 'false' : 'true' })
  });
  if (!res.ok) throw new Error('删除失败 HTTP ' + res.status);
  return true;
}

// ------------------------------- PNG 内嵌卡（兜底导入 / 导出） --------------
var CRC_TABLE = null;

function crcTable() {
  if (CRC_TABLE) return CRC_TABLE;
  var t = new Uint32Array(256);
  for (var n = 0; n < 256; n++) {
    var c = n;
    for (var k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  CRC_TABLE = t;
  return t;
}

function crc32(bytes) {
  var t = crcTable();
  var c = 0xffffffff;
  for (var i = 0; i < bytes.length; i++) c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function utf8Bytes(str) {
  return new TextEncoder().encode(String(str));
}

function base64Bytes(b64) {
  var bin = atob(String(b64));
  var out = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  var s = '';
  var chunk = 0x8000;
  for (var i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

function makeChunk(type, data) {
  var len = data.length;
  var out = new Uint8Array(12 + len);
  var dv = new DataView(out.buffer);
  dv.setUint32(0, len);
  var t = utf8Bytes(type);
  out[4] = t[0]; out[5] = t[1]; out[6] = t[2]; out[7] = t[3];
  out.set(data, 8);
  var crcBuf = new Uint8Array(4 + len);
  crcBuf.set(out.subarray(4, 8 + len), 0);
  dv.setUint32(8 + len, crc32(crcBuf));
  return out;
}

// 把 CCv2 卡塞进 PNG 的 tEXt 'chara' 块 —— 与酒馆导出的卡同构
function embedCardInPng(pngBuf, card) {
  var bytes = pngBuf ? new Uint8Array(pngBuf) : null;
  if (!bytes || bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50) {
    bytes = null;
  }
  var json = JSON.stringify(card);
  var b64 = bytesToBase64(utf8Bytes(json));
  var textData = utf8Bytes('chara\0' + b64);
  var chunk = makeChunk('tEXt', textData);
  var sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!bytes) {
    // 没有头像：造一张 1x1 透明 PNG
    var ihdrData = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
    var ihdr = makeChunk('IHDR', ihdrData);
    // 1x1 纯透明：扫描行 = 过滤字节 0 + RGBA(0,0,0,0)
    var rawPixels = new Uint8Array([0, 0, 0, 0, 0]);
    // zlib 头 + deflate stored 块（BFINAL=1, BTYPE=00, LEN, NLEN）
    var stored = new Uint8Array(2 + 5 + rawPixels.length);
    stored[0] = 0x78; stored[1] = 0x01;
    stored[2] = 0x01;
    stored[3] = rawPixels.length & 0xff;
    stored[4] = (rawPixels.length >> 8) & 0xff;
    stored[5] = (~rawPixels.length) & 0xff;
    stored[6] = ((~rawPixels.length) >> 8) & 0xff;
    stored.set(rawPixels, 7);
    var idat = makeChunk('IDAT', stored);
    var iend = makeChunk('IEND', new Uint8Array(0));
    var total = new Uint8Array(8 + ihdr.length + chunk.length + idat.length + iend.length);
    var p = 0;
    total.set(new Uint8Array(sig), 0); p += 8;
    total.set(ihdr, p); p += ihdr.length;
    total.set(chunk, p); p += chunk.length;
    total.set(idat, p); p += idat.length;
    total.set(iend, p);
    return total.buffer;
  }
  // 在 IHDR 之后插入 tEXt
  var pos = 8;
  var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  var firstLen = dv.getUint32(pos);
  var insertAt = pos + 12 + firstLen;
  var out = new Uint8Array(bytes.length + chunk.length);
  out.set(bytes.subarray(0, insertAt), 0);
  out.set(chunk, insertAt);
  out.set(bytes.subarray(insertAt), insertAt + chunk.length);
  return out.buffer;
}

async function importPngFallback(card, avatarBlob, animatedBlob) {
  var pngBlob = animatedBlob || await ensureAvatarPng(avatarBlob);
  // 没有可用头像时别落一张 1x1 透明图（原生列表里就是一块空白），改用占位头像
  if (!pngBlob) pngBlob = await makePlaceholderAvatar((card && card.data && card.data.name) || '');
  var pngBuf = pngBlob ? await pngBlob.arrayBuffer() : null;
  var merged = embedCardInPng(pngBuf, card);
  var blob = new Blob([merged], { type: 'image/png' });
  var fd = new FormData();
  fd.append('avatar', blob, 'card.png');
  fd.append('file_type', 'png');
  var res = await fetch('/api/characters/import', { method: 'POST', headers: formHeaders(), body: fd });
  if (!res.ok) throw new Error('PNG 导入失败 HTTP ' + res.status);
  var j = null;
  try { j = await res.json(); } catch (e) { j = null; }
  if (j && j.error) throw new Error('PNG 导入被拒绝：' + j.error);
  return fixAvatarExt((j && j.file_name) || null);
}

// ------------------------------- 判重 -------------------------------------
var LIB_CACHE = { at: 0, chars: null, index: null };

async function library(force) {
  var now = Date.now();
  if (!force && LIB_CACHE.chars && now - LIB_CACHE.at < 20000) return LIB_CACHE.chars;
  // 优先用前端已加载的角色列表：手机上调 /api/characters/all 一次就是几十 MB，光解析就要好几秒
  var chars = charsFromCtx();
  if (!chars.length) chars = await listCharacters();
  LIB_CACHE.chars = chars;
  LIB_CACHE.at = now;
  var index = {};
  chars.forEach(function (c) {
    var d = cardDataOf(c);
    try {
      var fp = fpFullOf(d.name, d.first_mes || '', d.description || '');
      if (fp && !index[fp]) index[fp] = c;
    } catch (e) { /* ignore */ }
  });
  LIB_CACHE.index = index;
  return chars;
}

// 新建的卡直接塞进前端角色列表：这样「一键聊天」能按 avatar 拿到索引，
// 又不用在手机上整库重拉一遍（那是导入结束卡很久的根源）。
// 按酒馆角色对象的真实结构造一份（顶层有 name/description/first_mes，外加 data），
// 只塞 { avatar, name: 文件名, data } 是不行的：原生列表会只显示图片和文件名，正文全空。
function buildCtxCharFromCard(av, card) {
  var d = (card && card.data) || {};
  var obj = {};
  ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example',
    'creatorcomment', 'creator_notes', 'system_prompt', 'post_history_instructions',
    'alternate_greetings', 'tags', 'creator', 'character_version', 'extensions']
    .forEach(function (k) { if (d[k] !== undefined) obj[k] = d[k]; });
  obj.name = String(d.name || av);
  obj.avatar = String(av);
  obj.chat = '';
  obj.create_date = new Date().toISOString();
  obj.data = d;
  return obj;
}

// 校验时已经读过这张卡的对象，建完直接复用，省一次 /api/characters/get。
var VERIFY_CACHE = {};

// 建卡/改卡之后，把前端角色列表里这一项换成宿主返回的完整对象。
// 用单卡 /api/characters/get（几十 KB），比整库 /api/characters/all 便宜得多。
async function syncCtxChar(avatar, card, pre) {
  try {
    var S = st();
    if (!S || !Array.isArray(S.characters) || !avatar) return false;
    var av = String(avatar);
    var full = pre && (pre.name || pre.data) ? pre : null;
    var hit = full ? null : VERIFY_CACHE[av];
    if (hit && (Date.now() - hit.at) < 120000) { full = hit.char; delete VERIFY_CACHE[av]; }
    try { if (!full) full = await fetchCharacterFullLight(av); } catch (e) { full = null; }
    if (!full || !(full.name || full.data)) { if (!card) return false; full = buildCtxCharFromCard(av, card); }
    var idx = -1;
    for (var i = 0; i < S.characters.length; i++) {
      if (String(S.characters[i].avatar || '') === av) { idx = i; break; }
    }
    if (idx >= 0) S.characters[idx] = full;
    else S.characters.push(full);
    return true;
  } catch (e2) { return false; }
}

function invalidateLibrary() {
  LIB_CACHE.at = 0;
  LIB_CACHE.chars = null;
  LIB_CACHE.index = null;
}

// 批量导入时不整库重拉：把刚建好的卡直接追加进缓存，供批内查重/avatar 解析用。
function registerCharCache(avatar, card) {
  var av = normalizeAvatar(avatar);
  if (!av) return;
  var chars = LIB_CACHE.chars || [];
  if (!findCharByAvatar(chars, av)) {
    chars.push({ avatar: av, name: av, data: card.data });
  }
  LIB_CACHE.chars = chars;
  LIB_CACHE.at = Date.now();
  if (LIB_CACHE.index) {
    try {
      var d = card.data || {};
      var fp = fpFullOf(d.name, d.first_mes || '', d.description || '');
      if (fp && !LIB_CACHE.index[fp]) LIB_CACHE.index[fp] = findCharByAvatar(chars, av);
    } catch (e) { /* ignore */ }
  }
}

// 卡被删掉后，把它从本地缓存里摘掉，免得下一轮查重还被这张幽灵卡骗过去
function unregisterCharCache(avatar, card) {
  var av = normalizeAvatar(avatar);
  if (!av) return;
  // 用 splice 原地删，别给 S.characters 换新数组：UI 那边可能还握着旧引用
  try { dropCharFromCtx(av); } catch (e0) { /* ignore */ }
  if (Array.isArray(LIB_CACHE.chars)) {
    for (var i = LIB_CACHE.chars.length - 1; i >= 0; i--) {
      if (String(LIB_CACHE.chars[i].avatar || '') === av) LIB_CACHE.chars.splice(i, 1);
    }
  }
  try {
    var d = (card && card.data) || {};
    var fp = d.name ? fpFullOf(d.name, d.first_mes || '', d.description || '') : '';
    if (fp && LIB_CACHE.index && LIB_CACHE.index[fp] &&
        String(LIB_CACHE.index[fp].avatar || '') === av) delete LIB_CACHE.index[fp];
  } catch (e2) { /* ignore */ }
}

// 只在需要时单独取一张卡的完整内容（编辑、删除确认），不参与列表渲染。
async function fetchCharacterFull(avatar) {
  var av = String(avatar || '');
  if (!av) return null;
  var hit = await fetchCharacterFullLight(av);
  if (hit) return hit;
  // 单卡接口失败时只在已加载的前端列表里找，绝不回退整库 /api/characters/all：
  // 手机上一张大库全量返回是几十 MB，正是扫描/删除时闪退的来源。
  return findCharByAvatar(charsFromCtx(), av);
}

// 轻量版：只打 /api/characters/get 单卡，绝不退回全库列表（导入批处理里就靠它做校验）。
async function fetchCharacterFullLight(avatar) {
  var av = String(avatar || '');
  if (!av) return null;
  try {
    var res = await fetch('/api/characters/get', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ avatar_url: av })
    });
    if (!res.ok) return null;
    var j = await res.json();
    var c = null;
    if (j && j.character) c = j.character;
    else if (j && j.avatar) c = j;
    else if (j && j.data && (j.data.name || j.data.data)) c = j.data;
    else c = j;
    if (c && (c.name || c.data)) return c;
  } catch (e) { /* 单卡读不到 */ }
  return null;
}

async function resolveDup(item, card) {
  var d = card.data;
  var fpMain = fpMainOf(d.name, d.first_mes || '');
  var fpFull = fpFullOf(d.name, d.first_mes || '', d.description || '');
  var out = { fpMain: fpMain, fpFull: fpFull };

  var selfRec = getRec(item.site, item.id);
  if (selfRec) {
    out.rec = selfRec;
    out.kind = (selfRec.fpFull && selfRec.fpFull === fpFull) ? 'same' : 'update';
    return out;
  }

  var db = loadDB();
  var keys = Object.keys(db.items);
  for (var i = 0; i < keys.length; i++) {
    var r = db.items[keys[i]];
    if (!r || r.site === 'local') continue;
    if (r.fpFull && r.fpFull === fpFull) { out.kind = 'content'; out.rec = r; return out; }
  }
  for (var j = 0; j < keys.length; j++) {
    var r2 = db.items[keys[j]];
    if (!r2 || r2.site === 'local') continue;
    if (r2.fpMain && r2.fpMain === fpMain) { out.kind = 'suspect'; out.rec = r2; return out; }
  }

  await library(false);
  if (LIB_CACHE.index && LIB_CACHE.index[fpFull]) {
    out.kind = 'library';
    out.char = LIB_CACHE.index[fpFull];
    return out;
  }

  // 酒馆开了「浅角色列表」时，前端列表没有 description/first_mes，算不出指纹：
  // 名字对得上就单读这一张确认内容，避免把已有的卡又导一遍（只多一次请求）
  var nameHit = null;
  try {
    var target = fpNorm(d.name || '');
    var charsNow = LIB_CACHE.chars || [];
    for (var m = 0; m < charsNow.length && target; m++) {
      var dm = cardDataOf(charsNow[m]);
      if (fpNorm(dm.name || charsNow[m].name || '') === target) { nameHit = charsNow[m]; break; }
    }
  } catch (eName) { nameHit = null; }
  if (nameHit && nameHit.avatar && !(cardDataOf(nameHit).description || cardDataOf(nameHit).first_mes)) {
    try {
      var fullCard = await fetchCharacterFullLight(nameHit.avatar);
      if (fullCard) {
        var fd = cardDataOf(fullCard);
        var fpFullCard = fpFullOf(fd.name, fd.first_mes || '', fd.description || '');
        if (fpFullCard && fpFullCard === fpFull) {
          out.kind = 'library';
          out.char = fullCard;
          return out;
        }
        // 名字一样但内容不同：当疑似卡处理（默认也会作为新卡导入，只是提示更明确）
        out.kind = 'suspect';
        out.rec = null;
        return out;
      }
    } catch (eFull) { /* ignore */ }
  }

  out.kind = 'new';
  return out;
}

// ------------------------------- 导入 -------------------------------------
// 最后一道「酒馆能直接吃」的整形：
// 各站点原始数据字段名/类型五花八门（缺字段、null、字符串当数组、世界书条目没有 name/priority），
// 直接塞给 /api/characters/create 会出现「卡建出来了但里面是空/字段错位」。
// 这里只做补全与类型修正（不删原字段），保证交给宿主的一定是标准 V2 形状。
function stV2Shape(card) {
  var fixes = [];
  if (!card || typeof card !== 'object') return fixes;
  if (card.spec !== 'chara_card_v2' || card.spec_version !== '2.0') fixes.push('spec');
  card.spec = 'chara_card_v2';
  card.spec_version = '2.0';
  var d = card.data;
  if (!d || typeof d !== 'object' || Array.isArray(d)) d = card.data = {};
  ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example',
    'creator_notes', 'system_prompt', 'post_history_instructions', 'creator', 'character_version'
  ].forEach(function (k) {
    if (typeof d[k] !== 'string') {
      d[k] = (d[k] === null || d[k] === undefined) ? '' : String(d[k]);
      fixes.push(k + ':类型');
    }
  });
  d.name = String(d.name || '').trim() || '未命名';
  if (!String(d.character_version || '').trim()) d.character_version = '1';
  function strArr(v) {
    var arr = Array.isArray(v) ? v : (v === null || v === undefined || v === '' ? [] : [v]);
    return arr.map(function (x) {
      return String(x === null || x === undefined ? '' : (typeof x === 'object' ? (x.name || x.title || '') : x)).trim();
    }).filter(Boolean);
  }
  if (!Array.isArray(d.alternate_greetings)) fixes.push('alternate_greetings');
  d.alternate_greetings = strArr(d.alternate_greetings);
  if (!Array.isArray(d.tags)) fixes.push('tags');
  d.tags = strArr(d.tags);
  if (!d.extensions || typeof d.extensions !== 'object' || Array.isArray(d.extensions)) { d.extensions = {}; fixes.push('extensions'); }
  // 只有备用开场白、没有主开场白的卡：酒馆进去是一片白，用第一条备用顶上
  if (!String(d.first_mes || '').trim() && d.alternate_greetings.length) {
    d.first_mes = d.alternate_greetings.shift();
    fixes.push('first_mes:用备用开场白补');
  }
  var b = d.character_book;
  if (b && typeof b === 'object' && !Array.isArray(b) && Array.isArray(b.entries)) {
    var nFix = 0;
    b.entries = b.entries.filter(function (e) { return e && typeof e === 'object'; }).map(function (e, i) {
      var out = {};
      Object.keys(e).forEach(function (k) { out[k] = e[k]; });
      var keys = strArr(e.keys);
      var comment = String(e.comment || e.name || '').trim();
      if (typeof e.id !== 'number') nFix++;
      out.id = typeof e.id === 'number' ? e.id : i;
      out.keys = keys;
      out.secondary_keys = strArr(e.secondary_keys);
      out.name = comment || keys[0] || ('条目 ' + (i + 1));
      out.comment = comment || keys[0] || '';
      out.content = typeof e.content === 'string' ? e.content : String(e.content === null || e.content === undefined ? '' : e.content);
      out.constant = !!e.constant;
      out.selective = !!e.selective;
      out.insertion_order = typeof e.insertion_order === 'number' ? e.insertion_order : 100;
      out.priority = typeof e.priority === 'number' ? e.priority : 10;
      out.enabled = !(e.enabled === false || e.enabled === 0 || e.enabled === '0' || e.enabled === 'false');
      out.position = (e.position === 'after_char' || String(e.position || '').toLowerCase().indexOf('after') >= 0)
        ? 'after_char' : 'before_char';
      out.case_sensitive = !!e.case_sensitive;
      out.extensions = (e.extensions && typeof e.extensions === 'object' && !Array.isArray(e.extensions)) ? e.extensions : {};
      return out;
    });
    if (nFix) fixes.push('世界书条目:' + nFix + ' 条补字段');
    if (!String(b.name || '').trim()) b.name = d.name + ' 世界书';
  } else if (b) {
    delete d.character_book;
    fixes.push('character_book:结构不对，已丢掉');
  }
  return fixes;
}

async function buildCardForItem(item) {
  var s = SITES[item.site];
  if (!s) throw new Error('未知来源 ' + item.site);
  chLog('info', 'import', '开始取卡《' + String(item.name || item.id) + '》', { site: item.site, id: item.id });
  var doneDetail = chTimer('import', '取详情');
  var detail;
  try {
    detail = await s.detail(item);
  } catch (e) {
    chLog('error', 'import', '取详情失败《' + String(item.name || item.id) + '》', errMsg(e));
    throw e;
  }
  doneDetail({ fields: detail && typeof detail === 'object' ? Object.keys(detail).length : 0 });
  var mapped;
  if (item.site === 'missai') mapped = mapMissai(detail);
  else if (item.site === 'chub') mapped = mapChub(detail);
  else if (item.site === 'meimo') mapped = mapMeimo(detail);
  else if (item.site === 'risu') mapped = mapRisu(detail, item);
  else mapped = mapSoulai(detail.data, detail.level);
  if (!mapped.card.data.name || mapped.card.data.name === '未命名') {
    mapped.card.data.name = item.name || '未命名';
  }
  // 列表项带的作者名比详情更可靠（详情里 creator 常是数字 ID）
  if (item.author && !mapped.card.data.creator) {
    mapped.card.data.creator = item.author;
    mapped.meta.author = item.author;
    if (mapped.card.data.extensions && mapped.card.data.extensions.missai) {
      mapped.card.data.extensions.missai.authorName = item.author;
    }
  }
  applyPanelFence(mapped.card, mapped.meta);
  chLog('info', 'map', '映射完成《' + String(mapped.card.data.name) + '》', {
    site: item.site,
    desc: String(mapped.card.data.description || '').length,
    first: String(mapped.card.data.first_mes || '').length,
    book: mapped.card.data.character_book && mapped.card.data.character_book.entries ? mapped.card.data.character_book.entries.length : 0,
    imgs: (mapped.meta && mapped.meta.imageCount) || 0,
    avatar: chShortUrl(mapped.meta && mapped.meta.avatarUrl, 80)
  });
  // 正文插图落到本地图片库，并把卡里的地址换成本地路径（失败就保留外链，不影响建卡）
  if (cfg.localizeImages !== false) {
    var doneLoc = chTimer('import', '图片本地化');
    try {
      var loc = await localizeCardImages(mapped.card, mapped);
      if (loc && loc.ok) log('图片已本地化 ' + loc.ok + ' 张' + (loc.fail ? ('，失败 ' + loc.fail + ' 张') : ''));
      doneLoc({ ok: loc && loc.ok, fail: loc && loc.fail });
      if (loc && loc.fail) chLog('warn', 'import', '有 ' + loc.fail + ' 张图没下下来（卡里保留外链）');
    } catch (e) {
      warn('图片本地化失败（保留外链）', e);
      chLog('error', 'import', '图片本地化抛错（已保留外链继续建卡）', errMsg(e));
    }
  }
  // 卡里盖一个来源标记：万一记录库被清（安卓 WebView 会），能凭它把记录重建回来
  try {
    var d0 = mapped.card.data;
    d0.extensions = (d0.extensions && typeof d0.extensions === 'object') ? d0.extensions : {};
    d0.extensions.cardharbor = Object.assign({}, d0.extensions.cardharbor || {}, {
      site: item.site,
      id: String(item.id),
      name: String(d0.name || ''),
      url: siteUrlOf(item),
      at: Date.now()
    });
    // 记住头像的原地址：图库判断「哪些图是头像」时靠它，动图头像换了扩展名的副本也能认出来
    try {
      if (mapped.meta && mapped.meta.avatarUrl) d0.extensions.cardharbor.avatarUrl = String(mapped.meta.avatarUrl);
    } catch (eAv) { /* ignore */ }
  } catch (e) { /* ignore */ }
  // 交给宿主之前统一按 V2 规范整形（补字段、修类型、补世界书标题/优先级/位置）
  try {
    var fixes = stV2Shape(mapped.card);
    if (fixes && fixes.length) chLog('info', 'shape', '按 V2 规范修正 ' + fixes.length + ' 处', fixes.slice(0, 6));
  } catch (eShape) {
    warn('卡片整形失败', eShape);
    chLog('error', 'shape', '卡片整形抛错', errMsg(eShape));
  }
  return mapped;
}

function siteUrlOf(item) {
  if (item.site === 'missai') {
    return 'https://' + String(cfg.missaiHost) + '/profile?id=' + encodeURIComponent(item.id);
  }
  if (item.site === 'soulai') {
    return 'https://' + String(cfg.soulaiHost) + '/roledetail/' + item.id;
  }
  if (item.site === 'chub') {
    return 'https://chub.ai/characters/' + item.id;
  }
  if (item.site === 'meimo') {
    return meimoCardUrl(item.id);
  }
  if (item.site === 'risu') {
    return 'https://' + risu.host() + '/character/' + encodeURIComponent(item.id);
  }
  return '';
}

// 建卡/更新之后回读一遍，确认关键字段真的落到了卡上。
// 不只看“非空”：宿主截断长文本时字段仍非空，之前会误判成功。
function contentProblems(d, card) {
  d = d || {};
  var src = (card && card.data) || {};
  var problems = [];
  function checkText(key) {
    var want = String(src[key] || '').trim();
    if (!want) return;
    var got = String(d[key] || '').trim();
    if (!got) { problems.push(key + '(空)'); return; }
    // 宿主可能做首尾空白归一化，先按“明显变短”判断截断；
    // 长度几乎一致但内容不同，再用哈希兜底。
    if (want.length > 200 && got.length < Math.floor(want.length * 0.9)) {
      problems.push(key + '(截断 ' + got.length + '/' + want.length + ')');
      return;
    }
    if (want.length > 200 && got.length === want.length && hash64(got) !== hash64(want)) {
      problems.push(key + '(内容不一致)');
    }
  }
  checkText('description');
  checkText('first_mes');
  checkText('system_prompt');
  checkText('post_history_instructions');
  checkText('scenario');
  checkText('mes_example');

  var wantBook = src.character_book;
  if (wantBook) {
    var wantN = Array.isArray(wantBook.entries) ? wantBook.entries.length : 0;
    var gotN = d.character_book && Array.isArray(d.character_book.entries)
      ? d.character_book.entries.length : 0;
    if (!d.character_book) problems.push('character_book(整本丢失)');
    else if (wantN && gotN < wantN) problems.push('character_book(条目 ' + gotN + '/' + wantN + ')');
  }
  if (src.extensions && Object.keys(src.extensions).length &&
      (!d.extensions || !Object.keys(d.extensions).length)) {
    problems.push('extensions(丢失)');
  }
  return problems;
}

async function verifyCreated(avatar, card) {
  var av = normalizeAvatar(avatar);
  if (!av) return { ok: true, skipped: true };
  // 单卡读（/api/characters/get）代替整库列表：一张卡一次轻请求，几百张也不会拖垮导入速度。
  var c = await fetchCharacterFullLight(av);
  if (!c) return { ok: false, problems: ['notfound'] };
  var d = cardDataOf(c);
  if (d === c) return { ok: true, skipped: true }; // 宿主返回的是浅卡，无从判断
  VERIFY_CACHE[av] = { at: Date.now(), char: c };
  var problems = contentProblems(d, card);
  return problems.length ? { ok: false, problems: problems } : { ok: true };
}

async function resolveAvatarByName(name) {
  var chars = charsFromCtx();
  if (!chars.length) {
    // 前端列表还是空的（刚启动）：才刷一次，平时不拉整库
    try { await refreshCharacterList(); } catch (e) { /* ignore */ }
    chars = charsFromCtx();
  }
  if (!chars.length) {
    try { chars = await listCharacters(); } catch (e2) { chars = []; }
  }
  for (var i = 0; i < chars.length; i++) {
    if (cardDataOf(chars[i]).name === name && chars[i].avatar) return chars[i].avatar;
  }
  return null;
}

// 本会话里由扩展新建出来的头像文件。只用来做“同名重复卡”清理：
// 绝不删用户自己原有的卡，只删这次导入过程中多出来的那几张。
var SESSION_NEW = {};

async function finishCreatedAvatar(avatar, card) {
  if (avatar) {
    SESSION_NEW[normalizeAvatar(avatar)] = Date.now();
    registerCharCache(avatar, card);
    await syncCtxChar(avatar, card);
  }
  return avatar;
}

// 同一次导入最多只留一张：上一轮如果已经建了一张同名同内容的卡（典型情况是手机端
// 动图编码太慢，先落了一张单帧卡），这一轮拿到真正的动图卡后，把上一轮那张
// 没有聊天的副本删掉，避免库里两张同名卡共存。
async function dedupeSameNameCards(card, keepAvatar) {
  var keep = normalizeAvatar(keepAvatar);
  var d = (card && card.data) || {};
  if (!keep || !d.name) return 0;
  var fpWant = fpFullOf(d.name, d.first_mes || '', d.description || '');
  if (!fpWant) return 0;
  var list = charsFromCtx();
  var victims = [];
  for (var i = 0; i < list.length; i++) {
    var av = String(list[i].avatar || '');
    if (!av || av === keep) continue;
    if (!SESSION_NEW[av]) continue;              // 只动本会话新建出来的卡
    var dd = cardDataOf(list[i]);
    if (fpNorm(dd.name || list[i].name || '') !== fpNorm(d.name)) continue;
    if (!(dd.first_mes || dd.description)) continue; // 浅卡判断不了内容，宁可不删
    if (fpFullOf(dd.name || d.name, dd.first_mes || '', dd.description || '') !== fpWant) continue;
    // 有没有聊天记录：前端列表不一定带 chat 字段，删之前单卡读一次确认，带聊天的一律不动
    var chatName = String(list[i].chat || '');
    if (!chatName) {
      try {
        var fullC = await fetchCharacterFullLight(av);
        if (fullC) chatName = String(fullC.chat || (fullC.data && fullC.data.chat) || '');
        else chatName = '?'; // 读不到就别删，宁可留一张
      } catch (eC) { chatName = '?'; }
    }
    if (chatName) continue;
    victims.push(av);
  }
  var removed = 0;
  for (var j = 0; j < victims.length; j++) {
    try {
      await deleteCharacter(victims[j], true);
      unregisterCharCache(victims[j], card);
      delete SESSION_NEW[victims[j]];
      removed++;
    } catch (e) { /* 删不掉就留着，下次再清 */ }
  }
  if (removed) {
    try { flash('已清掉 ' + removed + ' 张同名的重复卡，只保留刚导入的这张', 4200, 'info'); } catch (e2) { /* ignore */ }
  }
  return removed;
}

async function createWithFallback(card, avatarBlob, tok) {
  // 超时 / 手动停止之后，被 withAbort 放弃的那次 importOne 其实还在后台跑。
  // 它要是接着建卡，用户看到的是「失败」，角色库里却凭空多一张。
  // 建卡是所有分支的唯一出口，所以拦在这里最省事。
  if (tok && tok.aborted) throw new Error('这张卡已作废（导入被停止/超时），不建卡');
  var animated = avatarBlob && avatarBlob.__apng;

  // 动图优先走 PNG 卡导入：create/edit 会在 Rust 端把多帧重新编码成单帧 PNG，
  // 只有 /api/characters/import 是 chunk 级重写，能保留 APNG 的 acTL/fcTL/fdAT。
  if (animated) {
    var avA = null;
    try {
      avA = normalizeAvatar(await importPngFallback(card, avatarBlob, animated));
      if (!avA) avA = await resolveAvatarByName(card.data.name);
    } catch (e) {
      warn('APNG 导入报错，先确认是不是已经落库了', e);
      try { avA = normalizeAvatar(await bindAvatarFor(card, '')); } catch (e0) { avA = null; }
    }
    if (avA) {
      // 卡一落库就登记：后面校验/回读哪怕出错，重试时也能查到这张、不会再建第二张
      registerCharCache(avA, card);
      await syncCtxChar(avA, card);
      var va = await verifyCreated(avA, card);
      if (va.ok || va.skipped) return finishCreatedAvatar(avA, card);
      if (va.problems && va.problems.indexOf('notfound') >= 0) {
        var byName = await resolveAvatarByName(card.data.name);
        if (!byName) {
          // 宿主写盘有延迟，等一拍再找（不重建，避免同名双卡）
          await yieldToUi();
          byName = await resolveAvatarByName(card.data.name);
        }
        if (byName) return finishCreatedAvatar(byName, card);
      }
      warn('APNG 导入结果校验失败（' + ((va.problems || []).join(',') || 'unknown') + '）');
      var goneA = false;
      try { await deleteCharacter(avA, true); goneA = true; } catch (e2) { warn('清理 APNG 半成品失败', e2); }
      unregisterCharCache(avA, card);
      if (!goneA) {
        // 删不掉就别再建一张：同名双卡比“内容校验没过”更难收拾，留着这张等手动处理
        try { if (await fetchCharacterFullLight(avA)) return finishCreatedAvatar(avA, card); } catch (e3) { /* ignore */ }
        return finishCreatedAvatar(avA, card);
      }
    }
  }

  var avatar = null;
  var viaPng = false;
  if (!avatar) {
    try {
      avatar = normalizeAvatar(await createCharacter(card, avatarBlob));
    } catch (e2) {
      warn('创建接口不可用，改用 PNG 内嵌导入', e2);
      viaPng = true;
    }
  }
  if (avatar && !viaPng) {
    registerCharCache(avatar, card);
    await syncCtxChar(avatar, card);
    var v = await verifyCreated(avatar, card);
    if (!v.ok && v.problems.indexOf('notfound') >= 0) {
      // 建卡成功了但宿主回的文件名对不上（或干脆没这文件）：先按卡名在角色列表里找回，
      // 找得到就不删卡，只把 avatar 换成正确的那张
      var byName2 = await resolveAvatarByName(card.data.name);
      if (byName2) {
        warn('建卡接口回的 avatar 无效（' + avatar + '），按卡名找回 ' + byName2);
        avatar = byName2;
      } else {
        avatar = null;
        viaPng = true;
      }
    } else if (!v.ok) {
      warn('建卡结果校验失败（' + v.problems.join(',') + '）');
      var goneS = false;
      try { await deleteCharacter(avatar, true); goneS = true; } catch (e3) { warn('清理半成品失败', e3); }
      unregisterCharCache(avatar, card);
      if (!goneS) {
        try { if (await fetchCharacterFullLight(avatar)) return finishCreatedAvatar(avatar, card); } catch (e5) { /* ignore */ }
        return finishCreatedAvatar(avatar, card);
      }
      avatar = null;
      viaPng = true;
    }
  }
  if (!avatar) {
    try {
      avatar = normalizeAvatar(await importPngFallback(card, avatarBlob, animated));
    } catch (e4) {
      throw new Error('导入失败：' + errMsg(e4));
    }
  }
  if (!avatar) {
    // 兜底：宿主没回文件名时，按卡名在前端角色列表里找一次（只刷一次列表，不整库枚举）
    avatar = await resolveAvatarByName(card.data.name);
  }
  return finishCreatedAvatar(avatar, card);
}

async function updateExisting(rec, card, avatarBlob) {
  var chars = await library(false);
  var oldChar = findCharByAvatar(chars, rec.avatar);
  if (!oldChar) {
    return { mode: 'recreate' };
  }
  try {
    if (avatarBlob && avatarBlob.__apng) {
      throw new Error('动图头像需保留动画，改走 APNG 导入重建');
    }
    await editCharacter(card, avatarBlob, rec.avatar, oldChar);
    invalidateLibrary();
    // 不整库重拉：单读这一张，把前端列表里那一项换成宿主返回的完整对象
    // （顶层 name/description/first_mes 都要有，否则原生列表只显示图片和文件名）
    await syncCtxChar(rec.avatar, card);
    // 更新接口也可能悄悄截断长正文；校验失败就走下面的删除重建兜底。
    var v = await verifyCreated(rec.avatar, card);
    if (!v.ok && !v.skipped) {
      throw new Error('更新后校验失败：' + (v.problems || []).join('、'));
    }
    return { mode: 'edit', avatar: rec.avatar };
  } catch (e) {
    warn('原地更新失败，改为删除后重建（聊天保留）', e);
    await deleteCharacter(rec.avatar, true);
    invalidateLibrary();
    var avatar = await createWithFallback(card, avatarBlob);
    return { mode: 'replace', avatar: avatar, error: errMsg(e) };
  }
}

function recFromMapped(item, mapped, avatar, extra) {
  var d = mapped.card.data;
  var rec = {
    site: item.site,
    id: String(item.id),
    name: d.name,
    author: mapped.meta.author || '',
    url: siteUrlOf(item),
    rev: mapped.meta.rev || String(item.rev || ''),
    level: mapped.meta.level || '',
    fpMain: fpMainOf(d.name, d.first_mes || ''),
    fpFull: fpFullOf(d.name, d.first_mes || '', d.description || ''),
    avatar: avatar || '',
    // 站点封面原图：卡还没绑上（或头像文件丢了）时，记录列表先拿它顶上
    cover: (mapped.meta && mapped.meta.avatarUrl) || '',
    chars: (d.tags || []).length,
    hasBook: !!d.character_book,
    // 正文插图数量：记录列表拿它显示「图 N」并给出查看入口
    imgCount: (mapped.meta && mapped.meta.imgCount) || 0,
    imgVer: (typeof IMG_RULE_VER === 'number' ? IMG_RULE_VER : 2),
    // 列表渲染只读这里的快照，不去碰角色卡本体（卡多时不卡顿）
    tags: (d.tags || []).slice(0, 8).map(function (t) { return String(t); }),
    desc: clip(htmlToText(String(d.description || '')).replace(/\s+/g, ' ').trim(), 160),
    at: Date.now(),
    updatedAt: Date.now(),
    mapVer: mapVersionOf(item.site),
    warnings: (mapped.meta && mapped.meta.warnings) || []
  };
  if (extra) Object.keys(extra).forEach(function (k) { rec[k] = extra[k]; });
  return rec;
}

// opts.mode: 'skip'（默认，遇重复跳过） | 'force'（重复也导入一张新卡）
async function importOne(item, opts) {
  opts = opts || {};
  var tok = opts.token || null;
  var out = { ok: false, status: 'error', msg: '', item: item, avatar: null, name: item.name };

  var mapped;
  try {
    mapped = await buildCardForItem(item);
  } catch (e) {
    out.msg = '取详情失败：' + errMsg(e);
    return out;
  }
  var card = mapped.card;
  out.name = card.data.name;

  var dup;
  try {
    dup = await resolveDup(item, card);
  } catch (e) {
    dup = { kind: 'new' };
  }

  // 内容没变但卡里的正文图还没落到本地库（上次下载失败 / 旧版本导入）：
  // 这种也要重写一遍，否则会一直“内容未变化，已跳过”，图片永远补不上。
  var needLocalize = false;
  if (dup.kind === 'same' && dup.rec && Number(dup.rec.imgCount) > 0 && cfg.localizeImages !== false) {
    try {
      var curCh = await fetchCharacterFull(dup.rec.avatar);
      var curD = curCh ? cardDataOf(curCh) : null;
      var curM = curD && curD.extensions && curD.extensions.missai;
      if (curM && Number(curM.imgLocalized || 0) < Number(curM.imgCount || 0)) needLocalize = true;
    } catch (e) { /* 读不到就按原逻辑跳过 */ }
  }

  var avatarBlob = null;
  async function avatar() {
    if (avatarBlob === null) {
      // 站点的「整卡 PNG」不一定存在（只有 V3 的卡、部分关闭导出的卡都是 403），
      // 失败就依次退到卡内 icon 素材 / 列表封面，别直接掉到占位头像。
      var tryList = [mapped.meta.avatarUrl].concat(mapped.meta.avatarFallbacks || []);
      avatarBlob = null;
      for (var ai = 0; ai < tryList.length && !avatarBlob; ai++) {
        var au = String(tryList[ai] || '').trim();
        if (!au) continue;
        var doneAv = chTimer('avatar', '下载头像 #' + (ai + 1));
        var ab = await fetchAvatar(au, mapped.meta.referer);
        doneAv({ url: chShortUrl(au, 70), got: !!ab, bytes: ab ? ab.size : 0 });
        if (!ab) chLog('warn', 'avatar', '头像候选 #' + (ai + 1) + ' 拿不到，换下一个', chShortUrl(au, 80));
        if (ab) avatarBlob = ab;
      }
      if (avatarBlob === undefined) avatarBlob = null;
      if (!avatarBlob) chLog('error', 'avatar', '所有头像候选都失败，这张卡会没有头像', (mapped.meta.avatarFallbacks || []).length + 1 + ' 个候选');
    }
    return avatarBlob;
  }

  try {
    if (dup.kind === 'same' && (!dup.rec || mapVersionMatches(item.site, dup.rec.mapVer)) && !needLocalize) {
      var avSame = await bindAvatarFor(card, (dup.rec && dup.rec.avatar) || '');
      putRecMerged(recFromMapped(item, mapped, avSame), { force: true });
      out.ok = true; out.status = 'skip'; out.msg = '内容未变化，已跳过';
      out.avatar = avSame || null;
      chLog('info', 'import', '跳过《' + out.name + '》：内容未变化');
      return out;
    }
    if (dup.kind === 'same') dup.kind = 'update'; // 旧映射版本：即使站点没改也重写一遍字段
    chLog('debug', 'import', '去重判定 ' + dup.kind + '《' + out.name + '》');

    if (dup.kind === 'update') {
      var blobU = await avatar();
      if (cfg.updateMode === 'copy') {
        // 另存为新卡：老卡留着当存档，台账改为指向新卡
        var avCopy = await bindAvatarFor(card, await createWithFallback(card, blobU, tok));
        var prev = (dup.rec.prevAvatars || []).slice();
        if (dup.rec.avatar) prev.push(dup.rec.avatar);
        putRecMerged(recFromMapped(item, mapped, avCopy, { prevAvatars: prev }), { force: true });
        out.ok = true; out.status = 'created'; out.avatar = avCopy;
        out.msg = '站点有更新，已另存为新卡（旧版保留）';
        return out;
      }
      var r = await updateExisting(dup.rec, card, blobU);
      if (r.mode === 'recreate') {
        var av0 = await bindAvatarFor(card, await createWithFallback(card, blobU, tok));
        putRecMerged(recFromMapped(item, mapped, av0), { force: true });
        out.ok = true; out.status = 'created'; out.avatar = av0;
        out.msg = '原卡已不在库里，按新卡导入';
        return out;
      }
      var avU = await bindAvatarFor(card, r.avatar || dup.rec.avatar);
      putRecMerged(recFromMapped(item, mapped, avU), { force: true });
      out.ok = true; out.status = 'updated'; out.avatar = avU;
      out.msg = r.mode === 'edit' ? '已原地更新' : '已替换更新（聊天记录保留）';
      return out;
    }

    if (dup.kind === 'content' && opts.mode !== 'force') {
      var avC = await bindAvatarFor(card, (dup.rec && dup.rec.avatar) || '');
      putRecMerged(recFromMapped(item, mapped, avC), { force: true });
      out.ok = true; out.status = 'skip';
      out.msg = '库里已有内容相同的《' + ((dup.rec && dup.rec.name) || '') + '》，已跳过';
      out.avatar = avC || null;
      return out;
    }

    if (dup.kind === 'library' && opts.mode !== 'force') {
      var libChar = dup.char;
      var avL = await bindAvatarFor(card, libChar.avatar);
      putRecMerged(recFromMapped(item, mapped, avL), { force: true });
      out.ok = true; out.status = 'skip';
      out.msg = '角色库里已有这张卡，已登记记录';
      out.avatar = avL || null;
      return out;
    }

    var blob = await avatar();
    var doneCreate = chTimer('import', '建卡（createWithFallback）');
    var createdAv = await createWithFallback(card, blob, tok);
    doneCreate({ avatar: createdAv ? String(createdAv).slice(0, 40) : '(空)', withBlob: !!blob });
    var newAvatar = await bindAvatarFor(card, createdAv);
    if (!newAvatar) {
      chLog('error', 'import', '卡建进去了但拿不到头像文件名', out.name);
      throw new Error('卡已经建进去了，但拿不到头像文件名（无法在记录里进入/编辑），这轮先不登记');
    }
    putRecMerged(recFromMapped(item, mapped, newAvatar), { force: true });
    try { await dedupeSameNameCards(card, newAvatar); } catch (eDd) { /* 清理重复卡失败不影响导入结果 */ }
    out.ok = true; out.status = 'created'; out.avatar = newAvatar;
    out.msg = dup.kind === 'suspect' ? '名称/开场白相近但内容不同，作为新卡导入'
      : (dup.kind === 'content' ? '按你的要求重复导入了一张' : '已导入');
    chLog('info', 'import', '导入完成《' + out.name + '》', { avatar: String(newAvatar).slice(0, 40), status: out.status });
    return out;
  } catch (e) {
    // 走到这里往往是“卡已经落库了，只是后续回读/校验/登记抛了错”。
    // 直接报失败会让断点续传把这张当没导成，隔一会儿再导一次 → 同名两张卡。
    // 先按卡名/指纹在库里找回，找得到就认领成功。
    var claimed = '';
    try { if (mapped) claimed = await bindAvatarFor(card, ''); } catch (eC) { claimed = ''; }
    if (claimed && mapped) {
      try {
        putRecMerged(recFromMapped(item, mapped, claimed), { force: true });
        out.ok = true; out.status = 'created'; out.avatar = claimed;
        out.msg = '已导入（上一步报错，但卡已在库里，已认领，没有重复建卡）';
        return out;
      } catch (eD) { /* 认领登记失败就按原错误返回 */ }
    }
    out.ok = false; out.status = 'error'; out.msg = errMsg(e);
    chLog('error', 'import', '导入失败《' + String(out.name) + '》：' + out.msg, {
      site: item.site, id: item.id
    });
    return out;
  }
}

// --------------------------- 本地 JSON 角色卡导入 ---------------------------
// 有些站（妹魔都 App）没有公开接口：/prod-api 全要登录，请求还带 sign/timestamp 签名，
// 网页端域名也不一定连得上。这种就由用户自己把抓包得到的角色 JSON 存成文件丢进来，
// 扩展只做「字段映射 → 落卡 → 图片下载并本地化」，不联网抓站，手机上同样能用。
var JSON_GROUPS = {
  name: ['name', 'charname', 'charactername', 'rolename', 'rname', 'nickname', 'title', 'ainame', 'displayname', '名字', '名称', '角色名'],
  desc: ['description', 'desc', 'persona', 'charactersetting', 'rolesetting', 'roleprofile', 'setting', 'profile', 'intro', 'introduction', 'background', 'backstory', 'worldsetting', '人物设定', '人设', '设定', '简介', '角色设定'],
  first: ['firstmes', 'firstmessage', 'opening', 'openingline', 'greeting', 'welcome', 'firstchat', 'firstsay', '开场白', '首条消息', '初始对话'],
  example: ['mesexample', 'exampledialogue', 'examplemessages', 'examples', 'example', 'dialogue', 'dialogues', '示例对话', '对话示例'],
  scenario: ['scenario', 'scene', 'worldscene', '情节', '场景', '剧情背景'],
  personality: ['personality', 'traits', 'personalitytags', 'character', '性格', '性格标签'],
  tags: ['tags', 'taglist', 'labels', 'keywords', '标签', '关键词'],
  avatar: ['avatar', 'avatarurl', 'headimage', 'headimg', 'avatarimage', 'headicon', 'image', 'img', 'cover', 'icon', 'portrait', '头像', '封面'],
  images: ['images', 'pics', 'pictures', 'piclist', 'gallerys', 'gallery', 'album', 'illustrations', 'photos', '图片', '插图', '立绘']
};

function jsonNormKey(k) {
  return String(k === undefined || k === null ? '' : k).toLowerCase().replace(/[\s_\-\.]/g, '');
}

function jsonMatcher(group) {
  var set = Object.create(null);
  (JSON_GROUPS[group] || []).forEach(function (k) { set[jsonNormKey(k)] = 1; });
  return set;
}

// 在对象里按「字段名同义词」找值：先看这一层，再往下钻两层（很多接口是 data.role.xxx 套着）
function jsonLookup(obj, group, depth) {
  var set = jsonMatcher(group);
  depth = depth === undefined ? 3 : depth;
  var queue = [{ o: obj, d: 0 }];
  while (queue.length) {
    var cur = queue.shift();
    var o = cur.o;
    if (!o || typeof o !== 'object') continue;
    var keys = Object.keys(o);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var v = o[k];
      if (set[jsonNormKey(k)] && v !== null && v !== undefined && v !== '' &&
          (typeof v !== 'object' || Array.isArray(v))) return v;
    }
    if (cur.d >= depth) continue;
    for (var j = 0; j < keys.length; j++) {
      var cv = o[keys[j]];
      if (cv && typeof cv === 'object') queue.push({ o: cv, d: cur.d + 1 });
    }
  }
  return '';
}

function jsonText(v) {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) {
    return v.map(function (x) { return typeof x === 'object' ? JSON.stringify(x) : String(x); }).join('\n\n').trim();
  }
  if (typeof v === 'object') return JSON.stringify(v, null, 2);
  return String(v).trim();
}

function jsonTagList(v) {
  if (!v) return [];
  if (Array.isArray(v)) {
    return v.map(function (t) { return typeof t === 'object' ? (t.name || t.tag || t.title || '') : String(t); })
      .map(function (t) { return String(t).trim(); }).filter(Boolean);
  }
  return String(v).split(/[,，、|;；\s]+/).map(function (t) { return t.trim(); }).filter(Boolean);
}

var JSON_IMG_URL_RE = /https?:\/\/[^\s"'<>\\)]+?\.(?:png|jpe?g|webp|gif|bmp)(?:\?[^\s"'<>]*)?/gi;
var JSON_IMG_DATA_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+\/=]{40,}/gi;

// 把整份 JSON 里出现的图片全捞出来（接口字段名五花八门，靠字段名猜不如全量扫一遍）
function jsonCollectImages(raw) {
  var out = [], seen = Object.create(null);
  function push(u, alt) {
    u = String(u || '').trim().replace(/&amp;/g, '&');
    if (!u || seen[u]) return;
    seen[u] = 1;
    out.push({ url: u, alt: alt || ('图' + (out.length + 1)), from: 'json' });
  }
  var str = '';
  try { str = JSON.stringify(raw); } catch (e) { str = ''; }
  // 1) 先按字段名收：images / pics / gallery 这类常见字段（很多接口的图地址不带扩展名，正则抓不到）
  var named = jsonLookup(raw, 'images');
  if (Array.isArray(named)) {
    named.forEach(function (x) {
      if (!x) return;
      if (typeof x === 'string') push(x);
      else if (typeof x === 'object') push(x.url || x.src || x.image || x.pic || x.path || '', x.name || x.title || '');
    });
  } else if (typeof named === 'string') {
    push(named);
  }
  // 2) 再全量扫一遍：带扩展名的图片地址 + base64 内嵌图，兜住字段名不认识的接口
  JSON_IMG_URL_RE.lastIndex = 0;
  var m;
  while ((m = JSON_IMG_URL_RE.exec(str)) !== null) push(m[0]);
  JSON_IMG_DATA_RE.lastIndex = 0;
  while ((m = JSON_IMG_DATA_RE.exec(str)) !== null) push(m[0]);
  return out;
}

function jsonImageBlock(list) {
  if (!list || !list.length) return '';
  return list.map(function (im, i) {
    return '![' + (im.alt || ('图' + (i + 1))) + '](' + im.url + ')';
  }).join('\n');
}

// 兜底：字段名全对不上时，把顶层能读的标量按「键: 值」排出来当人设，至少不丢内容
function jsonFallbackText(raw, skipSet) {
  var lines = [];
  function walk(o, prefix, depth) {
    if (!o || typeof o !== 'object' || depth > 2) return;
    Object.keys(o).forEach(function (k) {
      var v = o[k];
      if (v === null || v === undefined) return;
      if (typeof v === 'object') { walk(v, prefix ? prefix + '.' + k : k, depth + 1); return; }
      var key = jsonNormKey(k);
      if (skipSet && skipSet[key]) return;
      var s = String(v).trim();
      if (!s || s.length > 4000) return;
      if (depth > 2) return;
      lines.push('**' + (prefix ? prefix + '.' + k : k) + '**：' + s);
    });
  }
  walk(raw, '', 0);
  return lines.slice(0, 60).join('\n\n');
}

function blobFromDataUri(uri) {
  var m = String(uri || '').match(/^data:([^;,]*)(;base64)?,([\s\S]*)$/);
  if (!m) return null;
  try {
    var mime = m[1] || 'image/png';
    var bytes = m[2] ? base64Bytes(m[3]) : utf8Bytes(decodeURIComponent(m[3]));
    return new Blob([bytes], { type: mime });
  } catch (e) { return null; }
}

// 把一份 JSON 变成酒馆 CCv2 卡；同时给出头像地址、图片张数等元信息
function jsonToCard(raw, srcName) {
  var base = null;
  var isV2 = raw && typeof raw === 'object' && raw.data && typeof raw.data === 'object';
  if (isV2) base = raw.data;

  var name = String(base && base.name || jsonLookup(raw, 'name') || srcName || '未命名角色').trim();
  var descRaw = base && base.description !== undefined ? base.description : jsonLookup(raw, 'desc');
  var firstRaw = base && base.first_mes !== undefined ? base.first_mes : jsonLookup(raw, 'first');
  var exRaw = base && base.mes_example !== undefined ? base.mes_example : jsonLookup(raw, 'example');
  var scRaw = base && base.scenario !== undefined ? base.scenario : jsonLookup(raw, 'scenario');
  var perRaw = base && base.personality !== undefined ? base.personality : jsonLookup(raw, 'personality');
  var tagRaw = base && base.tags !== undefined ? base.tags : jsonLookup(raw, 'tags');

  var imgs = jsonCollectImages(raw);
  var desc = jsonText(descRaw);
  if (!desc) {
    desc = jsonFallbackText(raw, null);
  }
  var avatar = '';
  var avRaw = base && base.avatar ? base.avatar : jsonLookup(raw, 'avatar');
  if (typeof avRaw === 'string') avatar = avRaw.trim();
  if (!avatar && imgs.length) avatar = imgs[0].url;
  // 头像和插图重复时不要把同一张图在正文里再放一遍（头像已经单独用在卡面上）
  var bodyImgs = imgs.filter(function (im) { return im.url !== avatar; });
  var body = desc;
  if (bodyImgs.length) body = (body ? body + '\n\n' : '') + jsonImageBlock(bodyImgs);

  var images = uniqImages(extractImages(body));
  var first = jsonText(firstRaw);
  var tags = jsonTagList(tagRaw);
  var cid = 'file_' + fpMainOf(name, first).slice(0, 16);

  var data = {
    name: name,
    description: body,
    personality: jsonText(perRaw),
    scenario: jsonText(scRaw),
    first_mes: first,
    mes_example: jsonText(exRaw),
    creator: '本地导入',
    creator_notes: '原始 JSON：\n' + (function () { try { return JSON.stringify(raw, null, 2); } catch (e) { return ''; } })(),
    character_version: String(base && base.character_version || ''),
    system_prompt: String(base && base.system_prompt || ''),
    post_history_instructions: String(base && base.post_history_instructions || ''),
    alternate_greetings: asArray(base && base.alternate_greetings).map(String),
    tags: tags,
    extensions: Object.assign({}, (base && base.extensions) || {}, {
      missai: {
        source: 'file',
        characterID: cid,
        images: images,
        imgCount: images.length,
        imgLocalized: 0,
        imgLocalFailed: 0,
        imgDir: imgLibDir()
      }
    })
  };

  var card = { spec: 'chara_card_v2', spec_version: '2.0', data: data };
  var meta = {
    avatarUrl: avatar,
    author: '本地导入',
    rev: '',
    level: '',
    imgCount: images.length,
    warnings: []
  };
  return { card: card, meta: meta, cid: cid };
}

function jsonPickCards(parsed, fileName) {
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed;
  if (typeof parsed !== 'object') return [];
  var arrKeys = ['characters', 'cards', 'list', 'items', 'data', 'rows', 'records'];
  for (var i = 0; i < arrKeys.length; i++) {
    var v = parsed[arrKeys[i]];
    if (Array.isArray(v) && v.length) return v;
    if (v && typeof v === 'object' && Array.isArray(v.list) && v.list.length) return v.list;
    if (v && typeof v === 'object' && Array.isArray(v.records) && v.records.length) return v.records;
  }
  return [parsed];
}

async function importOneJson(raw, srcName) {
  var out = { ok: false, status: 'error', msg: '', name: '' };
  var mapped;
  try { mapped = jsonToCard(raw, srcName); } catch (e) {
    out.msg = '解析失败：' + errMsg(e);
    return out;
  }
  var card = mapped.card;
  var d = card.data;
  out.name = d.name;
  var cid = mapped.cid;
  var fpFull = fpFullOf(d.name, d.first_mes || '', d.description || '');

  var old = getRec('file', cid);
  if (old && old.fpFull === fpFull && old.avatar) {
    out.ok = true; out.status = 'skip'; out.msg = '内容没变，已跳过';
    return out;
  }

  try {
    // 先把正文图落到本地图片库，再把卡里的地址换成本地路径
    var loc = { ok: 0, fail: 0 };
    try { loc = await localizeCardImages(card, mapped.meta) || loc; } catch (eL) { warn('JSON 卡存图出错', eL); }
    // 本地 JSON 卡也盖来源标记（记录库被清时能凭它重建）
    try {
      d.extensions = (d.extensions && typeof d.extensions === 'object') ? d.extensions : {};
      d.extensions.cardharbor = Object.assign({}, d.extensions.cardharbor || {}, {
        site: 'file', id: String(cid), name: String(d.name || ''), at: Date.now()
      });
    } catch (eSt) { /* ignore */ }

    var blob = null;
    if (mapped.meta.avatarUrl) {
      if (/^data:/i.test(mapped.meta.avatarUrl)) blob = blobFromDataUri(mapped.meta.avatarUrl);
      else {
        try { blob = await fetchAvatar(mapped.meta.avatarUrl, ''); } catch (eA) { blob = null; }
      }
    }

    var av = '';
    if (old && old.avatar) {
      var r = null;
      try { r = await updateExisting(old, card, blob); } catch (eU) { r = null; }
      if (r && r.mode === 'recreate') {
        // 老卡的图没了：宿主 create 不读表单字段，只能再走一次 PNG 内嵌导入
        var avR = '';
        try { avR = await importPngFallback(card, blob, null); } catch (eR2) { avR = ''; }
        if (avR) {
          av = await bindAvatarFor(card, avR);
          if (av && av !== old.avatar) { try { await deleteCharacter(old.avatar, true); } catch (eDel) { /* ignore */ } }
        }
      } else if (r && r.avatar) av = await bindAvatarFor(card, r.avatar);
    }
    // 宿主的 /api/characters/create 只认头像文件，不读表单字段（实测传了 description/first_mes 也会落成空卡），
    // 所以走「把 CCv2 塞进 PNG 的 tEXt 再导入」这条路，酒馆会自己把正文解出来。
    if (!av) {
      var avPng = '';
      try { avPng = await importPngFallback(card, blob, null); } catch (eP) { avPng = ''; }
      if (avPng) av = await bindAvatarFor(card, avPng);
    }
    if (!av) av = await bindAvatarFor(card, await createWithFallback(card, blob));
    av = ensureAvatarFile(av);
    if (!av) throw new Error('卡建进去了但拿不到头像文件名');

    var rec = {
      site: 'file',
      id: String(cid),
      name: d.name,
      author: '本地导入',
      url: '',
      rev: '',
      level: '',
      fpMain: fpMainOf(d.name, d.first_mes || ''),
      fpFull: fpFull,
      avatar: av,
      cover: /^data:/i.test(mapped.meta.avatarUrl || '') ? '' : (mapped.meta.avatarUrl || ''),
      imgCount: mapped.meta.imgCount || 0,
      imgLocalized: loc.ok || 0,
      imgLocalFailed: loc.fail || 0,
      hasBook: !!d.character_book,
      tags: (d.tags || []).slice(0, 8).map(String),
      desc: clip(htmlToText(String(d.description || '')).replace(/\s+/g, ' ').trim(), 160),
      at: Date.now(),
      updatedAt: Date.now(),
      mapVer: mapVersionOf('file'),
      warnings: []
    };
    putRecMerged(rec, { force: true });
    out.ok = true;
    out.status = old ? 'updated' : 'created';
    out.avatar = av;
    out.msg = (old ? '已更新' : '已导入') + (mapped.meta.imgCount ? ('，正文图 ' + mapped.meta.imgCount + ' 张（本地化 ' + (loc.ok || 0) + ' 张）') : '');
    return out;
  } catch (e) {
    out.msg = errMsg(e);
    return out;
  }
}

async function importJsonCards(parsed, fileName) {
  var list = jsonPickCards(parsed, fileName);
  if (!list.length) { flash('这个 JSON 里没找到角色对象'); return { created: 0, updated: 0, skipped: 0, failed: 0 }; }
  var stat = { created: 0, updated: 0, skipped: 0, failed: 0 };
  for (var i = 0; i < list.length; i++) {
    var item = list[i];
    if (!item || typeof item !== 'object') { stat.failed++; continue; }
    flash('导入 JSON 卡 ' + (i + 1) + '/' + list.length + '：' + (item.name || item.characterName || ('第 ' + (i + 1) + ' 个')) + '…', 2000, 'info');
    var r = await importOneJson(item, (fileName || '') + (list.length > 1 ? (' #' + (i + 1)) : ''));
    if (r.ok) {
      if (r.status === 'created') stat.created++;
      else if (r.status === 'updated') stat.updated++;
      else stat.skipped++;
    } else {
      stat.failed++;
      warn('JSON 卡导入失败：' + r.name + ' — ' + r.msg);
    }
  }
  try { renderRecs(); if (typeof renderLib === 'function') renderLib(); } catch (eR) { /* ignore */ }
  flash('JSON 导入完成：新增 ' + stat.created + ' 张，更新 ' + stat.updated + ' 张' +
    (stat.skipped ? ('，跳过 ' + stat.skipped) : '') + (stat.failed ? ('，失败 ' + stat.failed) : ''), 4200);
  return stat;
}

async function doImportCardJson() {
  var input = $('ch-json-file');
  var files = input && input.files ? Array.prototype.slice.call(input.files) : [];
  if (!files.length) return;
  try {
    for (var i = 0; i < files.length; i++) {
      var text = await new Promise(function (resolve, reject) {
        var fr = new FileReader();
        fr.onload = function () { resolve(String(fr.result || '')); };
        fr.onerror = function () { reject(new Error('读文件失败')); };
        fr.readAsText(files[i]);
      });
      var parsed = null;
      try { parsed = JSON.parse(text); } catch (e) {
        // 抓包工具常把响应包成一行日志（前面带时间/URL），兜底只截取第一个 { 到最后一个 }
        var a = text.indexOf('{'), b = text.lastIndexOf('}');
        if (a >= 0 && b > a) { try { parsed = JSON.parse(text.slice(a, b + 1)); } catch (e2) { parsed = null; } }
      }
      if (!parsed) { flash(files[i].name + '：不是合法 JSON', 3000); continue; }
      await importJsonCards(parsed, files[i].name.replace(/\.(json|txt)$/i, ''));
    }
  } catch (e) {
    flash('导入失败：' + errMsg(e), 3600);
  } finally {
    if (input) input.value = '';
  }
}

// ------------------------------- 记录：扫描 / 检查更新 ---------------------
// 用列表里的卡刷新记录快照（标签/简介/名字/指纹）。只动展示字段，不改 at / updatedAt，
// 免得每同步一次记录顺序就乱跳。
function refreshRecSnapshot(rec, c) {
  if (!rec || !c) return false;
  var d = cardDataOf(c);
  var changed = false;
  if (d.name && String(d.name) !== rec.name) { rec.name = String(d.name); changed = true; }
  if (d.first_mes || d.description) {
    // 先用一遍「不规范化、不正则」的轻签名判断正文到底变没变。
    // 整库对账在每次「角色列表已加载」和每次打开面板都会跑，原来这里是
    // 每张卡都做 NFKC + 两条正则 + 两次哈希 + 字符反转，500 张卡就是几十 MB 的白算。
    var srcSig = hash32(String(d.first_mes || '') + '\u0000' + String(d.description || ''));
    if (rec.fpSrc !== srcSig) {
      rec.fpSrc = srcSig;
      changed = true;
      try {
        var fp = fpFullOf(d.name, d.first_mes || '', d.description || '');
        if (fp) { rec.fpFull = fp; rec.hash = fp; }
        var fm = fpMainOf(d.name, d.first_mes || '');
        if (fm) rec.fpMain = fm;
      } catch (e) { /* ignore */ }
      if (d.description) {
        var desc = clip(String(d.description).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), 160);
        if (desc) rec.desc = desc;
      }
    } else if (!rec.desc && d.description) {
      rec.desc = clip(String(d.description).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), 160);
    }
  }
  if (Array.isArray(d.tags) && d.tags.length) {
    var tags = d.tags.slice(0, 8).map(function (t) { return String(t); });
    if ((rec.tags || []).join('|') !== tags.join('|')) { rec.tags = tags; changed = true; }
  }
  if (Array.isArray(d.tags)) rec.chars = d.tags.length;
  return changed;
}

// 扫描 = 让扩展的记录跟酒馆原生角色列表对齐：
// - 原生列表里的卡，记录里只留一条（有站点记录就用站点那条，没有才建 local）；
// - 原生里已经没有的卡：local 记录删掉，站点记录解绑保留（之后还能一键重新导入）；
// - 全程只用前端已加载的列表，不再整库 /api/characters/all、也不再逐张 /api/characters/get，
//   手机上不会再出现「扫到一半卡住/闪退」。
// 「这张卡有没有正文图」的廉价判据：只做 indexOf，不做正则 / 不深扫，
// 整库对账时给几百张卡跑也不会把主线程占住（正式的清单仍然由 cardImageList 出）。
function cardLooksImageful(d) {
  if (!d || typeof d !== 'object') return false;
  var keys = ['description', 'first_mes', 'mes_example', 'scenario', 'system_prompt', 'post_history_instructions'];
  for (var i = 0; i < keys.length; i++) {
    var t = d[keys[i]];
    if (typeof t === 'string' && (t.indexOf('<img') >= 0 || t.indexOf('![') >= 0 || t.indexOf('url(') >= 0)) return true;
  }
  var alts = asArray(d.alternate_greetings);
  for (var j = 0; j < alts.length; j++) {
    var g = alts[j];
    if (typeof g === 'string' && (g.indexOf('<img') >= 0 || g.indexOf('![') >= 0 || g.indexOf('url(') >= 0)) return true;
  }
  var exts = (d.extensions && typeof d.extensions === 'object') ? d.extensions : null;
  if (!exts) return false;
  var any = false;
  ['cardharbor', 'missai', 'soulai', 'chub', 'meimo'].forEach(function (k) {
    var e = exts[k];
    if (!e || typeof e !== 'object') return;
    if (Array.isArray(e.images) && e.images.length) any = true;
    if (Array.isArray(e.gallery) && e.gallery.length) any = true;
  });
  return any;
}

async function scanLibrary(onProgress, opts) {
  var o = opts || {};
  // 手动「扫描角色库」时先让宿主重拉一次列表：ctx.characters 常滞后于服务端，
  // 拿陈旧列表对账会把刚导入的卡判成「已删除」，越扫越少。
  if (o.chars && o.chars.length) {
    // 测试 / 指定列表
  } else if (o.fresh) {
    try { chLog('info', 'scan', '扫描前刷新宿主角色列表…'); } catch (e0) { /* ignore */ }
    try { await refreshCharacterList(); } catch (e1) { /* ignore */ }
  }
  var chars = (o.chars && o.chars.length) ? o.chars : charsFromCtx();
  if (!chars.length) chars = await listCharacters(); // 冷启动前端列表还没加载时兜一次
  if (!chars.length) return { total: 0, added: 0, removed: 0, bound: 0, unbound: 0, merged: 0, skipped: 0, kept: 0 };

  var db = loadDB();
  var items = db.items;
  var nativeByAv = {};
  chars.forEach(function (c) { if (c && c.avatar) nativeByAv[String(c.avatar)] = c; });

  var added = 0, removed = 0, bound = 0, unbound = 0, merged = 0, touched = 0, skipped = 0, kept = 0;
  var before = Object.keys(items).length;

  // 1) 本地记录：库里没有的删掉；同一张卡已经有站点记录顶着的，本地这条是重复行，合并后删掉
  Object.keys(items).forEach(function (k) {
    var r = items[k];
    if (!r || r.site !== 'local') return;
    var av = String(r.avatar || '');
    if (av && nativeByAv[av]) return;
    // 头像文件名对不上（卡被改名/重存过）：先按名字或指纹找回真卡，找到就把记录迁过去
    var hitSelf = matchRecChar(chars, r);
    if (hitSelf && hitSelf.avatar) {
      var nav = String(hitSelf.avatar);
      var prevSelf = (r.prevAvatars || []).slice();
      if (r.avatar) prevSelf.push(String(r.avatar));
      delete items[k];
      r.avatar = nav;
      r.id = nav;
      r.prevAvatars = prevSelf.slice(-5);
      r.name = String(cardDataOf(hitSelf).name || r.name || nav);
      r.updatedAt = Date.now();
      items[recKey('local', nav)] = r;
      bound++; touched++;
      return;
    }
    delete items[k];
    removed++; touched++;
  });
  var byAvatar = {};
  Object.keys(items).forEach(function (k) {
    var r = items[k];
    if (!r || !r.avatar) return;
    var cur = byAvatar[String(r.avatar)];
    if (!cur || (cur.site === 'local' && r.site !== 'local')) byAvatar[String(r.avatar)] = r;
  });
  Object.keys(items).forEach(function (k) {
    var r = items[k];
    if (!r || r.site !== 'local') return;
    var owner = byAvatar[String(r.avatar)];
    if (!owner || owner === r) return;
    // 站点记录才是这张卡的正主：把本地快照并过去，删掉重复的本地行
    if (!owner.cover && r.cover) owner.cover = r.cover;
    if (!owner.desc && r.desc) owner.desc = r.desc;
    if ((!owner.tags || !owner.tags.length) && r.tags) owner.tags = r.tags;
    if (!owner.fpFull && r.fpFull) owner.fpFull = r.fpFull;
    if (owner.fav === undefined && r.fav !== undefined) owner.fav = r.fav;
    if (owner.favAt === undefined && r.favAt !== undefined) owner.favAt = r.favAt;
    if (!owner.note && r.note) owner.note = r.note;
    if (r.at && (!owner.at || r.at < owner.at)) owner.at = r.at;
    delete items[k];
    merged++; touched++;
  });

  // 2) 站点记录：卡还在就刷新快照；卡被删了就删掉这条记录（和原生列表保持一致）
  Object.keys(items).forEach(function (k) {
    var r = items[k];
    if (!r || r.site === 'local' || !r.avatar) return;
    var av = String(r.avatar);
    var c = nativeByAv[av];
    if (c) {
      if (refreshRecSnapshot(r, c)) touched++;
      if (r.lostAt) { delete r.lostAt; touched++; }
      return;
    }
    // 卡被改名/重存过：按名字或指纹找回真卡，找到就把记录迁过去
    var hit = matchRecChar(chars, r);
    if (hit && hit.avatar) {
      var prev = (r.prevAvatars || []).slice();
      prev.push(av);
      r.prevAvatars = prev.slice(-5);
      r.avatar = String(hit.avatar);
      delete r.lostAt;
      bound++; touched++;
      refreshRecSnapshot(r, hit);
      return;
    }
    // 卡确实不在了？刚导入的卡可能还没进宿主列表（ctx.characters 落后服务端十几秒），
    // 这时候删记录 = 用户刚导入的卡在记录页凭空消失。10 分钟内更新过的记录只打 lostAt 标记，
    // 等下一次（列表已刷新）扫描再判定，宁可多留一条也不要误删。
    if (Date.now() - Number(r.updatedAt || r.at || 0) < 10 * 60 * 1000) {
      if (!r.lostAt) { r.lostAt = Date.now(); touched++; }
      kept++;
      log('扫描：保留刚更新的记录《' + (r.name || r.id) + '》，等宿主列表刷新后再对账');
      return;
    }
    delete items[k];
    removed++; touched++;
  });

  // 3) 还有没绑上的记录（老版本留下的空 avatar）：用现成列表按指纹、卡名补绑一次
  Object.keys(items).forEach(function (k) {
    var r = items[k];
    if (!r || r.avatar || r.site === 'local') return;
    var hit = matchRecChar(chars, r);
    if (hit && hit.avatar) {
      r.avatar = String(hit.avatar);
      delete r.lostAt;
      if (!r.name && hit.avatar) r.name = String(hit.avatar);
      bound++; touched++;
      refreshRecSnapshot(r, hit);
      return;
    }
    // 之前标记过「卡已没了」又找不回来的，这次直接清掉
    if (r.lostAt) { delete items[k]; removed++; touched++; }
  });

  // 4) 剩下没有对应记录的原生卡：登记成 local 记录（一张卡只会有一条）
  byAvatar = {};
  Object.keys(items).forEach(function (k) {
    var r = items[k];
    if (r && r.avatar) byAvatar[String(r.avatar)] = r;
  });
  for (var i = 0; i < chars.length; i++) {
    var c2 = chars[i];
    if (!c2 || !c2.avatar) continue;
    var av2 = String(c2.avatar);
    if (byAvatar[av2]) continue;
    var d2 = cardDataOf(c2);
    // 本扩展导入过的卡：卡里留着 cardharbor 来源标记（site/id）。这种卡必须按「站点记录」
    // 登记，而且不受「只记录带图的卡」限制 —— 用户亲手导进来的卡，记录里就该有它，
    // 否则会出现「角色库里有、记录页少一条、图库也找不到归属」的错位。
    var mk = (d2.extensions && d2.extensions.cardharbor) || null;
    if (mk && mk.site && mk.id) {
      var keyS = recKey(String(mk.site), String(mk.id));
      if (!items[keyS]) {
        var rs = localRecFromChar(c2);
        rs.site = String(mk.site);
        rs.id = String(mk.id);
        if (mk.name) rs.name = String(mk.name);
        if (mk.url) rs.url = String(mk.url);
        rs.avatar = av2;
        rs.recovered = true;   // 由扫描按卡内标记补回来的记录
        items[keyS] = rs;
        byAvatar[av2] = rs;
        added++; touched++;
        chLog('info', 'scan', '按卡内来源标记补记录：《' + rs.name + '》 → ' + rs.site + '/' + rs.id);
      } else {
        byAvatar[av2] = items[keyS];
      }
      continue;
    }
    // 「只记录带图的卡」只约束「自动登记不认识的原生卡」，不约束导入过的卡（上面已处理）。
    if (cfg.recordOnlyWithImages !== false && !cardLooksImageful(d2)) { skipped++; continue; }
    var name2 = d2.name || c2.name || '未命名';
    var hasFull = !!(d2.first_mes || d2.description);
    var fpFull2 = hasFull ? fpFullOf(name2, d2.first_mes || '', d2.description || '') : '';
    var key2 = recKey('local', av2);
    items[key2] = {
      site: 'local', id: av2, name: String(name2),
      avatar: av2, fpMain: hasFull ? fpMainOf(name2, d2.first_mes || '') : '',
      fpFull: fpFull2, hash: fpFull2,
      at: Date.now(), updatedAt: Date.now(),
      chars: (d2.tags || []).length,
      tags: (d2.tags || []).slice(0, 8).map(function (t) { return String(t); }),
      desc: d2.description ? clip(String(d2.description).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), 160) : ''
    };
    byAvatar[av2] = items[key2];
    added++; touched++;
    if (onProgress && i % 40 === 0) onProgress(i + 1, chars.length);
  }

  if (touched) { saveDB(); flushDB(); }
  else { saveDB(); }
  var summary = { total: chars.length, added: added, removed: removed, bound: bound, unbound: unbound, merged: merged, skipped: skipped, kept: kept };
  chLog('info', 'scan', '扫描角色库完成：角色 ' + chars.length + ' 张 · 记录 ' + before + '→' + Object.keys(items).length + ' 条', summary);
  return summary;
}

async function checkUpdateFor(rec) {
  if (!rec || rec.site === 'local') return null;
  var mapped = await buildCardForItem({ site: rec.site, id: rec.id, name: rec.name, rev: rec.rev });
  var d = mapped.card.data;
  var fpFull = fpFullOf(d.name, d.first_mes || '', d.description || '');
  if (rec.fpFull && fpFull === rec.fpFull) {
    if (mapped.meta.rev && mapped.meta.rev !== rec.rev) {
      rec.rev = mapped.meta.rev;
      putRec(rec);
    }
    return null;
  }
  return { rec: rec, mapped: mapped, fpFull: fpFull };
}

async function applyUpdate(found) {
  var rec = found.rec;
  var card = found.mapped.card;
  var blob = await fetchAvatar(found.mapped.meta.avatarUrl, found.mapped.meta.referer);
  if (cfg.updateMode === 'copy') {
    var avCopy = await createWithFallback(card, blob);
    var prev = (rec.prevAvatars || []).slice();
    if (rec.avatar) prev.push(rec.avatar);
    putRec(recFromMapped(rec, found.mapped, avCopy, { prevAvatars: prev }));
    return { mode: 'copy', avatar: avCopy };
  }
  var r = await updateExisting(rec, card, blob);
  var avatar = r.avatar || rec.avatar;
  if (r.mode === 'recreate') {
    avatar = await createWithFallback(card, blob);
  }
  var next = recFromMapped(rec, found.mapped, avatar, { site: rec.site, id: rec.id });
  putRec(next);
  return { mode: r.mode, avatar: avatar };
}

// ------------------------------- 记录：导出 / 导入 ------------------------
function exportRecs() {
  var db = loadDB();
  return { app: 'card-harbor', version: VERSION, exportedAt: new Date().toISOString(), items: db.items };
}

function importRecs(obj, mode) {
  if (!obj || typeof obj !== 'object' || !obj.items) throw new Error('文件里没有 items');
  var db = loadDB();
  var n = 0;
  Object.keys(obj.items).forEach(function (k) {
    var r = obj.items[k];
    if (!r || !r.site || !r.id) return;
    if (mode === 'merge' && db.items[k]) {
      // 合并：保留已有头像绑定，其余取较新
      var old = db.items[k];
      if (!old.avatar && r.avatar) old.avatar = r.avatar;
      if ((r.updatedAt || 0) > (old.updatedAt || 0)) {
        r.avatar = r.avatar || old.avatar;
        db.items[k] = r;
      }
    } else {
      db.items[k] = r;
    }
    n++;
  });
  saveDB();
  return n;
}

function clearRecs() {
  DB = emptyDB();
  saveDB();
  flushDBNow();   // 清空这种一次性动作别留在 400ms 防抖里，否则马上刷新会「复活」
}

// ------------------------------- 界面 -------------------------------------
var UI = {
  built: false,
  open: false,
  tab: 'browse',
  items: [],
  itemMap: {},
  page: 0,
  total: 0,
  kind: '',
  keyword: '',
  tag: '',
  pendingReload: false,
  loading: false,
  hasMore: false,
  searchMode: false,
  selected: {},
  status: {},
  busy: false,
  recs: [],
  pending: [],
  searchScan: 0,
  searchLastPage: 0,
  recPage: 1,
  recKw: '',
  // 随机模式：上一次抽到的页码 / 抽过几次 / 估计的池子总量（站点首屏带 total 时补上）
  randPage: 0,
  randCount: 0,
  randTotal: 0,
  randKindUsed: ''
};

function itemKey(it) {
  return String(it.site) + '|' + String(it.id);
}

// 标签是否命中：多个词用空格或逗号分隔，任一命中即算
function tagHit(it, needle) {
  if (!needle) return true;
  var tags = (it && it.tags ? it.tags : []).join(' ').toLowerCase();
  var list = String(needle).split(/[ ,，、]+/).filter(function (s) { return s; });
  if (!list.length) return true;
  for (var i = 0; i < list.length; i++) {
    if (tags.indexOf(list[i]) >= 0) return true;
  }
  return false;
}

function setStatus(text, kind) {
  var n = $('ch-browse-status');
  if (n) {
    n.textContent = text || '';
    n.className = 'ch-status' + (kind ? (' ch-status-' + kind) : '');
  }
}

function flash(text, ms, kind) {
  var n = $('ch-flash');
  if (!n) return;
  n.textContent = text || '';
  n.className = 'ch-flash show' + (kind ? (' ch-flash-' + kind) : '');
  clearTimeout(flash._t);
  flash._t = setTimeout(function () { n.className = 'ch-flash' + (kind ? (' ch-flash-' + kind) : ''); }, ms || 2600);
}

// 导入进度：常驻在底部栏，滚动列表也不会看不见
// ------------------------------ 左侧快速滑动条 ------------------------------
// 浏览 / 记录两个长列表左侧各挂一条：中间那根短棒是「拖到哪就跳到哪」，
// 点条上任意位置先直接跳过去再继续拖。可视条很细，但整条判定区有 44px 宽，
// 手指不用瞄准也能按上。
var RAIL = { el: null, thumb: null, target: null, drag: null };

function ensureRail() {
  if (RAIL.el || !document.body) return;
  var rail = el('div', 'ch-rail');
  rail.id = 'ch-rail';
  rail.hidden = true;
  rail.appendChild(el('div', 'ch-rail-bar'));
  var thumb = el('div', 'ch-rail-thumb');
  thumb.id = 'ch-rail-thumb';
  rail.appendChild(thumb);
  document.body.appendChild(rail);
  RAIL.el = rail;
  RAIL.thumb = thumb;

  rail.addEventListener('pointerdown', function (ev) {
    if (!RAIL.target) return;
    ev.preventDefault();
    ev.stopPropagation();
    RAIL.drag = { id: ev.pointerId };
    try { rail.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
    rail.classList.add('ch-rail-active');
    railSeek(ev.clientY);
  });
  rail.addEventListener('pointermove', function (ev) {
    if (!RAIL.drag || ev.pointerId !== RAIL.drag.id) return;
    ev.preventDefault();
    railSeek(ev.clientY);
  });
  function endDrag(ev) {
    if (!RAIL.drag) return;
    RAIL.drag = null;
    rail.classList.remove('ch-rail-active');
    try { rail.releasePointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
  }
  rail.addEventListener('pointerup', endDrag);
  rail.addEventListener('pointercancel', endDrag);
  window.addEventListener('resize', function () { positionRail(); });
}

function activeScrollEl() {
  if (!UI.open) return null;
  if (UI.tab === 'browse') return $('ch-scroll-browse');
  if (UI.tab === 'recs') return $('ch-scroll-recs');
  return null;
}

function positionRail() {
  ensureRail();
  if (!RAIL.el) return;
  var s = activeScrollEl();
  if (!s) { RAIL.el.hidden = true; RAIL.target = null; return; }
  var r = s.getBoundingClientRect();
  var can = s.scrollHeight - s.clientHeight;
  if (r.height < 90 || can < 8) { RAIL.el.hidden = true; RAIL.target = null; return; }
  RAIL.target = s;
  RAIL.el.hidden = false;
  RAIL.el.style.left = Math.round(r.left + 3) + 'px';
  RAIL.el.style.top = Math.round(r.top + 6) + 'px';
  RAIL.el.style.height = Math.round(r.height - 12) + 'px';
  updateRailThumb();
}

function updateRailThumb() {
  var s = RAIL.target;
  if (!s || !RAIL.el || !RAIL.thumb) return;
  var trackH = RAIL.el.clientHeight;
  var can = s.scrollHeight - s.clientHeight;
  if (can < 1) { RAIL.el.hidden = true; return; }
  var th = Math.max(32, Math.round(trackH * s.clientHeight / Math.max(1, s.scrollHeight)));
  th = Math.min(th, trackH);
  var ratio = s.scrollTop / can;
  RAIL.thumb.style.height = th + 'px';
  RAIL.thumb.style.top = Math.round((trackH - th) * ratio) + 'px';
}

function railSeek(clientY) {
  var s = RAIL.target;
  if (!s) return;
  var r = RAIL.el.getBoundingClientRect();
  var th = RAIL.thumb ? RAIL.thumb.offsetHeight : 34;
  var usable = r.height - th;
  var ratio = usable > 0 ? clamp((clientY - r.top - th / 2) / usable, 0, 1) : 0;
  s.scrollTop = ratio * (s.scrollHeight - s.clientHeight);
  updateRailThumb();
}

function bindRailScroll() {
  ['ch-scroll-browse', 'ch-scroll-recs'].forEach(function (id) {
    var s = $(id);
    if (!s || s.__chRailBound) return;
    s.__chRailBound = true;
    s.addEventListener('scroll', function () {
      if (RAIL.target !== s) return;
      updateRailThumb();
      // 内容高度变了（翻页 / 缩略图撑开 / 换来源）时轨道要重新量，
      // 不然只挪棒子会出现「条的位置和列表对不上」。
      if (s.__chRailH !== s.scrollHeight) { s.__chRailH = s.scrollHeight; positionRail(); }
    }, { passive: true });
    // 容器尺寸变化（转屏 / 宿主改布局）也跟着重排，代替原来那句 900ms 轮询
    if (typeof ResizeObserver === 'function' && !s.__chRailRO) {
      try {
        s.__chRailRO = new ResizeObserver(function () {
          if (UI.open && RAIL.target === s) positionRail();
        });
        s.__chRailRO.observe(s);
      } catch (e) { /* ignore */ }
    }
  });
}

function showProgress(done, total, text) {
  var box = $('ch-progress');
  if (!box) return;
  box.hidden = false;
  // 心跳：只要有进度在动，就刷新「忙」的时间戳，看门狗据此判断是真在干活还是卡死了
  UI.busyAt = Date.now();
  var stopBtn = $('ch-progress-stop');
  if (stopBtn) stopBtn.hidden = !((typeof IMP !== 'undefined' && IMP && IMP.running) || (typeof RESUME !== 'undefined' && RESUME && RESUME.running));
  var pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  var fill = $('ch-progress-fill');
  if (fill) fill.style.width = pct + '%';
  var txt = $('ch-progress-text');
  if (txt) {
    var line = text || '';
    if (!line) line = total ? (done + ' / ' + total + '　' + pct + '%') : '';
    txt.textContent = line;
  }
  box.classList.toggle('ch-progress-done', !!total && done >= total);
}

function hideProgress(delay) {
  clearTimeout(hideProgress._t);
  var box = $('ch-progress');
  if (!box) return;
  hideProgress._t = setTimeout(function () {
    box.hidden = true;
    box.classList.remove('ch-progress-done');
    var fill = $('ch-progress-fill');
    if (fill) fill.style.width = '0%';
  }, delay === undefined ? 4000 : delay);
}

// 导入前的确认弹层：返回 Promise<boolean>
// 只有在「别的遮罩已经开着」时才拒绝再开一层（防止重复弹窗）。
// 图库弹层自己也是 .ch-mask，不能把它算进去 —— 以前就是这么判的，
// 结果图库里点「选图删除 / 清空本卡图片」永远拿到 false，看着就是「点了没反应」。
function otherChMask() {
  var list = document.querySelectorAll('.ch-mask');
  for (var i = 0; i < list.length; i++) {
    var m = list[i];
    if (!m || !m.classList || !m.classList.contains('ch-mask-gallery')) return m;
  }
  return null;
}

// ------------------------------- 日志面板 / 自检 ---------------------------
// 「设置 → 运行日志」：环形日志的可视化 + 一键导出 + 一键体检。
// 体检会按 真实请求 → 详情 → 映射 → 图片 → 头像 的顺序跑一遍当前来源，逐步打勾/打叉。
function chLogRow(r) {
  var lv = r.lv || 'info';
  return '<div class="ch-log-row ch-log-' + esc(lv) + '">'
    + '<span class="ch-log-time">' + esc(chStamp(r.t).slice(0, 8)) + '</span>'
    + '<span class="ch-log-tag">' + esc(r.tag) + '</span>'
    + '<span class="ch-log-msg">' + esc(r.msg) + (r.data ? '<i class="ch-log-data"> ' + esc(r.data) + '</i>' : '') + '</span>'
    + '</div>';
}

function chLogDownload() {
  var text = chLogDump();
  var d = new Date();
  var name = 'card-harbor-log-' + d.getFullYear() + ch2(d.getMonth() + 1) + ch2(d.getDate()) + '-' + ch2(d.getHours()) + ch2(d.getMinutes()) + '.txt';
  try {
    var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { try { a.remove(); URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 1500);
    flash('日志已导出：' + name, 3000, 'ok');
  } catch (e) {
    copyText(text);
    flash('这个环境不能下载，已复制到剪贴板', 3000, 'warn');
  }
}

function openLogPanel() {
  if (otherChMask()) { flash('先把当前弹窗关掉再看日志', 2400, 'warn'); return Promise.resolve(); }
  return new Promise(function (resolve) {
    var mask = document.createElement('div');
    mask.className = 'ch-mask ch-log-mask';
    mask.innerHTML = ''
      + '<div class="ch-log-panel" role="dialog" aria-modal="true">'
      + '  <div class="ch-log-head">'
      + '    <div class="ch-log-title">运行日志<span class="ch-ver">v' + VERSION + '</span></div>'
      + '    <button class="ch-icon-btn" data-act="close" title="关闭">✕</button>'
      + '  </div>'
      + '  <div class="ch-log-tools">'
      + '    <select class="ch-log-sel" data-act="lv">'
      + '      <option value="debug">全部</option>'
      + '      <option value="info">常规以上</option>'
      + '      <option value="warn">只看警告</option>'
      + '      <option value="error">只看错误</option>'
      + '    </select>'
      + '    <input class="ch-log-search" data-act="q" type="search" placeholder="搜关键字（域名 / 错误 / 卡名）" />'
      + '    <label class="ch-log-prev"><input type="checkbox" data-act="prev" /> 含上次会话</label>'
      + '  </div>'
      + '  <div class="ch-log-body" data-act="body"></div>'
      + '  <div class="ch-log-foot">'
      + '    <button class="ch-btn ch-btn-mini" data-act="copy">复制全部</button>'
      + '    <button class="ch-btn ch-btn-mini" data-act="save">导出 txt</button>'
      + '    <button class="ch-btn ch-btn-mini ch-btn-ghost" data-act="clear">清空</button>'
      + '    <button class="ch-btn ch-btn-mini ch-btn-primary" data-act="close">关闭</button>'
      + '  </div>'
      + '</div>';
    document.body.appendChild(mask);

    var body = mask.querySelector('[data-act="body"]');
    var lvSel = mask.querySelector('[data-act="lv"]');
    var qInp = mask.querySelector('[data-act="q"]');
    var prevChk = mask.querySelector('[data-act="prev"]');
    var alive = true;

    function rowsFor() {
      var lv = lvSel.value;
      var q = String(qInp.value || '').trim().toLowerCase();
      var out = [];
      if (prevChk.checked && CHLOG.prev && CHLOG.prev.length) {
        out.push('<div class="ch-log-sep">上次会话（末尾 ' + CHLOG.prev.length + ' 条）</div>');
        CHLOG.prev.slice(-300).forEach(function (line) {
          if (q && String(line).toLowerCase().indexOf(q) < 0) return;
          out.push('<div class="ch-log-row"><span class="ch-log-msg">' + esc(line) + '</span></div>');
        });
        out.push('<div class="ch-log-sep">本次会话</div>');
      }
      CHLOG.buf.forEach(function (r) {
        if (CHLOG_RANK[r.lv] < CHLOG_RANK[lv]) return;
        if (q) {
          var hay = (r.tag + ' ' + r.msg + ' ' + r.data).toLowerCase();
          if (hay.indexOf(q) < 0) return;
        }
        out.push(chLogRow(r));
      });
      return out;
    }

    function paint(stick) {
      if (!alive) return;
      var rows = rowsFor();
      body.innerHTML = rows.length ? rows.join('') : '<div class="ch-log-empty">还没有日志。做一次搜索或导入再回来看看。</div>';
      if (stick !== false) body.scrollTop = body.scrollHeight;
    }

    function onRec() {
      // 只看「新日志」不重排全表太麻烦，直接重画；日志量不大（页面里已限 1500 条）
      if (!alive) return;
      var nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
      paint(nearBottom);
    }

    function close() {
      if (!alive) return;
      alive = false;
      var i = CHLOG.subs.indexOf(onRec);
      if (i >= 0) CHLOG.subs.splice(i, 1);
      document.removeEventListener('keydown', onKey);
      mask.remove();
      resolve();
    }

    function onKey(e) { if (e.key === 'Escape') close(); }

    mask.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-act]') : null;
      if (!b) { if (e.target === mask) close(); return; }
      var act = b.getAttribute('data-act');
      if (act === 'close') { close(); return; }
      if (act === 'copy') { copyText(chLogDump()); flash('已复制全部日志', 2200, 'ok'); return; }
      if (act === 'save') { chLogDownload(); return; }
      if (act === 'clear') {
        CHLOG.buf.length = 0;
        CHLOG.prev = null;
        try { localStorage.removeItem(CHLOG_KEY); } catch (e) { /* ignore */ }
        paint();
        flash('日志已清空', 2000, 'ok');
      }
    });
    lvSel.addEventListener('change', function () { paint(false); });
    qInp.addEventListener('input', function () { paint(false); });
    prevChk.addEventListener('change', function () { paint(false); });
    document.addEventListener('keydown', onKey);
    CHLOG.subs.push(onRec);
    paint();
  });
}

// 一键体检：按「列表 → 详情 → 映射 → 正文图 → 头像」跑一遍当前来源，逐步报结果
async function doSelfCheck() {
  var srcId = cfg.source || 'missai';
  var s = SITES[srcId];
  if (!s) { flash('当前来源不可用', 2600, 'warn'); return; }
  var lines = [];
  function step(okFlag, label, detail) {
    lines.push({ ok: okFlag, text: (okFlag ? '✔ ' : '✘ ') + label + (detail ? '：' + detail : '') });
    chLog(okFlag ? 'info' : 'error', 'check', (okFlag ? '✔ ' : '✘ ') + label, detail || '');
    flash((okFlag ? '✔ ' : '✘ ') + label, 2200, okFlag ? 'ok' : 'error');
  }
  if (!$('ch-log-info')) { /* 面板没挂上也照跑 */ }
  var info = $('ch-log-info');
  function showInfo(text) { if (info) info.textContent = text; }

  flash('开始体检 ' + (s.label || srcId) + '…', 2600, 'info');
  chLog('info', 'check', '==== 开始体检：' + (s.label || srcId) + ' ====', { version: VERSION, transport: cfg.transport, host: location.origin });

  // 0. 环境
  step(true, '环境', 'v' + VERSION + '　通道=' + cfg.transport + '　来源=' + (s.label || srcId));

  // 1. 列表
  var items = [];
  try {
    var t0 = Date.now();
    var r = await s.list('all', 1, '', 5);
    if (!r || !r.ok) step(false, '取列表', (r && r.error) || '失败');
    else {
      items = r.items || [];
      step(items.length > 0, '取列表', items.length + ' 条　' + (Date.now() - t0) + 'ms　通道=' + (r.transport || '?'));
    }
  } catch (e) { step(false, '取列表', errMsg(e)); }

  // 2. 详情
  var detail = null, item = items[0];
  if (item) {
    try {
      var t1 = Date.now();
      detail = await s.detail(item);
      step(!!detail, '取详情 #' + item.id, '《' + String((detail && (detail.name || (detail.data && detail.data.name))) || item.name) + '》　' + (Date.now() - t1) + 'ms');
    } catch (e) { step(false, '取详情 #' + item.id, errMsg(e)); }
  } else {
    step(false, '取详情', '没有可用的列表项，跳过');
  }

  // 3. 映射 + 整形（图片本地化临时关掉，只验结构）
  var mapped = null;
  if (item && detail) {
    try {
      var keepLocal = cfg.localizeImages;
      cfg.localizeImages = false;
      try { mapped = await buildCardForItem(item); } finally { cfg.localizeImages = keepLocal; }
      var cd = mapped.card.data;
      var probs = contentShapeProblems(cd);
      step(probs.length === 0, '映射成酒馆卡',
        '名=' + String(cd.name).slice(0, 16) + '　正文' + String(cd.description || '').length + '字　开场' +
        String(cd.first_mes || '').length + '字　世界书' +
        (cd.character_book && cd.character_book.entries ? cd.character_book.entries.length : 0) + '条' +
        (probs.length ? '　问题：' + probs.join('、') : ''));
    } catch (e) { step(false, '映射成酒馆卡', errMsg(e)); }
  }

  // 4. 正文图
  if (mapped) {
    var src = String(mapped.card.data.description || '') + String(mapped.card.data.first_mes || '');
    var m1 = src.match(/<img[^>]*src=["']([^"']+)["']/i) || src.match(/!\[[^\]]*\]\(([^)]+)\)/);
    var imgUrl = m1 ? m1[1] : '';
    if (!imgUrl) step(true, '正文图片', '这张卡正文没图，跳过');
    else {
      try {
        var dl = await downloadImageOnce(imgUrl);
        step(!!(dl && dl.b64), '正文图片', dl ? (dl.bytes + 'B　通道=' + dl.channel) : '下载失败　' + chShortUrl(imgUrl, 60));
      } catch (e) { step(false, '正文图片', errMsg(e) + '　' + chShortUrl(imgUrl, 60)); }
    }
  }

  // 5. 头像
  if (mapped) {
    var cands = [mapped.meta.avatarUrl].concat(mapped.meta.avatarFallbacks || []).filter(Boolean);
    if (!cands.length) step(false, '头像', '没有任何候选地址');
    else {
      var got = null;
      for (var i = 0; i < cands.length && !got; i++) {
        try { got = await fetchAvatar(String(cands[i]), mapped.meta.referer); } catch (e) { got = null; }
      }
      step(!!got, '头像', got ? (got.size + 'B　候选 ' + cands.length + ' 个中第 1 个可用') : ('全部失败（' + cands.length + ' 个候选）'));
    }
  }

  var okN = lines.filter(function (x) { return x.ok; }).length;
  var head = '体检结果 ' + okN + '/' + lines.length + ' 项通过';
  showInfo(head + '　（详细过程见日志）');
  chLog(okN === lines.length ? 'info' : 'warn', 'check', '==== ' + head + ' ====');
  await openLogPanel();
}

// 结构体检用：V2 卡必须有的东西 + 常见「能导入但聊不了」的坑
function contentShapeProblems(d) {
  var p = [];
  if (!d) return ['没有 data'];
  if (!String(d.name || '').trim()) p.push('无名字');
  if (!String(d.description || '').trim()) p.push('正文为空');
  if (!String(d.first_mes || '').trim() && !(d.alternate_greetings || []).length) p.push('没有开场白');
  if (d.tags && !Array.isArray(d.tags)) p.push('tags 不是数组');
  if (d.alternate_greetings && !Array.isArray(d.alternate_greetings)) p.push('备用开场白不是数组');
  var b = d.character_book;
  if (b && (!Array.isArray(b.entries))) p.push('世界书结构异常');
  if (b && Array.isArray(b.entries)) {
    var bad = b.entries.filter(function (e) { return !e || typeof e !== 'object' || !String(e.content || '').trim(); }).length;
    if (bad) p.push(bad + ' 条世界书条目没内容');
  }
  return p;
}

function askConfirm(opts) {
  opts = opts || {};
  if (otherChMask()) {
    // 以前这里直接回 false，用户看到的就是「点了没反应」。至少给一句话。
    flash('先把当前弹窗关掉再操作', 2400, 'warn');
    return Promise.resolve(false);
  }
  return new Promise(function (resolve) {
    var mask = document.createElement('div');
    mask.className = 'ch-mask' + (opts.danger === true ? ' ch-mask-danger' : '');
    mask.innerHTML = ''
      + '<div class="ch-dialog" role="dialog" aria-modal="true">'
      + '  <div class="ch-dialog-title">' + esc(opts.title || '确认') + '</div>'
      + '  <div class="ch-dialog-detail">' + (opts.detailHtml || esc(opts.detail || '')) + '</div>'
      + '  <div class="ch-dialog-actions">'
      + '    <button class="ch-btn ch-btn-ghost" data-act="cancel">' + esc(opts.cancelText || '取消') + '</button>'
      + '    <button class="ch-btn ch-btn-primary" data-act="ok">' + esc(opts.okText || '确认') + '</button>'
      + '  </div>'
      + '</div>';
    var done = false;
    function close(v) {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey);
      mask.remove();
      resolve(v);
    }
    function onKey(e) {
      if (e.key === 'Escape') { close(false); return; }
      // 危险操作（清空图片 / 删记录 / 删旧版重装）不绑回车：这个弹层是复用的，
      // 焦点在哪儿都可能误触一次回车，而代价是不可逆的。
      if (e.key === 'Enter' && opts.danger !== true) close(true);
    }
    mask.addEventListener('click', function (e) {
      if (e.target === mask) { close(false); return; }
      var b = e.target.closest ? e.target.closest('[data-act]') : null;
      if (!b) return;
      close(b.getAttribute('data-act') === 'ok');
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(mask);
  });
}

function fmtTime(v) {
  if (!v) return '';
  if (typeof v === 'number') {
    var d = new Date(v);
    return isNaN(d.getTime()) ? String(v) : d.toLocaleString();
  }
  return String(v);
}

var BROWSE_HTML = [
  '<button class="ch-wand" id="ch-wand" type="button" title="角色卡仓库 / 图库" aria-label="角色卡仓库">',
  '  <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">',
  '    <path d="M3.2 20.8 14 10"/>',
  '    <path d="M16.6 2.6v3.2M15 4.2h3.2M20.6 11.4v3M19.1 12.9h3"/>',
  '    <path d="M13.6 9.4 15 10.8"/>',
  '  </svg>',
  '</button>',
  '<div class="ch-mini" id="ch-mini" hidden>',
  '  <div class="ch-mini-head" id="ch-mini-head">',
  '    <span class="ch-mini-title" id="ch-mini-title">图库</span>',
  '    <button class="ch-mini-btn" id="ch-mini-open" type="button" title="展开图库">⛶</button>',
  '    <button class="ch-mini-btn" id="ch-mini-close" type="button" title="收起小窗">✕</button>',
  '  </div>',
  '  <div class="ch-mini-body"><div class="ch-mini-strip" id="ch-mini-strip"></div></div>',
  '</div>',
  '<div class="ch-drawer" id="ch-drawer" hidden>',
  '  <div class="ch-head">',
  '    <div class="ch-title">角色卡仓库<span class="ch-ver">v' + VERSION + '</span></div>',
  '    <button class="ch-icon-btn" id="ch-close" title="关闭">✕</button>',
  '  </div>',
  '  <div class="ch-tabs">',
  '    <button class="ch-tab active" data-tab="browse">浏览</button>',
  '    <button class="ch-tab" data-tab="recs">记录</button>',
  '    <button class="ch-tab" data-tab="lib">图库</button>',
  '    <button class="ch-tab" data-tab="cfg">设置</button>',
  '  </div>',
  '  <div class="ch-jobbar" id="ch-jobbar" hidden>',
  '    <span class="ch-jobbar-text" id="ch-jobbar-text"></span>',
  '    <button class="ch-btn ch-btn-mini" id="ch-job-resume">继续</button>',
  '    <button class="ch-btn ch-btn-mini ch-btn-ghost" id="ch-job-drop">放弃</button>',
  '  </div>',
  '  <div class="ch-body">',
  '    <section class="ch-pane" id="ch-pane-browse">',
  '      <div class="ch-row ch-row-tight">',
  '        <select id="ch-source"><option value="missai">蜜丝AI</option><option value="soulai">SoulAI</option><option value="chub">Chub.ai</option><option value="meimo">妹魔都</option><option value="risu">RisuRealm</option></select>',
  '        <select id="ch-kind"></select>',
  '        <select id="ch-browse-pagesize">',
  '          <option value="50">50/页</option>',
  '          <option value="100">100/页</option>',
  '          <option value="200">200/页</option>',
  '        </select>',
  '      </div>',
  '      <div class="ch-row ch-row-tight">',
  '        <input id="ch-keyword" type="search" placeholder="搜标题 / 正文 / 标签" />',
  '        <button class="ch-btn ch-btn-mini" id="ch-search">搜索</button>',
  '      </div>',
  '      <div class="ch-row ch-row-tight">',
  '        <input id="ch-idinput" type="search" placeholder="粘角色卡链接 / ID 直接导入（RisuRealm、Chub、妹魔都…）" />',
  '        <button class="ch-btn ch-btn-mini" id="ch-idbtn">按链接导入</button>',
  '      </div>',
  '      <div class="ch-status" id="ch-browse-status"></div>',
  '      <div class="ch-pager" id="ch-pager-top"></div>',
  '      <div class="ch-scroll" id="ch-scroll-browse">',
  '        <div class="ch-list" id="ch-list"></div>',
  '        <div class="ch-more"><button class="ch-btn ch-btn-ghost" id="ch-loadmore" hidden>加载更多</button></div>',
  '      </div>',
  '    </section>',
  '    <section class="ch-pane" id="ch-pane-recs" hidden>',
  '      <div class="ch-row">',
  '        <input id="ch-rec-search" type="search" placeholder="搜索已导入的卡：名称 / 标签 / 正文" />',
  '        <button class="ch-btn" id="ch-rec-search-btn">搜索</button>',
  '      </div>',
  '      <div class="ch-row ch-row-wrap">',
  '        <select id="ch-rec-pagesize">',
  '          <option value="50">每页 50</option>',
  '          <option value="100">每页 100</option>',
  '          <option value="200">每页 200</option>',
  '        </select>',
  '        <select id="ch-rec-sort">',
  '          <option value="updated">最近更新</option>',
  '          <option value="imported">导入先后（早→晚）</option>',
  '          <option value="importeddesc">导入先后（晚→早）</option>',
  '          <option value="alpha">名称 A→Z</option>',
  '          <option value="alphadesc">名称 Z→A</option>',
  '          <option value="fav">收藏优先</option>',
  '          <option value="used">最近使用</option>',
  '          <option value="random">随机</option>',
  '        </select>',
  '        <button class="ch-btn ch-btn-mini" id="ch-rec-shuffle" hidden>换一批</button>',
  '        <button class="ch-btn" id="ch-scan">扫描角色库</button>',
  '        <button class="ch-btn" id="ch-rebuild">从卡重建记录</button>',
  '        <button class="ch-btn" id="ch-rebind">修复绑定</button>',
  '        <button class="ch-btn" id="ch-checkup">检查更新</button>',
  '        <button class="ch-btn ch-btn-primary" id="ch-update-all" hidden>应用全部更新</button>',
  '      </div>',
  '      <div class="ch-status" id="ch-rec-status"></div>',
  '      <div class="ch-row ch-row-wrap ch-selbar">',
  '        <button class="ch-btn ch-btn-mini" id="ch-rec-selall">全选本页</button>',
  '        <button class="ch-btn ch-btn-mini" id="ch-rec-selallall">全选所有记录</button>',
  '        <button class="ch-btn ch-btn-mini" id="ch-rec-selnone">取消全选</button>',
  '        <button class="ch-btn ch-btn-mini ch-danger" id="ch-rec-delsel">删除所选</button>',
  '        <span class="ch-hint" id="ch-rec-selinfo">未选</span>',
  '      </div>',
  '      <div class="ch-pager" id="ch-rec-pager-top"></div>',
  '      <div class="ch-scroll" id="ch-scroll-recs">',
  '        <div class="ch-list ch-rec-list" id="ch-rec-list"></div>',
  '        <div class="ch-row ch-row-wrap ch-gap">',
  '          <button class="ch-btn ch-btn-ghost" id="ch-export">导出记录</button>',
  '          <button class="ch-btn ch-btn-ghost" id="ch-importfile">导入记录</button>',
  '          <button class="ch-btn ch-btn-ghost ch-danger" id="ch-clear">清空记录</button>',
  '          <button class="ch-btn ch-btn-ghost" id="ch-trash">回收站</button>',
  '          <input type="file" id="ch-file" accept=".json,application/json" hidden />',
  '        </div>',
  '      </div>',
  '    </section>',
  '    <section class="ch-pane" id="ch-pane-cfg" hidden>',  '      <div class="ch-field"><label>蜜丝AI 域名</label><input id="ch-c-missaiHost" /></div>',
  '      <div class="ch-field"><label>SoulAI 域名</label><input id="ch-c-soulaiHost" /></div>',
  '      <div class="ch-field"><label>SoulAI token（可空，填了能拿完整卡）</label><input id="ch-c-soulaiToken" type="password" /></div>',
  '      <div class="ch-field"><label>Chub.ai 网关域名</label><input id="ch-c-chubHost" /></div>',
  '      <div class="ch-field"><label>RisuRealm 域名</label><input id="ch-c-risuHost" placeholder="realm.risuai.net" /></div>',
  '      <div class="ch-field"><label>RisuRealm token（可空，默认用官方 guest）</label><input id="ch-c-risuToken" type="password" placeholder="guest" /></div>',
  '      <div class="ch-field"><label>妹魔都 域名（网页版镜像，如 meimoai15.com / meimoai14.com）</label><input id="ch-c-meimoHost" placeholder="meimoai15.com" /></div>',
  '      <div class="ch-field"><label>扩展更新（不用手动删旧版）</label>',
  '        <div class="ch-row"><button class="ch-btn" id="ch-selfupdate">检查并更新到最新版</button></div>',
  '        <div class="ch-hint" id="ch-updateinfo"></div>',
  '      </div>',
  '      <div class="ch-field"><label>请求通道</label><select id="ch-c-transport">',
  '        <option value="auto">自动（Tauri → 直连 → 中继）</option>',
  '        <option value="tauri">只用 Tauri 原生 HTTP</option>',
  '        <option value="direct">只用直连</option>',
  '        <option value="relay">只用中继（仅 GET）</option>',
  '      </select></div>',
  '      <div class="ch-field"><label>中继前缀（蜜丝AI 直连被 CORS 挡时用）</label><input id="ch-c-relayPrefix" placeholder="https://你的反代/?url=" /></div>',
  '      <div class="ch-field ch-field-inline"><label>导入不再二次确认（点了就导）</label><input type="checkbox" id="ch-c-skipConfirm" /></div>',
  '      <div class="ch-field ch-field-inline"><label>列表封面走小图代理（省流量、手机更顺）</label><input type="checkbox" id="ch-c-thumbProxy" /></div>',
  '      <div class="ch-field ch-field-inline"><label>导入角色书（世界书）</label><input type="checkbox" id="ch-c-withBook" /></div>',
  '      <div class="ch-field"><label>检测到更新时</label><select id="ch-c-updateMode">',
  '        <option value="inplace">原地更新同一张卡</option>',
  '        <option value="copy">另存为一张新卡</option>',
  '      </select></div>',
  '      <div class="ch-field ch-field-inline"><label>打开记录页自动检查更新</label><input type="checkbox" id="ch-c-autoCheckOnOpen" /></div>',
  '      <div class="ch-field ch-field-inline"><label>检查完自动应用更新</label><input type="checkbox" id="ch-c-autoUpdate" /></div>',
  '      <div class="ch-field"><label>每页条数</label><input id="ch-c-pageSize" type="number" min="5" max="50" /></div>',
  '      <div class="ch-field"><label>头像最大边长（px）</label><input id="ch-c-avatarMax" type="number" min="256" max="2048" step="64" /></div>',
  '      <div class="ch-field"><label>单卡导入超时（秒，图多的卡可以调大）</label><input id="ch-c-importTimeout" type="number" min="120" max="3600" step="60" /></div>',
  '      <div class="ch-field ch-field-inline"><label>导入时把正文插图存到本地图片库</label><input type="checkbox" id="ch-c-localizeImages" /></div>',
  '      <div class="ch-field ch-field-inline"><label>只记录带图的卡（关掉才能自动登记整库无图卡；导入过的卡始终记录）</label><input type="checkbox" id="ch-c-recordOnlyWithImages" /></div>',
  '      <div class="ch-field ch-field-inline"><label>图库 / 小窗用静帧缩略（动图只显示第一帧，点开才是原图）</label><input type="checkbox" id="ch-c-staticThumbs" /></div>',
  '      <div class="ch-field ch-field-inline"><label>点内置魔法棒直接打开仓库（关掉则只挂在原生扩展菜单里）</label><input type="checkbox" id="ch-c-wandDirect" /></div>',
  '      <div class="ch-field ch-field-inline"><label>没有内置魔法棒时，显示自带的左下角小按钮</label><input type="checkbox" id="ch-c-showWand" /></div>',
  '      <div class="ch-field ch-field-inline"><label>显示图库小窗（替代原来的悬浮球）</label><input type="checkbox" id="ch-c-showMini" /></div>',
  '      <div class="ch-field"><label>图片库子目录（user/images 下）</label><input id="ch-c-imgDir" placeholder="card-harbor" /></div>',
  '      <div class="ch-field ch-field-inline"><label>调试模式（把导卡 / 删图等写操作挂到 window.__cardHarborDev）</label><input type="checkbox" id="ch-c-debug" /></div>',
  '      <div class="ch-hint" id="ch-cfginfo"></div>',
  '      <div class="ch-field"><label>记录库快照（每天自动一份，最多留 3 份）</label>',
  '        <div class="ch-row ch-row-wrap">',
  '          <button class="ch-btn" id="ch-snap-now">立即备份</button>',
  '          <button class="ch-btn" id="ch-snap-restore">恢复最近快照</button>',
  '          <button class="ch-btn" id="ch-snap-export">导出快照</button>',
  '        </div>',
  '        <div class="ch-hint" id="ch-snap-info"></div>',
  '      </div>',
  '      <div class="ch-field"><label>运行日志 / 自检（出问题先看这里）</label>',
  '        <div class="ch-row ch-row-wrap">',
  '          <button class="ch-btn" id="ch-log-open">查看日志</button>',
  '          <button class="ch-btn" id="ch-selftest">一键体检</button>',
  '          <button class="ch-btn ch-btn-ghost" id="ch-log-export">导出日志</button>',
  '          <button class="ch-btn ch-btn-ghost" id="ch-log-clear">清空日志</button>',
  '        </div>',
  '        <div class="ch-hint" id="ch-log-info">每次请求走了哪条通道、状态码、耗时都会记在这里。导入卡住 / 报错时，先「导出日志」。</div>',
  '      </div>',
  '      <div class="ch-row"><button class="ch-btn" id="ch-save">保存设置</button></div>',
  '    </section>',
  '    <section class="ch-pane" id="ch-pane-lib" hidden>',
  '      <div class="ch-row ch-row-wrap">',
  '        <button class="ch-btn" id="ch-lib-copy">复制图片库路径</button>',
  '        <button class="ch-btn" id="ch-lib-refresh">刷新</button>',
  '        <button class="ch-btn" id="ch-lib-localize">补存已有卡的图</button>',
  '      </div>',
  '      <div class="ch-hint" id="ch-lib-path"></div>',
  '      <div class="ch-status" id="ch-lib-status"></div>',
  '      <div class="ch-scroll" id="ch-scroll-lib">',
  '        <div class="ch-list" id="ch-lib-list"></div>',
  '      </div>',
  '    </section>',
  '  </div>',
  '  <div class="ch-progress" id="ch-progress" hidden>',
  '    <div class="ch-progress-track"><i id="ch-progress-fill"></i></div>',
  '    <div class="ch-progress-row">',
  '      <div class="ch-progress-text" id="ch-progress-text"></div>',
  '      <button class="ch-progress-stop" id="ch-progress-stop" type="button" hidden>停止</button>',
  '    </div>',
  '  </div>',
  '  <div class="ch-foot">',
  '    <div class="ch-foot-row">',
  '      <div id="ch-selinfo" class="ch-selinfo"></div>',
  '      <button class="ch-btn ch-btn-mini ch-btn-ghost" id="ch-sel-all">全选本页</button>',
  '      <button class="ch-btn ch-btn-mini ch-btn-ghost" id="ch-sel-none">取消全选</button>',
  '      <button class="ch-btn ch-btn-primary" id="ch-import-sel">导入选中</button>',
  '    </div>',
  '  </div>',
  '</div>',
  '<div class="ch-flash" id="ch-flash"></div>'
].join('\n');

var FAB_POS_KEY = 'card-harbor.fab.v1';   // 老悬浮球位置（不再用，留着给老用户清干净）
var MINI_POS_KEY = 'card-harbor.mini.v1';
var MINI_STATE = { key: '', imgs: [], busy: false, at: 0 };

// 左下角入口用宿主内置的魔法棒（#extensionsMenuButton），不再自己造悬浮球。
// 点它直接开仓库；关掉「直接打开」就只弹原生扩展菜单（那边仍能用小窗的「展开」按钮进图库）。
function hostWandEl() {
  try { return document.getElementById('extensionsMenuButton'); } catch (e) { return null; }
}

function hideHostMenu() {
  try {
    if (typeof window.hideExtensionsMenu === 'function') { window.hideExtensionsMenu(); return; }
    var m = document.getElementById('extensionsMenu');
    if (m) m.style.display = 'none';
  } catch (e) { /* ignore */ }
}

// 关掉「点魔法棒直接打开」时，还得有个能进仓库的地方：往原生扩展菜单顶部
// 插一条「角色卡仓库 · 图库」，其它扩展的菜单项一个都不动。
var WAND_MENU = { obs: null };

function installWandEntry() {
  var menu = document.getElementById('extensionsMenu');
  if (!menu) return false;
  var exist = document.getElementById('ch-wand-entry');
  if (exist && menu.contains(exist)) return true;

  var box = document.createElement('div');
  box.className = 'extension_container';
  box.id = 'cardharbor_wand_container';

  var item = document.createElement('div');
  item.className = 'list-group-item flex-container flexGap5 interactable';
  item.id = 'ch-wand-entry';
  item.setAttribute('role', 'button');
  item.setAttribute('tabindex', '0');
  item.title = '浏览 / 导入角色卡，查看图库';

  var ic = document.createElement('div');
  ic.className = 'fa-fw fa-solid fa-images extensionsMenuExtensionButton';
  item.appendChild(ic);

  var sp = document.createElement('span');
  sp.textContent = '角色卡仓库 · 图库';
  item.appendChild(sp);

  var cnt = document.createElement('span');
  cnt.className = 'ch-wand-count';
  cnt.textContent = recCount() ? String(recCount()) : '';
  item.appendChild(cnt);

  item.addEventListener('click', function (ev) {
    ev.preventDefault();
    // 不拦冒泡：让宿主自己把魔法棒弹层收起来，我们再开面板
    setTimeout(function () { try { toggleDrawer(true); } catch (e) { /* ignore */ } }, 0);
  });

  box.appendChild(item);
  menu.insertBefore(box, menu.firstChild);   // 放最前面，点开魔法棒第一眼就看到

  if (!WAND_MENU.obs && typeof MutationObserver === 'function' && !window.__chWandObs) {
    try {
      window.__chWandObs = true;
      WAND_MENU.obs = new MutationObserver(function () {
        if (!document.getElementById('ch-wand-entry')) {
          setTimeout(function () { try { installWandEntry(); } catch (e) { /* ignore */ } }, 300);
        }
      });
      WAND_MENU.obs.observe(menu, { childList: true });
    } catch (e) { /* ignore */ }
  }
  return true;
}

// 返回 true 表示宿主有魔法棒，能挂上去（挂上之后自造的按钮就隐藏）
// 注意：绝不能劫持魔法棒的点击 —— 那个菜单里还有别的扩展的入口，
// 拦下来会让其他扩展完全进不去。只往菜单里插一条我们自己的项。
function bindHostWand() {
  if (!hostWandEl()) return false;
  try { installWandEntry(); } catch (e) { /* 菜单还没建好也没关系，稍后再试 */ }
  if (!document.__chWandBound) {
    document.__chWandBound = true;
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (!t.closest('#extensionsMenuButton')) return;
      // 原生菜单照常弹出（其它扩展的入口都在里面），只是保证我们的项在里面
      try { installWandEntry(); } catch (e0) { /* ignore */ }
    }, true);
  }
  return true;
}

// 入口：原生魔法棒（只插一条菜单项，不劫持）+ 左下角悬浮球（图库浮窗）
function bindWand() {
  bindHostWand();
  var w = $('ch-wand');
  if (w) {
    w.hidden = true;   // 自造按钮不再出现，入口统一交给悬浮球 / 原生菜单
  }
  bindSphere();
}

// --------------------------------- 小窗 -----------------------------------
// 悬浮球去掉后换成这个小窗：常驻显示最近那张卡的图库图片（横向一溜缩略），
// 点缩略看大图、拖标题条挪位置、✕ 收起、⛶ 展开到图库页。
function readMiniPos() {
  try {
    var raw = window.localStorage.getItem(MINI_POS_KEY);
    if (!raw) return null;
    var p = JSON.parse(raw);
    if (p && typeof p.x === 'number' && typeof p.y === 'number') return p;
  } catch (e) { /* ignore */ }
  return null;
}

function writeMiniPos(pos) {
  try { window.localStorage.setItem(MINI_POS_KEY, JSON.stringify(pos)); } catch (e) { /* ignore */ }
}

function applyMiniPos(pos) {
  var box = $('ch-mini');
  if (!box || !pos) return;
  var w = box.offsetWidth || 200;
  var h = box.offsetHeight || 96;
  var x = clamp(pos.x, 2, Math.max(2, window.innerWidth - w - 2));
  var y = clamp(pos.y, 2, Math.max(2, window.innerHeight - h - 2));
  box.style.left = x + 'px';
  box.style.top = y + 'px';
  box.style.bottom = 'auto';
}

function bindMini() {
  var box = $('ch-mini');
  if (!box) return;
  var head = $('ch-mini-head');
  var saved = readMiniPos();
  if (saved) applyMiniPos(saved);

  var drag = null;
  head.addEventListener('pointerdown', function (ev) {
    if (ev.button !== undefined && ev.button !== 0) return;
    var r = box.getBoundingClientRect();
    drag = { id: ev.pointerId, sx: ev.clientX, sy: ev.clientY, ox: r.left, oy: r.top, moved: false };
    try { head.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
  });
  head.addEventListener('pointermove', function (ev) {
    if (!drag || ev.pointerId !== drag.id) return;
    var dx = ev.clientX - drag.sx, dy = ev.clientY - drag.sy;
    if (!drag.moved && (Math.abs(dx) + Math.abs(dy)) < 6) return;
    drag.moved = true;
    applyMiniPos({ x: drag.ox + dx, y: drag.oy + dy });
    if (ev.cancelable) ev.preventDefault();
  });
  function endDrag(ev) {
    if (!drag) return;
    var moved = drag.moved;
    drag = null;
    try { head.releasePointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
    if (moved) {
      var r = box.getBoundingClientRect();
      writeMiniPos({ x: Math.round(r.left), y: Math.round(r.top) });
    }
  }
  head.addEventListener('pointerup', endDrag);
  head.addEventListener('pointercancel', function () { drag = null; });

  $('ch-mini-close').addEventListener('click', function (e) {
    e.stopPropagation();
    cfg.miniHidden = true;
    saveSettings();
    box.hidden = true;
    flash('小窗已收起，想再开就去设置里勾上「显示图库小窗」', 3200, 'info');
  });
  $('ch-mini-open').addEventListener('click', function (e) {
    e.stopPropagation();
    box.hidden = true;
    toggleDrawer(true);
    switchTab('lib');
  });
  window.addEventListener('resize', function () {
    var p = readMiniPos();
    if (p) applyMiniPos(p);
  });
}

// 旧的小窗已换成「悬浮球 + 浮窗」：这里只负责把球上的数字刷新一下，
// 并把残留的小窗永久藏起来（老用户升级后不会再看到两个入口）。
async function refreshMini(force) {
  var box = $('ch-mini');
  if (box) box.hidden = true;
  var fab = ensureSphere();
  if (fab) syncSphereVisibility();
  if (force && SPHERE.open) { try { renderPop(); } catch (e) { /* ignore */ } }
  return;
}

// 小窗里点图 → 大图（可以左右滑）
function openMiniViewer(imgs, idx) {
  var list = (imgs || []).map(function (im) {
    return { url: im.url, alt: im.alt || '', src: im.src || '', local: !!im.local };
  });
  var mask = document.createElement('div');
  mask.className = 'ch-mask ch-viewer-mask';
  mask.addEventListener('click', function (e) { if (e.target === mask) mask.remove(); });
  document.body.appendChild(mask);
  openViewer(mask, list, idx);
}
// --------------------------- 悬浮球 + 图库浮窗 ------------------------------
// 入口是一个小球：点一下弹出浮窗。浮窗第一层是「有内置图片的角色卡」头像网格
// （4×4 大小），点某个头像进第二层看这张卡里的全部内置图片，点图片放大。
var SPHERE = { open: false, level: 'cards', rec: null, cache: {}, drag: null };
var SPHERE_POS_KEY = 'card-harbor.sphere.v1';

function spherePos() {
  try {
    var raw = window.localStorage.getItem(SPHERE_POS_KEY);
    if (!raw) return null;
    var p = JSON.parse(raw);
    if (p && typeof p.x === 'number' && typeof p.y === 'number') return p;
  } catch (e) { /* ignore */ }
  return null;
}

function applySpherePos(pos) {
  var fab = document.getElementById('ch-sphere');
  if (!fab || !pos) return;
  var w = fab.offsetWidth || 20;
  var h = fab.offsetHeight || 20;
  var x = clamp(pos.x, 2, Math.max(2, window.innerWidth - w - 2));
  var y = clamp(pos.y, 2, Math.max(2, window.innerHeight - h - 2));
  fab.style.left = x + 'px';
  fab.style.top = y + 'px';
  fab.style.bottom = 'auto';
}

function ensureSphere() {
  var fab = document.getElementById('ch-sphere');
  if (fab) return fab;
  fab = el('div', 'ch-sphere');
  fab.id = 'ch-sphere';
  fab.title = '图库';
  // 图标用文字，不用图片 / emoji，缩小后也不糊
  var ic = el('span', 'ch-sphere-ic', '图');
  fab.appendChild(ic);
  document.body.appendChild(fab);
  return fab;
}

// 悬浮球只在聊天界面显示：设置抽屉、角色/扩展面板打开时隐藏，
// 避免它盖在设置界面上，也避免点球时被酒馆当成“点了聊天区外部”而关掉设置。
function sphereVisible(el) {
  if (!el || el.hidden) return false;
  try {
    var cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
  } catch (e) { /* ignore */ }
  var r = el.getBoundingClientRect();
  return r.width > 2 && r.height > 2
    && r.right > 0 && r.left < window.innerWidth
    && r.bottom > 0 && r.top < window.innerHeight;
}
function drawerOpen() {
  var nodes = document.querySelectorAll('.drawer-content, #right-nav-panel, #left-nav-panel');
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    var isOpen = el.classList && (el.classList.contains('openDrawer') || el.classList.contains('open'));
    if (isOpen) return true;
  }
  return false;
}
function onlyChatSurface() {
  var chat = document.getElementById('chat');
  var sheld = document.getElementById('sheld');
  if (!sphereVisible(chat)) return false;
  if (sheld && !sphereVisible(sheld)) return false;
  return !drawerOpen();
}
var CHAT_ONLY_TIMER = null;
var CHAT_ONLY_INTERVAL = null;
function syncSphereVisibility() {
  var fab = document.getElementById('ch-sphere');
  if (!fab) return;
  var allowed = !(cfg && cfg.showMini === false) && onlyChatSurface();
  if (!allowed) {
    if (SPHERE.open) { try { togglePop(false); } catch (e) { /* ignore */ } }
    fab.hidden = true;
    return;
  }
  fab.hidden = false;
}
function scheduleSphereVisibility() {
  if (CHAT_ONLY_TIMER) return;
  CHAT_ONLY_TIMER = setTimeout(function () {
    CHAT_ONLY_TIMER = null;
    try { syncSphereVisibility(); } catch (e) { /* ignore */ }
  }, 30);
}
function installChatOnlyGuard() {
  if (CHAT_ONLY_INTERVAL) return;
  // keydown 不再参与判断：聊天里打字是最高频的事件，每次按键都跑一遍
  // getComputedStyle + #chat/#sheld 的 getBoundingClientRect 纯属浪费布局。
  // 面板开合都是点击触发的，pointerdown / click 捕获足够；轮询只做兜底，从 600ms 放到 2.5s。
  CHAT_ONLY_INTERVAL = setInterval(function () {
    if (document.hidden) return;
    if (document.getElementById('ch-sphere')) syncSphereVisibility();
  }, 2500);
  ['pointerdown', 'click'].forEach(function (evt) {
    document.addEventListener(evt, scheduleSphereVisibility, true);
  });
}

function bindSphere() {
  var fab = ensureSphere();
  if (!fab) return;
  var saved = spherePos();
  if (saved) applySpherePos(saved);
  if (fab.__chBound) return;
  fab.__chBound = true;
  fab.addEventListener('pointerdown', function (ev) {
    if (ev.button !== undefined && ev.button !== 0) return;
    if (!onlyChatSurface()) {
      // 设置界面刚打开、隐藏逻辑还没跑到的极短窗口：先拦住，别让这次点击传到酒馆，
      // 否则酒馆会把它当成点了聊天区外部，直接把设置关掉。
      ev.preventDefault();
      ev.stopPropagation();
      syncSphereVisibility();
      return;
    }
    var r = fab.getBoundingClientRect();
    SPHERE.drag = { id: ev.pointerId, sx: ev.clientX, sy: ev.clientY, ox: r.left, oy: r.top, moved: false };
    try { fab.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
  });
  fab.addEventListener('pointermove', function (ev) {
    var d = SPHERE.drag;
    if (!d || ev.pointerId !== d.id) return;
    var dx = ev.clientX - d.sx, dy = ev.clientY - d.sy;
    if (!d.moved && (Math.abs(dx) + Math.abs(dy)) < 8) return;
    d.moved = true;
    applySpherePos({ x: d.ox + dx, y: d.oy + dy });
    if (ev.cancelable) ev.preventDefault();
  });
  fab.addEventListener('pointerup', function (ev) {
    var d = SPHERE.drag;
    if (!d) return;
    SPHERE.drag = null;
    try { fab.releasePointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
    if (d.moved) {
      var r = fab.getBoundingClientRect();
      try { window.localStorage.setItem(SPHERE_POS_KEY, JSON.stringify({ x: Math.round(r.left), y: Math.round(r.top) })); } catch (e) { /* ignore */ }
      if (SPHERE.open) { try { placePop(); } catch (e2) { /* ignore */ } }
      return;
    }
    togglePop();
  });
  fab.addEventListener('pointercancel', function () { SPHERE.drag = null; });
  fab.addEventListener('click', function (ev) {
    if (!onlyChatSurface()) {
      ev.preventDefault();
      ev.stopPropagation();
      syncSphereVisibility();
    }
  });
  window.addEventListener('resize', function () { var p = spherePos(); if (p) applySpherePos(p); });
  refreshMini();
  installChatOnlyGuard();
}

function ensurePop() {
  var pop = document.getElementById('ch-pop');
  if (pop) return pop;
  pop = el('div', 'ch-pop');
  pop.id = 'ch-pop';
  pop.hidden = true;
  pop.innerHTML = '<div class="ch-pop-head">'
    + '<button class="ch-pop-ico" id="ch-pop-back" title="返回卡片列表" hidden>‹</button>'
    + '<div class="ch-pop-title" id="ch-pop-title">图库</div>'
    + '<div class="ch-pop-acts">'
    + '<button class="ch-pop-ico" id="ch-pop-expand" title="展开到图库页">⛶</button>'
    + '<button class="ch-pop-ico" id="ch-pop-close" title="收起">✕</button>'
    + '</div></div>'
    + '<div class="ch-pop-body" id="ch-pop-body"></div>';
  document.body.appendChild(pop);
  pop.querySelector('#ch-pop-close').addEventListener('click', function (e) { e.stopPropagation(); togglePop(false); });
  pop.querySelector('#ch-pop-expand').addEventListener('click', function (e) {
    e.stopPropagation();
    togglePop(false);
    toggleDrawer(true);
    switchTab('lib');
  });
  pop.querySelector('#ch-pop-back').addEventListener('click', function (e) {
    e.stopPropagation();
    SPHERE.level = 'cards';
    renderPop();
  });
  // 点空白处（面板外、球外）也关浮窗
  if (!document.__chPopOutside) {
    document.__chPopOutside = true;
    document.addEventListener('pointerdown', function (ev) {
      if (!SPHERE.open) return;
      // 最外层大图查看器打开时，点空白只关查看器（回到图片网格这一级），
      // 不能把整个悬浮窗一起收掉。
      if (ev.target && ev.target.closest && ev.target.closest('.ch-viewer-mask')) return;
      var p = document.getElementById('ch-pop');
      var f = document.getElementById('ch-sphere');
      if (!p || p.hidden) return;
      if (p.contains(ev.target) || (f && f.contains(ev.target))) return;
      togglePop(false);
    }, true);
    window.addEventListener('resize', function () { try { placePop(SPHERE.level === 'imgs'); } catch (e) { /* ignore */ } });
  }
  return pop;
}

// 浮窗自己找位置：贴着悬浮球放。
// 球在屏幕上半边 → 浮窗在球下方；球在下半边 → 浮窗在球上方。
// 第一层卡片、第二层图片都走同一套判断，避免第二层变高后跑到球上面/屏幕外。
function placePop(keepHeight) {
  var pop = document.getElementById('ch-pop');
  var fab = document.getElementById('ch-sphere');
  if (!pop || pop.hidden) return;
  var M = 8;          // 屏幕边距
  var GAP = 10;       // 和球的间距
  var vw = window.innerWidth, vh = window.innerHeight;
  var W = Math.round(Math.min(vw * 0.88, 352));
  var Hmax = Math.round(Math.min(vh * 0.62, 420));
  pop.style.width = W + 'px';

  // 内容少就把浮窗压扁，别留一大块空白；多了再撑到上限
  var bodyEl = pop.querySelector('.ch-pop-body');
  var headEl = pop.querySelector('.ch-pop-head');
  var gridEl = pop.querySelector('.ch-pop-grid');
  var innerH = gridEl ? gridEl.offsetHeight : (bodyEl ? bodyEl.scrollHeight : 260);
  var nat = innerH + (headEl ? headEl.offsetHeight : 38) + 22;

  var fw = fab ? (fab.offsetWidth || 20) : 20;
  var fh = fab ? (fab.offsetHeight || 20) : 20;
  var fr = fab ? fab.getBoundingClientRect() : { left: M, right: M + fw, top: vh - 140, bottom: vh - 100 };
  var centerY = (fr.top + fr.bottom) / 2;
  var down = centerY <= vh / 2;                 // 球在上半屏 → 浮窗向下展开
  var space = down ? (vh - fr.bottom - GAP - M) : (fr.top - GAP - M);

  // 高度先受「球这一侧剩余空间」限制，保证浮窗始终在球的同一边
  var prevH = parseFloat(pop.style.height) || 0;
  var H = Math.min(Hmax, Math.max(96, Math.round(nat)));
  if (keepHeight && prevH >= 96) H = Math.min(Hmax, prevH);   // 第二层加载中先保持原高度，别塌成一小条
  if (space < H) H = Math.max(64, Math.floor(space));
  pop.style.width = W + 'px';
  pop.style.height = H + 'px';

  var x;
  if (fr.left + fw / 2 <= vw / 2) x = fr.left;            // 球在左半边 → 左对齐
  else x = fr.right - W;                                   // 球在右半边 → 右对齐
  x = Math.max(M, Math.min(x, vw - W - M));

  var y = down ? (fr.bottom + GAP) : (fr.top - H - GAP);
  y = Math.max(M, Math.min(y, vh - H - M));

  // 兜一层：万一仍然压到球（上下空间都极窄），往远离球的一侧再挤一下
  var overlapY = !(y + H <= fr.top - 2 || y >= fr.bottom + 2);
  var overlapX = !(x + W <= fr.left - 2 || x >= fr.right + 2);
  if (overlapX && overlapY) {
    if (fr.left > vw / 2) x = Math.max(M, fr.left - W - GAP);
    else x = Math.min(vw - W - M, fr.right + GAP);
  }
  pop.style.left = Math.round(x) + 'px';
  pop.style.top = Math.round(y) + 'px';
}

function togglePop(force) {
  var pop = ensurePop();
  var want = (force === undefined) ? !SPHERE.open : !!force;
  SPHERE.open = want;
  pop.hidden = !want;
  if (want) {
    if (UI.open) toggleDrawer(false);
    SPHERE.level = 'cards';
    renderPop();
    placePop();
    setTimeout(placePop, 80);   // 内容铺完再校一次尺寸
  }
}

function popCards() {
  var recs = allRecs().filter(function (r) { return r.avatar && Number(r.imgCount) > 0 && !!r.imgChecked && Number(r.imgVer) === IMG_RULE_VER; });
  recs.sort(function (a, b) { return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0); });
  return recs;
}

// 第一层：卡片头像 4 列网格，可上下滑动
function renderPopCards(body) {
  body.innerHTML = '';
  var recs = popCards();
  var title = document.getElementById('ch-pop-title');
  var back = document.getElementById('ch-pop-back');
  if (back) back.hidden = true;
  if (title) title.textContent = recs.length ? ('图库 · ' + recs.length + ' 张卡') : '图库';
  if (!recs.length) {
    body.appendChild(el('div', 'ch-pop-tip', '还没有带内置图片的角色卡。导入带插图的卡后，这里会出现卡的头像，点进去看大图。'));
    return;
  }
  var grid = el('div', 'ch-pop-grid');
  recs.forEach(function (rec) {
    var cell = el('div', 'ch-pop-cell');
    var img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.src = avatarThumbUrl(rec.avatar);
    img.onerror = function () { img.src = '/characters/' + encodeURIComponent(String(rec.avatar || '')); };
    cell.appendChild(img);
    cell.appendChild(el('span', 'ch-pop-n', String(rec.imgCount)));
    cell.title = rec.name || '';
    cell.addEventListener('click', function () { openPopCard(rec); });
    grid.appendChild(cell);
  });
  body.appendChild(grid);
}

// 第二层：这张卡里的内置图片 4 列网格，可上下滑动；点图放大
async function openPopCard(rec) {
  SPHERE.level = 'imgs';
  SPHERE.rec = rec;
  renderPop();
}

async function renderPopImgs(body) {
  var rec = SPHERE.rec;
  if (!rec) { SPHERE.level = 'cards'; renderPop(); return; }
  body.innerHTML = '';
  var back = document.getElementById('ch-pop-back');
  if (back) back.hidden = false;
  var title = document.getElementById('ch-pop-title');
  if (title) title.textContent = '《' + clip(String(rec.name || ''), 10) + '》';
  var key = recKey(rec.site, rec.id);
  var tip = el('div', 'ch-pop-tip', '正在读图片清单…');
  body.appendChild(tip);
  var imgs = SPHERE.cache[key];
  if (!imgs) {
    try {
      var ch = await fetchCharacterFull(rec.avatar);
      var d = ch ? cardDataOf(ch) : null;
      imgs = d ? cardImageList({ data: d, avatar: rec.avatar }, null) : [];
    } catch (e) { imgs = []; }
    SPHERE.cache[key] = imgs;
  }
  if (SPHERE.level !== 'imgs' || SPHERE.rec !== rec) return;   // 期间切走了就别画
  if (tip.parentNode) tip.remove();
  if (!imgs.length) {
    body.appendChild(el('div', 'ch-pop-tip', '这张卡里没有找到内置图片（只有头像）。'));
    try { placePop(); } catch (e) { /* ignore */ }
    return;
  }
  if (title) title.textContent = '《' + clip(String(rec.name || ''), 10) + '》 ' + imgs.length + ' 张';
  var grid = el('div', 'ch-pop-grid');
  imgs.forEach(function (im, idx) {
    var cell = el('div', 'ch-pop-cell ch-pop-cell-img');
    var img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    paintThumb(img, im.url, function (t) {
      if (t && t.a) { var b = el('span', 'ch-gal-anim ch-pop-anim', '动'); cell.appendChild(b); }
    });
    cell.appendChild(img);
    if (!im.local) { var w = el('span', 'ch-pop-ext', '外'); cell.appendChild(w); }
    cell.addEventListener('click', function () { openMiniViewer(imgs, idx); });
    grid.appendChild(cell);
  });
  body.appendChild(grid);
  // 图片清单是异步读出来的：网格铺好后必须重算一次高度/位置，
  // 否则第二层会停在「正在读图片清单…」时那个很矮的位置。
  try { placePop(); } catch (e) { /* ignore */ }
  setTimeout(function () { try { placePop(); } catch (e2) { /* ignore */ } }, 80);
}

function renderPop() {
  var body = document.getElementById('ch-pop-body');
  if (!body) return;
  if (SPHERE.level === 'imgs') renderPopImgs(body);
  else renderPopCards(body);
  var keep = SPHERE.level === 'imgs';
  try { placePop(keep); } catch (e) { /* ignore */ }
  setTimeout(function () { try { placePop(keep); } catch (e2) { /* ignore */ } }, 320);
}

function buildUI() {
  if (UI.built || $('ch-drawer')) { UI.built = true; return; }
  var wrap = document.createElement('div');
  wrap.id = 'ch-wrap';
  wrap.innerHTML = BROWSE_HTML;
  document.body.appendChild(wrap);
  UI.built = true;

  bindWand();
  setTimeout(function () { try { refreshMini(); } catch (e) { /* ignore */ } }, 1200);
  $('ch-close').addEventListener('click', function () { toggleDrawer(false); });

  Array.prototype.forEach.call(document.querySelectorAll('.ch-tab'), function (b) {
    b.addEventListener('click', function () { switchTab(b.getAttribute('data-tab')); });
  });
  bindDrawerSwipe();
  bindJobBar();
  refreshJobBar();

  $('ch-source').addEventListener('change', function () {
    cfg.source = $('ch-source').value;
    saveSettings();
    // 换源后「池子多大」要重新学：不然随机可能按上一个源的页数去抽，抽到空页
    UI.randTotal = 0;
    fillKinds();
    resetBrowse();
    loadPage(true);
  });
  $('ch-kind').addEventListener('change', function () {
    UI.kind = $('ch-kind').value;
    resetBrowse();
    loadPage(true);
  });
  $('ch-browse-pagesize').addEventListener('change', function () {
    cfg.browsePageSize = Number($('ch-browse-pagesize').value) || 50;
    saveSettings();
    resetBrowse();
    loadPage(true);
  });
  $('ch-sel-all').addEventListener('click', function () {
    (UI.items || []).forEach(function (it) {
      UI.selected[itemKey(it)] = true;
    });
    syncSelectionUi();
    flash('已全选本页 ' + (UI.items || []).length + ' 张', 1800, 'info');
  });
  $('ch-sel-none').addEventListener('click', function () {
    UI.selected = {};
    syncSelectionUi();
  });
  $('ch-search').addEventListener('click', function () {
    UI.keyword = ($('ch-keyword').value || '').trim();
    resetBrowse();
    loadPage(true);
  });
  $('ch-keyword').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { $('ch-search').click(); }
  });
  // 按链接 / ID 导入：RisuRealm 没有列表接口，全靠这一行
  if ($('ch-idbtn')) {
    $('ch-idbtn').addEventListener('click', function () { doImportById(); });
    $('ch-idinput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); doImportById(); }
    });
  }
  // 边打边搜：停手 0.7 秒就自动搜，一两个字也立刻出结果
  var kwTimer = null;
  $('ch-keyword').addEventListener('input', function () {
    clearTimeout(kwTimer);
    kwTimer = setTimeout(function () {
      var v = ($('ch-keyword').value || '').trim();
      if (v === UI.keyword) return;
      UI.keyword = v;
      resetBrowse();
      loadPage(true);
    }, 700);
  });
  $('ch-rec-search-btn').addEventListener('click', function () {
    REC.kw = ($('ch-rec-search').value || '').trim();
    REC.page = 1;
    renderRecs();
  });
  var recKwTimer = null;
  $('ch-rec-search').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { $('ch-rec-search-btn').click(); }
  });
  $('ch-rec-search').addEventListener('input', function () {
    clearTimeout(recKwTimer);
    recKwTimer = setTimeout(function () {
      var v = ($('ch-rec-search').value || '').trim();
      if (v === REC.kw) return;
      REC.kw = v;
      REC.page = 1;
      renderRecs();
    }, 500);
  });
  $('ch-rec-pagesize').addEventListener('change', function () {
    cfg.recPageSize = Number($('ch-rec-pagesize').value) || 50;
    saveSettings();
    REC.page = 1;
    renderRecs();
  });
  $('ch-rec-sort').addEventListener('change', function () {
    cfg.recSort = $('ch-rec-sort').value || 'updated';
    if (cfg.recSort === 'random') REC.seed = Date.now() % 2147483647;
    saveSettings();
    REC.page = 1;
    renderRecs();
  });
  $('ch-rec-shuffle').addEventListener('click', function () {
    REC.seed = Date.now() % 2147483647;
    REC.page = 1;
    renderRecs();
    flash('已重新洗牌', 1800, 'info');
  });
  $('ch-loadmore').addEventListener('click', function () { loadPage(false); });
  $('ch-import-sel').addEventListener('click', function () { importSelection(); });  $('ch-scan').addEventListener('click', function () { doScan(); });
  $('ch-rebind').addEventListener('click', function () { doRebindAll(); });
  $('ch-checkup').addEventListener('click', function () { doCheckUpdates(); });
  $('ch-update-all').addEventListener('click', function () { applyAllUpdates(); });
  $('ch-rec-selall').addEventListener('click', function () { selectRecPage(); });
  $('ch-rec-selallall').addEventListener('click', function () { selectRecAll(); });
  $('ch-rec-selnone').addEventListener('click', function () { clearRecSel(); });
  $('ch-rec-delsel').addEventListener('click', function () { deleteSelectedRecs(); });
  $('ch-export').addEventListener('click', doExport);
  $('ch-importfile').addEventListener('click', function () { $('ch-file').click(); });
  $('ch-file').addEventListener('change', doImportFile);
  $('ch-clear').addEventListener('click', doClear);
  if ($('ch-trash')) $('ch-trash').addEventListener('click', openTrash);
  if ($('ch-snap-now')) $('ch-snap-now').addEventListener('click', function () { doSnapNow(this); });
  if ($('ch-snap-restore')) $('ch-snap-restore').addEventListener('click', function () { snapRestoreLatest().catch(function () {}); });
  if ($('ch-snap-export')) $('ch-snap-export').addEventListener('click', function () { doExportSnapshot().catch(function () {}); });
  $('ch-save').addEventListener('click', doSaveSettings);
  if ($('ch-log-open')) $('ch-log-open').addEventListener('click', function () { openLogPanel(); });
  if ($('ch-selftest')) $('ch-selftest').addEventListener('click', function () {
    if (UI.busy) { flash('有任务在跑，等它结束再体检', 2600, 'warn'); return; }
    doSelfCheck().catch(function (e) { chLog('error', 'check', '体检跑挂了', errMsg(e)); flash('体检出错：' + errMsg(e), 3600, 'error'); });
  });
  if ($('ch-log-export')) $('ch-log-export').addEventListener('click', chLogDownload);
  if ($('ch-log-clear')) $('ch-log-clear').addEventListener('click', function () {
    CHLOG.buf.length = 0;
    CHLOG.prev = null;
    try { localStorage.removeItem(CHLOG_KEY); } catch (e) { /* ignore */ }
    flash('日志已清空', 2000, 'ok');
  });
  if ($('ch-lib-copy')) $('ch-lib-copy').addEventListener('click', function () {
    var p = imgLibDiskPath() || ('/' + imgLibWebDir() + '/');
    copyText(p);
    flash('已复制图片库路径');
  });
  if ($('ch-lib-refresh')) $('ch-lib-refresh').addEventListener('click', function () { renderLib(); });
  if ($('ch-lib-localize')) $('ch-lib-localize').addEventListener('click', async function () {
    var n = allRecs().filter(function (r) { return Number(r.imgCount) > 0; }).length;
    if (!n) { flash('没有带正文图的记录', 2400, 'info'); return; }
    var yes = await askConfirm({
      title: '把已有卡的图补存到本地？',
      detailHtml: '会对 ' + n + ' 张带图的记录逐张读卡、下载正文插图并写回卡里。图多的卡会慢一些（手机上尤其），中途可以不管它。',
      okText: '开始补存',
      cancelText: '取消'
    });
    if (!yes) return;
    await localizeAllExisting();
  });
  if ($('ch-selfupdate')) $('ch-selfupdate').addEventListener('click', runSelfUpdate);
  if ($('ch-rebuild')) $('ch-rebuild').addEventListener('click', async function () {
    var yes = await askConfirm({
      title: '从角色卡重建记录？',
      detailHtml: '记录库被清空（换机 / 清缓存 / 安卓回收）时，可以从角色库把「本扩展导入过的卡」重新登记成记录。'
        + '只会新增缺失的记录，不会动已有记录，也不会碰别的扩展导入的卡。',
      okText: '开始重建',
      cancelText: '取消'
    });
    if (!yes) return;
    await rebuildRecsFromCards({ progress: true });
    renderRecs(true);
  });

  $('ch-source').value = cfg.source;
  $('ch-rec-pagesize').value = String(recPageSize());
  $('ch-rec-sort').value = cfg.recSort || 'updated';
  $('ch-browse-pagesize').value = String(browsePageSize());
  fillKinds();
  fillSettings();
  bindRailScroll();
  ensureRail();
}

function toggleDrawer(force) {
  buildUI();
  var d = $('ch-drawer');
  if (!d) return;
  var want = (force === undefined) ? !UI.open : !!force;
  UI.open = want;
  if (want) {
    d.hidden = false;
    d.classList.add('open');
    if (!UI.items.length) {
      var cached = restoreBrowseCache();
      if (cached) {
        // 先用缓存秒开，随后后台刷新第一页（不阻塞 drawer 动画）
        setTimeout(function () { loadPage(true); }, 60);
      } else {
        loadPage(true);
      }
    }
    if (UI.tab === 'recs') renderRecs();
    setTimeout(positionRail, 380);
    setTimeout(positionRail, 1200);
    // 每次打开面板都对一次账：酒馆里刚加的卡、刚删的卡都能马上反映（整库对账有 4 秒节流）
    scheduleLibrarySync(900);
  } else {
    d.classList.remove('open');
    d.hidden = true;
    if (RAIL.el) RAIL.el.hidden = true;
    RAIL.target = null;
    setTimeout(function () { try { refreshMini(); } catch (e) { /* ignore */ } }, 200);
  }
  var mini = $('ch-mini');
  if (mini) mini.hidden = !!want || !cfg || cfg.showMini === false || cfg.miniHidden;
}

// 主界面左右滑动切区域：浏览 → 记录 → 图库 → 设置。
// 硬阈值：横向位移要超过屏幕宽度的 1/3 才认（一点抖动不会误翻），
// 且必须横向位移明显大于纵向，避免和列表上下滚动打架。
// 只在「主界面」生效：任何弹层（图库弹层 / 大图 / 确认框）开着的时候手势全部放行给弹层。
var TAB_ORDER = ['browse', 'recs', 'lib', 'cfg'];
function bindDrawerSwipe() {
  var d = $('ch-drawer');
  if (!d || d.__chSwipeBound) return;
  d.__chSwipeBound = true;
  var sx = 0, sy = 0, at = 0, active = false;
  // 这些是「自己会吃手势」的控件/浮层：在它们上面划，是它们的交互，不该顺带切区域。
  // （以前只挡了弹层 mask，于是在图片浮窗里横滑、拖悬浮球、拉左侧快速条都会把区域切走。）
  var SWIPE_BLOCK_SEL = '.ch-mask, #ch-pop, #ch-sphere, .ch-rail, .ch-gal-big, .ch-viewer-mask, .ch-dialog';
  function blocked(t) {
    if (document.querySelector('.ch-mask')) return true;
    try { if (t && t.closest && t.closest(SWIPE_BLOCK_SEL)) return true; } catch (eSel) { /* ignore */ }
    var tag = String((t && t.tagName) || '').toUpperCase();
    return /^(INPUT|TEXTAREA|SELECT|OPTION)$/.test(tag);
  }
  d.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) { active = false; return; }
    if (blocked(e.target)) { active = false; return; }
    active = true;
    sx = e.clientX;
    sy = e.clientY;
    at = Date.now();
  }, { passive: true });
  d.addEventListener('pointerup', function (e) {
    if (!active) return;
    active = false;
    if (document.querySelector('.ch-mask')) return;   // 手势过程中弹了层东西 → 让弹层自己处理
    if (Date.now() - at > 1200) return;              // 长按拖着的不算滑动
    var dx = e.clientX - sx;
    var dy = e.clientY - sy;
    var w = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    if (!w) return;
    // 手机上面板就是整屏，1/3 屏 = 1/3 面板宽；桌面上面板只有 460px，
    // 按整个窗口的 1/3 算就没法在面板里划出来，所以取「面板宽」和「窗口宽」里较小的那个。
    var refW = Math.min(w, d.clientWidth || w);
    var need = Math.max(80, refW / 3);
    if (Math.abs(dx) < need) return;                 // 没划过 1/3 屏，不切
    if (Math.abs(dx) < Math.abs(dy) * 1.4) return;   // 竖向为主 → 是在滚列表
    var i = TAB_ORDER.indexOf(UI.tab);
    if (i < 0) return;
    var n = dx < 0 ? i + 1 : i - 1;                  // 左滑去下一个区域，右滑回上一个
    if (n < 0) { flash('已经是第一个区域了', 1400, 'info'); return; }
    if (n >= TAB_ORDER.length) { flash('已经是最后一个区域了', 1400, 'info'); return; }
    switchTab(TAB_ORDER[n]);
  }, { passive: true });
  d.addEventListener('pointercancel', function () { active = false; }, { passive: true });
}

function switchTab(tab) {
  UI.tab = tab;
  Array.prototype.forEach.call(document.querySelectorAll('.ch-tab'), function (b) {
    b.classList.toggle('active', b.getAttribute('data-tab') === tab);
  });
  $('ch-pane-browse').hidden = tab !== 'browse';
  $('ch-pane-recs').hidden = tab !== 'recs';
  $('ch-pane-cfg').hidden = tab !== 'cfg';
  var libPane = $('ch-pane-lib');
  if (libPane) libPane.hidden = tab !== 'lib';
  var foot = document.querySelector('.ch-foot');
  if (foot) foot.hidden = tab !== 'browse';
  if (tab === 'recs') {
    quickReconcile();
    renderRecs();
    if (cfg.autoCheckOnOpen && !UI.pending.length) doCheckUpdates();
  }
  if (tab === 'cfg') fillSettings();
  if (tab === 'cfg') { try { fillSnapInfo(); } catch (eSnap) { /* ignore */ } }
  if (tab === 'lib') renderLib();
  setTimeout(positionRail, 60);
  setTimeout(positionRail, 320);
}

// 「随机一批」：不写进各站点的 kinds，而是一个伪分类——它不翻页，只用「刷新」换一批。
var RANDOM_KIND = '__random__';
var RANDOM_LABEL = '🎲 随机一批';

function isRandomKind() {
  return String(UI.kind || '') === RANDOM_KIND;
}

function fillKinds() {
  var sel = $('ch-kind');
  if (!sel) return;
  var s = site();
  function paint(kinds) {
    var keep = UI.kind;
    var stillThere = keep === RANDOM_KIND;
    sel.innerHTML = '';
    var ro = document.createElement('option');
    ro.value = RANDOM_KIND;
    ro.textContent = RANDOM_LABEL;
    sel.appendChild(ro);
    (kinds || []).forEach(function (k) {
      var o = document.createElement('option');
      o.value = k.id;
      o.textContent = k.label;
      sel.appendChild(o);
      if (k.id === keep) stillThere = true;
    });
    // 保留用户已经选的分类（妹魔都的分类表是异步补齐的，重画不能把人踢回「全部」）
    UI.kind = (keep && stillThere) ? keep : ((kinds && kinds[0] && kinds[0].id) || 'all');
    sel.value = UI.kind;
  }
  paint(s.kinds);
  // 妹魔都的分类表是服务端给的（55 个），先铺「全部」，拉到再替换。
  if (typeof s.loadKinds === 'function') {
    s.loadKinds().then(function (kinds) {
      if (!kinds || !kinds.length || site() !== s) return;
      paint(kinds);
    }).catch(function () { /* 拉不到分类就只用「全部」 */ });
  }
}

function browsePageSize() {
  var n = Number(cfg && cfg.browsePageSize);
  return [50, 100, 200].indexOf(n) >= 0 ? n : 50;
}

// 随机模式每批最多抓多少——妹魔都的列表接口超 100 会直接返回 0 条
function randomFetchSize() {
  var n = browsePageSize();
  if (cfg.source === 'meimo') n = Math.min(n, 100);
  if (cfg.source === 'risu') n = Math.max(n, 30);
  return n;
}

// 随机能抽到的最深页：站点不给总数时给个保守上限，夠打散就行
function randomMaxPage() {
  var size = randomFetchSize();
  var total = Number(UI.randTotal || UI.total) || 0;
  if (cfg.source === 'risu') return 1;
  if (cfg.source === 'soulai' && (UI.kind === 'today' || UI.kind === 'recommend')) return 1;
  if (total > 0) return Math.max(1, Math.min(Math.ceil(total / size), 400));
  if (cfg.source === 'missai') return 60;
  if (cfg.source === 'chub') return 40;
  if (cfg.source === 'meimo') return 40;
  if (cfg.source === 'soulai') return 20;
  return 20;
}

function shuffleInPlace(arr) {
  for (var i = arr.length - 1; i > 0; i--) {
    var j = Math.floor(Math.random() * (i + 1));
    var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}

// 随机一批：不翻页，随机抽一整页拿回来打散后替换列表。
// 蜜丝 / Chub 任何一页都会带 total，第一次抽完就能把池子撑到全站范围。
async function loadRandomBatch() {
  if (UI.loading) { UI.pendingReload = true; return; }
  UI.loading = true;
  scrollListTop('browse');
  var btn = $('ch-loadmore');
  if (btn) btn.hidden = true;
  var size = randomFetchSize();
  var s = site();
  var baseKind = (s.kinds && s.kinds[0] && s.kinds[0].id) || 'all';
  var kind = baseKind;
  var page = 1;
  var maxPage = randomMaxPage();
  setStatus('正在从 ' + s.label + ' 随机抽一批…');

  var got = null;
  var tried = {};
  for (var attempt = 0; attempt < 3; attempt++) {
    if (cfg.source === 'risu') {
      // Risu 首页只有一页，想打散只能随机挑一个标签榜单再随机翻一页
      var tags = (s.kinds || []).filter(function (k) { return /^tag:/.test(k.id); });
      if (tags.length && Math.random() > 0.25) {
        kind = tags[Math.floor(Math.random() * tags.length)].id;
        page = 1 + Math.floor(Math.random() * 5);
      } else {
        kind = 'hot';
        page = 1;
      }
    } else {
      page = 1 + Math.floor(Math.random() * maxPage);
      // 连着两次抽到同一页会觉得「没刷新」，跳开一格
      if (maxPage > 1 && page === UI.randPage) page = (page % maxPage) + 1;
    }
    var tk = kind + '#' + page;
    if (tried[tk]) {
      page = (page % Math.max(1, maxPage)) + 1;
      tk = kind + '#' + page;
    }
    tried[tk] = 1;
    try {
      got = await s.list(kind, page, '', size, '');
    } catch (e) {
      got = { ok: false, error: errMsg(e) };
    }
    if (got && got.ok) {
      UI.randTotal = Number(got.total) || UI.randTotal || 0;
      if ((got.items || []).length >= 3) break;
    }
  }
  UI.loading = false;

  if (!got || !got.ok) {
    setStatus('随机失败：' + ((got && got.error) || '未知错误') + '　点「刷新一批」再试一次。', 'error');
    renderBrowsePagers();
    if (UI.pendingReload) { UI.pendingReload = false; setTimeout(function () { loadRandomBatch(); }, 600); }
    return;
  }

  var items = shuffleInPlace((got.items || []).slice()).slice(0, size);
  UI.items = [];
  UI.itemMap = {};
  items.forEach(function (it) {
    var k = itemKey(it);
    if (!UI.itemMap[k]) { UI.items.push(it); UI.itemMap[k] = it; }
  });
  UI.page = 0;
  UI.hasMore = false;
  UI.searchMode = false;
  UI.randPage = page;
  UI.randKindUsed = kind;
  UI.randCount = (UI.randCount || 0) + 1;
  pruneStaleSelection();
  renderBrowseList();
  renderBrowsePagers();
  var via = got.transport ? ('　通道：' + got.transport) : '';
  var pool = (cfg.source === 'risu')
    ? ('「' + String(kind).replace(/^tag:/, '') + '」第 ' + page + ' 页')
    : ('第 ' + page + ' / ' + maxPage + ' 页里随机抽的');
  setStatus('随机一批（第 ' + UI.randCount + ' 次刷新）· 本批 ' + UI.items.length + ' 张 · ' + pool + via);
  if (UI.pendingReload) { UI.pendingReload = false; loadRandomBatch(); }
}

function resetBrowse() {
  UI.items = [];
  UI.itemMap = {};
  UI.page = 0;
  UI.total = 0;
  UI.hasMore = false;
  UI.searchMode = false;
  UI.selected = {};
  UI.status = {};
  UI.searchScan = 0;
  UI.searchLastPage = 0;
  UI.randPage = 0;
  UI.randCount = 0;
  UI.randKindUsed = '';
  var list = $('ch-list');
  if (list) list.innerHTML = '';
  updateSelInfo();
}

// 浏览第一页缓存：慢网下打开抽屉先秒出上次的列表，再后台刷新，省掉 1.5~3 秒白屏
var BROWSE_CACHE_KEY = 'card-harbor.browse.v1';

function saveBrowseCache() {
  if (UI.keyword) return;
  if (isRandomKind()) return;
  if (UI.page !== 1) return;
  try {
    window.localStorage.setItem(BROWSE_CACHE_KEY, JSON.stringify({
      at: Date.now(), source: cfg.source, kind: UI.kind, size: browsePageSize(),
      total: UI.total, hasMore: UI.hasMore, items: (UI.items || []).slice(0, 60)
    }));
  } catch (e) { /* ignore */ }
}

function readBrowseCache() {
  try {
    var raw = window.localStorage.getItem(BROWSE_CACHE_KEY);
    if (!raw) return null;
    var c = JSON.parse(raw);
    if (!c || !Array.isArray(c.items) || !c.items.length) return null;
    if (c.source !== cfg.source) return null;
    if (Date.now() - (c.at || 0) > 7 * 24 * 3600 * 1000) return null;
    return c;
  } catch (e) { return null; }
}

function restoreBrowseCache() {
  var c = readBrowseCache();
  if (!c) return false;
  UI.items = c.items;
  UI.itemMap = {};
  UI.items.forEach(function (it) { UI.itemMap[itemKey(it)] = it; });
  UI.page = 1;
  UI.total = Number(c.total) || 0;
  UI.hasMore = !!c.hasMore;
  renderBrowseList();
  renderBrowsePagers();
  setStatus('显示上次缓存的列表（' + Math.round((Date.now() - c.at) / 60000) + ' 分钟前）· 正在刷新…');
  return true;
}

async function loadPage(first, pageNo) {
  // 上一次请求还没回来时，不要直接丢掉这次请求（否则改标签/改搜索词会「没反应」），
  // 先记下来，等当前请求结束再补一次。
  if (UI.loading) { UI.pendingReload = true; return; }
  // 选的是「随机一批」且没在搜索：走随机刷新，不翻页
  if (isRandomKind() && !String(UI.keyword || '').trim()) return loadRandomBatch();
  UI.loading = true;
  scrollListTop('browse');
  var btn = $('ch-loadmore');
  if (btn) btn.disabled = true;
  var size = browsePageSize();
  var kw = String(UI.keyword || '').trim();
  var tag = String(UI.tag || '').trim();
  var target = Number(pageNo) || (first ? 1 : UI.page + 1);
  if (first) { UI.searchScan = 0; UI.searchLastPage = 0; }
  var searching = !!kw;
  if (searching) {
    setStatus('正在' + site().label + '搜索「' + kw + '」…');
  } else {
    setStatus('正在请求 ' + site().label + ' 第 ' + target + ' 页…');
  }
  // 站内搜索不可用的来源（SoulAI、妹魔都）走「连续翻页 + 本地过滤」
  var soulaiScan = !!(kw && typeof site().search === 'function');
  var r;
  try {
    if (soulaiScan) {
      // SoulAI 没有可用的站内搜索：从上次扫到的页继续往下翻，边翻边筛
      var from = first ? 1 : ((UI.searchLastPage || UI.page) + 1);
      r = await site().search(kw, from, 6, function (scanned, hits) {
        setStatus('搜索「' + kw + '」：已扫 ' + ((UI.searchScan || 0) + scanned) + ' 条，命中 ' + (UI.items.length + hits) + ' 条…');
      });
      if (r && r.ok) {
        UI.searchScan = (UI.searchScan || 0) + (r.scanned || 0);
        UI.searchLastPage = r.lastPage || from;
      }
    } else {
      // 随机伪分类不是站点认识的 kind，搜索时退回该源的第一档
      var listKind = isRandomKind()
        ? (((site().kinds || [])[0] || {}).id || 'all')
        : UI.kind;
      r = await site().list(listKind, target, kw, size, tag);
    }
  } catch (e) {
    r = { ok: false, error: errMsg(e) };
  }
  UI.loading = false;
  if (btn) btn.disabled = false;

  if (!r.ok) {
    var hint = '';
    if (cfg.source === 'missai') {
      var why = [];
      if (!tauriAvailable()) why.push('宿主没有 Tauri 原生 HTTP');
      if (!String(cfg.relayPrefix || '').trim()) why.push('没填中继');
      if (why.length) {
        hint = '　蜜丝AI 的接口不带 CORS 头，浏览器直连读不到响应（' + why.join('、') +
          '）。解决办法：填一个中继前缀，或换到支持 Tauri HTTP 的端。';
      }
    }
    setStatus('请求失败：' + (r.error || '未知错误') + hint, 'error');
    if (UI.pendingReload) { UI.pendingReload = false; setTimeout(function () { loadPage(true); }, 600); }
    return;
  }

  UI.searchMode = soulaiScan;
  // 蜜丝AI / Chub 的标签是服务端筛（随 list 请求带 tags）；SoulAI、妹魔都没有标签筛选
  // 接口，只能按条目里的标签本地筛。留空则完全不筛。
  if (tag && (cfg.source === 'soulai' || cfg.source === 'meimo')) {
    var lt = tag.toLowerCase();
    r.items = (r.items || []).filter(function (it) { return tagHit(it, lt); });
  }
  var added = 0;
  if (soulaiScan) {
    (r.items || []).forEach(function (it) {
      var k = itemKey(it);
      if (!UI.itemMap[k]) { UI.items.push(it); UI.itemMap[k] = it; added++; }
    });
  } else {
    // 普通分页：整页替换，页码与总数跟着服务端走
    UI.items = [];
    UI.itemMap = {};
    (r.items || []).forEach(function (it) {
      var k = itemKey(it);
      if (!UI.itemMap[k]) { UI.items.push(it); UI.itemMap[k] = it; added++; }
    });
    UI.page = target;
    UI.total = Number(r.total) || 0;
  }
  UI.hasMore = !!r.hasMore;
  pruneStaleSelection();
  var via = r.transport ? ('通道：' + r.transport) : '';
  if (searching) {
    var tail = soulaiScan
      ? ('已扫 ' + (UI.searchScan || 0) + ' 条 · 命中 ' + UI.items.length + ' 条')
      : ('本页 ' + UI.items.length + ' 条' + (r.total ? (' / 共 ' + r.total + ' 条') : ''));
    setStatus('搜索「' + kw + '」：' + tail + (via ? ('　' + via) : ''));
  } else {
    setStatus('第 ' + UI.page + ' 页 · 本页 ' + UI.items.length + ' 条' + (r.total ? ('　共 ' + r.total + ' 条') : '') + (via ? ('　' + via) : ''));
  }
  // 来源自己带话（比如 RisuRealm 没有列表接口）：直接顶掉上面那句「第 1 页 · 0 条」
  if (r.note) setStatus(r.note, '');
  if (soulaiScan && !added) {
    setStatus('已扫 ' + (UI.searchScan || 0) + ' 条，暂时没命中「' + kw + '」。可以继续「换一批」往下翻。', '');
  }
  renderBrowseList();
  renderBrowsePagers();
  if (!searching) saveBrowseCache();
  if (btn) {
    btn.hidden = !(soulaiScan && UI.hasMore);
    btn.textContent = soulaiScan ? '继续搜索（换一批）' : '加载更多';
  }
  if (UI.pendingReload) { UI.pendingReload = false; loadPage(true); }
}

// 浏览页的翻页条只保留顶部一条：列表在自己那块区域里滚，翻页条固定在上面不跟着走，
// 翻完页把列表滚回顶部，不然还停在上一页的滚动位置。
function renderBrowsePagers() {
  var box = $('ch-pager-top');
  var size = browsePageSize();
  if (!box) return;
  // 随机模式没有「第几页」，只留一个刷新按钮（位置就是原翻页条这块）
  if (isRandomKind() && !String(UI.keyword || '').trim()) { renderRandomBar(box); return; }
  var total = Number(UI.total) || 0;
  var pages = 0;
  if (!UI.searchMode) {
    pages = total ? Math.max(1, Math.ceil(total / size)) : (UI.hasMore ? UI.page + 1 : UI.page);
  }
  buildPager(box, {
    page: UI.page,
    pages: pages,
    total: total,
    size: size,
    unit: '张',
    onGo: function (p) { scrollListTop('browse'); loadPage(false, p); }
  });
}

// 随机模式的顶部条：只有一个「刷新一批」+ 本批信息。
// 用户要求刷新按钮放在原「上一页」的位置，也就是整条最左边。
function renderRandomBar(box) {
  box.innerHTML = '';
  box.hidden = false;
  var refresh = el('button', 'ch-btn ch-btn-mini ch-btn-rand', '🔄 刷新一批');
  refresh.id = 'ch-rand-refresh';
  refresh.title = '从随机页里重新抽一批（每批张数用上面的 50/100/200 选）';
  refresh.disabled = !!UI.loading;
  refresh.addEventListener('click', function () { loadRandomBatch(); });
  var info = el('span', 'ch-pager-info', '随机模式 · 本批 ' + (UI.items || []).length + ' 张'
    + (UI.randCount ? (' · 已刷 ' + UI.randCount + ' 次') : '')
    + ' · 每批 ' + randomFetchSize() + ' 张' + (randomFetchSize() < browsePageSize() ? '（该源上限）' : ''));
  box.appendChild(refresh);
  box.appendChild(info);
}

// 把列表区域的滚动位置拉回顶部（翻页 / 换源 / 新搜索时用）
function scrollListTop(which) {
  var box = $(which === 'recs' ? 'ch-scroll-recs' : 'ch-scroll-browse');
  if (box) box.scrollTop = 0;
}

// 通用翻页条：pages=0 时自动隐藏（例如 SoulAI 的扫描式搜索）
function buildPager(box, opts) {
  if (!box) return;
  box.innerHTML = '';
  opts = opts || {};
  var pages = Number(opts.pages) || 0;
  var page = Number(opts.page) || 1;
  if (pages < 1) { box.hidden = true; return; }
  box.hidden = false;
  var prev = el('button', 'ch-btn ch-btn-mini', '上一页');
  prev.disabled = page <= 1;
  prev.addEventListener('click', function () { if (opts.onGo) opts.onGo(page - 1); });
  var next = el('button', 'ch-btn ch-btn-mini', '下一页');
  next.disabled = page >= pages;
  next.addEventListener('click', function () { if (opts.onGo) opts.onGo(page + 1); });

  // 跳页：输入页码回车（或点「跳」）直接翻过去。
  // 几十页的时候靠上一页/下一页一下下点太慢，这里只放一个 56px 的窄输入框。
  var jumpWrap = el('span', 'ch-pager-jump');
  var jumpInput = document.createElement('input');
  jumpInput.type = 'number';
  jumpInput.min = '1';
  jumpInput.max = String(pages);
  jumpInput.step = '1';
  jumpInput.placeholder = String(page);
  jumpInput.setAttribute('inputmode', 'numeric');
  jumpInput.setAttribute('aria-label', '跳转到第几页');
  jumpWrap.appendChild(document.createTextNode('跳至'));
  jumpWrap.appendChild(jumpInput);
  jumpWrap.appendChild(document.createTextNode('页'));
  function doJump() {
    var raw = String(jumpInput.value || '').trim();
    if (!raw) return;
    var n = parseInt(raw, 10);
    if (!isFinite(n) || n < 1) n = 1;
    if (n > pages) n = pages;
    jumpInput.value = '';
    if (n === page) { flash('已经在第 ' + page + ' 页', 1600, 'info'); return; }
    if (opts.onGo) opts.onGo(n);
  }
  jumpInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); doJump(); return; }
    if (e.key === 'Escape') { jumpInput.value = ''; jumpInput.blur(); }
  });
  jumpInput.addEventListener('blur', function () { if (String(jumpInput.value || '').trim()) doJump(); });

  var info = el('span', 'ch-pager-info', '第 ' + page + ' / ' + pages + ' 页'
    + (opts.total ? (' · 共 ' + opts.total + ' ' + (opts.unit || '条')) : ''));

  box.appendChild(prev);
  box.appendChild(jumpWrap);
  box.appendChild(next);
  box.appendChild(info);
}

function badgeFor(it) {
  var rec = getRec(it.site, it.id);
  var st = UI.status[itemKey(it)];
  if (st) return st;
  if (rec) {
    if (rec.avatar) return { kind: 'ok', text: '已导入' };
    return { kind: 'warn', text: '有记录·无卡' };
  }
  return null;
}

// 翻页 / 换搜索词后整页被替换：上一页勾过的卡已经不在 itemMap 里了。
// 留着这些 key 会让「已选 N 张」变成假的，点导入还提示「卡片已不在列表里」，
// 用户看到的就是「选不上了 / 导不了」。这里把翻走的那部分勾选清掉。
function pruneStaleSelection() {
  var removed = 0;
  Object.keys(UI.selected || {}).forEach(function (k) {
    if (!(UI.itemMap || {})[k]) {
      if (UI.selected[k]) removed++;
      delete UI.selected[k];
    }
  });
  if (removed) {
    try { updateSelInfo(); } catch (e) { /* 还没建界面时忽略 */ }
  }
  return removed;
}

function renderBrowseList() {
  var list = $('ch-list');
  if (!list) return;
  list.innerHTML = '';
  if (!UI.items.length) {
    list.appendChild(el('div', 'ch-empty', '这里还没有内容，点「搜索」或换个榜单看看'));
    return;
  }
  UI.items.forEach(function (it) {
    var key = itemKey(it);
    var row = el('div', 'ch-card');
    row.setAttribute('data-key', key);

    var chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.className = 'ch-check';
    chk.checked = !!UI.selected[key];
    // 勾选框自己的点击不要再冒到整行：整行也会 toggle 一次，
    // 两次抵消 = 点小方框永远勾不上（用户看到的就是「选不了卡」）。
    chk.addEventListener('click', function (e) { e.stopPropagation(); });
    chk.addEventListener('change', function () {
      UI.selected[key] = chk.checked;
      applyRowSelection(row, key);
      updateSelInfo();
    });

    var cover = el('div', 'ch-cover');
    if (it.cover) {
      var img = document.createElement('img');
      img.alt = '';
      img.width = 96;
      img.height = 128;
      lazyCover(img, it.cover);
      cover.appendChild(img);
    }
    cover.appendChild(chk);

    var main = el('div', 'ch-card-main');
    var title = el('div', 'ch-card-title', it.name);
    main.appendChild(title);
    var subBits = [];
    if (it.author) subBits.push(it.author);
    if (it.updated) subBits.push(fmtTime(it.updated));
    main.appendChild(el('div', 'ch-card-sub', subBits.join(' · ')));
    if (it.tags && it.tags.length) {
      var tagRow = el('div', 'ch-tags');
      it.tags.slice(0, 5).forEach(function (t) { tagRow.appendChild(el('span', 'ch-tag', t)); });
      main.appendChild(tagRow);
    }
    if (it.summary) main.appendChild(el('div', 'ch-card-sum', clip(it.summary, 120)));

    var badge = badgeFor(it);
    if (badge) {
      var b = el('span', 'ch-badge ch-badge-' + badge.kind, badge.text);
      main.appendChild(b);
    }

    var go = el('button', 'ch-btn ch-btn-mini', '导入');
    go.addEventListener('click', function (e) {
      e.stopPropagation();
      if (UI.busy) {
        flash(IMP.running ? '正在导入：先勾选这张，再点底部「导入选中」，会排进队列' : '还有别的操作在跑，等它结束再点导入', 3200, 'warn');
        return;
      }
      importerOne(it);
    });

    row.appendChild(cover);
    row.appendChild(main);
    row.appendChild(go);
    row.addEventListener('click', function () {
      chk.checked = !chk.checked;
      UI.selected[key] = chk.checked;
      applyRowSelection(row, key);
      updateSelInfo();
    });
    applyRowSelection(row, key);
    list.appendChild(row);
  });
  updateSelInfo();
}

function updateSelInfo() {
  var n = Object.keys(UI.selected).filter(function (k) { return UI.selected[k]; }).length;
  var info = $('ch-selinfo');
  if (info) info.textContent = n ? ('已选 ' + n + ' 张') : '点卡片勾选';
  var btn = $('ch-import-sel');
  // 导入进行中也不锁按钮：此时点它 = 把新勾选的卡追加进队列
  if (btn) btn.disabled = IMP.running ? false : (!n || UI.busy);
  var all = $('ch-sel-all');
  // 批量导入跑着的时候允许继续勾（勾完点「导入选中」会排进队列）；
  // 只有别的操作（检查更新 / 同步记录）占着 busy 时才锁。
  if (all) all.disabled = !(UI.items && UI.items.length) || (UI.busy && !IMP.running);
  var none = $('ch-sel-none');
  if (none) none.disabled = !n || (UI.busy && !IMP.running);
}

// 不重绘列表，只把当前勾选状态同步到每一行（全选 / 取消全选后用）
function syncSelectionUi() {
  var list = $('ch-list');
  if (list) {
    Array.prototype.forEach.call(list.querySelectorAll('.ch-card'), function (row) {
      applyRowSelection(row, row.getAttribute('data-key'));
    });
  }
  updateSelInfo();
}

// 选中态：整行描边 + 「已选」标签，避免在长列表里看不出勾了哪些
function applyRowSelection(row, key) {
  if (!row) return;
  var on = !!(UI.selected || {})[key];
  row.classList.toggle('ch-card-selected', on);
  var tag = row.querySelector('.ch-selected-tag');
  if (on) {
    if (!tag) {
      var main = row.querySelector('.ch-card-main');
      if (main) main.appendChild(el('span', 'ch-selected-tag', '已选'));
    }
  } else if (tag) {
    tag.remove();
  }
  var chk = row.querySelector('.ch-check');
  if (chk) chk.checked = on;
}

function setImportBtnBusy(on, text) {
  var btn = $('ch-import-sel');
  if (!btn) return;
  if (on) {
    if (btn.getAttribute('data-label') === null) btn.setAttribute('data-label', btn.textContent);
    btn.textContent = text || '导入中…';
    btn.disabled = true;
    btn.classList.add('ch-btn-busy');
  } else {
    var l = btn.getAttribute('data-label');
    if (l) btn.textContent = l;
    btn.classList.remove('ch-btn-busy');
    btn.disabled = false;
  }
}

// 只刷新单行的徽标，避免整表重绘把滚动位置顶回顶部
function refreshRowBadge(key) {
  var list = $('ch-list');
  if (!list) return;
  var rows = list.querySelectorAll('.ch-card');
  var row = null;
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].getAttribute('data-key') === key) { row = rows[i]; break; }
  }
  if (!row) return;
  var it = (UI.itemMap || {})[key];
  if (!it) return;
  var old = row.querySelector('.ch-badge');
  if (old) old.remove();
  var badge = badgeFor(it);
  if (badge) {
    var main = row.querySelector('.ch-card-main');
    if (main) main.appendChild(el('span', 'ch-badge ch-badge-' + badge.kind, badge.text));
  }
  var st = UI.status[key];
  row.classList.toggle('ch-card-busy', !!st && st.kind === 'busy');
}

function parseCardId(raw, source) {
  var t = String(raw || '').trim();
  if (!t) return '';
  if (source === 'meimo') {
    var m = t.match(/[?&#]id=([0-9]{1,20})/i);
    if (m) return m[1];
    if (/^[0-9]{1,20}$/.test(t)) return t;
    m = t.match(/\/([0-9]{3,20})(?:[/?#]|$)/);
    if (m) return m[1];
    return '';
  }
  if (source === 'risu') {
    // RisuRealm 的角色 ID 是 UUID；链接形如 realm.risuai.net/character/<uuid>
    var u = t.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (u) return u[1].toLowerCase();
    var seg = t.match(/\/character\/([A-Za-z0-9_-]{6,})/);
    if (seg) return seg[1];
    if (/^[A-Za-z0-9_-]{6,}$/.test(t)) return t;
    return '';
  }
  if (source === 'chub') {
    // 支持整条 chub.ai/characters/<作者>/<卡名> 链接
    var c = t.match(/chub\.ai\/characters\/([^?#\s]+)/i);
    if (c) return decodeURIComponent(c[1]).replace(/\/+$/, '');
  }
  // 其他来源的 ID 可能是 author/name 这种带斜杠的，原样用
  return t;
}

// 从粘贴进来的链接判断它属于哪个来源：用户不必先手动切来源再粘链接。
function detectSiteFromLink(raw) {
  var t = String(raw || '').trim().toLowerCase();
  if (!t) return '';
  if (/realm\.risuai\.net/.test(t)) return 'risu';
  if (/chub\.ai/.test(t)) return 'chub';
  if (/missai\.(space|me)/.test(t)) return 'missai';
  if (/iggyj\.com/.test(t)) return 'soulai';
  if (/meimoai\d*\.com/.test(t)) return 'meimo';
  return '';
}

// 「按链接导入」：不用翻列表，直接把链接或 ID 丢进去。
// 认出来源就自动切（贴 RisuRealm 链接时不用先手动换源），
// 详情接口拿到的名字/作者会比手填更准，所以先轻量取一次详情补名字，取不到也照常往下走。
async function doImportById() {
  var input = $('ch-idinput');
  var raw = input ? String(input.value || '').trim() : '';
  if (!raw) { flash('先粘一个角色卡链接或 ID', 2600, 'warn'); return; }

  var guess = detectSiteFromLink(raw);
  if (guess && guess !== cfg.source && SITES[guess]) {
    cfg.source = guess;
    if ($('ch-source')) $('ch-source').value = guess;
    saveSettings();
    fillKinds();
    resetBrowse();
  }
  var srcId = cfg.source;
  var id = parseCardId(raw, srcId);
  if (!id) {
    var tip = srcId === 'meimo' ? '妹魔都填数字，或粘带 id= 的链接'
      : srcId === 'risu' ? 'RisuRealm 粘 realm.risuai.net/character/<UUID> 的链接，或直接填 UUID'
      : '直接填该来源的卡片 ID';
    flash('没认出卡片 ID：' + tip, 3600, 'warn');
    return;
  }
  if (UI.busy) { flash('正在导入 / 处理中，等当前这张结束再粘下一条', 3000, 'warn'); return; }
  var item = { site: srcId, id: id, name: 'ID ' + id, author: '', summary: '', tags: [], cover: '' };
  setStatus('正在按链接取卡 ' + id + '…');
  try {
    var s = SITES[srcId] || site();
    var d = await s.detail(item);
    if (srcId === 'meimo') {
      var n = meimo.normalizeItem(d);
      if (n) item = n;
    } else if (d && (d.name || (d.data && d.data.name))) {
      item.name = String(d.name || (d.data && d.data.name));
      if (d.data && d.data.creator) item.author = String(d.data.creator);
    }
  } catch (e) {
    // 取详情失败也继续：导入流程会给出真正的错误原因
  }
  if (input) input.value = '';
  await importerOne(item);
}

async function importerOne(it) {
  if (IMP.running) {
    var k1 = itemKey(it);
    if (!IMP.queued[k1]) { IMP.queued[k1] = 1; IMP.queue.push(it); saveJob(IMP.queue); flash('已加入队列：《' + it.name + '》', 2600, 'info'); }
    else flash('这张卡已经在队列里了', 2200, 'info');
    syncImportBtn();
    return;
  }
  if (UI.busy) { flash('还有别的操作在跑（检查更新 / 同步记录），等它结束再导这张', 3200, 'warn'); return; }
  if (RESUME.running) { flash('正在接着导上次没导完的卡，等它结束或点「停止」再导这张', 3600, 'warn'); return; }
  if (cfg.skipConfirm !== true) {
    var yes = await askConfirm({
      title: '确认导入这张卡？',
      detailHtml: '《' + esc(it.name) + '》' + (it.author ? ('　· ' + esc(it.author)) : '')
        + '<br>库里已有同一张卡时会自动跳过，不会重复写入。',
      okText: '导入',
      cancelText: '取消'
    });
    if (!yes) return;
  }
  UI.busy = true;
  UI.busyAt = Date.now();
  var key = itemKey(it);
  UI.status[key] = { kind: 'busy', text: '导入中…' };
  refreshRowBadge(key);
  setImportBtnBusy(true, '导入中…');
  updateSelInfo();
  showProgress(0, 1, '正在导入《' + it.name + '》…');
  setStatus('正在导入《' + it.name + '》…');
  var r;
  try {
    // 单张导入同样要有上限：图多的卡可能几分钟，但绝不无限等
    var oneTok = newToken();
    r = await withAbort(importOne(it, { mode: 'skip', token: oneTok }), oneTok, importItemTimeoutMs(),
      '《' + it.name + '》导入', function () { oneTok.aborted = true; });
  } catch (eI) {
    r = { ok: false, status: 'error', msg: errMsg(eI) };
  } finally {
    // 以前这里没有 finally：importOne 一抛异常，UI.busy 就永远是 true，
    // 整块面板从那一刻起所有按钮都点不动，只能重启。
    UI.busy = false;
    UI.busyAt = 0;
    setImportBtnBusy(false);
    updateSelInfo();
  }
  // 新建的卡已由 pushCtxChar 推进前端列表，不再整库刷新（手机上那是几秒的卡顿）
  UI.status[key] = r.ok
    ? { kind: r.status === 'skip' ? 'warn' : 'ok', text: r.msg }
    : { kind: 'err', text: '失败' };
  refreshRowBadge(key);
  showProgress(1, 1, (r.ok ? '已完成：' : '失败：') + it.name + '　' + r.msg);
  setStatus(it.name + '：' + r.msg, r.ok ? '' : 'error');
  flash(r.ok ? ('《' + it.name + '》' + r.msg) : ('《' + it.name + '》导入失败：' + r.msg), 3400, r.ok ? 'success' : 'error');
  hideProgress(5200);
  try { refreshMini(true); } catch (eM) { /* ignore */ }
}

// 导入队列：正在导入时再点「导入选中」只会往队列里追加，按钮不锁死。
var IMP = { running: false, queue: [], queued: {}, done: 0, stats: null, cancel: false, token: null };
// 断点续传的运行时状态（和 IMP 分开：续传和手动批量导入要互斥，不能同时跑）
var RESUME = { running: false, token: null, wait: 0, tries: 0 };

// --------------------------- 超时 / 可中断的执行壳 ---------------------------
// 为什么要这层：以前一张卡导入是几十个 await 串起来的，任何一步不返回（图床卡住、
// fetch 半挂、宿主接口不回）就会把整条队列永远挂在那里 —— 界面一直显示「正在导入…」，
// UI.busy 永远为 true，其它操作全被挡掉，重启后断点续传又从头再挂一次。
// 现在每一次「导入一张卡」都被包进下面这个壳里：要么正常返回，要么超时 / 手动停止，
// 队列拿到失败结果继续往下走，绝不会无限期占着锁。
function importItemTimeoutMs() {
  var s = Number(cfg.importTimeout) || 600;
  return Math.max(60, Math.min(3600, s)) * 1000;
}

function newToken() { return { aborted: false, fire: null }; }

function abortToken(tk) {
  if (!tk) return;
  tk.aborted = true;
  var f = tk.fire;
  tk.fire = null;
  if (f) { try { f(); } catch (e) { /* ignore */ } }
}

// 把 promise 包成「最多等 ms 毫秒、可被 token 立刻打断」的形式
function withAbort(promise, token, ms, label, onAbort) {
  label = label || '操作';
  return new Promise(function (resolve, reject) {
    var finished = false;
    var timer = null;
    function fin(fn, v) {
      if (finished) return;
      finished = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (token && token.fire === kill) token.fire = null;
      fn(v);
    }
    function kill(err) {
      // 这一层放弃等待了，但被丢下的 importOne 还在后台跑。
      // 通过 onAbort 给它单独打个「作废」标记，让它别再建卡 / 写记录；
      // 不直接用 token.aborted，是因为批量导入共用一个 token，打上会把后面所有卡都误杀。
      if (typeof onAbort === 'function') { try { onAbort(); } catch (eA) { /* ignore */ } }
      fin(reject, err || new Error(label + '已停止'));
    }
    if (token) {
      if (token.aborted) { kill(new Error(label + '已停止')); return; }
      token.fire = kill;
    }
    // 超时也走 kill：超时后同样要通知底层作废，否则那张卡会「报失败但照样建出来」
    if (ms > 0) timer = setTimeout(function () { kill(new Error(label + '超时（' + Math.round(ms / 1000) + ' 秒没有返回）')); }, ms);
    Promise.resolve(promise).then(function (v) { fin(resolve, v); }, function (e) { fin(reject, e); });
  });
}

// 停止所有正在跑的导入（进度条上的「停止」按钮走这里）
function stopImports() {
  IMP.cancel = true;
  abortToken(IMP.token);
  abortToken(RESUME.token);
  setStatus('正在停止导入…（当前这张会立刻中断，剩下的留在断点里）');
  flash('已请求停止：当前这张立即中断，剩下的会留在「上次没导完」里', 4200, 'warn');
}

// 断点提示条：有没导完的卡就一直挂在底部，给「继续 / 放弃」两个出口
function jobRemain() {
  var j = loadDB().job;
  return (j && j.items) ? j.items.length : 0;
}

function refreshJobBar() {
  var bar = $('ch-jobbar');
  if (!bar) return;
  var n = jobRemain();
  var busy = IMP.running || RESUME.running;
  bar.hidden = !n || busy;      // 正在跑的时候不显示，进度条已经在报进度了
  if (bar.hidden) return;
  var txt = $('ch-jobbar-text');
  if (txt) txt.textContent = '上次还有 ' + n + ' 张没导完';
  var rs = $('ch-job-resume');
  if (rs) { rs.disabled = busy; rs.textContent = '继续'; }
}

function bindJobBar() {
  var bar = $('ch-jobbar');
  if (!bar || bar.__chBound) return;
  bar.__chBound = true;
  var rs = $('ch-job-resume');
  if (rs) rs.addEventListener('click', function () { resumeJob({ manual: true }).catch(function () {}); });
  var dp = $('ch-job-drop');
  if (dp) dp.addEventListener('click', async function () {
    var n = jobRemain();
    if (!n) { refreshJobBar(); return; }
    var yes = await askConfirm({
      title: '放弃这 ' + n + ' 张没导完的？',
      detailHtml: '只会清掉断点记录，已经导入的卡和它们的图片都不动。',
      okText: '放弃断点',
      cancelText: '保留'
    });
    if (!yes) return;
    clearJob();
    try { await flushDB(); } catch (e) { /* ignore */ }
    refreshJobBar();
    flash('已清掉断点记录，可以重新导入', 3200, 'info');
  });
  var stopBtn = $('ch-progress-stop');
  if (stopBtn) stopBtn.addEventListener('click', stopImports);
}

// UI.busy 看门狗：万一还有别的路径把「忙」锁住没解开（异常、宿主接口不回），
// 超过 10 分钟没有任何进度就强制解锁，别让用户只能重启软件。
function busyWatchdogTick() {
  if (!UI.busy) { UI.busyAt = 0; return; }
  if (!UI.busyAt) { UI.busyAt = Date.now(); return; }
  if (Date.now() - UI.busyAt < 10 * 60 * 1000) return;
  if (IMP.running || RESUME.running) { UI.busyAt = Date.now(); return; }   // 真在跑就续命
  UI.busy = false;
  UI.busyAt = 0;
  try { setImportBtnBusy(false); } catch (e1) { /* ignore */ }
  try { updateSelInfo(); } catch (e2) { /* ignore */ }
  try { hideProgress(0); } catch (e3) { /* ignore */ }
  log('watchdog：UI.busy 超过 10 分钟没有进展，已强制解锁');
  flash('上一次操作像是卡住了，已自动解除锁定，可以直接重新导入', 6000, 'warn');
}

function impTotal() { return IMP.done + IMP.queue.length; }

function syncImportBtn() {
  var btn = $('ch-import-sel');
  if (!btn) return;
  if (IMP.running) {
    btn.classList.add('ch-btn-busy');
    btn.textContent = '导入中 ' + IMP.done + '/' + impTotal() + '（可继续加）';
    btn.disabled = false;
  } else {
    btn.classList.remove('ch-btn-busy');
    if (btn.getAttribute('data-label')) btn.textContent = btn.getAttribute('data-label');
    else btn.textContent = '导入选中';
  }
}

async function importSelection() {
  var keys = Object.keys(UI.selected).filter(function (k) { return UI.selected[k]; });
  if (!keys.length) { flash('先勾选要导入的卡片', 2600, 'warn'); return; }
  var items = keys.map(function (k) { return UI.itemMap[k]; }).filter(Boolean);
  if (!items.length) { flash('选中的卡片已不在列表里，请重新勾选', 2800, 'warn'); return; }
  // 续传还在跑：这时候开新队列会和它抢同一份断点，也会同时往同一张卡写
  if (RESUME.running) { flash('正在接着导上次没导完的卡，等它结束或点「停止」再导入', 3800, 'warn'); return; }

  // 正在导入：不打断，只是往队列尾巴追加（用户可以去翻下一页继续挑）
  if (IMP.running) {
    var added = 0;
    if (!IMP.queued) IMP.queued = {};
    items.forEach(function (it) {
      var k = itemKey(it);
      if (IMP.queued[k]) return;
      IMP.queued[k] = 1;
      IMP.queue.push(it);
      UI.selected[k] = false;
      added++;
    });
    if (added) {
      saveJob(IMP.queue);
      syncImportBtn();
      flash('已加入队列 ' + added + ' 张，前面还有 ' + (impTotal()) + ' 张，导完会自动接着来', 3200, 'info');
    } else {
      flash('这些卡已经在队列里了', 2400, 'info');
    }
    updateSelInfo();
    return;
  }

  var names = items.slice(0, 5).map(function (x) { return '《' + esc(x.name) + '》'; }).join('、');
  if (items.length > 5) names += '　等 ' + items.length + ' 张';
  if (cfg.skipConfirm !== true) {
    var yesAll = await askConfirm({
      title: '确认导入 ' + items.length + ' 张卡？',
      detailHtml: names + '<br>库里已有同一张卡时会自动跳过，不会重复写入。',
      okText: '导入 ' + items.length + ' 张',
      cancelText: '再看看'
    });
    if (!yesAll) return;
  }
  IMP.queued = {};
  IMP.queue = [];
  items.forEach(function (it) {
    var k = itemKey(it);
    if (IMP.queued[k]) return;
    IMP.queued[k] = 1;
    IMP.queue.push(it);
  });
  // 上次还有没导完的：并进这次的队列。以前是直接 saveJob(新队列)，
  // 等于把断点覆盖掉，那些卡就永久丢了。
  var oldJob = loadDB().job;
  var carry = 0;
  if (oldJob && oldJob.items && oldJob.items.length) {
    oldJob.items.forEach(function (j) {
      var k = itemKey(j);
      if (IMP.queued[k]) return;
      IMP.queued[k] = 1;
      IMP.queue.push({ site: j.site, id: String(j.id), name: j.name || '', rev: j.rev || '', t: j.t || 0 });
      carry++;
    });
  }
  // 队列先落盘：中途退出/被杀，下次打开能接着导剩下的
  saveJob(IMP.queue);
  try { flushDB(); } catch (eJ) { /* ignore */ }
  if (carry) log('本次导入顺带补上上次没导完的 ' + carry + ' 张');
  runImportQueue();
}

async function runImportQueue() {
  if (IMP.running) return;
  if (RESUME.running) {
    flash('正在接着导上次没导完的卡，等它结束或点「停止」再开始', 3600, 'warn');
    return;
  }
  if (UI.busy) {
    flash('还有别的操作在跑（检查更新 / 同步记录），等它跑完再导入', 3600, 'warn');
    refreshJobBar();
    return;
  }
  IMP.running = true;
  IMP.cancel = false;
  IMP.token = newToken();
  UI.busy = true;
  UI.busyAt = Date.now();
  IMP.done = 0;
  IMP.stats = { created: 0, updated: 0, skip: 0, error: 0 };
  syncImportBtn();
  updateSelInfo();
  refreshJobBar();
  showProgress(0, impTotal(), '开始导入 ' + impTotal() + ' 张…');
  flash('开始导入 ' + impTotal() + ' 张卡（导入中可以继续挑，会排进队列）', 2600, 'info');
  // 先把角色库读一次进缓存，后面靠增量写入（registerCharCache）维持，不再每张卡整库重拉
  try { await library(true); } catch (e0) { /* 读不到就让 resolveDup 自己处理 */ }
  try {
    while (IMP.queue.length && !IMP.cancel) {
      var batch = IMP.queue.splice(0, IMP.queue.length);
      await importBatch(batch);
      if (IMP.cancel) break;
      if (IMP.queue.length) flash('队列还有 ' + IMP.queue.length + ' 张，继续导…', 2400, 'info');
    }
  } catch (eQ) {
    warn('导入队列异常退出', eQ);
  } finally {
    // 停止 / 异常时把没导的塞回断点，下次打开还能接着来，不会凭空消失
    if (IMP.queue.length) { try { saveJob(IMP.queue); } catch (eS) { /* ignore */ } }
    else { clearJob(); }
    IMP.running = false;
    IMP.token = null;
    IMP.cancel = false;
    UI.busy = false;
    UI.busyAt = 0;
    syncImportBtn();
    setImportBtnBusy(false);
    updateSelInfo();
    refreshJobBar();
    flushDB();
    // 队列结束（无论成功/停止/异常）都强制重画一次记录页：以前只会补头像成功时才重绘，
    // 结果「记录」页停在导入前的老内容，用户必须切页/重启才看得到新卡。
    try { if (UI.tab === 'recs') await renderRecs(true); } catch (eR) { /* ignore */ }
  }
  if (jobRemain()) {
    setStatus('已停止：还有 ' + jobRemain() + ' 张没导完，可以从底部「继续」接着导', 'warn');
    flash('已停止，剩下 ' + jobRemain() + ' 张留在断点里', 4600, 'warn');
    hideProgress(3000);
    return;
  }
  var healed = 0;
  try { healed = await healEmptyAvatars(); } catch (e3) { /* ignore */ }
  var st = IMP.stats || { created: 0, updated: 0, skip: 0, error: 0 };
  var summary = '完成：新建 ' + st.created + '，更新 ' + st.updated + '，跳过 ' + st.skip + (st.error ? ('，失败 ' + st.error) : '');
  if (healed) summary += '，补绑头像 ' + healed;
  setStatus(summary, st.error ? 'error' : '');
  flash(summary, 5200, st.error ? 'error' : 'success');
  hideProgress(7000);
}

async function importBatch(items) {
  var total0 = IMP.done + items.length + IMP.queue.length;
  var cursor = 0;
  var doneCount = 0;
  var stats = IMP.stats;
  var CONC = Math.max(1, Math.min(4, Number(cfg.importConcurrency) || 3));

  async function worker() {
    while (true) {
      if (IMP.cancel) return;
      var idx = cursor++;
      if (idx >= items.length) return;
      var it = items[idx];
      var key = itemKey(it);
      UI.status[key] = { kind: 'busy', text: '导入中…' };
      refreshRowBadge(key);
      var r;
      // 每张卡一个自己的「作废」标记：超时 / 停止时这一层不再等它，
      // 但被丢下的那次 importOne 会看到标记，建卡前自己收手，不会凭空多一张卡。
      var cardTok = newToken();
      try {
        r = await withAbort(importOne(it, { mode: 'skip', token: cardTok }), IMP.token,
          importItemTimeoutMs(), '《' + (it.name || '') + '》导入',
          function () { cardTok.aborted = true; });
      } catch (e1) {
        cardTok.aborted = true;
        if (IMP.cancel) {
          // 手动停止：这张没导完，放回队列尾巴，退出前会被写进断点
          IMP.queue.push(it);
          UI.status[key] = { kind: 'warn', text: '已停止' };
          refreshRowBadge(key);
          return;
        }
        r = { ok: false, status: 'error', msg: errMsg(e1) };
      }
      stats[r.status] = (stats[r.status] || 0) + 1;
      UI.status[key] = r.ok
        ? { kind: r.status === 'skip' ? 'warn' : 'ok', text: r.msg }
        : { kind: 'err', text: '失败：' + clip(r.msg, 20) };
      if (r.ok) UI.selected[key] = false;
      if (r.ok) { dropJobItem(it.site, it.id); if (IMP.queued) delete IMP.queued[key]; }
      // 失败 / 超时 / 停止的卡已经不在队列里了，排队标记得放掉，否则这张卡这一轮再也选不进去
      // （用户看到的是「已加入队列」，实际它谁都不在）。
      if (!r.ok && IMP.queued) delete IMP.queued[key];
      if (r.ok) scheduleRecsRefresh();   // 导一张就让「记录」页跟着变，不用等整批结束
      refreshRowBadge(key);
      updateSelInfo();
      doneCount++;
      IMP.done++;
      if (doneCount % 4 === 0) { try { flushDB(); } catch (e4) { /* ignore */ } }
      var tip = '已完成 ' + IMP.done + '/' + total0 + '：《' + (it.name || '') + '》';
      showProgress(IMP.done, total0, tip);
      setStatus(tip);
      syncImportBtn();
    }
  }

  var runners = [];
  for (var w = 0; w < Math.min(CONC, items.length); w++) runners.push(worker());
  await Promise.all(runners);
}

// ------------------------------- 记录 = 角色卡管理 ------------------------
var REC = { page: 1, kw: '', seed: 0, sel: {} };

var SORT_LABELS = {
  updated: '最近更新',
  imported: '导入先后（早→晚）',
  importeddesc: '导入先后（晚→早）',
  alpha: '名称 A→Z',
  alphadesc: '名称 Z→A',
  fav: '收藏优先',
  used: '最近使用',
  random: '随机'
};

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWith(list, seed) {
  var rnd = mulberry32(seed || 1);
  var a = list.slice();
  for (var i = a.length - 1; i > 0; i--) {
    var j = Math.floor(rnd() * (i + 1));
    var t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

function sortRecs(list, mode) {
  var arr = list.slice();
  function upd(r) { return (r.updatedAt || r.at || 0); }
  function imp(r) { return (r.at || r.updatedAt || 0); }
  function nameOf(r) { return String(r.name || ''); }
  function byName(a, b, dir) {
    var x = nameOf(a), y = nameOf(b);
    try { return dir * x.localeCompare(y, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }); }
    catch (e) { return dir * (x < y ? -1 : (x > y ? 1 : 0)); }
  }
  if (mode === 'alpha') arr.sort(function (a, b) { return byName(a, b, 1); });
  else if (mode === 'alphadesc') arr.sort(function (a, b) { return byName(a, b, -1); });
  else if (mode === 'imported') arr.sort(function (a, b) { return imp(a) - imp(b); });
  else if (mode === 'importeddesc') arr.sort(function (a, b) { return imp(b) - imp(a); });
  else if (mode === 'fav') arr.sort(function (a, b) {
    return (Number(!!b.fav) - Number(!!a.fav)) || (upd(b) - upd(a));
  });
  else if (mode === 'used') arr.sort(function (a, b) {
    return ((b.usedAt || 0) - (a.usedAt || 0)) || (upd(b) - upd(a));
  });
  else arr.sort(function (a, b) { return upd(b) - upd(a); });
  return arr;
}

function recPageSize() {
  var n = Number(cfg.recPageSize);
  return [50, 100, 200].indexOf(n) >= 0 ? n : 50;
}

function charIdx(chars) {
  var m = {};
  (chars || []).forEach(function (c) { if (c && c.avatar) m[String(c.avatar)] = c; });
  return m;
}

function cardTextOf(c) {
  var d = cardDataOf(c);
  return [d.name, d.creator, d.description, d.personality, d.scenario, d.first_mes,
    (d.tags || []).join(' '), d.creator_notes].join(' ').toLowerCase();
}

function avatarThumbUrl(avatar) {
  return '/thumbnail?type=avatar&file=' + encodeURIComponent(String(avatar || ''));
}

function sourceLabel(rec) {
  if (rec.site === 'local') return '本地卡';
  if (rec.site === 'missai') return '蜜丝AI';
  if (rec.site === 'soulai') return 'SoulAI';
  if (rec.site === 'chub') return 'Chub.ai';
  if (rec.site === 'risu') return 'RisuRealm';
  if (rec.site === 'file') return '本地导入';
  return rec.site || '未知';
}

// 通用多按钮弹层：buttons = [{label, value, kind}]
function askChoice(opts) {
  opts = opts || {};
  if (document.querySelector('.ch-mask')) return Promise.resolve(null);
  return new Promise(function (resolve) {
    var mask = document.createElement('div');
    mask.className = 'ch-mask';
    var btns = (opts.buttons || []).map(function (b, i) {
      return '<button class="ch-btn ' + (b.kind === 'danger' ? 'ch-danger' : (b.kind === 'primary' ? 'ch-btn-primary' : 'ch-btn-ghost'))
        + '" data-idx="' + i + '">' + esc(b.label) + '</button>';
    }).join('');
    // 可选勾选项（删卡时问「要不要连图库一起删」）：默认不勾，
    // 勾选状态跟着按钮结果一起返回，老调用不传就还是返回原来的值。
    var chk = opts.checkbox || null;
    var chkHtml = chk
      ? ('<label class="ch-dialog-check">'
        + '<input type="checkbox" data-chk="1"' + (chk.checked ? ' checked' : '') + '>'
        + '<span>' + esc(chk.label || '') + '</span></label>'
        + (chk.note ? ('<div class="ch-dialog-check-note">' + esc(chk.note) + '</div>') : ''))
      : '';
    mask.innerHTML = ''
      + '<div class="ch-dialog" role="dialog" aria-modal="true">'
      + '  <div class="ch-dialog-title">' + esc(opts.title || '请选择') + '</div>'
      + '  <div class="ch-dialog-detail">' + (opts.detailHtml || esc(opts.detail || '')) + '</div>'
      + chkHtml
      + '  <div class="ch-dialog-actions ch-dialog-actions-col">' + btns + '</div>'
      + '</div>';
    var done = false;
    function checkedNow() {
      if (!chk) return false;
      var c = mask.querySelector ? mask.querySelector('input[type="checkbox"]') : null;
      return !!(c && c.checked);
    }
    function close(v) {
      if (done) return;
      done = true;
      var isChecked = checkedNow();
      mask.remove();
      // 有勾选项时返回 { value, checked }；没勾选项保持原来的「直接返回值」
      resolve(chk ? { value: v, checked: isChecked } : v);
    }
    mask.addEventListener('click', function (e) {
      if (e.target === mask) { close(null); return; }
      var b = e.target.closest ? e.target.closest('[data-idx]') : null;
      if (!b) return;
      var i = Number(b.getAttribute('data-idx'));
      close((opts.buttons[i] || {}).value === undefined ? null : opts.buttons[i].value);
    });
    document.body.appendChild(mask);
  });
}

// 记录列表的搜索只吃记录里已有的快照字段（名称/作者/备注/标签/简介），
// 不去读角色卡本体：卡有几百上千张时也不会因为渲染列表而卡死。
function recSearchHay(r) {
  return [r.name, r.author, r.note, (r.tags || []).join(' '), r.desc || '']
    .join(' ').toLowerCase();
}

// 记录列表的内容指纹：翻页/搜索/排序/任何一条记录的展示字段变了才算变
function recListSig(all) {
  var parts = [REC.page, REC.kw || '', cfg.recSort || '', recPageSize(), (all || []).length];
  (all || []).forEach(function (r) {
    parts.push(r.site, r.id, r.avatar || '', r.name || '', r.updatedAt || r.at || 0,
      r.fav ? 1 : 0, r.updateAvailable ? 1 : 0, (r.note || '').length,
      (r.warnings || []).join('|'),
      // 删图 / 补存图只改这几个字段、不一定动 updatedAt：不放进签名，
      // 记录页上「图 N」的角标就会停在旧数字上（要切页才更新）
      Number(r.imgCount) || 0, Number(r.imgLocalized) || 0, (r.tags || []).join(','), (r.desc || '').length);
  });
  return parts.join('~');
}

async function renderRecs(force) {
  var list = $('ch-rec-list');
  if (!list) return;
  var all = allRecs().sort(function (a, b) { return (b.updatedAt || b.at || 0) - (a.updatedAt || a.at || 0); });
  // 切来切去不用重画：内容没变就直接跳过（每次重画几十行 + 几十张图，手机上很明显）
  var sig = recListSig(all);
  if (!force && sig === REC.sig && list.firstChild) return;
  REC.sig = sig;

  var kw = String(REC.kw || '').trim().toLowerCase();
  var filtered = !kw ? all : all.filter(function (r) { return recSearchHay(r).indexOf(kw) >= 0; });

  var mode = cfg.recSort || 'updated';
  if (mode === 'random') {
    if (!REC.seed) REC.seed = Date.now() % 2147483647;
    filtered = shuffleWith(filtered, REC.seed);
  } else {
    filtered = sortRecs(filtered, mode);
  }
  var shuffleBtn = $('ch-rec-shuffle');
  if (shuffleBtn) shuffleBtn.hidden = mode !== 'random';

  var size = recPageSize();
  var pages = Math.max(1, Math.ceil(filtered.length / size));
  if (REC.page > pages) REC.page = pages;
  if (REC.page < 1) REC.page = 1;
  var slice = filtered.slice((REC.page - 1) * size, REC.page * size);

  var stat = $('ch-rec-status');
  if (stat) {
    var siteN = all.filter(function (r) { return r.site !== 'local'; }).length;
    stat.textContent = (kw
      ? ('搜索到 ' + filtered.length + ' 条 / 共 ' + all.length + ' 条')
      : ('共 ' + all.length + ' 条（站点 ' + siteN + ' · 本地 ' + (all.length - siteN) + '）'))
      + '　每页 ' + size + '　' + (SORT_LABELS[mode] || '');
  }

  list.innerHTML = '';
  if (!all.length) {
    list.appendChild(el('div', 'ch-empty', '还没有记录。点「扫描角色库」把现有卡登记进来，或先去浏览页导入。'));
    renderPager(0, size, REC.page);
    updateRecSelInfo();
    return;
  }
  if (!filtered.length) {
    list.appendChild(el('div', 'ch-empty', '没有匹配「' + REC.kw + '」的卡'));
    renderPager(0, size, REC.page);
    updateRecSelInfo();
    return;
  }
  slice.forEach(function (rec) { list.appendChild(recRow(rec)); });
  REC.sliceKeys = slice.map(function (r) { return recKey(r.site, r.id); });
  updateRecSelInfo();
  renderPager(filtered.length, size, REC.page);

  var ub = $('ch-update-all');
  if (ub) {
    var n = all.filter(function (r) { return r.updateAvailable; }).length;
    ub.hidden = !n;
    ub.textContent = n ? ('应用全部更新（' + n + '）') : '应用全部更新';
  }
  // 记录里还有挂着空 avatar 的：趁列表刚渲染完补绑一次（30 秒内不重复，
  // 免得每次翻页都跑一遍；补上后会再次 renderRecs 把图刷出来）
  var needHeal = all.some(function (r) { return !r.avatar; });
  if (needHeal && (!REC.healAt || Date.now() - REC.healAt > 30000)) {
    REC.healAt = Date.now();
    setTimeout(function () { healEmptyAvatars().catch(function () {}); }, 0);
  }
}

// 从扩展直接进这张卡的聊天：优先用酒馆上下文里的 selectCharacterById，
// 拿不到就退回「点角色列表里那一项」，都不行才提示不支持。
async function openChatWith(rec) {
  if (!rec) return;
  var ctx = null;
  try { ctx = st(); } catch (e) { ctx = null; }
  var chars = [];
  try {
    if (ctx && Array.isArray(ctx.characters)) chars = ctx.characters;
    else chars = await listCharacters();
  } catch (e) { chars = []; }

  var id = -1;
  var av = healRecAvatarSyncLookup(rec, chars);
  if (!av) {
    // 记录里的 avatar 可能是旧版本写坏的，按名字/刷新列表再自愈一次
    av = await healRecAvatar(rec);
    chars = charsFromCtx().length ? charsFromCtx() : chars;
  }
  if (av) {
    for (var i = 0; i < chars.length; i++) {
      if (String(chars[i].avatar || '') === String(av)) { id = i; break; }
    }
    if (id < 0) {
      try { await refreshCharacterList(); } catch (e2) { /* ignore */ }
      chars = charsFromCtx();
      for (var k = 0; k < chars.length; k++) {
        if (String(chars[k].avatar || '') === String(av)) { id = k; break; }
      }
    }
  }
  if (id < 0) {
    flash('角色库里没有这张卡（记录绑定的头像对不上），请到记录页点「检查更新」或重新导入一次', 4200, 'error');
    return;
  }

  if (ctx && typeof ctx.selectCharacterById === 'function') {
    try {
      toggleDrawer(false);
      await ctx.selectCharacterById(id, { switchMenu: false });
      rec.usedAt = Date.now();
      putRec(rec);
      flash('已进入《' + (rec.name || '') + '》的聊天', 2600, 'success');
    } catch (e) {
      flash('打开聊天失败：' + errMsg(e), 4200, 'error');
    }
    return;
  }

  // 退路：直接点角色列表里对应的一格
  var node = document.querySelector('.character_select[chid="' + id + '"]')
    || document.querySelector('.character_select[data-chid="' + id + '"]');
  if (node) {
    toggleDrawer(false);
    node.click();
    flash('已切换到《' + (rec.name || '') + '》', 2600, 'success');
    return;
  }
  flash('当前宿主不支持从扩展切换角色，请到角色列表里手动点选', 4000, 'error');
}

// 图库页：把「带正文图」的记录列出来，点开就是那张卡的图片墙。
// 图片本身存在 user/images/<imgDir>/，用户也可以直接去那个目录看文件。
var LIB_COUNT_BUSY = false;
var LIB_HYDRATE = { at: 0, done: 0 };
var IMG_RULE_VER = 3;   // 计数口径版本：1=旧（会把头像算进来）2=只算真插图 3=连「头像副本/封面」一起排除

async function hydrateLibCounts() {
  if (LIB_COUNT_BUSY) return;
  LIB_COUNT_BUSY = true;
  try {
    while (UI.tab === 'lib') {
      var todo = allRecs().filter(function (r) {
        return r.avatar && (!r.imgChecked || Number(r.imgVer) !== IMG_RULE_VER);
      }).slice(0, 8);
      if (!todo.length) break;
      var got = await Promise.all(todo.map(function (rec) {
        return (async function () {
          try {
            var ch = await fetchCharacterFullLight(rec.avatar);
            var d = ch ? cardDataOf(ch) : null;
            var imgs0 = d ? cardImageList({ data: d, avatar: rec.avatar }, null) : [];
            rec.imgCount = imgs0.length;
            rec.imgLocalized = imgs0.filter(function (x) { return x.local; }).length;
          } catch (e) {
            rec.imgCount = Number(rec.imgCount) || 0;
          }
          rec.imgChecked = true;
          rec.imgVer = IMG_RULE_VER;
          putRec(rec);
          return rec;
        })();
      }));
      got.forEach(function (rec) { try { updateLibRow(rec); } catch (e) { /* ignore */ } });
      try { renderLibStatus(); } catch (e) { /* ignore */ }
      if (String(cfg && cfg.debug) === '1') log('图库补算 ' + got.length + ' 张');
    }
  } finally {
    LIB_COUNT_BUSY = false;
    try { flushDBNow(); } catch (e) { /* ignore */ }
    if (UI.tab === 'lib') { try { renderLibStatus(); } catch (e) { /* ignore */ } }
  }
}

function libKnown(rec) {
  return !!rec && Number(rec.imgCount) > 0 && !!rec.imgChecked && Number(rec.imgVer) === IMG_RULE_VER;
}
function libPending(rec) {
  return !!rec && !!rec.avatar && (!rec.imgChecked || Number(rec.imgVer) !== IMG_RULE_VER);
}

function renderLibStatus() {
  var status = $('ch-lib-status');
  if (!status) return;
  var recs = allRecs();
  var known = recs.filter(libKnown).length;
  var pend = recs.filter(libPending).length;
  status.textContent = '共 ' + known + ' 张卡带内置图'
    + (pend ? (' · 正在检测 ' + pend + ' 张…') : '')
    + ' · 目录 ' + imgLibDir() + '/';
}

function libRow(rec, mode) {
  var row = el('div', 'ch-card ch-lib-row');
  row.setAttribute('data-key', recKey(rec.site, rec.id));
  var av = el('div', 'ch-cover ch-cover-lib');
  if (rec.avatar) {
    var img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = avatarThumbUrl(rec.avatar);
    img.onerror = function () { img.src = '/characters/' + encodeURIComponent(String(rec.avatar)); };
    av.appendChild(img);
  }
  row.appendChild(av);
  var main = el('div', 'ch-card-main');
  main.appendChild(el('div', 'ch-card-name', rec.name || '(未命名)'));
  main.appendChild(el('div', 'ch-card-meta', sourceLabel(rec) + ' · 图 ' + (Number(rec.imgCount) || 0) + ' 张'));
  row.appendChild(main);
  var acts = el('div', 'ch-card-acts');
  var view = el('button', 'ch-btn ch-btn-mini ch-btn-primary', '看图');
  view.addEventListener('click', function (e) { e.stopPropagation(); openGalleryDialog(rec); });
  acts.appendChild(view);
  row.appendChild(acts);
  row.addEventListener('click', function () { openGalleryDialog(rec); });
  return row;
}

function updateLibRow(rec) {
  var list = $('ch-lib-list');
  if (!list) return;
  var key = recKey(rec.site, rec.id);
  var rows = list.querySelectorAll('.ch-lib-row');
  var row = null;
  for (var i = 0; i < rows.length; i++) if (rows[i].getAttribute('data-key') === key) { row = rows[i]; break; }
  if (row) row.remove();
  if (libKnown(rec)) {
    var nr = libRow(rec, 'known');
    var first = list.querySelector('.ch-lib-row');
    if (first) list.insertBefore(nr, first); else list.appendChild(nr);
  }
}

function renderLib() {
  var list = $('ch-lib-list');
  if (!list) return;
  var pathEl = $('ch-lib-path');
  var web = imgLibWebDir();
  var disk = imgLibDiskPath();
  if (pathEl) {
    pathEl.innerHTML = '酒馆内路径：<code>/' + esc(web) + '/</code>'
      + (disk ? '<br>磁盘路径：<code>' + esc(disk) + '</code>' : '<br>磁盘路径暂不可用（桌面端重开一次即可读取）');
  }
  var recs = allRecs();
  if (!recs.length) setTimeout(function () { try { ensureDBAlive().then(function (n) { if (n) renderLib(); }); } catch (e) { /* ignore */ } }, 0);
  var known = recs.filter(libKnown);
  known.sort(function (a, b) { return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0); });
  var pend = recs.filter(libPending);
  renderLibStatus();
  list.innerHTML = '';
  var orphans = loadOrphans().slice().sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
  if (!known.length && !orphans.length) {
    // 别白屏：先说清楚正在检测，有图的会一条条冒出来
    list.appendChild(el('div', 'ch-empty', pend.length
      ? ('正在检测 ' + pend.length + ' 张卡的内置图，有图的会一条条出现在这里，不用一直等。')
      : '还没有带内置图的角色卡。导入带插图的卡后，这里会出现卡片；图片会存到上面的目录里。'));
  }
  known.forEach(function (rec) { list.appendChild(libRow(rec, 'known')); });
  // 删卡时没勾「一起删图库」的那批图：单独列一组，点开还能看 / 还能删
  if (orphans.length) {
    list.appendChild(el('div', 'ch-lib-sec', '已删角色卡保留的图片（' + orphans.length + ' 组）'));
    orphans.forEach(function (o) { list.appendChild(orphanRow(o)); });
  }
  if (pend.length) setTimeout(function () { try { hydrateLibCounts(); } catch (e) { /* ignore */ } }, 0);
}

// 一组「已删卡保留」的图：封面用第一张图，点整行看大图，右边能整组清掉
function orphanRow(o) {
  var row = el('div', 'ch-card ch-lib-row ch-orphan-row');
  row.setAttribute('data-key', 'orphan:' + (o.key || ''));
  var cover = el('div', 'ch-cover ch-cover-lib');
  var first = (o.images || [])[0];
  if (first && first.url) {
    var img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.src = first.url;
    cover.appendChild(img);
  } else {
    cover.appendChild(el('span', 'ch-thumb-empty', '已清空'));
  }
  row.appendChild(cover);

  var main = el('div', 'ch-card-main');
  main.appendChild(el('div', 'ch-card-title', '《' + (o.name || '(未命名)') + '》'));
  var bits = ['已删卡 · 图片保留', ((o.images || []).length) + ' 张'];
  if (o.at) bits.push(fmtTime(o.at));
  main.appendChild(el('div', 'ch-card-sub', bits.join(' · ')));
  main.appendChild(el('div', 'ch-card-sub ch-orphan-tip', '删卡时没勾「一起删图库」，这些图还在本地图片库里'));
  row.appendChild(main);

  var acts = el('div', 'ch-card-acts');
  var open = el('button', 'ch-btn ch-btn-mini', '查看');
  open.addEventListener('click', function (e) {
    e.stopPropagation();
    openOrphanGallery(o);
  });
  acts.appendChild(open);
  var wipe = el('button', 'ch-btn ch-btn-mini ch-btn-danger', '清空');
  wipe.addEventListener('click', function (e) {
    e.stopPropagation();
    clearOrphanGroup(o);
  });
  acts.appendChild(wipe);
  row.appendChild(acts);

  row.addEventListener('click', function (e) {
    if (e.target && e.target.closest && e.target.closest('button')) return;
    openOrphanGallery(o);
  });
  return row;
}

function openOrphanGallery(o) {
  if (!o || !(o.images || []).length) { flash('这一组图已经清空了', 2400, 'info'); return; }
  var data = { name: o.name || '', extensions: { cardharbor: { images: o.images } } };
  openGalleryDialog({ site: o.site, id: o.id, name: o.name || '', avatar: '', __orphan: true }, data);
}

async function clearOrphanGroup(o) {
  if (!o || !(o.images || []).length) { flash('这一组图已经清空了', 2400, 'info'); return; }
  var yes = await askConfirm({
    title: '清空《' + (o.name || '') + '》保留的 ' + o.images.length + ' 张图？',
    detail: '本地图片库里的这些文件会一起删掉（还被别的卡用着的会保留）。这一步不影响任何角色卡。',
    okText: '清空',
    cancelText: '算了',
    danger: true
  });
  if (!yes) return;
  var r = await deleteImagesOf(o.images);
  dropOrphan(o.key);
  invalidateLibrary();
  renderLib();
  try { refreshMini(true); } catch (e) { /* ignore */ }
  flash('已清空这一组' + (r.del ? ('（本地文件 ' + r.del + ' 个）') : '')
    + (r.kept ? ('，' + r.kept + ' 张还被别的卡用着、已保留') : ''), 4200, 'success');
}

function recRow(rec) {
  var row = el('div', 'ch-card ch-card-rec');
  var rk = recKey(rec.site, rec.id);
  row.setAttribute('data-key', rk);

  // 选中反馈跟浏览页导入一致：整行描边 + 「已选」标签，不再放左侧复选框
  row.addEventListener('click', function (e) {
    if (e.target && e.target.closest && e.target.closest('button, input, a')) return;
    REC.sel[rk] = !REC.sel[rk];
    applyRecRowSelection(row, rk);
    updateRecSelInfo();
  });

  var cover = el('div', 'ch-thumb');
  if (rec.avatar) {
    var img = document.createElement('img');
    img.loading = 'lazy';
    img.setAttribute('decoding', 'async');
    img.alt = '';
    img.onerror = function () {
      if (img.getAttribute('data-alt')) { img.style.display = 'none'; return; }
      img.setAttribute('data-alt', '1');
      img.src = '/characters/' + encodeURIComponent(String(rec.avatar));
    };
    img.src = avatarThumbUrl(rec.avatar);
    cover.appendChild(img);
  } else if (rec.cover) {
    // 卡还没绑上，但这条记录是从站点抓来的：先用站点封面占位，免得一排「无卡」空着
    var cimg = document.createElement('img');
    cimg.alt = '';
    lazyCover(cimg, rec.cover);
    cover.appendChild(cimg);
    cover.appendChild(el('span', 'ch-thumb-badge', '未绑定'));
  } else {
    cover.appendChild(el('span', 'ch-thumb-empty', '无卡'));
  }
  row.appendChild(cover);

  var main = el('div', 'ch-card-main');
  main.appendChild(el('div', 'ch-card-title', rec.name || '(未命名)'));

  var bits = [sourceLabel(rec)];
  if (rec.author) bits.push(rec.author);
  if (rec.avatar) bits.push('已绑定');
  if (rec.updatedAt || rec.at) bits.push(fmtTime(rec.updatedAt || rec.at));
  main.appendChild(el('div', 'ch-card-sub', bits.join(' · ')));

  var tags = (rec.tags || []).slice(0, 6);
  if (tags.length) {
    var tagRow = el('div', 'ch-tags');
    tags.forEach(function (t) { tagRow.appendChild(el('span', 'ch-tag', String(t))); });
    main.appendChild(tagRow);
  }
  var desc = rec.desc || rec.note || '';
  if (desc) main.appendChild(el('div', 'ch-card-sum', clip(desc, 90)));
  if (rec.imgCount) {
    var gb = el('span', 'ch-badge ch-badge-ok', '图 ' + rec.imgCount);
    gb.title = '正文里有 ' + rec.imgCount + ' 张插图，点下面的「图片」查看';
    main.appendChild(gb);
  }
  if (rec.updateAvailable) main.appendChild(el('span', 'ch-badge ch-badge-warn', '可更新'));
  if (rec.warnings && rec.warnings.length) {
    var wb = el('span', 'ch-badge ch-badge-warn', String(rec.warnings[0]));
    wb.title = rec.warnings.join('\n');
    main.appendChild(wb);
  }
  row.appendChild(main);

  var acts = el('div', 'ch-rec-acts');
  var star = el('button', 'ch-btn ch-btn-mini ch-fav-btn' + (rec.fav ? ' ch-fav-on' : ''), rec.fav ? '★' : '☆');
  star.title = rec.fav ? '取消收藏' : '收藏';
  star.addEventListener('click', function (e) {
    e.stopPropagation();
    if (rec.fav) { delete rec.fav; delete rec.favAt; } else { rec.fav = true; rec.favAt = Date.now(); }
    putRec(rec);
    flash(rec.fav ? ('已收藏《' + (rec.name || '') + '》') : '已取消收藏', 2000, 'success');
    renderRecs();
  });
  acts.appendChild(star);
  if (rec.avatar || rec.name) {
    var chat = el('button', 'ch-btn ch-btn-mini ch-btn-primary', '聊天');
    chat.addEventListener('click', function (e) { e.stopPropagation(); openChatWith(rec); });
    acts.appendChild(chat);
  }
  var ed = el('button', 'ch-btn ch-btn-mini', '编辑');
  ed.addEventListener('click', function (e) { e.stopPropagation(); editRecDialog(rec); });
  acts.appendChild(ed);
  if (rec.imgCount) {
    var gview = el('button', 'ch-btn ch-btn-mini', '图片 ' + rec.imgCount);
    gview.title = '查看正文里的插图';
    gview.addEventListener('click', function (e) { e.stopPropagation(); openGalleryDialog(rec); });
    acts.appendChild(gview);
  }
  if (rec.updateAvailable) {
    var up = el('button', 'ch-btn ch-btn-mini', '更新');
    up.addEventListener('click', function (e) { e.stopPropagation(); applyOneUpdate(rec); });
    acts.appendChild(up);
  }
  var dm = el('button', 'ch-btn ch-btn-mini ch-danger', '删除');
  dm.addEventListener('click', function (e) { e.stopPropagation(); deleteRecDialog(rec); });
  acts.appendChild(dm);
  row.appendChild(acts);
  applyRecRowSelection(row, rk);
  return row;
}

// 记录页的翻页条同样只留顶部一条，列表独立滚动
function renderPager(total, size, page) {
  var pages = total ? Math.max(1, Math.ceil(total / size)) : 0;
  buildPager($('ch-rec-pager-top'), {
    page: page,
    pages: pages,
    total: total,
    size: size,
    unit: '条',
    onGo: function (p) {
      REC.page = p;
      // force：列表签名是按全部记录算的，翻页不会改变签名，不强制重绘就会原地不动
      Promise.resolve(renderRecs(true)).then(function () { scrollListTop('recs'); });
    }
  });
}

// ------------------------- 静帧缩略图（图库提速） ---------------------------
// 图库一屏几十张 CG，原图常是 1024×1536 甚至更大，还夹着 GIF / APNG。
// 直接铺原图 = WebView 同时解几十张大图，滑一下就卡成幻灯片。
// 这里给每张图做一张 260px 的静帧缩略（动图只取第一帧），存进 IndexedDB 复用，
// 图上再打「动」标记；点开大图看的还是原图（动图照旧会动）。
var THUMB_MEM = Object.create(null);
// 内存里的缩略是 JPEG dataURL（每张 ~15-40KB）。不设上限的话，翻几百张 CG 之后
// 这块会一直涨（手机上 WebView 的内存很紧）。超过上限就丢最早进来的那批 ——
// IndexedDB 里还有副本，重新打开图库会再取回来，不影响显示。
var THUMB_MEM_MAX = 240;
function thumbMemSet(k, v) {
  if (!k) return;
  THUMB_MEM[k] = v;
  var keys = Object.keys(THUMB_MEM);
  if (keys.length <= THUMB_MEM_MAX) return;
  for (var i = 0; i < keys.length - THUMB_MEM_MAX; i++) delete THUMB_MEM[keys[i]];
}
var THUMB_INFLIGHT = Object.create(null);
var THUMB_FAIL = Object.create(null);   // 做不出缩略的地址：短时间别再试，免得图库一片转圈
var THUMB_DB = null;
var THUMB_DB_OPEN = null;
var THUMB_SIDE = 260;
var THUMB_SEM = { active: 0, q: [] };
var THUMB_CONCURRENCY = 3;

function thumbOpenDB() {
  if (THUMB_DB_OPEN) return THUMB_DB_OPEN;
  THUMB_DB_OPEN = new Promise(function (resolve) {
    try {
      if (!window.indexedDB) { resolve(null); return; }
      var rq = window.indexedDB.open('card-harbor-thumbs', 1);
      rq.onupgradeneeded = function () {
        var dd = rq.result;
        if (!dd.objectStoreNames.contains('t')) dd.createObjectStore('t');
      };
      rq.onsuccess = function () { THUMB_DB = rq.result; resolve(rq.result); };
      rq.onerror = function () { resolve(null); };
      rq.onblocked = function () { resolve(null); };
    } catch (e) { resolve(null); }
  });
  return THUMB_DB_OPEN;
}

async function thumbDbGet(key) {
  try {
    var db = await thumbOpenDB();
    if (!db) return null;
    return await new Promise(function (resolve) {
      var tx = db.transaction('t', 'readonly');
      var rq = tx.objectStore('t').get(key);
      rq.onsuccess = function () { resolve(rq.result || null); };
      rq.onerror = function () { resolve(null); };
    });
  } catch (e) { return null; }
}

async function thumbDbPut(key, val) {
  try {
    var db = await thumbOpenDB();
    if (!db) return;
    var tx = db.transaction('t', 'readwrite');
    tx.objectStore('t').put(val, key);
  } catch (e) { /* 缓存写不进去不影响显示 */ }
}

// 并发闸门：一次最多 3 张在解码，剩下的排队
function thumbJob(fn) {
  return new Promise(function (resolve) {
    function run() {
      THUMB_SEM.active++;
      Promise.resolve().then(fn).then(function (v) { resolve(v); }).catch(function () { resolve(null); })
        .then(function () {
          THUMB_SEM.active--;
          var next = THUMB_SEM.q.shift();
          if (next) next();
        });
    }
    if (THUMB_SEM.active < THUMB_CONCURRENCY) run();
    else THUMB_SEM.q.push(run);
  });
}

// 从一段字节里取第一帧，缩到 260px 宽，转成 JPEG dataURL
async function makeThumbFromBlob(blob) {
  if (!blob || !blob.size) return null;
  var animated = false;
  var src = null;
  var buf = null;
  try { buf = await blob.arrayBuffer(); } catch (e) { buf = null; }
  if (buf && typeof window.ImageDecoder === 'function') {
    try {
      var dec = new window.ImageDecoder({ data: buf, type: blob.type || 'image/jpeg' });
      await dec.tracks.ready;
      var tr = dec.tracks.selectedTrack;
      animated = !!(tr && Number(tr.frameCount) > 1);
      var got = await dec.decode({ frameIndex: 0 });
      src = got && got.image;
    } catch (e) { src = null; }
  }
  if (!src) {
    var oUrl = null;
    try {
      oUrl = URL.createObjectURL(blob);
      src = await new Promise(function (resolve, reject) {
        var im = new Image();
        im.onload = function () { resolve(im); };
        im.onerror = function () { reject(new Error('decode')); };
        im.src = oUrl;
      });
    } catch (e) { src = null; }
    finally { if (oUrl) setTimeout(function () { try { URL.revokeObjectURL(oUrl); } catch (e) { /* ignore */ } }, 3000); }
  }
  if (!src) return null;
  var w = src.displayWidth || src.naturalWidth || src.width || 0;
  var h = src.displayHeight || src.naturalHeight || src.height || 0;
  if (!w || !h) { try { src.close && src.close(); } catch (e) { /* ignore */ } return null; }
  var tw = Math.min(THUMB_SIDE, w);
  var th = Math.max(1, Math.round(h * (tw / w)));
  var cv = document.createElement('canvas');
  cv.width = tw;
  cv.height = th;
  var cx = cv.getContext('2d');
  var d = null;
  try {
    cx.drawImage(src, 0, 0, tw, th);
    d = cv.toDataURL('image/jpeg', 0.72);
  } catch (e) { d = null; }
  try { src.close && src.close(); } catch (e) { /* ignore */ }
  if (!d || d.length < 64) return null;
  return { d: d, a: animated ? 1 : 0, w: w, h: h };
}

// 带超时的取字节：外链读不到时别把队列卡死（代理通道有时会一直挂着不返回）
async function fetchBlobQuick(url, ms) {
  var ctrl = null, timer = null;
  try {
    var init = { cache: 'force-cache' };
    if (typeof AbortController === 'function') {
      ctrl = new AbortController();
      init.signal = ctrl.signal;
      timer = setTimeout(function () { try { ctrl.abort(); } catch (e0) { /* ignore */ } }, ms);
    }
    var res = await fetch(url, init);
    if (!res || !res.ok) return null;
    return await res.blob();
  } catch (e) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function thumbOf(url) {
  var key = String(url || '');
  if (!key) return null;
  if (THUMB_MEM[key]) return THUMB_MEM[key];
  if (THUMB_INFLIGHT[key]) return THUMB_INFLIGHT[key];
  if (THUMB_FAIL[key] && Date.now() - THUMB_FAIL[key] < 600000) return null;
  var p = (async function () {
    var hit = await thumbDbGet(key);
    if (hit && hit.d) { thumbMemSet(key, hit); return hit; }
    var blob = await fetchBlobQuick(key, 9000);
    if (!blob && !/^\/(?!\/)/.test(key)) {
      // 外链图直连被 CORS 挡住时，走宿主同源代理读字节（不然缩略永远做不出来）
      blob = await fetchBlobQuick(hostProxyUrl(key), 6000);
    }
    if (!blob) { THUMB_FAIL[key] = Date.now(); return null; }
    var t = await makeThumbFromBlob(blob);
    if (!t) { THUMB_FAIL[key] = Date.now(); return null; }
    thumbMemSet(key, t);
    thumbDbPut(key, t);
    return t;
  })();
  THUMB_INFLIGHT[key] = p;
  try { return await p; } finally { delete THUMB_INFLIGHT[key]; }
}

// 下载完成、图已落盘时顺手把缩略图也做出来：图库打开就是现成的，不用等
function primeThumbFromB64(b64, type, url) {
  if (!cfg || cfg.staticThumbs === false) return;
  var key = String(url || '');
  if (!key || THUMB_MEM[key] || THUMB_INFLIGHT[key]) return;
  thumbJob(async function () {
    try {
      var blob = new Blob([b64ToBytes(b64)], { type: type || 'image/jpeg' });
      var t = await makeThumbFromBlob(blob);
      if (!t) return null;
      thumbMemSet(key, t);
      thumbDbPut(key, t);
      return t;
    } catch (e) { return null; }
  });
}

function b64ToBytes(b64) {
  try {
    var bin = atob(String(b64 || ''));
    var n = bin.length;
    var u8 = new Uint8Array(n);
    for (var i = 0; i < n; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  } catch (e) { return new Uint8Array(0); }
}

// 把一张图渲染成缩略（先查缓存，没缓存就现做）
function paintThumb(pic, url, onInfo) {
  var hit = THUMB_MEM[url];
  if (hit && hit.d) {
    pic.src = hit.d;
    pic.setAttribute('data-thumb', '1');
    if (onInfo) onInfo(hit);
    return Promise.resolve(hit);
  }
  if (!cfg || cfg.staticThumbs === false) {
    pic.src = url;
    return Promise.resolve(null);
  }
  // 还是外链的图（没本地化成功）直接交给浏览器加载：读字节生成缩略既慢又多半被 CORS 挡
  if (!/^\/(?!\/)/.test(String(url || ''))) {
    pic.src = url;
    return Promise.resolve(null);
  }
  return thumbJob(function () { return thumbOf(url); }).then(function (t) {
    if (!t || !t.d) {
      // 缩略做不出来（格式怪 / 读不到）就退回原图，至少能看见
      pic.src = url;
      return null;
    }
    pic.src = t.d;
    pic.setAttribute('data-thumb', '1');
    if (onInfo) onInfo(t);
    return t;
  });
}

// 正文图片查看器：数据来自卡里的 extensions.missai.images（导入时抽好的清单），
// 不依赖宿主渲染 HTML，手机 / 电脑都能用。图裂了会先试宿主 /proxy 再标记。
async function openGalleryDialog(rec, preData) {
  if (document.querySelector('.ch-mask')) return;
  var ch = null, d = null;
  if (preData) {
    // 「已删卡保留」的那组图没有角色卡，直接用存下来的清单画
    d = preData;
  } else {
    if (rec.avatar) {
      flash('正在读取图片清单…', 2200, 'info');
      try { ch = await fetchCharacterFull(rec.avatar); } catch (e) { ch = null; }
    }
    if (!ch) {
      var av = await healRecAvatar(rec);
      if (av) { try { ch = await fetchCharacterFull(av); } catch (e2) { ch = null; } }
    }
    d = ch ? cardDataOf(ch) : null;
  }
  var exts = (d && d.extensions && typeof d.extensions === 'object') ? d.extensions : {};
  var media = (exts.cardharbor && typeof exts.cardharbor === 'object') ? exts.cardharbor
    : ((exts.missai && typeof exts.missai === 'object') ? exts.missai : {});
  // 四个来源统一从卡里现算：卡里存的清单 + SoulAI 画廊 + Chub gallery + 正文里的图
  var imgs = cardImageList({ data: d || {} }, null).filter(function (x) { return x && x.url; });
  var inline = Number(media.inlineImages || 0);
  var title = (d && d.name) || rec.name || '(未命名)';

  var mask = document.createElement('div');
  mask.className = 'ch-mask ch-mask-gallery';
  var dlg = el('div', 'ch-dialog ch-dialog-gallery');
  dlg.setAttribute('role', 'dialog');
  dlg.setAttribute('aria-modal', 'true');

  dlg.appendChild(el('div', 'ch-dialog-title', '《' + title + '》的图片' + (imgs.length ? (' · ' + imgs.length + ' 张') : '')));
  var tipText;
  if (rec.__orphan) {
    tipText = imgs.length
      ? '这些是删掉角色卡时保留的图片（本地图片库里的文件，删卡时没勾「一起删图库」）。点图片看大图，点「复制」拿地址；不想要了就点「清空这一组图片」。'
      : '这一组图已经清空了。';
  } else {
    tipText = imgs.length
      ? ('正文里的立绘 / CG / 面板图。点图片看大图，点「复制」拿地址。' +
        (media.imgLocalized ? ('已存到本地图片库 user/images/' + (media.imgDir || imgLibDir()) + '/（共 ' + media.imgLocalized + ' 张）。') : '') +
        (inline ? ('另有 ' + inline + ' 张内嵌图（data URI，跟着正文走，不在这个列表里）。') : ''))
      : ('这张卡没有记录到可单独查看的正文图' +
        (inline ? ('，只有 ' + inline + ' 张内嵌在正文里的图。') : '。') +
        '老版本导入的卡请重新导入一次，图片清单才会写进卡里。');
  }
  dlg.appendChild(el('div', 'ch-dialog-tip', tipText));

  if (imgs.length) {
    var grid = el('div', 'ch-gal');
    // 大图查看器要能左右翻，先把「能看的」清单按原顺序整理好
    var viewList = [];
    var DELSEL = { on: false, sel: {} };
    var tileEls = [];
    var acts = el('div', 'ch-dialog-actions');
    function renderActions() { renderGalleryActions(acts, rec, ch, d, imgs, mask, DELSEL, syncSel); }
    function syncSel() {
      tileEls.forEach(function (t, i) {
        t.classList.toggle('ch-gal-sel', !!DELSEL.sel[i]);
        var k = t.querySelector('.ch-gal-chk');
        if (k) k.hidden = !DELSEL.on;
      });
      renderActions();
    }
    imgs.forEach(function (im, idx) { viewList.push({ url: im.url, alt: im.alt || ('图' + (idx + 1)), src: im.src || '', local: !!im.local }); });
    imgs.forEach(function (im, idx) {
      var tile = el('div', 'ch-gal-item');
      var pic = document.createElement('img');
      pic.loading = 'lazy';
      pic.decoding = 'async';
      pic.alt = im.alt || ('图' + (idx + 1));
      var badge = el('span', 'ch-gal-anim', '动');
      badge.hidden = true;
      // 先试卡里记的地址（本地路径或外链）；本地文件丢了就回退到原外链（走宿主代理）
      var cands = [im.url];
      if (im.local && im.src && im.src !== im.url) cands.push(hostProxyUrl(im.src));
      else if (!/^\/(?!\/)/.test(String(im.url || ''))) cands.push(hostProxyUrl(im.url));
      var ci = 0;
      var failed = false;
      pic.onerror = function () {
        ci++;
        if (ci < cands.length && cands[ci] && cands[ci] !== pic.src) { pic.src = cands[ci]; return; }
        failed = true;
        tile.classList.add('ch-gal-broken');
        var note = tile.querySelector('.ch-gal-note');
        if (note) note.textContent = '图裂了 · 点「复制」拿原链去浏览器打开';
        badge.hidden = true;
      };
      // 静帧缩略：动图只画第一帧，缩略做好后打「动」标记
      paintThumb(pic, cands[0], function (t) { if (t && t.a) badge.hidden = false; });
      pic.addEventListener('click', function (e) {
        e.stopPropagation();
        if (DELSEL.on) {
          DELSEL.sel[idx] = !DELSEL.sel[idx];
          syncSel();
          return;
        }
        if (failed) { copyText(im.src || im.url); flash('已复制图片链接'); return; }
        openViewer(mask, viewList, idx);
      });
      tile.appendChild(pic);
      tile.appendChild(badge);
      var chk = el('span', 'ch-gal-chk', '✓');
      chk.hidden = true;
      tile.appendChild(chk);
      tileEls.push(tile);
      var foot = el('div', 'ch-gal-foot');
      var tag = im.local ? '本地' : (im.kind === 'bg' ? '背景' : (im.kind === 'md' ? '正文' : '插图'));
      if (im.localFailed) tag = '缺图';
      var noteEl = el('span', 'ch-gal-note', tag);
      foot.appendChild(noteEl);
      var cp = el('button', 'ch-btn ch-btn-mini ch-gal-copy', '复制');
      cp.addEventListener('click', function (e) {
        e.stopPropagation();
        copyText(im.src || im.url);
        flash('已复制图片链接');
      });
      foot.appendChild(cp);
      tile.appendChild(foot);
      grid.appendChild(tile);
    });
    dlg.appendChild(grid);
    syncSel();
    dlg.appendChild(acts);
  } else {
    dlg.appendChild(el('div', 'ch-dialog-tip', '这张卡里没有找到可单独查看的图片。'));
    var acts0 = el('div', 'ch-dialog-actions');
    var acl0 = el('button', 'ch-btn ch-btn-primary', '关闭');
    acl0.addEventListener('click', function () { mask.remove(); });
    acts0.appendChild(acl0);
    dlg.appendChild(acts0);
  }

  mask.appendChild(dlg);
  mask.addEventListener('click', function (e) { if (e.target === mask) mask.remove(); });
  document.body.appendChild(mask);
}

// 大图浮层：左右滑（触屏）或点两侧按钮翻页，点空白处关闭
// 图库弹层底部按钮：普通模式是「复查缺图 / 选图删除 / 清空本卡图片 / 复制 / 关闭」，
// 选择模式换成「删除选中（n）」+「退出选择」。
function renderGalleryActions(acts, rec, ch, d, imgs, mask, DELSEL, syncSel) {
  acts.innerHTML = '';
  if (DELSEL.on) {
    var nSel = Object.keys(DELSEL.sel).filter(function (k) { return DELSEL.sel[k]; }).length;
    var go = el('button', 'ch-btn ch-btn-danger', nSel ? ('删除选中（' + nSel + ' 张）') : '先点选要删的图');
    go.disabled = !nSel;
    go.addEventListener('click', function () {
      removeCardImages(rec, ch, d, imgs, Object.keys(DELSEL.sel).filter(function (k) { return DELSEL.sel[k]; }).map(Number));
    });
    acts.appendChild(go);
    var cancel = el('button', 'ch-btn ch-btn-ghost', '退出选择');
    cancel.addEventListener('click', function () { DELSEL.on = false; DELSEL.sel = {}; syncSel(); });
    acts.appendChild(cancel);
    return;
  }
  var missNow = imgs.filter(function (x) { return !x.local || x.localFailed; }).length;
  // 已删卡的保留组没有卡可写回，别给「复查缺图」按钮（点了也没处存）
  if (missNow && !rec.__orphan) {
    var afix = el('button', 'ch-btn', '复查缺图（' + missNow + ' 张）');
    afix.title = '把没下载成功的图再抓一遍，抓到的会写回卡里（开场白里的外链也会一起换掉）';
    afix.addEventListener('click', function () { redownloadMissing(rec, mask, afix); });
    acts.appendChild(afix);
  }
  var adel = el('button', 'ch-btn', '选图删除');
  adel.title = '选中若干张图后一起删掉（本地文件也会删）';
  adel.addEventListener('click', function () { DELSEL.on = true; syncSel(); });
  acts.appendChild(adel);
  var awipe = el('button', 'ch-btn ch-btn-danger', rec.__orphan ? '清空这一组图片' : '清空本卡图片');
  awipe.title = rec.__orphan ? '删掉这一组保留的全部图片（本地文件一起删）' : '删掉这张卡的全部内置图片，并把正文 / 开场白 / 世界书里的引用一起清掉';
  awipe.addEventListener('click', function () { removeCardImages(rec, ch, d, imgs, imgs.map(function (_, i) { return i; })); });
  acts.appendChild(awipe);
  var acopy = el('button', 'ch-btn ch-btn-ghost', '复制全部链接');
  acopy.addEventListener('click', function () {
    copyText(imgs.map(function (x) { return x.url; }).join('\n'));
    flash('已复制 ' + imgs.length + ' 个链接');
  });
  acts.appendChild(acopy);
  if (rec.url) {
    var asite = el('button', 'ch-btn ch-btn-ghost', '打开原站');
    asite.addEventListener('click', function () {
      try { window.open(rec.url, '_blank'); } catch (e) { copyText(rec.url); flash('已复制原站链接'); }
    });
    acts.appendChild(asite);
  }
  var aclose = el('button', 'ch-btn ch-btn-primary', '关闭');
  aclose.addEventListener('click', function () { mask.remove(); });
  acts.appendChild(aclose);
}

// 删本地图片文件（酒馆的 /api/images/delete 只收 user/images 下的相对路径）
async function deleteLibImage(u) {
  var s = String(u || '');
  var m = s.match(/user\/images\/(.+)$/);
  if (!m) return false;
  var ctrl = null, timer = null;
  try {
    var init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'user/images/' + m[1] })
    };
    if (typeof AbortController === 'function') {
      ctrl = new AbortController();
      init.signal = ctrl.signal;
      timer = setTimeout(function () { try { ctrl.abort(); } catch (e) { /* ignore */ } }, 15000);
    }
    var r = await fetch('/api/images/delete', init);
    return !!r.ok;
  } catch (e) {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 图被删掉后，对应的静帧缩略图（内存 + IndexedDB）也要一起清，
// 否则 card-harbor-thumbs 只增不减，换个同名地址还会读到旧图。
function dropThumb(key) {
  key = String(key || '');
  if (!key) return;
  delete THUMB_MEM[key];
  delete THUMB_FAIL[key];
  thumbOpenDB().then(function (db) {
    if (!db) return;
    try {
      var tx = db.transaction('t', 'readwrite');
      tx.objectStore('t').delete(key);
    } catch (e) { /* ignore */ }
  }).catch(function () { /* ignore */ });
}

// 把被删掉的图从正文里清掉后留下的空壳（空 <img>、空 ![]()、空 url()）擦干净
function cleanImgText(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/<img\b[^>]*\bsrc\s*=\s*(?:""|''|(?=[\s>]))[^>]*>/gi, '')
    .replace(/!\[[^\]]*\]\(\s*(?:""|'')?\s*\)/g, '')
    .replace(/url\(\s*(?:""|'')?\s*\)/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

// 删除若干张（或全部）内置图片：删文件 → 清正文引用 → 改写卡里的清单 → 落盘
// 本地图片文件名是按「原图地址」算的摘要：两张卡引用了同一个地址就会落到同一个文件。
// 删图时如果直接删文件，另一张卡那边就会图裂。这里先把「别的卡也在用」的文件名收集起来。
function libStemOf(u) {
  var s = String(u || '').trim().split('?')[0].split('#')[0];
  var m = s.match(/(ch_[A-Za-z0-9_-]+)(?:\.[A-Za-z0-9]+)?$/);
  return m ? m[1] : '';
}

function sharedLibStems(exceptAvatar) {
  var used = Object.create(null);
  var arr = [];
  try { arr = charsFromCtx() || []; } catch (e) { arr = []; }
  var skip = String(exceptAvatar || '');
  arr.forEach(function (c) {
    if (!c || (skip && String(c.avatar || '') === skip)) return;
    var list = [];
    try { list = cardImageList(c, null) || []; } catch (e2) { list = []; }
    list.forEach(function (im) {
      if (!im) return;
      [im.url, im.src, im.local].forEach(function (u) {
        var st = libStemOf(u);
        if (st) used[st] = 1;
      });
    });
  });
  return used;
}

// ---- 删卡 ≠ 删图库（1.9.8） ----
// 以前删掉角色卡 / 记录，图库里那一行也跟着消失（文件还在磁盘上，但界面上找不回来）。
// 现在删卡弹窗里有个勾选项，默认不勾：不勾就把这些图留在「图库」里单独列一组，
// 勾了才连本地文件一起删。
var ORPHAN_MAX = 300;

function loadOrphans() {
  var db = loadDB();
  return Array.isArray(db.orphans) ? db.orphans : [];
}

function saveOrphans(list) {
  var db = loadDB();
  db.orphans = (list || []).slice(-ORPHAN_MAX);
  saveDB();
}

function orphanKeyOf(site, id) {
  return String(site || '') + '|' + String(id || '');
}

function findOrphan(key) {
  var list = loadOrphans();
  for (var i = 0; i < list.length; i++) {
    if (list[i] && list[i].key === key) return list[i];
  }
  return null;
}

function putOrphan(o) {
  if (!o || !o.key) return null;
  var list = loadOrphans().filter(function (x) { return x && x.key !== o.key; });
  list.push(o);
  saveOrphans(list);
  return o;
}

function dropOrphan(key) {
  var list = loadOrphans();
  var next = list.filter(function (x) { return x && x.key !== key; });
  if (next.length === list.length) return false;
  saveOrphans(next);
  return true;
}

// 这张卡里存到本地图片库的那些图（只认本地文件，外链不算「图库」）
async function cardLibraryImages(rec) {
  if (!rec || !rec.avatar) return [];
  var ch = null;
  try { ch = await fetchCharacterFull(rec.avatar); } catch (e) { ch = null; }
  var d = ch ? cardDataOf(ch) : null;
  if (!d) return [];
  var imgs = [];
  try { imgs = cardImageList({ data: d }, null) || []; } catch (e2) { imgs = []; }
  return imgs.filter(function (im) { return im && im.url && libStemOf(im.url); });
}

// 删本地图文件：还被别的卡用着的跳过（文件名按原图地址去重，删了会让人家图裂）
async function deleteImagesOf(imgs) {
  var shared = sharedLibStems('');
  var del = 0, kept = 0;
  var arr = imgs || [];
  for (var i = 0; i < arr.length; i++) {
    var im = arr[i] || {};
    var url = im.url || im.local || im.src || '';
    var st = libStemOf(url);
    if (!st) continue;
    if (shared[st]) { kept++; continue; }
    // eslint-disable-next-line no-await-in-loop
    if (await deleteLibImage(url)) { del++; }
    try { dropThumb(url); } catch (eT) { /* ignore */ }
    if (i % 6 === 5) await sleep(0);
  }
  return { del: del, kept: kept };
}

function keepOrphanImages(rec, imgs) {
  if (!rec || !imgs || !imgs.length) return null;
  var o = {
    key: orphanKeyOf(rec.site, rec.id),
    site: rec.site || '',
    id: String(rec.id || ''),
    name: rec.name || '',
    avatar: rec.avatar || '',
    at: Date.now(),
    images: imgs.map(function (im) {
      return { url: im.url, src: im.src || '', kind: im.kind || '', alt: im.alt || '', local: !!im.local };
    })
  };
  return putOrphan(o);
}

// 删卡（或删记录）时的统一收口：delImages=true 才动文件，否则原样留在图库里
async function settleCardImages(rec, imgs, delImages) {
  var key = orphanKeyOf(rec && rec.site, rec && rec.id);
  var list = imgs || [];
  if (!list.length) { dropOrphan(key); return { images: 0, del: 0, kept: 0, keptInLib: false }; }
  if (delImages) {
    dropOrphan(key);
    var r = await deleteImagesOf(list);
    return { images: list.length, del: r.del, kept: r.kept, keptInLib: false };
  }
  keepOrphanImages(rec, list);
  return { images: list.length, del: 0, kept: 0, keptInLib: true };
}

async function removeCardImages(rec, ch, d, imgs, idxs) {
  idxs = (idxs || []).map(Number).filter(function (i) { return i >= 0 && i < imgs.length; });
  if (!idxs.length) { flash('先点选要删的图片', 2400, 'warn'); return; }
  var all = idxs.length >= imgs.length;
  var ok = await askConfirm({
    title: all ? ('清空这张卡的全部图片（' + imgs.length + ' 张）？') : ('删除选中的 ' + idxs.length + ' 张图片？'),
    detailHtml: '图片会从卡里移除，本地文件也会删掉（还被别的卡引用的会保留）；正文 / 开场白 / 世界书里引用它们的地方一起清掉。',
    okText: all ? '全部删除' : '删除',
    cancelText: '算了',
    danger: true
  });
  if (!ok) return;
  var delIdx = {}, delList = [], keep = [];
  idxs.forEach(function (i) { delIdx[i] = 1; delList.push(imgs[i]); });
  imgs.forEach(function (im, i) { if (!delIdx[i]) keep.push(im); });
  var delN = 0, sharedN = 0;
  var shared = sharedLibStems(rec && rec.avatar);
  for (var i = 0; i < delList.length; i++) {
    var delStem = libStemOf(delList[i].url) || libStemOf(delList[i].local) || libStemOf(delList[i].src);
    if (delStem && shared[delStem]) {
      // 这张图别的卡也在用：只从当前卡里摘掉，本地文件留着，不然那张卡会图裂
      sharedN++;
    } else if (await deleteLibImage(delList[i].url)) {
      delN++;
    }
    // 缩略图跟着一起清（内存 + IndexedDB），否则缓存只增不减
    if (delList[i].url) dropThumb(delList[i].url);
    if (delList[i].src && delList[i].src !== delList[i].url) dropThumb(delList[i].src);
  }
  // 「已删卡保留」的那一组图：没有角色卡可写回，改这份清单就行
  if (rec && rec.__orphan) {
    var oKey = orphanKeyOf(rec.site, rec.id);
    var bucket = findOrphan(oKey);
    if (bucket) {
      bucket.images = keep.map(function (im) {
        return { url: im.url, src: im.src || '', kind: im.kind || '', alt: im.alt || '', local: !!im.local };
      });
      if (bucket.images.length) putOrphan(bucket); else dropOrphan(oKey);
    }
    var om = document.querySelector('.ch-mask');
    if (om) om.remove();
    var oLeft = bucket && bucket.images ? bucket.images.length : 0;
    flash('已删除 ' + delList.length + ' 张图片' + (oLeft ? ('，这一组还剩 ' + oLeft + ' 张') : '，这一组已清空'), 4200, 'success');
    try { renderLib(); } catch (eL) { /* ignore */ }
    try { refreshMini(true); } catch (eM) { /* ignore */ }
    return;
  }
  var map = Object.create(null);
  delList.forEach(function (im) { if (im.url) map[im.url] = ''; if (im.src) map[im.src] = ''; });
  var locN = keep.filter(function (x) { return x.local; }).length;
  if (d) {
    ['description', 'first_mes', 'mes_example', 'scenario', 'system_prompt', 'post_history_instructions', 'creator_notes'].forEach(function (k) {
      if (typeof d[k] === 'string') d[k] = cleanImgText(swapUrls(d[k], map));
    });
    d.alternate_greetings = asArray(d.alternate_greetings).map(function (g) { return cleanImgText(swapUrls(g, map)); });
    if (d.character_book && Array.isArray(d.character_book.entries)) {
      d.character_book.entries.forEach(function (e) {
        if (!e || typeof e !== 'object') return;
        if (typeof e.content === 'string') e.content = cleanImgText(swapUrls(e.content, map));
        if (typeof e.comment === 'string') e.comment = cleanImgText(swapUrls(e.comment, map));
      });
    }
    var exts = (d.extensions && typeof d.extensions === 'object') ? d.extensions : (d.extensions = {});
    var meta = { images: keep, imgCount: keep.length, imgLocalized: locN, imgLocalFailed: keep.length - locN, imgDir: imgLibDir() };
    exts.cardharbor = Object.assign({}, exts.cardharbor || {}, meta);
    exts.missai = Object.assign({}, exts.missai || {}, meta);
    var vals = {
      name: d.name, creator: d.creator, character_version: d.character_version,
      tags: (d.tags || []).slice(), creator_notes: d.creator_notes,
      description: d.description, personality: d.personality, scenario: d.scenario,
      first_mes: d.first_mes, mes_example: d.mes_example, system_prompt: d.system_prompt,
      post_history_instructions: d.post_history_instructions,
      alternate_greetings: asArray(d.alternate_greetings),
      note: rec.note || '', extensions: d.extensions
    };
    try {
      await saveRecEdit(rec, ch, vals);
      rec.imgCount = keep.length;
      rec.imgLocalized = locN;
      rec.imgLocalFailed = keep.length - locN;
      putRec(rec);
      flushDBNow();
    } catch (e) { warn('删除图片后写回卡失败', e); }
  }
  var mask = document.querySelector('.ch-mask');
  if (mask) mask.remove();
  flash('已删除 ' + delList.length + ' 张图片' + (delN ? ('（本地文件 ' + delN + ' 个）') : '')
    + (sharedN ? ('，其中 ' + sharedN + ' 张还被别的卡用着，只从这张卡移除、文件保留') : ''), 4600, 'success');
  try { renderLib(); } catch (e2) { /* ignore */ }
  // 记录页上这张卡的「图 N」角标也要立刻跟着变（以前只刷图库，记录页要切页才更新）
  try { renderRecs(); } catch (eR) { /* ignore */ }
  try { refreshMini(true); } catch (e3) { /* ignore */ }
}

function openViewer(mask, list, start) {
  list = (list || []).filter(function (x) { return x && x.url; });
  if (!list.length) return;
  var old = mask.querySelector('.ch-gal-big');
  if (old) old.remove();
  var idx = Math.min(Math.max(0, start | 0), list.length - 1);
  var big = el('div', 'ch-gal-big');
  var img = document.createElement('img');
  img.draggable = false;
  img.alt = '';
  var prev = el('button', 'ch-gal-big-nav ch-gal-big-prev', '‹');
  var next = el('button', 'ch-gal-big-nav ch-gal-big-next', '›');
  var cnt = el('div', 'ch-gal-big-count', '');
  var hint = el('div', 'ch-gal-big-close', '点左侧 1/3 上一张 · 右侧 1/3 下一张 · 中间退出（也可左右滑）');
  big.appendChild(img);
  big.appendChild(prev);
  big.appendChild(next);
  big.appendChild(cnt);
  big.appendChild(hint);
  prev.addEventListener('click', function (e) { e.stopPropagation(); go(-1); });
  next.addEventListener('click', function (e) { e.stopPropagation(); go(1); });

  function render() {
    var it = list[idx];
    cnt.textContent = (idx + 1) + ' / ' + list.length;
    prev.disabled = idx <= 0;
    next.disabled = idx >= list.length - 1;
    img.src = it.url;
    img.dataset.idx = String(idx);
    hint.textContent = (it.local ? '本地图片' : '外链图片') + ' · 左 1/3 上一张 · 右 1/3 下一张 · 中间退出';
  }

  function go(d) {
    var n = idx + d;
    if (n < 0 || n >= list.length) return;
    idx = n;
    render();
  }

  // 关大图：从悬浮窗进来时连遮罩一起收掉，回到第二层图片网格；
  // 从图库页进来时只收大图，保留图库弹层。
  function closeBig() {
    try { document.removeEventListener('keydown', onKey); } catch (e) { /* ignore */ }
    big.remove();
    if (mask.classList && mask.classList.contains('ch-viewer-mask')) {
      try { mask.remove(); } catch (e) { /* ignore */ }
    }
  }

  var sx = 0, sy = 0, moved = false, down = false;
  big.addEventListener('pointerdown', function (e) {
    if (e.target === prev || e.target === next) return;
    down = true; moved = false;
    sx = e.clientX; sy = e.clientY;
  });
  big.addEventListener('pointermove', function (e) {
    if (!down) return;
    var dx = e.clientX - sx, dy = e.clientY - sy;
    if (Math.abs(dx) > 24 && Math.abs(dx) > Math.abs(dy)) moved = true;
    // 跟手：轻微位移给出翻页反馈
    if (moved) img.style.transform = 'translateX(' + Math.max(-80, Math.min(80, dx * 0.35)) + 'px)';
  });
  function end(e) {
    if (!down) return;
    down = false;
    var x = (e && e.clientX !== undefined) ? e.clientX : sx;
    var y = (e && e.clientY !== undefined) ? e.clientY : sy;
    var dx = x - sx, dy = y - sy;
    img.style.transform = '';
    // 滑动翻页（保留）：横向拖过 60px 就算翻
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) { go(dx < 0 ? 1 : -1); return; }
    if (Math.abs(dx) > 16 || Math.abs(dy) > 16) return;   // 拖了一下但够不上翻页 → 不当作点击
    // 点击分区：左 1/3 上一张，右 1/3 下一张，中间 1/3 退出
    var w = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    if (!w) { closeBig(); return; }
    if (x < w / 3) {
      if (idx > 0) go(-1);
      else flash('已经是第一张了', 1200, 'info');
      return;
    }
    if (x > w * 2 / 3) {
      if (idx < list.length - 1) go(1);
      else flash('已经是最后一张了', 1200, 'info');
      return;
    }
    closeBig();   // 中间 1/3：回上一级（悬浮窗第二层 / 图库弹层）
  }
  big.addEventListener('pointerup', end);
  big.addEventListener('pointercancel', function () {
    down = false; moved = false; img.style.transform = '';
  });

  // 键盘（电脑端）
  function onKey(e) {
    if (!mask.contains(big)) { document.removeEventListener('keydown', onKey); return; }
    if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === 'ArrowRight') go(1);
    else if (e.key === 'Escape') { closeBig(); }
  }
  document.addEventListener('keydown', onKey);

  var triedProxy = false;
  img.onerror = function () {
    var it = list[idx];
    if (!triedProxy && it.src) {
      triedProxy = true;
      var pu = hostProxyUrl(it.src);
      if (pu && pu !== img.src) { img.src = pu; return; }
    }
    hint.textContent = '这张图打不开（源站链接可能已失效），点「复制」拿原链去浏览器试试';
  };
  render();
  mask.appendChild(big);
}

// 复查缺图：把这张卡里没下成功的图重新抓一遍，抓到的写回卡里，
// 同时把正文 / 开场白 / 世界书里的外链地址一并换成本地路径。
async function redownloadMissing(rec, mask, btn) {
  var oldLabel = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '正在复查…'; }
  var ch = null;
  try { ch = await fetchCharacterFull(rec.avatar); } catch (e) { ch = null; }
  if (!ch) {
    var av = await healRecAvatar(rec);
    if (av) { try { ch = await fetchCharacterFull(av); } catch (e2) { ch = null; } }
  }
  var d = ch ? cardDataOf(ch) : null;
  if (!d) {
    if (btn) { btn.disabled = false; btn.textContent = oldLabel; }
    flash('读不到这张卡，没法复查', 3000, 'error');
    return;
  }
  var imgs = cardImageList({ data: d }, null);
  var miss = imgs.filter(function (x) { return !x.local || x.localFailed; });
  if (!miss.length) {
    if (btn) { btn.disabled = false; btn.textContent = oldLabel; }
    flash('没有缺图了', 2000, 'success');
    return;
  }
  var cid = (d.extensions && d.extensions.cardharbor && (d.extensions.cardharbor.id || d.extensions.cardharbor.site))
    ? String(d.extensions.cardharbor.id || d.name) : String(d.name || rec.name || '');
  var map = Object.create(null);
  var ok = 0, fail = 0, done = 0;
  // 先清掉下载缓存里那些失败留下的空壳，避免复查还走旧结果
  miss.forEach(function (x) { imgCacheDel(x.src || x.url); });
  showProgress(0, miss.length, '复查缺图 0 / ' + miss.length);
  var cursor = 0;
  async function worker() {
    while (cursor < miss.length) {
      var im = miss[cursor++];
      var url = im.src || im.url;
      if (!url || url.charAt(0) === '/') { done++; continue; }
      var dl = await downloadImageBytes(url, { tries: 4 });
      if (!dl) { fail++; done++; showProgress(done, miss.length, '复查缺图 ' + done + ' / ' + miss.length); continue; }
      var fmt = imgExtOf(url, dl.type, dl.b64);
      var name = libFileName(url, imgs.indexOf(im) + 1);
      var saved = await saveImageToLib(dl.b64, fmt, name);
      if (!saved.ok) saved = await saveImageToLib(dl.b64, fmt, name + '_' + String(Date.now()).slice(-5));
      if (!saved.ok) { fail++; im.localFailed = true; done++; showProgress(done, miss.length, '复查缺图 ' + done + ' / ' + miss.length); continue; }
      im.src = url;
      im.url = saved.url;
      im.local = true;
      delete im.localFailed;
      delete im.localError;
      map[url] = saved.url;
      try { primeThumbFromB64(dl.b64, dl.type, saved.url); } catch (eT) { /* ignore */ }
      ok++; done++;
      showProgress(done, miss.length, '复查缺图 ' + done + ' / ' + miss.length);
    }
  }
  var pool = [];
  for (var w = 0; w < Math.min(6, miss.length); w++) pool.push(worker());
  await Promise.all(pool);
  hideProgress(1200);
  // 写回卡：正文 / 开场白 / 备用开场白 / 世界书里的外链全部换成本地路径
  ['description', 'first_mes', 'mes_example', 'scenario', 'system_prompt', 'post_history_instructions'].forEach(function (k) {
    if (typeof d[k] === 'string') d[k] = swapUrls(d[k], map);
  });
  d.alternate_greetings = asArray(d.alternate_greetings).map(function (g) { return swapUrls(g, map); });
  if (d.character_book && Array.isArray(d.character_book.entries)) {
    d.character_book.entries.forEach(function (e) {
      if (!e || typeof e !== 'object') return;
      if (typeof e.content === 'string') e.content = swapUrls(e.content, map);
      if (typeof e.comment === 'string') e.comment = swapUrls(e.comment, map);
    });
  }
  var exts = (d.extensions && typeof d.extensions === 'object') ? d.extensions : (d.extensions = {});
  var locN = imgs.filter(function (x) { return x.local; }).length;
  var meta = { images: imgs, imgCount: imgs.length, imgLocalized: locN, imgLocalFailed: imgs.length - locN, imgDir: imgLibDir() };
  exts.cardharbor = Object.assign({}, exts.cardharbor || {}, meta);
  exts.missai = Object.assign({}, exts.missai || {}, meta);
  var vals = {
    name: d.name, creator: d.creator, character_version: d.character_version,
    tags: (d.tags || []).slice(), creator_notes: d.creator_notes,
    description: d.description, personality: d.personality, scenario: d.scenario,
    first_mes: d.first_mes, mes_example: d.mes_example, system_prompt: d.system_prompt,
    post_history_instructions: d.post_history_instructions,
    alternate_greetings: asArray(d.alternate_greetings),
    note: rec.note || '', extensions: d.extensions
  };
  try {
    await saveRecEdit(rec, ch, vals);
    rec.imgCount = imgs.length;
    rec.imgLocalized = locN;
    rec.imgLocalFailed = imgs.length - locN;
    putRec(rec);
    flushDBNow();
  } catch (e) {
    warn('复查后写回卡失败', e);
  }
  if (mask) mask.remove();
  flash('复查完成：补回 ' + ok + ' 张' + (fail ? ('，仍有 ' + fail + ' 张源站取不到（多半是源站文件已删）') : '，全部齐了'), 4200, ok ? 'success' : 'error');
  try { renderLib(); } catch (e2) { /* ignore */ }
}

// 兼容老调用点
function showGalleryBig(mask, url, alt) { openViewer(mask, [{ url: url, alt: alt, local: true }], 0); }

function copyText(text) {
  var s = String(text === undefined || text === null ? '' : text);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(s).catch(function () { copyByTextarea(s); });
      return;
    }
  } catch (e) { /* fallthrough */ }
  copyByTextarea(s);
}

function copyByTextarea(s) {
  try {
    var ta = document.createElement('textarea');
    ta.value = s;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  } catch (e) { /* ignore */ }
}

// 编辑弹层：进入时才单独读这一张卡的完整内容，字段跟酒馆原生编辑面板对齐；
// 保存后写回酒馆再丢掉这份内存副本（不缓存整库，避免卡多时卡顿）。
async function editRecDialog(rec) {
  if (document.querySelector('.ch-mask')) return;
  var ch = null;
  if (rec.avatar) {
    flash('正在读取这张角色卡…', 2200, 'info');
    try { ch = await fetchCharacterFull(rec.avatar); } catch (e) { ch = null; }
  }
  if (!ch) {
    // 记录里的 avatar 可能写坏了（老版本按建卡接口原文存下来），按卡名自愈一次再读
    var av = await healRecAvatar(rec);
    if (av) {
      try { ch = await fetchCharacterFull(av); } catch (e2) { ch = null; }
    }
  }
  var d = ch ? cardDataOf(ch) : null;
  var locked = !d;

  var exts = (d && d.extensions && typeof d.extensions === 'object') ? d.extensions : {};
  var dp = (exts && exts.depth_prompt) ? exts.depth_prompt : {};

  var defs = [
    { k: 'name', label: '角色名称', v: d ? (d.name || '') : (rec.name || ''), rows: 0 },
    { k: 'creator', label: '作者', v: d ? (d.creator || '') : (rec.author || ''), rows: 0 },
    { k: 'character_version', label: '版本', v: d ? (d.character_version || '') : '', rows: 0 },
    { k: 'tags', label: '标签（逗号分隔）', v: d ? (d.tags || []).join(', ') : '', rows: 0 },
    { k: 'creator_notes', label: '创作者备注', v: d ? (d.creator_notes || '') : '', rows: 3 },
    { k: 'description', label: '角色描述', v: d ? (d.description || '') : '', rows: 8 },
    { k: 'personality', label: '性格摘要', v: d ? (d.personality || '') : '', rows: 3 },
    { k: 'scenario', label: '场景', v: d ? (d.scenario || '') : '', rows: 3 },
    { k: 'first_mes', label: '开场白', v: d ? (d.first_mes || '') : '', rows: 5 },
    { k: 'mes_example', label: '对话示例', v: d ? (d.mes_example || '') : '', rows: 5 },
    { k: 'system_prompt', label: '系统提示词', v: d ? (d.system_prompt || '') : '', rows: 3 },
    { k: 'post_history_instructions', label: '历史后指令', v: d ? (d.post_history_instructions || '') : '', rows: 3 },
    { k: 'alternate_greetings', label: '备用开场白（一行一条）', v: d ? (d.alternate_greetings || []).join('\n') : '', rows: 4 },
    { k: 'note', label: '仓库备注（只存记录里，不写进卡）', v: rec.note || '', rows: 2 }
  ];

  var html = '<div class="ch-dialog ch-dialog-edit" role="dialog" aria-modal="true">'
    + '<div class="ch-dialog-title">编辑《' + esc(d ? (d.name || rec.name || '') : (rec.name || '')) + '》</div>'
    + (locked ? '<div class="ch-dialog-tip">没在角色库里读到这张卡（可能已被删除，或记录的绑定失效了）。现在只能改名称、作者和备注；想恢复正文，请先把它重新导入一次。</div>' : '')
    + '<div class="ch-edit-fields">';
  defs.forEach(function (f) {
    var dis = (locked && f.k !== 'note' && f.k !== 'creator' && f.k !== 'name') ? ' disabled' : '';
    html += '<label class="ch-edit-row"><span>' + esc(f.label) + '</span>';
    if (f.rows) {
      html += '<textarea data-k="' + f.k + '" rows="' + f.rows + '"' + dis + '>' + esc(f.v) + '</textarea>';
    } else {
      html += '<input data-k="' + f.k + '" type="' + (f.type || 'text') + '" value="' + esc(f.v) + '"' + dis + ' />';
    }
    html += '</label>';
  });
  html += '</div>'
    + '<div class="ch-dialog-actions">'
    + '  <button class="ch-btn ch-btn-ghost" data-act="cancel">取消</button>'
    + '  <button class="ch-btn ch-btn-primary" data-act="ok">保存修改</button>'
    + '</div></div>';

  var mask = document.createElement('div');
  mask.className = 'ch-mask';
  mask.innerHTML = html;
  document.body.appendChild(mask);

  return new Promise(function (resolve) {
    var done = false;
    function close() { if (!done) { done = true; mask.remove(); resolve(); } }
    mask.addEventListener('click', async function (e) {
      if (e.target === mask) { close(); return; }
      var b = e.target.closest ? e.target.closest('[data-act]') : null;
      if (!b || done) return;
      if (b.getAttribute('data-act') === 'cancel') { close(); return; }
      var vals = {};
      mask.querySelectorAll('[data-k]').forEach(function (n) { vals[n.getAttribute('data-k')] = n.value; });
      var ok = mask.querySelector('[data-act="ok"]');
      if (ok) { ok.disabled = true; ok.textContent = '保存中…'; }
      try {
        await saveRecEdit(rec, ch, vals);
        flash('已保存《' + (vals.name || rec.name) + '》', 3000, 'success');
        close();
        renderRecs();
      } catch (err) {
        flash('保存失败：' + errMsg(err), 4200, 'error');
        if (ok) { ok.disabled = false; ok.textContent = '保存修改'; }
      }
    });
  });
}

// ---------------------------------------------------------------------------
// 写回角色卡：所有「改卡」都从这里走，所以两条坑必须在这里堵住。
//
// 坑一：/api/characters/edit 在宿主里会重新编码头像，APNG / GIF 的多帧会被压成单帧。
//   updateExisting() 早就绕开了它（见那里的 __apng 判断），但删图 / 补存图片 / 改字段
//   都是走 saveRecEdit 的，之前没做同样的规避 —— 删一张图，动图头像就退化成首帧。
//   现在先探一下头像是不是动图：是就删卡（聊天保留）+ PNG 内嵌 chunk 级重写。
//
// 坑二：alternate_greetings / tags 由程序传入时是数组，走 textarea 那条「按行 / 按逗号拆」
//   会把一段多行开场白切成好几条。所以 saveRecEdit 同时接受数组形态，程序调用一律传数组。
// ---------------------------------------------------------------------------
var AV_ANIM_CACHE = Object.create(null);

async function avatarIsAnimated(avatar) {
  var key = String(avatar || '');
  if (!key) return false;
  if (AV_ANIM_CACHE[key] !== undefined) return AV_ANIM_CACHE[key];
  var animated = false;
  try {
    var res = await fetch('/characters/' + encodeURIComponent(key), { cache: 'force-cache' });
    if (res && res.ok) {
      var buf = await res.arrayBuffer();
      animated = isAnimatedPng(buf) || /^image\/(gif|webp|avif)/i.test(String(imageMime(buf) || ''));
    }
  } catch (e) { /* 读不到头就当静态，别拦着保存 */ }
  AV_ANIM_CACHE[key] = animated;
  return animated;
}

// 用原头像字节把卡重写一遍：PNG 内嵌卡只替换 chara / ccv3 块，头像的帧数据一个字节都不动。
// 先删后写是为了落到同一个文件名（聊天记录按文件名挂），删的时候 keepChats=true。
async function writeCardKeepAnimation(rec, card, ch) {
  var avName = String((ch && ch.avatar) || rec.avatar || '');
  var res = await fetch('/characters/' + encodeURIComponent(avName), { cache: 'no-store' });
  if (!res || !res.ok) throw new Error('读不到原头像文件，没法保留动图');
  var buf = await res.arrayBuffer();
  var blob = bufToBlob(buf, 'image/png');
  blob.__apng = blob;
  // 这条路是「先删后写」：删完到写回之间如果进程被杀 / 掉电，卡就真没了。
  // 动手之前先往回收站存一份快照，最坏情况还能从记录页恢复。
  try { await snapshotForDelete(rec); } catch (eSnap) { warn('写回前存快照失败（继续写）', eSnap); }
  try { await deleteCharacter(avName, true); } catch (e) { warn('写回前删旧卡失败，继续尝试覆盖', e); }
  invalidateLibrary();
  unregisterCharCache(avName, card);
  var av = null;
  try {
    av = normalizeAvatar(await importPngFallback(card, blob, blob));
  } catch (eImp) {
    // 动图路径没走通：退回静态首帧把卡建回来，至少别把用户的卡弄丢
    warn('动图写回失败，退回静态首帧重建', eImp);
    try {
      var staticPng = await ensureAvatarPng(blob);
      av = normalizeAvatar(await createCharacter(card, staticPng));
    } catch (e2) { av = null; }
  }
  if (!av) av = await resolveAvatarByName(card.data.name);
  if (!av) throw new Error('头像写回失败，卡可能没建回来，请重新导入一次');
  registerCharCache(av, card);
  try { await syncCtxChar(av, card); } catch (e) { /* ignore */ }
  try { await dedupeSameNameCards(card, av); } catch (e) { /* 同名副本清不掉不影响结果 */ }
  return av;
}

async function saveRecEdit(rec, ch, vals) {
  var name = String(vals.name || '').trim();
  if (!name) throw new Error('名称不能为空');
  // 数组 = 程序内部传的结构化值，直接采用；字符串 = 编辑弹层的输入，才需要拆
  var tags = Array.isArray(vals.tags)
    ? vals.tags.map(function (t) { return String(t).trim(); }).filter(Boolean)
    : String(vals.tags || '').split(/[,，、]+/).map(function (t) { return t.trim(); }).filter(Boolean);
  var description = String(vals.description || '');
  var creator = String(vals.creator || '').trim();
  var alts = Array.isArray(vals.alternate_greetings)
    ? vals.alternate_greetings.map(function (s) { return String(s).replace(/\r$/, ''); })
    : String(vals.alternate_greetings || '').split('\n').map(function (s) { return s.replace(/\r$/, ''); }).filter(function (s, i, a) { return s.length || (i < a.length - 1); });

  if (ch) {
    var base = Object.assign({}, cardDataOf(ch));
    base.name = name;
    base.creator = creator;
    base.character_version = String(vals.character_version || '').trim();
    base.tags = tags;
    base.creator_notes = String(vals.creator_notes || '');
    base.description = description;
    base.personality = String(vals.personality || '');
    base.scenario = String(vals.scenario || '');
    base.first_mes = String(vals.first_mes || '');
    base.mes_example = String(vals.mes_example || '');
    base.system_prompt = String(vals.system_prompt || '');
    base.post_history_instructions = String(vals.post_history_instructions || '');
    base.alternate_greetings = alts;

    // 插入深度提示词不在弹层编辑；保存时原值原样保留，不清空
    base.extensions = Object.assign({}, (base.extensions && typeof base.extensions === 'object') ? base.extensions : {});
    // 图片本地化改的是 extensions.missai.images，必须显式传进来才写得回去
    if (vals.extensions && typeof vals.extensions === 'object') base.extensions = vals.extensions;

    var card = { name: name, avatar: ch.avatar, data: base };
    var animatedAvatar = await avatarIsAnimated(ch.avatar);
    if (animatedAvatar) {
      var newAv = await writeCardKeepAnimation(rec, card, ch);
      if (newAv) rec.avatar = newAv;
    } else {
      await editCharacter(card, null, ch.avatar, ch);
    }
    invalidateLibrary();
    try { await refreshCharacterList(); } catch (e) { /* ignore */ }
    // 有的宿主在改名时会连 png 一起改名：从宿主已加载的列表里按名字找回这张卡，
    // 不去再拉一遍整库（卡多时那一步很慢）
    try {
      var S2 = st();
      var chars2 = (S2 && Array.isArray(S2.characters)) ? S2.characters : [];
      var hit = null;
      for (var ci = 0; ci < chars2.length; ci++) {
        var dd = cardDataOf(chars2[ci]);
        if (String(dd.name || '') === name) { hit = chars2[ci]; break; }
      }
      if (hit && hit.avatar) rec.avatar = String(hit.avatar);
    } catch (e) { /* ignore */ }
    // 用完就丢：不把这张卡的正文留在内存里
    LIB_CACHE.chars = null;
    LIB_CACHE.index = null;
    LIB_CACHE.at = 0;
  }
  rec.name = name;
  rec.author = creator;
  rec.tags = tags.slice(0, 8);
  rec.desc = clip(description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), 160);
  rec.note = String(vals.note || '');
  putRec(rec);
  return rec;
}

async function deleteRecDialog(rec) {
  var ch = null;
  if (rec.avatar) {
    try { ch = await fetchCharacterFull(rec.avatar); } catch (e) { ch = null; }
  }
  if (!ch) {
    var av = await healRecAvatar(rec);
    if (av) { try { ch = await fetchCharacterFull(av); } catch (e2) { ch = null; } }
  }
  var v = await askChoice({
    title: '删除《' + (rec.name || '') + '》',
    detail: ch
      ? '这张卡在角色库里还有实体。选择要删除的范围（聊天=这张卡的所有聊天存档）：'
      : '这条记录没有绑定角色库里的卡，删卡/删聊天会跳过。',
    checkbox: {
      label: '同时删除这张卡的图库图片（本地文件一起删）',
      note: '默认不勾：角色卡 / 记录删掉后，这些图会留在「图库 → 已删角色卡保留的图片」里，随时可以看或再删。',
      checked: false
    },
    buttons: [
      { label: '取消', value: null, kind: 'ghost' },
      { label: '只删扩展里的记录', value: 'rec' },
      { label: '只删角色卡', value: 'card' },
      { label: '只删本卡聊天记录', value: 'chats' },
      { label: '删角色卡 + 聊天记录', value: 'cardchat', kind: 'danger' },
      { label: '删角色卡 + 聊天记录 + 扩展记录', value: 'all', kind: 'danger' }
    ]
  });
  if (!v || !v.value) return;
  var choice = v.value;
  var delImages = !!v.checked;
  var delCard = (choice === 'card' || choice === 'cardchat' || choice === 'all');
  var delChats = (choice === 'chats' || choice === 'cardchat' || choice === 'all');
  var delRecFlag = (choice === 'rec' || choice === 'all');
  var av2 = String(rec.avatar || '').trim();
  var chatN = 0;
  // 先把这张卡的本地图抄下来：图库要不要一起删，等卡删完再处理（顺序反了就捞不到清单）
  var libImgs = [];
  if (delCard || delRecFlag) { try { libImgs = await cardLibraryImages(rec); } catch (eI) { libImgs = []; } }
  // 真要删东西了：先备份到回收站（恢复时能重建卡）
  if (delCard || delRecFlag) { try { trashPut(await snapshotForDelete(rec)); } catch (eT) { /* 备份失败不拦删除 */ } }
  try {
    if (av2 && delCard) {
      await deleteCharacter(av2, !delChats); // keepChats=true → 不连聊天一起删
      dropCharFromCtx(av2);
    }
    if (av2 && delChats && !delCard) chatN = await deleteCharacterChats(av2);
  } catch (e) {
    flash('删除失败：' + errMsg(e), 4200, 'error');
    return;
  }
  if (delRecFlag) delRec(rec.site, rec.id);
  // 图库单独处理：勾了才删文件，不勾就留成图库里的一组
  var lr = null;
  if (libImgs.length && (delCard || delRecFlag)) {
    try { lr = await settleCardImages(rec, libImgs, delImages); } catch (eS) { lr = null; }
  }
  flushDB();
  var msg = '已删除';
  if (delCard) msg += '角色卡';
  if (delChats) msg += (msg === '已删除' ? '' : ' + ') + '聊天' + (chatN ? '(' + chatN + ')' : '');
  if (delRecFlag) msg += (msg === '已删除' ? '' : ' + ') + '记录';
  if (lr && lr.keptInLib) msg += '，图库图 ' + lr.images + ' 张已保留';
  else if (lr && lr.del) msg += '，删图库图 ' + lr.del + ' 张';
  if (lr && lr.kept) msg += (lr.kept + ' 张还被别的卡用着、已保留');
  flash(msg, 3200, 'success');
  invalidateLibrary();
  renderRecs();
  try { renderLib(); } catch (eL) { /* ignore */ }
}

// 多选删除：勾选若干条记录（可跨页），全选本页只是快速批量勾选
function recSelKeys() {
  return Object.keys(REC.sel).filter(function (k) { return REC.sel[k]; });
}

// 与浏览页导入一致的选中反馈：整行描边 + 「已选」标签
function applyRecRowSelection(row, key) {
  if (!row) return;
  var on = !!REC.sel[key];
  row.classList.toggle('ch-card-selected', on);
  var tag = row.querySelector('.ch-selected-tag');
  if (on) {
    if (!tag) {
      var main = row.querySelector('.ch-card-main');
      if (main) main.appendChild(el('span', 'ch-selected-tag', '已选'));
    }
  } else if (tag) {
    tag.remove();
  }
}

function updateRecSelInfo() {
  var n = recSelKeys().length;
  var info = $('ch-rec-selinfo');
  if (info) info.textContent = n ? ('已选 ' + n + ' 条') : '未选';
  var del = $('ch-rec-delsel');
  if (del) del.disabled = !n;
}

function selectRecPage() {
  var keys = REC.sliceKeys || [];
  if (!keys.length) { flash('当前页没有可选的卡', 2200, 'warn'); return; }
  keys.forEach(function (k) { REC.sel[k] = true; });
  renderRecs(true);
  flash('已勾选本页 ' + keys.length + ' 条', 2200, 'info');
}

function clearRecSel() {
  REC.sel = {};
  renderRecs(true);
  flash('已取消勾选', 1800, 'info');
}

// 全选所有记录（跨页，不只是当前页）
function selectRecAll() {
  var all = allRecs();
  if (!all.length) { flash('还没有记录', 2200, 'warn'); return; }
  var sel = {};
  all.forEach(function (r) { sel[recKey(r.site, r.id)] = true; });
  REC.sel = sel;
  renderRecs(true);
  flash('已选中全部 ' + all.length + ' 条记录', 2400, 'info');
}

async function deleteCharacterChats(avatar) {
  var av = String(avatar || '');
  if (!av) return 0;
  var res = await fetch('/api/characters/chats', {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ avatar_url: av, simple: true })
  });
  if (!res.ok) throw new Error('读取聊天列表失败 HTTP ' + res.status);
  var list = await res.json();
  if (!Array.isArray(list) || !list.length) return 0;
  var n = 0;
  for (var i = 0; i < list.length; i++) {
    var cf = list[i] && list[i].file_name;
    if (!cf) continue;
    var r2 = await fetch('/api/chats/delete', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ chatfile: cf, avatar_url: av })
    });
    if (r2.ok) n++;
    if (i % 5 === 0) await sleep(0);
  }
  return n;
}

async function deleteSelectedRecs() {
  if (UI.busy) return;
  var keys = recSelKeys();
  if (!keys.length) { flash('先勾选要删除的记录', 2400, 'warn'); return; }
  var db = loadDB();
  var recs = keys.map(function (k) { return db.items[k]; }).filter(Boolean);
  if (!recs.length) { REC.sel = {}; renderRecs(); return; }
  var withCard = recs.filter(function (r) { return String(r.avatar || '').trim(); }).length;
  var v = await askChoice({
    title: '删除 ' + recs.length + ' 条记录',
    detail: '其中 ' + withCard + ' 条绑定了角色库里的卡。选择要删除的范围（聊天=这张卡的所有聊天存档）：',
    checkbox: {
      label: '同时删除这些卡的图库图片（本地文件一起删）',
      note: '默认不勾：卡删掉后图会留在「图库 → 已删角色卡保留的图片」里，随时可以看或再删。',
      checked: false
    },
    buttons: [
      { label: '取消', value: null, kind: 'ghost' },
      { label: '只删扩展里的记录', value: 'rec' },
      { label: '只删角色卡', value: 'card' },
      { label: '只删本卡聊天记录', value: 'chats' },
      { label: '删角色卡 + 聊天记录', value: 'cardchat', kind: 'danger' },
      { label: '删角色卡 + 聊天记录 + 扩展记录', value: 'all', kind: 'danger' }
    ]
  });
  if (!v || !v.value) return;
  var choice = v.value;
  var delImages = !!v.checked;
  var delCard = (choice === 'card' || choice === 'cardchat' || choice === 'all');
  var delChats = (choice === 'chats' || choice === 'cardchat' || choice === 'all');
  var delRecFlag = (choice === 'rec' || choice === 'all');
  UI.busy = true;
  UI.busyAt = Date.now();
  var done = 0, fail = 0, chatN = 0, keepGroups = 0, delImgN = 0;
  try {
    // 先把要删的这批备份进回收站（批量删除最容易误选）
    try {
      var backups = await snapshotMany(recs, recs.length <= 40);
      backups.forEach(function (b) { if (b) trashPut(b); });
    } catch (eB) { /* 备份失败不拦删除 */ }
    for (var i = 0; i < recs.length; i++) {
      var r = recs[i];
      var av = String(r.avatar || '').trim();
      var bad = false;
      // 图库清单要在删卡之前捞（卡删了就取不到图了）；明确没图的记录不白跑一趟
      var libImgs = [];
      if ((delCard || delRecFlag) && av && !(r.imgChecked && !Number(r.imgCount))) {
        try { libImgs = await cardLibraryImages(r); } catch (eI) { libImgs = []; }
      }
      if (av && delCard) {
        try {
          await deleteCharacter(av, !delChats); // keepChats=true → 不连聊天一起删
          dropCharFromCtx(av);
        } catch (e) {
          bad = true;
          log('批量删卡失败', r.name, errMsg(e));
        }
      }
      if (av && delChats && !delCard) {
        try { chatN += await deleteCharacterChats(av); } catch (e2) { bad = true; log('批量删聊天失败', r.name, errMsg(e2)); }
      }
      if (delRecFlag) delRec(r.site, r.id);
      // 卡没删成功就别动图：否则角色卡还在、图没了，卡里全是裂图
      if (libImgs.length && !(delCard && av && bad)) {
        try {
          var lr = await settleCardImages(r, libImgs, delImages);
          if (lr && lr.keptInLib) keepGroups++;
          if (lr && lr.del) delImgN += lr.del;
        } catch (eS) { /* 图库处理失败不影响删卡结果 */ }
      }
      if (bad) fail++; else done++;
      if (i % 10 === 0) await sleep(0);
    }
  } finally {
    // 同类的坑：中途抛错没 finally 的话，这一整块面板就永久「忙」，只能重启
    UI.busy = false;
    UI.busyAt = 0;
  }
  REC.sel = {};
  flushDB();
  invalidateLibrary();
  renderRecs();
  var msg = '完成：处理 ' + done + ' 条';
  if (chatN) msg += '，删聊天 ' + chatN + ' 个';
  if (keepGroups) msg += '，' + keepGroups + ' 组图库图已保留';
  if (delImgN) msg += '，删图库图 ' + delImgN + ' 张';
  if (fail) msg += '，' + fail + ' 条出错（头像对不上或无权限）';
  flash(msg, 4600, fail ? 'error' : 'success');
  try { renderLib(); } catch (eL) { /* ignore */ }
}

async function applyAllUpdates() {
  if (UI.busy) return;
  var recs = allRecs().filter(function (r) { return r.updateAvailable; });
  if (!recs.length) { flash('没有待更新的卡'); return; }
  UI.busy = true;
  UI.busyAt = Date.now();
  var stat = $('ch-rec-status');
  var done = 0, failed = 0;
  try {
    for (var i = 0; i < recs.length; i++) {
      if (stat) stat.textContent = '更新 ' + (i + 1) + '/' + recs.length + '：《' + recs[i].name + '》';
      try {
        var found = await checkUpdateFor(recs[i]);
        if (!found) {
          delete recs[i].updateAvailable;
          putRec(recs[i]);
          done++;
        } else {
          await applyUpdate(found);
          done++;
        }
      } catch (e) {
        failed++;
        log('更新失败', recs[i].name, errMsg(e));
      }
      await sleep(160);
    }
  } finally {
    UI.busy = false;
    UI.busyAt = 0;
  }
  if (stat) stat.textContent = '更新完成：成功 ' + done + (failed ? ('，失败 ' + failed) : '');
  flash('更新完成：成功 ' + done + (failed ? ('，失败 ' + failed) : ''), 4000);
  renderRecs();
}

async function doScan() {
  if (UI.busy) return;
  UI.busy = true;
  UI.busyAt = Date.now();
  var stat = $('ch-rec-status');
  if (stat) stat.textContent = '正在刷新角色列表…';
  try {
    var r = await scanLibrary(function (i, n) {
      if (stat) stat.textContent = '同步中 ' + i + '/' + n;
    }, { fresh: true });
    var parts = ['角色 ' + r.total + ' 张', '记录 → ' + recCount() + ' 条', '新增 ' + r.added];
    if (r.removed) parts.push('移除已删卡 ' + r.removed);
    if (r.merged) parts.push('合并重复行 ' + r.merged);
    if (r.bound) parts.push('补绑 ' + r.bound);
    if (r.unbound) parts.push('解绑 ' + r.unbound);
    if (r.kept) parts.push('暂留待确认 ' + r.kept);
    if (r.skipped) parts.push('无图卡按设置未登记 ' + r.skipped);
    var msg = '同步完成：' + parts.join('，');
    renderRecs(true);
    if (stat) stat.textContent = msg;
    flash(msg, 5200, r.skipped ? 'warn' : 'success');
  } catch (e) {
    if (stat) stat.textContent = '扫描失败：' + errMsg(e);
    chLog('error', 'scan', '扫描角色库失败', { error: errMsg(e) });
  } finally {
    UI.busy = false;
    UI.busyAt = 0;
  }
}

async function doRebindAll() {
  if (UI.busy) return;
  UI.busy = true;
  UI.busyAt = Date.now();
  var stat = $('ch-rec-status');
  if (stat) stat.textContent = '正在匹配角色库…';
  try {
    // 只用前端已加载的列表：手机上调一次 /api/characters/all 就是几十 MB，必卡
    var chars = charsFromCtx();
    if (!chars.length) chars = await listCharacters();
    var byAvatar = {};
    chars.forEach(function (c) { if (c.avatar) byAvatar[String(c.avatar)] = c; });
    var recs = allRecs();
    var fixed = 0, lost = 0;
    recs.forEach(function (r) {
      if (r.avatar && byAvatar[String(r.avatar)]) return;
      var hit = matchRecChar(chars, r);
      if (hit && hit.avatar) {
        if (String(hit.avatar) !== String(r.avatar || '')) {
          var prev = (r.prevAvatars || []).slice();
          if (r.avatar) prev.push(r.avatar);
          r.avatar = hit.avatar;
          r.prevAvatars = prev.slice(-5);
          putRec(r);
        }
        fixed++;
      } else {
        lost++;
      }
    });
    var msg = '修复绑定：重新对上 ' + fixed + ' 条，仍找不到 ' + lost + ' 条（角色库里确实没有这些卡了）';
    renderRecs();
    if (stat) stat.textContent = msg;
    flash(msg, 4600, lost ? 'warn' : 'success');
  } catch (e) {
    if (stat) stat.textContent = '修复失败：' + errMsg(e);
    flash('修复绑定失败：' + errMsg(e), 4000, 'error');
  } finally {
    UI.busy = false;
    UI.busyAt = 0;
  }
}

async function doCheckUpdates() {
  if (UI.busy) return;
  var recs = allRecs().filter(function (r) { return r.site !== 'local'; });
  if (!recs.length) { flash('没有站点记录可检查'); return; }
  UI.busy = true;
  UI.busyAt = Date.now();
  var stat = $('ch-rec-status');
  UI.pending = [];
  try {
    for (var i = 0; i < recs.length; i++) {
      var rec = recs[i];
      if (stat) stat.textContent = '检查更新 ' + (i + 1) + '/' + recs.length + '：《' + rec.name + '》';
      try {
        var found = await checkUpdateFor(rec);
        if (found) {
          rec.updateAvailable = true;
          putRec(rec);
          UI.pending.push(found);
        } else if (rec.updateAvailable) {
          delete rec.updateAvailable;
          putRec(rec);
        }
      } catch (e) {
        log('检查失败', rec.name, errMsg(e));
      }
      await sleep(120);
    }
  } finally {
    UI.busy = false;
    UI.busyAt = 0;
  }
  if (stat) stat.textContent = '检查完成：' + UI.pending.length + ' 张有更新';
  flash(UI.pending.length ? (UI.pending.length + ' 张卡可更新') : '全部都是最新的');
  renderRecs();
  if (cfg.autoUpdate && UI.pending.length) {
    await applyAllUpdates();
  }
}

async function applyOneUpdate(rec) {
  if (UI.busy) return;
  UI.busy = true;
  UI.busyAt = Date.now();
  flash('正在更新《' + rec.name + '》…', 6000);
  try {
    var found = await checkUpdateFor(rec);
    if (!found) {
      delete rec.updateAvailable;
      putRec(rec);
      flash('这张卡已经是最新的');
      renderRecs();
      return;
    }
    var r = await applyUpdate(found);
    delete rec.updateAvailable;
    putRec(rec);
    flash('已更新（' + r.mode + '）');
    renderRecs();
  } catch (e) {
    flash('更新失败：' + errMsg(e), 4000);
  } finally {
    UI.busy = false;
    UI.busyAt = 0;
  }
}

function doExport() {
  try {
    var data = exportRecs();
    var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'card-harbor-records-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 2000);
    flash('已导出记录文件');
  } catch (e) {
    flash('导出失败：' + errMsg(e));
  }
}

function doImportFile() {
  var input = $('ch-file');
  var file = input && input.files && input.files[0];
  if (!file) return;
  var reader = new FileReader();
  reader.onload = function () {
    try {
      var obj = JSON.parse(String(reader.result));
      var n = importRecs(obj, 'merge');
      flash('已合并 ' + n + ' 条记录');
      renderRecs();
    } catch (e) {
      flash('导入失败：' + errMsg(e));
    } finally {
      if (input) input.value = '';
    }
  };
  reader.readAsText(file);
}

async function doClear() {
  var n = allRecs().length;
  var yes = await askConfirm({
    title: '清空全部导入记录？',
    detailHtml: '会删掉 ' + n + ' 条导入台账（含收藏、备注、图片清单与来源绑定），角色卡本身和聊天记录不动。可以在清空前先「导出记录」留一份。',
    okText: '清空记录',
    cancelText: '算了',
    danger: true
  });
  if (!yes) return;
  // 清空前先整份备份进回收站：这是最容易被误点的一个按钮
  UI.busy = true;
  UI.busyAt = Date.now();
  try {
    var list = allRecs();
    // 太大就不逐张拉卡身了，只存台账（卡本身还在角色库里，能重新扫描回来）
    var allSnap = await snapshotMany(list, list.length <= 40);
    allSnap.forEach(function (b) { if (b) trashPut(b); });
  } catch (eB) {
    /* 备份失败不拦清空 */
  } finally {
    UI.busy = false;
    UI.busyAt = 0;
  }
  clearRecs();
  flash('记录已清空（角色卡本身没有动，可在「回收站」里恢复记录）');
  renderRecs();
}

// ------------------------------- 设置页 ----------------------------------
function fillSettings() {
  function set(id, v) { var n = $(id); if (n) n.value = v; }
  function setChk(id, v) { var n = $(id); if (n) n.checked = !!v; }
  set('ch-c-missaiHost', cfg.missaiHost);
  set('ch-c-soulaiHost', cfg.soulaiHost);
  set('ch-c-soulaiToken', cfg.soulaiToken);
  set('ch-c-chubHost', cfg.chubHost);
  set('ch-c-risuHost', cfg.risuHost || 'realm.risuai.net');
  set('ch-c-risuToken', cfg.risuToken || '');
  set('ch-c-meimoHost', cfg.meimoHost || 'meimoai15.com');
  set('ch-c-transport', cfg.transport);
  set('ch-c-relayPrefix', cfg.relayPrefix);
  setChk('ch-c-skipConfirm', cfg.skipConfirm !== false);
  setChk('ch-c-thumbProxy', cfg.thumbProxy !== false);
  setChk('ch-c-withBook', cfg.withBook);
  set('ch-c-updateMode', cfg.updateMode);
  setChk('ch-c-autoCheckOnOpen', cfg.autoCheckOnOpen);
  setChk('ch-c-autoUpdate', cfg.autoUpdate);
  set('ch-c-pageSize', cfg.pageSize);
  set('ch-c-avatarMax', cfg.avatarMax);
  set('ch-c-importTimeout', cfg.importTimeout || 600);
  setChk('ch-c-localizeImages', cfg.localizeImages !== false);
  setChk('ch-c-recordOnlyWithImages', cfg.recordOnlyWithImages !== false);
  setChk('ch-c-debug', String(cfg.debug) === '1');
  setChk('ch-c-staticThumbs', cfg.staticThumbs !== false);
  setChk('ch-c-showWand', cfg.showWand === true);
  setChk('ch-c-wandDirect', cfg.wandDirect !== false);
  setChk('ch-c-showMini', cfg.showMini !== false);
  set('ch-c-imgDir', cfg.imgDir || 'card-harbor');
  var info = $('ch-cfginfo');
  if (info) {
    var t = NET.transport === 'pending' ? '还没发过请求' : NET.transport;
    info.textContent = '记录 ' + recCount() + ' 条 · Tauri HTTP ' + (tauriAvailable() ? '可用' : '不可用') + ' · 上次通道：' + t;
  }
  var uinfo = $('ch-updateinfo');
  if (uinfo) uinfo.textContent = '当前 v' + VERSION + ' · ' + EXT_REPO;
}

function doSaveSettings() {
  function val(id) { var n = $(id); return n ? n.value : ''; }
  function chk(id) { var n = $(id); return !!(n && n.checked); }
  cfg.missaiHost = String(val('ch-c-missaiHost') || 'missai.space').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  cfg.soulaiHost = String(val('ch-c-soulaiHost') || 'gre.iggyj.com').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  cfg.soulaiToken = String(val('ch-c-soulaiToken') || '').trim();
  cfg.chubHost = String(val('ch-c-chubHost') || 'gateway.chub.ai').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  cfg.risuHost = String(val('ch-c-risuHost') || 'realm.risuai.net').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  cfg.risuToken = String(val('ch-c-risuToken') || '').trim();
  var meimoNewHost = String(val('ch-c-meimoHost') || 'meimoai15.com').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (meimoNewHost !== cfg.meimoHost) { cfg.meimoHost = meimoNewHost; meimo._cats = null; }
  cfg.transport = val('ch-c-transport') || 'auto';
  cfg.relayPrefix = String(val('ch-c-relayPrefix') || '').trim();
  cfg.skipConfirm = chk('ch-c-skipConfirm');
  cfg.thumbProxy = chk('ch-c-thumbProxy');
  cfg.withBook = chk('ch-c-withBook');
  cfg.updateMode = val('ch-c-updateMode') || 'inplace';
  cfg.autoCheckOnOpen = chk('ch-c-autoCheckOnOpen');
  cfg.autoUpdate = chk('ch-c-autoUpdate');
  cfg.pageSize = clamp(val('ch-c-pageSize'), 5, 50);
  cfg.avatarMax = clamp(val('ch-c-avatarMax'), 256, 2048);
  cfg.importTimeout = clamp(val('ch-c-importTimeout') || 600, 120, 3600);
  cfg.localizeImages = chk('ch-c-localizeImages');
  cfg.recordOnlyWithImages = chk('ch-c-recordOnlyWithImages');
  cfg.debug = chk('ch-c-debug') ? '1' : '';
  cfg.staticThumbs = chk('ch-c-staticThumbs');
  cfg.showWand = chk('ch-c-showWand');
  cfg.wandDirect = chk('ch-c-wandDirect');
  cfg.showMini = chk('ch-c-showMini');
  cfg.miniHidden = false;
  cfg.imgDir = String(val('ch-c-imgDir') || 'card-harbor').replace(/[\\\/:*?"<>|]/g, '').replace(/\.{2,}/g, '').trim().slice(0, 64) || 'card-harbor';
  saveSettings();
  fillSettings();
  exposeDevHooks();
  try {
    var wEl = $('ch-wand');
    if (wEl) wEl.hidden = !!hostWandEl() || cfg.showWand === false;
    refreshMini(true);
  } catch (e) { /* ignore */ }
  flash('设置已保存');
}

// ------------------------------- 自更新 ----------------------------------
var EXT_REPO = 'https://github.com/SCNIE/card-harbor';
var EXT_RAW = 'https://raw.githubusercontent.com/SCNIE/card-harbor/main/';
// 当前脚本的真实路径，用来反推扩展目录名（zip 安装的目录常带 -main 后缀）
var SELF_SRC = '';
try { SELF_SRC = String((document.currentScript && document.currentScript.src) || ''); } catch (e) { SELF_SRC = ''; }

// 安装器是匿名 git clone，私有仓库它拉不到；先探一下 raw 能不能读，能读才敢删旧的
async function extRepoReadable() {
  try {
    var r = await fetch(EXT_RAW + 'manifest.json?t=' + Date.now(), { cache: 'no-store' });
    return !!r.ok;
  } catch (e) { return false; }
}

// 远端 manifest 上的版本号（用来兜住宿主 /api/extensions/update 误报“已最新”）
async function fetchRemoteVersion() {
  try {
    var r = await fetch(EXT_RAW + 'manifest.json?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return '';
    var j = await r.json();
    return String((j && j.version) || '');
  } catch (e) { return ''; }
}

function verNum(v) {
  var p = String(v || '').replace(/^v/i, '').split('.');
  var a = parseInt(p[0], 10) || 0, b = parseInt(p[1], 10) || 0, c = parseInt(p[2], 10) || 0;
  return a * 10000 + b * 100 + c;
}

async function extApi(path, body) {
  var out = { ok: false, status: 0, text: '' };
  try {
    var res = await fetch(path, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body) });
    out.status = res.status;
    try { out.text = await res.text(); } catch (e) { out.text = ''; }
    out.ok = res.ok;
  } catch (e) {
    out.error = errMsg(e);
  }
  return out;
}

function extSelfName() {
  var m = SELF_SRC.match(/\/extensions\/(.+?)\/[^\/]+(?:\?|#|$)/);
  return m ? decodeURIComponent(m[1]) : 'card-harbor';
}

function extDirUrl() {
  var m = String(SELF_SRC || '').match(/^.*\/extensions\/[^\/]+\//);
  return m ? m[0] : '';
}

// 删除旧目录：404 视为“本来就没有”，继续装；其它错误才算失败
async function deleteExt(selfName) {
  var names = [selfName, 'card-harbor'];
  names = names.filter(function (n, i) { return n && names.indexOf(n) === i; });
  for (var i = 0; i < names.length; i++) {
    var r = await extApi('/api/extensions/delete', { extensionName: names[i], global: false });
    if (!r.ok && r.status === 403) r = await extApi('/api/extensions/delete', { extensionName: names[i], global: true });
    if (r.ok) return r;
    if (r.status === 404) continue;
    return r;
  }
  return { ok: true, status: 404, text: '' };
}

function reloadSoon(ms) {
  setTimeout(function () { try { location.reload(); } catch (e) { /* ignore */ } }, ms || 800);
}

// 安装：git → zip，各给两轮机会，中间退避。
// 宿主刚删完目录时经常要缓一下才认，一次失败就放弃代价太大（扩展已经没了）。
async function installWithRetry(say) {
  var attempts = [
    { url: EXT_REPO, branch: 'main', wait: 0 },
    { url: EXT_REPO, branch: 'main', wait: 1000 },
    { url: EXT_REPO + '/archive/refs/heads/main.zip', wait: 1200 },
    { url: EXT_REPO + '/archive/refs/heads/main.zip', wait: 2500 }
  ];
  var last = { ok: false, status: 0, text: '' };
  for (var i = 0; i < attempts.length; i++) {
    var a = attempts[i];
    if (a.wait) {
      if (say) say(i < 2 ? '正在重试安装（git）…' : 'git 装不上，改用 zip 包…');
      await new Promise(function (r) { setTimeout(r, a.wait); });
    }
    var body = { url: a.url, global: false };
    if (a.branch) body.branch = a.branch;
    last = await extApi('/api/extensions/install', body);
    if (!last.ok && last.status === 403) {
      body.global = true;
      last = await extApi('/api/extensions/install', body);
    }
    if (last.ok) return last;
  }
  return last;
}

async function runSelfUpdate() {
  var btn = $('ch-selfupdate');
  var box = $('ch-updateinfo');
  function say2(s, bad) {
    if (!box) return;
    box.textContent = s;
    box.className = 'ch-hint' + (bad ? ' ch-error' : '');
  }
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  try {
    say2('正在检查更新…');
    var remoteVer = await fetchRemoteVersion();
    var remoteNewer = !!remoteVer && verNum(remoteVer) > verNum(VERSION);
    var selfName = extSelfName();

    // 1) 宿主原生更新（只对 git 目录有效）
    var up = await extApi('/api/extensions/update', { extensionName: selfName, global: false });
    if (!up.ok && up.status === 403) up = await extApi('/api/extensions/update', { extensionName: selfName, global: true });
    if (up.ok) {
      var j = null;
      try { j = JSON.parse(up.text); } catch (e) { j = null; }
      if (j && j.isUpToDate) {
        if (!remoteNewer) {
          say2('已经是最新版（v' + VERSION + (remoteVer ? ' / 远端 v' + remoteVer : '') + '）');
          return;
        }
        say2('远端已是 v' + remoteVer + '，本地还是 v' + VERSION + '，准备重装…');
      } else {
        say2('已更新到 ' + ((j && j.shortCommitHash) || '最新版本') + '，正在刷新页面…');
        reloadSoon(800);
        return;
      }
    }

    // 2) 仓库必须匿名可读，否则删了也装不回来
    if (!remoteVer) {
      say2('仓库现在是私有的，手机端无法匿名拉取。请先在 GitHub 把 SCNIE/card-harbor 临时改成 Public，再点一次这个按钮。', true);
      return;
    }

    var yes = await askConfirm({
      title: '自动删旧版并重装？',
      detailHtml: '当前 v' + VERSION + '，远端 v' + remoteVer + '。会把扩展目录删掉再重新装一次（导入台账和聊天记录存在浏览器 / 酒馆本地，不会丢）。',
      okText: '删旧装新',
      cancelText: '取消',
      danger: true
    });
    if (!yes) { say2('已取消'); return; }

    say2('正在删除旧版本…');
    var del = await deleteExt(selfName);
    if (!del.ok) {
      say2('删除失败：' + (del.text || del.error || ('HTTP ' + del.status)) + '　已中止，未动安装。', true);
      return;
    }

    // 删完再装，装不回来就只剩空目录 —— 所以这里多给几次机会、逐次退避，
    // 全都失败时把「怎么手动装回来」写清楚，而不是只说一句旧目录已删除。
    say2('正在安装最新版…');
    var inst = await installWithRetry(say2);
    if (!inst.ok) {
      say2('安装失败：' + (inst.text || inst.error || ('HTTP ' + inst.status))
        + '　旧目录已删除。请到「扩展 → 安装扩展」里粘贴 ' + EXT_REPO + ' 重新安装一次，'
        + '或点此按钮再试一遍。', true);
      return;
    }
    say2('安装完成，正在刷新页面…');
    reloadSoon(1000);
  } catch (e) {
    say2('更新失败：' + errMsg(e), true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ------------------------------- 挂载 -------------------------------------
function mountSettingsEntry() {
  var tries = 0;
  function tick() {
    tries++;
    var host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) {
      if (tries < 30) setTimeout(tick, 1500);
      return;
    }
    if (document.getElementById('ch-open-inline')) return;
    var box = el('div', 'ch-inline');
    var b = el('button', 'ch-btn ch-btn-primary', '打开角色卡仓库');
    b.id = 'ch-open-inline';
    b.addEventListener('click', function () { toggleDrawer(true); });
    var note = el('div', 'ch-inline-note', '从蜜丝AI / SoulAI / Chub.ai 抓卡导入角色库，按内容指纹判重、可检测更新');
    box.appendChild(b);
    box.appendChild(note);
    host.appendChild(box);
  }
  tick();
}

function boot() {
  ensureSettings();
  exposeDevHooks();
  chLogRestore();
  chLog('info', 'boot', '扩展启动 v' + VERSION, {
    origin: (typeof location !== 'undefined' ? String(location.origin || '') : ''),
    ua: (typeof navigator !== 'undefined' ? String(navigator.userAgent || '').slice(0, 120) : ''),
    source: cfg.source, transport: cfg.transport, host: location.host
  });
  // 抓到未处理的异常也落一条：否则用户只会看到「转圈然后没了」
  try {
    if (!window.__chErrHooked) {
      window.__chErrHooked = 1;
      window.addEventListener('error', function (ev) {
        try {
          chLog('error', 'ui', '未捕获异常：' + String((ev && ev.message) || ''), {
            file: chShortUrl(ev && ev.filename, 60), line: ev && ev.lineno, col: ev && ev.colno
          });
        } catch (e) { /* ignore */ }
      });
      window.addEventListener('unhandledrejection', function (ev) {
        try {
          var r = ev && ev.reason;
          chLog('error', 'ui', '未处理的 Promise 拒绝：' + errMsg(r), r && r.stack ? String(r.stack).slice(0, 300) : '');
        } catch (e) { /* ignore */ }
      });
    }
  } catch (e) { /* ignore */ }
  // 读一次安装目录，图库页才能显示磁盘路径（拿不到就只显示酒馆内路径）
  resolveHostDirs().catch(function () {});
  buildUI();
  mountSettingsEntry();
  log('已加载 v' + VERSION + '，记录 ' + recCount() + ' 条');
  // 挂上酒馆的角色事件：删卡 / 改名 / 复制 / 编辑 / 列表刷新后，扩展记录跟着变
  if (!bindStEvents()) setTimeout(function () { bindStEvents(); }, 2600);
  // 列表加载 / 翻页后高度会变：滑动条改由 scroll + ResizeObserver 驱动（见 bindRailScroll），
  // 这里不再用 900ms 轮询去量布局。
  // 兜底：宿主没发事件（或事件名对不上）时，每分钟比对一次原生头像集合，变了就对账。
  // 原来 20 秒一次、每次遍历全部角色拼签名字符串，纯粹是白烧 CPU。
  var NATIVE_SIG = '';
  setInterval(function () {
    try {
      if (document.hidden) return;
      var chN = charsFromCtx();
      if (!chN.length) return;
      var sig = chN.length + '#' + chN.map(function (c) { return String((c && c.avatar) || ''); }).join(',');
      if (!NATIVE_SIG) { NATIVE_SIG = sig; return; }
      if (sig !== NATIVE_SIG) { NATIVE_SIG = sig; scheduleLibrarySync(700); }
    } catch (e) { /* ignore */ }
  }, 60000);
  // 界面先用 localStorage 里的旧副本秒开，再异步切到 IndexedDB（有更新的数据会自动重渲染）
  initDB().then(function () {
    // 打开就顺手补一次：老记录里挂着空 avatar 的，直接用现成角色列表对回来
    return healEmptyAvatars();
  }).catch(function (e) { warn('记录库初始化失败', e); });
  // IndexedDB 打开慢（手机上尤其）时也别等它：本地副本先补一遍
  setTimeout(function () { healEmptyAvatars().catch(function () {}); }, 1000);
  // 上次批量导入没跑完（中途退出/被杀）：延迟一点自动接着导剩下的。
  // 注意这里只「尝试一次」：真正跑起来以后每一步都有超时，跑不动会自己收尾，
  // 断点留在底部提示条里（继续 / 放弃），不会再出现「一开机就卡在续传上」。
  setTimeout(function () { try { refreshJobBar(); } catch (e) { /* ignore */ } }, 1200);
  // 每天自动存一份记录库快照（同一份 IndexedDB 里，单独 key，最多留 3 份）
  setTimeout(function () { try { snapWrite(false).then(function () { fillSnapInfo(); }).catch(function () {}); } catch (e) { /* ignore */ } }, 9000);
  setTimeout(function () { resumeJob().catch(function (eR) { warn('续传启动失败', eR); }); }, 3600);
  // UI.busy 兜底解锁（每 30 秒看一眼，超过 10 分钟没进展就强制放锁）
  if (!window.__chBusyDog) {
    window.__chBusyDog = setInterval(function () { try { busyWatchdogTick(); } catch (e) { /* ignore */ } }, 30000);
  }
  // 版本号在 manifest / 代码 / README 三处手写，加载时对一眼：
  // 对不上只 warn 不拦，方便发现「发版忘了同步」。
  try {
    var mu = (extDirUrl() || '') + 'manifest.json?t=' + Date.now();
    fetch(mu, { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (m) {
      if (m && m.version && String(m.version) !== String(VERSION)) {
        warn('manifest.json 版本 ' + m.version + ' 与代码内 VERSION ' + VERSION + ' 不一致');
      }
    }).catch(function () { /* 读不到就算了 */ });
  } catch (e) { /* ignore */ }
}

// 写操作钩子：按当前 cfg.debug 决定挂不挂。模块加载时 cfg 还是 null，
// 所以要在 ensureSettings() 之后（boot）和保存设置时各调一次。
function exposeDevHooks() {
  try {
    if (String(cfg && cfg.debug) !== '1') {
      try { delete window.__cardHarborDev; } catch (e0) { window.__cardHarborDev = undefined; }
      return false;
    }
    window.__cardHarborDev = {
      importOne: importOne,
      importOneJson: importOneJson,
      importJsonCards: importJsonCards,
      localizeExistingCard: localizeExistingCard,
      localizeCardImages: localizeCardImages,
      removeCardImages: removeCardImages,
      deleteLibImage: deleteLibImage,
      rebuildRecsFromCards: rebuildRecsFromCards,
      saveRecEdit: saveRecEdit
    };
    log('调试模式已开启：写操作钩子在 window.__cardHarborDev');
    return true;
  } catch (e) {
    return false;
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}

// 调试钩子：控制台 / CDP 里可以单独验证图片抽取和映射，不用真导一张卡。
// 只读能力常驻；导卡 / 写卡 / 删图这类有副作用的，收进 __cardHarborDev，
// 并且只在设置里 debug 打开时挂出去 —— 同页脚本（别的扩展、被粘贴进来的卡片渲染器）
// 不该随手就能触发「导入一张卡」或「删掉某张卡的全部图片」。
try {
  window.__cardHarborInternals = {
    version: VERSION,
    mapVersion: MAP_VERSION,
    ensureCfg: ensureSettings,
    // 记录库 / 对账（无头测试与体检用）
    putRec: putRec,
    putRecMerged: putRecMerged,
    delRec: delRec,
    loadDB: loadDB,
    emptyDB: emptyDB,
    flushDBNow: flushDBNow,
    recKey: recKey,
    recCount: recCount,
    scanLibrary: scanLibrary,
    quickReconcile: quickReconcile,
    renderRecs: renderRecs,
    charsFromCtx: charsFromCtx,
    matchRecChar: matchRecChar,
    cardLooksImageful: cardLooksImageful,
    localRecFromChar: localRecFromChar,
    recFromMapped: recFromMapped,
    getCfg: function () { return cfg; },
    setCfg: function (patch) { Object.keys(patch || {}).forEach(function (k) { cfg[k] = patch[k]; }); return cfg; },
    // 执行壳 / 目录安全
    withAbort: withAbort,
    newToken: newToken,
    abortToken: abortToken,
    imgLibDir: imgLibDir,
    mapMissai: mapMissai,
    mapSoulai: mapSoulai,
    mapChub: mapChub,
    mapMeimo: mapMeimo,
    mapRisu: mapRisu,
    chLog: chLog,
    chLogDump: chLogDump,
    chLogLine: chLogLine,
    CHLOG: CHLOG,
    openLogPanel: openLogPanel,
    doSelfCheck: doSelfCheck,
    contentShapeProblems: contentShapeProblems,
    parseCardId: parseCardId,
    detectSiteFromLink: detectSiteFromLink,
    buildCardForItem: buildCardForItem,
    jsonToCard: jsonToCard,
    cardImageList: cardImageList,
    extractImages: extractImages,
    scanImageUrls: scanImageUrls,
    scanImageUrlsDeep: scanImageUrlsDeep,
    absSiteUrl: absSiteUrl,
    isAvatarLike: isAvatarLike,
    makePlaceholderAvatar: makePlaceholderAvatar,
    countInlineImages: countInlineImages,
    imageBlock: imageBlock,
    htmlToText: htmlToText,
    swapUrls: swapUrls,
    swapUrlsFuzzy: swapUrlsFuzzy,
    cardDataOf: cardDataOf,
    fetchCharacterFull: fetchCharacterFull,
    fetchBytesOnce: fetchBytesOnce,
    downloadImageBytes: downloadImageBytes,
    thumbOf: thumbOf,
    paintThumb: paintThumb,
    hydrateLibCounts: hydrateLibCounts,
    imgLibWebDir: imgLibWebDir,
    imgLibDiskPath: imgLibDiskPath,
    getRecs: allRecs,
    meimoSite: meimo,
    risuSite: risu,
    risuAssetMap: risuAssetMap,
    risuFixImages: risuFixImages,
    risuIconUrl: risuIconUrl,
    stV2Shape: stV2Shape,
    chubSite: chub,
    missaiSite: missai,
    soulaiSite: soulai,
    UI: UI,
    pruneStaleSelection: pruneStaleSelection,
    loadPage: loadPage,
    // 随机分类（1.9.7）：伪分类常量 + 刷新逻辑，方便无头测试
    RANDOM_KIND: RANDOM_KIND,
    isRandomKind: isRandomKind,
    fillKinds: fillKinds,
    resetBrowse: resetBrowse,
    renderBrowsePagers: renderBrowsePagers,
    renderRandomBar: renderRandomBar,
    loadRandomBatch: loadRandomBatch,
    randomMaxPage: randomMaxPage,
    randomFetchSize: randomFetchSize,
    saveBrowseCache: saveBrowseCache,
    // 本地文件共用保护（删图 / 清回收站时用）
    libStemOf: libStemOf,
    sharedLibStems: sharedLibStems,
    // 删卡 / 图库分开删（1.9.8）
    loadOrphans: loadOrphans,
    putOrphan: putOrphan,
    dropOrphan: dropOrphan,
    findOrphan: findOrphan,
    orphanKeyOf: orphanKeyOf,
    keepOrphanImages: keepOrphanImages,
    deleteImagesOf: deleteImagesOf,
    settleCardImages: settleCardImages,
    cardLibraryImages: cardLibraryImages,
    orphanRow: orphanRow,
    renderGalleryActions: renderGalleryActions,
    askChoice: askChoice,
    REC: REC,
    deleteRecDialog: deleteRecDialog,
    deleteSelectedRecs: deleteSelectedRecs,
    openOrphanGallery: openOrphanGallery,
    clearOrphanGroup: clearOrphanGroup,
    popCards: popCards,
    togglePop: togglePop,
    renderPop: renderPop,
    refreshMini: refreshMini,
    openGalleryDialog: openGalleryDialog,
    openViewer: openViewer,
    showGalleryBig: showGalleryBig,
    toggleDrawer: toggleDrawer,
    switchTab: switchTab,
    renderLib: renderLib
  };
  if (String(cfg && cfg.debug) === '1') exposeDevHooks();
} catch (e) { /* ignore */ }

// 手机端：抽屉打开时锁住背景滚动（见 style.css 的 .ch-drawer.open）
})();
