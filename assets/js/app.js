/* ==========================================================================
 * app.js —— 看板主逻辑
 * 板块之间彼此独立：任一板块取数失败只影响自己，不会拖垮整页
 * ========================================================================== */

(function () {
  const CFG = window.DASH_CONFIG;
  const DS = window.DataSource;
  const C = window.Charts;

  /* ---------------- 全局状态 ---------------- */
  const state = {
    sectorType: CFG.sectorTypes[0],
    flowDir: 1,        // 1 流入榜 / 0 流出榜
    changeDir: 1,      // 1 涨幅榜 / 0 跌幅榜
    newsIds: {},
    lastSuccess: null,
    loading: false,
    timer: null,
    newsTimer: null,
    countdown: 0,
    auto: true,
    trendsCache: {},
    quoteMap: {},        // 最近一次指数行情，详情面板复用
    prevQuotes: {}       // 上一次价格，用于变动闪烁
  };

  const $ = (sel) => document.querySelector(sel);

  /* ==========================================================================
   * 工具
   * ========================================================================== */
  async function safe(promise, fallback) {
    try { return await promise; } catch (e) { return fallback; }
  }

  function panelError(el, msg) {
    if (el) el.innerHTML = '<div class="empty error">' + C.escapeHtml(msg || '数据获取失败') + '</div>';
  }

  function nowStr() {
    const d = new Date();
    return d.toLocaleTimeString('zh-CN', { hour12: false });
  }

  /** 取指定时区的 时/分/星期 */
  function tzParts(tz) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour12: false, weekday: 'short', hour: '2-digit', minute: '2-digit'
    }).formatToParts(new Date());
    const get = (t) => (parts.find((p) => p.type === t) || {}).value;
    return {
      weekday: get('weekday'),
      hour: parseInt(get('hour'), 10) % 24,
      minute: parseInt(get('minute'), 10)
    };
  }

  function localTime(tz) {
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        timeZone: tz, hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit'
      }).format(new Date());
    } catch (e) { return '--:--:--'; }
  }

  /** 判断市场状态：trading / break / closed，以及 23/5 市场的 pre / post / night */
  function marketState(group) {
    const p = tzParts(group.tz);
    if (p.weekday === 'Sat' || p.weekday === 'Sun') return 'closed';
    const mins = p.hour * 60 + p.minute;
    // 支持跨午夜的时段表（如纳斯达克隔夜 21:00–04:00）
    if (group.states && group.states.length) {
      for (let i = 0; i < group.states.length; i++) {
        const s = group.states[i];
        const a = s.f[0] * 60 + s.f[1];
        const b = s.t[0] * 60 + s.t[1];
        const inRange = a <= b ? (mins >= a && mins < b) : (mins >= a || mins < b);
        if (inRange) return s.s;
      }
      return 'closed';
    }
    const segs = [];
    for (let i = 0; i < group.session.length; i += 2) {
      segs.push([group.session[i][0] * 60 + group.session[i][1],
                 group.session[i + 1][0] * 60 + group.session[i + 1][1]]);
    }
    for (let i = 0; i < segs.length; i++) {
      if (mins >= segs[i][0] && mins < segs[i][1]) return 'trading';
      // 午休：上一段已结束、下一段还没开始
      if (i < segs.length - 1 && mins >= segs[i][1] && mins < segs[i + 1][0]) return 'break';
    }
    return 'closed';
  }

  const STATE_TEXT = {
    trading: '交易中', break: '午休', closed: '休市',
    pre: '盘前', post: '盘后', night: '夜盘'
  };

  /* ==========================================================================
   * 板块一：全球指数
   * ========================================================================== */
  async function renderIndices() {
    const box = $('#indices-container');
    const allItems = [];
    CFG.indexGroups.forEach((g) => { allItems.push.apply(allItems, g.core.concat(g.extra)); });

    // core / extra 分两批请求，避免个别无效代码拖垮整批
    const coreItems = [];
    const extraItems = [];
    CFG.indexGroups.forEach((g) => {
      const mark = (list) => list.map((i) => (g.preferTx ? Object.assign({ preferTx: true }, i) : i));
      coreItems.push.apply(coreItems, mark(g.core));
      extraItems.push.apply(extraItems, mark(g.extra));
    });

    const results = await Promise.all([
      safe(DS.fetchQuotes(coreItems), { data: [], source: 'none' }),
      safe(DS.fetchQuotes(extraItems), { data: [], source: 'none' })
    ]);

    const map = {};
    results.forEach((r) => {
      (r.data || []).forEach((q) => {
        // 优先用 "市场.代码"（与 config 的 secid 一致），同时保留纯代码作为兜底
        if (q.secid) map[q.secid] = q;
        if (q.code && !map[q.code]) map[q.code] = q;
      });
    });

    if (!Object.keys(map).length) {
      panelError(box, '行情接口暂不可用，请检查网络后点击右上角刷新');
      return;
    }
    state.lastSuccess = Date.now();
    state.quoteMap = map;          // 详情面板直接复用，省一次请求

    box.innerHTML = CFG.indexGroups.map((g) => {
      const st = marketState(g);
      const rows = g.core.concat(g.extra).map((item) => {
        const q = map[item.secid] || map[item.secid.split('.')[1]];
        // 取不到就显式占位，避免整组空白让人以为是看板坏了
        if (!q) {
          return '' +
            '<div class="quote-item na">' +
              '<div class="quote-main">' +
                '<div class="quote-name">' + C.escapeHtml(item.name) + '</div>' +
                '<div class="quote-price flat">--</div>' +
                '<div class="quote-chg flat"><span class="na-tag">暂缺</span></div>' +
              '</div>' +
            '</div>';
        }
        const d = C.dir(q.pct);
        // 数值变动时闪一下，5 秒刷新下能一眼看出哪些数字刚变过
        const prev = state.prevQuotes[item.secid];
        let flash = '';
        if (prev !== undefined && q.price !== null && prev !== q.price) {
          flash = q.price > prev ? ' flash-up' : ' flash-down';
        }
        if (q.price !== null) state.prevQuotes[item.secid] = q.price;
        return '' +
          '<div class="quote-item ' + d + flash + '" data-secid="' + item.secid + '">' +
            '<div class="quote-main">' +
              '<div class="quote-name">' + C.escapeHtml(item.name || q.name) +
                (q.stale ? '<span class="stale-tag">延迟</span>' : '') + '</div>' +
              '<div class="quote-price ' + d + '">' + C.fmtNum(q.price) + '</div>' +
              '<div class="quote-chg ' + d + '">' +
                '<span>' + C.fmtNum(q.change) + '</span>' +
                '<span class="pct">' + C.fmtPct(q.pct) + '</span>' +
              '</div>' +
            '</div>' +
            '<div class="quote-spark" data-secid="' + item.secid + '"></div>' +
          '</div>';
      }).join('');

      // 盘前 / 盘后 / 夜盘：免费行情不覆盖这些时段，明确说明数值是最近收盘
      const ext = (g.extendNote && (st === 'pre' || st === 'post' || st === 'night'))
        ? '<div class="group-note">' + C.escapeHtml(g.extendNote) + '</div>' : '';

      return '' +
        '<div class="index-group">' +
          '<div class="group-head">' +
            '<span class="group-title">' + g.flag + ' ' + C.escapeHtml(g.title) + '</span>' +
            '<span class="group-meta">' +
              '<span class="dot ' + st + '"></span>' + STATE_TEXT[st] +
              '<span class="group-time">' + localTime(g.tz) + '</span>' +
            '</span>' +
          '</div>' +
          ext +
          '<div class="group-body">' + (rows || '<div class="empty">暂无数据</div>') + '</div>' +
        '</div>';
    }).join('');

    if (window.__restoreLayout) window.__restoreLayout();
    renderSparklines();
  }

  /** 指数卡片里的迷你走势：A股用分时，其他市场（休市/海外）用日K收盘价 */
  async function renderSparklines() {
    const nodes = Array.prototype.slice.call(document.querySelectorAll('.quote-spark[data-secid]'));
    await Promise.all(nodes.map(async (node) => {
      const secid = node.getAttribute('data-secid');
      const isA = /^[01]\./.test(secid);
      const cacheKey = 'kl_' + secid;
      const cached = state.trendsCache[secid] || state.trendsCache[cacheKey];
      let pts = cached && (Date.now() - cached.ts < 60000) ? cached.pts : null;
      if (!pts) {
        if (isA) {
          const q = state.quoteMap ? state.quoteMap[secid] : null;
          const t = await safe(DS.fetchTrends(secid, q ? q.prevClose : null), null);
          if (t && t.points && t.points.length) {
            pts = t.points;
            state.trendsCache[secid] = { ts: Date.now(), pts: pts };
          }
        } else {
          // 海外/港股：拉 60 根日K收盘价画缩略走势
          const kl = await safe(DS.fetchKline(secid, 101, 60), null);
          if (kl && kl.length) {
            pts = kl.map((k) => ({ value: k.close }));
            state.trendsCache[cacheKey] = { ts: Date.now(), pts: pts };
          }
        }
      }
      if (pts && pts.length) C.sparkline(node, pts);
    }));
  }

  /* ==========================================================================
   * 板块二 / 三：板块资金流 & 涨跌幅（横向柱状图）
   * ========================================================================== */
  /** 在线数据取不到时用示例数据兜底，界面会明确标注 */
  function pickRank(online, kind, po) {
    if (online && online.length) return { data: online, demo: false };
    if (CFG.demo && CFG.demo.enabled) return { data: DS.demoRank(kind, po), demo: true };
    return { data: null, demo: false };
  }

  function renderRankChart(chartSel, subSel, picked, toRow) {
    if (!picked.data) {
      panelError($(chartSel), '数据暂不可用：接口被限制或网络不通');
      const el = $(subSel);
      el.textContent = '失败';
      el.className = 'panel-sub demo';
      return;
    }
    C.hBar($(chartSel), picked.data.map(toRow), { mode: 'center' });
    const el = $(subSel);
    const first = picked.data[0];
    if (first && first.stale) {
      const t = new Date(first.cachedAt || Date.now()).toTimeString().slice(0, 5);
      el.textContent = '延迟 · ' + t + ' 数据';
      el.className = 'panel-sub demo';
    } else {
      el.textContent = (picked.demo ? '示例数据 · ' : '') + '更新于 ' + nowStr();
      el.className = picked.demo ? 'panel-sub demo' : 'panel-sub';
    }
  }

  async function renderRanks(force) {
    // 板块榜单不需要 5 秒一刷，12 秒一次足够；自动刷新轮询时跳过，手动切换 tab 时强制拉取
    if (!force && state.lastRankAt && Date.now() - state.lastRankAt < 12000) return;
    state.lastRankAt = Date.now();
    const type = state.sectorType;
    const flowCfg = CFG.ranks.flow;
    const chgCfg = CFG.ranks.change;
    const flowPo = state.flowDir ? 1 : 0;
    const chgPo = state.changeDir ? 1 : 0;

    const [flowRaw, chgRaw] = await Promise.all([
      safe(DS.fetchRank(type.fs, flowCfg.fid, flowPo, flowCfg.limit, flowCfg.fields), null),
      safe(DS.fetchRank(type.fs, chgCfg.fid, chgPo, chgCfg.limit, chgCfg.fields), null)
    ]);

    // 资金流
    renderRankChart('#flow-chart', '#flow-updated', pickRank(flowRaw, 'flow', flowPo), (r) => ({
      label: r.name,
      value: r.netFlow,
      text: C.fmtMoney(r.netFlow),
      sub: r.leader ? ('领涨 ' + r.leader) : ''
    }));

    // 涨跌幅
    renderRankChart('#change-chart', '#change-updated', pickRank(chgRaw, 'change', chgPo), (r) => ({
      label: r.name,
      value: r.pct,
      text: C.fmtPct(r.pct),
      sub: (r.netFlow !== null && r.netFlow !== undefined) ? C.fmtMoney(r.netFlow) : ''
    }));
  }

  /* ==========================================================================
   * 板块四：财经快讯
   * ========================================================================== */
  async function renderNews() {
    const list = await safe(DS.fetchNews(CFG.news.limit), null);
    const box = $('#news-list');
    if (!list || !list.length) {
      if (!box.children.length) panelError(box, '快讯暂不可用');
      return;
    }

    const isFirst = !Object.keys(state.newsIds).length;
    const html = list.map((n) => {
      const isNew = !isFirst && !state.newsIds[n.id];
      const important = CFG.news.keywords.some((k) => n.text.indexOf(k) > -1);
      const tags = (n.tags || []).slice(0, 2)
        .map((t) => '<span class="tag">' + C.escapeHtml(t) + '</span>').join('');
      const time = (n.time || '').slice(11, 16) || '--:--';
      return '' +
        '<li class="news-item' + (isNew ? ' is-new' : '') + (important ? ' important' : '') + '">' +
          '<span class="news-time">' + C.escapeHtml(time) + '</span>' +
          '<div class="news-body">' +
            '<p>' + (important ? '<span class="badge">重要</span>' : '') +
              C.escapeHtml(n.text) + '</p>' +
            '<div class="news-meta">' + tags +
              (n.url ? '<a href="' + C.escapeHtml(n.url) + '" target="_blank" rel="noopener">原文</a>' : '') +
            '</div>' +
          '</div>' +
        '</li>';
    }).join('');

    box.innerHTML = html;
    list.forEach((n) => { state.newsIds[n.id] = true; });
    $('#news-updated').textContent = '更新于 ' + nowStr();
  }

  /* ==========================================================================
   * 板块五：自选股
   * ========================================================================== */
  function getWatchlist() {
    try {
      const raw = localStorage.getItem(CFG.watchlist.storageKey);
      if (raw) return JSON.parse(raw);
    } catch (e) { /* 忽略 */ }
    return CFG.watchlist.defaults.slice();
  }

  function saveWatchlist(list) {
    try { localStorage.setItem(CFG.watchlist.storageKey, JSON.stringify(list)); } catch (e) { /* 忽略 */ }
  }

  function getPinned() {
    try { return JSON.parse(localStorage.getItem('watch-pinned') || '[]'); } catch (e) { return []; }
  }
  function savePinned(arr) {
    try { localStorage.setItem('watch-pinned', JSON.stringify(arr)); } catch (e) {}
  }

  /** 600519 -> 1.600519；000001 -> 0.000001；00700 -> 116.00700；AAPL -> 105.AAPL */
  function guessSecid(input) {
    const s = String(input || '').trim().toUpperCase();
    if (s.indexOf('.') > -1) return s;
    if (/^\d{6}$/.test(s)) {
      if (/^6/.test(s)) return '1.' + s;
      if (/^[03]/.test(s)) return '0.' + s;
      if (/^[48]/.test(s)) return '0.' + s;
      return '0.' + s;
    }
    if (/^\d{5}$/.test(s)) return '116.' + s;      // 港股
    if (/^[A-Z.]{1,8}$/.test(s)) return '105.' + s; // 美股
    return null;
  }

  /* 暴露给 drag-layout.js：拖拽后保存新顺序 */
  window.__saveWatchOrder = function (order) {
    // 保留 list 里所有项，按 order 重排（pinned 标记不变）
    const cur = getWatchlist();
    const set = {};
    order.forEach((s) => { set[s] = true; });
    // order 里有的按 order 排，order 里没有的（新加的）追加到末尾
    const merged = order.slice();
    cur.forEach((s) => { if (!set[s]) merged.push(s); });
    saveWatchlist(merged);
  };

  async function renderWatchlist() {
    const list = getWatchlist();
    const box = $('#watch-list');
    if (!list.length) {
      box.innerHTML = '<div class="empty">还没有自选，输入代码添加</div>';
      return;
    }
    const items = list.map((secid) => ({ secid: secid, name: secid.split('.')[1] }));
    const res = await safe(DS.fetchQuotes(items), { data: [] });
    const map = {};
    (res.data || []).forEach((q) => {
      if (q.secid) map[q.secid] = q;
      if (q.code && !map[q.code]) map[q.code] = q;
    });

    const pinned = getPinned();
    // 置顶项排前面，其余保持原顺序
    const ordered = list.slice().sort((a, b) => {
      const pa = pinned.indexOf(a) >= 0 ? 0 : 1;
      const pb = pinned.indexOf(b) >= 0 ? 0 : 1;
      return pa - pb;
    });
    box.innerHTML = ordered.map((secid) => {
      const code = secid.split('.')[1];
      const q = map[secid] || map[code];
      const d = q ? C.dir(q.pct) : 'flat';
      const isPin = pinned.indexOf(secid) >= 0;
      return '' +
        '<div class="watch-row' + (isPin ? ' pinned' : '') + '" data-secid="' + C.escapeHtml(secid) + '" title="点击查看 K 线 / 分时">' +
          '<span class="watch-grip" title="拖动排序">⋮⋮</span>' +
          '<div class="watch-name">' +
            '<span class="wn">' + C.escapeHtml(q ? q.name : code) + '</span>' +
            '<span class="wc">' + C.escapeHtml(code) + '</span>' +
          '</div>' +
          '<div class="watch-spark" data-secid="' + C.escapeHtml(secid) + '"></div>' +
          '<div class="watch-price ' + d + '">' + (q ? C.fmtNum(q.price) : '--') + '</div>' +
          '<div class="watch-pct ' + d + '">' + (q ? C.fmtPct(q.pct) : '--') + '</div>' +
          '<button class="watch-pin' + (isPin ? ' on' : '') + '" data-secid="' + C.escapeHtml(secid) + '" title="置顶/取消置顶">' + (isPin ? '📌' : '📌') + '</button>' +
          '<button class="watch-del" data-secid="' + C.escapeHtml(secid) + '" title="删除">×</button>' +
        '</div>';
    }).join('');

    Array.prototype.forEach.call(box.querySelectorAll('.watch-del'), (btn) => {
      btn.onclick = function (e) {
        e.stopPropagation();
        const secid = btn.getAttribute('data-secid');
        saveWatchlist(getWatchlist().filter((s) => s !== secid));
        renderWatchlist();
      };
    });
    Array.prototype.forEach.call(box.querySelectorAll('.watch-pin'), (btn) => {
      btn.onclick = function (e) {
        e.stopPropagation();
        const secid = btn.getAttribute('data-secid');
        const cur = getPinned();
        const i = cur.indexOf(secid);
        if (i >= 0) cur.splice(i, 1); else cur.push(secid);
        savePinned(cur);
        renderWatchlist();
      };
    });
    renderWatchSparks();
  }

  /** 自选股迷你走势：A股分时，其他用日K */
  async function renderWatchSparks() {
    const nodes = Array.prototype.slice.call(document.querySelectorAll('.watch-spark[data-secid]'));
    await Promise.all(nodes.map(async (node) => {
      const secid = node.getAttribute('data-secid');
      const isA = /^[01]\./.test(secid);
      const cacheKey = 'kl_' + secid;
      const cached = state.trendsCache[secid] || state.trendsCache[cacheKey];
      let pts = cached && (Date.now() - cached.ts < 60000) ? cached.pts : null;
      if (!pts) {
        if (isA) {
          const q = state.quoteMap ? state.quoteMap[secid] : null;
          const t = await safe(DS.fetchTrends(secid, q ? q.prevClose : null), null);
          if (t && t.points && t.points.length) {
            pts = t.points;
            state.trendsCache[secid] = { ts: Date.now(), pts: pts };
          }
        } else {
          const kl = await safe(DS.fetchKline(secid, 101, 60), null);
          if (kl && kl.length) {
            pts = kl.map((k) => ({ value: k.close }));
            state.trendsCache[cacheKey] = { ts: Date.now(), pts: pts };
          }
        }
      }
      if (pts && pts.length) C.sparkline(node, pts);
    }));
  }

  /* ==========================================================================
   * 详情面板：K 线 / 分时 / 成交量 / 资金流 / 关键数据
   * ========================================================================== */
  const detail = {
    secid: null, name: null, period: 'trend', busy: false, lastChartAt: 0,
    lastInteractAt: 0   // 用户最后一次缩放/拖动的时刻，用于避让自动刷新
  };

  function periodById(id) {
    return CFG.periods.filter((p) => p.id === id)[0] || CFG.periods[1];
  }

  function buildPeriodTabs() {
    const box = $('#d-period');
    if (!box) return;
    box.innerHTML = CFG.periods.map((p) =>
      '<button data-period="' + C.escapeHtml(p.id) + '"' +
      (p.id === detail.period ? ' class="active"' : '') + '>' + C.escapeHtml(p.name) + '</button>').join('');
  }

  function openDetail(secid, name) {
    detail.secid = secid;
    detail.name = name || secid;
    detail.period = 'trend';
    detail.view = null;
    $('#d-name').textContent = detail.name;
    $('#d-code').textContent = secid;
    $('#detail').hidden = false;
    detail.lastChartAt = 0;
    detail.lastInteractAt = 0;
    detail.pending = null;
    detail.renderedKey = null;
    buildPeriodTabs();
    bindDetailInteract();
    loadDetail();
  }

  /**
   * 记录用户在图上的缩放 / 拖动动作。
   * 自动刷新据此避让：正在看盘时不重绘，避免刚放大就被刷回原样。
   */
  function bindDetailInteract() {
    const box = $('#d-chart');
    if (!box || box.__dashInteract) return;
    box.__dashInteract = true;
    ['wheel', 'pointerdown', 'mousedown', 'touchstart'].forEach((ev) => {
      box.addEventListener(ev, () => { detail.lastInteractAt = Date.now(); }, { passive: true, capture: true });
    });
  }

  function closeDetail() {
    const el = $('#detail');
    if (el) el.hidden = true;
    detail.secid = null;
  }

  /** 右侧关键数据 */
  function renderStats(q) {
    const box = $('#d-stats');
    if (!box) return;
    if (!q) { box.innerHTML = '<div class="empty">暂无数据</div>'; return; }

    const group = (title, rows) =>
      '<div class="stat-group"><h4>' + title + '</h4><div class="stat-grid">' +
      rows.map((r) => '<span>' + r[0] + '</span><b class="' + (r[2] || '') + '">' + r[1] + '</b>').join('') +
      '</div></div>';

    const d = C.dir(q.pct);
    const pctOrNull = (v) => (v === null || v === undefined) ? '--' : C.fmtNum(v) + '%';
    const numOrNull = (v) => (v === null || v === undefined) ? '--' : C.fmtNum(v);

    box.innerHTML =
      group('价格', [
        ['最新', C.fmtNum(q.price), d],
        ['涨跌', C.fmtNum(q.change), d],
        ['涨跌幅', C.fmtPct(q.pct), d],
        ['今开', C.fmtNum(q.open)],
        ['昨收', C.fmtNum(q.prevClose)],
        ['最高', C.fmtNum(q.high), 'up'],
        ['最低', C.fmtNum(q.low), 'down'],
        ['振幅', pctOrNull(q.amplitude)],
        ['换手率', pctOrNull(q.turnover)],
        ['量比', numOrNull(q.volumeRatio)]
      ]) +
      group('成交', [
        ['成交量', C.fmtAmt(q.volume)],
        ['成交额', C.fmtAmt(q.amount)]
      ]) +
      group('资金流向', [
        ['主力净流入', C.fmtMoney(q.netFlow), C.dir(q.netFlow)],
        ['净占比', q.flowPct === null || q.flowPct === undefined ? '--' : C.fmtPct(q.flowPct), C.dir(q.flowPct)],
        ['超大单', C.fmtMoney(q.superFlow), C.dir(q.superFlow)],
        ['大单', C.fmtMoney(q.bigFlow), C.dir(q.bigFlow)],
        ['中单', C.fmtMoney(q.midFlow), C.dir(q.midFlow)],
        ['小单', C.fmtMoney(q.smallFlow), C.dir(q.smallFlow)]
      ]);
  }

  function updateDetailHead(q) {
    if (!q) return;
    const d = C.dir(q.pct);
    const priceEl = $('#d-price');
    if (priceEl) {
      priceEl.textContent = C.fmtNum(q.price);
      priceEl.className = 'dh-price ' + d;
    }
    const chgEl = $('#d-chg');
    if (chgEl) {
      chgEl.innerHTML = '<span class="' + d + '">' + C.fmtNum(q.change) + '</span>' +
        '<span class="' + d + '">' + C.fmtPct(q.pct) + '</span>';
    }
  }

  /**
   * 加载详情图表。
   * silent=true 时不动 DOM 结构、不显示“加载中”占位，直接把新数据交给图表原地重绘，
   * 这样缩放/平移状态不会被清掉，画面也不会闪一下变空白。
   */
  async function loadDetail(opts) {
    if (!detail.secid) return;
    // 上一次还没回来（东财超时那几秒）：记下这次请求，等它结束后补一次，
    // 否则切了周期却被丢弃，图上会一直停在旧周期的内容
    if (detail.busy) { detail.pending = opts || {}; return; }

    const key = detail.secid + '|' + detail.period;
    const p = periodById(detail.period) || { klt: 101 };
    // 同一张图重绘时不铺“加载中”占位，避免闪白
    const silent = !!(opts && opts.silent) && detail.renderedKey === key;

    detail.busy = true;
    const box = $('#d-chart');
    try {
      // 头部与关键数据
      const res = await safe(DS.fetchQuotes([{ secid: detail.secid, name: detail.name }]), null);
      const q = res && res.data ? res.data[0] : null;
      if (q && q.name) {
        detail.name = q.name;
        $('#d-name').textContent = q.name;
      }
      updateDetailHead(q);
      renderStats(q);

      if (p.klt === 0) {
        if (box && !silent) box.innerHTML = '<div class="empty">加载分时…</div>';
        const t = await safe(DS.fetchTrends(detail.secid, q ? q.prevClose : null), null);
        if (t && t.points && t.points.length) C.intraday(box, t.points, t.preClose);
        else if (!silent) panelError(box, '分时数据暂不可用（东财 / 腾讯均无法访问）');
      } else {
        if (box && !silent) box.innerHTML = '<div class="empty">加载 K 线…</div>';
        const [kl, fl] = await Promise.all([
          safe(DS.fetchKline(detail.secid, p.klt, CFG.klineLimit), []),
          safe(DS.fetchFlow(detail.secid, p.klt, CFG.klineLimit), [])
        ]);
        if (kl && kl.length) {
          detail.view = C.candlestick(box, kl, { flows: fl || [], ma: CFG.klineMa, view: detail.view });
          detail.renderedKey = key;
        } else if (!silent) panelError(box, 'K 线数据暂不可用（东财 / 腾讯历史行情均无法访问）');
      }
      if (p.klt === 0) detail.renderedKey = key;
    } catch (e) {
      if (window.console) console.warn('[detail]', e);
    } finally {
      // 无论成功失败都要解锁，否则 busy 卡住后详情再也不会刷新
      detail.busy = false;
      detail.lastChartAt = Date.now();
    }

    const pend = detail.pending;
    detail.pending = null;
    if (pend) loadDetail(pend);
  }

  /**
   * 详情图表自动重绘间隔。
   * 日 / 周 / 月 K 是慢变量，一天才多一根，5 秒一刷纯属打断看盘：
   * 打开时取一次新数据，之后只在「你 3 分钟没动过图」时静默补一次，
   * 保证看着的不是几小时前的旧柱子，也不会在缩放/拖动时突然重画。
   */
  function chartGap() {
    const p = periodById(detail.period);
    const klt = p ? p.klt : 101;
    if (klt === 0) return 3000;        // 分时：3 秒
    if (klt < 100) return 60000;       // 5/15/30/60 分钟 K：60 秒
    return 180000;                     // 日 / 周 / 月 K：3 分钟静默补一次
  }

  /** 用户刚刚动过图，就再多等一会儿，别打断 */
  function interactGuard() {
    const p = periodById(detail.period);
    const klt = p ? p.klt : 101;
    if (klt === 0) return 8000;
    if (klt < 100) return 60000;
    return 180000;                     // 日 / 周 / 月 K：手离开 3 分钟后才允许补一次
  }

  /* ==========================================================================
   * 顶栏：时钟 / 数据源状态 / 刷新调度
   * ========================================================================== */
  function renderTopbar() {
    const chips = CFG.indexGroups.map((g) => {
      const st = marketState(g);
      return '<span class="chip"><span class="dot ' + st + '"></span>' +
        C.escapeHtml(g.title) + '<b>' + STATE_TEXT[st] + '</b>' +
        '<i>' + localTime(g.tz).slice(0, 5) + '</i></span>';
    }).join('');
    $('#market-chips').innerHTML = chips;
    $('#clock-time').textContent = nowStr();
  }

  function anyMarketOpen() {
    // 盘前/盘后/夜盘没有免费报价，按休市频率刷新即可，避免空转请求
    return CFG.indexGroups.some((g) => {
      const s = marketState(g);
      return s === 'trading' || s === 'break';
    });
  }

  function schedule() {
    clearTimeout(state.timer);
    let interval = anyMarketOpen() ? CFG.refresh.trading : CFG.refresh.closed;
    // 详情弹窗只在看分时的时候提前到 5 秒；看 K 线时保持原节奏，
    // 否则整页 5 秒重绘一次，刚拖好的视窗很快就被打断
    const overlay = $('#detail');
    if (overlay && !overlay.hidden && detail.secid) {
      const p = periodById(detail.period);
      const klt = p ? p.klt : 101;
      if (klt === 0) interval = Math.min(interval, anyMarketOpen() ? 5000 : 120000);
    }
    state.countdown = Math.round(interval / 1000);
    updateCountdown();
    state.timer = setInterval(() => {
      state.countdown--;
      if (state.countdown <= 0) {
        if (state.loading) {
          state.countdown = 5;                 // 上一轮还没跑完，稍后再试
        } else if (state.auto) {
          refreshAll();
        } else {
          state.countdown = Math.round(interval / 1000);
        }
      }
      if (state.countdown % 5 === 0) renderTopbar();
      updateCountdown();
    }, 1000);
  }

  function updateCountdown() {
    const el = $('#next-refresh');
    if (el) el.textContent = state.auto ? (state.countdown + 's 后刷新') : '已暂停';
  }

  async function refreshAll(force) {
    if (state.loading) return;
    state.loading = true;
    const btn = $('#btn-refresh');
    if (btn) btn.classList.add('loading');
    // 各板块彼此独立，单个板块异常不能中断整轮刷新（否则 loading 会永久卡住）
    const guard = (fn) => Promise.resolve().then(fn).catch((e) => {
      if (window.console) console.warn('[panel error]', e);
    });
    const overlayOpen = (function () {
      const o = $('#detail');
      return !!(o && !o.hidden && detail.secid);
    })();

    await Promise.all([
      guard(renderIndices),
      guard(renderRanks),
      guard(renderWatchlist),
      guard(renderBreadth),
      guard(renderForex),
      guard(renderNorthbound)
    ]);
    state.loading = false;
    $('#last-update').textContent = nowStr();

    // 详情面板开着时同步刷新头部与关键数据；图表按周期节流重绘，避免打断缩放/拖动
    if (overlayOpen && state.quoteMap) {
      const q = state.quoteMap[detail.secid];
      if (q) { updateDetailHead(q); renderStats(q); }
      const gap = chartGap();
      const idle = Date.now() - (detail.lastInteractAt || 0);
      const due = force || (isFinite(gap) && Date.now() - (detail.lastChartAt || 0) > gap);
      // 用户刚缩放/拖动过就先不动，除非是他自己点的“立即刷新”
      if (!detail.busy && due && (force || idle > interactGuard())) loadDetail({ silent: !force });
    }

    if (btn) btn.classList.remove('loading');
    schedule();
  }

  /* ==========================================================================
   * 交互绑定
   * ========================================================================== */
  function bindTabs(selector, attr, onPick) {
    const box = $(selector);
    if (!box) return;
    box.addEventListener('click', (e) => {
      const btn = e.target.closest('[' + attr + ']');
      if (!btn) return;
      Array.prototype.forEach.call(box.querySelectorAll('[' + attr + ']'), (b) => b.classList.remove('active'));
      btn.classList.add('active');
      onPick(btn.getAttribute(attr));
    });
  }

  function bindEvents() {
    // 手动刷新：连 K 线一起更新一次（静默重绘，不丢缩放）
    $('#btn-refresh').onclick = () => refreshAll(true);

    $('#auto-refresh').onclick = function () {
      state.auto = !state.auto;
      this.classList.toggle('off', !state.auto);
      this.textContent = state.auto ? '自动刷新：开' : '自动刷新：关';
      updateCountdown();
    };

    // 板块类型切换（行业 / 概念 / 地域）
    bindTabs('#flow-type', 'data-type', (v) => {
      state.sectorType = CFG.sectorTypes.find((t) => t.id === v) || CFG.sectorTypes[0];
      syncTypeTabs(v);
      renderRanks(true);
    });
    bindTabs('#change-type', 'data-type', (v) => {
      state.sectorType = CFG.sectorTypes.find((t) => t.id === v) || CFG.sectorTypes[0];
      syncTypeTabs(v);
      renderRanks(true);
    });

    // 流入 / 流出
    bindTabs('#flow-dir', 'data-dir', (v) => {
      state.flowDir = parseInt(v, 10);
      renderRanks(true);
    });
    // 涨幅 / 跌幅
    bindTabs('#change-dir', 'data-dir', (v) => {
      state.changeDir = parseInt(v, 10);
      renderRanks(true);
    });

    // 自选股添加
    const input = $('#watch-input');
    function addWatch() {
      const secid = guessSecid(input.value);
      if (!secid) { input.classList.add('shake'); setTimeout(() => input.classList.remove('shake'), 400); return; }
      const list = getWatchlist();
      if (list.indexOf(secid) === -1) { list.push(secid); saveWatchlist(list); }
      input.value = '';
      renderWatchlist();
    }
    $('#watch-add').onclick = addWatch;
    input.onkeydown = (e) => { if (e.key === 'Enter') addWatch(); };

    bindDetailEvents();
  }

  /** 详情面板相关交互 */
  function bindDetailEvents() {
    // 点指数卡片打开详情
    const idxBox = $('#indices-container');
    if (idxBox) {
      idxBox.addEventListener('click', (e) => {
        const el = (e.target && e.target.closest) ? e.target.closest('.quote-item[data-secid]') : null;
        if (!el) return;
        const nm = el.querySelector('.quote-name');
        openDetail(el.getAttribute('data-secid'), nm ? nm.textContent : null);
      });
    }

    // 点自选股（个股）同样打开详情
    const watchBox = $('#watch-list');
    if (watchBox) {
      watchBox.addEventListener('click', (e) => {
        const el = (e.target && e.target.closest) ? e.target.closest('.watch-row[data-secid]') : null;
        if (!el) return;
        const nm = el.querySelector('.wn');
        openDetail(el.getAttribute('data-secid'), nm ? nm.textContent : null);
      });
    }

    // 周期切换
    bindTabs('#d-period', 'data-period', (v) => {
      // 再点一次当前周期 = 手动“更新一次”，静默重绘，缩放位置不丢
      if (v === detail.period && detail.renderedKey === (detail.secid + '|' + v)) {
        loadDetail({ silent: true });
        return;
      }
      detail.period = v;
      detail.view = null;
      detail.lastInteractAt = 0;
      detail.lastChartAt = 0;
      Array.prototype.forEach.call(document.querySelectorAll('#d-period [data-period]'), (b) => {
        b.classList.toggle('active', b.getAttribute('data-period') === v);
      });
      loadDetail();
    });

    // 关闭：按钮 / 点遮罩 / Esc
    const dClose = $('#d-close');
    if (dClose) dClose.onclick = closeDetail;
    const overlay = $('#detail');
    if (overlay) {
      overlay.addEventListener('click', (e) => { if (e.target === overlay) closeDetail(); });
    }
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeDetail(); closeFlowHistory(); } });

    // 从别的标签页切回来：日/周/月K 若是 1 分钟前的数据，静默补一次，保证当下看到的是新的
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      const o = $('#detail');
      if (!o || o.hidden || !detail.secid) return;
      const p = periodById(detail.period);
      const stale = Date.now() - (detail.lastChartAt || 0) > 60000;
      if (p && p.klt >= 100 && detail.renderedKey && stale && !detail.busy) loadDetail({ silent: true });
    });

    // 温度计：成交额 / 成交量历史弹窗
    const breadthBox = $('#breadth-box');
    if (breadthBox) {
      breadthBox.addEventListener('click', (e) => {
        const tab = (e.target && e.target.closest) ? e.target.closest('[data-trend]') : null;
        if (tab) {
          trendKind = tab.getAttribute('data-trend');
          breadthBox.querySelectorAll('[data-trend]').forEach((x) => x.classList.toggle('active', x === tab));
          renderFlowTrend();
          return;
        }
        const trendEl = (e.target && e.target.closest) ? e.target.closest('.breadth-trend') : null;
        if (trendEl) { openFlowHistory(trendKind); return; }
        const el = (e.target && e.target.closest) ? e.target.closest('[data-history]') : null;
        if (!el) return;
        openFlowHistory(el.getAttribute('data-history'));
      });
    }
    const fhTabs = $('#fh-tabs');
    if (fhTabs) {
      fhTabs.addEventListener('click', (e) => {
        const b = (e.target && e.target.closest) ? e.target.closest('[data-kind]') : null;
        if (!b) return;
        flowHist.kind = b.getAttribute('data-kind');
        fhTabs.querySelectorAll('[data-kind]').forEach((x) => x.classList.toggle('active', x === b));
        renderFlowHistoryChart();
      });
    }
    const fhClose = $('#fh-close');
    if (fhClose) fhClose.onclick = closeFlowHistory;
    const fhOverlay = $('#flow-history');
    if (fhOverlay) {
      fhOverlay.addEventListener('click', (e) => { if (e.target === fhOverlay) closeFlowHistory(); });
    }
  }

  function syncTypeTabs(typeId) {
    ['#flow-type', '#change-type'].forEach((sel) => {
      Array.prototype.forEach.call(document.querySelectorAll(sel + ' [data-type]'), (b) => {
        b.classList.toggle('active', b.getAttribute('data-type') === typeId);
      });
    });
  }

  /** 板块类型按钮由 config 生成，改配置即改界面 */
  function buildTypeTabs() {
    const html = CFG.sectorTypes.map((t, i) =>
      '<button data-type="' + C.escapeHtml(t.id) + '"' + (i === 0 ? ' class="active"' : '') + '>' +
      C.escapeHtml(t.name) + '</button>').join('');
    Array.prototype.forEach.call(document.querySelectorAll('#flow-type, #change-type'), (el) => {
      el.innerHTML = html;
    });
  }

  function bindHealth() {
    DS.onHealth((h) => {
      const map = { em: '东方财富', tx: '腾讯行情', sina: '新浪快讯', sinaGlobal: '新浪全球指数', tv: 'TradingView' };
      let html = Object.keys(h).map((k) =>
        '<span class="chip src"><span class="dot ' + h[k] + '"></span>' + map[k] + '</span>').join('');
      // 走了中转节点时标出来（东财 / TradingView 的请求都经由它）
      if (CFG.proxyBase) {
        html = '<span class="chip src" title="' + C.escapeHtml(CFG.proxyBase) + '">中转</span>' + html;
      }
      $('#health-bar').innerHTML = html;

      // 主源不通时把影响说清楚，避免误以为看板坏了
      const hint = $('#source-hint');
      if (!hint) return;
      if (h.em === 'error') {
        hint.textContent = h.tv === 'ok'
          ? '主源不通：板块资金流不可用（日韩指数已由 TradingView 补齐）'
          : '主源不通：日韩指数 / 板块资金流不可用';
        hint.className = 'status-text warn';
      } else if (h.em === 'ok') {
        hint.textContent = '';
        hint.className = 'status-text';
      }
    });
    // 点击健康灯区域弹出节点测速面板
    const bar = $('#health-bar');
    if (bar) bar.style.cursor = 'pointer';
    if (bar && !bar.dataset.bound) {
      bar.dataset.bound = '1';
      bar.addEventListener('click', openNodePanel);
    }
  }

  function openNodePanel() {
    let panel = document.getElementById('node-panel');
    if (panel) { panel.remove(); return; }
    panel = document.createElement('div');
    panel.id = 'node-panel';
    panel.className = 'node-panel';
    panel.innerHTML = '<div class="np-head">数据节点测速 <span class="np-hint">点击健康灯可关闭</span></div><div class="np-body">测速中…</div>';
    document.body.appendChild(panel);

    DS.testNodes().then((rows) => {
      const byGroup = {};
      rows.forEach((r) => {
        byGroup[r.group] = byGroup[r.group] || [];
        byGroup[r.group].push(r);
      });
      const html = Object.keys(byGroup).map((g) => {
        const items = byGroup[g].map((r) => {
          const cls = r.ok ? (r.ms < 800 ? 'ok' : (r.ms < 2000 ? 'slow' : 'warn')) : 'bad';
          const ms = r.ok ? r.ms + 'ms' : '超时';
          return '<div class="np-row ' + cls + '">' +
            '<span class="np-dot"></span>' +
            '<span class="np-host">' + r.host.replace('https://', '') + '</span>' +
            '<span class="np-ms">' + ms + '</span></div>';
        }).join('');
        return '<div class="np-group"><div class="np-gname">' + g + '</div>' + items + '</div>';
      }).join('');
      panel.querySelector('.np-body').innerHTML = html || '无节点';
    });

    setTimeout(() => {
      document.addEventListener('click', function close(e) {
        if (!panel.contains(e.target) && e.target.id !== 'health-bar') {
          panel.remove();
          document.removeEventListener('click', close);
        }
      });
    }, 0);
  }

  /* ==========================================================================
   * 启动
   * ========================================================================== */
  function init() {
    buildTypeTabs();
    bindEvents();
    bindHealth();
    renderTopbar();
    setInterval(renderTopbar, 5000);
    refreshAll();
    fetchFlowHistory(false).then(() => renderFlowTrend()).catch(() => {});
    window.addEventListener('resize', () => { renderFlowTrend(); });

    // 页面回到前台时立刻刷一次（后台标签页会被浏览器降频，数字会停在旧值）
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) { refreshAll(); renderFlowTrend(); checkBuild(); }
    });
    checkBuild();
    setInterval(checkBuild, 5 * 60 * 1000);

    // 页脚标出版本号，方便确认当前跑的是哪一版
    const foot = document.querySelector('.footnote');
    if (foot && window.__BUILD__) foot.textContent = foot.textContent.trim() + '　·　版本 ' + window.__BUILD__;
    renderNews();
    state.newsTimer = setInterval(renderNews, CFG.refresh.news);
  }

  /* ---------------- 市场情绪温度计 ---------------- */
  // 两市日线量额缓存：弹窗与内嵌对比图共用，10 分钟内不重复请求
  const flowCache = { at: 0, data: [], busy: null, hasAmount: false, retryAt: 0 };
  const FLOW_TTL = 10 * 60 * 1000;
  const FLOW_RETRY = 20 * 1000;   // 拉失败/无量额时 20 秒后再试，别每 5 秒空转
  let trendKind = 'amount';

  /** 拉取沪市 + 深市近 60 日日线并按日期合并成两市的量/额 */
  async function fetchFlowHistory(force) {
    if (!force && flowCache.data.length && flowCache.hasAmount && Date.now() - flowCache.at < FLOW_TTL) return flowCache.data;
    if (flowCache.busy) return flowCache.busy;
    if (!force && Date.now() < flowCache.retryAt) return flowCache.data;
    flowCache.busy = (async () => {
      const both = await safe(Promise.all([
        DS.fetchKline('1.000001', 101, 60),
        DS.fetchKline('0.399001', 101, 60)
      ]), null);
      const sh = (both && Array.isArray(both[0])) ? both[0] : [];
      const sz = (both && Array.isArray(both[1])) ? both[1] : [];
      if (sh.length) {
        const szMap = {};
        sz.forEach((k) => { szMap[k.date] = k; });
        const merged = sh.map((k) => {
          const s = szMap[k.date];
          return {
            date: k.date,
            pct: k.pct,
            amount: (k.amount || 0) + (s ? (s.amount || 0) : 0),
            volume: (k.volume || 0) + (s ? (s.volume || 0) : 0)
          };
        }).filter((k) => k.amount > 0 || k.volume > 0);
        if (merged.length) {
          flowCache.data = merged;
          flowCache.at = Date.now();
          // 老腾讯 fqkline 没有成交额列：这种情况不算成功，20 秒后重试
          flowCache.hasAmount = merged.some((k) => k.amount > 0);
        }
      }
      if (!flowCache.hasAmount) flowCache.retryAt = Date.now() + FLOW_RETRY;
      flowCache.busy = null;
      return flowCache.data;
    })();
    return flowCache.busy;
  }

  /** 开盘前当日无成交数据时，取最近一个有成交额的交易日，合计沪市+深市 */
  async function loadPrevSessionFlow() {
    const data = await fetchFlowHistory(false);
    const rows = Array.isArray(data) ? data.filter((k) => k.amount > 0) : [];
    const row = rows.length ? rows[rows.length - 1] : null;
    if (!row) return null;
    return { amount: row.amount, volume: row.volume, date: row.date };
  }

  let lastBreadth = null, lastBreadthAt = 0;
  // 打开页面先把上一份成功数据摆出来（标“延迟”），不让面板先空一轮
  try {
    const raw = localStorage.getItem('dash-breadth');
    if (raw) {
      const o = JSON.parse(raw);
      if (o && o.b && o.at && Date.now() - o.at < 12 * 3600 * 1000) {
        lastBreadth = o.b; lastBreadthAt = o.at;
      }
    }
  } catch (e) { /* 忽略 */ }

  async function renderBreadth() {
    const box = $('#breadth-box');
    if (!box) return;
    let b = await safe(DS.fetchMarketBreadth(), null);
    let stale = false, countsStale = false, countsMissing = false;
    if (b && (b.up === null || b.up === undefined)) {
      // 只有腾讯的量额可用：家数沿用上一次成功值；连上次都没有就只显示量额
      if (lastBreadth && lastBreadth.up) {
        b = Object.assign({}, b, { up: lastBreadth.up, down: lastBreadth.down, flat: lastBreadth.flat });
        countsStale = true;
      } else {
        countsMissing = true;
      }
    }
    if (b && !countsStale) {
      lastBreadth = b; lastBreadthAt = Date.now();
      try { localStorage.setItem('dash-breadth', JSON.stringify({ b: b, at: lastBreadthAt })); } catch (e) {}
    } else if (b && countsStale) {
      // 量额是新的，家数时间保持不变
      lastBreadth = b;
      try { localStorage.setItem('dash-breadth', JSON.stringify({ b: b, at: lastBreadthAt })); } catch (e) {}
    } else if (lastBreadth) {
      // 源偶发超时：沿用上一份成功数据，避免整块面板和对比图一起消失
      b = lastBreadth; stale = true;
    }
    if (!b) { box.innerHTML = '<div class="empty">数据暂不可用</div>'; return; }

    const live = !!(b.up || b.down);
    let amount = b.amount, volume = b.volume, prevDate = null;
    if (!amount) {
      const prev = await safe(loadPrevSessionFlow(), null);
      if (prev) { amount = prev.amount; volume = prev.volume; prevDate = prev.date; }
    }

    const total = b.up + b.down + b.flat;
    const upPct = total ? (b.up / total * 100) : 50;
    const downPct = total ? (b.down / total * 100) : 50;
    const flatPct = total ? (b.flat / total * 100) : 0;
    const score = upPct;
    const color = score >= 70 ? '#ff4d4f' : score >= 55 ? '#ff9f43' : score >= 45 ? '#f2d444' : score >= 30 ? '#4cd964' : '#12b886';
    const scoreHtml = live
      ? '<span style="font-size:30px;font-weight:700;color:' + color + '">' + score.toFixed(0) + '</span>' +
        '<span style="color:var(--muted);font-size:12px;margin-left:6px">/100 情绪温度</span>'
      : countsMissing
        ? '<span style="font-size:16px;font-weight:600;color:var(--muted)">涨跌家数暂缺</span>'
        : '<span style="font-size:20px;font-weight:600;color:var(--muted)">开盘后更新</span>';
    const cnt = (v) => (live ? v : '--');

    const staleTime = new Date(lastBreadthAt).toTimeString().slice(0, 8);
    const staleNote = stale
      ? '<div class="breadth-stale">源超时 · 显示 ' + staleTime + ' 的数据</div>'
      : countsStale
        ? '<div class="breadth-stale">成交额实时 · 家数沿用 ' + staleTime + '</div>'
        : countsMissing
          ? '<div class="breadth-stale">东财源不通 · 量额来自腾讯，涨跌家数暂缺</div>'
          : b.source === 'fallback'
            ? '<div class="breadth-stale">备用源 · 家数（涨跌分布）+ 量额（腾讯）</div>'
            : '';

    box.innerHTML =
      staleNote +
      '<div style="text-align:center;margin-bottom:4px">' + scoreHtml + '</div>' +
      '<div style="height:10px;border-radius:5px;background:linear-gradient(to right,#12b886,#f2d444,#ff9f43,#ff4d4f);position:relative;margin:10px 0 6px;opacity:' + (live ? '1' : '0.25') + '">' +
        '<div style="position:absolute;left:calc(' + score + '% - 6px);top:-4px;width:12px;height:18px;background:#fff;border-radius:3px;box-shadow:0 0 4px rgba(0,0,0,0.5);display:' + (live ? 'block' : 'none') + '"></div>' +
      '</div>' +
      '<div style="display:flex;height:14px;border-radius:3px;overflow:hidden;margin:4px 0;opacity:' + (live ? '1' : '0.3') + '">' +
        '<div style="width:' + upPct + '%;background:var(--up)"></div>' +
        '<div style="width:' + flatPct + '%;background:#888"></div>' +
        '<div style="width:' + downPct + '%;background:var(--down)"></div>' +
      '</div>' +
      '<div style="display:grid;grid-template-columns:1fr 1fr 1fr;text-align:center;font-size:12px;margin-top:4px">' +
        '<div><b style="color:var(--up);font-size:15px">' + cnt(b.up) + '</b><div style="color:var(--muted)">上涨</div></div>' +
        '<div><b style="color:#aaa;font-size:15px">' + cnt(b.flat) + '</b><div style="color:var(--muted)">平盘</div></div>' +
        '<div><b style="color:var(--down);font-size:15px">' + cnt(b.down) + '</b><div style="color:var(--muted)">下跌</div></div>' +
      '</div>' +
      '<div class="breadth-flow">' +
        '<div class="bf-item" data-history="amount" title="点击查看历史成交额">' +
          '<span class="bf-label">两市成交额' + (prevDate ? '（' + prevDate.slice(5) + '）' : '') + '</span>' +
          '<b class="bf-value">' + (amount ? C.fmtAmt(amount) : '--') + '</b>' +
        '</div>' +
        '<div class="bf-item" data-history="volume" title="点击查看历史成交量">' +
          '<span class="bf-label">两市成交量' + (prevDate ? '（' + prevDate.slice(5) + '）' : '') + '</span>' +
          '<b class="bf-value">' + (volume ? C.fmtAmt(volume) + '手' : '--') + '</b>' +
        '</div>' +
      '</div>' +
      '<div class="breadth-trend" title="点击查看近 60 日历史">' +
        '<div class="bt-head">' +
          '<span class="bt-title">当日 vs 前 5 个交易日</span>' +
          '<span class="bt-tabs">' +
            '<button data-trend="amount" class="' + (trendKind === 'amount' ? 'active' : '') + '">成交额</button>' +
            '<button data-trend="volume" class="' + (trendKind === 'volume' ? 'active' : '') + '">成交量</button>' +
          '</span>' +
        '</div>' +
        '<div class="bt-body" id="bt-body"></div>' +
      '</div>';

    trendState.amount = amount || 0;
    trendState.volume = volume || 0;
    trendState.date = prevDate || todayStr();
    trendState.live = !prevDate;
    renderFlowTrend();
  }

  const trendState = { amount: 0, volume: 0, date: '', live: false };

  function todayStr() {
    const d = new Date();
    const p = (n) => (n < 10 ? '0' + n : '' + n);
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /** 内嵌小图：前 5 个交易日 + 当前，柱高按 6 根中的最大值归一 */
  function renderFlowTrend() {
    const host = $('#bt-body');
    if (!host) return;
    const hist = flowCache.data;
    // 历史还没拿到 / 只有量没有额：主动补拉一次（内部有 20 秒退避，不会每 5 秒空转）
    if (!hist.length || !flowCache.hasAmount) {
      fetchFlowHistory(false).then(() => {
        if (flowCache.data.length && flowCache.hasAmount) renderFlowTrend();
      }).catch(() => {});
    }
    if (!hist.length) {
      host.innerHTML = '<div class="bt-empty">历史数据加载中…</div>';
      return;
    }
    const kind = trendKind;
    if (kind === 'amount' && !flowCache.hasAmount) {
      host.innerHTML = '<div class="bt-empty">历史成交额暂不可用（主源与备用源均未返回成交额）</div>';
      return;
    }
    const curVal = (kind === 'amount' ? trendState.amount : trendState.volume) || 0;
    const prev = hist.filter((k) => k.date < trendState.date).slice(-5);
    const bars = prev.map((k) => ({
      date: k.date.slice(5),
      value: kind === 'amount' ? k.amount : k.volume,
      pct: k.pct || 0,
      tip: k.date + ' ' + fmtFlow(kind, kind === 'amount' ? k.amount : k.volume),
      cur: false
    }));
    bars.push({
      date: trendState.live ? '今日' : trendState.date.slice(5),
      value: curVal,
      pct: null,
      tip: (trendState.live ? '今日实时（累计）' : trendState.date) + ' ' + fmtFlow(kind, curVal),
      cur: true
    });

    const max = Math.max.apply(null, bars.map((b) => b.value).concat([1]));
    const prevVal = bars.length > 1 ? bars[bars.length - 2].value : 0;

    // 用 DOM 画柱（不用 SVG），避免容器尺寸/渲染器差异导致整块空白
    let cols = '';
    bars.forEach((b) => {
      const hpct = Math.max(2, (b.value / max) * 100).toFixed(1);
      const color = b.cur ? 'var(--accent)' : (b.pct >= 0 ? 'var(--up)' : 'var(--down)');
      const opa = b.cur ? '1' : '0.62';
      cols += '<div class="bt-col' + (b.cur ? ' cur' : '') + '" title="' + b.tip + '">' +
        (b.cur && trendState.live && prevVal
          ? '<div class="bt-target" style="height:' + Math.min(100, prevVal / max * 100).toFixed(1) + '%"></div>'
          : '') +
        '<div class="bt-bar" style="height:' + Math.min(100, parseFloat(hpct)) + '%;background:' + color + ';opacity:' + opa + '"></div>' +
        '</div>';
    });
    const baseLine = (prevVal && trendState.live)
      ? '<div class="bt-base" style="bottom:' + Math.min(100, prevVal / max * 100).toFixed(1) + '%"></div>'
      : '';
    const dateRow = '<div class="bt-dates">' + bars.map((b) =>
      '<span' + (b.cur ? ' class="cur"' : '') + '>' + b.date + '</span>').join('') + '</div>';

    let chgHtml = '';
    if (prevVal) {
      if (trendState.live) {
        // 盘中为累计值，与整日总量比较只宜显示完成度，不能算涨跌幅
        const ratio = curVal / prevVal * 100;
        chgHtml = '<span class="bt-chg">已达上日 ' + ratio.toFixed(0) + '%</span>' +
          '<span class="bt-prev">上日 ' + C.fmtAmt(prevVal) + (kind === 'volume' ? '手' : '') + '</span>';
      } else {
        const chg = (curVal - prevVal) / prevVal * 100;
        chgHtml = '<span class="bt-chg ' + (chg >= 0 ? 'up' : 'down') + '">较上日 ' +
          (chg >= 0 ? '+' : '') + chg.toFixed(1) + '%</span>' +
          '<span class="bt-prev">上日 ' + C.fmtAmt(prevVal) + (kind === 'volume' ? '手' : '') + '</span>';
      }
    }
    host.innerHTML = '<div class="bt-chg-row">' + chgHtml +
      '<span class="bt-legend"><i></i>当前</span>' +
      '<span class="bt-hint">点击看近 60 日</span></div>' +
      '<div class="bt-bars">' + baseLine + cols + '</div>' + dateRow;
  }

  /* ---------------- 汇率/大宗/加密 ---------------- */
  async function renderForex() {
    const box = $('#forex-box');
    if (!box) return;
    const res = await safe(DS.fetchForexCommodity(), null);
    const rows = res && res.data ? res.data : [];
    if (!rows.length) { box.innerHTML = '<div class="empty">数据暂不可用</div>'; return; }
    box.innerHTML = rows.map((q) => {
      const pct = q.pct || 0;
      const cls = pct >= 0 ? 'up' : 'down';
      return '<div class="watch-row" style="grid-template-columns:2fr 1fr 1fr">' +
        '<span>' + C.escapeHtml(q.name) + '</span>' +
        '<b>' + C.fmtNum(q.price) + '</b>' +
        '<span class="' + cls + '">' + (pct >= 0 ? '+' : '') + pct.toFixed(2) + '%</span>' +
      '</div>';
    }).join('');
  }

  /* ---------------- 北向资金 ---------------- */
  async function renderNorthbound() {
    const box = $('#north-box');
    if (!box) return;
    // 2024 年 8 月起交易所停止披露北向资金盘中实时净流入，公开免费接口仅返回 0/占位值，
    // 此处不再展示无意义的 0 净流入，改为口径说明。
    box.innerHTML =
      '<div style="margin:24px 16px;text-align:center;color:var(--muted);font-size:13px;line-height:1.7">' +
        '自 2024 年 8 月起，交易所已停止披露北向资金盘中实时净流入。<br>' +
        '盘后成交总额与季度持股明细可在港交所 / 沪深交易所官网查询。' +
      '</div>';
  }

  /* ---------------- 成交额 / 成交量历史弹窗 ---------------- */
  const flowHist = { kind: 'amount', data: [] };

  function openFlowHistory(kind) {
    flowHist.kind = kind || 'amount';
    const overlay = $('#flow-history');
    if (overlay) overlay.hidden = false;
    document.querySelectorAll('#fh-tabs [data-kind]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-kind') === flowHist.kind);
    });
    loadFlowHistory();
  }

  function closeFlowHistory() {
    const el = $('#flow-history');
    if (el) el.hidden = true;
  }

  async function loadFlowHistory() {
    const box = $('#fh-chart');
    if (!box) return;
    if (!flowHist.data.length) box.innerHTML = '<div class="empty">加载中…</div>';
    const data = await fetchFlowHistory(false);
    flowHist.data = Array.isArray(data) ? data : [];
    renderFlowHistoryChart();
  }

  function fmtFlow(kind, v) {
    if (!v && v !== 0) return '--';
    return C.fmtAmt(v) + (kind === 'volume' ? '手' : '元');
  }

  function renderFlowHistoryChart() {
    const box = $('#fh-chart');
    if (!box) return;
    const data = flowHist.data;
    if (!data.length) { box.innerHTML = '<div class="empty">暂无历史数据</div>'; return; }
    const kind = flowHist.kind;
    const W = 680, H = 320, padL = 12, padR = 12, padT = 22, padB = 24;
    const vals = data.map((k) => (kind === 'amount' ? k.amount : k.volume))
      .filter((v) => v !== null && v !== undefined);
    const max = Math.max.apply(null, vals.concat([1]));
    const n = data.length;
    const bw = (W - padL - padR) / n;
    let bars = '', labels = '';
    data.forEach((k, i) => {
      const v = kind === 'amount' ? k.amount : k.volume;
      const x = padL + i * bw;
      const h = v ? (v / max) * (H - padT - padB) : 0;
      const y = H - padB - h;
      const up = (k.pct || 0) >= 0;
      bars += '<rect x="' + (x + bw * 0.15).toFixed(1) + '" y="' + y.toFixed(1) +
        '" width="' + (bw * 0.7).toFixed(1) + '" height="' + h.toFixed(1) +
        '" fill="' + (up ? 'var(--up)' : 'var(--down)') + '" opacity="0.85">' +
        '<title>' + k.date + '  ' + (kind === 'amount' ? '成交额' : '成交量') + ' ' +
        fmtFlow(kind, v) + '</title></rect>';
    });
    [0, Math.floor(n / 2), n - 1].forEach((idx) => {
      const x = padL + idx * bw + bw / 2;
      labels += '<text class="cv-tick" x="' + x.toFixed(1) + '" y="' + (H - 6) +
        '" text-anchor="middle">' + data[idx].date.slice(5) + '</text>';
    });
    const last = data[n - 1];
    const lastV = kind === 'amount' ? last.amount : last.volume;
    $('#fh-name').textContent = kind === 'amount' ? '两市成交额历史（近60日）' : '两市成交量历史（近60日）';
    box.innerHTML =
      '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="100%" class="cv-svg">' +
      '<text x="' + padL + '" y="16" class="cv-tick">最新 ' + fmtFlow(kind, lastV) + '</text>' +
      bars + labels + '</svg>';
  }

  // 版本自检：线上版本号和本页不一致时自动重载，避免长期停在旧代码上
  let buildChecking = false;
  async function checkBuild() {
    const build = window.__BUILD__;
    if (!build || buildChecking) return;
    buildChecking = true;
    try {
      const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
      if (r.ok) {
        const j = await r.json();
        if (j && j.v && j.v !== build) { location.reload(); return; }
      }
    } catch (e) { /* 版本文件缺失时忽略 */ }
    buildChecking = false;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
