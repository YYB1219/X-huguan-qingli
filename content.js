// 清理助手 for X v2.1.0 — 扩展隔离环境：面板 UI、分片本地存储、排序筛选、预览弹窗、清理历史与全自动调度
(() => {
  if (window.top !== window) return;

  const SRC_IN = 'xmf-content';
  const SRC_OUT = 'xmf-page';
  const DEFAULT_SETTINGS = {
    bigV: { enabled: true, thresholdWan: 3 },
    roundLimit: 20,
    cooldownMin: 15,
    dailyLimit: 100,
    delayMinSec: 3,
    delayMaxSec: 7,
    theme: 'auto', // 'auto' | 'light' | 'dark'
    tabFallback: true,
  };
  const AUTO_PHASES = { IDLE: 'idle', SCAN: 'scan', PICK: 'pick', RUN: 'run', DONE: 'done' };
  const RATE_LIMIT_STATUSES = new Set([429, 401, 403]);
  const HISTORY_MAX = 500;
  const TAB_FALLBACK_BREAKER = 3;
  const CACHE_MAX = 200;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 兜底取关的后台标签页：自动点“正在关注 → 取消关注”
  const autoId = new URLSearchParams(location.search).get('xmf_unfollow');
  if (autoId) {
    autoUnfollow(autoId);
    return;
  }

  // ---------- 工具 ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) {
      if (c == null || c === false) continue;
      el.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return el;
  }
  const fmtNum = (n) => (n >= 1e4 ? (n / 1e4).toFixed(1) + '万' : String(n || 0));
  const fmtDate = (t) => {
    const d = new Date(t);
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  function lruSet(map, key, val) {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > CACHE_MAX) map.delete(map.keys().next().value);
  }

  function getViewerId() {
    const m = document.cookie.match(/(?:^|;\s*)twid=([^;]+)/);
    if (!m) return null;
    const mm = decodeURIComponent(m[1]).match(/u=(\d+)/);
    return mm ? mm[1] : null;
  }
  const RESERVED_PATHS = new Set([
    'home', 'explore', 'notifications', 'messages', 'i', 'compose', 'settings',
    'search', 'jobs', 'grok', 'communities', 'bookmarks', 'lists', 'articles',
    'chat', 'calls', 'history', 'premium', 'creator-studio', 'tos', 'privacy',
  ]);
  function getMyHandle() {
    const cacheKey = viewerId ? 'xmf_handle_' + viewerId : null;
    const saveCache = (h) => {
      if (h && cacheKey) try { localStorage.setItem(cacheKey, h); } catch {}
      return h;
    };
    const pick = (raw) => {
      if (!raw) return null;
      const s = String(raw).trim().replace(/^@+/, '').replace(/^\/+/, '').split('/')[0];
      if (!s || !/^[A-Za-z0-9_]{1,15}$/.test(s) || RESERVED_PATHS.has(s.toLowerCase())) return null;
      return s;
    };
    // 1. 旧版/标准侧边栏 Profile 链接
    const a = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    const h1 = a && pick(a.getAttribute('href'));
    if (h1) return saveCache(h1);
    // 2. 新版侧边栏 Profile 链接（按 aria-label 或 header nav 匹配）
    const navProfile = document.querySelector(
      'header[role="banner"] a[aria-label="Profile" i], header[role="banner"] a[aria-label="个人资料"], header[role="banner"] a[aria-label="プロフィール"]'
    );
    const h2 = navProfile && pick(navProfile.getAttribute('href'));
    if (h2) return saveCache(h2);
    // 3. 左下角账号切换器里的 @handle 或头像 testid
    const sw = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
    if (sw) {
      const m = (sw.textContent || '').match(/@([A-Za-z0-9_]{1,15})\b/);
      const h3 = m && pick(m[1]);
      if (h3) return saveCache(h3);
    }
    const av = document.querySelector('header[role="banner"] [data-testid^="UserAvatar-Container-"]');
    if (av) {
      const h4 = pick((av.getAttribute('data-testid') || '').replace('UserAvatar-Container-', ''));
      if (h4) return saveCache(h4);
    }
    // 4. 兜底使用上次缓存的 handle
    if (cacheKey) {
      try {
        const cached = pick(localStorage.getItem(cacheKey));
        if (cached) return cached;
      } catch {}
    }
    return null;
  }

  async function waitFor(sel, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const el = document.querySelector(sel);
      if (el) return el;
      await sleep(250);
    }
    return null;
  }

  async function autoUnfollow(id) {
    const key = 'xmf_tab_' + id;
    let result;
    try {
      const btn = await waitFor(`[data-testid="${id}-unfollow"]`, 15000);
      if (!btn) {
        result = document.querySelector(`[data-testid="${id}-follow"]`)
          ? { ok: true, note: '本来就没关注' }
          : { ok: false, error: '找不到“正在关注”按钮' };
      } else {
        btn.click();
        const confirmBtn = await waitFor('[data-testid="confirmationSheetConfirm"]', 5000);
        if (confirmBtn) confirmBtn.click();
        const done = await waitFor(`[data-testid="${id}-follow"]`, 8000);
        result = done ? { ok: true } : { ok: false, error: '点击后未生效' };
      }
    } catch (e) {
      result = { ok: false, error: String(e) };
    }
    chrome.storage.local.set({ [key]: result });
  }

  // ---------- 与页面脚本通信 ----------
  const pending = new Map();
  let seq = 0;
  function callPage(type, data = {}) {
    return new Promise((resolve) => {
      const reqId = ++seq;
      pending.set(reqId, resolve);
      window.postMessage({ source: SRC_IN, type, reqId, ...data }, location.origin);
    });
  }
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.source !== SRC_OUT) return;
    const d = e.data;
    if (d.reqId && pending.has(d.reqId)) {
      pending.get(d.reqId)(d);
      pending.delete(d.reqId);
    } else if (d.type === 'progress') {
      onScanProgress(d);
    }
  });

  // ---------- 分片存储（保留 xmf_ 主键兼容旧数据，拆分 counts 与 history 降低高频写入开销） ----------
  let viewerId = null;
  const skey = () => 'xmf_' + viewerId;
  const ckey = () => 'xmf_cnt_' + viewerId;
  const hkey = () => 'xmf_hist_' + viewerId;

  function mergeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const rawBigV = src.bigV && typeof src.bigV === 'object' ? src.bigV : {};
    const merged = { ...DEFAULT_SETTINGS };
    for (const [k, v] of Object.entries(src)) {
      if (k !== 'bigV' && v !== undefined) merged[k] = v;
    }
    merged.bigV = { ...DEFAULT_SETTINGS.bigV };
    for (const [k, v] of Object.entries(rawBigV)) {
      if (v !== undefined) merged.bigV[k] = v;
    }
    return merged;
  }
  function getSettings(st = S.st) {
    return mergeSettings(st && st.settings);
  }
  async function load() {
    const r = await chrome.storage.local.get([skey(), ckey(), hkey()]);
    const rawMain = r[skey()] || {};
    const st = Object.assign(
      {
        mutual: {},
        unfollowers: {},
        ignored: {},
        blacklist: {},
        nonFollowback: [],
        lastScanAt: 0,
        scanCount: 0,
        lastCount: 0,
        unknown: 0,
        whitelist: {},
        daily: { date: '', count: 0 },
        bulkQueue: null,
        auto: { running: false, phase: AUTO_PHASES.IDLE, startedAt: 0 },
        lastReport: null,
        settings: mergeSettings(null),
      },
      rawMain
    );
    if (!st.whitelist || typeof st.whitelist !== 'object') st.whitelist = {};
    if (!st.ignored || typeof st.ignored !== 'object') st.ignored = {};
    if (!st.blacklist || typeof st.blacklist !== 'object') st.blacklist = {};
    if (!st.auto || typeof st.auto !== 'object') st.auto = { running: false, phase: AUTO_PHASES.IDLE, startedAt: 0 };
    if (st.lastReport && typeof st.lastReport !== 'object') st.lastReport = null;
    st.settings = mergeSettings(st.settings);

    // 兼容迁移旧版内嵌 counts 到独立分片
    let counts = r[ckey()] && typeof r[ckey()] === 'object' ? r[ckey()] : null;
    if (!counts) {
      counts = rawMain.counts && typeof rawMain.counts === 'object' ? rawMain.counts : {};
    }
    if ('counts' in st) delete st.counts;
    S.counts = counts;
    S.history = Array.isArray(r[hkey()]) ? r[hkey()] : [];
    return st;
  }
  function todayStr() {
    const d = new Date();
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  function getDaily(st) {
    const today = todayStr();
    if (!st.daily || st.daily.date !== today) st.daily = { date: today, count: 0 };
    return st.daily;
  }
  function fixZeroCounts(st) {
    for (const list of [st.nonFollowback, Object.values(st.unfollowers)])
      if (list.length >= 5 && list.every((u) => !u.followers)) list.forEach((u) => (u.followers = null));
    return st;
  }
  async function save() {
    try {
      await chrome.storage.local.set({ [skey()]: S.st });
      return true;
    } catch (e) {
      console.warn('[清理助手] chrome.storage.local.set 失败:', e);
      const msg = String((e && e.message) || e || '');
      if (/context invalidated/i.test(msg)) {
        setProg('扩展已更新，请刷新当前页面后再试');
      } else if (/quota/i.test(msg)) {
        setProg('本地存储空间不足，结果保存失败');
      } else {
        setProg('本地保存失败：' + (msg || '请刷新页面后再试'));
      }
      return false;
    }
  }
  async function saveCounts() {
    try {
      await chrome.storage.local.set({ [ckey()]: S.counts || {} });
    } catch {}
  }
  async function saveHistory() {
    try {
      await chrome.storage.local.set({ [hkey()]: S.history || [] });
    } catch {}
  }
  async function recordHistory(u, source) {
    S.history.unshift({
      id: u.id,
      screen_name: u.screen_name || '',
      name: u.name || u.screen_name || '',
      avatar: u.avatar || '',
      followers: u.followers != null ? u.followers : null,
      at: Date.now(),
      source: source || 'single',
      refollowed: false,
    });
    if (S.history.length > HISTORY_MAX) S.history.length = HISTORY_MAX;
    await saveHistory();
  }

  // ---------- 运行时状态 ----------
  const S = {
    st: null,
    counts: {},
    history: [],
    view: 'main', // 'main' | 'settings'
    svTab: 'rules', // 'rules' | 'whitelist' | 'ignored' | 'history'
    tab: 'unf',
    kind: 'real',
    sortByTab: { unf: 'detected_desc', nfb: 'followers_asc' },
    fanRange: 'all', // 'all' | 'lt100' | 'lt1000' | 'lt10000'
    blueFilter: 'all', // 'all' | 'only' | 'exclude'
    q: '',
    sel: new Set(),
    restoredSel: new Set(),
    rowStatus: {},
    scanning: false,
    bulk: false,
    stopBulk: false,
    autoActive: false,
    reportDismissed: false,
    reportExpanded: false,
    runMetrics: { roundOk: 0, ok: 0, fail: 0 },
    svSnapshot: null, // 用于检测设置页未保存修改
    activeModal: null,
  };

  // ---------- 内置弹窗（替代 window.confirm） ----------
  function closeModal(result = 'cancel') {
    if (!S.activeModal) return;
    const { el, resolve } = S.activeModal;
    S.activeModal = null;
    el.remove();
    resolve(result);
  }

  function showModal(opts = {}) {
    if (S.activeModal) closeModal('cancel');
    return new Promise((resolve) => {
      const bodyKids = [];
      if (opts.desc) bodyKids.push(h('div', null, opts.desc));
      if (opts.kvs && opts.kvs.length) {
        bodyKids.push(
          h(
            'div',
            { class: 'xmf-modal-grid' },
            opts.kvs.map(([k, v]) => h('div', { class: 'xmf-modal-kv' }, h('div', { class: 'xmf-modal-k' }, k), h('div', { class: 'xmf-modal-v' }, v)))
          )
        );
      }
      if (opts.previewUsers && opts.previewUsers.length) {
        const previewList = h('div', { class: 'xmf-mini-list' });
        const renderPreview = () => {
          const visible = opts.previewUsers.filter((u) => !isWhitelisted(u));
          if (!visible.length) {
            previewList.replaceChildren(h('div', { class: 'xmf-sv-desc' }, '预览中的高粉账号已全部加入白名单'));
            return;
          }
          previewList.replaceChildren(
            ...visible.map((u) =>
              h(
                'div',
                { class: 'xmf-mini-row' },
                h('img', { class: 'xmf-mini-av', src: u.avatar || '', alt: '' }),
                h(
                  'div',
                  { class: 'xmf-mini-info' },
                  h('div', { class: 'xmf-mini-name' }, u.name || u.screen_name),
                  h('div', { class: 'xmf-mini-meta' }, `@${u.screen_name} · 粉丝 ${u.followers != null ? fmtNum(u.followers) : '未知'}`)
                ),
                h(
                  'button',
                  {
                    class: 'xmf-btn xs',
                    onclick: async () => {
                      await addToWhitelist(u, { silent: true });
                      renderPreview();
                      if (opts.onWhitelist) opts.onWhitelist(u);
                    },
                  },
                  '+白名单'
                )
              )
            )
          );
        };
        renderPreview();
        bodyKids.push(
          h(
            'div',
            { class: 'xmf-modal-preview' },
            h('div', { class: 'xmf-modal-preview-title' }, opts.previewTitle || '将清理的高粉丝账号预览（可当场保护）'),
            previewList
          )
        );
      }
      if (opts.warn) bodyKids.push(h('div', { class: 'xmf-modal-warn' }, opts.warn));

      const footBtns = [];
      if (opts.cancelText !== false) {
        footBtns.push(h('button', { class: 'xmf-btn sm', onclick: () => closeModal('cancel') }, opts.cancelText || '取消'));
      }
      if (opts.extraText) {
        footBtns.push(h('button', { class: 'xmf-btn sm danger', onclick: () => closeModal('extra') }, opts.extraText));
      }
      footBtns.push(
        h(
          'button',
          {
            class: 'xmf-btn sm ' + (opts.confirmDanger ? 'danger' : 'pri'),
            onclick: () => closeModal('confirm'),
          },
          opts.confirmText || '确认'
        )
      );

      const backdrop = h(
        'div',
        {
          class: 'xmf-modal-backdrop',
          onclick: (e) => {
            if (e.target === backdrop) closeModal('cancel');
          },
        },
        h(
          'div',
          { class: 'xmf-modal', role: 'dialog', 'aria-modal': 'true' },
          h(
            'div',
            { class: 'xmf-modal-head' },
            h('div', { class: 'xmf-modal-title' }, opts.title || '确认操作'),
            h('button', { class: 'xmf-x', 'aria-label': '关闭弹窗', onclick: () => closeModal('cancel') }, '×')
          ),
          h('div', { class: 'xmf-modal-body' }, ...bodyKids),
          h('div', { class: 'xmf-modal-foot' }, ...footBtns)
        )
      );
      S.activeModal = { el: backdrop, resolve };
      root.append(backdrop);
    });
  }

  // ---------- 界面构建 ----------
  const R = {};
  const ref = (name, el) => (R[name] = el);

  const root = h(
    'div',
    { id: 'xmf-root' },
    ref(
      'panel',
      h(
        'div',
        { class: 'xmf-panel', hidden: true },
        // 1. 头部
        h(
          'div',
          { class: 'xmf-head' },
          h(
            'div',
            { class: 'xmf-head-left' },
            h('div', { class: 'xmf-brand' }, h('span', { class: 'xmf-brand-dot', 'aria-hidden': 'true' }, '⇄'), h('div', { class: 'xmf-title' }, '清理助手')),
            ref('sub', h('div', { class: 'xmf-sub' }, '准备就绪'))
          ),
          h(
            'div',
            { class: 'xmf-head-acts' },
            h('button', { class: 'xmf-btn xs ghost', title: '查看清理历史并支持回关', onclick: () => switchView('settings', 'history') }, '历史'),
            h('button', { class: 'xmf-btn xs ghost', title: '设置与白名单管理', onclick: () => switchView('settings', 'rules') }, '设置'),
            h('button', { class: 'xmf-x', title: '关闭 (Esc)', 'aria-label': '关闭面板', onclick: () => togglePanel(false) }, '×')
          )
        ),

        // 主视图
        ref(
          'mainView',
          h(
            'div',
            { class: 'xmf-main-view' },
            // 2. 数据仪表盘：关注 / 互关 / 未回关(可清理) / 取关了我(可清理)
            h(
              'div',
              { class: 'xmf-dash' },
              h('div', { class: 'xmf-stat' }, ref('dashFollowing', h('div', { class: 'xmf-stat-val info' }, '0')), h('div', { class: 'xmf-stat-lbl' }, '关注')),
              h('div', { class: 'xmf-stat' }, ref('dashMutual', h('div', { class: 'xmf-stat-val ok' }, '0')), h('div', { class: 'xmf-stat-lbl' }, '互关')),
              ref(
                'dashNfbCard',
                h(
                  'div',
                  { class: 'xmf-stat clickable', onclick: () => setTab('nfb') },
                  ref('dashNfb', h('div', { class: 'xmf-stat-val warn' }, '0')),
                  h('div', { class: 'xmf-stat-lbl' }, '未回关'),
                  ref('dashNfbSub', h('div', { class: 'xmf-stat-sub' }, ''))
                )
              ),
              ref(
                'dashUnfCard',
                h(
                  'div',
                  { class: 'xmf-stat clickable active', onclick: () => setTab('unf') },
                  ref('dashUnf', h('div', { class: 'xmf-stat-val danger' }, '0')),
                  h('div', { class: 'xmf-stat-lbl' }, '取关了我'),
                  ref('dashUnfSub', h('div', { class: 'xmf-stat-sub' }, ''))
                )
              )
            ),

            // 3. 自动清理主卡
            h(
              'div',
              { class: 'xmf-auto-box' },
              h(
                'div',
                { class: 'xmf-auto-actions' },
                ref(
                  'autoBtn',
                  h(
                    'button',
                    {
                      class: 'xmf-btn auto-pri',
                      onclick: () => (S.autoActive ? pauseAutoClean() : startAutoClean()),
                    },
                    '开始自动清理'
                  )
                ),
                ref('scanBtn', h('button', { class: 'xmf-btn sec', onclick: () => startScan() }, '扫描')),
                ref(
                  'stopBtn',
                  h(
                    'button',
                    { class: 'xmf-btn danger', hidden: true, onclick: () => (S.autoActive ? pauseAutoClean() : stopScan()) },
                    '停止扫描'
                  )
                )
              ),
              h(
                'div',
                { class: 'xmf-auto-status' },
                h('div', { class: 'xmf-auto-phase-row' }, ref('autoState', h('span', { class: 'xmf-auto-state' }))),
                ref('queueBar', h('div', { class: 'xmf-queue-bar', hidden: true })),
                ref(
                  'pwrap',
                  h(
                    'div',
                    { class: 'xmf-pwrap', hidden: true },
                    ref('pbar', h('div', { class: 'xmf-pbar' }, ref('pfill', h('div', { class: 'xmf-pfill' })))),
                    ref('ptext', h('div', { class: 'xmf-ptext' }))
                  )
                ),
                ref(
                  'metricsBox',
                  h(
                    'div',
                    { class: 'xmf-auto-metrics', hidden: true },
                    h('span', { class: 'xmf-metric' }, '本轮 ', ref('mRound', h('b', null, `0/${DEFAULT_SETTINGS.roundLimit}`))),
                    h('span', { class: 'xmf-metric' }, '今日 ', ref('mDaily', h('b', null, `0/${DEFAULT_SETTINGS.dailyLimit}`))),
                    h('span', { class: 'xmf-metric ok' }, '成功 ', ref('mOk', h('b', null, '0'))),
                    h('span', { class: 'xmf-metric err' }, '失败 ', ref('mFail', h('b', null, '0')))
                  )
                ),
                ref('prog', h('div', { class: 'xmf-prog' }))
              )
            ),

            // 8. 上次清理报告小卡（默认折叠单行）
            ref('reportBox', h('div', { class: 'xmf-report collapsed', hidden: true })),

            // 4. 标签页：取关了我 / 未回关
            h(
              'div',
              { class: 'xmf-tabs' },
              ref('tabUnf', h('button', { class: 'on', onclick: () => setTab('unf') }, '取关了我', ref('cUnf', h('b', null, '0')))),
              ref('tabNfb', h('button', { onclick: () => setTab('nfb') }, '未回关', ref('cNfb', h('b', null, '0'))))
            ),
            ref(
              'kinds',
              h(
                'div',
                { class: 'xmf-kinds' },
                ref('kindReal', h('button', { class: 'on', onclick: () => setKind('real') }, '真的取关 ', ref('cReal', h('b', null, '0')))),
                ref(
                  'kindOdd',
                  h(
                    'button',
                    { onclick: () => setKind('odd'), title: '账号被 X 限制，或对方清空了关注，不是主动取关' },
                    '账号异常 ',
                    ref('cOdd', h('b', null, '0'))
                  )
                )
              )
            ),

            // 5. 工具行：搜索（带清空按钮） + 白名单入口
            h(
              'div',
              { class: 'xmf-tools' },
              h(
                'div',
                { class: 'xmf-q-wrap' },
                ref(
                  'qInput',
                  h('input', {
                    class: 'xmf-q',
                    placeholder: '搜索名称 / @用户名',
                    oninput: (e) => {
                      S.q = e.target.value.trim().toLowerCase();
                      if (R.qClear) R.qClear.hidden = !e.target.value;
                      resetPaging();
                      render();
                    },
                  })
                ),
                ref(
                  'qClear',
                  h(
                    'button',
                    {
                      class: 'xmf-q-clear',
                      hidden: true,
                      title: '清空搜索',
                      'aria-label': '清空搜索',
                      onclick: () => {
                        R.qInput.value = '';
                        S.q = '';
                        R.qClear.hidden = true;
                        resetPaging();
                        render();
                        R.qInput.focus();
                      },
                    },
                    '×'
                  )
                )
              ),
              h('button', { class: 'xmf-btn sm', onclick: () => switchView('settings', 'whitelist') }, '白名单')
            ),

            // 排序与筛选行
            h(
              'div',
              { class: 'xmf-filters' },
              ref(
                'sortSel',
                h(
                  'select',
                  {
                    class: 'xmf-select',
                    title: '排序方式',
                    onchange: (e) => {
                      S.sortByTab[S.tab] = e.target.value;
                      resetPaging();
                      render();
                    },
                  },
                  h('option', { value: 'followers_asc' }, '粉丝少→多'),
                  h('option', { value: 'followers_desc' }, '粉丝多→少'),
                  h('option', { value: 'detected_desc' }, '发现时间新→旧')
                )
              ),
              ref(
                'fanSel',
                h(
                  'select',
                  {
                    class: 'xmf-select',
                    title: '按粉丝数筛选',
                    onchange: (e) => {
                      S.fanRange = e.target.value;
                      resetPaging();
                      render();
                    },
                  },
                  h('option', { value: 'all' }, '全部粉丝'),
                  h('option', { value: 'lt100' }, '<100 粉'),
                  h('option', { value: 'lt1000' }, '<1000 粉'),
                  h('option', { value: 'lt10000' }, '<1 万粉')
                )
              ),
              ref(
                'blueSel',
                h(
                  'select',
                  {
                    class: 'xmf-select',
                    title: '按蓝V身份筛选',
                    onchange: (e) => {
                      S.blueFilter = e.target.value;
                      resetPaging();
                      render();
                    },
                  },
                  h('option', { value: 'all' }, '全部账号'),
                  h('option', { value: 'only' }, '仅看蓝V'),
                  h('option', { value: 'exclude' }, '排除蓝V')
                )
              )
            ),

            ref('hint', h('div', { class: 'xmf-hint', hidden: true })),
            ref('list', h('div', { class: 'xmf-list' })),

            // 底部批量操作栏
            ref(
              'foot',
              h(
                'div',
                { class: 'xmf-foot' },
                h(
                  'label',
                  null,
                  ref('all', h('input', { type: 'checkbox', onchange: (e) => selectAll(e.target.checked) })),
                  ref('allLbl', h('span', null, '全选全部'))
                ),
                ref('pageSelBtn', h('button', { class: 'xmf-btn xs ghost', hidden: true, onclick: () => selectCurrentPage() }, '选本页')),
                ref('selN', h('span', { class: 'xmf-seln' })),
                h('div', { class: 'xmf-sp' }),
                h('button', { class: 'xmf-btn sm', onclick: () => exportCsv() }, '导出CSV'),
                ref('bulkBtn', h('button', { class: 'xmf-btn sm danger', onclick: () => bulkUnfollow() }, '取关选中'))
              )
            )
          )
        ),

        // 6. 设置独立视图（4 子标签：规则 / 白名单 / 已忽略 / 历史）
        ref(
          'settingsView',
          h(
            'div',
            { class: 'xmf-settings-view', hidden: true },
            h(
              'div',
              { class: 'xmf-sv-bar' },
              h('button', { class: 'xmf-btn sm', onclick: () => requestLeaveSettings() }, '← 返回'),
              h('div', { class: 'xmf-sv-title' }, '设置与管理')
            ),
            h(
              'div',
              { class: 'xmf-sv-tabs' },
              ref('svTabRules', h('button', { class: 'on', onclick: () => setSvTab('rules') }, '规则')),
              ref('svTabWl', h('button', { onclick: () => setSvTab('whitelist') }, '白名单')),
              ref('svTabIgn', h('button', { onclick: () => setSvTab('ignored') }, '已忽略')),
              ref('svTabHist', h('button', { onclick: () => setSvTab('history') }, '历史')),
              ref('svTabBl', h('button', { onclick: () => setSvTab('blacklist') }, '黑名单'))
            ),
            ref(
              'svBody',
              h(
                'div',
                { class: 'xmf-sv-body' },
                // Pane 1: 清理规则与风控节奏
                ref(
                  'paneRules',
                  h(
                    'div',
                    { class: 'xmf-sv-card' },
                    h('div', { class: 'xmf-sv-sec-title' }, '清理规则与风控节奏'),
                    h(
                      'div',
                      { class: 'xmf-sv-item' },
                      h(
                        'div',
                        { class: 'xmf-sv-row' },
                        h('label', { class: 'xmf-sv-label' }, ref('setBigVOn', h('input', { type: 'checkbox' })), '大V过滤'),
                        h(
                          'span',
                          { class: 'xmf-sv-ctrl' },
                          '门槛',
                          ref('setBigVWan', h('input', { type: 'number', class: 'xmf-num', min: '1', step: '1' })),
                          '万粉'
                        )
                      ),
                      h('div', { class: 'xmf-sv-desc' }, '开启后自动跳过粉丝数达到门槛的大V账号，防止误删')
                    ),
                    h(
                      'div',
                      { class: 'xmf-sv-item' },
                      h(
                        'div',
                        { class: 'xmf-sv-row' },
                        h('span', { class: 'xmf-sv-label' }, '每轮个数'),
                        h('span', { class: 'xmf-sv-ctrl' }, ref('setRoundLimit', h('input', { type: 'number', class: 'xmf-num', min: '1', max: '100', step: '1' })), '个')
                      ),
                      h('div', { class: 'xmf-sv-desc' }, '一轮自动取关满此数量后自动休息')
                    ),
                    h(
                      'div',
                      { class: 'xmf-sv-item' },
                      h(
                        'div',
                        { class: 'xmf-sv-row' },
                        h('span', { class: 'xmf-sv-label' }, '休息分钟'),
                        h('span', { class: 'xmf-sv-ctrl' }, ref('setCooldownMin', h('input', { type: 'number', class: 'xmf-num', min: '1', max: '120', step: '1' })), '分钟')
                      ),
                      h('div', { class: 'xmf-sv-desc' }, '每轮完成或连续失败 3 次后暂停等待的分钟数')
                    ),
                    h(
                      'div',
                      { class: 'xmf-sv-item' },
                      h(
                        'div',
                        { class: 'xmf-sv-row' },
                        h('span', { class: 'xmf-sv-label' }, '每日上限'),
                        h('span', { class: 'xmf-sv-ctrl' }, ref('setDailyLimit', h('input', { type: 'number', class: 'xmf-num', min: '1', max: '1000', step: '1' })), '个/天')
                      ),
                      h('div', { class: 'xmf-sv-desc' }, '单日最多取关人数，达上限后自动暂停并保留剩余队列')
                    ),
                    h(
                      'div',
                      { class: 'xmf-sv-item' },
                      h(
                        'div',
                        { class: 'xmf-sv-row' },
                        h('span', { class: 'xmf-sv-label' }, '取关间隔'),
                        h(
                          'span',
                          { class: 'xmf-sv-ctrl' },
                          ref('setDelayMin', h('input', { type: 'number', class: 'xmf-num sm', min: '1', max: '30', step: '1' })),
                          '–',
                          ref('setDelayMax', h('input', { type: 'number', class: 'xmf-num sm', min: '1', max: '30', step: '1' })),
                          '秒'
                        )
                      ),
                      h('div', { class: 'xmf-sv-desc' }, '每次取关之间随机停顿的秒数区间，降低触发限流概率')
                    ),
                    h(
                      'div',
                      { class: 'xmf-sv-item' },
                      h(
                        'div',
                        { class: 'xmf-sv-row' },
                        h('label', { class: 'xmf-sv-label' }, ref('setTabFallback', h('input', { type: 'checkbox' })), '允许后台页面兜底取关')
                      ),
                      h('div', { class: 'xmf-sv-desc' }, '接口偶发异常时尝试后台页面点击；连续触发 3 次将自动熔断暂停')
                    ),
                    h(
                      'div',
                      { class: 'xmf-sv-item' },
                      h(
                        'div',
                        { class: 'xmf-sv-row' },
                        h('span', { class: 'xmf-sv-label' }, '外观主题'),
                        h(
                          'div',
                          { class: 'xmf-theme-seg' },
                          ref('themeAuto', h('button', { onclick: () => setThemeDraft('auto') }, '跟随 X')),
                          ref('themeLight', h('button', { onclick: () => setThemeDraft('light') }, '浅色')),
                          ref('themeDark', h('button', { onclick: () => setThemeDraft('dark') }, '深色'))
                        )
                      )
                    ),
                    h(
                      'div',
                      { class: 'xmf-sv-acts' },
                      ref('setMsg', h('span', { class: 'xmf-set-msg' })),
                      h(
                        'div',
                        { class: 'xmf-sv-btns' },
                        h('button', { class: 'xmf-btn sm pri', onclick: () => saveSettings() }, '保存设置')
                      )
                    ),
                    ref('setWarn', h('div', { class: 'xmf-set-warn', hidden: true }))
                  )
                ),

                // Pane 2: 白名单保护
                ref(
                  'paneWl',
                  h(
                    'div',
                    { class: 'xmf-sv-card', hidden: true },
                    h(
                      'div',
                      { class: 'xmf-sv-sec-title' },
                      '白名单保护',
                      ref('wlCount', h('span', { class: 'xmf-sv-sec-badge' }, '已保护 0 人'))
                    ),
                    h('div', { class: 'xmf-sv-desc' }, '一行一个 @用户名，保存后在「取关了我」「未回关」及自动清理中均自动跳过；也可在列表中直接点「+白」一键添加'),
                    ref('wlText', h('textarea', { class: 'xmf-wl-ta', rows: 7, placeholder: '@friend_one\n@friend_two' })),
                    h(
                      'div',
                      { class: 'xmf-sv-acts' },
                      ref('wlMsg', h('span', { class: 'xmf-set-msg' })),
                      h('button', { class: 'xmf-btn sm pri', onclick: () => saveWhitelist() }, '保存白名单')
                    )
                  )
                ),

                // Pane 3: 已忽略账号管理
                ref(
                  'paneIgn',
                  h(
                    'div',
                    { class: 'xmf-sv-card', hidden: true },
                    h(
                      'div',
                      { class: 'xmf-sv-sec-title' },
                      h('span', null, '已忽略账号 ', ref('ignCount', h('span', { class: 'xmf-sv-sec-badge' }, '0'))),
                      ref('ignClearBtn', h('button', { class: 'xmf-btn xs danger', onclick: () => clearAllIgnored() }, '全部恢复'))
                    ),
                    h('div', { class: 'xmf-sv-desc' }, '被忽略的账号不会出现在清理列表中，可随时恢复显示'),
                    ref('ignList', h('div', { class: 'xmf-mini-list' }))
                  )
                ),

                // Pane 4: 清理历史日志（可一键重新关注）
                ref(
                  'paneHist',
                  h(
                    'div',
                    { class: 'xmf-sv-card', hidden: true },
                    h(
                      'div',
                      { class: 'xmf-sv-sec-title' },
                      h('span', null, '清理历史 ', ref('histCount', h('span', { class: 'xmf-sv-sec-badge' }, '0'))),
                      h(
                        'div',
                        { class: 'xmf-sv-btns' },
                        h('button', { class: 'xmf-btn xs', onclick: () => exportHistoryCsv() }, '导出CSV'),
                        ref('histClearBtn', h('button', { class: 'xmf-btn xs danger', onclick: () => clearHistory() }, '清空'))
                      )
                    ),
                    h('div', { class: 'xmf-sv-desc' }, `保留最近 ${HISTORY_MAX} 条取关记录，误删账号可在此一键重新关注`),
                    ref('histList', h('div', { class: 'xmf-mini-list' }))
                  )
                ),

                // Pane 5: 黑名单（取关过你的人永久留底）
                ref(
                  'paneBl',
                  h(
                    'div',
                    { class: 'xmf-sv-card', hidden: true },
                    h(
                      'div',
                      { class: 'xmf-sv-sec-title' },
                      h('span', null, '黑名单 ', ref('blCount', h('span', { class: 'xmf-sv-sec-badge' }, '0'))),
                      h(
                        'div',
                        { class: 'xmf-sv-btns' },
                        h('button', { class: 'xmf-btn xs', onclick: () => exportBlacklistCsv() }, '导出CSV'),
                        h('button', { class: 'xmf-btn xs', onclick: () => exportBlacklistTxt() }, '导出名单'),
                        ref('blClearBtn', h('button', { class: 'xmf-btn xs danger', onclick: () => clearBlacklist() }, '清空'))
                      )
                    ),
                    h('div', { class: 'xmf-sv-desc' }, '扫描发现「真的取关」你的人会自动记录在这里，永久保存；以后在列表里再出现会挂「黑名单」标。也可粘贴 @用户名 批量导入（一行一个）。'),
                    ref('blText', h('textarea', { class: 'xmf-wl-ta', rows: 3, placeholder: '@someone\n@another' })),
                    h(
                      'div',
                      { class: 'xmf-sv-acts' },
                      ref('blMsg', h('span', { class: 'xmf-set-msg' })),
                      h('button', { class: 'xmf-btn sm pri', onclick: () => importBlacklist() }, '导入黑名单')
                    ),
                    ref('blList', h('div', { class: 'xmf-mini-list' }))
                  )
                ),

                h(
                  'div',
                  { class: 'xmf-sv-desc', style: 'text-align:center;font-size:11px;opacity:0.75;padding:2px 0;' },
                  '清理助手 v2.1.0 · 数据仅保存在本地浏览器'
                )
              )
            )
          )
        ),

        // 页脚署名
        h('div', { class: 'xmf-credit' }, '清理助手 · by @velpoow')
      )
    )
  );

  // ---------- 右下角悬浮球：图标 + 未读角标 + 进度环，可上下拖动 ----------
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs, ...kids) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
    kids.forEach((c) => el.append(c));
    return el;
  }
  const RING_R = 25;
  const RING_C = 2 * Math.PI * RING_R;

  function buildDock() {
    const icon = svg(
      'svg',
      { class: 'xmf-ico', viewBox: '0 0 24 24', width: '22', height: '22', 'aria-hidden': 'true' },
      svg('path', { d: 'M4 8h13m0 0-3.5-3.5M17 8l-3.5 3.5M12 16H5m0 0 3-3M5 16l3 3M14 16.5l2.2 2.2 4.3-4.7' })
    );
    R.ringFg = svg('circle', { class: 'xmf-ring-fg', cx: '28', cy: '28', r: String(RING_R) });
    const ring = svg(
      'svg',
      { class: 'xmf-ring', viewBox: '0 0 56 56', 'aria-hidden': 'true' },
      svg('circle', { class: 'xmf-ring-bg', cx: '28', cy: '28', r: String(RING_R) }),
      R.ringFg
    );
    R.ringFg.style.strokeDasharray = RING_C;
    R.ringFg.style.strokeDashoffset = RING_C;
    R.fabPct = h('span', { class: 'xmf-fab-pct' });
    R.fabBadge = h('span', { class: 'xmf-fab-badge', hidden: true });
    R.fabTip = h('span', { class: 'xmf-fab-tip' }, '清理助手');
    R.fab = h('button', { class: 'xmf-fab', 'aria-label': '清理助手 for X' }, ring, icon, R.fabPct);
    R.dock = h('div', { class: 'xmf-dock' }, R.fabTip, R.fab, R.fabBadge);
    bindDrag();
    return R.dock;
  }

  const DOCK = { y: null };
  function placeDock(y) {
    const max = window.innerHeight - 56 - 12;
    DOCK.y = Math.max(12, Math.min(max, y == null ? window.innerHeight - 56 - 96 : y));
    R.dock.style.top = DOCK.y + 'px';
    placePanel();
  }
  function placePanel() {
    if (!R.panel || R.panel.hidden) return;
    const ph = R.panel.offsetHeight || 700;
    const dockY = DOCK.y == null ? window.innerHeight - 56 - 96 : DOCK.y;
    const top = Math.max(12, Math.min(window.innerHeight - ph - 12, dockY + 56 - ph));
    R.panel.style.top = top + 'px';
  }
  function bindDrag() {
    let start = null;
    R.fab.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      start = { y: e.clientY, top: DOCK.y, moved: false };
      R.fab.setPointerCapture(e.pointerId);
    });
    R.fab.addEventListener('pointermove', (e) => {
      if (!start) return;
      const dy = e.clientY - start.y;
      if (!start.moved && Math.abs(dy) < 5) return;
      start.moved = true;
      R.dock.classList.add('dragging');
      placeDock(start.top + dy);
    });
    R.fab.addEventListener('pointerup', () => {
      if (!start) return;
      const moved = start.moved;
      start = null;
      R.dock.classList.remove('dragging');
      if (moved) {
        try {
          chrome.storage.local.set({ xmf_dock_y: DOCK.y / window.innerHeight });
        } catch {}
      } else togglePanel();
    });
    R.fab.addEventListener('pointercancel', () => {
      start = null;
      R.dock.classList.remove('dragging');
    });
    window.addEventListener('resize', () => placeDock(DOCK.y));
  }

  function updateBadge() {
    if (!R.fabBadge || !S.st) return;
    const n = Object.values(S.st.unfollowers).filter((u) => !S.st.ignored[u.id] && !isWhitelisted(u) && !isBigV(u) && isReal(u)).length;
    R.fabBadge.hidden = !n || S.scanning || S.bulk;
    R.fabBadge.textContent = n > 99 ? '99+' : String(n);
    R.fabTip.textContent = S.scanning ? '扫描中…' : S.bulk ? '清理中…' : n ? `${n} 个人取关了你` : '清理助手';
  }

  function setFabProgress(pct, count) {
    const busy = pct != null || count != null;
    R.dock.classList.toggle('busy', busy);
    R.dock.classList.toggle('indet', busy && pct == null);
    R.ringFg.style.strokeDashoffset = pct == null ? RING_C * 0.75 : RING_C * (1 - pct / 100);
    R.fabPct.textContent = !busy ? '' : pct != null ? pct + '%' : String(count || 0);
    updateBadge();
  }

  // ---------- 主题跟随与手动覆盖 ----------
  let draftTheme = 'auto';
  function toRgb(c) {
    if (!c) return null;
    if (c[0] === '#') {
      const hex = c.length === 4 ? c.replace(/\w/g, (x) => x + x).slice(1) : c.slice(1, 7);
      const n = parseInt(hex, 16);
      return isNaN(n) ? null : [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    const m = c.match(/[\d.]+/g);
    if (!m || m.length < 3) return null;
    if (m.length >= 4 && +m[3] < 0.5) return null;
    return m.slice(0, 3).map(Number);
  }
  let themeRaf = 0;
  const scheduleTheme = () => {
    if (themeRaf) return;
    themeRaf = requestAnimationFrame(() => {
      themeRaf = 0;
      applyTheme();
    });
  };
  function isDarkPage() {
    const meta = document.querySelector('meta[name="theme-color"]');
    for (const c of [getComputedStyle(document.body).backgroundColor, meta && meta.content]) {
      const rgb = toRgb(c);
      if (rgb) return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2] < 128;
    }
    return matchMedia('(prefers-color-scheme: dark)').matches;
  }
  function applyTheme(overrideMode) {
    const mode = overrideMode || (S.st ? getSettings().theme : 'auto');
    const dark = mode === 'dark' ? true : mode === 'light' ? false : isDarkPage();
    root.classList.toggle('xmf-dark', dark);
  }
  function setThemeDraft(mode) {
    draftTheme = mode;
    if (R.themeAuto) R.themeAuto.classList.toggle('on', mode === 'auto');
    if (R.themeLight) R.themeLight.classList.toggle('on', mode === 'light');
    if (R.themeDark) R.themeDark.classList.toggle('on', mode === 'dark');
    applyTheme(mode);
  }
  new MutationObserver(scheduleTheme).observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] });
  new MutationObserver(scheduleTheme).observe(document.head, { subtree: true, attributes: true, attributeFilter: ['content'] });

  // Esc 快捷键：先关弹窗 → 设置页返回主视图 → 关闭面板
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!root.isConnected) return;
    if (S.activeModal) {
      e.preventDefault();
      closeModal('cancel');
      return;
    }
    if (R.panel && !R.panel.hidden) {
      e.preventDefault();
      if (S.view === 'settings') requestLeaveSettings();
      else togglePanel(false);
    }
  });

  root.prepend(buildDock());

  function setProg(t) {
    R.prog.textContent = t || '';
  }

  function updateRunMetricsUI() {
    if (!S.st) return;
    const cfg = getSettings();
    const daily = getDaily(S.st);
    const active = S.scanning || S.bulk || S.autoActive;
    if (R.metricsBox) R.metricsBox.hidden = !active;
    if (R.mRound) R.mRound.textContent = `${S.runMetrics.roundOk}/${cfg.roundLimit}`;
    if (R.mDaily) R.mDaily.textContent = `${daily.count}/${cfg.dailyLimit}`;
    if (R.mOk) R.mOk.textContent = String(S.runMetrics.ok);
    if (R.mFail) R.mFail.textContent = String(S.runMetrics.fail);
  }

  function drawBulkProgress(done, total, text) {
    if (!R.pwrap) return;
    R.pwrap.hidden = false;
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    R.pbar.classList.remove('indet');
    R.pfill.style.width = pct + '%';
    R.ptext.textContent = text || `进度 ${done}/${total}（${pct}%）`;
    setFabProgress(pct, done);
  }

  // ---------- 视图切换与未保存修改检测 ----------
  function captureSettingsSnapshot() {
    return JSON.stringify({
      bigVOn: !!R.setBigVOn.checked,
      bigVWan: String(R.setBigVWan.value),
      roundLimit: String(R.setRoundLimit.value),
      cooldownMin: String(R.setCooldownMin.value),
      dailyLimit: String(R.setDailyLimit.value),
      delayMin: String(R.setDelayMin.value),
      delayMax: String(R.setDelayMax.value),
      tabFallback: !!R.setTabFallback.checked,
      theme: draftTheme,
      wl: R.wlText.value.trim(),
    });
  }

  function setSvTab(tab) {
    S.svTab = tab;
    const map = { rules: R.svTabRules, whitelist: R.svTabWl, ignored: R.svTabIgn, history: R.svTabHist, blacklist: R.svTabBl };
    for (const [k, btn] of Object.entries(map)) if (btn) btn.classList.toggle('on', k === tab);
    R.paneRules.hidden = tab !== 'rules';
    R.paneWl.hidden = tab !== 'whitelist';
    R.paneIgn.hidden = tab !== 'ignored';
    R.paneHist.hidden = tab !== 'history';
    if (R.paneBl) R.paneBl.hidden = tab !== 'blacklist';
    if (tab === 'ignored') renderIgnoredList();
    if (tab === 'history') renderHistoryList();
    if (tab === 'blacklist') renderBlacklist();
    if (R.svBody) R.svBody.scrollTop = 0;
  }

  async function requestLeaveSettings() {
    if (S.view !== 'settings') return;
    const dirty = S.svSnapshot && captureSettingsSnapshot() !== S.svSnapshot;
    if (!dirty) {
      applyTheme();
      switchView('main');
      return;
    }
    const choice = await showModal({
      title: '有未保存的修改',
      desc: '你在设置或白名单中有尚未保存的改动，是否先保存再返回？',
      confirmText: '保存并返回',
      extraText: '放弃修改',
      cancelText: '继续编辑',
    });
    if (choice === 'confirm') {
      const ok1 = await saveSettings({ silent: true });
      await saveWhitelist({ silent: true });
      if (ok1) switchView('main');
    } else if (choice === 'extra') {
      applyTheme();
      switchView('main');
    }
  }

  function switchView(view, subTab) {
    S.view = view === 'settings' ? 'settings' : 'main';
    const isSet = S.view === 'settings';
    if (R.card) hideCard(true);
    R.mainView.hidden = isSet;
    R.settingsView.hidden = !isSet;
    if (isSet && S.st) {
      const cfg = getSettings();
      R.setBigVOn.checked = !!cfg.bigV.enabled;
      R.setBigVWan.value = String(cfg.bigV.thresholdWan);
      R.setRoundLimit.value = String(cfg.roundLimit);
      R.setCooldownMin.value = String(cfg.cooldownMin);
      R.setDailyLimit.value = String(cfg.dailyLimit);
      R.setDelayMin.value = String(cfg.delayMinSec);
      R.setDelayMax.value = String(cfg.delayMaxSec);
      R.setTabFallback.checked = cfg.tabFallback !== false;
      setThemeDraft(cfg.theme || 'auto');

      R.setMsg.className = 'xmf-set-msg';
      R.setMsg.textContent = '';
      if (R.setWarn) {
        const risky = cfg.dailyLimit > 150 || cfg.delayMinSec < 3;
        R.setWarn.hidden = !risky;
        R.setWarn.textContent = risky ? '⚠ 当前参数较激进，X 可能限流，请谨慎' : '';
      }

      const wlKeys = Object.keys(S.st.whitelist || {});
      R.wlCount.textContent = `已保护 ${wlKeys.length} 人`;
      R.wlText.value = wlKeys.map((s) => '@' + s).join('\n');
      R.wlMsg.className = 'xmf-set-msg';
      R.wlMsg.textContent = '';

      S.svSnapshot = captureSettingsSnapshot();
      setSvTab(subTab || 'rules');
    } else if (!isSet) {
      S.svSnapshot = null;
      applyTheme();
      render();
    }
  }

  function isYesterdayQueue(st) {
    if (!st || !st.bulkQueue || !Array.isArray(st.bulkQueue.ids) || !st.bulkQueue.ids.length) return false;
    const today = todayStr();
    if (st.auto && st.auto.lastDate && st.auto.lastDate !== today) return true;
    if (st.bulkQueue.at) {
      const d = new Date(st.bulkQueue.at);
      const p = (x) => String(x).padStart(2, '0');
      const qDate = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
      if (qDate !== today) return true;
    }
    return false;
  }

  function togglePanel(force) {
    const show = force === undefined ? R.panel.hidden : force;
    R.panel.hidden = !show;
    if (!show && R.card) hideCard(true);
    R.dock.classList.toggle('open', show);
    if (show) {
      applyTheme();
      render();
      if (S.restoredSel.size) {
        for (const id of S.restoredSel) S.sel.add(id);
        updateFoot();
      }
      requestAnimationFrame(placePanel);
    }
  }

  function setTab(t) {
    S.tab = t;
    S.sel.clear();
    for (const id of S.restoredSel) S.sel.add(id);
    R.tabUnf.classList.toggle('on', t === 'unf');
    R.tabNfb.classList.toggle('on', t === 'nfb');
    if (R.dashUnfCard) R.dashUnfCard.classList.toggle('active', t === 'unf');
    if (R.dashNfbCard) R.dashNfbCard.classList.toggle('active', t === 'nfb');
    if (R.sortSel) R.sortSel.value = S.sortByTab[t] || (t === 'unf' ? 'detected_desc' : 'followers_asc');
    resetPaging();
    render();
  }

  // 取关列表里区分：真的取关 / 账号异常（被 X 限制、或对方清空了关注）
  const RESTRICTED_TYPES = ['fake_account', 'timeout'];
  function accountState(u) {
    if (RESTRICTED_TYPES.includes(u.interstitial)) return 'restricted';
    if (u.followingCount === 0) return 'cleared';
    return 'real';
  }
  const isReal = (u) => accountState(u) === 'real';

  // ---------- 黑名单：取关过你的人永久留底 ----------
  const blKey = (u) => (u && u.id ? String(u.id) : u && u.screen_name ? 'h:' + u.screen_name.toLowerCase() : '');
  function blEntry(u) {
    const bl = (S.st && S.st.blacklist) || {};
    if (u && u.id && bl[String(u.id)]) return bl[String(u.id)];
    if (u && u.screen_name && bl['h:' + u.screen_name.toLowerCase()]) return bl['h:' + u.screen_name.toLowerCase()];
    return null;
  }
  const isBlacklisted = (u) => !!blEntry(u);
  function recordBlacklist(st, u, source) {
    if (!u || (!u.id && !u.screen_name)) return;
    if (!st.blacklist || typeof st.blacklist !== 'object') st.blacklist = {};
    const key = blKey(u);
    const now = Date.now();
    const old = st.blacklist[key];
    if (old) {
      old.times = (old.times || 1) + 1;
      old.lastAt = now;
      if (u.screen_name) old.screen_name = u.screen_name;
      if (u.name) old.name = u.name;
      if (u.avatar) old.avatar = u.avatar;
    } else {
      st.blacklist[key] = {
        id: u.id || '',
        screen_name: u.screen_name || '',
        name: u.name || '',
        avatar: u.avatar || '',
        firstAt: now,
        lastAt: now,
        times: 1,
        source: source || 'auto',
      };
    }
  }
  async function toggleBlacklist(u) {
    const entry = blEntry(u);
    if (entry) {
      delete S.st.blacklist[blKey(entry.id ? entry : u)];
      if (u.screen_name) delete S.st.blacklist['h:' + u.screen_name.toLowerCase()];
      setProg(`已将 @${u.screen_name} 移出黑名单`);
    } else {
      recordBlacklist(S.st, u, 'manual');
      setProg(`已将 @${u.screen_name} 加入黑名单（可在「设置 → 黑名单」中管理）`);
    }
    await save();
    render();
  }
  function downloadText(text, filename, type) {
    const url = URL.createObjectURL(new Blob([text], { type: type || 'text/plain;charset=utf-8' }));
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function blacklistEntries() {
    return Object.values((S.st && S.st.blacklist) || {}).sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  }
  function exportBlacklistCsv() {
    const list = blacklistEntries();
    if (!list.length) return setProg('黑名单为空');
    const rows = [['名称', '用户名', '主页', '首次发现', '最近发现', '取关次数', '来源']].concat(
      list.map((u) => [
        u.name || '',
        u.screen_name ? '@' + u.screen_name : '',
        u.screen_name ? location.origin + '/' + u.screen_name : '',
        u.firstAt ? fmtDate(u.firstAt) : '',
        u.lastAt ? fmtDate(u.lastAt) : '',
        u.times || 1,
        u.source === 'manual' ? '手动' : u.source === 'import' ? '导入' : '自动检测',
      ])
    );
    const csv = '\uFEFF' + rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    downloadText(csv, `x-黑名单-${fmtDate(Date.now()).slice(0, 10)}.csv`, 'text/csv;charset=utf-8');
  }
  function exportBlacklistTxt() {
    const list = blacklistEntries().filter((u) => u.screen_name);
    if (!list.length) return setProg('黑名单为空');
    downloadText(list.map((u) => '@' + u.screen_name).join('\n') + '\n', `x-黑名单-${fmtDate(Date.now()).slice(0, 10)}.txt`);
  }
  async function importBlacklist() {
    const text = R.blText ? R.blText.value : '';
    const handles = [...new Set((text.match(/@?[A-Za-z0-9_]{1,15}/g) || []).map((x) => x.replace(/^@/, '').toLowerCase()))];
    let added = 0;
    for (const handle of handles) {
      if (blEntry({ screen_name: handle })) continue;
      recordBlacklist(S.st, { screen_name: handle }, 'import');
      added++;
    }
    if (added) await save();
    if (R.blMsg) R.blMsg.textContent = added ? `已导入 ${added} 人` : '没有可导入的新账号';
    if (R.blText) R.blText.value = '';
    renderBlacklist();
    render();
  }
  async function clearBlacklist() {
    const n = blacklistEntries().length;
    if (!n) return;
    const choice = await showModal({
      title: '清空黑名单',
      desc: `确定清空全部 ${n} 个黑名单账号？此操作不可撤销。`,
      confirmText: '清空',
    });
    if (choice !== 'confirm') return;
    S.st.blacklist = {};
    await save();
    renderBlacklist();
    render();
  }
  function renderBlacklist() {
    if (!R.blList || !S.st) return;
    const list = blacklistEntries();
    if (R.blCount) R.blCount.textContent = String(list.length);
    if (R.blClearBtn) R.blClearBtn.hidden = list.length === 0;
    if (!list.length) {
      R.blList.replaceChildren(h('div', { class: 'xmf-empty' }, '暂无黑名单账号，扫描发现取关你的人会自动记录'));
      return;
    }
    R.blList.replaceChildren(
      ...list.slice(0, 300).map((u) => {
        const handle = u.screen_name ? '@' + u.screen_name : 'ID: ' + u.id;
        return h(
          'div',
          { class: 'xmf-mini-row' },
          h('img', { class: 'xmf-mini-av', src: u.avatar || '', alt: '' }),
          h(
            'div',
            { class: 'xmf-mini-info' },
            h('div', { class: 'xmf-mini-name' }, u.name || handle),
            h(
              'div',
              { class: 'xmf-mini-meta' },
              u.screen_name ? h('a', { href: '/' + u.screen_name, target: '_blank', rel: 'noopener' }, handle) : handle,
              ` · 取关 ${u.times || 1} 次` + (u.lastAt ? ' · ' + fmtDate(u.lastAt).slice(0, 10) : '')
            )
          ),
          h(
            'button',
            {
              class: 'xmf-btn xs',
              onclick: async () => {
                delete S.st.blacklist[blKey(u)];
                await save();
                renderBlacklist();
                render();
              },
            },
            '移除'
          )
        );
      })
    );
  }

  function setKind(k) {
    S.kind = k;
    S.sel.clear();
    for (const id of S.restoredSel) S.sel.add(id);
    R.kindReal.classList.toggle('on', k === 'real');
    R.kindOdd.classList.toggle('on', k === 'odd');
    resetPaging();
    render();
  }

  const isWhitelisted = (u) => !!(S.st && S.st.whitelist && u && u.screen_name && S.st.whitelist[u.screen_name.toLowerCase()]);

  function isBigVAccount(u) {
    const bigV = getSettings().bigV;
    const threshold = Number(bigV.thresholdWan);
    return !!(u && u.followers != null && Number.isFinite(threshold) && threshold > 0 && u.followers >= threshold * 10000);
  }

  function isBigV(u) {
    const bigV = getSettings().bigV;
    return !!(bigV.enabled && isBigVAccount(u));
  }

  async function addToWhitelist(u, opts = {}) {
    if (!u || !u.screen_name) return;
    const handle = u.screen_name.toLowerCase();
    S.st.whitelist[handle] = 1;
    S.sel.delete(u.id);
    S.restoredSel.delete(u.id);
    if (S.st.bulkQueue && Array.isArray(S.st.bulkQueue.ids)) {
      S.st.bulkQueue.ids = S.st.bulkQueue.ids.filter((id) => id !== u.id);
      if (!S.st.bulkQueue.ids.length) S.st.bulkQueue = null;
    }
    await save();
    if (!opts.silent) setProg(`已将 @${u.screen_name} 加入白名单保护`);
    render();
  }

  async function saveSettings(opts = {}) {
    const enabled = !!R.setBigVOn.checked;
    const thresholdWan = Number(R.setBigVWan.value);
    const roundLimit = Number(R.setRoundLimit.value);
    const cooldownMin = Number(R.setCooldownMin.value);
    const dailyLimit = Number(R.setDailyLimit.value);
    const delayMinSec = Number(R.setDelayMin.value);
    const delayMaxSec = Number(R.setDelayMax.value);
    const tabFallback = !!R.setTabFallback.checked;
    const theme = draftTheme || 'auto';

    const fail = (msg) => {
      R.setMsg.className = 'xmf-set-msg err';
      R.setMsg.textContent = msg;
      if (R.setWarn) {
        R.setWarn.hidden = true;
        R.setWarn.textContent = '';
      }
      return false;
    };
    if (!Number.isFinite(thresholdWan) || thresholdWan <= 0) return fail('大V门槛须大于 0');
    if (!Number.isInteger(roundLimit) || roundLimit < 1 || roundLimit > 100) return fail('每轮个数须为 1–100 的整数');
    if (!Number.isInteger(cooldownMin) || cooldownMin < 1 || cooldownMin > 120) return fail('休息分钟须为 1–120 的整数');
    if (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 1000) return fail('每日上限须为 1–1000 的整数');
    if (!Number.isFinite(delayMinSec) || !Number.isFinite(delayMaxSec) || delayMinSec < 1 || delayMinSec > 30 || delayMaxSec < 1 || delayMaxSec > 30)
      return fail('取关间隔须在 1–30 秒之间');
    if (!(delayMinSec < delayMaxSec)) return fail('取关间隔最小值须小于最大值');

    S.st.settings = {
      bigV: { enabled, thresholdWan },
      roundLimit,
      cooldownMin,
      dailyLimit,
      delayMinSec,
      delayMaxSec,
      tabFallback,
      theme,
    };
    const saved = await save();
    applyTheme(theme);
    const risky = dailyLimit > 150 || delayMinSec < 3;
    if (R.setWarn) {
      R.setWarn.hidden = !risky;
      R.setWarn.textContent = risky ? '⚠ 当前参数较激进，X 可能限流，请谨慎' : '';
    }
    if (saved) {
      S.svSnapshot = captureSettingsSnapshot();
      R.setMsg.className = 'xmf-set-msg ok';
      R.setMsg.textContent = '设置已保存';
      if (!opts.silent) setProg(risky ? '设置已保存（⚠ 当前参数较激进，X 可能限流，请谨慎）' : '设置已保存');
    } else {
      R.setMsg.className = 'xmf-set-msg err';
      R.setMsg.textContent = '本地存储空间不足，保存失败';
    }
    resetPaging();
    render();
    return saved;
  }

  async function saveWhitelist(opts = {}) {
    const wl = {};
    for (const line of R.wlText.value.split(/\r?\n/)) {
      const s = line.trim().replace(/^@+/, '').trim().toLowerCase();
      if (s) wl[s] = 1;
    }
    S.st.whitelist = wl;
    await save();
    S.svSnapshot = captureSettingsSnapshot();
    const count = Object.keys(wl).length;
    R.wlCount.textContent = `已保护 ${count} 人`;
    R.wlMsg.className = 'xmf-set-msg ok';
    R.wlMsg.textContent = `白名单已保存（共 ${count} 人）`;
    if (!opts.silent) setProg(`白名单已保存（共 ${count} 人）`);
    resetPaging();
    render();
  }

  // ---------- 已忽略列表渲染与恢复 ----------
  function findUserById(id) {
    if (S.st.unfollowers && S.st.unfollowers[id]) return S.st.unfollowers[id];
    return (S.st.nonFollowback || []).find((u) => u.id === id) || null;
  }

  function renderIgnoredList() {
    if (!R.ignList || !S.st) return;
    const entries = Object.entries(S.st.ignored || {});
    R.ignCount.textContent = String(entries.length);
    if (R.ignClearBtn) R.ignClearBtn.hidden = entries.length === 0;
    if (!entries.length) {
      R.ignList.replaceChildren(h('div', { class: 'xmf-empty' }, '暂无已忽略账号'));
      return;
    }
    R.ignList.replaceChildren(
      ...entries.map(([id, val]) => {
        const meta = typeof val === 'object' && val ? val : findUserById(id) || {};
        const handle = meta.screen_name ? '@' + meta.screen_name : 'ID: ' + id;
        return h(
          'div',
          { class: 'xmf-mini-row' },
          h('img', { class: 'xmf-mini-av', src: meta.avatar || '', alt: '' }),
          h(
            'div',
            { class: 'xmf-mini-info' },
            h('div', { class: 'xmf-mini-name' }, meta.name || handle),
            h(
              'div',
              { class: 'xmf-mini-meta' },
              meta.screen_name ? h('a', { href: '/' + meta.screen_name, target: '_blank', rel: 'noopener' }, handle) : handle,
              meta.at ? ' · ' + fmtDate(meta.at) : ''
            )
          ),
          h(
            'button',
            {
              class: 'xmf-btn xs',
              onclick: async () => {
                delete S.st.ignored[id];
                await save();
                renderIgnoredList();
                render();
              },
            },
            '恢复'
          )
        );
      })
    );
  }

  async function clearAllIgnored() {
    const n = Object.keys(S.st.ignored || {}).length;
    if (!n) return;
    const choice = await showModal({
      title: '恢复全部已忽略账号',
      desc: `确定将全部 ${n} 个已忽略账号恢复到清理列表中？`,
      confirmText: '全部恢复',
    });
    if (choice !== 'confirm') return;
    S.st.ignored = {};
    await save();
    renderIgnoredList();
    render();
  }

  // ---------- 清理历史渲染与一键重新关注 ----------
  const SOURCE_LABEL = { single: '手动单删', bulk: '批量清理', auto: '自动清理' };

  function renderHistoryList() {
    if (!R.histList) return;
    const list = S.history || [];
    R.histCount.textContent = String(list.length);
    if (R.histClearBtn) R.histClearBtn.hidden = list.length === 0;
    if (!list.length) {
      R.histList.replaceChildren(h('div', { class: 'xmf-empty' }, '暂无清理记录'));
      return;
    }
    R.histList.replaceChildren(
      ...list.slice(0, 150).map((item) => {
        const btn = h(
          'button',
          {
            class: 'xmf-btn xs ' + (item.refollowed ? '' : 'pri'),
            disabled: !!item.refollowed,
            onclick: async () => {
              btn.disabled = true;
              btn.textContent = '关注中…';
              const res = await callPage('follow', { id: item.id });
              if (res && res.ok) {
                item.refollowed = true;
                await saveHistory();
                btn.textContent = '已回关';
                btn.className = 'xmf-btn xs';
              } else {
                btn.disabled = false;
                btn.textContent = '重试';
                setProg('重新关注失败：' + ((res && res.error) || '未知错误'));
              }
            },
          },
          item.refollowed ? '已回关' : '重新关注'
        );
        return h(
          'div',
          { class: 'xmf-mini-row' },
          h('img', { class: 'xmf-mini-av', src: item.avatar || '', alt: '' }),
          h(
            'div',
            { class: 'xmf-mini-info' },
            h('div', { class: 'xmf-mini-name' }, item.name || '@' + item.screen_name),
            h(
              'div',
              { class: 'xmf-mini-meta' },
              h('a', { href: '/' + item.screen_name, target: '_blank', rel: 'noopener' }, '@' + item.screen_name),
              ` · ${SOURCE_LABEL[item.source] || '清理'} · ${fmtDate(item.at)}`
            )
          ),
          btn
        );
      })
    );
  }

  async function clearHistory() {
    if (!S.history.length) return;
    const choice = await showModal({
      title: '清空清理历史',
      desc: `确定清空全部 ${S.history.length} 条本地清理历史记录？此操作不可撤销。`,
      confirmText: '清空历史',
      confirmDanger: true,
    });
    if (choice !== 'confirm') return;
    S.history = [];
    await saveHistory();
    renderHistoryList();
  }

  function exportHistoryCsv() {
    if (!S.history.length) return setProg('暂无清理历史可导出');
    const rows = [['名称', '用户名', '主页', '粉丝数', '清理方式', '清理时间', '已回关']].concat(
      S.history.map((u) => [
        u.name,
        '@' + u.screen_name,
        location.origin + '/' + u.screen_name,
        u.followers != null ? u.followers : '',
        SOURCE_LABEL[u.source] || u.source,
        fmtDate(u.at),
        u.refollowed ? '是' : '否',
      ])
    );
    const csv = '\uFEFF' + rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = h('a', { href: url, download: `x-清理历史-${fmtDate(Date.now()).slice(0, 10)}.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---------- 列表过滤与排序 ----------
  function matchFilters(u) {
    if (S.blueFilter === 'only' && !u.blue) return false;
    if (S.blueFilter === 'exclude' && u.blue) return false;
    if (S.fanRange !== 'all') {
      const f = u.followers;
      if (f == null) return false;
      if (S.fanRange === 'lt100' && f >= 100) return false;
      if (S.fanRange === 'lt1000' && f >= 1000) return false;
      if (S.fanRange === 'lt10000' && f >= 10000) return false;
    }
    return true;
  }

  function baseList(tab, opts = {}) {
    const st = S.st;
    const src = tab === 'unf' ? Object.values(st.unfollowers) : st.nonFollowback;
    return src.filter((u) => !st.ignored[u.id] && !isWhitelisted(u) && !isBigV(u) && (opts.ignoreFilters || matchFilters(u)));
  }

  function currentList() {
    let list = baseList(S.tab);
    if (S.tab === 'unf') list = list.filter((u) => (S.kind === 'odd' ? !isReal(u) : isReal(u)));
    if (S.q)
      list = list.filter(
        (u) => (u.name || '').toLowerCase().includes(S.q) || (u.screen_name || '').toLowerCase().includes(S.q)
      );
    const sortKey = S.sortByTab[S.tab] || (S.tab === 'unf' ? 'detected_desc' : 'followers_asc');
    if (sortKey === 'followers_asc') {
      return list.sort((a, b) => (a.followers ?? Number.MAX_SAFE_INTEGER) - (b.followers ?? Number.MAX_SAFE_INTEGER));
    }
    if (sortKey === 'followers_desc') {
      return list.sort((a, b) => (b.followers || 0) - (a.followers || 0));
    }
    return list.sort((a, b) => (b.detectedAt || 0) - (a.detectedAt || 0) || (b.followers || 0) - (a.followers || 0));
  }

  // ---------- 上次清理报告读写与可折叠渲染 ----------
  async function saveLastReport(rep) {
    if (!S.st) return;
    S.st.lastReport = {
      at: Date.now(),
      mode: rep.mode || 'auto',
      status: rep.status || 'done',
      scanned: rep.scanned || 0,
      candidates: rep.candidates || 0,
      ok: rep.ok || 0,
      fail: rep.fail || 0,
      skippedWl: rep.skippedWl || 0,
      skippedBigV: rep.skippedBigV || 0,
      remain: rep.remain || 0,
    };
    S.reportDismissed = false;
    await save();
  }

  function renderLastReport() {
    const rep = S.st && S.st.lastReport;
    if (!R.reportBox) return;
    if (!rep || S.reportDismissed) {
      R.reportBox.hidden = true;
      return;
    }
    R.reportBox.hidden = false;
    R.reportBox.classList.toggle('collapsed', !S.reportExpanded);
    const badgeCls =
      rep.status === 'daily_limit' ? 'xmf-report-badge warn' : rep.status === 'stopped' ? 'xmf-report-badge stop' : 'xmf-report-badge';
    const badgeTxt = rep.status === 'daily_limit' ? '达日限暂停' : rep.status === 'stopped' ? '已暂停' : '已完成';
    R.reportBox.replaceChildren(
      h(
        'div',
        {
          class: 'xmf-report-head',
          title: '点击展开/收起详情',
          onclick: () => {
            S.reportExpanded = !S.reportExpanded;
            R.reportBox.classList.toggle('collapsed', !S.reportExpanded);
          },
        },
        h(
          'span',
          { class: 'xmf-report-title' },
          h('span', { class: badgeCls }, badgeTxt),
          h('span', { class: 'xmf-report-summary' }, `成功 ${rep.ok || 0} · 剩余 ${rep.remain || 0}`)
        ),
        h(
          'span',
          { class: 'xmf-report-right' },
          h('span', { class: 'xmf-report-time' }, (rep.at ? fmtDate(rep.at).slice(5) : '') + (S.reportExpanded ? ' ▴' : ' ▾')),
          h(
            'button',
            {
              class: 'xmf-report-close',
              title: '收起报告条',
              onclick: (e) => {
                e.stopPropagation();
                S.reportDismissed = true;
                R.reportBox.hidden = true;
              },
            },
            '×'
          )
        )
      ),
      h(
        'div',
        { class: 'xmf-report-stats' },
        h('span', null, '扫描 ', h('b', null, String(rep.scanned || 0))),
        h('span', null, '候选 ', h('b', null, String(rep.candidates || 0))),
        h('span', null, '成功 ', h('b', { class: 'ok' }, String(rep.ok || 0))),
        h('span', null, '失败 ', h('b', null, String(rep.fail || 0))),
        h('span', null, '跳白名单 ', h('b', null, String(rep.skippedWl || 0))),
        h('span', null, '跳大V ', h('b', null, String(rep.skippedBigV || 0))),
        h('span', null, '剩余 ', h('b', { class: rep.remain > 0 ? 'warn' : '' }, String(rep.remain || 0)))
      )
    );
  }

  // ---------- 暂停/未完成队列恢复横幅 ----------
  function renderQueueBar() {
    if (!R.queueBar || !S.st) return;
    const ids = S.st.bulkQueue && Array.isArray(S.st.bulkQueue.ids) ? S.st.bulkQueue.ids : [];
    if (S.autoActive || S.bulk || S.scanning || !ids.length) {
      R.queueBar.hidden = true;
      return;
    }
    R.queueBar.hidden = false;
    const isAutoQ = !!(S.st.auto && S.st.auto.running);
    const dayPrefix = isYesterdayQueue(S.st) ? '昨日' : '上次';
    R.queueBar.replaceChildren(
      h('span', { class: 'xmf-queue-bar-txt' }, `${dayPrefix}队列剩余 ${ids.length} 人`),
      h(
        'div',
        { class: 'xmf-queue-bar-acts' },
        h(
          'button',
          {
            class: 'xmf-btn xs pri',
            onclick: () => (isAutoQ ? startAutoClean() : bulkUnfollow()),
          },
          '继续清理'
        ),
        h(
          'button',
          {
            class: 'xmf-btn xs',
            onclick: async () => {
              S.st.bulkQueue = null;
              if (S.st.auto) S.st.auto.running = false;
              S.restoredSel.clear();
              await save();
              setProg('已清空未完成队列');
              render();
            },
          },
          '清空'
        )
      )
    );
  }

  // ---------- 首次引导卡（lastScanAt === 0） ----------
  function renderOnboarding() {
    return h(
      'div',
      { class: 'xmf-onboard' },
      h('div', { class: 'xmf-onboard-title' }, '欢迎使用清理助手'),
      h('div', { class: 'xmf-onboard-sub' }, '首次使用只需 3 步，所有数据仅保存在本地浏览器'),
      h(
        'div',
        { class: 'xmf-steps' },
        h(
          'div',
          { class: 'xmf-step' },
          h('span', { class: 'xmf-step-num' }, '1'),
          h('div', null, h('div', { class: 'xmf-step-title' }, '点击「扫描」'), h('div', { class: 'xmf-step-desc' }, '建立当前关注与互关基线，找出未回关账号；以前取关你的人首次会混在未回关里，下次扫描起才能准确分出'))
        ),
        h(
          'div',
          { class: 'xmf-step' },
          h('span', { class: 'xmf-step-num' }, '2'),
          h('div', null, h('div', { class: 'xmf-step-title' }, '检查「白名单」与「设置」'), h('div', { class: 'xmf-step-desc' }, '确认大V门槛、白名单保护与分批清理节奏'))
        ),
        h(
          'div',
          { class: 'xmf-step' },
          h('span', { class: 'xmf-step-num' }, '3'),
          h('div', null, h('div', { class: 'xmf-step-title' }, '点击「开始自动清理」'), h('div', { class: 'xmf-step-desc' }, '清理前可预览高粉名单，支持随时暂停与历史回关'))
        )
      ),
      h('button', { class: 'xmf-btn pri xmf-onboard-cta', disabled: S.scanning || S.bulk, onclick: () => startScan() }, '立即开始首次扫描')
    );
  }

  const PAGE = 100;
  const rowMeta = new Map();

  function resetPaging() {
    S.limit = PAGE;
    if (R.list) R.list.scrollTop = 0;
  }

  function render() {
    updateBadge();
    if (!S.st || R.panel.hidden) return;
    const st = S.st;
    const cfg = getSettings(st);
    const daily = getDaily(st);

    // 1. 头部副标题
    const handle = getMyHandle();
    R.sub.textContent =
      (handle ? '@' + handle + ' · ' : '') +
      (st.lastScanAt ? `上次扫描 ${fmtDate(st.lastScanAt)}` : '尚未扫描');

    // 2. 数据仪表盘（与下方可清理名单统一口径，悬停显示原始总数）
    const followingCount = st.lastCount || 0;
    const mutualCount = Object.keys(st.mutual || {}).length;
    const cleanableNfb = baseList('nfb', { ignoreFilters: true }).length;
    const rawNfb = (st.nonFollowback || []).length;
    const cleanableUnfReal = baseList('unf', { ignoreFilters: true }).filter(isReal).length;
    const rawUnfReal = Object.values(st.unfollowers || {}).filter((u) => !st.ignored[u.id] && isReal(u)).length;

    R.dashFollowing.textContent = fmtNum(followingCount);
    R.dashMutual.textContent = fmtNum(mutualCount);
    R.dashNfb.textContent = fmtNum(cleanableNfb);
    R.dashUnf.textContent = fmtNum(cleanableUnfReal);
    if (R.dashNfbSub)
      R.dashNfbSub.textContent = `总计 ${fmtNum(rawNfb)} · 保护 ${fmtNum(Math.max(0, rawNfb - cleanableNfb))}`;
    if (R.dashUnfSub)
      R.dashUnfSub.textContent = `总计 ${fmtNum(rawUnfReal)} · 保护 ${fmtNum(Math.max(0, rawUnfReal - cleanableUnfReal))}`;
    if (R.dashNfbCard) {
      R.dashNfbCard.title = `可清理 ${cleanableNfb}（总计 ${rawNfb}，已保护/忽略 ${Math.max(0, rawNfb - cleanableNfb)}），点击切换`;
      R.dashNfbCard.classList.toggle('active', S.tab === 'nfb');
    }
    if (R.dashUnfCard) {
      R.dashUnfCard.title = `可清理 ${cleanableUnfReal}（总计 ${rawUnfReal}，已保护 ${Math.max(0, rawUnfReal - cleanableUnfReal)}），点击切换`;
      R.dashUnfCard.classList.toggle('active', S.tab === 'unf');
    }

    // 3. 自动清理主卡状态与指标
    if (!S.autoActive && R.autoState) {
      const skipBigVTxt = cfg.bigV.enabled ? `大V≥${cfg.bigV.thresholdWan}万` : '不跳过大V';
      R.autoState.classList.remove('active');
      R.autoState.textContent = `今日 ${daily.count}/${cfg.dailyLimit} · ${skipBigVTxt} · 间隔 ${cfg.delayMinSec}-${cfg.delayMaxSec}s`;
    }
    updateRunMetricsUI();
    renderQueueBar();

    // 8. 上次清理报告小卡
    renderLastReport();

    // 4. 标签页计数
    const unfAll = baseList('unf');
    const realN = unfAll.filter(isReal).length;
    R.cUnf.textContent = realN;
    R.cReal.textContent = realN;
    R.cOdd.textContent = unfAll.length - realN;
    R.kinds.hidden = S.tab !== 'unf';
    R.cNfb.textContent = baseList('nfb').length;

    if (R.sortSel) R.sortSel.value = S.sortByTab[S.tab] || (S.tab === 'unf' ? 'detected_desc' : 'followers_asc');
    if (R.fanSel) R.fanSel.value = S.fanRange;
    if (R.blueSel) R.blueSel.value = S.blueFilter;

    // 精简提示条（仅在必要时展示，释放列表高度）
    let hint = '';
    if (st.lastScanAt) {
      if (S.tab === 'unf' && S.kind === 'odd') {
        hint = '「账号受限」是被 X 限制，「关注清零」是对方清空了关注，通常非主动取关。';
      } else if (S.tab === 'unf' && !Object.keys(st.unfollowers).length) {
        hint = `已记录 ${mutualCount} 个互关基线，暂未发现取关；可切到「未回关」整理。`;
      } else if (S.tab === 'nfb' && (st.scanCount || 0) <= 1) {
        hint = '首次扫描是建基线：以前取关你的人和从没回关的人暂时分不开，都在这里；下次扫描起，取关你的人会准确出现在「取关了我」。';
      }
      if (st.lastCount && st.unknown > st.lastCount * 0.5)
        hint += (hint ? ' ' : '') + '⚠ 部分账号关系状态未知，X 接口可能有变化。';
    }
    R.hint.textContent = hint;
    R.hint.hidden = !hint;

    // 7 & 9. 列表或首次引导卡
    const list = currentList();
    S.list = list;
    const ids = new Set(list.map((u) => u.id));
    for (const id of [...S.sel]) if (!ids.has(id) && !S.restoredSel.has(id)) S.sel.delete(id);

    const shown = list.slice(0, S.limit || PAGE);
    S.shown = shown;
    rowMeta.clear();
    let kids;
    if (!st.lastScanAt) {
      kids = [renderOnboarding()];
    } else if (shown.length) {
      kids = shown.map(row);
      if (list.length > shown.length) {
        kids.push(
          h(
            'button',
            {
              class: 'xmf-more',
              onclick: () => {
                S.limit = (S.limit || PAGE) + PAGE;
                render();
              },
            },
            `显示更多（还有 ${list.length - shown.length} 个）`
          )
        );
      }
    } else {
      kids = [h('div', { class: 'xmf-empty' }, '没有符合条件的账号')];
    }
    const top = R.list.scrollTop;
    R.list.replaceChildren(...kids);
    R.list.scrollTop = top;
    updateFoot();
  }

  function updateFoot() {
    const n = (S.list || []).length;
    const shownN = (S.shown || []).length;
    const visibleSel = (S.list || []).filter((u) => S.sel.has(u.id)).length;
    if (R.allLbl) R.allLbl.textContent = n ? `全选(${n})` : '全选';
    if (R.pageSelBtn) R.pageSelBtn.hidden = !(n > shownN && shownN > 0);
    R.selN.textContent = S.sel.size ? `已选 ${S.sel.size}` : '';
    R.all.checked = n > 0 && visibleSel === n;
    if (R.bulkBtn) R.bulkBtn.disabled = S.autoActive || (!S.bulk && S.sel.size === 0);
  }

  function stateTag(u) {
    if (S.tab !== 'unf') return null;
    const st = accountState(u);
    if (st === 'restricted')
      return h('span', { class: 'xmf-tag warn', title: 'X 已限制该账号，主页会显示「此账号暂时受限」' }, '账号受限');
    if (st === 'cleared')
      return h('span', { class: 'xmf-tag cleared', title: '对方当前关注数为 0，可能是账号异常或清空了关注' }, '关注清零');
    return null;
  }

  function blacklistTag(u) {
    const entry = blEntry(u);
    if (!entry) return null;
    return h(
      'span',
      { class: 'xmf-tag black', title: `黑名单：取关过你 ${entry.times || 1} 次` + (entry.lastAt ? '，最近 ' + fmtDate(entry.lastAt).slice(0, 10) : '') },
      '黑名单'
    );
  }

  function bigVTag(u) {
    if (!isBigVAccount(u)) return null;
    const cfg = getSettings().bigV;
    return h('span', { class: 'xmf-tag bigv', title: `粉丝数达到大V门槛（≥ ${cfg.thresholdWan} 万）` }, '大V');
  }

  function row(u) {
    const status = S.rowStatus[u.id];
    const fanText = u.followers != null ? fmtNum(u.followers) : '未知';
    const meta = h('span', null, fanText + (u.detectedAt ? ' · ' + fmtDate(u.detectedAt).slice(5) : ''));
    rowMeta.set(u.id, { el: meta, u });
    return h(
      'div',
      { class: 'xmf-row' },
      h('input', {
        type: 'checkbox',
        checked: S.sel.has(u.id),
        onchange: (e) => {
          if (e.target.checked) {
            S.sel.add(u.id);
          } else {
            S.sel.delete(u.id);
            S.restoredSel.delete(u.id);
          }
          updateFoot();
        },
      }),
      h('img', { class: 'xmf-av', 'data-uid': u.id, src: u.avatar || '', loading: 'lazy', decoding: 'async', alt: '' }),
      h(
        'div',
        { class: 'xmf-info' },
        h(
          'div',
          { class: 'xmf-name' },
          h('span', { class: 'xmf-nm', 'data-uid': u.id }, u.name || u.screen_name),
          u.blue ? h('span', { class: 'xmf-badge' + (u.verifiedType === 'Business' ? ' gold' : ''), title: '已认证' }, '✓') : null,
          bigVTag(u),
          blacklistTag(u),
          stateTag(u)
        ),
        h('a', { class: 'xmf-handle', 'data-uid': u.id, href: '/' + u.screen_name, target: '_blank', rel: 'noopener' }, '@' + u.screen_name),
        h(
          'div',
          { class: 'xmf-meta' },
          h('span', { class: 'xmf-fan-ico' }, '粉丝'),
          meta,
          status ? h('span', { class: 'xmf-rs' + (status.err ? ' err' : '') }, ' · ' + status.text) : null
        )
      ),
      h(
        'div',
        { class: 'xmf-acts' },
        h('button', { class: 'xmf-btn xs danger', disabled: S.bulk || S.autoActive, onclick: () => unfollowSingle(u) }, '取关'),
        h(
          'div',
          { class: 'xmf-acts-sub' },
          h('button', { class: 'xmf-btn xs', title: '一键加入白名单永久保护', onclick: () => addToWhitelist(u) }, '+白'),
          h('button', { class: 'xmf-btn xs', title: '以后不再显示（可在设置中恢复）', onclick: () => ignore(u) }, '忽略'),
          h(
            'button',
            { class: 'xmf-btn xs' + (isBlacklisted(u) ? ' danger' : ''), title: isBlacklisted(u) ? '已在黑名单，点击移出' : '加入黑名单永久留底', onclick: () => toggleBlacklist(u) },
            isBlacklisted(u) ? '已黑' : '拉黑'
          )
        )
      )
    );
  }

  // ---------- 悬停卡片（带 LRU 缓存与一键加白名单） ----------
  const HOVER = { timer: 0, hideTimer: 0, uid: null };
  const fmtFull = (n) => (typeof n === 'number' ? n.toLocaleString('en-US') : '—');
  function bigAvatar(url) {
    return (url || '').replace(/_(normal|bigger|mini)\.(\w+)$/, '_200x200.$2');
  }
  const KNOWN = new Map();
  function knownLine(k) {
    const names = k.users.map((x) => x.name || '@' + x.screen_name);
    if (!k.total) return '没有你关注的人关注此账号';
    if (k.total === 1) return `${names[0]} 关注了此账号`;
    if (k.total === 2) return `${names[0]} 和 ${names[1]} 关注了此账号`;
    if (k.total === 3 && names.length === 3) return `${names[0]}、${names[1]} 和 ${names[2]} 关注了此账号`;
    return `${names.slice(0, 2).join('、')} 和你关注的另外 ${(k.total - Math.min(2, names.length)).toLocaleString('en-US')} 人关注了此账号`;
  }
  function fillKnown(box, k) {
    if (!k || !k.ok) return box.remove();
    box.replaceChildren(
      ...[
        k.users.length ? h('span', { class: 'xmf-hc-kav' }, k.users.map((x) => h('img', { src: x.avatar || '', alt: '' }))) : null,
        h('span', { class: 'xmf-hc-ktxt' }, knownLine(k)),
      ].filter(Boolean)
    );
    box.classList.remove('loading');
  }
  function loadKnown(u, box) {
    const hit = KNOWN.get(u.id);
    if (hit && !(hit instanceof Promise)) return fillKnown(box, hit);
    const p = hit || callPage('knownFollowers', { id: u.id });
    lruSet(KNOWN, u.id, p);
    p.then((k) => {
      if (k && k.ok) lruSet(KNOWN, u.id, k);
      else KNOWN.delete(u.id);
      if (box.isConnected) fillKnown(box, k);
    });
  }
  const PROFILE = new Map();
  let profileSaveTimer = 0;
  function loadProfile(u) {
    if (u.bio !== undefined || PROFILE.has(u.id)) return;
    const p = callPage('userProfile', { screenName: u.screen_name });
    lruSet(PROFILE, u.id, p);
    p.then((r) => {
      if (!r || !r.ok) {
        PROFILE.delete(u.id);
        return;
      }
      const f = r.user;
      for (const x of [S.st.unfollowers[u.id], ...S.st.nonFollowback.filter((y) => y.id === u.id), u])
        if (x) {
          x.bio = f.bio || '';
          if (f.followers != null) x.followers = f.followers;
          if (f.followingCount != null) x.followingCount = f.followingCount;
          if (f.avatar) x.avatar = f.avatar;
        }
      clearTimeout(profileSaveTimer);
      profileSaveTimer = setTimeout(save, 2000);
      if (HOVER.uid === u.id && !R.card.hidden && HOVER.anchor && HOVER.anchor.isConnected) showCard(HOVER.anchor, u);
    });
  }
  function cardFor(u) {
    const url = '/' + u.screen_name;
    const st = accountState(u);
    const known = h('div', { class: 'xmf-hc-known loading' });
    loadKnown(u, known);
    return [
      h(
        'div',
        { class: 'xmf-hc-top' },
        h('a', { href: url, target: '_blank', rel: 'noopener' }, h('img', { class: 'xmf-hc-av', src: bigAvatar(u.avatar), alt: '' })),
        h(
          'div',
          { class: 'xmf-hc-acts' },
          h(
            'button',
            {
              class: 'xmf-hc-follow',
              disabled: S.bulk || S.autoActive,
              onclick: () => {
                hideCard(true);
                unfollowSingle(u);
              },
            },
            h('span', { class: 'on' }, '正在关注'),
            h('span', { class: 'off' }, '取消关注')
          ),
          h(
            'button',
            {
              class: 'xmf-btn xs',
              onclick: () => {
                hideCard(true);
                addToWhitelist(u);
              },
            },
            '+ 加入白名单'
          )
        )
      ),
      h(
        'div',
        { class: 'xmf-hc-name' },
        h('a', { href: url, target: '_blank', rel: 'noopener' }, u.name || u.screen_name),
        u.blue ? h('span', { class: 'xmf-badge' + (u.verifiedType === 'Business' ? ' gold' : '') }, '✓') : null
      ),
      h(
        'div',
        { class: 'xmf-hc-handle' },
        h('a', { href: url, target: '_blank', rel: 'noopener' }, '@' + u.screen_name),
        u.followedBy ? h('span', { class: 'xmf-hc-fy' }, '关注了你') : null,
        st === 'restricted' ? h('span', { class: 'xmf-tag warn' }, '账号受限') : null,
        st === 'cleared' ? h('span', { class: 'xmf-tag cleared' }, '关注清零') : null
      ),
      u.bio ? h('div', { class: 'xmf-hc-bio' }, u.bio) : null,
      h(
        'div',
        { class: 'xmf-hc-counts' },
        h('a', { href: url + '/following', target: '_blank', rel: 'noopener' }, h('b', null, fmtFull(u.followingCount)), ' 正在关注'),
        h('a', { href: url + '/verified_followers', target: '_blank', rel: 'noopener' }, h('b', null, fmtFull(u.followers)), ' 关注者')
      ),
      known,
      h('a', { class: 'xmf-hc-profile', href: url, target: '_blank', rel: 'noopener' }, '查看个人资料'),
    ];
  }
  function placeCard(anchor) {
    const a = anchor.getBoundingClientRect();
    const c = R.card;
    const w = c.offsetWidth;
    const ch = c.offsetHeight;
    let left = Math.max(8, Math.min(window.innerWidth - w - 8, a.left - 12));
    let top = a.bottom + 8;
    if (top + ch > window.innerHeight - 8) top = Math.max(8, a.top - ch - 8);
    c.style.left = left + 'px';
    c.style.top = top + 'px';
  }
  function showCard(anchor, u) {
    clearTimeout(HOVER.hideTimer);
    HOVER.uid = u.id;
    HOVER.anchor = anchor;
    loadProfile(u);
    R.card.replaceChildren(...cardFor(u).filter(Boolean));
    R.card.hidden = false;
    placeCard(anchor);
  }
  function hideCard(now) {
    clearTimeout(HOVER.timer);
    clearTimeout(HOVER.hideTimer);
    const go = () => {
      R.card.hidden = true;
      HOVER.uid = null;
    };
    if (now) go();
    else HOVER.hideTimer = setTimeout(go, 250);
  }
  R.card = h('div', { class: 'xmf-hcard', hidden: true });
  R.card.addEventListener('mouseenter', () => clearTimeout(HOVER.hideTimer));
  R.card.addEventListener('mouseleave', () => hideCard());
  root.append(R.card);
  R.list.addEventListener('mouseover', (e) => {
    const t = e.target.closest && e.target.closest('[data-uid]');
    if (!t || t.contains(e.relatedTarget)) return;
    const m = rowMeta.get(t.dataset.uid);
    if (!m) return;
    clearTimeout(HOVER.timer);
    clearTimeout(HOVER.hideTimer);
    if (HOVER.uid === m.u.id && !R.card.hidden) return;
    HOVER.timer = setTimeout(() => showCard(t, m.u), 400);
  });
  R.list.addEventListener('mouseout', (e) => {
    const t = e.target.closest && e.target.closest('[data-uid]');
    if (!t || t.contains(e.relatedTarget)) return;
    hideCard();
  });
  R.list.addEventListener('scroll', () => hideCard(true), { passive: true });

  function selectAll(on) {
    S.sel.clear();
    S.restoredSel.clear();
    if (on) (S.list || currentList()).forEach((u) => S.sel.add(u.id));
    render();
  }

  function selectCurrentPage() {
    S.sel.clear();
    S.restoredSel.clear();
    (S.shown || []).forEach((u) => S.sel.add(u.id));
    render();
  }

  async function ignore(u) {
    S.st.ignored[u.id] = {
      screen_name: u.screen_name || '',
      name: u.name || '',
      avatar: u.avatar || '',
      at: Date.now(),
    };
    S.sel.delete(u.id);
    S.restoredSel.delete(u.id);
    await save();
    setProg(`已忽略 @${u.screen_name}（可在「设置 → 已忽略」中恢复）`);
    render();
  }

  // ---------- 粉丝数分片缓存 ----------
  const COUNT_TTL = 7 * 24 * 3600e3;

  function applyCountCache(users) {
    const counts = S.counts || {};
    const now = Date.now();
    for (const id in counts) if (now - counts[id][1] > COUNT_TTL) delete counts[id];
    for (const u of users) {
      if (u.followers != null) counts[u.id] = [u.followers, now];
      else if (counts[u.id]) u.followers = counts[u.id][0];
    }
    S.counts = counts;
  }

  // ---------- 扫描 ----------
  const SC = { token: 0, t0: 0, timer: 0, count: 0, total: 0, note: '' };

  function fmtDur(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return s >= 60 ? `${Math.floor(s / 60)}分${String(s % 60).padStart(2, '0')}秒` : `${s}秒`;
  }

  function drawProgress() {
    if (!S.scanning) return;
    const { count, total, t0 } = SC;
    const el = Date.now() - t0;
    const pct = total ? Math.min(99, Math.floor((count / total) * 100)) : 0;
    R.pfill.style.width = total ? pct + '%' : '';
    R.pbar.classList.toggle('indet', !total);
    let txt = total ? `已读取 ${count} / ${total}（${pct}%）` : `已读取 ${count} 个`;
    txt += ` · 用时 ${fmtDur(el)}`;
    if (total && count > 20 && count < total) txt += ` · 预计还要 ${fmtDur((el / count) * (total - count))}`;
    R.ptext.textContent = txt;
    setFabProgress(total ? pct : null, count);
    if (SC.note) setProg(SC.note);
  }

  function onScanProgress(d) {
    SC.count = d.count || 0;
    if (d.total) SC.total = d.total;
    SC.note = d.note || '';
    drawProgress();
  }

  function setScanningUI(on) {
    S.scanning = on;
    R.scanBtn.hidden = on;
    R.stopBtn.hidden = !on;
    R.stopBtn.disabled = false;
    R.stopBtn.textContent = '停止扫描';
    R.pwrap.hidden = !on;
    if (R.autoBtn && !S.autoActive) R.autoBtn.disabled = on || S.bulk;
    root.classList.toggle('xmf-busy', on);
    updateRunMetricsUI();
    clearInterval(SC.timer);
    if (on) SC.timer = setInterval(drawProgress, 1000);
    else if (!S.bulk) setFabProgress(null, null);
  }

  async function startScan() {
    if (S.scanning || S.bulk) return { ok: false, error: '正在执行其他任务' };
    if (!viewerId) viewerId = getViewerId();
    if (!viewerId) {
      setProg('没识别到你的登录状态，请确认已登录 X 并刷新页面');
      return { ok: false, error: '没识别到你的登录状态，请确认已登录 X 并刷新页面' };
    }
    const handle = getMyHandle();
    const target = handle ? '/' + handle + '/following' : null;
    const onFollowingPage = target
      ? location.pathname.toLowerCase() === target.toLowerCase()
      : /^\/[^/]+\/following\/?$/i.test(location.pathname);
    const token = ++SC.token;
    const domTotal = handle ? readFollowingCount(handle) : 0;
    Object.assign(SC, { t0: Date.now(), count: 0, total: domTotal || S.st.lastCount || 0, note: '' });
    setScanningUI(true);
    setProg('正在读取关注列表…');
    drawProgress();
    const r = await callPage('scan', { viewerId, allowScroll: onFollowingPage, expectTotal: SC.total });
    if (token !== SC.token) return { ok: false, aborted: true };
    setScanningUI(false);
    if (r.needScroll) {
      if (!target) {
        const msg = '快速模式不可用（' + (r.fastErr || '未知原因') + '），请手动打开你的「正在关注」页面后再点扫描';
        setProg(msg);
        return { ok: false, error: msg };
      }
      sessionStorage.setItem('xmf_autoscan', '1');
      setProg('快速模式不可用（' + (r.fastErr || '未知原因') + '），正在打开关注页改用滚动读取…');
      setTimeout(() => (location.href = target), 800);
      return { ok: false, needScroll: true };
    }
    return await finishScan(r, Date.now() - SC.t0);
  }

  function readFollowingCount(handle) {
    const a = document.querySelector(`a[href="/${handle}/following" i]`);
    const m = a && a.textContent.replace(/[,\s]/g, '').match(/^(\d+)/);
    return m ? Number(m[1]) : 0;
  }

  async function finishScan(r, elapsed) {
    if (r.error) {
      setProg(r.error);
      return { ok: false, error: r.error };
    }
    if (r.total) SC.total = r.total;
    const users = r.users || [];
    if (!users.length) {
      const msg = r.aborted ? '已停止，还没读到数据' : '没抓到关注数据，刷新页面后再试';
      setProg(msg);
      return { ok: false, aborted: !!r.aborted, error: msg };
    }
    const mutualN = users.filter((u) => u.followedBy === true).length;
    if (users.length >= 20 && mutualN === 0) {
      const msg = '读取到的数据里看不出谁关注了你，X 接口可能有变动，本次结果未保存';
      setProg(msg);
      return { ok: false, error: msg };
    }
    const partial = !!r.aborted;
    const added = await applyScan(users, r.endReached && !partial, partial);
    const nfbN = users.filter((u) => u.followedBy === false).length;
    const modeTxt = r.mode === 'fast' ? '快速模式' : '滚动模式' + (r.fastErr ? '，快速模式不可用：' + r.fastErr : '');
    setProg(
      (partial ? `已停止，已保存读取到的 ${users.length} 个关注` : `扫描完成：关注 ${users.length}`) +
        `（互关 ${mutualN}，未回关 ${nfbN}），新发现 ${added} 个取关。用时 ${fmtDur(elapsed)}（${modeTxt}）` +
        (!partial && !r.endReached ? '。⚠ 可能未读到底，如数量偏差大请再扫一次' : '')
    );
    window.scrollTo(0, 0);
    if (added) setTab('unf');
    else render();
    return { ok: true, scanned: users.length, partial, aborted: partial };
  }

  function stopScan() {
    if (!S.scanning) return;
    R.stopBtn.disabled = true;
    R.stopBtn.textContent = '正在停止…';
    SC.note = '正在停止，马上保存已读取的部分…';
    setProg(SC.note);
    window.postMessage({ source: SRC_IN, type: 'stopScan' }, location.origin);
    const token = SC.token;
    setTimeout(() => {
      if (S.scanning && token === SC.token) {
        SC.token++;
        setScanningUI(false);
        setProg('已停止');
      }
    }, 3000);
  }

  async function applyScan(users, endReached, partial) {
    const st = (S.st = await load());
    const now = Date.now();
    applyCountCache(users);
    const cur = new Map(users.map((u) => [u.id, u]));
    let added = 0;

    for (const id of Object.keys(st.mutual)) {
      const u = cur.get(id);
      if (u && u.followedBy === false && !st.unfollowers[id]) {
        st.unfollowers[id] = { ...u, detectedAt: now };
        if (isReal(u)) recordBlacklist(st, u, 'auto');
        added++;
      }
    }
    for (const id of Object.keys(st.unfollowers)) {
      const u = cur.get(id);
      if (u) {
        if (u.followedBy) delete st.unfollowers[id];
        else st.unfollowers[id] = { ...st.unfollowers[id], ...u, detectedAt: st.unfollowers[id].detectedAt };
      } else if (endReached) delete st.unfollowers[id];
    }
    for (const u of users) if (u.followedBy) st.mutual[u.id] = 1;

    const fresh = users.filter((u) => u.followedBy === false);
    if (partial) {
      st.nonFollowback = st.nonFollowback.filter((u) => !cur.has(u.id)).concat(fresh);
    } else {
      st.nonFollowback = fresh;
      st.unknown = users.filter((u) => u.followedBy == null).length;
      st.scanCount = (st.scanCount || (st.lastScanAt ? 1 : 0)) + 1;
      st.lastScanAt = now;
      st.lastCount = users.length;
    }
    await save();
    await saveCounts();
    return added;
  }

  // ---------- 取关（含兜底熔断与历史日志） ----------
  function isRateLimitFailure(r) {
    if (!r || r.ok) return false;
    if (RATE_LIMIT_STATUSES.has(Number(r.status))) return true;
    return /(?:^|\D)(429|401|403)(?:\D|$)/.test(String(r.error || ''));
  }

  async function doUnfollow(u, opts = {}) {
    S.rowStatus[u.id] = { text: '取关中…' };
    render();
    let usedTabFallback = false;
    let r = await callPage('unfollow', { id: u.id });
    if (!r.ok && isRateLimitFailure(r)) {
      const code = Number(r.status) || '';
      const msg = `触发 X 限流或鉴权受限（HTTP ${code || r.error}），已停止继续取关`;
      S.rowStatus[u.id] = { text: msg, err: true };
      render();
      return { ok: false, rateLimited: true, usedTabFallback: false, status: Number(r.status) || 0, error: msg };
    }
    if (!r.ok && getSettings().tabFallback !== false) {
      usedTabFallback = true;
      S.rowStatus[u.id] = { text: `接口失败(${r.error})，改用页面方式…` };
      render();
      r = await chrome.runtime
        .sendMessage({ type: 'unfollowViaTab', id: u.id, screen_name: u.screen_name, origin: location.origin })
        .catch((e) => ({ ok: false, error: String(e) }));
    }
    if (r && r.ok) {
      const st = S.st;
      delete st.unfollowers[u.id];
      delete st.mutual[u.id];
      st.nonFollowback = st.nonFollowback.filter((x) => x.id !== u.id);
      st.lastCount = Math.max(0, st.lastCount - 1);
      const daily = getDaily(st);
      daily.count++;
      S.sel.delete(u.id);
      S.restoredSel.delete(u.id);
      delete S.rowStatus[u.id];
      if (!opts.skipSave) await save();
      await recordHistory(u, opts.source || 'single');
      render();
      return { ok: true, rateLimited: false, usedTabFallback };
    } else {
      const errMsg = (r && r.error) || '未知错误';
      S.rowStatus[u.id] = { text: '失败：' + errMsg, err: true };
      render();
      return { ok: false, rateLimited: false, usedTabFallback, error: errMsg };
    }
  }

  async function unfollowSingle(u) {
    if (S.bulk || S.autoActive) return;
    const choice = await showModal({
      title: '确认取消关注',
      desc: `确定取关 ${u.name || '@' + u.screen_name}（@${u.screen_name}）？取关后可在「历史」中随时回关。`,
      confirmText: '确认取关',
      confirmDanger: true,
    });
    if (choice !== 'confirm') return;
    const res = await doUnfollow(u, { source: 'single' });
    if (res && res.rateLimited) setProg(res.error || '触发 X 限流，已停止取关，请稍后再试');
  }

  async function cooldownWait(reason) {
    const cooldownMin = getSettings().cooldownMin;
    const end = Date.now() + cooldownMin * 60 * 1000;
    while (!S.stopBulk) {
      const rem = end - Date.now();
      if (rem <= 0) return true;
      setProg(`${reason}（剩余 ${fmtDur(rem)}，点暂停可保留队列）`);
      await sleep(Math.min(1000, rem));
    }
    return false;
  }

  async function runBulkUnfollow(list, opts = {}) {
    const autoMode = !!opts.autoMode;
    S.bulk = true;
    S.stopBulk = false;
    S.runMetrics = { roundOk: 0, ok: 0, fail: 0 };
    updateRunMetricsUI();
    R.bulkBtn.textContent = '暂停取关';
    R.bulkBtn.disabled = false;
    if (R.autoBtn && !S.autoActive) R.autoBtn.disabled = true;
    S.st.bulkQueue = { ids: list.map((u) => u.id), at: Date.now() };
    await save();
    let ok = 0;
    let fail = 0;
    let roundOk = 0;
    let consecFail = 0;
    let consecTabFallback = 0;
    let dailyHit = false;
    let rateLimited = false;
    let tabBreakerHit = false;
    let rateLimitMsg = '';
    const prefix = autoMode ? '自动清理 ' : '';
    const source = autoMode ? 'auto' : 'bulk';
    drawBulkProgress(0, list.length, `${prefix}准备取关 0/${list.length}`);

    for (let i = 0; i < list.length && !S.stopBulk; i++) {
      const cfg = getSettings();
      if (getDaily(S.st).count >= cfg.dailyLimit) {
        dailyHit = true;
        break;
      }
      drawBulkProgress(i, list.length, `${prefix}取关中 ${i + 1}/${list.length} · 成功 ${ok} · 失败 ${fail}`);
      setProg(`${prefix}取关中 ${i + 1}/${list.length}（成功 ${ok}，失败 ${fail}，今日 ${getDaily(S.st).count}/${cfg.dailyLimit}）`);
      const u = list[i];
      const unfRes = await doUnfollow(u, { skipSave: true, source });

      if (unfRes.usedTabFallback) consecTabFallback++;
      else consecTabFallback = 0;

      if (unfRes.ok) {
        ok++;
        roundOk++;
        consecFail = 0;
        S.runMetrics = { roundOk, ok, fail };
        updateRunMetricsUI();
        drawBulkProgress(i + 1, list.length, `${prefix}已处理 ${i + 1}/${list.length} · 成功 ${ok} · 失败 ${fail}`);
        if (autoMode && S.st.auto && S.st.auto.stats) S.st.auto.stats.ok = (S.st.auto.stats.ok || 0) + 1;
        if (S.st.bulkQueue && Array.isArray(S.st.bulkQueue.ids)) {
          S.st.bulkQueue.ids = S.st.bulkQueue.ids.filter((id) => id !== u.id);
        }
        await save(); // 合并为单次保存

        if (consecTabFallback >= TAB_FALLBACK_BREAKER && i < list.length - 1) {
          tabBreakerHit = true;
          setProg(`连续 ${TAB_FALLBACK_BREAKER} 次触发页面兜底，X 取关接口可能异常，已自动熔断暂停并保留剩余队列`);
          break;
        }
        const curCfg = getSettings();
        if (getDaily(S.st).count >= curCfg.dailyLimit) {
          dailyHit = true;
          break;
        }
        if (roundOk >= curCfg.roundLimit && i < list.length - 1 && !S.stopBulk) {
          const done = await cooldownWait(`${prefix}本轮 ${curCfg.roundLimit} 个完成，休息 ${curCfg.cooldownMin} 分钟后自动继续`);
          if (!done || S.stopBulk) break;
          roundOk = 0;
          S.runMetrics.roundOk = 0;
          updateRunMetricsUI();
          continue;
        }
      } else {
        fail++;
        consecFail++;
        S.runMetrics = { roundOk, ok, fail };
        updateRunMetricsUI();
        drawBulkProgress(i + 1, list.length, `${prefix}已处理 ${i + 1}/${list.length} · 成功 ${ok} · 失败 ${fail}`);
        if (autoMode && S.st.auto && S.st.auto.stats) S.st.auto.stats.fail = (S.st.auto.stats.fail || 0) + 1;
        await save();

        if (unfRes.rateLimited) {
          rateLimited = true;
          rateLimitMsg = unfRes.error || '触发 X 限流（HTTP 429/401/403），已停止取关，请稍后再试';
          setProg(rateLimitMsg);
          break;
        }
        if (consecTabFallback >= TAB_FALLBACK_BREAKER && i < list.length - 1) {
          tabBreakerHit = true;
          setProg(`连续 ${TAB_FALLBACK_BREAKER} 次触发页面兜底，X 取关接口可能异常，已自动熔断暂停并保留剩余队列`);
          break;
        }
        if (consecFail >= 3 && i < list.length - 1 && !S.stopBulk) {
          const curCfg = getSettings();
          const done = await cooldownWait(`${prefix}连续失败 3 次，可能被限流，休息 ${curCfg.cooldownMin} 分钟后自动继续`);
          if (!done || S.stopBulk) break;
          consecFail = 0;
          continue;
        }
      }
      if (i < list.length - 1 && !S.stopBulk) {
        const curCfg = getSettings();
        const delayMinMs = curCfg.delayMinSec * 1000;
        const delayMaxMs = curCfg.delayMaxSec * 1000;
        const end = Date.now() + delayMinMs + Math.random() * Math.max(0, delayMaxMs - delayMinMs);
        while (Date.now() < end && !S.stopBulk) await sleep(Math.min(500, end - Date.now()));
      }
    }

    const remain = S.st.bulkQueue && Array.isArray(S.st.bulkQueue.ids) ? S.st.bulkQueue.ids.length : 0;
    // 只要还有剩余项（无论是达日限、限流、熔断还是手动暂停），都保留队列供续跑；仅全部完成时清空
    if (remain === 0) {
      S.st.bulkQueue = null;
      S.restoredSel.clear();
    } else if (!autoMode) {
      S.restoredSel = new Set(S.st.bulkQueue.ids);
    }
    await save();
    S.bulk = false;
    R.bulkBtn.textContent = '取关选中';
    if (R.autoBtn && !S.autoActive) R.autoBtn.disabled = S.scanning;
    if (!S.scanning) {
      R.pwrap.hidden = true;
      setFabProgress(null, null);
    }
    updateRunMetricsUI();
    render();
    return { ok, fail, dailyHit, rateLimited, tabBreakerHit, rateLimitMsg, stopped: S.stopBulk, remain };
  }

  async function bulkUnfollow() {
    if (S.bulk) {
      if (S.autoActive) {
        await pauseAutoClean();
        return;
      }
      S.stopBulk = true;
      R.bulkBtn.textContent = '正在暂停…';
      return;
    }
    if (S.autoActive) return;
    let list = currentList().filter((u) => S.sel.has(u.id));
    if (!list.length && S.st.bulkQueue && Array.isArray(S.st.bulkQueue.ids) && S.st.bulkQueue.ids.length) {
      const byId = new Map();
      for (const u of Object.values(S.st.unfollowers || {})) if (u && u.id) byId.set(u.id, u);
      for (const u of S.st.nonFollowback || []) if (u && u.id && !byId.has(u.id)) byId.set(u.id, u);
      list = S.st.bulkQueue.ids.map((id) => byId.get(id)).filter((u) => u && !S.st.ignored[u.id] && !isWhitelisted(u));
    }
    if (!list.length) return setProg('先勾选要取关的账号');
    const cfg = getSettings();
    const daily = getDaily(S.st);
    if (daily.count >= cfg.dailyLimit) return setProg(`今日已达 ${cfg.dailyLimit} 上限`);

    const topPreview = [...list].sort((a, b) => (b.followers || 0) - (a.followers || 0)).slice(0, 5);
    const choice = await showModal({
      title: `确认批量取关（${list.length} 人）`,
      desc: '执行过程中可随时点击「暂停取关」并保留剩余队列。',
      kvs: [
        ['每轮 / 休息', `${cfg.roundLimit} 个 / ${cfg.cooldownMin} 分钟`],
        ['今日进度', `${daily.count} / ${cfg.dailyLimit} 个`],
        ['随机间隔', `${cfg.delayMinSec}–${cfg.delayMaxSec} 秒`],
        ['大V保护', cfg.bigV.enabled ? `≥${cfg.bigV.thresholdWan}万跳过` : '已关闭'],
      ],
      previewUsers: topPreview,
      previewTitle: '选中名单中粉丝最高的账号预览（可当场加白名单）',
      confirmText: '开始取关',
      confirmDanger: true,
    });
    if (choice !== 'confirm') return;

    // 过滤掉在预览弹窗里刚加入白名单的账号
    list = list.filter((u) => !isWhitelisted(u));
    if (!list.length) return setProg('所选账号均已加入白名单，无需清理');

    const res = await runBulkUnfollow(list, { autoMode: false });
    await saveLastReport({
      mode: 'bulk',
      status: res.rateLimited || res.tabBreakerHit ? 'stopped' : res.dailyHit ? 'daily_limit' : res.stopped ? 'stopped' : 'done',
      scanned: S.st.lastCount || 0,
      candidates: list.length,
      ok: res.ok,
      fail: res.fail,
      skippedWl: 0,
      skippedBigV: 0,
      remain: res.remain,
    });
    if (res.rateLimited) setProg(res.rateLimitMsg || `触发 X 限流，批量取关已暂停（成功 ${res.ok}，剩余 ${res.remain}）`);
    else if (res.tabBreakerHit) setProg(`兜底页面熔断暂停：成功 ${res.ok}，剩余 ${res.remain} 队列已保留`);
    else if (res.dailyHit) setProg(`今日 ${getSettings().dailyLimit} 上限已到，剩余 ${res.remain} 队列已保留`);
    else setProg(`批量取关${res.stopped ? '已暂停（剩余队列已保留）' : '完成'}：成功 ${res.ok}，失败 ${res.fail}`);
    render();
  }

  // ---------- 全自动清理模式（Auto Clean + 预览 + 暂停保留队列） ----------
  function setAutoUI(active, phaseText) {
    S.autoActive = active;
    if (R.autoBtn) {
      R.autoBtn.textContent = active ? '暂停' : '开始自动清理';
      R.autoBtn.classList.toggle('running', active);
      R.autoBtn.disabled = !active && (S.scanning || S.bulk);
    }
    if (R.autoState) {
      R.autoState.classList.toggle('active', active);
      R.autoState.textContent = active && phaseText ? phaseText : '';
    }
    if (R.scanBtn) R.scanBtn.disabled = active;
    if (R.bulkBtn) R.bulkBtn.disabled = active && !S.bulk;
    updateRunMetricsUI();
  }

  function buildAutoCandidates(st) {
    const seen = new Set();
    const list = [];
    let skippedWl = 0;
    let skippedBigV = 0;
    const consider = (u) => {
      if (!u || !u.id || seen.has(u.id)) return;
      seen.add(u.id);
      if (st.ignored && st.ignored[u.id]) return;
      const unfRef = st.unfollowers && st.unfollowers[u.id];
      if (accountState(u) !== 'real' || (unfRef && accountState(unfRef) !== 'real')) return;
      if (isWhitelisted(u)) {
        skippedWl++;
        return;
      }
      if (isBigV(u)) {
        skippedBigV++;
        return;
      }
      list.push(u);
    };
    for (const u of Object.values(st.unfollowers || {})) consider(u);
    for (const u of st.nonFollowback || []) {
      if (u && u.followedBy === false) consider(u);
    }
    return { list, skippedWl, skippedBigV };
  }

  function resolveAutoQueue(st, ids) {
    const byId = new Map();
    for (const u of Object.values(st.unfollowers || {})) if (u && u.id) byId.set(u.id, u);
    for (const u of st.nonFollowback || []) if (u && u.id && !byId.has(u.id)) byId.set(u.id, u);
    const seen = new Set();
    const list = [];
    let skippedWl = 0;
    let skippedBigV = 0;
    for (const id of ids || []) {
      if (seen.has(id)) continue;
      seen.add(id);
      const u = byId.get(id);
      if (!u) continue;
      if (st.ignored && st.ignored[u.id]) continue;
      const unfRef = st.unfollowers && st.unfollowers[u.id];
      if (accountState(u) !== 'real' || (unfRef && accountState(unfRef) !== 'real')) continue;
      if (isWhitelisted(u)) {
        skippedWl++;
        continue;
      }
      if (isBigV(u)) {
        skippedBigV++;
        continue;
      }
      list.push(u);
    }
    return { list, skippedWl, skippedBigV };
  }

  function formatAutoReport(stats, dailyHit) {
    const scanned = stats.scanned || 0;
    const candidates = stats.candidates || 0;
    const ok = stats.ok || 0;
    const skippedWl = stats.skippedWl || 0;
    const skippedBigV = stats.skippedBigV || 0;
    const remainDaily = stats.remainDaily || 0;
    const dailyLimit = getSettings().dailyLimit;
    if (dailyHit) {
      return `达今日 ${dailyLimit} 上限：成功 ${ok}，跳白名单 ${skippedWl}，跳大V ${skippedBigV}，剩余 ${remainDaily}（队列已保留，明日可续跑）。`;
    }
    return `自动清理完成：扫描 ${scanned}，候选 ${candidates}，成功 ${ok}，跳白名单 ${skippedWl}，跳大V ${skippedBigV}。`;
  }

  async function startAutoClean() {
    if (S.autoActive || S.scanning || S.bulk) return;
    const daily = getDaily(S.st);
    const cfg = getSettings();
    const queueIds = S.st.bulkQueue && Array.isArray(S.st.bulkQueue.ids) ? S.st.bulkQueue.ids : [];
    if (daily.count >= cfg.dailyLimit) {
      setProg(
        queueIds.length
          ? `今日已达 ${cfg.dailyLimit} 上限，队列还剩 ${queueIds.length} 个，明日打开面板点「开始自动清理」继续`
          : `今日已达 ${cfg.dailyLimit} 上限，明日再试`
      );
      return;
    }

    const risky = cfg.dailyLimit > 150 || cfg.delayMinSec < 3;
    if (queueIds.length) {
      const resolved = resolveAutoQueue(S.st, queueIds);
      if (resolved.list.length) {
        const topPreview = [...resolved.list].sort((a, b) => (b.followers || 0) - (a.followers || 0)).slice(0, 5);
        const choice = await showModal({
          title: `继续上次自动清理（剩余 ${resolved.list.length} 人）`,
          desc: '将从上次暂停位置继续执行，已自动排除白名单、大V与异常账号。',
          kvs: [
            ['每轮 / 休息', `${cfg.roundLimit} 个 / ${cfg.cooldownMin} 分钟`],
            ['今日进度', `${daily.count} / ${cfg.dailyLimit} 个`],
            ['随机间隔', `${cfg.delayMinSec}–${cfg.delayMaxSec} 秒`],
            ['大V保护', cfg.bigV.enabled ? `≥${cfg.bigV.thresholdWan}万跳过` : '已关闭'],
          ],
          previewUsers: topPreview,
          warn: risky ? '⚠ 当前风控参数较激进，建议保持日限 ≤150、间隔 ≥3 秒' : '',
          confirmText: '继续清理',
        });
        if (choice !== 'confirm') return;

        const finalResolved = resolveAutoQueue(S.st, queueIds);
        if (!finalResolved.list.length) {
          S.st.bulkQueue = null;
          await save();
          render();
          return setProg('剩余队列账号均已保护，无需清理');
        }
        const prevStats = (S.st.auto && S.st.auto.stats) || {};
        S.st.auto = {
          running: true,
          phase: AUTO_PHASES.RUN,
          startedAt: (S.st.auto && S.st.auto.startedAt) || Date.now(),
          lastDate: todayStr(),
          stats: {
            scanned: prevStats.scanned || S.st.lastCount || 0,
            candidates: prevStats.candidates || finalResolved.list.length,
            ok: prevStats.ok || 0,
            fail: prevStats.fail || 0,
            skippedWl: (prevStats.skippedWl || 0) + finalResolved.skippedWl,
            skippedBigV: (prevStats.skippedBigV || 0) + finalResolved.skippedBigV,
            remainDaily: 0,
          },
        };
        await save();
        await runAutoFlow({ resumeList: finalResolved.list });
        return;
      }
      S.st.bulkQueue = null;
      await save();
    }

    const estPicked = S.st.lastScanAt ? buildAutoCandidates(S.st) : null;
    const topPreview = estPicked ? [...estPicked.list].sort((a, b) => (b.followers || 0) - (a.followers || 0)).slice(0, 5) : [];
    const choice = await showModal({
      title: '开始全自动清理',
      desc:
        (estPicked ? `预计待清理约 ${estPicked.list.length} 人（将先重新扫描获取最新状态）。` : '将自动扫描关注列表，并清理未回关与真的取关账号。') +
        ' 过程中可随时点「暂停」保留队列。',
      kvs: [
        ['每轮 / 休息', `${cfg.roundLimit} 个 / ${cfg.cooldownMin} 分钟`],
        ['今日进度', `${daily.count} / ${cfg.dailyLimit} 个`],
        ['随机间隔', `${cfg.delayMinSec}–${cfg.delayMaxSec} 秒`],
        ['大V保护', cfg.bigV.enabled ? `≥${cfg.bigV.thresholdWan}万跳过` : '已关闭'],
      ],
      previewUsers: topPreview,
      previewTitle: '当前已知高粉丝待清理账号预览（可先加白名单保护）',
      warn: risky ? '⚠ 当前风控参数较激进，建议保持日限 ≤150、间隔 ≥3 秒' : '',
      confirmText: '开始自动清理',
    });
    if (choice !== 'confirm') return;

    S.st.auto = {
      running: true,
      phase: AUTO_PHASES.SCAN,
      startedAt: Date.now(),
      lastDate: todayStr(),
      stats: { scanned: 0, candidates: 0, ok: 0, fail: 0, skippedWl: 0, skippedBigV: 0, remainDaily: 0 },
    };
    await save();
    await runAutoFlow();
  }

  async function runAutoFlow(opts = {}) {
    if (S.autoActive) return;
    let list = opts.resumeList || null;

    if (!list) {
      setAutoUI(true, '阶段 1/3：自动扫描中…');
      S.st.auto.running = true;
      S.st.auto.phase = AUTO_PHASES.SCAN;
      S.st.auto.lastDate = todayStr();
      await save();

      const scanRes = await startScan();
      if (scanRes && scanRes.needScroll) {
        setAutoUI(false);
        return;
      }
      if (!S.autoActive) return;
      if (!scanRes || !scanRes.ok || scanRes.aborted) {
        S.st.auto.running = false;
        S.st.auto.phase = AUTO_PHASES.IDLE;
        await save();
        setAutoUI(false);
        return;
      }

      setAutoUI(true, '阶段 2/3：自动筛选候选中…');
      S.st.auto.phase = AUTO_PHASES.PICK;
      if (!S.st.auto.stats) S.st.auto.stats = { scanned: 0, candidates: 0, ok: 0, fail: 0, skippedWl: 0, skippedBigV: 0, remainDaily: 0 };
      S.st.auto.stats.scanned = scanRes.scanned || S.st.lastCount || 0;
      const picked = buildAutoCandidates(S.st);
      list = picked.list;
      S.st.auto.stats.candidates = list.length;
      S.st.auto.stats.skippedWl = picked.skippedWl;
      S.st.auto.stats.skippedBigV = picked.skippedBigV;
      await save();

      if (!list.length) {
        S.st.auto.running = false;
        S.st.auto.phase = AUTO_PHASES.DONE;
        S.st.bulkQueue = null;
        await saveLastReport({
          mode: 'auto',
          status: 'done',
          scanned: S.st.auto.stats.scanned,
          candidates: 0,
          ok: 0,
          fail: 0,
          skippedWl: S.st.auto.stats.skippedWl,
          skippedBigV: S.st.auto.stats.skippedBigV,
          remain: 0,
        });
        setAutoUI(false);
        setProg(formatAutoReport(S.st.auto.stats, false));
        render();
        return;
      }
    }

    setAutoUI(true, `阶段 3/3：自动批量取关（${list.length} 人）…`);
    S.st.auto.running = true;
    S.st.auto.phase = AUTO_PHASES.RUN;
    S.st.auto.lastDate = todayStr();
    await save();

    const bulkRes = await runBulkUnfollow(list, { autoMode: true });
    const stats = (S.st.auto && S.st.auto.stats) || {
      scanned: 0,
      candidates: list.length,
      ok: bulkRes.ok,
      fail: bulkRes.fail,
      skippedWl: 0,
      skippedBigV: 0,
      remainDaily: 0,
    };

    if (bulkRes.rateLimited || bulkRes.tabBreakerHit) {
      S.st.auto.running = bulkRes.remain > 0;
      S.st.auto.phase = AUTO_PHASES.IDLE;
      await saveLastReport({
        mode: 'auto',
        status: 'stopped',
        scanned: stats.scanned || 0,
        candidates: stats.candidates || 0,
        ok: stats.ok || 0,
        fail: stats.fail || 0,
        skippedWl: stats.skippedWl || 0,
        skippedBigV: stats.skippedBigV || 0,
        remain: bulkRes.remain || 0,
      });
      setAutoUI(false);
      setProg(
        bulkRes.tabBreakerHit
          ? `兜底页面熔断暂停（已成功 ${stats.ok || 0}，剩余 ${bulkRes.remain || 0} 队列已保留）`
          : `${bulkRes.rateLimitMsg || '触发 X 限流，自动清理已暂停'}（已成功 ${stats.ok || 0}，剩余 ${bulkRes.remain || 0}，请稍后再试）`
      );
      render();
      return;
    }

    if (bulkRes.stopped || !S.autoActive) {
      S.st.auto.running = bulkRes.remain > 0;
      S.st.auto.phase = AUTO_PHASES.IDLE;
      await saveLastReport({
        mode: 'auto',
        status: 'stopped',
        scanned: stats.scanned || 0,
        candidates: stats.candidates || 0,
        ok: stats.ok || 0,
        fail: stats.fail || 0,
        skippedWl: stats.skippedWl || 0,
        skippedBigV: stats.skippedBigV || 0,
        remain: bulkRes.remain || 0,
      });
      setAutoUI(false);
      setProg(
        `自动清理已暂停：成功 ${stats.ok || 0}，剩余 ${bulkRes.remain || 0}${bulkRes.remain > 0 ? '（队列已保留，随时可继续）' : ''}。`
      );
      render();
      return;
    }

    stats.remainDaily = bulkRes.dailyHit ? bulkRes.remain : 0;
    S.st.auto.phase = AUTO_PHASES.DONE;
    S.st.auto.lastDate = todayStr();
    if (bulkRes.dailyHit && bulkRes.remain > 0) {
      S.st.auto.running = true;
      await saveLastReport({
        mode: 'auto',
        status: 'daily_limit',
        scanned: stats.scanned || 0,
        candidates: stats.candidates || 0,
        ok: stats.ok || 0,
        fail: stats.fail || 0,
        skippedWl: stats.skippedWl || 0,
        skippedBigV: stats.skippedBigV || 0,
        remain: bulkRes.remain,
      });
      setAutoUI(false);
      setProg(formatAutoReport(stats, true));
    } else {
      S.st.auto.running = false;
      S.st.bulkQueue = null;
      await saveLastReport({
        mode: 'auto',
        status: 'done',
        scanned: stats.scanned || 0,
        candidates: stats.candidates || 0,
        ok: stats.ok || 0,
        fail: stats.fail || 0,
        skippedWl: stats.skippedWl || 0,
        skippedBigV: stats.skippedBigV || 0,
        remain: 0,
      });
      setAutoUI(false);
      setProg(formatAutoReport(stats, false));
    }
    render();
  }

  async function pauseAutoClean() {
    S.autoActive = false;
    if (S.scanning) stopScan();
    if (S.bulk) S.stopBulk = true;
    const stats = (S.st && S.st.auto && S.st.auto.stats) || {};
    const remain = (S.st && S.st.bulkQueue && Array.isArray(S.st.bulkQueue.ids) && S.st.bulkQueue.ids.length) || 0;
    if (S.st) {
      S.st.auto = {
        running: remain > 0,
        phase: AUTO_PHASES.IDLE,
        startedAt: (S.st.auto && S.st.auto.startedAt) || 0,
        lastDate: todayStr(),
        stats,
      };
      await saveLastReport({
        mode: 'auto',
        status: 'stopped',
        scanned: stats.scanned || 0,
        candidates: stats.candidates || 0,
        ok: stats.ok || 0,
        fail: stats.fail || 0,
        skippedWl: stats.skippedWl || 0,
        skippedBigV: stats.skippedBigV || 0,
        remain,
      });
    }
    setAutoUI(false);
    setProg(`自动清理已暂停：成功 ${stats.ok || 0}，剩余 ${remain}${remain > 0 ? '（队列已保留，随时可继续）' : ''}。`);
    render();
  }

  function exportCsv() {
    const list = currentList();
    if (!list.length) return setProg('当前列表为空');
    const STATE_TEXT = { real: '真的取关', restricted: '账号受限', cleared: '关注清零' };
    const rows = [['名称', '用户名', '主页', '粉丝数', '蓝V', '状态', '发现时间']].concat(
      list.map((u) => [
        u.name,
        '@' + u.screen_name,
        location.origin + '/' + u.screen_name,
        u.followers,
        u.blue ? '是' : '否',
        S.tab === 'unf' ? STATE_TEXT[accountState(u)] : '未回关',
        u.detectedAt ? fmtDate(u.detectedAt) : '',
      ])
    );
    const csv = '\uFEFF' + rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = h('a', {
      href: url,
      download: `x-${S.tab === 'unf' ? '取关了我' : '未回关'}-${fmtDate(Date.now()).slice(0, 10)}.csv`,
    });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---------- 启动 ----------
  async function init() {
    for (let i = 0; i < 40 && !(viewerId = getViewerId()); i++) await sleep(500);
    if (!viewerId) return;
    S.st = fixZeroCounts(await load());
    if (S.st.bulkQueue && Array.isArray(S.st.bulkQueue.ids) && S.st.bulkQueue.ids.length) {
      if (!(S.st.auto && S.st.auto.running)) {
        S.restoredSel = new Set(S.st.bulkQueue.ids);
        for (const id of S.st.bulkQueue.ids) S.sel.add(id);
      }
    }

    const setEnabled = (on, openPanel) => {
      if (on) {
        if (!root.isConnected) {
          document.body.append(root);
          applyTheme();
          chrome.storage.local.get('xmf_dock_y').then(({ xmf_dock_y }) =>
            placeDock(typeof xmf_dock_y === 'number' ? xmf_dock_y * window.innerHeight : null)
          );
          updateBadge();
        }
        if (openPanel) togglePanel(true);
      } else {
        if (S.autoActive) pauseAutoClean();
        else {
          if (S.scanning) stopScan();
          if (S.bulk) S.stopBulk = true;
        }
        togglePanel(false);
        root.remove();
      }
    };
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.xmf_enabled) setEnabled(!!changes.xmf_enabled.newValue, true);
    });
    const { xmf_enabled } = await chrome.storage.local.get('xmf_enabled');
    setEnabled(!!xmf_enabled, false);
    if (!xmf_enabled) return;

    if (sessionStorage.getItem('xmf_autoscan')) {
      sessionStorage.removeItem('xmf_autoscan');
      togglePanel(true);
      setProg('等待关注列表加载…');
      await waitFor('[data-testid="UserCell"]', 15000);
      await sleep(1000);
      if (S.st.auto && S.st.auto.running && S.st.auto.phase === AUTO_PHASES.SCAN) {
        runAutoFlow();
      } else {
        startScan();
      }
    }
  }
  init();
})();
