/* ==========================================================================
 * config.js —— 看板全部可配置项集中在这里
 * 想加指数 / 改板块 / 换数据源 / 调刷新频率，只改本文件即可，不用动业务代码
 * ========================================================================== */

window.DASH_CONFIG = {
  /* ---------- 离线兜底 ----------
   * 板块接口全部取不到时，用内置示例数据渲染（界面会明确标注「示例数据」），
   * 保证看板结构始终可见。不想看到示例数据就改成 false
   */
  demo: { enabled: true },

  /* ---------- 刷新策略（毫秒）---------- */
  refresh: {
    trading: 5000,       // 交易时段刷新间隔
    closed: 300000,      // 非交易时段刷新间隔
    news: 60000,         // 新闻刷新间隔
    jsonpTimeout: 5000   // 单次请求超时（东财被拦时快速降级到腾讯）
  },

  /* ---------- 数据源 ----------
   * 主源：东方财富（数据最全，含板块资金流）
   * 备源：腾讯财经（仅有指数，无板块数据），主源失败时自动降级
   */
  endpoints: {
    // 东方财富：批量指数 / 个股行情
    emQuote: 'https://push2.eastmoney.com/api/qt/ulist.np/get',
    // 东方财富：排行列表（板块、个股）
    emRank: 'https://push2.eastmoney.com/api/qt/clist/get',
    // 东方财富：分时数据（迷你走势图 / 当日分时图）
    emTrends: 'https://push2.eastmoney.com/api/qt/stock/trends2/get',
    // 东方财富：K 线（klt 101=日 102=周 103=月 5/15/30/60=分钟）
    emKline: 'https://push2his.eastmoney.com/api/qt/stock/kline/get',
    // 东方财富：资金流历史（主力 / 超大单 / 大单 / 中单 / 小单）
    emFlow: 'https://push2his.eastmoney.com/api/qt/stock/fflow/kline/get',
    // 腾讯财经：备用行情（GBK 编码的 JS 变量，不是标准 JSONP）
    txQuote: 'https://qt.gtimg.cn/q=',
    // 腾讯财经：备用 K 线 / 分时（东财历史节点不通时自动降级）
    // 注意这三个接口的响应是 "变量名={json}" 赋值语句，靠 _var 参数指定变量名
    txKline: 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get',   // A股/港股 日/周/月 K（无成交额）
    // 新版 K 线：比 fqkline 多一列成交额（万元），温度计的历史量额只能靠它
    txKlineNew: 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get',
    txKlineUs: 'https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get', // 美股 日/周/月 K（fqkline 对美股只回 1 根）
    txKlineMin: 'https://ifzq.gtimg.cn/appstock/app/kline/mkline',   // 分钟 K
    // 注意：web.ifzq.gtimg.cn 的 /minute/query 已返回 501，分时统一走 ifzq 主机
    txMinute: 'https://ifzq.gtimg.cn/appstock/app/minute/query',      // A股/港股 当日分时
    txMinuteUs: 'https://ifzq.gtimg.cn/appstock/app/usMinute/query',  // 美股 当日分时
    // 新浪财经 7x24 全球直播（财经快讯）
    sinaNews: 'https://zhibo.sina.com.cn/api/zhibo/feed',
    // 新浪全球指数实时（日经/KOSPI，file:// 下 Referer 校验可能 403，开代理或 http 打开时生效）
    sinaGlobal: 'https://hq.sinajs.cn/list=',
    // TradingView 扫描接口：日韩指数兜底（东财 push2 被宽带拦、且海外节点也 502 时的唯一可用源）
    // 走 POST + text/plain（简单请求，不触发 OPTIONS 预检），响应带 Access-Control-Allow-Origin
    tvScan: 'https://scanner.tradingview.com/global/scan'
  },

  /* ---------- 中转节点 ----------
   * 默认通过 Cloudflare Pages 中转取东财 + TradingView 数据（见文件末尾的注入逻辑）。
   * 可用 URL 参数覆盖：
   *   ?proxy=https://你的中转地址   换一个中转
   *   ?proxy=off                    完全不走中转，直连各数据源
   */

  /* ---------- 指数分组 ----------
   * secid 规则：1.= 沪市, 0.= 深市/北交所, 100.= 国际指数
   * 分为 core（已验证，优先请求）和 extra（扩展，独立请求，失败不影响主区）
   */
  indexGroups: [
    {
      id: 'cn',
      title: 'A 股',
      flag: '🇨🇳',
      tz: 'Asia/Shanghai',
      session: [[9, 30], [11, 30], [13, 0], [15, 0]],
      core: [
        { secid: '1.000001', name: '上证指数' },
        { secid: '0.399001', name: '深证成指' },
        { secid: '0.399006', name: '创业板指' },
        { secid: '1.000688', name: '科创50' },
        { secid: '1.000300', name: '沪深300' }
      ],
      extra: [
        { secid: '1.000016', name: '上证50' },
        { secid: '0.899050', name: '北证50' }
      ]
    },
    {
      id: 'us',
      title: '美股',
      flag: '🇺🇸',
      tz: 'America/New_York',
      session: [[9, 30], [16, 0]],
      /* 纳斯达克 23/5（美东 2026-12-06 起）：日间 04:00–20:00，隔夜 21:00–04:00，20:00–21:00 维护。
       * 腾讯 / 东财 的免费行情只覆盖常规时段，盘前、夜盘的指数报价拿不到，
       * 所以这里如实标出所处时段，数值仍是最近一次收盘价。
       */
      states: [
        { f: [4, 0], t: [9, 30], s: 'pre' },
        { f: [9, 30], t: [16, 0], s: 'trading' },
        { f: [16, 0], t: [20, 0], s: 'post' },
        { f: [21, 0], t: [4, 0], s: 'night' }
      ],
      extendNote: '纳斯达克 23/5 · 夜盘无免费报价，显示最近收盘',
      // 美股报价优先用腾讯：东财 100.NDX 返回的是纳指综指口径，会把「纳斯达克100」标成综指的数
      preferTx: true,
      core: [
        { secid: '100.DJIA', name: '道琼斯' },
        { secid: '100.NDX', name: '纳斯达克100' },
        { secid: '100.SPX', name: '标普500' }
      ],
      extra: [
        { secid: '100.IXIC', name: '纳斯达克综指' }
      ]
    },
    {
      id: 'kr',
      title: '韩国',
      flag: '🇰🇷',
      tz: 'Asia/Seoul',
      session: [[9, 0], [15, 30]],
      core: [
        { secid: '100.KS11', name: 'KOSPI', sinaCode: 'b_KOSPI', tv: 'KRX:KOSPI' }
      ],
      extra: [
        { secid: '100.KOSPI200', name: 'KOSPI200', tv: 'KRX:KOSPI200' }
      ]
    },
    {
      id: 'jp',
      title: '日本',
      flag: '🇯🇵',
      tz: 'Asia/Tokyo',
      session: [[9, 0], [15, 30]],
      core: [
        { secid: '100.N225', name: '日经225', sinaCode: 'int_nikkei', tv: 'TVC:NI225' }
      ],
      extra: [
        // 日经300 目前只有东财有（100.N300），TradingView / 腾讯 / 新浪都没有，主源被拦时只能显示「暂缺」
        { secid: '100.N300', name: '日经300' }
      ]
    },
    {
      id: 'hk',
      title: '港股',
      flag: '🇨🇳',
      tz: 'Asia/Hong_Kong',
      session: [[9, 30], [12, 0], [13, 0], [16, 0]],
      core: [
        { secid: '100.HSI', name: '恒生指数' }
      ],
      extra: [
        { secid: '124.HSTECH', name: '恒生科技' }
      ]
    }
  ],

  /* ---------- 板块排行 ----------
   * fs 说明： m:90+t:2 行业板块 / m:90+t:3 概念板块 / m:90+t:1 地域板块
   * fid  说明： f62 主力净流入 / f3 涨跌幅
   * po   说明： 1 降序，0 升序
   */
  sectorTypes: [
    { id: 'industry', name: '行业板块', fs: 'm:90+t:2' },
    { id: 'concept', name: '概念板块', fs: 'm:90+t:3' },
    { id: 'area', name: '地域板块', fs: 'm:90+t:1' }
  ],

  ranks: {
    flow: {
      title: '板块主力资金净流入',
      fid: 'f62',
      po: 1,
      limit: 12,
      fields: 'f12,f14,f2,f3,f62,f184,f104,f105,f207,f222'
    },
    change: {
      title: '板块涨跌幅',
      fid: 'f3',
      po: 1,
      limit: 12,
      fields: 'f12,f14,f2,f3,f62,f184,f104,f105,f207,f222'
    }
  },

  /* ---------- 详情面板：K 线周期与参数 ---------- */
  periods: [
    { id: 'trend', name: '分时', klt: 0 },
    { id: 'd', name: '日K', klt: 101 },
    { id: 'w', name: '周K', klt: 102 },
    { id: 'm', name: '月K', klt: 103 },
    { id: '60', name: '60分', klt: 60 },
    { id: '30', name: '30分', klt: 30 },
    { id: '15', name: '15分', klt: 15 },
    { id: '5', name: '5分', klt: 5 }
  ],
  klineLimit: 1000,       // 一次拉多少根 K 线（1000根约4年，再大接口超时）
  klineMa: [5, 10, 20],   // 叠加的均线周期

  /* ---------- 新闻 ---------- */
  news: {
    limit: 30,
    // 命中这些关键词的快讯会被标记为「重要」并高亮
    keywords: [
      '美联储', '加息', '降息', '非农', 'CPI', 'GDP', '央行', '降准', 'LPR',
      '财政部', '国务院', '证监会', '关税', '制裁', '财报', '业绩', '停牌',
      '重组', '并购', 'IPO', '涨停', '暴跌', '大涨', '熔断'
    ]
  },

  /* ---------- 自选股（localStorage 持久化） ---------- */
  watchlist: {
    storageKey: 'stock-dashboard-watchlist',
    defaults: ['1.600519', '0.000001', '1.601318', '0.300750']
  }
};

/* ---------- 中转注入（在对象定义完后执行） ----------
 * 为什么需要中转：
 *   - 东财 push2 / push2his 在部分国内宽带会被直接重置，直连拿不到数据
 *   - TradingView（scanner.tradingview.com）在国内直连不通，日韩指数只能靠它兜底
 * 中转节点是 Cloudflare Pages Function（*.pages.dev）：
 *   实测不开代理也能直连；同一份逻辑部署在 *.workers.dev 则会被按域名拦截，不可用。
 * 行为：
 *   - 所有 eastmoney.com 端点改写为「中转地址 + 原路径」（仍是 JSONP，页面用 <script> 取）
 *   - tvScan 改写为「中转地址 + /tv」，直连地址保留在 tvScanDirect 里做兜底
 *   - ?proxy=off 关闭中转；?proxy=https://xxx 指定其它中转
 */
(function () {
  const DEFAULT_RELAY = 'https://stock-dash-relay-0921.pages.dev';
  try {
    const u = new URL(location.href);
    const raw = u.searchParams.get('proxy');
    const off = raw !== null && /^(off|0|false|direct|none|)$/i.test(raw.trim());
    const picked = raw && /^https?:\/\//i.test(raw.trim()) ? raw.trim() : DEFAULT_RELAY;
    const base = off ? '' : picked.replace(/\/$/, '');

    const C = window.DASH_CONFIG;
    C.proxyBase = base;
    C.tvScanDirect = C.endpoints.tvScan;      // 直连 TradingView，中转不可用时兜底
    if (!base) return;

    Object.keys(C.endpoints).forEach((k) => {
      const v = C.endpoints[k];
      if (typeof v === 'string' && v.indexOf('eastmoney.com') > -1) {
        C.endpoints[k] = v.replace(/^https:\/\/[^/]+\.eastmoney\.com/, base);
      }
    });
    C.endpoints.tvScan = base + '/tv';
  } catch (e) {}
})();
