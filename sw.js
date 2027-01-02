// アプリ本体（HTML/JS/CSS）を端末に保存して、起動を速くしオフラインでも開けるようにする。
// 保存済みのものをすぐ返し、裏で最新版を取得する。中身が変わっていたら、開いているページに知らせる（いつ開き直すかは update.js が決める）。メモの中身は扱わない。
// 最新版は全部そろってから一度に入れ替える。一つずつ替えると、古いページと新しいプログラムが混ざって動かなくなることがある。
const CACHE = 'memue-shell-v1', MARK = 'memue-mark'; // MARK：最後に中身が変わった時刻
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
const get = (key) => fetch(key, { cache: 'no-cache' });
const same = (a, b) => { if (a.byteLength !== b.byteLength) return false; const x = new Uint8Array(a), y = new Uint8Array(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false; return true; };
const changedAt = async () => { const r = await (await caches.open(MARK)).match('at'); return r ? +(await r.text()) : 0; };
let renewing = null; // 終わると true（確かめられた）か false（つながらない）
const renew = () => renewing || (renewing = (async () => {
  const c = await caches.open(CACHE), keys = (await c.keys()).map((r) => r.url), got = new Map(await Promise.all(keys.map(async (k) => [k, await get(k)])));
  for (const [k, r] of [...got]) if (r.ok && /html/.test(r.headers.get('content-type') || '')) // 新しいページが使う、まだ持っていないファイルも先に取る
    for (const m of (await r.clone().text()).matchAll(/<(?:script|link)[^>]+(?:src|href)="([^"?#]+\.(?:js|css))"/g)) { const u = new URL(m[1], k); if (u.origin === location.origin && !got.has(u.href)) got.set(u.href, await get(u.href)); }
  if ([...got.values()].some((r) => !r.ok && r.status !== 404)) return false; // 一つでも取れなければ、前の版のまま使う
  const ok = [...got].filter(([, r]) => r.ok), bufs = await Promise.all(ok.map(([, r]) => r.clone().arrayBuffer())); // 最後まで届いてから
  const olds = await Promise.all(ok.map(async ([k]) => { const h = await c.match(k); return h && h.arrayBuffer(); }));
  await Promise.all(ok.map(([k, r]) => c.put(k, r)));
  if (olds.some((o, i) => o && !same(o, bufs[i]))) {
    const at = Date.now(); await (await caches.open(MARK)).put('at', new Response(String(at)));
    for (const w of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) w.postMessage({ t: 'new', at });
  }
  return true;
})().catch(() => false).finally(() => { renewing = null; }));
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  const key = u.origin + u.pathname; // ?code=... などのクエリは無視
  e.respondWith(caches.open(CACHE).then(async (c) => {
    const hit = await c.match(key); if (hit) return hit;
    const r = await get(key); if (r.ok) c.put(key, r.clone()); return r;
  }));
  if (e.request.mode === 'navigate') e.waitUntil(new Promise((r) => setTimeout(r, 1500)).then(renew)); // ページを開くのを先に済ませる
});
// 「更新」ボタンと、開いたままのページから。since はそのページを開いた時刻
self.addEventListener('message', (e) => {
  if (!e.data || e.data.t !== 'check') return;
  e.waitUntil(renew().then(async (ok) => e.ports[0].postMessage((await changedAt()) > e.data.since ? 'new' : ok ? 'same' : 'fail')));
});
