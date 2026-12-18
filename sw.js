// dy-running Service Worker · v7
//
// 修复（v6 → v7）：
//   1. safePut 之前收到的是 caches.open() 返回的 Promise，而不是 Cache 对象，
//      于是 cache.put 是 undefined，每次「成功的 fetch」都会同步抛 TypeError，
//      把 .then 回调带崩 → 整条链 reject。导航分支进 .catch 查缓存，缓存为空时
//      `r || caches.match('./index.html')` resolve 成 undefined，后续 .catch 不触发，
//      respondWith(undefined) → Safari 报
//      "FetchEvent.respondWith received an error: returned response is null"。
//      改为 safePut(cacheName, req, res) 内部自己 open，调用方只传缓存名。
//   2. 导航兜底链末尾补 .then(r => r || 离线页) + 末尾 .catch，
//      保证 respondWith 永远拿到 Response，绝不出现 undefined。
//   3. 导航响应改用 req.url 作为 key 写入缓存（navigate 请求本身不能直接 put）。
//   4. install 预缓存从 addAll（原子操作，一个失败就全空）改为逐个 add + 各自 catch。
//   5. 缓存版本号 v6 → v7；index.html 注册 sw.js?v=7。
//
// 历史：
//   v2 → v3：缓存版本号跳号；schedule.json 失败返回 __error__ 而非 '{}'；?t= 请求放行
//   v4 → v5：冬训课表上线，跳号清旧缓存
//   v5 → v6：课表 v2026-11-03b（新增时段/心率/结构/术语表字段）
//
// 保留：只缓存 res.ok 的响应；schedule.json 失败返回 __error__；
//       跳过非 http(s) 协议与 /__ 请求；接收页面 CLEAR_CACHE / SKIP_WAITING 消息。

const CACHE = 'dy-running-v7';
const STATIC_ASSETS = [
  './',
  './index.html',
  './export.html',
  './schedule.json',
  './manifest.json',
  './icon-192.png',
  './icon-512.png'
];

const OFFLINE_HTML = '<!doctype html><meta charset=utf-8><title>dy 跑步 · 离线</title>' +
  '<body style="font-family:-apple-system,sans-serif;padding:40px;text-align:center">' +
  '<h2>📴 离线 + 无缓存</h2><p>请联网后打开 <a href="./">首页</a></p></body>';

function offlineResponse() {
  return new Response(OFFLINE_HTML, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

function jsonErrorResponse(reason) {
  return new Response(
    JSON.stringify({ __error__: true, reason: reason || 'sw-network-fail', ts: Date.now() }),
    { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
  );
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => Promise.all(
        STATIC_ASSETS.map(u =>
          cache.add(u).catch(err => console.warn('[SW] 预缓存失败（不致命）：', u, err))
        )
      ))
      .catch(err => console.warn('[SW] install 预缓存异常（不致命）：', err))
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => {
        console.log('[SW] 删除旧缓存：', k);
        return caches.delete(k);
      }))
    )
  );
  self.clients.claim();
});

function isCacheable(res) {
  // 只缓存有效响应：状态 200-299 且是 basic/cors 类型
  if (!res || !res.ok) return false;
  if (res.status === 206) return false; // partial content
  if (res.type === 'opaque' || res.type === 'opaqueredirect') return false;
  return true;
}

// 注意：第一个参数是「缓存名」而不是 Cache 对象 —— 内部自己 open，
// 避免调用方误传 caches.open() 的 Promise 导致 cache.put 不存在而抛错。
function safePut(cacheName, req, res) {
  if (!isCacheable(res)) return Promise.resolve();
  return caches.open(cacheName)
    .then(cache => cache.put(req, res))
    .catch(err => {
      console.warn('[SW] put 失败（不致命）：', err);
    });
}

self.addEventListener('fetch', event => {
  const req = event.request;

  // 只处理 GET
  if (req.method !== 'GET') return;

  // 跳过非 http(s) 协议（chrome-extension, data, blob 等）
  const url = new URL(req.url);
  if (!/^https?:$/.test(url.protocol)) return;

  // 跳过浏览器内部请求
  if (url.pathname.startsWith('/__')) return;

  // —— 课表 JSON：network-first，失败时返回 __error__ 而非 '{}' —— //
  if (url.pathname.endsWith('/schedule.json') || url.pathname.endsWith('schedule.json')) {
    // 带 ?t= 时间戳的请求 → 直接放行（绕过 SW，根治缓存污染）
    if (url.search.includes('t=')) {
      return; // 不调用 event.respondWith，让浏览器正常 fetch
    }

    event.respondWith(
      fetch(req)
        .then(res => {
          safePut(CACHE, req, res.clone());
          return res;
        })
        .catch(() => caches.match(req).then(r => r || jsonErrorResponse('sw-network-fail')))
        .then(r => r || jsonErrorResponse('sw-network-fail'))
        .catch(() => jsonErrorResponse('sw-network-fail'))
    );
    return;
  }

  // —— HTML 导航请求：network-first，回退缓存，最后兜底离线页 —— //
  if (req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html')) {
    event.respondWith(
      fetch(req)
        .then(res => {
          // navigate 请求本身不能直接 put，用 URL 字符串作为 key 存一份
          if (isCacheable(res)) safePut(CACHE, req.url, res.clone());
          return res;
        })
        .catch(() =>
          caches.match(req)
            .then(r => r || caches.match(req.url))
            .then(r => r || caches.match('./index.html'))
        )
        .then(r => r || offlineResponse())
        .catch(() => offlineResponse())
    );
    return;
  }

  // —— 其他静态资源：cache-first，回退网络 —— //
  event.respondWith(
    caches.match(req)
      .then(cached => {
        if (cached) return cached;
        return fetch(req).then(res => {
          if (url.origin === location.origin) safePut(CACHE, req, res.clone());
          return res;
        });
      })
      .catch(err => {
        console.warn('[SW] fetch 失败：', req.url, err);
        return new Response('', { status: 504 });
      })
  );
});

// —— 接收页面消息：清缓存 / 强制刷新 —— //
self.addEventListener('message', event => {
  if (event.data === 'CLEAR_CACHE') {
    caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k))))
      .then(() => event.source.postMessage('CACHE_CLEARED'));
  }
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});
