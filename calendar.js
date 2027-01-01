// Memue の予定の画面。Dropbox の 予定\ にある月ごとのファイルを、表示する月の分だけ読む。
// 予定\切替済み.txt があれば（live）、本物の 予定\ を直せる。無い間は見るだけで、「練習」を押すと 予定（練習）\ の写しを直せる（つかむ・書く操作は calendar-edit.js）。
// 前に読んだ内容を端末（IndexedDB の memue-cal）から先に出し、裏で版を確かめて、変わったファイルだけ読み直す。
'use strict';
const C = MemueCal, CFG = window.MEMUE_CONFIG || {}, ROOT = (CFG.root || '').replace(/\/+$/, ''), onDevice = (k) => { try { return localStorage.getItem(k) === '1'; } catch { return false; } }, live = onDevice('memue.cal.live'), practice = !live && onDevice('memue.cal.practice'), editable = live || practice, REAL = '予定', COPY = '予定（練習）', MARK = '切替済み.txt', DIR = practice ? COPY : REAL, KEY = practice ? '練習/' : '', ALWAYS = ['通し.jsonl', '祝日.jsonl'];
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const WD = '日月火水木金土', narrow = matchMedia('(max-width: 760px)');
const COLORS = { 1: '#7986cb', 2: '#33b679', 3: '#8e24aa', 4: '#e67c73', 5: '#f6bf26', 6: '#f4511e', 7: '#039be5', 8: '#616161', 9: '#3f51b5', 10: '#0b8043', 11: '#d50000' };
const colorOf = (e) => COLORS[e.color] || '#4285f4';
const setStatus = (s, bad) => { $('status').textContent = s; $('status').title = s; $('status').classList.toggle('bad', !!bad); };
// 予定は日本時間で書いてあるので、「いま」も日本時間で出す
const nowTokyo = () => new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 16);

// ---------- 端末の控え ----------
function store(dbName, names) {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = names ? indexedDB.open(dbName, 1) : indexedDB.open(dbName);
    r.onupgradeneeded = () => { for (const s of names || []) r.result.createObjectStore(s); };
    r.onsuccess = () => { r.result.onversionchange = () => { r.result.close(); dbp = null; }; res(r.result); }; r.onerror = () => rej(r.error);
  }));
  const run = async (s, mode, op) => { try { const q = op((await open()).transaction(s, mode).objectStore(s)); return await new Promise((res, rej) => { q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); } catch { return undefined; } };
  return { get: (s, k) => run(s, 'readonly', (o) => o.get(k)), put: (s, k, v) => run(s, 'readwrite', (o) => o.put(v, k)) };
}
const cache = store('memue-cal', ['files']);

// ---------- 読み出し元（接続は Memue のメモの画面で済ませたものを使う） ----------
let auth = null, refreshing = null;
const gone = () => Object.assign(new Error('Dropbox に接続していない'), { gate: 'login' });
async function token(force) {
  try { auth = JSON.parse(lsGet('memue.dbx') || 'null'); } catch { auth = null; }
  if (!auth) throw gone();
  if (!force && auth.access && Date.now() < auth.exp - 60000) return auth.access;
  refreshing = refreshing || (async () => {
    try {
      const r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', body: new URLSearchParams({ client_id: CFG.appKey, grant_type: 'refresh_token', refresh_token: auth.refresh }) });
      if (r.status === 400 || r.status === 401) throw gone(); if (!r.ok) throw new Error('Dropbox につながらない（' + r.status + '）');
      const j = await r.json(); auth = Object.assign({}, auth, { access: j.access_token, exp: Date.now() + j.expires_in * 1000 }); lsSet('memue.dbx', JSON.stringify(auth));
    } finally { refreshing = null; }
  })();
  await refreshing; return auth.access;
}
async function dbx(url, headers, body, retry) {
  const r = await fetch(url, { method: 'POST', headers: Object.assign({ Authorization: 'Bearer ' + await token(retry) }, headers), body });
  if (r.status === 401 && !retry) return dbx(url, headers, body, true);
  if (!r.ok) { const t = await r.text(); throw Object.assign(new Error(r.status === 429 ? 'アクセスが集中している' : /not_found/.test(t) ? '予定のフォルダがない' : 'Dropbox とのやり取りに失敗（' + r.status + '）'), { status: r.status, missing: /not_found/.test(t), conflict: r.status === 409 && /conflict/.test(t) }); }
  return r;
}
const headerJson = (o) => JSON.stringify(o).replace(/[\u007f-\uffff]/g, (c) => '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4));
const rpc = async (ep, arg) => (await dbx('https://api.dropboxapi.com/2/files/' + ep, { 'Content-Type': 'application/json' }, JSON.stringify(arg))).json();
const isPart = (n) => /^(\d{4}-\d\d|通し|祝日)\.jsonl$/.test(n); // 控えなど、ほかのファイルは予定として読まない
const dropboxBackend = {
  refreshMs: 60000,
  async list() {
    let r = await rpc('list_folder', { path: ROOT + '/' + DIR, limit: 2000 }); const all = r.entries;
    while (r.has_more) { r = await rpc('list_folder/continue', { cursor: r.cursor }); all.push(...r.entries); }
    const out = new Map(all.filter((e) => e['.tag'] === 'file' && isPart(e.name.normalize('NFC'))).map((e) => [e.name.normalize('NFC'), e.rev])); out.mark = all.some((e) => e.name.normalize('NFC') === MARK); return out;
  },
  marked: () => rpc('get_metadata', { path: ROOT + '/' + REAL + '/' + MARK }).then(() => true, (e) => { if (e.missing) return false; throw e; }),
  async read(name) { return (await dbx('https://content.dropboxapi.com/2/files/download', { 'Dropbox-API-Arg': headerJson({ path: ROOT + '/' + DIR + '/' + name }) })).text(); },
  async write(name, text, rev) { // rev の版から変わっていなければ書く。rev が無ければ新しいファイル
    const r = await dbx('https://content.dropboxapi.com/2/files/upload', { 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': headerJson({ path: ROOT + '/' + DIR + '/' + name, mode: rev ? { '.tag': 'update', update: rev } : 'add', autorename: false, mute: true }) }, new TextEncoder().encode(text));
    return (await r.json()).rev;
  },
  makeCopy: () => rpc('copy_v2', { from_path: ROOT + '/' + REAL, to_path: ROOT + '/' + COPY }),
  dropCopy: () => rpc('delete_v2', { path: ROOT + '/' + COPY }).catch((e) => { if (!e.missing) throw e; }),
};
function localBackend(root) {
  let d = null; const dir = async () => { try { return d || (d = await root.getDirectoryHandle(DIR)); } catch { throw Object.assign(new Error('予定のフォルダがない'), { missing: true }); } };
  const revOf = (f) => f.lastModified + '-' + f.size, save = async (dd, n, t) => { const h = await dd.getFileHandle(n, { create: true }), w = await h.createWritable(); await w.write(t); await w.close(); return revOf(await h.getFile()); };
  return {
    refreshMs: 10000,
    async list() { const out = new Map(); out.mark = false; for await (const [n, h] of (await dir()).entries()) if (h.kind === 'file') { const k = n.normalize('NFC'); if (k === MARK) out.mark = true; else if (isPart(k)) out.set(k, revOf(await h.getFile())); } return out; },
    async marked() { try { await (await root.getDirectoryHandle(REAL)).getFileHandle(MARK); return true; } catch (e) { if (e.name === 'NotFoundError') return false; throw e; } },
    async read(name) { return (await (await (await dir()).getFileHandle(name)).getFile()).text(); },
    async write(name, text, rev) {
      const dd = await dir(); let now = null; try { now = revOf(await (await dd.getFileHandle(name)).getFile()); } catch (e) { if (e.name !== 'NotFoundError') throw e; }
      if (now !== (rev || null)) throw Object.assign(new Error('ほかで変わっている'), { conflict: true });
      return save(dd, name, text);
    },
    async makeCopy() { const a = await root.getDirectoryHandle(REAL), b = await root.getDirectoryHandle(COPY, { create: true }); for await (const [n, h] of a.entries()) if (h.kind === 'file' && isPart(n.normalize('NFC'))) await save(b, n, await (await h.getFile()).text()); d = null; },
    async dropCopy() { d = null; try { await root.removeEntry(COPY, { recursive: true }); } catch (e) { if (e.name !== 'NotFoundError') throw e; } },
  };
}
let backend = null;
function gate(text, label, act) { $('gateText').textContent = text; $('gateBtn').textContent = label; $('gateBtn').onclick = act; $('gate2').hidden = false; $('grid').hidden = $('month').hidden = $('found').hidden = true; }
async function connect() {
  const kind = lsGet('memue.backend');
  if (kind === 'local') {
    const dir = await store('memue').get('kv', 'dir'); let perm = null;
    try { perm = dir && await dir.queryPermission({ mode: 'readwrite' }); } catch {}
    if (perm === 'granted') return localBackend(dir);
    if (perm) { gate('フォルダ「' + dir.name + '」へのアクセス許可が必要。', '許可', async () => { if (await dir.requestPermission({ mode: 'readwrite' }) === 'granted') location.reload(); }); return null; }
  } else if (kind === 'dropbox' && lsGet('memue.dbx')) return dropboxBackend;
  gate('先にメモの保存先を選ぶ。', 'メモの画面を開く', () => location.replace('index.html')); return null;
}

// ---------- 月ごとのファイル ----------
// 切り替えの合図が変わっていたら、画面を読み直して合わせる。送っていない直しは端末に残る
function turn(on) { if (on === live) return; lsSet('memue.cal.live', on ? '1' : '0'); if (onDevice('memue.cal.live') !== on) return; history.replaceState(null, '', '#' + day); location.reload(); return new Promise(() => {}); }
async function versions() { const r = await backend.list(); if (!practice) await turn(r.mark); return r; }
const mem = new Map(), busy = new Map(); let remote = null; // mem: 名前 → { rev, evs } / remote: いまの版
const put = (name, rev, text) => mem.set(name, { rev, evs: C.parse(text) });
async function load(name) { // 手元の控え → 版が違えば読み直す。中身が変わったら true
  if (busy.has(name)) return busy.get(name);
  const p = (async () => {
    let changed = false;
    if (!mem.has(name)) { const c = await cache.get('files', KEY + name); if (c) { put(name, c.rev, c.text); changed = true; } }
    if (!remote) return changed;
    const rev = remote.get(name), have = mem.get(name);
    if (!rev) { if (!have || have.evs.length) { mem.set(name, { rev: null, evs: [] }); return true; } return changed; } // 予定の無い月
    if (have && have.rev === rev) return changed;
    const text = await backend.read(name); put(name, rev, text); cache.put('files', KEY + name, { rev, text }); return true;
  })();
  busy.set(name, p); try { return await p; } finally { busy.delete(name); }
}
async function pool(names, n) { const q = names.slice(); let any = false; await Promise.all(Array.from({ length: n }, async () => { while (q.length) any = (await load(q.shift())) || any; })); return any; }
const monthOf = (d, k) => { const y = +d.slice(0, 4), m = +d.slice(5, 7) - 1 + k; return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7); };
function monthsIn(from, to) { const out = []; for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = monthOf(m, 1)) out.push(m + '.jsonl'); return out; }
// ---------- 直しの送り出し ----------
// 直しは queue にためて、すぐ画面に出す。送れたものから外す。電波が無いときは端末に残り、つながったときに送る
let queue = [], flushing = null, flushT = 0; const shown = (n) => C.apply((mem.get(n) || { evs: [] }).evs, n, queue);
const keepQueue = () => cache.put('files', KEY + 'queue', queue);
function change(list) { queue.push(...list); keepQueue(); render(); clearTimeout(flushT); flushT = setTimeout(flush, 400); }
function flush() {
  if (flushing || !queue.length || !backend || !editable) return flushing;
  return flushing = (async () => {
    const part = queue.slice(), into = new Set(part.filter((c) => c.after).map((c) => C.fileOf(c.after))), from = part.filter((c) => c.before).map((c) => C.fileOf(c.before));
    if (!remote) remote = await versions();
    for (const f of new Set([...into, ...from])) for (let n = 0; ; n++) { // 入れる側を先に書く。途中で切れても予定は消えない
      await load(f); const have = mem.get(f) || { rev: null, evs: [] }, text = C.write(C.apply(have.evs, f, part));
      if (text === C.write(have.evs)) break;
      try {
        const over = C.lost(have.evs, f, part), rev = await backend.write(f, text, have.rev);
        put(f, rev, text); remote.set(f, rev); cache.put('files', KEY + f, { rev, text });
        if (over.length) await backend.write('控え ' + nowTokyo().replace(/[-:]/g, '').replace('T', '-') + '-' + C.newId() + '.jsonl', C.write(over), null); // ほかの端末で先に直してあった中身
        break;
      } catch (e) { if (!e.conflict || n > 3) throw e; remote = await versions(); }
    }
    queue = queue.slice(part.length); await keepQueue(); if (!queue.length) setStatus('');
  })().catch((e) => { fail(e); if (!e.gate) setStatus('未送信 ' + queue.length + '（' + $('status').textContent + '）', true); }).finally(() => { flushing = null; render(); if (queue.length) { clearTimeout(flushT); flushT = setTimeout(flush, 15000); } });
}

function occ(from, to) { // 表示する期間の予定を1回ずつに開く
  const out = [];
  for (const n of [...monthsIn(from, to), ...ALWAYS]) for (const ev of shown(n)) for (const o of C.expand(ev, from, to)) { o.hol = n === ALWAYS[1]; out.push(o); }
  return out.sort(C.cmp);
}

// ---------- 表示 ----------
let day = nowTokyo().slice(0, 10), view = lsGet('memue.cal.view') || '', scrolled = false, seq = 0;
if (/^#\d{4}-\d\d-\d\d$/.test(location.hash)) { day = location.hash.slice(1); history.replaceState(null, '', location.pathname); }
const mode = () => (view === 'month' ? 'month' : narrow.matches ? (view === 'day' ? 'day' : 'three') : view === 'day' ? 'day' : 'week');
function range() {
  const n = C.num(day), m = mode();
  if (m === 'day') return [n, n]; if (m === 'three') return [n, n + 2]; if (m === 'week') { const a = n - ((C.wd(n) + 6) % 7); return [a, a + 6]; } // 週は月曜から
  const f = C.num(day.slice(0, 7) + '-01'); const a = f - ((C.wd(f) + 6) % 7); return [a, a + 41];
}
const span = (k) => { const [a, z] = range(); return [C.str(a + k * (z - a + 1)), C.str(z + k * (z - a + 1))]; };
async function show() { // 手元にあるものをすぐ出し、足りなければ読んでから出し直す。前後の期間は裏で読んでおく
  const my = ++seq, [a, z] = span(0), names = [...new Set([...monthsIn(a, z), ...ALWAYS])];
  if (names.every((n) => mem.has(n))) render();
  try { if (await pool(names, 6) || !names.every((n) => mem.has(n) && (!remote || (remote.get(n) || null) === mem.get(n).rev))) { if (my === seq) render(); } else if (my === seq && !$('grid').childNodes.length && !$('month').childNodes.length) render(); }
  catch (e) { if (my === seq) { render(); fail(e); } return; }
  if (my !== seq) return;
  const near = [-1, 1].flatMap((k) => monthsIn(...span(k))); pool([...new Set(near)], 3).catch(() => {});
}
function fail(e) { if (e.gate) gate('Dropbox との接続が切れた。', 'メモの画面で接続する', () => location.replace('index.html')); else setStatus(!navigator.onLine ? 'オフライン' : e instanceof TypeError ? 'つながらない' : e.message, navigator.onLine); }
async function sync() { // 版を確かめ、変わったものだけ読み直す
  if (!backend) return;
  try { remote = await versions(); } catch (e) {
    if (!practice || !e.missing) return fail(e);
    try { setStatus('写しを作っている…'); await backend.makeCopy(); remote = await backend.list(); } catch (e2) { return fail(e2); } // 練習の最初だけ
  }
  if (!queue.length) setStatus(''); await show(); flush();
}
const head = (d) => { const w = C.wd(d); return { w, s: C.str(d) }; };
const isDue = (e) => /^\s*[【[（(]?\s*(〆切|〆|締切|締め切り|しめきり)/.test(e.title);
function chip(o, cls) {
  const b = el('button', 'ev ' + (cls || ''), o.ev.title || '（無題）'); b.style.setProperty('--c', colorOf(o.ev)); b.title = o.ev.title;
  if (o.end <= nowTokyo().slice(0, o.end.length)) b.classList.add('past');
  b.occ = o; b.onclick = (e) => { e.stopPropagation(); detail(o); }; if (window.calChip) calChip(b, o); return b;
}
function render() {
  if (window.calInk && calInk()) return; // 予定の中に書いている間は描き直さない（閉じたときに描く）
  if (window.calHold) calHold();
  const m = mode(), [a, z] = range();
  $('gate2').hidden = true; const q = $('find').value.trim();
  $('grid').hidden = m === 'month' || !!q; $('month').hidden = m !== 'month' || !!q; $('found').hidden = !q;
  for (const b of $('spans').children) b.setAttribute('aria-pressed', b.dataset.v === m);
  const A = C.str(a), Z = C.str(z), y = (s) => +s.slice(0, 4) + '年', mo = (s) => +s.slice(5, 7) + '月';
  $('name').textContent = m === 'month' || narrow.matches ? y(day) + mo(day) : y(A) + mo(A) + (A.slice(0, 7) === Z.slice(0, 7) ? '' : '–' + (A.slice(0, 4) === Z.slice(0, 4) ? '' : y(Z)) + mo(Z));
  const list = occ(A, Z); if (m === 'month') drawMonth(list, a); else drawGrid(list, a, z - a + 1);
  if (window.calPainted) calPainted();
}
const long = (o) => o.start.length === 10 || (C.num(o.end) - C.num(o.start)) * 1440 + C.min(o.end) - C.min(o.start) >= 1440; // 終日と、24時間以上のもの
const offDays = (list) => new Set(list.filter((o) => o.ev.off).map((o) => o.start));
function drawGrid(list, a, n) {
  const box = $('grid'), keep = box.scrollTop, today = nowTokyo().slice(0, 10), off = offDays(list), H = parseFloat(getComputedStyle(document.body).getPropertyValue('--hour'));
  box.style.setProperty('--n', n);
  const top = el('div', 'top'), heads = el('div', 'cols'), strip = el('div', 'cols strip'), body = el('div', 'cols body'), axis = el('div', 'axis');
  heads.append(el('span')); body.append(axis);
  for (let h = 1; h < 24; h++) { const s = el('span', '', h); s.style.top = h * H + 'px'; axis.append(s); }
  const cols = [];
  for (let i = 0; i < n; i++) {
    const { w, s } = head(a + i), b = el('button', 'dh' + (w === 0 || off.has(s) ? ' off' : w === 6 ? ' sat' : '') + (s === today ? ' now' : ''));
    b.append(el('b', '', +s.slice(8)), WD[w]); b.onclick = () => go(s, mode() === 'day' ? (narrow.matches ? 'three' : 'week') : 'day'); heads.append(b);
    b.dataset.day = s; const c = el('div', 'col' + (s === today ? ' now' : '')); c.dataset.day = s; cols.push(c); body.append(c);
  }
  // 終日の段：祝日、何日も続くもの、〆、ほかの順。空いている行へ上から詰める
  const rank = (o) => (o.hol ? 0 : C.lastDay(o) > C.num(o.start) ? 1 : isDue(o.ev) ? 2 : 3), rows = [];
  for (const o of list.filter(long).sort((p, q) => rank(p) - rank(q) || C.cmp(p, q))) {
    const i = Math.max(0, C.num(o.start) - a), j = Math.min(n - 1, C.lastDay(o) - a);
    let r = rows.findIndex((u) => { for (let k = i; k <= j; k++) if (u[k]) return false; return true; }); if (r < 0) r = rows.push([]) - 1;
    for (let k = i; k <= j; k++) rows[r][k] = true;
    const b = chip(o, o.hol ? 'hol' + (o.ev.off ? ' off' : '') : isDue(o.ev) ? 'due' : ''); if (isDue(o.ev)) b.textContent = o.ev.title;
    b.style.gridArea = `${r + 1} / ${i + 2} / auto / ${j + 3}`; strip.append(b);
  }
  // 時刻のある予定。日をまたぐものは日ごとに切る。20分以下の用件は細い印にする
  let early = 24 * 60;
  for (let i = 0; i < n; i++) {
    const s = C.str(a + i), todays = [];
    for (const o of list) {
      if (long(o)) continue; const d0 = C.num(o.start), d1 = C.num(o.end); if (d0 > a + i || d1 < a + i) continue;
      const from = d0 < a + i ? 0 : C.min(o.start), to = d1 > a + i ? 1440 : C.min(o.end); if (d1 === a + i && d0 < d1 && to === 0) continue;
      const pin = to - from <= 20 && d0 === d1; todays.push({ o, pin, from, to: Math.max(to, from + 20) }); if (!pin) early = Math.min(early, from);
    }
    for (const x of C.lanes(todays)) {
      const b = chip(x.o, x.pin ? 'pin' : x.to - x.from < 45 ? 'short' : ''), w = 100 / x.lanes;
      b.style.cssText += `top:${x.from / 60 * H}px;height:${(x.to - x.from) / 60 * H}px;left:${x.lane * w}%;width:calc(${w}% - 2px)`;
      if (!x.pin && x.to - x.from >= 75) b.append(el('small', '', x.o.start.slice(11) + (x.o.ev.place ? ' ' + x.o.ev.place : '')));
      cols[i].append(b);
    }
    if (s === today) { const l = el('div', 'nowline'); l.style.top = C.min(nowTokyo()) / 60 * H + 'px'; cols[i].append(l); }
  }
  top.append(heads, strip); box.replaceChildren(top, body);
  if (scrolled) box.scrollTop = keep; else if (mem.size) { box.scrollTop = Math.max(0, Math.min(8 * 60, early) / 60 * H - H / 2); scrolled = true; } // 最初は朝の予定から
}
function drawMonth(list, a) {
  const box = $('month'), today = nowTokyo().slice(0, 10), off = offDays(list), out = [...'月火水木金土日'].map((w) => el('div', 'wd', w)), cells = [];
  for (let i = 0; i < 42; i++) {
    const { w, s } = head(a + i), c = el('div', 'cell' + (s.slice(0, 7) !== day.slice(0, 7) ? ' out' : '') + (s === today ? ' now' : '')), d = el('div', 'd' + (w === 0 || off.has(s) ? ' off' : w === 6 ? ' sat' : ''));
    const hol = list.find((o) => o.ev.off && o.start === s); d.append(el('b', '', +s.slice(8))); if (hol) d.append(' ' + hol.ev.title);
    c.append(d); c.tabIndex = 0; c.setAttribute('role', 'button'); c.setAttribute('aria-label', +s.slice(5, 7) + '月' + +s.slice(8) + '日'); c.onclick = () => go(s, narrow.matches ? 'day' : 'week'); c.onkeydown = (e) => { if (e.key === 'Enter' && e.target === c) c.onclick(); };
    c.dataset.day = s; cells.push([c, list.filter((o) => !o.hol && C.num(o.start) <= a + i && C.lastDay(o) >= a + i)]); out.push(c);
  }
  box.replaceChildren(...out); if (box.hidden) return;
  // 終日を先に、20分以下の用件は後ろに。入りきらない分は数だけ出す
  const low = (o) => (long(o) ? (isDue(o.ev) ? 0 : 1) : C.num(o.start) === C.num(o.end) && C.min(o.end) - C.min(o.start) <= 20 ? 3 : 2), line = narrow.matches ? 15 : 17;
  for (const [c, evs] of cells) {
    evs.sort((p, q) => low(p) - low(q) || C.cmp(p, q)); const room = Math.max(0, Math.floor((c.clientHeight - 21) / line)), n = evs.length <= room ? evs.length : Math.max(0, room - 1);
    for (const o of evs.slice(0, n)) c.append(chip(o, long(o) ? '' : 'timed')); if (evs.length > n) c.append(el('div', 'more', '+' + (evs.length - n)));
  }
}

// ---------- 予定の中身 ----------
const dateText = (s) => `${+s.slice(0, 4)}年${+s.slice(5, 7)}月${+s.slice(8, 10)}日（${WD[C.wd(C.num(s))]}）`;
function when(o) {
  const last = C.str(C.lastDay(o)), d = o.start.slice(0, 10);
  if (o.start.length === 10) return dateText(d) + (last !== d ? ' – ' + dateText(last) : '');
  return dateText(d) + ' ' + o.start.slice(11) + ' – ' + (o.end.slice(0, 10) !== d ? dateText(o.end) + ' ' : '') + o.end.slice(11);
}
function alarmText(o) {
  return o.ev.alarm.map((m) => {
    if (o.start.length === 10) { const t = C.stamp(C.num(o.start), -m), k = C.num(o.start) - C.num(t); return (k === 0 ? '当日' : k === 1 ? '前日' : k + '日前') + ' ' + t.slice(11); }
    return m === 0 ? '時刻ちょうど' : m % 1440 === 0 ? m / 1440 + '日前' : m % 60 === 0 ? m / 60 + '時間前' : m + '分前';
  }).join('、');
}
function ruleText(r) {
  const s = r.step || 1, unit = { day: ['毎日', '日ごと'], week: ['毎週', '週ごと'], month: ['毎月', 'か月ごと'], year: ['毎年', '年ごと'] }[r.freq];
  return (s === 1 ? unit[0] : s + unit[1]) + (r.days ? ' ' + r.days.map((d) => WD[d]).join('・') : '') + (r.until ? '（' + dateText(r.until) + 'まで）' : '');
}
function linked(text) { // 本文の URL だけを押せるようにする
  const p = el('p'); let i = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"「」（）、。]+/g)) { p.append(text.slice(i, m.index)); const a = el('a', '', m[0]); a.href = m[0]; a.target = '_blank'; a.rel = 'noopener noreferrer'; p.append(a); i = m.index + m[0].length; }
  p.append(text.slice(i)); return p;
}
function detail(o) {
  const e = o.ev, out = [el('p', '', when(o))]; $('evTitle').textContent = e.title || '（無題）'; $('evTitle').style.setProperty('--c', colorOf(e));
  if (e.place) out.push(linked(e.place)); if (e.rule) out.push(el('p', 'muted', ruleText(e.rule)));
  if (e.alarm) out.push(el('p', 'muted', '通知：' + alarmText(o))); if (e.guests) out.push(el('p', 'muted', '相手：' + e.guests.join('、'))); if (e.link) out.push(linked(e.link));
  if (e.cal) out.push(el('p', 'muted', 'カレンダー：' + e.cal)); if (e.note) { const n = linked(e.note); n.classList.add('note'); out.push(n); }
  $('evBody').replaceChildren(...out); calOpen(o);
} // 吹き出しの出し入れは calendar-edit.js

// ---------- 検索（このときだけ全部の月を読む） ----------
let findT = 0;
async function search() {
  const q = $('find').value.trim().toLowerCase(); if (!q) return render();
  const draw = () => {
    if ($('find').value.trim().toLowerCase() !== q) return; const today = nowTokyo().slice(0, 10), hits = [];
    for (const n of new Set([...mem.keys(), ...queue.filter((c) => c.after).map((c) => C.fileOf(c.after))])) if (n !== ALWAYS[1]) for (const ev of shown(n)) if ([ev.title, ev.place, ev.note, ...(ev.guests || [])].some((s) => s && s.toLowerCase().includes(q))) {
      const o = (ev.rule && (C.expand(ev, today, C.str(C.num(today) + 400))[0] || C.expand(ev, ev.start.slice(0, 10), today).pop())) || { ev, start: ev.start, end: ev.end }; hits.push(o); // 繰り返しは、次の回（終わっていれば最後の回）
    }
    hits.sort((x, y) => -C.cmp(x, y));
    $('found').replaceChildren(...(hits.length ? hits.slice(0, 300).map((o) => { const li = el('li'); li.append(el('time', '', dateText(o.start)), el('span', '', o.ev.title || '（無題）')); li.onclick = () => { $('find').value = ''; go(o.start.slice(0, 10)); detail(o); }; return li; }) : [el('li', 'muted', '見つからない')]));
  };
  render(); draw();
  if (remote) { const rest = [...remote.keys()].filter((n) => !mem.has(n) || mem.get(n).rev !== remote.get(n)); if (rest.length) { setStatus('全期間を読んでいる…'); try { await pool(rest, 6); setStatus(''); } catch (e) { fail(e); } draw(); } }
}
$('find').oninput = () => { clearTimeout(findT); findT = setTimeout(search, 150); };

// ---------- 操作 ----------
function go(d, v) { if (window.calDone && !calDone()) return; day = d; if (v) { view = v; lsSet('memue.cal.view', v); } if ($('find').value) $('find').value = ''; show(); }
function step(k) { if (mode() === 'month') return go(monthOf(day, k) + '-01'); const [a, z] = range(); go(C.str(C.num(day) + k * (z - a + 1))); }
$('prev').onclick = () => step(-1); $('next').onclick = () => step(1); $('today').onclick = () => { scrolled = false; go(nowTokyo().slice(0, 10)); };
for (const b of $('spans').children) b.onclick = () => go(day, b.dataset.v);
document.addEventListener('keydown', (e) => {
  if (e.target === $('find')) { if (e.key === 'Escape') { $('find').value = ''; $('find').blur(); render(); } return; }
  if (e.ctrlKey || e.altKey || e.metaKey || document.querySelector('dialog[open]') || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  const f = { ArrowLeft: () => step(-1), ArrowRight: () => step(1), t: $('today').onclick, d: () => go(day, 'day'), w: () => go(day, narrow.matches ? 'three' : 'week'), m: () => go(day, 'month'), '/': () => $('find').focus() }[e.key];
  if (f) { e.preventDefault(); f(); }
});
let tx = 0, ty = 0, touch = false; // 横に払うと前後へ
for (const box of [$('grid'), $('month')]) {
  box.addEventListener('touchstart', (e) => { touch = e.touches.length === 1; tx = e.touches[0].clientX; ty = e.touches[0].clientY; }, { passive: true });
  box.addEventListener('touchend', (e) => { const dx = e.changedTouches[0].clientX - tx, dy = e.changedTouches[0].clientY - ty; if (touch && !(window.calBusy && calBusy()) && Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy)) step(dx < 0 ? 1 : -1); touch = false; }, { passive: true });
}
for (const a of document.querySelectorAll('#nav a')) a.addEventListener('click', (e) => { e.preventDefault(); if (!a.hasAttribute('aria-current')) location.replace(a.href); }); // 履歴を積まない
addEventListener('hashchange', () => { if (/^#\d{4}-\d\d-\d\d$/.test(location.hash)) go(location.hash.slice(1)); });
narrow.addEventListener('change', () => show());
let sizeT = 0; addEventListener('resize', () => { clearTimeout(sizeT); sizeT = setTimeout(() => { if (backend && mode() === 'month') render(); }, 150); });

// Android のウィジェットは、メモの画面にある関数を名前で呼ぶ。この画面が出ているときは、メモの画面へ移してから開く
const leave = (hash) => { location.replace('index.html' + hash); return new Promise(() => {}); };
window.showTasks = (on) => { if (on) leave('#tasks'); };
window.openFile = (name) => leave('#' + encodeURIComponent(name));
$('newBtn').onclick = () => leave('#new');

(async () => {
  backend = await connect(); if (!backend) return;
  if (editable) queue = (await cache.get('files', KEY + 'queue')) || [];
  if (practice) backend.marked().then((on) => on && turn(true)).catch(() => {}); // 練習の途中で切り替わったら、本物に移る
  await show(); await sync(); if (window.calReady) calReady();
  setInterval(() => { if (!document.hidden) sync(); }, backend.refreshMs);
  let min = nowTokyo(); setInterval(() => { const t = nowTokyo(); if (t !== min && !document.hidden && !document.querySelector('dialog[open]') && !$('find').value) { min = t; render(); } }, 5000); // 「いま」の線
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); }); addEventListener('online', sync);
})().catch(fail);
if ('serviceWorker' in navigator && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) navigator.serviceWorker.register('sw.js').catch(() => {});
