// Memue の記録の画面。した事と時間を 記録\ の月ごとのファイルに残し、その日の予定と並べて見せる。
// 時計（Garmin）で計ったものは、スマホの Memue が同じファイルに書くので、ここに出てくる。ファイルの形は record-core.js の先頭。
// 直しは queue にためてすぐ画面に出し、送れたものから外す。電波が無いときは端末に残り、つながったときに送る。
'use strict';
const C = MemueCal, R = MemueRec, CFG = window.MEMUE_CONFIG || {}, ROOT = (CFG.root || '').replace(/\/+$/, ''), PLAN = '予定', ALWAYS = '通し.jsonl';
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const WD = '日月火水木金土', setStatus = (s, bad) => { $('status').textContent = $('status').title = s; $('status').classList.toggle('bad', !!bad); };
const now = () => new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 19); // 日本時間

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
const cache = store('memue-rec', ['files']);

// ---------- 読み書き（接続は Memue のメモの画面で済ませたものを使う。calendar.js と同じ作りで、フォルダを二つ扱う） ----------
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
  if (!r.ok) { const t = await r.text(); throw Object.assign(new Error(r.status === 429 ? 'アクセスが集中している' : 'Dropbox とのやり取りに失敗（' + r.status + '）'), { missing: /not_found/.test(t), conflict: r.status === 409 && /conflict/.test(t) }); }
  return r;
}
const headerJson = (o) => JSON.stringify(o).replace(/[\u007f-\uffff]/g, (c) => '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4));
const rpc = async (ep, arg) => (await dbx('https://api.dropboxapi.com/2/files/' + ep, { 'Content-Type': 'application/json' }, JSON.stringify(arg))).json();
const dropboxBackend = {
  refreshMs: 60000,
  async list(dir) { // 名前 → 版。フォルダがまだ無ければ空
    try {
      let r = await rpc('list_folder', { path: ROOT + '/' + dir, limit: 2000 }); const all = r.entries;
      while (r.has_more) { r = await rpc('list_folder/continue', { cursor: r.cursor }); all.push(...r.entries); }
      return new Map(all.filter((e) => e['.tag'] === 'file').map((e) => [e.name.normalize('NFC'), e.rev]));
    } catch (e) { if (e.missing) return new Map(); throw e; }
  },
  async read(dir, name) { return (await dbx('https://content.dropboxapi.com/2/files/download', { 'Dropbox-API-Arg': headerJson({ path: ROOT + '/' + dir + '/' + name }) })).text(); },
  async write(dir, name, text, rev) { // rev の版から変わっていなければ書く。rev が無ければ新しいファイル
    const r = await dbx('https://content.dropboxapi.com/2/files/upload', { 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': headerJson({ path: ROOT + '/' + dir + '/' + name, mode: rev ? { '.tag': 'update', update: rev } : 'add', autorename: false, mute: true }) }, new TextEncoder().encode(text));
    return (await r.json()).rev;
  },
};
function localBackend(root) {
  const revOf = (f) => f.lastModified + '-' + f.size;
  return {
    refreshMs: 10000,
    async list(dir) {
      const out = new Map(); let d; try { d = await root.getDirectoryHandle(dir); } catch (e) { if (e.name === 'NotFoundError') return out; throw e; }
      for await (const [n, h] of d.entries()) if (h.kind === 'file') out.set(n.normalize('NFC'), revOf(await h.getFile())); return out;
    },
    async read(dir, name) { return (await (await (await root.getDirectoryHandle(dir)).getFileHandle(name)).getFile()).text(); },
    async write(dir, name, text, rev) {
      const d = await root.getDirectoryHandle(dir, { create: true }); let have = null; try { have = revOf(await (await d.getFileHandle(name)).getFile()); } catch (e) { if (e.name !== 'NotFoundError') throw e; }
      if (have !== (rev || null)) throw Object.assign(new Error('ほかで変わっている'), { conflict: true });
      const h = await d.getFileHandle(name, { create: true }), w = await h.createWritable(); await w.write(text); await w.close(); return revOf(await h.getFile());
    },
  };
}
let backend = null;
function gate(text, label, act) { $('gateText').textContent = text; $('gateBtn').textContent = label; $('gateBtn').onclick = act; $('gate2').hidden = false; $('both').hidden = $('now').hidden = $('acts').hidden = true; }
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
function fail(e) { if (e.gate) gate('Dropbox との接続が切れた。', 'メモの画面で接続する', () => location.replace('index.html')); else setStatus(!navigator.onLine ? 'オフライン' : e instanceof TypeError ? 'つながらない' : e.message, navigator.onLine); }

// ---------- 中身 ----------
// files: 'フォルダ/名前' → { rev, text }。remote: フォルダ → （名前 → いまの版）
const files = new Map(), remote = new Map(), parsed = new Map();
const textOf = (k) => (files.get(k) || { text: '' }).text;
const lines = (k) => { const f = files.get(k); if (!f) return []; if (!parsed.has(k) || parsed.get(k).f !== f) parsed.set(k, { f, v: R.parse(f.text) }); return parsed.get(k).v; };
function keep(k, rev, text) { files.set(k, { rev, text }); cache.put('files', k, { rev, text }); }
async function load(dir, name) { // 手元の控え → 版が違えば読み直す
  const k = dir + '/' + name; if (!files.has(k)) { const c = await cache.get('files', k); if (c && !files.has(k)) files.set(k, c); }
  const there = remote.get(dir); if (!there) return; const rev = there.get(name) || null, have = files.get(k);
  if (!rev) { if (!have || have.rev) keep(k, null, ''); return; }
  if (!have || have.rev !== rev) keep(k, rev, await backend.read(dir, name));
}
const monthOf = (d, k) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1 + k, 1)).toISOString().slice(0, 7);
const months = () => [...new Set([day, now()].flatMap((d) => [monthOf(d, -1), monthOf(d, 0)]))].map((m) => m + '.jsonl'); // 前の月から続いている記録も拾う
const want = () => [[R.DIR, R.ACTS], ...months().map((n) => [R.DIR, n]), [PLAN, monthOf(day, 0) + '.jsonl'], [PLAN, ALWAYS]];
const conf = () => { try { const c = JSON.parse(textOf(R.DIR + '/' + R.ACTS) || 'null'); if (c && c.acts && c.projects) return c; } catch {} return R.DEFAULTS; };
let queue = [], flushing = null, flushT = 0, day = now().slice(0, 10), undone = null;
if (/^#\d{4}-\d\d-\d\d$/.test(location.hash)) { day = location.hash.slice(1); history.replaceState(null, '', location.pathname); }
const shown = (n) => R.apply(lines(R.DIR + '/' + n), n, queue);
const recs = () => months().flatMap(shown);
const keepQueue = () => cache.put('files', 'queue', queue);

// ---------- 直しの送り出し ----------
function change(list, noUndo) { if (!list.length) return; undone = noUndo ? null : list; queue.push(...list); keepQueue(); render(); clearTimeout(flushT); flushT = setTimeout(flush, 300); }
function flush() {
  if (flushing || !queue.length || !backend) return flushing;
  return flushing = (async () => {
    const part = queue.slice(), into = part.filter((c) => c.after).map((c) => R.fileOf(c.after)), from = part.filter((c) => c.before).map((c) => R.fileOf(c.before));
    for (const f of new Set([...into, ...from])) for (let n = 0; ; n++) { // 入れる側を先に書く。途中で切れても記録は消えない
      if (!remote.has(R.DIR) || n) remote.set(R.DIR, await backend.list(R.DIR));
      await load(R.DIR, f); const k = R.DIR + '/' + f, text = R.write(R.apply(lines(k), f, part)); if (text === textOf(k)) break;
      try { const rev = await backend.write(R.DIR, f, text, files.get(k).rev); remote.get(R.DIR).set(f, rev); keep(k, rev, text); break; } catch (e) { if (!e.conflict || n > 3) throw e; }
    }
    queue = queue.slice(part.length); await keepQueue(); if (!queue.length) setStatus('');
  })().catch((e) => { fail(e); if (!e.gate) setStatus('未送信 ' + queue.length + '（' + $('status').textContent + '）', true); }).finally(() => { flushing = null; render(); if (queue.length) { clearTimeout(flushT); flushT = setTimeout(flush, 15000); } });
}
let syncing = null;
const sync = () => syncing || (syncing = (async () => {
  if (!backend) return;
  const [a, b] = await Promise.all([backend.list(R.DIR), backend.list(PLAN)]); remote.set(R.DIR, a); remote.set(PLAN, b);
  await Promise.all(want().map(([d, n]) => load(d, n))); if (!queue.length) setStatus('');
  render(); const s = R.settle(recs()); if (s.length) change(s, true); flush(); // 時計と画面で同時に動いていたら、先のものを閉じる
})().catch((e) => { render(); fail(e); }).finally(() => { syncing = null; }));

// ---------- 表示 ----------
const look = (e) => R.look(e, conf(), C.COLORS);
const ink = (hex) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)); return r * 0.3 + g * 0.59 + b * 0.11 > 165 ? '#24221e' : '#fff'; }; // 明るい色の上では黒い字
const clock = (m) => Math.floor(m / 60) + ':' + String(Math.round(m % 60)).padStart(2, '0');
let scrolled = '';
function tick() {
  const r = R.running(recs()); $('now').classList.toggle('on', !!r); $('stopBtn').disabled = !r;
  if (!r) { $('nowName').textContent = $('nowProj').textContent = ''; $('nowTime').textContent = '0:00:00'; $('now').style.removeProperty('--c'); return; }
  const l = look(r); $('now').style.setProperty('--c', l.color); $('nowName').textContent = l.name; $('nowProj').textContent = l.project; $('nowTime').textContent = R.hms(Math.max(0, R.sec(now()) - R.sec(r.start)));
}
function render() {
  if (!backend) return; const cf = conf(), all = recs(), r = R.running(all);
  $('name').textContent = `${+day.slice(5, 7)}月${+day.slice(8)}日（${WD[C.wd(C.num(day))]}）`; $('undoBtn').disabled = !undone; tick();
  $('acts').replaceChildren(...cf.acts.filter((a) => !a.off).map((a) => { const l = look({ act: a.id }), b = el('button', '', a.name); b.style.setProperty('--c', l.color); b.title = l.project; const on = !!r && r.act === a.id; b.setAttribute('aria-pressed', on); b.onclick = () => { if (!on) { change(R.start(recs(), { act: a.id }, now())); toToday(); } }; return b; }));
  drawDay(all); drawSum(all);
}
function drawDay(all) {
  const box = $('grid'), H = parseFloat(getComputedStyle(document.body).getPropertyValue('--hour')), n = C.num(day), t = now(), isToday = t.slice(0, 10) === day, top = el('div', 'cols top'), body = el('div', 'cols body'), axis = el('div', 'axis'), plan = el('div', 'col'), mine = el('div', 'col mine');
  top.append(el('span'), el('div', 'dh', '予定'), el('div', 'dh', '記録')); body.append(axis, plan, mine);
  for (let h = 1; h < 24; h++) { const s = el('span', '', h); s.style.top = h * H + 'px'; axis.append(s); }
  const put = (col, b, from, to, x) => { const w = 100 / x.lanes; b.style.cssText += `top:${from / 60 * H}px;height:${Math.max(15, (to - from) / 60 * H)}px;left:${x.lane * w}%;width:calc(${w}% - 2px)`; col.append(b); };
  const plans = [monthOf(day, 0) + '.jsonl', ALWAYS].flatMap((f) => lines(PLAN + '/' + f)).flatMap((ev) => C.expand(ev, day, day)).filter((o) => o.start.length > 10);
  const pl = plans.map((o) => ({ o, from: C.num(o.start) < n ? 0 : C.min(o.start), to: C.num(o.end) > n ? 1440 : C.min(o.end) })).filter((x) => x.to - x.from > 20); // 20分以下の用件は覚え書きなので出さない
  for (const x of C.lanes(pl)) { const b = el('button', 'ev', x.o.ev.title || '（無題）'); b.style.setProperty('--c', C.COLORS[x.o.ev.color] || '#4285f4'); b.onclick = () => openRec(null, { title: x.o.ev.title, color: x.o.ev.color, from: x.from, to: x.to }); put(plan, b, x.from, x.to, x); }
  const parts = R.onDay(all, day, t);
  for (const g of R.gaps(parts, 15)) { const b = el('button', 'gap', '＋'); b.setAttribute('aria-label', clock(g.from) + ' から ' + clock(g.to) + ' を足す'); b.onclick = (e) => { e.stopPropagation(); openRec(null, g); }; put(mine, b, g.from, g.to, { lane: 0, lanes: 1 }); }
  for (const x of C.lanes(parts)) { const l = look(x.e), b = el('button', 'ev done' + (x.e.end ? '' : ' live'), l.name); b.style.setProperty('--c', l.color); b.style.color = ink(l.color); b.append(el('small', '', x.e.start.slice(11, 16).replace(/^0/, '') + '–' + (x.e.end ? x.e.end.slice(11, 16).replace(/^0/, '') : ''))); b.onclick = (e) => { e.stopPropagation(); openRec(x.e); }; put(mine, b, x.from, x.to, x); }
  mine.onclick = (e) => { if (e.target !== mine) return; const m = Math.floor((e.clientY - mine.getBoundingClientRect().top) / H * 4) * 15; openRec(null, { from: m, to: Math.min(1439, m + 60) }); };
  if (isToday) { const l = el('div', 'nowline'); l.style.top = C.min(t) / 60 * H + 'px'; body.append(l); }
  const at = box.scrollTop; box.replaceChildren(top, body);
  if (scrolled === day) box.scrollTop = at; else { const first = Math.min(...parts.map((x) => x.from), ...pl.map((x) => x.from), 480); box.scrollTop = Math.max(0, (isToday ? Math.max(first, C.min(t) - 300) : first) / 60 * H - H / 2); scrolled = day; }
}
function drawSum(all) {
  const list = R.totals(R.onDay(all, day, now()), conf(), C.COLORS), sum = list.reduce((s, x) => s + x.sec, 0);
  $('sum').replaceChildren(el('b', 'all', R.hm(sum)), ...list.map((t) => { const g = el('div', 'g'), row = (a, s) => { const p = el('p'); p.append(el('span', '', a), el('span', '', R.hm(s))); return p; }; g.style.setProperty('--c', t.color); g.append(row(t.name, t.sec), ...t.acts.map(([a, s]) => row(a, s))); return g; }));
}

// ---------- 記録を足す・直す ----------
let cur = null, preset = null;
function fillProj(sel, pid, none) { sel.replaceChildren(...(none ? [new Option('（なし）', '')] : []), ...conf().projects.filter((p) => !p.off || p.id === pid).map((p) => new Option(p.name, p.id))); sel.value = pid || (none ? '' : sel.options[0]?.value || ''); }
const actNamed = (s) => conf().acts.find((a) => a.name === s && !a.off) || conf().acts.find((a) => a.name === s);
function openRec(e, p) { // e があれば直す。無ければ p の時刻（分）で新しく
  cur = e; preset = p || {}; const l = e ? look(e) : null, t = (m) => (m == null ? '' : C.stamp(0, Math.min(1439, Math.round(m))).slice(11));
  $('fNames').replaceChildren(...conf().acts.filter((a) => !a.off).map((a) => new Option(a.name)));
  $('fName').value = e ? (e.act ? l.name : e.title || '') : p.title || ''; fillProj($('fProj'), l ? l.pid : actNamed($('fName').value)?.project, true); lock();
  $('fDay').value = e ? e.start.slice(0, 10) : day; $('fFrom').value = e ? e.start.slice(11, 16) : t(p.from); $('fTo').value = e ? (e.end || '').slice(11, 16) : t(p.to); $('fTo').required = !e || !!e.end;
  $('fDel').hidden = !e; $('fNow').hidden = !!e || !p.title; $('fErr').textContent = ''; $('recDlg').showModal(); if (!e && !p.title) $('fName').focus(); else document.activeElement.blur();
}
const lock = () => { const a = actNamed($('fName').value.trim()); $('fProj').disabled = !!a; if (a) fillProj($('fProj'), a.project, true); }; // 活動の名前なら、プロジェクトは活動の側で決まる
$('fName').oninput = lock;
const what = () => { const name = $('fName').value.trim(), a = actNamed(name); if (a) return { act: a.id, title: null, project: null, color: null }; return { act: null, title: name, project: $('fProj').value || null, color: $('fProj').value ? null : (cur ? cur.color : preset.color) || null }; };
$('recForm').onsubmit = (ev) => {
  ev.preventDefault(); const d = $('fDay').value, a = $('fFrom').value, z = $('fTo').value, err = (s) => { $('fErr').textContent = s; };
  if (!$('fName').value.trim()) return err('名前を書く');
  const same = (old, s) => (old && old.slice(0, 16) === s ? old : s + ':00'), start = same(cur && cur.start, d + 'T' + a); let end = null; // 変えていない時刻は、秒まで元のまま
  if (z) { end = same(cur && cur.end, (z < a ? C.str(C.num(d) + 1) : d) + 'T' + z); if (end <= start) return err('終わりが始まりと同じ'); if (end > now() && !(cur && cur.end === end)) return err('まだ来ていない時刻'); } else if (start > now()) return err('まだ来ていない時刻');
  const after = R.tidy({ ...(cur || { id: R.newId() }), ...what(), start, end }); $('recDlg').close(); if (!cur || JSON.stringify(R.tidy(cur)) !== JSON.stringify(after)) change([{ before: cur, after }]); if (d !== day) go(d);
};
$('fDel').onclick = () => { $('recDlg').close(); change([{ before: cur, after: null }]); };
$('fNow').onclick = () => { if (!$('fName').value.trim()) return; $('recDlg').close(); change(R.start(recs(), R.tidy(what()), now())); toToday(); };
$('fCancel').onclick = () => $('recDlg').close();
$('stopBtn').onclick = () => change(R.stop(recs(), now()));
const back = () => { if (undone) change(R.undo(undone), true); };
$('undoBtn').onclick = back;

// ---------- 活動とプロジェクトを決める ----------
let draft = null, base = null; const BELLS = [0, 5, 10, 15, 20, 25, 30, 45, 50, 60, 90, 120], rid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
const swap = (list, x, k) => { const on = list.filter((y) => !y.off && (x.project === undefined || y.project === x.project)), o = on[on.indexOf(x) + k]; if (!o) return; const i = list.indexOf(x), j = list.indexOf(o); [list[i], list[j]] = [list[j], list[i]]; drawConf(); };
function drawConf() {
  const btn = (t, label, f, dis) => { const b = el('button', 'mini', t); b.type = 'button'; b.setAttribute('aria-label', label); b.title = label; b.disabled = !!dis; b.onclick = f; return b; };
  const name = (x, label) => { const i = el('input'); i.value = x.name; i.setAttribute('aria-label', label); i.oninput = () => { x.name = i.value; }; if (!x.name) i.dataset.fresh = 1; return i; };
  const ps = draft.projects.filter((p) => !p.off);
  $('confList').replaceChildren(...ps.map((p, pi) => {
    const s = el('section'), h = el('div', 'ph'), mine = draft.acts.filter((a) => !a.off && a.project === p.id); s.style.setProperty('--c', C.COLORS[p.color]);
    h.append(name(p, 'プロジェクトの名前'), btn('↑', '上へ', () => swap(draft.projects, p, -1), !pi), btn('×', '使わない', () => { p.off = true; drawConf(); }, mine.length));
    const dots = el('div', 'dots'); dots.setAttribute('role', 'radiogroup'); dots.setAttribute('aria-label', '色');
    for (const [k, v] of Object.entries(C.COLORS)) { const b = el('button'); b.type = 'button'; b.setAttribute('role', 'radio'); b.setAttribute('aria-label', '色 ' + k); b.setAttribute('aria-checked', String(p.color) === k); b.style.setProperty('--c', v); b.onclick = () => { p.color = +k; drawConf(); }; dots.append(b); }
    s.append(h, dots, ...mine.map((a, i) => {
      const r = el('div', 'ar'), bell = el('select'), proj = el('select'); bell.setAttribute('aria-label', '知らせるまでの時間'); proj.setAttribute('aria-label', 'プロジェクト');
      bell.append(...[...new Set([...BELLS, a.bell || 0])].sort((x, y) => x - y).map((m) => new Option(m ? m + '分で振動' : '知らせない', m))); bell.value = a.bell || 0; bell.onchange = () => { a.bell = +bell.value; };
      proj.append(...ps.map((q) => new Option(q.name, q.id))); proj.value = a.project; proj.onchange = () => { a.project = proj.value; drawConf(); };
      r.append(name(a, '活動の名前'), proj, bell, btn('↑', '上へ', () => swap(draft.acts, a, -1), !i), btn('×', '使わない', () => { a.off = true; drawConf(); })); return r;
    }), btn('＋ 活動', p.name + ' に活動を足す', () => { draft.acts.push({ id: rid('a'), name: '', project: p.id, bell: 0 }); drawConf(); }));
    return s;
  }));
  $('confList').querySelector('[data-fresh]')?.focus();
}
$('confBtn').onclick = () => { base = textOf(R.DIR + '/' + R.ACTS); draft = JSON.parse(JSON.stringify(conf())); $('cErr').textContent = ''; drawConf(); $('confDlg').showModal(); document.activeElement.blur(); };
$('cAdd').onclick = () => { const used = new Set(draft.projects.filter((p) => !p.off).map((p) => p.color)); draft.projects.push({ id: rid('p'), name: '', color: [7, 2, 5, 1, 4, 11, 8, 9, 6, 3, 10].find((c) => !used.has(c)) || 8 }); drawConf(); };
$('cCancel').onclick = () => $('confDlg').close();
async function saveConf(c) { const k = R.DIR + '/' + R.ACTS, text = JSON.stringify(c, null, 1) + '\n'; if (!remote.has(R.DIR)) remote.set(R.DIR, await backend.list(R.DIR)); const rev = await backend.write(R.DIR, R.ACTS, text, remote.get(R.DIR).get(R.ACTS) || null); remote.get(R.DIR).set(R.ACTS, rev); keep(k, rev, text); }
$('confForm').onsubmit = async (ev) => {
  ev.preventDefault(); const err = (s) => { $('cErr').textContent = s; }, tidy = (x) => { x.name = x.name.trim(); return x; }, live = (l) => l.map(tidy).filter((x) => !x.off);
  draft.acts = draft.acts.filter((a) => a.off || a.name.trim()); const names = live(draft.acts).map((a) => a.name); // 名前の無い活動は捨てる
  if (live(draft.projects).some((p) => !p.name)) return err('プロジェクトの名前を書く'); if (new Set(names).size !== names.length) return err('同じ名前の活動がある');
  try { await saveConf(draft); $('confDlg').close(); setStatus(''); render(); }
  catch (e) { if (e.conflict) { await sync(); err(base === textOf(R.DIR + '/' + R.ACTS) ? 'もう一度「保存」を押す' : 'ほかの端末で変わっている。閉じて開き直す'); } else err(navigator.onLine ? e.message : 'オフライン'); }
};

// ---------- 操作 ----------
function go(d) { day = d; undone = null; render(); Promise.all(want().map(([a, b]) => load(a, b))).then(render, fail); }
const toToday = () => { const d = now().slice(0, 10); if (day !== d) go(d); }, step = (k) => go(C.str(C.num(day) + k));
$('prev').onclick = () => step(-1); $('next').onclick = () => step(1); $('today').onclick = () => { scrolled = ''; go(now().slice(0, 10)); };
document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]') || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  if (e.ctrlKey && e.key === 'z') { e.preventDefault(); return back(); } if (e.ctrlKey || e.altKey || e.metaKey) return;
  const f = { ArrowLeft: () => step(-1), ArrowRight: () => step(1), t: $('today').onclick }[e.key]; if (f) { e.preventDefault(); f(); }
});
let tx = 0, ty = 0; // 横に払うと前後の日へ
$('grid').addEventListener('touchstart', (e) => { tx = e.touches[0].clientX; ty = e.touches[0].clientY; }, { passive: true });
$('grid').addEventListener('touchend', (e) => { const dx = e.changedTouches[0].clientX - tx, dy = e.changedTouches[0].clientY - ty; if (Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy)) step(dx < 0 ? 1 : -1); }, { passive: true });
for (const a of document.querySelectorAll('#nav a')) a.addEventListener('click', (e) => { e.preventDefault(); if (!a.hasAttribute('aria-current')) location.replace(a.href); }); // 履歴を積まない
// Android のウィジェットは、メモの画面にある関数を名前で呼ぶ。この画面が出ているときは、メモの画面へ移してから開く
const leave = (hash) => { location.replace('index.html' + hash); return new Promise(() => {}); };
window.showTasks = (on) => { if (on) leave('#tasks'); }; window.openFile = (name) => leave('#' + encodeURIComponent(name)); window.openDiary = () => leave('#diary'); $('newBtn').onclick = () => leave('#new');

(async () => {
  backend = await connect(); if (!backend) return;
  queue = (await cache.get('files', 'queue')) || []; await Promise.all(want().map(([d, n]) => load(d, n))); render(); await sync();
  if (remote.has(R.DIR) && !remote.get(R.DIR).has(R.ACTS)) await saveConf(R.DEFAULTS).catch(() => {}); // 最初に一度だけ。時計もこれを読む
  setInterval(() => { if (!document.hidden) sync(); }, backend.refreshMs);
  let min = now().slice(0, 16); setInterval(() => { if (document.hidden) return; tick(); const t = now().slice(0, 16); if (t !== min) { min = t; render(); } }, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); }); addEventListener('online', sync);
})().catch(fail);
// 更新（update.js）：書きかけ・送りかけと、開き直す日
window.memueBusy = () => !!(queue.length || flushing || cur); window.memueKeep = () => '#' + day;
