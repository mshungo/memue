// Memue — Markdownメモエディタ。保存先は Dropbox API か、このPCのローカルフォルダ。
'use strict';
const CFG = window.MEMUE_CONFIG || {};
const ROOT = (CFG.root || '').replace(/\/+$/, '');
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const pathOf = (name) => ROOT + '/' + name;
const bare = (name) => name.replace(/\.md$/i, '');
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };

// ---------- 端末内の保存領域 (IndexedDB) ----------
// texts: 本文キャッシュ / kv: ローカルフォルダのハンドルなど
const idb = (() => {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('memue', 2);
    r.onupgradeneeded = () => { for (const s of ['texts', 'kv']) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const run = async (store, mode, fn, fallback) => {
    try { const s = (await open()).transaction(store, mode).objectStore(store); return await new Promise((res, rej) => fn(s, res, rej)); } catch { return fallback; }
  };
  const simple = (store, mode, op) => run(store, mode, (s, res, rej) => { const q = op(s); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  return {
    get: (store, k) => simple(store, 'readonly', (s) => s.get(k)),
    put: (store, k, v) => simple(store, 'readwrite', (s) => s.put(v, k)),
    del: (store, k) => simple(store, 'readwrite', (s) => s.delete(k)),
    clear: (store) => simple(store, 'readwrite', (s) => s.clear()),
    all: (store) => run(store, 'readonly', (s, res, rej) => { const k = s.getAllKeys(), v = s.getAll(); v.onsuccess = () => res(k.result.map((key, i) => [key, v.result[i]])); v.onerror = () => rej(v.error); }, []),
  };
})();

// ---------- テキストの変換（元ファイルの改行コード・BOMを維持） ----------
function decodeBuf(buf) {
  const bom = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const raw = new TextDecoder('utf-8').decode(buf);
  return { bom, crlf: raw.includes('\r\n'), text: raw.replace(/\r\n/g, '\n') };
}
function encodeText(text, fmt) {
  let out = text.replace(/\r\n/g, '\n');
  if (fmt && fmt.crlf) out = out.replace(/\n/g, '\r\n');
  if (fmt && fmt.bom) out = '﻿' + out;
  return new TextEncoder().encode(out);
}
const conflictErr = () => Object.assign(new Error('conflict'), { status: 409, summary: 'path/conflict' });
const isConflict = (e) => e.status === 409 && /conflict/.test(e.summary || '');

// ---------- Dropbox 認証 (OAuth 2 PKCE・シークレット不要) ----------
const LS = 'memue.dbx';
let auth = null;
try { auth = JSON.parse(lsGet(LS) || 'null'); } catch {}
const saveAuth = () => lsSet(LS, auth ? JSON.stringify(auth) : null);
const redirectUri = location.origin + location.pathname;
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function login() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  sessionStorage.setItem('memue.pkce', JSON.stringify({ verifier, state }));
  const u = new URL('https://www.dropbox.com/oauth2/authorize');
  u.search = new URLSearchParams({
    client_id: CFG.appKey, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256',
    token_access_type: 'offline', redirect_uri: redirectUri, state,
  });
  location.href = u;
}
async function tokenReq(params) {
  const r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', body: new URLSearchParams(Object.assign({ client_id: CFG.appKey }, params)) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error_description || j.error || '認証に失敗しました'); e.status = r.status; throw e; }
  return j;
}
async function finishLogin(code, state) {
  let pk = null; try { pk = JSON.parse(sessionStorage.getItem('memue.pkce')); } catch {}
  sessionStorage.removeItem('memue.pkce');
  if (!pk || pk.state !== state) throw new Error('認証の照合に失敗しました。もう一度接続してください。');
  const j = await tokenReq({ grant_type: 'authorization_code', code, code_verifier: pk.verifier, redirect_uri: redirectUri });
  auth = { refresh: j.refresh_token, access: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  saveAuth();
}
let refreshing = null;
async function accessToken() {
  if (!auth) throw signedOut();
  if (auth.access && Date.now() < auth.exp - 60000) return auth.access;
  refreshing = refreshing || (async () => {
    try {
      const j = await tokenReq({ grant_type: 'refresh_token', refresh_token: auth.refresh });
      auth.access = j.access_token; auth.exp = Date.now() + j.expires_in * 1000; saveAuth();
    } catch (e) { if (e.status === 400 || e.status === 401) throw signedOut(); throw e; }
    finally { refreshing = null; }
  })();
  await refreshing;
  return auth.access;
}
function signedOut() { // 接続が無効になった（Dropbox側で解除された等）
  auth = null; saveAuth();
  if (!$('app').hidden) location.reload();
  return new Error('Dropbox との接続が切れました。再接続してください。');
}

// ---------- 保存先 1: Dropbox API ----------
// HTTPヘッダに入れるJSONは非ASCII文字を \uXXXX にエスケープする必要がある
const headerJson = (o) => JSON.stringify(o).replace(/[\u007f-￿]/g, (c) => '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4));
async function dbx(url, init, retry) {
  const token = await accessToken();
  init.headers = Object.assign({}, init.headers, { Authorization: 'Bearer ' + token });
  const r = await fetch(url, init);
  if (r.status === 401 && !retry) { auth.access = null; return dbx(url, init, true); }
  if (r.status === 401) throw signedOut();
  if (!r.ok) {
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
    const e = new Error(r.status === 429 ? 'アクセスが集中しています。少し待ってください。' : (j && j.error_summary) || t || r.statusText);
    e.status = r.status; e.summary = (j && j.error_summary) || ''; throw e;
  }
  return r;
}
async function rpc(endpoint, arg) {
  const init = { method: 'POST' };
  if (arg !== null) { init.headers = { 'Content-Type': 'application/json' }; init.body = JSON.stringify(arg); }
  const r = await dbx('https://api.dropboxapi.com/2/' + endpoint, init);
  return r.json().catch(() => ({}));
}
const dropboxBackend = {
  kind: 'dropbox', label: 'Dropbox', refreshMs: 60000,
  async list() {
    let r = await rpc('files/list_folder', { path: ROOT, limit: 2000 });
    const out = r.entries;
    while (r.has_more) { r = await rpc('files/list_folder/continue', { cursor: r.cursor }); out.push(...r.entries); }
    return out.filter((e) => e['.tag'] === 'file' && (/\.md$/i.test(e.name) || e.name === TAGS_FILE))
      .map((e) => ({ name: e.name, rev: e.rev, mtime: Date.parse(e.client_modified || e.server_modified), size: e.size }));
  },
  async download(name) {
    const r = await dbx('https://content.dropboxapi.com/2/files/download', { method: 'POST', headers: { 'Dropbox-API-Arg': headerJson({ path: pathOf(name) }) } });
    const buf = new Uint8Array(await r.arrayBuffer());
    let rev = null; try { rev = JSON.parse(r.headers.get('dropbox-api-result')).rev; } catch {}
    if (!rev) { const f = files.find((x) => x.name === name); rev = f ? f.rev : (await rpc('files/get_metadata', { path: pathOf(name) })).rev; }
    return Object.assign({ rev }, decodeBuf(buf));
  },
  // mode: 'add'(新規) | 'overwrite'(強制) | {update: rev}(revが一致する場合のみ)
  async upload(name, text, mode, fmt) {
    const r = await dbx('https://content.dropboxapi.com/2/files/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': headerJson({ path: pathOf(name), mode: mode.update ? { '.tag': 'update', update: mode.update } : mode, autorename: false, mute: true }) },
      body: encodeText(text, fmt),
    });
    const m = await r.json();
    return { rev: m.rev, mtime: Date.parse(m.client_modified || m.server_modified) || Date.now() };
  },
  async move(from, to) {
    const r = await rpc('files/move_v2', { from_path: pathOf(from), to_path: pathOf(to), autorename: false });
    return { name: r.metadata.name, rev: r.metadata.rev };
  },
  remove: (name) => rpc('files/delete_v2', { path: pathOf(name) }),
  async stat(name) { // 1ファイルだけの版を調べる（無ければ null）。一覧を全部取るより軽い
    try { const m = await rpc('files/get_metadata', { path: pathOf(name) }); return m['.tag'] === 'file' ? { name: m.name, rev: m.rev, mtime: Date.parse(m.client_modified || m.server_modified) } : null; }
    catch (e) { if (e.status === 409) return null; throw e; }
  },
  async disconnect() { try { await rpc('auth/token/revoke', null); } catch {} auth = null; saveAuth(); },
};

// ---------- 保存先 2: このPCのフォルダ（File System Access API。通信なしで高速） ----------
function localBackend(dir) {
  const revOf = (f) => f.lastModified + '-' + f.size;
  const fileOf = async (name) => { try { return await (await dir.getFileHandle(name)).getFile(); } catch (e) { if (e.name === 'NotFoundError') return null; throw e; } };
  const write = async (name, data) => { const h = await dir.getFileHandle(name, { create: true }); const w = await h.createWritable(); await w.write(data); await w.close(); return h.getFile(); };
  return {
    kind: 'local', label: 'ローカル: ' + dir.name, refreshMs: 10000,
    async list() {
      const out = [];
      for await (const [name, h] of dir.entries()) {
        if (h.kind !== 'file' || !(/\.md$/i.test(name) || name === TAGS_FILE)) continue;
        const f = await h.getFile(); out.push({ name, rev: revOf(f), mtime: f.lastModified, size: f.size });
      }
      return out;
    },
    async download(name) {
      const f = await fileOf(name); if (!f) throw new Error('ファイルが見つかりません');
      return Object.assign({ rev: revOf(f) }, decodeBuf(new Uint8Array(await f.arrayBuffer())));
    },
    async upload(name, text, mode, fmt) {
      const old = await fileOf(name);
      if (mode === 'add' && old) throw conflictErr();
      if (mode.update && (!old || revOf(old) !== mode.update)) throw conflictErr();
      const f = await write(name, encodeText(text, fmt));
      return { rev: revOf(f), mtime: f.lastModified };
    },
    async move(from, to) {
      if (from.toLowerCase() !== to.toLowerCase() && (await fileOf(to))) throw conflictErr();
      const h = await dir.getFileHandle(from);
      try { await h.move(to); } catch { await write(to, await (await h.getFile()).arrayBuffer()); await dir.removeEntry(from); }
      return { name: to, rev: revOf(await fileOf(to)) };
    },
    remove: (name) => dir.removeEntry(name),
    async stat(name) { const f = await fileOf(name); return f ? { name, rev: revOf(f), mtime: f.lastModified } : null; },
    async disconnect() { await idb.del('kv', 'dir'); },
    // フォルダがまだ実在するか（移動・削除されると、覚えているハンドルは使えなくなる）
    async exists() { try { for await (const _ of dir.keys()) break; return true; } catch { return false; } },
    lostMsg: 'フォルダ「' + dir.name + '」が見つかりません（移動または削除されたようです）。本文をコピーしてから再読み込みし、Dropbox/Apps/Memu-mshun を選び直してください。',
  };
}

// ---------- 状態 ----------
let backend = null;
let files = [], cur = null; // cur = {name, rev, dirty, bom, crlf}
const texts = new Map();    // name -> {rev, text, bom, crlf}  本文キャッシュ（検索・一覧の見出し・即時表示用）
let saveTimer = null, saving = null;
const setText = (name, o) => { texts.set(name, o); idb.put('texts', name, o); clearTimeout(retagTimer); retagTimer = setTimeout(retag, 400); };
let retagTimer = null;
const dropText = (name) => { texts.delete(name); idb.del('texts', name); };
const saveFilesCache = () => lsSet('memue.files', JSON.stringify(files));
const clearCaches = async () => { await idb.clear('texts'); lsSet('memue.files', null); lsSet(GCACHE, null); lsSet(GAUTO, null); };

const SORTS = {
  'mtime-desc': (a, b) => b.mtime - a.mtime,
  'mtime-asc': (a, b) => a.mtime - b.mtime,
  'name-desc': (a, b) => b.name.localeCompare(a.name, 'ja', { numeric: true }),
  'name-asc': (a, b) => a.name.localeCompare(b.name, 'ja', { numeric: true }),
};
let sortKey = SORTS[lsGet('memue.sort')] ? lsGet('memue.sort') : 'mtime-desc';

// 編集欄（素の textarea。軽さと日本語入力の安定を優先）
const editor = {
  get: () => $('ed').value,
  set(text) { $('ed').value = text; $('ed').scrollTop = 0; $('ed').setSelectionRange(0, 0); },
  focus: () => $('ed').focus(),
  // 他で変わった内容に差し替える。カーソルと見ている場所は動かさない
  swap(text) {
    const ed = $('ed'); if (ed.value === text) return;
    const a = Math.min(ed.selectionStart, text.length), b = Math.min(ed.selectionEnd, text.length), top = ed.scrollTop;
    ed.value = text; ed.setSelectionRange(a, b); ed.scrollTop = top;
  },
};
let edComposing = false; // 日本語の変換中。この間は編集欄に触らない
$('ed').addEventListener('compositionstart', () => { edComposing = true; });
$('ed').addEventListener('compositionend', () => { edComposing = false; });
$('ed').addEventListener('blur', () => { edComposing = false; });
$('ed').oninput = () => {
  if (!cur) return;
  if (cur.phone) return phoneInput();
  cur.dirty = true; setStatus('未保存');
  clearTimeout(saveTimer); saveTimer = setTimeout(save, backend.kind === 'local' ? 600 : 1500);
};
$('ed').onkeydown = (e) => { // Tabでインデント
  if (e.key !== 'Tab' || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
  e.preventDefault();
  const t = e.target; t.setRangeText('  ', t.selectionStart, t.selectionEnd, 'end'); t.dispatchEvent(new Event('input'));
};

function firstLine(text) {
  for (const l of text.split('\n')) { const t = l.replace(/^#+\s*/, '').trim(); if (t && t !== '---') return t.slice(0, 80); }
  return '';
}

// ---------- 起動・保存先の選択 ----------
const canLocal = 'showDirectoryPicker' in window;
async function boot() {
  const q = new URLSearchParams(location.search);
  if (q.has('code') || q.has('error')) {
    history.replaceState(null, '', location.pathname);
    try { if (q.has('error')) throw new Error('接続がキャンセルされました。'); await finishLogin(q.get('code'), q.get('state')); lsSet('memue.backend', 'dropbox'); }
    catch (e) { $('gateErr').textContent = e.message; }
  }
  const kind = lsGet('memue.backend');
  let regrant = null, lost = null;
  if (kind === 'local' && canLocal) {
    const dir = await idb.get('kv', 'dir');
    if (dir) {
      let perm = null;
      try { perm = await dir.queryPermission({ mode: 'readwrite' }); } catch {}
      if (perm === null) lost = dir;
      else if (perm !== 'granted') regrant = dir;
      else if (await localBackend(dir).exists()) backend = localBackend(dir);
      else lost = dir;
    }
  } else if (kind === 'dropbox' && auth) backend = dropboxBackend;
  if (backend) return startApp();

  // 保存先の選択画面
  $('gate').hidden = false;
  $('localBtn').hidden = !canLocal;
  if ($('localHint')) $('localHint').hidden = !canLocal; // 古い index.html がキャッシュから出た場合は無い
  if (!CFG.appKey) $('loginBtn').hidden = true;
  if (regrant) {
    $('gateMsg').textContent = 'フォルダ「' + regrant.name + '」へのアクセス許可が必要です。';
    $('regrantBtn').hidden = false;
    $('regrantBtn').onclick = async () => { if ((await regrant.requestPermission({ mode: 'readwrite' })) === 'granted') location.reload(); };
  }
  if (lost) {
    $('gateMsg').textContent = '前に選んだフォルダ「' + lost.name + '」が見つかりません。下のボタンで選び直してください。';
    $('localBtn').textContent = 'フォルダを選び直す';
  }
}
$('loginBtn').onclick = async () => {
  try { if (auth) { await clearCaches(); lsSet('memue.backend', 'dropbox'); location.reload(); } else await login(); }
  catch (e) { $('gateErr').textContent = e.message; }
};
$('localBtn').onclick = async () => {
  try {
    const dir = await showDirectoryPicker({ mode: 'readwrite', id: 'memue' });
    await idb.put('kv', 'dir', dir); await clearCaches(); lsSet('memue.backend', 'local'); location.reload();
  } catch (e) { if (e.name !== 'AbortError') $('gateErr').textContent = e.message; }
};
$('switchBtn').onclick = async () => { // 接続は保ったまま、保存先の選択画面に戻る
  if (!(await flush())) return;
  if (cur) cur.dirty = false; lsSet('memue.backend', null); await clearCaches(); location.href = location.pathname;
};
$('logoutBtn').onclick = async () => {
  if (cur && cur.dirty && !(await save()) && !confirm('保存できていない変更があります。破棄して解除しますか？')) return;
  if (!confirm(backend.kind === 'local' ? 'このフォルダとの接続を解除しますか？（ファイルは消えません）' : 'このデバイスと Dropbox の接続を解除しますか？')) return;
  await backend.disconnect(); await clearCaches(); lsSet('memue.backend', null);
  if (cur) cur.dirty = false; location.href = location.pathname;
};

async function startApp() {
  const wantTasks = location.hash === '#tasks', wantMemo = location.hash === '#memo', wantDiary = location.hash === '#diary'; // アウトライナーの「タスク」「メモ」「日記を書く」から来た
  if (wantTasks || wantMemo || wantDiary) history.replaceState(null, '', location.pathname + location.search);
  setupPhoneBtn();
  if (phone) return startPhone(wantTasks);
  $('app').hidden = false;
  if (wantTasks) showTasks(true);
  setMode(lsGet('memue.mode') || (innerWidth <= 760 ? 'preview' : 'edit'));
  $('sort').value = sortKey;
  const h = decodeURIComponent(location.hash.slice(1));
  try { files = JSON.parse(lsGet('memue.files') || '[]'); } catch { files = []; }
  for (const [k, v] of await idb.all('texts')) texts.set(k, v);
  const cached = files.length > 0;
  loadTasks().catch((e) => setStatus('タスクを読めません: ' + e.message, true));
  loadTags().catch((e) => { if (navigator.onLine) setStatus('タグを読めません: ' + e.message, true); });
  if (wantDiary) openDiary(); // 一覧を待たずに開く
  if (cached) { renderList(); if (h && files.some((f) => f.name === h)) openFile(h); else setStatus('更新を確認中…'); }
  const first = loadFiles().then(() => { if (!cur) setStatus(''); if (!cached && h && files.some((f) => f.name === h)) openFile(h); });
  if (!cached) await first; else first.catch(async (e) => { if (backend.exists && !(await backend.exists())) folderLost(); else setStatus(navigator.onLine ? e.message : 'オフラインです', true); });
  setInterval(() => { if (!document.hidden) loadFiles().catch(() => {}); }, backend.refreshMs);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadFiles().catch(() => {}); });
  if (wantMemo) openLatest();
}

// ---------- 一覧・検索 ----------
async function loadFiles() {
  const was = cur, wasRev = cur && cur.rev, wasSaving = !!saving;
  const all = await backend.list();
  files = all.filter((f) => !isTasksFile(f.name) && f.name !== TAGS_FILE); // tasks.md と memue-tags.json はメモ一覧に出さない
  tasksRemote(all.find((f) => isTasksFile(f.name)));
  tagsRemote(all.find((f) => f.name === TAGS_FILE));
  for (const n of [...texts.keys()]) if (!files.some((f) => f.name === n)) dropText(n);
  saveFilesCache(); renderList(); indexTexts();
  // 開いているメモが他で更新されていたら、未編集の場合に限り読み直す
  // 一覧を待つ間に自分で保存していたら、届いた一覧の版は古い。読み直すと打った字が消えるので、次の回に任せる
  if (cur && cur === was && cur.rev === wasRev && !wasSaving && !cur.dirty && !saving && !cur.phone) {
    const f = files.find((x) => x.name === cur.name);
    if (f && f.rev !== cur.rev) reloadOpen(f);
  }
}
async function reloadOpen(f) { // 開いたまま中身だけ差し替える。読んでいる間に書き始めていたら、触らない（保存のときに競合として尋ねる）
  const t = cur, rev = cur.rev; let d = texts.get(f.name);
  if (!d || d.rev !== f.rev) {
    try { d = await backend.download(f.name); } catch { return; }
    if (cur !== t || t.rev !== rev || t.dirty || saving) return;
    setText(f.name, d);
  }
  if (edComposing) return;
  t.rev = d.rev; t.bom = d.bom; t.crlf = d.crlf;
  editor.swap(d.text); if (isPreview()) render();
  renderList(); renderTagRow();
}
let indexing = false;
async function indexTexts() { // 未取得・更新済みの本文だけをバックグラウンドで取得（6並列）
  if (indexing) return; indexing = true;
  const todo = files.filter((f) => !(texts.has(f.name) && texts.get(f.name).rev === f.rev));
  let dirtyList = false;
  const worker = async () => {
    for (let f; (f = todo.shift());) {
      try { setText(f.name, await backend.download(f.name)); dirtyList = true; } catch (e) { if (e.status === 429) await new Promise((r) => setTimeout(r, 3000)); }
    }
  };
  const tick = setInterval(() => { if (dirtyList) { dirtyList = false; renderList(); } }, 700);
  await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
  clearInterval(tick); indexing = false; renderList();
}
function fmtDate(ms) {
  const d = new Date(ms), n = new Date(), p = (x) => String(x).padStart(2, '0');
  if (d.toDateString() === n.toDateString()) return p(d.getHours()) + ':' + p(d.getMinutes());
  return (d.getFullYear() === n.getFullYear() ? '' : d.getFullYear() + '/') + (d.getMonth() + 1) + '/' + d.getDate();
}
function renderList() {
  const q = $('q').value.trim().toLowerCase();
  const ul = $('list'), top = ul.scrollTop; ul.textContent = '';
  let n = 0;
  const sorted = [...files].sort(SORTS[sortKey]);
  if (phone) { const i = sorted.findIndex((f) => f.name === PHONE_FILE); if (i > 0) sorted.unshift(...sorted.splice(i, 1)); } // iPhone.md をいちばん上に
  for (const f of sorted) {
    if (!tagShown(f.name)) continue;
    const t = texts.get(f.name), tg = tagsOf(f.name); let sub = t ? (DATED.test(f.name) && firstLine(t.text.replace(/^#[^\n]*/, ''))) || firstLine(t.text) || '（空）' : ''; // 日付のメモは、見出し（日付）でなく書いたことを出す
    if (q) {
      const i = t ? t.text.toLowerCase().indexOf(q) : -1;
      if (i < 0 && !f.name.toLowerCase().includes(q) && !tg.some((x) => x.toLowerCase().includes(q))) continue;
      if (i >= 0) { const s = Math.max(0, i - 30); sub = (s > 0 ? '…' : '') + t.text.slice(s, i + q.length + 50).replace(/\s+/g, ' '); }
    }
    n++;
    const li = el('li', cur && cur.name === f.name ? 'sel' : '');
    li.append(el('span', 't', bare(f.name)));
    const s = el('span', 's'); s.append(el('span', '', sub)); if (tg.length) s.append(el('span', 'tg', tg.join('・'))); s.append(el('span', '', fmtDate(f.mtime))); li.append(s);
    li.onclick = () => { showTasks(false); openFile(f.name); document.body.classList.remove('menu'); };
    ul.append(li);
  }
  ul.scrollTop = top;
  $('count').textContent = n + ' 件 · ' + backend.label + (indexing ? '（読み込み中…）' : '');
  renderTagSel();
}
$('q').oninput = renderList;
$('sort').onchange = () => { sortKey = $('sort').value; lsSet('memue.sort', sortKey); $('list').scrollTop = 0; renderList(); };

// ---------- 開く・保存 ----------
function setStatus(t, bad) { $('status').textContent = t; $('status').classList.toggle('bad', !!bad); }
function render() {
  let src = editor.get();
  const fm = src.match(/^---\n([\s\S]*?)\n---\n?/); // YAMLフロントマターはコードとして表示
  if (fm) src = '```yaml\n' + fm[1] + '\n```\n' + src.slice(fm[0].length);
  $('pv').innerHTML = DOMPurify.sanitize(marked.parse(src, { gfm: true, breaks: true }));
  for (const a of $('pv').querySelectorAll('a[href]')) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
}
async function openFile(name, keepScroll) {
  if (cur && cur.name === name) return;
  if (phone && name === PHONE_FILE) return openPhone();
  if (!(await flush())) return;
  const f = files.find((x) => x.name === name), c = texts.get(name);
  let d = c && f && c.rev === f.rev ? c : null;
  if (!d) {
    setStatus('読み込み中…');
    try { d = await backend.download(name); }
    catch (e) { setStatus(''); alert('開けませんでした: ' + e.message); return loadFiles().catch(() => {}); }
    setText(name, d);
  }
  cur = { name, rev: d.rev, dirty: false, bom: d.bom, crlf: d.crlf };
  editor.set(d.text); $('title').value = bare(name);
  $('title').disabled = $('delBtn').disabled = false;
  $('panes').hidden = false; $('empty').hidden = true;
  // iPhone 表示では iPhone.md 以外は読むだけ（PC と同じメモを同時に触らない）
  document.body.classList.toggle('ro', phone); $('ed').readOnly = phone;
  if (phone) { $('title').disabled = true; $('panes').className = 'mode-preview'; }
  if (!keepScroll) $('pv').scrollTop = 0;
  history.replaceState(null, '', '#' + encodeURIComponent(name));
  document.title = bare(name) + ' — Memue';
  setStatus(''); if (isPreview()) render(); else if (matchMedia('(pointer: fine)').matches) editor.focus();
  renderList(); renderTagRow();
}
// 見出しの「メモ」：更新がいちばん新しいメモを開く。手元の一覧ですぐ開き、裏で一覧を取り直してもっと新しいものがあれば開き直す
async function openLatest() {
  const open = async () => { const f = [...files].sort(SORTS['mtime-desc'])[0]; if (f) await openFile(f.name); };
  if (cur && cur.dirty) return; // 書きかけ＝いちばん新しい
  await open();
  const was = cur;
  try { await loadFiles(); } catch { return; }
  if (cur && was && cur.name === was.name && !cur.dirty && !tasksOpen()) await open();
}
function closeFile() {
  cur = null; clearTimeout(saveTimer);
  $('panes').hidden = true; $('empty').hidden = false; $('title').value = ''; $('title').disabled = $('delBtn').disabled = true;
  history.replaceState(null, '', location.pathname); document.title = 'Memue'; setStatus(''); renderTagRow();
}
// 保存。成功(または保存不要)なら true
async function save(force) {
  clearTimeout(saveTimer);
  if (saving) await saving;
  if (!cur || !cur.dirty) return true;
  const target = cur, content = editor.get();
  setStatus('保存中…');
  saving = (async () => {
    try {
      const m = await backend.upload(target.name, content, force ? 'overwrite' : { update: target.rev }, target);
      target.rev = m.rev; setText(target.name, { rev: m.rev, text: content, bom: target.bom, crlf: target.crlf });
      const f = files.find((x) => x.name === target.name); if (f) { f.rev = m.rev; f.mtime = m.mtime; saveFilesCache(); }
      if (cur === target && editor.get() === content) { target.dirty = false; setStatus('保存済み'); }
      return true;
    } catch (e) {
      if (backend.exists && !(await backend.exists())) return folderLost(); // フォルダごと無い：再試行しても直らない
      if (isConflict(e)) return 'conflict';
      setStatus('保存失敗: ' + (navigator.onLine || backend.kind === 'local' ? e.message : 'オフラインです'), true);
      clearTimeout(saveTimer); saveTimer = setTimeout(save, 5000); // 少し待って自動で再試行
      return false;
    }
  })();
  const r = await saving; saving = null;
  if (r !== 'conflict') return r;
  if (confirm('このメモは他の場所で変更（または削除）されています。\n\nOK: こちらの内容で上書き\nキャンセル: 何もしない（未保存のまま）')) return save(true);
  setStatus('競合のため未保存', true); return false;
}
let lostWarned = false;
function folderLost() { // 見出しには短く、詳しい案内は一度だけ出す
  setStatus('フォルダが見つかりません', true);
  if (!lostWarned) { lostWarned = true; alert(backend.lostMsg); }
  return false;
}
async function flush() {
  if (!cur || !cur.dirty) return true;
  if (await save()) return true;
  return confirm('保存できていない変更があります。破棄して移動しますか？');
}
addEventListener('beforeunload', (e) => { if ((cur && cur.dirty) || ops.length || gOps.length) { e.preventDefault(); e.returnValue = ''; } });
document.addEventListener('visibilitychange', () => { if (!document.hidden) return; if (cur && cur.dirty) save(); if (ops.length) saveTasks(); if (gOps.length) saveTags(); }); // アプリを離れる時に保存

// ---------- 新規・改名・削除 ----------
function validName(n) {
  n = n.trim(); if (!/\.md$/i.test(n)) n += '.md';
  return n.length > 3 && n.length <= 200 && !/[\\/:*?"<>|\x00-\x1f]/.test(n) && !n.startsWith('.') ? n : null;
}
$('newBtn').onclick = async () => {
  if (!(await flush())) return;
  showTasks(false); tagFilter = ''; // 絞り込んだままだと、作ったメモが一覧に出ない
  const d = new Date(), p = (x) => String(x).padStart(2, '0');
  const name = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.md`;
  try {
    await backend.upload(name, '', 'add');
    cur = null; await loadFiles(); await openFile(name);
    if (isPreview()) setMode('edit');
    document.body.classList.remove('menu'); editor.focus();
  } catch (e) { alert('作成できませんでした: ' + e.message); }
};

// 日記：今日の日付のファイル（YYYY-MM-DD.md）を開き、末尾に「- 時刻 」を足してそこから書けるようにする。無ければ作る
const DATED = /^\d{4}-\d\d-\d\d\.md$/;
function diaryText(text, d) {
  const p = (x) => String(x).padStart(2, '0'), line = '- ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ' ';
  const t = text.replace(/\s+$/, ''), i = t.lastIndexOf('\n') + 1, last = t.slice(i);
  if (!t) return `# ${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${'日月火水木金土'[d.getDay()]}）\n\n${line}`;
  if (/^\s*-\s*(\d\d:\d\d)?$/.test(last)) return t.slice(0, i) + line; // 前に押したまま何も書いていない行は使い回す
  return t + (/^#/.test(last) ? '\n\n' : '\n') + line;
}
let diaryBusy = false;
async function openDiary() {
  if (diaryBusy || !(await flush())) return;
  diaryBusy = true;
  try {
    showTasks(false); tagFilter = ''; document.body.classList.remove('menu');
    const d = new Date(), p = (x) => String(x).padStart(2, '0');
    const name = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.md`;
    let m = null, made = false;
    try { m = await backend.stat(name); } // ほかの端末で書いた分に気づかず開くと、保存のときにぶつかる
    catch (e) { m = files.find((f) => f.name === name && texts.has(name)); if (!m) throw e; } // オフラインでも、手元にあれば書ける
    if (!m) {
      try { m = await backend.upload(name, diaryText('', d), 'add'); made = true; }
      catch (e) { if (!isConflict(e) || !(m = await backend.stat(name))) throw e; } // 同時にほかで作られた
    }
    const f = { name, rev: m.rev, mtime: m.mtime }, i = files.findIndex((x) => x.name === name);
    if (i < 0) files.push(f); else files[i] = f;
    if (cur && cur.name === name && cur.rev !== m.rev) cur = null; // 開いているものが古い
    await openFile(name);
    if (!cur || cur.name !== name) return;
    if (isPreview()) setMode('edit');
    const ed = $('ed');
    ed.value = diaryText(ed.value, d); // 時刻を足しただけでは保存しない（書き始めたら保存する）
    ed.focus(); ed.setSelectionRange(ed.value.length, ed.value.length); ed.scrollTop = ed.scrollHeight;
    if (made) loadFiles().catch(() => {});
  } catch (e) { alert('日記を開けませんでした: ' + (navigator.onLine || backend.kind === 'local' ? e.message : 'オフラインです')); }
  finally { diaryBusy = false; }
}
if ($('diaryBtn')) $('diaryBtn').onclick = openDiary; // 古い index.html がキャッシュから出た場合は無い
$('title').onkeydown = (e) => { if (e.key === 'Enter') e.target.blur(); if (e.key === 'Escape') { e.target.value = bare(cur.name); e.target.blur(); } };
$('title').onchange = async () => {
  if (!cur) return;
  const back = () => { $('title').value = bare(cur.name); };
  const to = validName($('title').value);
  if (!to) { alert('ファイル名に使えない文字が含まれています。'); return back(); }
  if (to === cur.name) return back();
  if (!(await save())) return back();
  try {
    const was = memoId(cur.name), r = await backend.move(cur.name, to);
    if (memoId(r.name) !== was && G.memos[was]) changeTags({ k: 'move', id: was, to: memoId(r.name) });
    const t = texts.get(cur.name); dropText(cur.name);
    cur.name = r.name; cur.rev = r.rev; if (t) setText(cur.name, Object.assign({}, t, { rev: cur.rev }));
    back(); history.replaceState(null, '', '#' + encodeURIComponent(cur.name)); document.title = bare(cur.name) + ' — Memue';
    await loadFiles();
  } catch (e) { alert(isConflict(e) ? '同名のファイルがあります。' : '名前を変更できませんでした: ' + e.message); back(); }
};
$('delBtn').onclick = async () => {
  if (!cur || !confirm('「' + cur.name + '」を削除しますか？\n（Dropbox の「削除したファイル」から一定期間は復元できます）')) return;
  try { await backend.remove(cur.name); if (G.memos[memoId(cur.name)]) changeTags({ k: 'drop', id: memoId(cur.name) }); dropText(cur.name); closeFile(); await loadFiles(); }
  catch (e) { alert('削除できませんでした: ' + e.message); }
};

// ---------- 表示モード・キー操作 ----------
const isPreview = () => $('panes').className === 'mode-preview';
function setMode(m) {
  if (m !== 'preview') m = 'edit';
  $('panes').className = 'mode-' + m; lsSet('memue.mode', m);
  $('modeBtn').textContent = m === 'edit' ? '閲覧' : '編集';
  $('modeBtn').title = (m === 'edit' ? '整形して表示' : '編集に戻る') + ' (Ctrl+E)';
  if (m === 'preview') { render(); if (document.activeElement) document.activeElement.blur(); } else if (cur) editor.focus();
}
$('modeBtn').onclick = () => setMode(isPreview() ? 'edit' : 'preview');
$('menuBtn').onclick = () => {
  document.body.classList.toggle('menu');
  if (phone && document.body.classList.contains('menu')) loadFiles().catch(() => {}); // iPhone 表示では、一覧は開いたときだけ読む
};
$('scrim').onclick = () => document.body.classList.remove('menu');
addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  if (mod && k === 's') { e.preventDefault(); save(); return; }
  if (mod && k === 'e' && cur && !tasksOpen() && !phone) { e.preventDefault(); setMode(isPreview() ? 'edit' : 'preview'); }
});

// ---------- iPhone 表示（1枚のメモ iPhone.md だけを書く軽い表示） ----------
// 起動するとすぐ iPhone.md が開いて書ける。書いた内容はまず端末（localStorage）に入れ、つながったら Dropbox へ送る。
// iPhone.md に書くのは iPhone だけ、という約束にして PC とぶつからないようにする。ほかのメモは一覧から読めるが、編集はしない。
// PC でも iPhone.md が書き換えられていて、iPhone 側にもまだ送っていない変更があるときは、PC 側の内容を別のメモに残してから送る。
// iPhone / iPad では自動でこの表示になる。?phone=1 / ?phone=0 か、一覧の下のボタンで切り替えられる（memue.phone に覚える）。
const PHONE_FILE = 'iPhone.md';
const PD_KEY = 'memue.phone.draft'; // {text, base(Dropbox の rev), dirty(未送信), bom, crlf}
{ const q = new URLSearchParams(location.search).get('phone'); if (q === '1' || q === '0') lsSet('memue.phone', q); }
const isIOS = /iP(hone|od|ad)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const phone = lsGet('memue.phone') ? lsGet('memue.phone') === '1' : isIOS;
let pd = null, pdTimer = null, pushTimer = null, pushing = null, pushAgain = false, pSyncing = false, lastTried = null;
const readDraft = () => { try { return JSON.parse(lsGet(PD_KEY) || 'null'); } catch { return null; } };
function writeDraft() {
  clearTimeout(pdTimer); if (!pd) return true;
  try { localStorage.setItem(PD_KEY, JSON.stringify(pd)); return true; }
  catch { setStatus('端末に保存できません', true); return false; }
}
const stamp = () => { const d = new Date(), p = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
const notFound = (e) => e.status === 409 || e.name === 'NotFoundError' || /not_found|見つかりません/.test(e.summary || e.message || '');

async function startPhone(wantTasks) {
  document.body.classList.add('phone');
  $('app').hidden = false;
  pd = readDraft() || { text: '', base: null, dirty: false, bom: false, crlf: false };
  openPhone(); // 通信を待たずに、端末にある内容をすぐ出す
  if (wantTasks) showTasks(true);
  try { files = JSON.parse(lsGet('memue.files') || '[]'); } catch { files = []; }
  for (const [k, v] of await idb.all('texts')) texts.set(k, v);
  renderList();
  loadTasks().catch((e) => setStatus('タスクを読めません: ' + e.message, true));
  loadTags().catch(() => {});
  await phoneSync();
  if (!matchMedia('(max-width: 760px)').matches) loadFiles().catch(() => {}); // 一覧が常に出ている幅のとき
  setInterval(() => { if (!document.hidden) phoneSync(); }, 30000);
  document.addEventListener('visibilitychange', () => { if (document.hidden) { writeDraft(); phonePush(); } else phoneSync(); });
  addEventListener('pagehide', writeDraft);
  addEventListener('online', () => phonePush());
}
function openPhone() {
  clearTimeout(saveTimer);
  cur = { name: PHONE_FILE, phone: true, dirty: false, rev: pd.base };
  document.body.classList.remove('ro'); $('ed').readOnly = false;
  editor.set(pd.text); $('title').value = 'iPhone'; $('title').disabled = $('delBtn').disabled = true;
  $('panes').hidden = false; $('empty').hidden = true; $('panes').className = 'mode-edit';
  history.replaceState(null, '', location.pathname + location.search);
  document.title = 'iPhone — Memue';
  setStatus(pd.dirty ? '端末に保存' : '');
  if (files.length) renderList();
  renderTagRow();
}
function phoneInput() { // 打つたびには何もしない。止まったら端末へ、もう少し止まったら Dropbox へ
  pd.text = editor.get(); pd.dirty = true;
  clearTimeout(pdTimer); pdTimer = setTimeout(() => { if (writeDraft()) setStatus('端末に保存'); }, 300);
  clearTimeout(pushTimer); pushTimer = setTimeout(phonePush, 1500);
}
function adoptPhone(text, rev, fmt) { // Dropbox 側の内容に合わせる（こちらに未送信の変更が無いときだけ呼ぶ）
  pd = { text, base: rev, dirty: false, bom: !!(fmt && fmt.bom), crlf: !!(fmt && fmt.crlf) }; writeDraft();
  if (rev) setText(PHONE_FILE, { rev, text, bom: pd.bom, crlf: pd.crlf });
  if (cur && cur.phone) editor.swap(text);
  if (cur && cur.phone) cur.rev = rev;
}
async function keepRemote() { // 送ろうとしたら Dropbox 側が変わっていた
  let d = null;
  try { d = await backend.download(PHONE_FILE); } catch (e) { if (!notFound(e)) throw e; }
  if (!d) { pd.base = null; return; } // PC で消された：新しく作り直す
  if (d.text !== pd.text && d.text !== lastTried) { // 自分が前に送った内容ではない＝PC での変更。消さずに別のメモに残す
    const keep = stamp() + ' iPhone（PCで変更）.md';
    await backend.upload(keep, '# iPhone（PCで変更）\n\n' + d.text, 'add', d);
    alert('PC でも iPhone.md が変更されていました。PC 側の内容は「' + bare(keep) + '」に残し、iPhone の内容を保存します。');
  }
  pd.base = d.rev;
}
async function phonePush() {
  clearTimeout(pushTimer);
  if (!pd || !pd.dirty || !backend) return;
  if (pushing) { pushAgain = true; return; }
  writeDraft();
  pushing = (async () => {
    for (let tries = 0; tries < 3; tries++) {
      const text = pd.text;
      try {
        lastTried = text;
        const m = await backend.upload(PHONE_FILE, text, pd.base ? { update: pd.base } : 'add', pd);
        pd.base = m.rev; if (pd.text === text) pd.dirty = false;
        writeDraft(); setText(PHONE_FILE, { rev: m.rev, text, bom: pd.bom, crlf: pd.crlf });
        if (cur && cur.phone) { cur.rev = m.rev; if (!pd.dirty) setStatus('同期済み'); }
        return;
      } catch (e) {
        try { if (isConflict(e)) { await keepRemote(); continue; } } catch (e2) { e = e2; }
        if (cur && cur.phone) setStatus(navigator.onLine ? '送れません（端末に保存済み）' : 'オフライン（端末に保存済み）');
        pushTimer = setTimeout(phonePush, 10000); return;
      }
    }
  })();
  try { await pushing; } finally { pushing = null; }
  if (pushAgain) { pushAgain = false; phonePush(); }
}
async function phoneSync() { // iPhone.md と tasks.md の版だけを見て、変わっていたら読む
  if (pSyncing || !pd || !backend) return; pSyncing = true;
  try {
    const [m, tm] = await Promise.all([backend.stat(PHONE_FILE), backend.stat(TASKS_FILE)]);
    tasksRemote(tm);
    if (pd.dirty || pushing) phonePush(); // 送り待ちがあれば送る（Dropbox 側が変わっていれば、送るときに残す）
    else if (!m) { if (pd.base) adoptPhone('', null); } // PC で消された
    else if (m.rev !== pd.base) {
      const d = await backend.download(PHONE_FILE);
      if (!pd.dirty && !pushing) adoptPhone(d.text, d.rev, d);
    }
  } catch (e) {
    if (cur && cur.phone && !navigator.onLine) setStatus('オフライン');
  } finally { pSyncing = false; }
}
function setupPhoneBtn() { // 一覧の下に、iPhone 表示の切り替えを出す（iPhone / iPad か、一度切り替えたことがある端末だけ）
  if (!isIOS && !lsGet('memue.phone')) return;
  $('phoneRow').hidden = false;
  $('phoneBtn').textContent = phone ? 'すべてのメモを編集する表示に' : 'iPhone 表示（iPhone.md だけ書く）に';
  $('phoneBtn').onclick = async () => {
    if (phone) { await phonePush(); if (pd && pd.dirty && !confirm('まだ Dropbox に送れていない内容があります（端末には残っています）。切り替えますか？')) return; }
    else if (!(await flush())) return;
    if (cur) cur.dirty = false;
    lsSet('memue.phone', phone ? '0' : '1'); location.href = location.pathname;
  };
}
$('backBtn').onclick = () => { document.body.classList.remove('menu'); showTasks(false); openPhone(); };

// ---------- タスク（メモと同じフォルダの tasks.md に保存。Android のウィジェットもここを読む） ----------
// tasks.md の書式：「## ボード名」の見出しでボードを分け、その下に1行1件。「- [ ] 本文」が未完了、「- [x] 本文」が完了。
// 見出しより前のタスク行、見出しのない古い書式のタスクは、最初のボードのものとして扱う。
// タスクでも見出しでもない行は消さずに残す（見出しより前の行は先頭に、ボードの中の行はそのボードの見出しの下に）。
// 2台で同時に変えたときに備え、こちらでした操作を ops に記録しておき、競合したら最新の tasks.md に操作だけを当て直す。
const TASKS_FILE = 'tasks.md';
const isTasksFile = (n) => n.toLowerCase() === TASKS_FILE;
const DEFAULT_BOARDS = ['すぐやる', 'あとで', '研究'];
const OLD_TKEY = 'memue.tasks';           // 以前のブラウザ内保存（最初の読み込みで tasks.md に移す）
const TCACHE = 'memue.tasks.cache';      // 起動直後にすぐ出すための写し {rev, text}
let T = { list: [], other: [], boards: [...DEFAULT_BOARDS], notes: {} }; // list の各要素 = {id, t, done, b(ボード名)}
let tRev = null, ops = [], tSaveTimer = null, tSaving = null, tLoaded = false;
let doneOpen = lsGet('memue.tasks.doneOpen') === '1';
let board = lsGet('memue.tasks.board') || DEFAULT_BOARDS[0];
const curBoard = () => (T.boards.includes(board) ? board : T.boards[0]);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
function parseTasks(text) {
  const list = [], other = [], boards = [], notes = {};
  let b = null;
  for (const line of text.split('\n')) {
    const h = /^## +(.+?)\s*$/.exec(line);
    if (h) { b = h[1]; if (!boards.includes(b)) boards.push(b); continue; }
    const m = /^\s*[-*+] \[( |x|X)\] ?(.*)$/.exec(line);
    if (m) { if (m[2].trim()) list.push({ id: newId(), t: m[2].trim(), done: m[1] !== ' ', b }); }
    else if (line.trim()) (b ? (notes[b] = notes[b] || []) : other).push(line);
  }
  if (!boards.length) boards.push(...DEFAULT_BOARDS);
  for (const x of list) if (x.b == null) x.b = boards[0];
  return { list, other, boards, notes };
}
function serializeTasks() {
  const out = [...T.other];
  for (const b of T.boards) {
    if (out.length) out.push('');
    const mine = T.list.filter((t) => t.b === b);
    out.push('## ' + b, ...(T.notes[b] || []), ...mine.filter((t) => !t.done).map((t) => '- [ ] ' + t.t), ...mine.filter((t) => t.done).map((t) => '- [x] ' + t.t));
  }
  return out.join('\n') + '\n';
}
function applyOp(s, op) { // 本文とボードで相手を探す（id は端末ごとに違うため）。他の端末でボードを移されていたら本文だけで探す
  const L = s.list;
  let i = op.t != null ? L.findIndex((x) => x.t === op.t && x.b === op.b) : -1;
  if (i < 0 && op.t != null && op.k !== 'add') i = L.findIndex((x) => x.t === op.t);
  const addBoard = (b) => { if (!s.boards.includes(b)) s.boards.push(b); };
  const place = (x) => { // 未完了はボードの末尾、完了はボードの完了のいちばん上（新しく済ませたものが上）
    const j = x.done ? L.findIndex((y) => y.done && y.b === x.b) : -1;
    if (j < 0) L.push(x); else L.splice(j, 0, x);
  };
  if (op.k === 'add') { addBoard(op.b); if (i < 0) L.push({ id: newId(), t: op.t, done: !!op.done, b: op.b }); }
  else if (op.k === 'done' && i >= 0) { const [x] = L.splice(i, 1); x.done = op.done; place(x); }
  else if (op.k === 'edit' && i >= 0) L[i].t = op.to;
  else if (op.k === 'del' && i >= 0) L.splice(i, 1);
  else if (op.k === 'move' && i >= 0 && !L[i].done) { // 同じボードの未完了の隣と入れ替える
    const b = L[i].b; let j = i + op.dir;
    while (j >= 0 && j < L.length && (L[j].done || L[j].b !== b)) j += op.dir;
    if (j >= 0 && j < L.length) [L[i], L[j]] = [L[j], L[i]];
  }
  else if (op.k === 'board' && i >= 0) { addBoard(op.to); const [x] = L.splice(i, 1); x.b = op.to; place(x); }
  else if (op.k === 'clear') { for (let j = L.length - 1; j >= 0; j--) if (L[j].done && (op.b == null || L[j].b === op.b)) L.splice(j, 1); }
  else if (op.k === 'addBoard') addBoard(op.name);
  else if (op.k === 'renameBoard') {
    const k = s.boards.indexOf(op.from); if (k < 0) return;
    if (s.boards.includes(op.to)) s.boards.splice(k, 1); else s.boards[k] = op.to; // 同名があればそちらにまとめる
    for (const x of L) if (x.b === op.from) x.b = op.to;
    if (s.notes[op.from]) { s.notes[op.to] = (s.notes[op.to] || []).concat(s.notes[op.from]); delete s.notes[op.from]; }
  }
  else if (op.k === 'delBoard') {
    const k = s.boards.indexOf(op.name); if (k >= 0) s.boards.splice(k, 1);
    for (let j = L.length - 1; j >= 0; j--) if (L[j].b === op.name) L.splice(j, 1);
    delete s.notes[op.name];
    if (!s.boards.length) s.boards.push(DEFAULT_BOARDS[0]);
  }
}
function change(op) { // 画面の T に当てて記録し、少し待って保存
  applyOp(T, op); ops.push(op); renderTasks();
  clearTimeout(tSaveTimer); tSaveTimer = setTimeout(saveTasks, 800);
}
async function fetchTasks() {
  try { const d = await backend.download(TASKS_FILE); return { rev: d.rev, text: d.text }; }
  catch (e) { if (e.status === 409 || e.name === 'NotFoundError' || /not_found|見つかりません/.test(e.summary || e.message || '')) return { rev: null, text: '' }; throw e; }
}
function useTasksText(rev, text) {
  T = parseTasks(text); tRev = rev;
  lsSet(TCACHE, JSON.stringify({ rev, text }));
}
const typingInTasks = () => document.activeElement && document.activeElement.closest('#tasks');
async function loadTasks() {
  try { const c = JSON.parse(lsGet(TCACHE) || 'null'); if (c && !tLoaded) { useTasksText(c.rev, c.text); renderTasks(); } } catch {}
  const r = await fetchTasks();
  if (ops.length) return; // 読み込み中にこちらで変えた分は、保存のときに当て直す
  useTasksText(r.rev, r.text); tLoaded = true;
  let old = []; try { old = JSON.parse(lsGet(OLD_TKEY) || '[]'); } catch {}
  if (Array.isArray(old) && old.length) { for (const o of old) if (o && o.t) change({ k: 'add', t: String(o.t).replace(/\s+/g, ' ').trim(), done: !!o.done, b: T.boards[0] }); lsSet(OLD_TKEY, null); }
  if (!typingInTasks()) renderTasks();
}
async function saveTasks() {
  clearTimeout(tSaveTimer);
  if (tSaving) return tSaving.then(() => { if (ops.length) saveTasks(); });
  if (!ops.length || !backend) return;
  tSaving = (async () => {
    for (let tries = 0; tries < 4; tries++) {
      const sent = ops.length, text = serializeTasks();
      try {
        const m = await backend.upload(TASKS_FILE, text, tRev ? { update: tRev } : 'add', { bom: false, crlf: false });
        tRev = m.rev; ops = ops.slice(sent); lsSet(TCACHE, JSON.stringify({ rev: tRev, text }));
        if (!ops.length) { setStatus(''); return; }
      } catch (e) {
        if (!isConflict(e)) { setStatus('タスクを保存できません: ' + e.message, true); tSaveTimer = setTimeout(saveTasks, 5000); return; }
        const r = await fetchTasks(); const p = parseTasks(r.text); // 他の端末の変更を取り込み、こちらの操作だけを当て直す
        for (const op of ops) applyOp(p, op);
        T = p; tRev = r.rev; renderTasks();
      }
    }
    setStatus('タスクを保存できません（競合が続いています）', true);
  })();
  await tSaving; tSaving = null;
}
function tasksRemote(f) { // 一覧の更新のたびに呼ばれる。tasks.md が他で変わっていたら読み直す
  if (!tLoaded || ops.length || tSaving) return;
  const rev = f ? f.rev : null;
  if (rev === tRev) return;
  fetchTasks().then((r) => { if (ops.length || tSaving) return; useTasksText(r.rev, r.text); if (!typingInTasks()) renderTasks(); }).catch(() => {});
}
const tasksOpen = () => document.body.classList.contains('tasks');
const composing = (e) => e.isComposing || e.keyCode === 229; // 日本語の変換を確定する Enter は無視
function setBoard(b) { board = b; lsSet('memue.tasks.board', b); }
// b を渡すとそのボードを開く（Android のウィジェットから showTasks(true, "あとで") のように呼ぶ）
function showTasks(on, b) {
  if (b) setBoard(String(b));
  if (on === tasksOpen()) { if (on && b) renderTasks(); return; }
  document.body.classList.toggle('tasks', on);
  $('tasksBtn').setAttribute('aria-pressed', String(on));
  $('memoBtn').setAttribute('aria-pressed', String(!on));
  if (on) { renderTasks(); document.body.classList.remove('menu'); if (matchMedia('(pointer: fine)').matches) $('taskNew').focus(); }
  else if (cur && !isPreview()) editor.focus();
}
const cleanName = (v) => String(v || '').replace(/\s+/g, ' ').replace(/^#+\s*/, '').trim();
let tPtrDown = false;
function fitTx(tx) {
  const sc = $('tasks'), top = sc.scrollTop;
  tx.style.height = '0px';
  tx.style.height = (tx.scrollHeight + tx.offsetHeight - tx.clientHeight) + 'px';
  sc.scrollTop = top;
}
function openTx(tx) { tx.classList.add('open'); fitTx(tx); }
function closeTx(tx) { tx.classList.remove('open'); tx.style.height = ''; tx.scrollTop = 0; tx.scrollLeft = 0; }
function collapseTasks() {
  for (const tx of document.querySelectorAll('#tasks .tx.open')) if (tx !== document.activeElement) closeTx(tx);
}
addEventListener('pointerdown', (e) => { if (e.button === 0) tPtrDown = true; }, true);
const endPtr = () => { if (!tPtrDown) return; tPtrDown = false; setTimeout(collapseTasks, 0); };
addEventListener('pointerup', endPtr, true);
addEventListener('pointercancel', endPtr, true);
addEventListener('blur', endPtr);
addEventListener('resize', () => {
  const a = document.activeElement;
  if (a && a.classList.contains('tx') && a.classList.contains('open')) fitTx(a);
});
function renderTasks(focusId) {
  const b = curBoard();
  const mine = T.list.filter((t) => t.b === b);
  const open = mine.filter((t) => !t.done), done = mine.filter((t) => t.done); // 完了は新しく済ませたものが上
  // ボードの切り替え
  const tabs = T.boards.map((name) => {
    const n = T.list.filter((t) => t.b === name && !t.done).length;
    const tb = el('button', 'board', n ? name + ' ' + n : name);
    tb.setAttribute('aria-pressed', String(name === b));
    tb.onclick = () => { setBoard(name); renderTasks(); if (matchMedia('(pointer: fine)').matches) $('taskNew').focus(); };
    return tb;
  });
  const add = el('button', 'board add', '＋'); add.title = 'ボードを追加';
  add.onclick = () => {
    const name = cleanName(prompt('新しいボードの名前'));
    if (!name) return;
    if (!T.boards.includes(name)) change({ k: 'addBoard', name });
    setBoard(name); renderTasks();
  };
  $('boards').replaceChildren(...tabs, add);
  $('taskNew').placeholder = '「' + b + '」に追加（Enter）';
  const row = (t) => {
    const li = el('li', t.done ? 'done' : ''); li.dataset.id = t.id;
    const cb = el('input'); cb.type = 'checkbox'; cb.checked = !!t.done; cb.title = t.done ? '未完了に戻す' : '完了にする';
    cb.onchange = () => change({ k: 'done', t: t.t, b: t.b, done: cb.checked });
    const tx = el('textarea', 'tx'); tx.rows = 1; tx.value = t.t; tx.spellcheck = false;
    tx.onfocus = () => openTx(tx);
    tx.oninput = () => { if (tx.classList.contains('open')) fitTx(tx); };
    tx.onblur = () => { if (!tPtrDown) closeTx(tx); };
    tx.onkeydown = (e) => {
      if (e.key === 'Enter' && !composing(e)) { e.preventDefault(); tx.blur(); }
      else if (e.key === 'Escape') { tx.value = t.t; tx.blur(); }
      else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !t.done) { e.preventDefault(); tx.onchange(); moveTask(t, e.key === 'ArrowUp' ? -1 : 1); }
    };
    tx.onchange = () => { const v = tx.value.replace(/\s+/g, ' ').trim(); if (!v) return removeTask(t); if (tx.value !== v) tx.value = v; if (v !== t.t) change({ k: 'edit', t: t.t, b: t.b, to: v }); };
    const mv = el('select', 'mv'); mv.title = '別のボードへ移す';
    for (const name of T.boards) { const o = el('option', '', name); o.value = name; o.selected = name === t.b; mv.append(o); }
    mv.onchange = () => { if (mv.value !== t.b) change({ k: 'board', t: t.t, b: t.b, to: mv.value }); };
    const del = el('button', 'del', '削除'); del.title = 'このタスクを削除'; del.onclick = () => removeTask(t);
    li.append(cb, tx, mv, del); return li;
  };
  $('taskList').replaceChildren(...open.map(row));
  $('taskEmpty').hidden = open.length > 0;
  $('doneHead').hidden = !done.length;
  $('doneToggle').textContent = '完了 ' + done.length + ' 件を' + (doneOpen ? '隠す' : '表示');
  $('doneList').hidden = !doneOpen;
  $('doneList').replaceChildren(...(doneOpen ? done.map(row) : []));
  const total = T.list.filter((t) => !t.done).length;
  $('tasksBtn').textContent = total ? 'タスク ' + total : 'タスク';
  if (focusId) { const i = document.querySelector('#tasks li[data-id="' + focusId + '"] .tx'); if (i) i.focus(); }
}
function removeTask(t) { change({ k: 'del', t: t.t, b: t.b }); }
function moveTask(t, dir) { // 同じボードの未完了どうしで入れ替える
  const open = T.list.filter((x) => !x.done && x.b === t.b), i = open.indexOf(t), j = i + dir;
  if (i < 0 || j < 0 || j >= open.length) return;
  change({ k: 'move', t: t.t, b: t.b, dir }); renderTasks(t.id);
}
$('taskNew').onkeydown = (e) => {
  if (e.key !== 'Enter' || composing(e)) return;
  const v = e.target.value.replace(/\s+/g, ' ').trim(); if (!v) return;
  e.target.value = ''; change({ k: 'add', t: v, b: curBoard() });
};
$('doneToggle').onclick = () => { doneOpen = !doneOpen; lsSet('memue.tasks.doneOpen', doneOpen ? '1' : null); renderTasks(); };
$('doneClear').onclick = () => {
  const b = curBoard(), n = T.list.filter((t) => t.done && t.b === b).length;
  if (!n || !confirm('「' + b + '」の完了したタスク ' + n + ' 件を消しますか？（元に戻せません）')) return;
  change({ k: 'clear', b });
};
$('boardRename').onclick = () => {
  const from = curBoard(), to = cleanName(prompt('ボードの新しい名前', from));
  if (!to || to === from) return;
  if (T.boards.includes(to) && !confirm('「' + to + '」はすでにあります。「' + from + '」のタスクをそちらにまとめますか？')) return;
  change({ k: 'renameBoard', from, to }); setBoard(to); renderTasks();
};
$('boardDel').onclick = () => {
  const name = curBoard(), n = T.list.filter((t) => t.b === name).length;
  if (T.boards.length < 2) { alert('最後のボードは削除できません。'); return; }
  if (!confirm('ボード「' + name + '」を削除しますか？' + (n ? '\n中のタスク ' + n + ' 件（完了を含む）も消えます。' : ''))) return;
  change({ k: 'delBoard', name }); setBoard(T.boards[0]); renderTasks();
};
$('tasksBtn').onclick = () => showTasks(true);
$('memoBtn').onclick = () => { showTasks(false); if (!phone) openLatest(); else if (!cur) openPhone(); };

// ---------- タグ（本文を読んで自動で付ける。手直しとタグの言葉は memue-tags.json に保存） ----------
// 付けるのはこの端末の中だけで行い、メモの内容はどこにも送らない。メモの本文には何も書き足さない。
// memue-tags.json：{ tags: [{ name, words: [...] }], memos: { メモのid: { add: [...], del: [...] } } }
//   words のどれかが題や本文にあると、そのタグが付く。memos は手で足した・外したタグで、自動の結果より優先する。
// .md でないので、QuickMemo（AHK）や以前の版の一覧には出ない。
// 2台で同時に変えたときは、tasks.md と同じく、こちらの操作だけを最新の内容に当て直す。
const TAGS_FILE = 'memue-tags.json';
const GCACHE = 'memue.tags.cache', GAUTO = 'memue.tags.auto'; // memue-tags.json の写し / 自動で付けた結果の写し
const DEFAULT_TAGS = [
  { name: '授業', words: ['授業', '授業案', '演習', '受講', '履修', '期末'] },
  { name: '論文', words: ['論文', '先行研究', '脚注', '査読', '要旨', '学会'] },
  { name: '読書', words: ['読んだ', '読了', '図書', 'ISBN'] },
  { name: '連絡', words: ['お疲れさまです', 'お世話になって', 'ご連絡', 'よろしくお願い'] },
  { name: 'やること', words: ['[ ]', '今日中に', '忘れない'] },
];
let G = { tags: DEFAULT_TAGS, memos: {} }, gRev = null, gOps = [], gTimer = null, gSaving = null, gLoaded = false, gBad = false;
let gVer = '', gAuto = {}, gBusy = false; // gAuto: メモの名前 -> { r: rev, a: [タグ] }。gVer（言葉の版）が変わったら付け直す
let tagFilter = ''; // '' すべて / '-none' タグなし / '=名前'
try { const c = JSON.parse(lsGet(GAUTO) || 'null'); if (c) { gVer = c.v; gAuto = c.a; } } catch {}

const normText = (s) => String(s || '').normalize('NFKC').toLowerCase();
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = new Map();
function countWord(hay, w) { // 英字の語は、ほかの単語の一部に当たらないように前後を見る（5字以上は語尾の変化を許す）
  let re = wordRe.get(w);
  if (!re) {
    const n = normText(w), a = /^[\p{Script=Latin}\d]/u.test(n) ? '(?<![\\p{Script=Latin}\\d])' : '', z = /^[a-z\d]{1,4}$/.test(n) ? '(?![\\p{Script=Latin}\\d])' : '';
    re = new RegExp(a + reEsc(n) + z, 'gu'); wordRe.set(w, re);
  }
  const m = hay.match(re); return m ? m.length : 0;
}
// 題と本文から、合うタグを強い順に3つまで返す。長いメモほど、多くの語がそろわないと付けない
function autoTags(name, text, tags) {
  const title = normText(bare(name).replace(/^\d{8}-\d{6}\s*/, '') + '\n' + firstLine(text)), body = normText(text.slice(0, 8000));
  const need = body.length < 600 ? 1 : body.length < 3000 ? 2 : 3, hit = [];
  for (const t of tags) {
    let score = 0, total = 0;
    for (const w of t.words) {
      const n = countWord(body, w); total += n; if (n) score++;
      if (countWord(title, w)) score += 2;
    }
    if (total >= 5) score++;
    if (score >= need) hit.push([t.name, score]);
  }
  hit.sort((a, b) => b[1] - a[1]);
  return hit.filter((h) => h[1] * 3 >= hit[0][1]).slice(0, 3).map((h) => h[0]); // 一番強いものに比べて弱すぎるものは落とす
}
const memoId = (name) => (/^\d{8}-\d{6}/.exec(name) || [bare(name)])[0]; // 題を変えても同じメモとわかるように、日時の部分で見分ける
function tagsOf(name) {
  const m = G.memos[memoId(name)] || {}, add = m.add || [], del = m.del || [], auto = (gAuto[name] || { a: [] }).a;
  return G.tags.map((t) => t.name).filter((n) => add.includes(n) || (auto.includes(n) && !del.includes(n)));
}
async function retag() { // 変わったメモだけを付け直す。画面が止まらないように少しずつ進める
  if (gBusy || !$('tagSel')) return; gBusy = true;
  try {
    const v = JSON.stringify(G.tags); let changed = v !== gVer, slice = performance.now();
    if (changed) { gVer = v; gAuto = {}; }
    for (const [name, d] of [...texts]) {
      if (gAuto[name] && gAuto[name].r === d.rev) continue;
      gAuto[name] = { r: d.rev, a: autoTags(name, d.text, G.tags) }; changed = true;
      if (performance.now() - slice > 12) { await new Promise((r) => setTimeout(r)); slice = performance.now(); }
      if (JSON.stringify(G.tags) !== gVer) break; // 途中で言葉が変わった
    }
    for (const n of Object.keys(gAuto)) if (!texts.has(n)) { delete gAuto[n]; changed = true; }
    if (changed) { lsSet(GAUTO, JSON.stringify({ v: gVer, a: gAuto })); renderList(); renderTagRow(); }
  } finally { gBusy = false; }
  if (JSON.stringify(G.tags) !== gVer) retag();
}

function parseTags(text) {
  const o = JSON.parse(text), tags = [];
  if (!o || !Array.isArray(o.tags)) throw new Error('書式が違います');
  for (const t of o.tags) if (t && t.name && !tags.some((x) => x.name === t.name)) tags.push({ name: String(t.name), words: (Array.isArray(t.words) ? t.words : []).map(String).filter((w) => w.trim()) });
  return { tags, memos: o.memos && typeof o.memos === 'object' ? o.memos : {} };
}
const serializeTags = () => '{\n  "tags": [\n' + G.tags.map((t) => '    ' + JSON.stringify(t)).join(',\n') + '\n  ],\n  "memos": {\n'
  + Object.keys(G.memos).sort().map((k) => '    ' + JSON.stringify(k) + ': ' + JSON.stringify(G.memos[k])).join(',\n') + '\n  }\n}\n';
function applyTagOp(g, op) {
  if (op.k === 'set') { // 1つのメモに足す・外す
    if (op.on && !g.tags.some((t) => t.name === op.tag)) g.tags = [...g.tags, { name: op.tag, words: [op.tag] }];
    const m = g.memos[op.id] || {}, rest = (a) => (a || []).filter((x) => x !== op.tag);
    const n = { add: rest(m.add), del: rest(m.del) }; n[op.on ? 'add' : 'del'].push(op.tag); g.memos[op.id] = n;
  } else if (op.k === 'dict') { // タグの編集。from は変える前の名前
    const to = new Map(op.tags.filter((t) => t.from).map((t) => [t.from, t.name]));
    g.tags = op.tags.map((t) => ({ name: t.name, words: t.words }));
    for (const m of Object.values(g.memos)) for (const k of ['add', 'del']) if (m[k]) m[k] = m[k].map((x) => to.get(x) || x);
  } else if (op.k === 'move' && g.memos[op.id]) { g.memos[op.to] = g.memos[op.id]; delete g.memos[op.id]; }
  else if (op.k === 'drop') delete g.memos[op.id];
}
function changeTags(op) {
  if (gBad) return alert(TAGS_FILE + ' を読めないため、変更できません。ファイルの中身を確かめてください。');
  applyTagOp(G, op); gOps.push(op); retag(); renderList(); renderTagRow();
  clearTimeout(gTimer); gTimer = setTimeout(saveTags, 800);
}
async function fetchTags() {
  let d;
  try { d = await backend.download(TAGS_FILE); }
  catch (e) { if (notFound(e)) return { rev: null, g: { tags: DEFAULT_TAGS, memos: {} } }; throw e; }
  try { const g = parseTags(d.text); gBad = false; return { rev: d.rev, g, text: d.text }; }
  catch (e) { gBad = true; throw new Error(TAGS_FILE + ' を読めません'); } // 壊れているときは上書きしない
}
function useTags(r) {
  G = r.g; gRev = r.rev; lsSet(GCACHE, r.text ? JSON.stringify({ rev: r.rev, text: r.text }) : null);
  retag(); renderList(); renderTagRow();
}
async function loadTags() {
  if (!$('tagSel')) return;
  try { const c = JSON.parse(lsGet(GCACHE) || 'null'); if (c && !gLoaded) { G = parseTags(c.text); gRev = c.rev; renderList(); renderTagRow(); } } catch {}
  const r = await fetchTags(); if (gOps.length) { gLoaded = true; return; } // 読む間に変えた分は、保存のときに当て直す
  useTags(r); gLoaded = true;
}
async function saveTags() {
  clearTimeout(gTimer);
  if (gSaving) return gSaving.then(() => { if (gOps.length) return saveTags(); });
  if (!gOps.length || !backend || gBad) return;
  gSaving = (async () => {
    for (let tries = 0; tries < 4; tries++) {
      const sent = gOps.length, text = serializeTags();
      try {
        const m = await backend.upload(TAGS_FILE, text, gRev ? { update: gRev } : 'add', { bom: false, crlf: false });
        gRev = m.rev; gOps = gOps.slice(sent); lsSet(GCACHE, JSON.stringify({ rev: gRev, text }));
        if (!gOps.length) return;
      } catch (e) {
        try {
          if (!isConflict(e)) throw e;
          const r = await fetchTags(); for (const op of gOps) applyTagOp(r.g, op);
          G = r.g; gRev = r.rev; retag(); renderList(); renderTagRow();
        } catch (e2) { setStatus('タグを保存できません: ' + e2.message, true); gTimer = setTimeout(saveTags, 5000); return; }
      }
    }
    gTimer = setTimeout(saveTags, 5000);
  })();
  try { await gSaving; } finally { gSaving = null; }
}
function tagsRemote(f) { // 一覧の更新のたびに呼ばれる
  if (!gLoaded || gOps.length || gSaving || (f ? f.rev : null) === gRev) return;
  fetchTags().then((r) => { if (!gOps.length && !gSaving) useTags(r); }).catch((e) => setStatus(e.message, true));
}

const tagShown = (name) => { if (!tagFilter) return true; const t = tagsOf(name); return tagFilter === '-none' ? !t.length : t.includes(tagFilter.slice(1)); };
function renderTagSel() { // 一覧の絞り込み
  const sel = $('tagSel'); if (!sel || document.activeElement === sel) return; // 開いている間は作り直さない
  const cnt = new Map(); let none = 0;
  for (const f of files) { const t = tagsOf(f.name); if (!t.length) none++; for (const x of t) cnt.set(x, (cnt.get(x) || 0) + 1); }
  if (tagFilter[0] === '=' && !G.tags.some((t) => '=' + t.name === tagFilter)) tagFilter = '';
  const opt = (v, s) => { const o = el('option', '', s); o.value = v; return o; };
  sel.replaceChildren(opt('', 'すべてのタグ'), ...G.tags.map((t) => opt('=' + t.name, t.name + ' ' + (cnt.get(t.name) || 0))), opt('-none', 'タグなし ' + none), opt('!edit', 'タグを編集…'));
  sel.value = tagFilter;
}
function renderTagRow() { // 開いているメモのタグ。押すと外れる
  const row = $('tagRow'); if (!row) return;
  row.hidden = !cur || !!cur.phone; if (row.hidden) return;
  const id = memoId(cur.name), mine = tagsOf(cur.name);
  const chips = mine.map((n) => { const b = el('button', '', n); b.title = '「' + n + '」を外す'; b.onclick = () => changeTags({ k: 'set', id, tag: n, on: false }); return b; });
  const add = el('select'); add.title = 'タグを足す'; add.setAttribute('aria-label', 'タグを足す');
  const opt = (v, s) => { const o = el('option', '', s); o.value = v; return o; };
  add.append(opt('', '＋'), ...G.tags.filter((t) => !mine.includes(t.name)).map((t) => opt('=' + t.name, t.name)), opt('!new', '新しいタグ…'));
  add.onchange = () => {
    const v = add.value, tag = v === '!new' ? (prompt('新しいタグの名前') || '').replace(/\s+/g, ' ').trim() : v.slice(1);
    add.value = ''; if (tag) changeTags({ k: 'set', id, tag, on: true });
  };
  row.replaceChildren(...chips, add);
}
function editTags() { // タグの名前と、手がかりにする言葉の編集
  const box = $('tagRows');
  const row = (t) => {
    const li = el('li'), name = el('input', 'name'), words = el('textarea', 'words'), del = el('button', '', '削除');
    name.value = t.name; name.placeholder = 'タグ'; name.dataset.from = t.name; words.value = t.words.join('、'); words.rows = 2; words.placeholder = '手がかりの言葉（、で区切る）'; words.spellcheck = false;
    del.type = 'button'; del.onclick = () => li.remove(); li.append(name, words, del); return li;
  };
  box.replaceChildren(...G.tags.map(row));
  $('tagAdd').onclick = () => { const r = row({ name: '', words: [] }); box.append(r); r.querySelector('.name').focus(); };
  $('tagSave').onclick = () => {
    const out = [];
    for (const li of box.children) {
      const name = li.querySelector('.name').value.replace(/\s+/g, ' ').trim(); if (!name) continue;
      const words = [...new Set(li.querySelector('.words').value.split(/[、,\n]/).map((w) => w.trim()).filter(Boolean))], same = out.find((x) => x.name === name);
      if (same) same.words = [...new Set([...same.words, ...words])]; else out.push({ name, words, from: li.querySelector('.name').dataset.from });
    }
    $('tagDlg').close(); changeTags({ k: 'dict', tags: out });
  };
  $('tagCancel').onclick = () => $('tagDlg').close();
  $('tagDlg').showModal();
}
if ($('tagSel')) $('tagSel').onchange = () => {
  const v = $('tagSel').value; $('tagSel').blur();
  if (v === '!edit') { $('tagSel').value = tagFilter; return editTags(); }
  tagFilter = v; $('list').scrollTop = 0; renderList();
};

// ---------- アウトライナー（別ページ。データはそのページがブラウザ内に保存） ----------
// 移る前に、メモ・タスク・iPhone.md の書きかけを送っておく。履歴は積まない（戻るボタンで行き来がループしないように）
$('outlinerBtn').onclick = async () => {
  if (!(await flush())) return;
  if (cur) cur.dirty = false; // 破棄を選んだ場合に、離れるときの確認を二重に出さない
  if (ops.length) await saveTasks();
  if (gOps.length) await saveTags();
  if (phone) { writeDraft(); await phonePush(); }
  location.replace('outliner.html');
};

if ('serviceWorker' in navigator && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) navigator.serviceWorker.register('sw.js').catch(() => {});
boot().catch((e) => { setStatus(e.message, true); if ($('app').hidden) { $('gate').hidden = false; $('gateErr').textContent = e.message; } });
