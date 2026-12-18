// Cloudflare Pages Function：股市看板数据中转
// 部署到 *.pages.dev（实测该域名在不开代理时可达，workers.dev 被拦）
//
// 路由：
//   /tv        -> TradingView 扫描接口（POST，text/plain），日韩指数兜底
//   /tv/symbol -> TradingView 单标的接口（GET）
//   其它路径    -> 东方财富 push2 / push2his 节点（带 Referer，失败自动换节点）
//
// 只放行这两个上游，不做通用开放代理。

const EM_QUOTE_HOSTS = [
  'https://push2.eastmoney.com',
  'https://1.push2.eastmoney.com',
  'https://2.push2.eastmoney.com',
  'https://82.push2.eastmoney.com',
  'https://push2delay.eastmoney.com'
];

const EM_HIS_HOSTS = [
  'https://push2his.eastmoney.com',
  'https://1.push2his.eastmoney.com',
  'https://41.push2his.eastmoney.com'
];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Max-Age': '86400'
};

function withCors(extra) {
  return Object.assign({}, CORS, extra || {});
}

async function proxyTV(request, url) {
  const target = url.pathname === '/tv/symbol'
    ? 'https://scanner.tradingview.com/symbol' + url.search
    : 'https://scanner.tradingview.com/global/scan';

  const init = {
    method: request.method,
    headers: {
      'Content-Type': request.headers.get('content-type') || 'text/plain;charset=UTF-8',
      'User-Agent': request.headers.get('user-agent') || 'Mozilla/5.0',
      'Origin': 'https://long0921.github.io',
      'Referer': 'https://long0921.github.io/'
    }
  };
  if (request.method === 'POST') init.body = await request.text();

  const r = await fetch(target, init);
  const body = await r.text();
  return new Response(body, {
    status: r.status,
    headers: withCors({
      'Content-Type': r.headers.get('content-type') || 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    })
  });
}

async function proxyEM(request, url) {
  const isHis = /kline|trends|minute/i.test(url.pathname + url.search);
  const hosts = isHis ? EM_HIS_HOSTS : EM_QUOTE_HOSTS;
  let lastErr = '';

  for (const host of hosts) {
    try {
      const r = await fetch(host + url.pathname + url.search, {
        headers: {
          'Referer': 'https://quote.eastmoney.com/',
          'User-Agent': request.headers.get('user-agent') || 'Mozilla/5.0'
        }
      });
      if (!r.ok) { lastErr = host + ' HTTP ' + r.status; continue; }
      const body = await r.text();
      if (!body || body.length < 2) { lastErr = host + ' empty'; continue; }
      // 页面用 <script>（JSONP）方式取东财数据，Content-Type 必须是 JS 类型
      return new Response(body, {
        status: 200,
        headers: withCors({ 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' })
      });
    } catch (e) {
      lastErr = host + ' ' + (e && e.message ? e.message : e);
    }
  }

  return new Response('/* proxy error: ' + lastErr + ' */', {
    status: 502,
    headers: withCors({ 'Content-Type': 'application/javascript; charset=utf-8' })
  });
}

export async function onRequest(context) {
  const request = context.request;
  if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
  const url = new URL(request.url);
  if (url.pathname === '/tv' || url.pathname === '/tv/symbol') return proxyTV(request, url);
  return proxyEM(request, url);
}
