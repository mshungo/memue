// 予定の画面の、つかむ・書く・直す・消す・元に戻す。切り替えが済むまでは「練習」を押している間だけ働く（calendar.js のあとに読む）
'use strict';
const SNAP = 10, HOUR = () => parseFloat(getComputedStyle(document.body).getPropertyValue('--hour'));
const defAlarm = (start) => (start.length > 10 ? [30, 1440] : []); // 新しい予定の通知。Google カレンダーの今の設定と同じ（終日には付かない）
const snap = (m) => Math.round(m / SNAP) * SNAP, absOf = (s) => C.num(s) * 1440 + C.min(s), at = (abs) => C.stamp(Math.floor(abs / 1440), ((abs % 1440) + 1440) % 1440);
const clock = (s) => s.slice(11), sameTime = (a, b) => a.start === b.start && a.end === b.end;

// ---------- 練習の切り替え ----------
$('pracBtn').setAttribute('aria-pressed', practice); document.body.classList.toggle('practice', practice); document.body.classList.toggle('editable', editable); $('tools').hidden = $('quickBox').hidden = !editable; $('pracBtn').hidden = live; $('resetBtn').hidden = !practice;
const again = () => { history.replaceState(null, '', '#' + day); location.reload(); };
$('pracBtn').onclick = async () => { clearTimeout(flushT); if (practice && queue.length) await flush(); lsSet('memue.cal.practice', practice ? '0' : '1'); again(); };
$('resetBtn').onclick = async () => {
  if (!backend || !practice || !confirm('練習で直した内容を捨てて、写しを作り直す？')) return;
  clearTimeout(flushT); if (flushing) await flushing; queue = []; await keepQueue(); setStatus('写しを作っている…');
  try { await backend.dropCopy(); await backend.makeCopy(); again(); } catch (e) { fail(e); }
};

// ---------- 直しを入れる・元に戻す ----------
const done = [], undone = []; let fresh = '';
function commit(list) { if (!list || !list.length) return; done.push(list); undone.length = 0; const n = list.find((c) => c.after); fresh = n ? list[list.length - 1].after?.id || n.after.id : ''; change(list); setTimeout(() => { fresh = ''; for (const b of document.querySelectorAll('.fresh')) b.classList.remove('fresh'); }, 1200); }
function back(a, b) { if (!editable || !a.length) return; const l = C.undo(a.pop()); b.push(l); change(l); }
const undoOne = () => back(done, undone), redoOne = () => back(undone, done);
$('undoBtn').onclick = undoOne; $('redoBtn').onclick = redoOne;
const scopes = { one: 'この回だけ', after: 'これ以降', all: '全部' };
function askScope(list) { // 繰り返しの予定のとき、どこまで直すか。やめたら null
  return new Promise((res) => {
    const d = $('scDlg');
    $('scBtns').replaceChildren(...list.map((k) => { const b = el('button', '', scopes[k]); b.onclick = () => { d.close(); res(k); }; return b; }), (() => { const b = el('button', 'muted', 'やめる'); b.onclick = () => d.close(); return b; })());
    d.onclose = () => { if (!d.open) res(null); }; d.showModal(); place(d, lastRect); // 閉じた合図は遅れて届くことがあるので、選んだときはそれを待たない
  });
}
async function put2(o, p) { // 1回分 o を p の中身に変える
  const scope = o.ev.rule ? await askScope('rule' in p ? ['after', 'all'] : ['one', 'after', 'all']) : 'all';
  if (scope) commit(C.edit(o.ev, o, scope, p)); return !!scope;
}
async function erase(o) {
  if (!o.ev.rule) return commit(C.remove(o.ev, o, 'all'));
  const scope = await askScope(['one', 'after', 'all']); if (!scope) return; let kids = [];
  if (scope !== 'one') { // 前に動かした回は別の月のファイルにあるかもしれないので、全部の月を見る
    try { if (!remote) remote = await versions(); await pool([...remote.keys()], 6); } catch (e) { fail(e); return setStatus('全期間を読めないので、まだ消していない', true); }
    for (const n of mem.keys()) for (const e of shown(n)) if (e.of === o.ev.id) kids.push(e);
  }
  commit(C.remove(o.ev, o, scope, kids));
}

// ---------- calendar.js から呼ばれるところ ----------
let drag = null, endedAt = 0;
const lone = (o) => !o.hol && editable;
window.calChip = (b, o) => {
  if (cur && !cur.el && sameOcc(cur.o, o)) { b.classList.add('open'); b.style.setProperty('--c', COLORS[cur.color] || '#4285f4'); }
  if (!lone(o)) return;
  if (!long(o) && !(absOf(o.end) - absOf(o.start) <= 20)) b.classList.add('grip');
  if (drag && drag.on && drag.o && drag.o.ev.id === o.ev.id && drag.o.start === o.start) b.classList.add('lift');
  if (fresh && o.ev.id === fresh) b.classList.add('fresh');
};
const inGrid = (t) => t && t.parentElement && t.parentElement.closest('#grid, #month');
window.calHold = () => { for (const x of [drag && drag.el, held]) if (x && x.isConnected && inGrid(x)) $('hold').append(x); }; // つかんでいる間に描き直しても、指の動きが途切れないように残しておく
window.calPainted = () => { $('undoBtn').disabled = !done.length; $('redoBtn').disabled = !undone.length; if (drag && drag.on) paint(); seat(); };
window.calBusy = () => !!(drag && drag.on) || Date.now() - endedAt < 500;

// ---------- 予定の中に書く・吹き出し ----------
// cur は、いま開いている予定。o が無ければ新しい予定。el は予定の中の入力欄（無ければ見ているだけ）
let cur = null, held = null, shut = false, byTouch = false, lastRect = null;
const sameOcc = (a, b) => !!a && !!b && a.ev.id === b.ev.id && a.start === b.start;
const chipOf = (o) => { const l = [...document.querySelectorAll('#grid .ev, #month .ev')].filter((b) => sameOcc(b.occ, o)); return l.find((b) => { const r = b.getBoundingClientRect(); return r.width && r.bottom > 0 && r.top < innerHeight; }) || l[0]; };
const openDlg = () => ($('edDlg').open ? $('edDlg') : $('evDlg').open ? $('evDlg') : null);
function anchor() { // 吹き出しの付け根。表の見えている部分に収める
  const b = cur && (cur.el || (cur.o && chipOf(cur.o))); if (!b || !b.isConnected) return cur && cur.rect; const r = b.getBoundingClientRect(); if (!r.width) return cur.rect;
  const g = $('month').hidden ? $('grid') : $('month'), q = g.getBoundingClientRect(), head = b.closest('.col') ? g.querySelector('.top').getBoundingClientRect().bottom : q.top, fit = (y) => Math.max(head, Math.min(q.bottom, y));
  return cur.rect = { left: r.left, right: r.right, top: fit(r.top), bottom: fit(r.bottom) };
}
function place(d, r) { // 予定の横に出す。横に余地が無ければ（スマホなど）下か上。キーボードが出ている間は、見えている高さに収める
  const W = innerWidth, H = visualViewport ? visualViewport.height : innerHeight; d.style.setProperty('--seen', H + 'px'); const w = d.offsetWidth, h = d.offsetHeight, G = 10, lim = (v, a, z) => Math.max(a, Math.min(z, v)); let side = '', x, y;
  if (!r) { x = (W - w) / 2; y = (H - h) / 3; }
  else if (!narrow.matches && r.right + G + w <= W - 8) { side = 'right'; x = r.right + G; y = r.top; } else if (!narrow.matches && r.left - G - w >= 8) { side = 'left'; x = r.left - G - w; y = r.top; }
  else { x = (r.left + r.right - w) / 2; if (r.bottom + G + h <= H - 8) { side = 'below'; y = r.bottom + G; } else if (r.top - G - h >= 8) { side = 'above'; y = r.top - G - h; } else y = r.top + 44; } // どちらにも入らなければ、書いている行だけは隠さない
  x = lim(x, 8, Math.max(8, W - w - 8)); y = lim(y, 8, Math.max(8, H - h - 8)); d.dataset.side = side; d.style.left = x + 'px'; d.style.top = y + 'px';
  if (r) { d.style.setProperty('--ty', lim(r.top + 12 - y, 12, h - 22) + 'px'); d.style.setProperty('--tx', lim((r.left + r.right) / 2 - x - 5, 12, w - 22) + 'px'); }
}
const seat = () => { const d = openDlg(); if (d && cur) place(d, anchor()); };
function dots(box, now, pick) { box.replaceChildren(...['', ...Object.keys(COLORS)].map((k) => { const b = el('button'); b.type = 'button'; b.style.setProperty('--c', COLORS[k] || '#4285f4'); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', k === now); b.setAttribute('aria-label', '色' + (k || '（標準）')); b.onmousedown = (e) => e.preventDefault(); b.onclick = () => pick(k); return b; })); } // 色を押しても、書いている所から離れない
function tint(k) { cur.color = k; const b = cur.el || (cur.o && chipOf(cur.o)); if (b) b.style.setProperty('--c', COLORS[k] || '#4285f4'); dots($('evColors'), k, tint); }
function balloon(edit) { $('evTools').hidden = !edit; $('evDel').hidden = !cur.o; if (edit) dots($('evColors'), cur.color, tint); $('evDlg').show(); }
window.calOpen = (o) => { // 予定を押した。マウスなら題をその場で書ける。指なら中身を見せ、もう一度押すと書ける
  if (!finish()) return; cur = { o, p: { start: o.start, end: o.end }, title: o.ev.title, color: o.ev.color || '' }; const edit = lone(o); $('evTitle').hidden = false; balloon(edit);
  if (edit && !byTouch) write(); else { const b = chipOf(o); if (b) b.classList.add('open'); } seat();
};
function begin(p) { // なぞった所に、新しい予定の入力欄を置く
  if (!finish()) return; cur = { o: null, p, title: '', color: '' }; $('evTitle').hidden = true; $('evBody').replaceChildren(el('p', '', when(p))); balloon(true); write(); seat();
}
function offer(p, r) { // 見るだけの画面でなぞったとき。理由を出し、押せばその場所から練習で書ける
  if (!finish()) return; cur = { o: null, p, title: '', color: '', rect: r }; $('evTitle').hidden = true; const b = el('button', 'primary', '練習で書く');
  b.onclick = () => { try { sessionStorage.setItem('memue.cal.begin', JSON.stringify(p)); } catch {} lsSet('memue.cal.practice', '1'); again(); };
  $('evBody').replaceChildren(el('p', '', when(p)), el('p', 'muted', 'まだ本物の予定には書けない。練習用の写しに書く。'), b); balloon(false); seat();
}
window.calReady = () => { let p = null; try { p = JSON.parse(sessionStorage.getItem('memue.cal.begin')); sessionStorage.removeItem('memue.cal.begin'); } catch {} if (p && editable && !cur && mode() !== 'month') begin(p); };
function write() {
  const k = cur, b = k.o && chipOf(k.o), box = el('div'), a = el('textarea'), H = HOUR(); if (k.o && !b) return;
  if (b) { box.className = b.className + ' ink'; box.classList.remove('past', 'fresh', 'lift', 'grip', 'open', 'pin', 'short'); box.style.cssText = b.style.cssText; }
  else {
    box.className = 'ev ink'; const d0 = C.num(k.p.start), cols = [...document.querySelectorAll('#grid .col')], i = cols.findIndex((c) => C.num(c.dataset.day) === d0);
    if (long(k.p)) { const strip = document.querySelector('#grid .strip'), row = Math.max(0, ...[...strip.children].map((x) => parseInt(x.style.gridRowStart, 10) || 0)) + 1; box.style.gridArea = `${row} / ${i + 2} / auto / ${Math.min(cols.length, i + C.lastDay(k.p) - d0 + 1) + 2}`; strip.append(box); }
    else { const from = C.min(k.p.start), to = C.num(k.p.end) > d0 ? 1440 : C.min(k.p.end); box.style.cssText = `top:${from / 60 * H}px;height:${(to - from) / 60 * H}px`; cols[i].append(box); }
  }
  box.style.setProperty('--c', COLORS[k.color] || '#4285f4'); a.value = k.title; a.rows = 1; a.setAttribute('aria-label', '題'); a.setAttribute('enterkeyhint', 'done'); a.autocomplete = 'off'; a.spellcheck = false; box.append(a); if (b) b.replaceWith(box);
  const timed = !!box.closest('.col'), base = timed ? parseFloat(box.style.height) : 0; if (timed) { box.style.left = 0; box.style.width = 'calc(100% - 2px)'; if (base >= 44) box.append(el('small', '', clock(k.p.start) + '–' + clock(k.p.end))); } else a.wrap = 'off';
  const grow = () => { if (!timed) return; a.style.flex = 'none'; a.style.height = '0'; const need = a.scrollHeight; a.style.height = a.style.flex = ''; box.style.height = Math.max(base, 24, need + (base >= 44 ? 20 : 4)) + 'px'; };
  a.oninput = () => { if (/[\r\n]/.test(a.value)) a.value = a.value.replace(/\s*[\r\n]+\s*/g, ' '); k.title = a.value; if ($('edDlg').open) $('fTitle').value = a.value; grow(); };
  a.onkeydown = (e) => { if (e.isComposing || e.keyCode === 229) return; if (e.key === 'Enter') { e.preventDefault(); finish(); } else if (e.key === 'Tab') { e.preventDefault(); const d = openDlg(); if (d) d.querySelector('button:not([hidden]), input').focus(); } }; // 変換の確定の Enter は拾わない
  k.el = box; k.area = a; $('evTitle').hidden = true; grow(); a.focus({ preventScroll: true }); a.setSelectionRange(a.value.length, a.value.length); box.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
function finish(keep = true) { // 閉じる。keep なら書いたものを入れる。足りない所があって閉じられないときだけ false
  if (!cur) return true; const k = cur, full = $('edDlg').open, title = (full ? $('fTitle').value : k.title).trim(); let p = null;
  if (keep && (title || (full && k.o))) { p = full ? readForm() : { ...k.p, title, color: k.color }; if (!p) return false; } // 何も書いていない新しい予定は、置かなかったことにする
  lastRect = anchor(); cur = null; $('evDlg').close(); $('edDlg').close(); for (const b of document.querySelectorAll('.ev.open')) b.classList.remove('open');
  const o = k.o, kept = p && o && sameTime(p, o) && JSON.stringify(C.tidy({ ...o.ev, ...p, start: o.ev.start, end: o.ev.end })) === JSON.stringify(C.tidy(o.ev)); if (kept) p = null;
  if (k.el || p || k.color !== ((o && o.ev.color) || '')) render();
  if (p) o ? put2(o, p) : commit([{ before: null, after: C.tidy({ id: C.newId(), alarm: defAlarm(p.start), ...p }) }]); return true;
}
window.calInk = () => !!(cur && cur.el); window.calDone = () => finish();
$('evDel').onclick = () => { const o = cur.o; finish(false); erase(o); }; $('evMore').onclick = () => { form(cur.o, cur.p); $('evDlg').close(); $('edDlg').show(); if (byTouch && cur.title) document.activeElement.blur(); seat(); };
addEventListener('pointerdown', (e) => { // 外を押したら閉じる
  byTouch = e.pointerType !== 'mouse'; shut = false; if (!cur) return; const t = e.target, c = t.closest('.ev');
  if ((cur.el && cur.el.contains(t)) || t.closest('dialog') || (!cur.el && !$('edDlg').open && c && sameOcc(c.occ, cur.o))) return;
  held = t.closest('.ev, .col, .cell') || t; shut = finish() ? 'yes' : 'no';
}, true);
addEventListener('pointerup', (e) => { held = null; if (!drag) $('hold').replaceChildren(); if (shut === 'no' || (shut && !(e.target.closest && e.target.closest('header, footer, .ev')))) endedAt = Date.now(); shut = false; }, true); // 閉じるために押した分では、ほかのことをしない
$('grid').addEventListener('scroll', seat, { passive: true }); for (const v of [window, window.visualViewport]) if (v) v.addEventListener('resize', () => { if (cur && cur.el && byTouch) cur.el.scrollIntoView({ block: 'nearest' }); seat(); });
{ const ro = new ResizeObserver(seat); ro.observe($('evDlg')); ro.observe($('edDlg')); }

// ---------- つかんで動かす・端を引く・なぞって作る ----------
function spot(x, y) { // 画面の位置 → 日と分。見出しと終日の段の上なら strip
  const top = document.querySelector('#grid .top'), cols = [...document.querySelectorAll('#grid .col')]; if (!cols.length) return null;
  const r0 = cols[0].getBoundingClientRect(), i = Math.max(0, Math.min(cols.length - 1, Math.floor((x - r0.left) / r0.width)));
  return { day: C.num(cols[i].dataset.day), min: Math.max(0, Math.min(1440, (y - r0.top) / HOUR() * 60)), strip: y < top.getBoundingClientRect().bottom };
}
const cellAt = (x, y) => { const c = document.elementsFromPoint(x, y).find((e) => e.classList.contains('cell')); return c ? C.num(c.dataset.day) : null; };
function down(e) {
  if (e.button || !e.isPrimary || drag || $('found').hidden === false) return;
  if (shut === 'no' || e.target === $('grid') || e.target === $('month') || e.target.closest('.ink')) return; // 表そのものに当たるのは、送りの棒
  const chip0 = e.target.closest('.ev'), o = chip0 && chip0.occ, touch0 = e.pointerType !== 'mouse'; if (chip0 && !(o && lone(o))) return;
  const month = !$('month').hidden; if (month && !o) return; if (!o && e.target.closest('.dh, .axis')) return;
  const s = month ? { day: cellAt(e.clientX, e.clientY) } : spot(e.clientX, e.clientY); if (!s || s.day == null) return;
  let kind = o ? 'move' : 'new';
  if (o && chip0.classList.contains('grip') && chip0.parentElement.dataset.day === C.str(C.min(o.end) ? C.num(o.end) : C.num(o.end) - 1)) { const r = chip0.getBoundingClientRect(); if (r.bottom - e.clientY < (touch0 ? 16 : 7) && r.height > (touch0 ? 44 : 20)) kind = 'size'; }
  drag = { kind, o, month, el: e.target, from: s, x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, touch: touch0, on: false, p: null, id: e.pointerId, shut: !!shut };
  if (touch0) drag.timer = setTimeout(start, 350); // 長押し。それまでに指が動けば、画面の送りとして扱う
}
function start() {
  if (!drag) return; if (!finish()) return drop(); drag.on = true; document.body.classList.add('dragging'); if (drag.touch && navigator.vibrate) navigator.vibrate(15);
  if (drag.o) for (const b of document.querySelectorAll('.ev')) if (b.occ && b.occ.ev.id === drag.o.ev.id && b.occ.start === drag.o.start) b.classList.add('lift');
  aim(); drag.roll = requestAnimationFrame(roll);
}
function move(e) {
  if (!drag || e.pointerId !== drag.id) return; drag.x = e.clientX; drag.y = e.clientY;
  if (!drag.on) { const far = Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0); if (drag.touch) { if (far > 9) drop(); } else if (far > 4) start(); return; }
  aim();
}
function aim() { // いまの指の位置から、置いたときの日時を決める
  const d = drag, o = d.o; let p = null;
  if (d.month) { const c = cellAt(d.x, d.y); if (c != null) { const k = c - d.from.day, mv = (s) => C.str(C.num(s) + k) + s.slice(10); p = { start: mv(o.start), end: mv(o.end) }; } }
  else {
    const s = spot(d.x, d.y); if (!s) return; const abs = s.day * 1440 + s.min, a0 = d.from.day * 1440 + (d.from.min || 0);
    if (d.kind === 'new') {
      if (d.from.strip) { const a = Math.min(d.from.day, s.day), z = Math.max(d.from.day, s.day); p = { start: C.str(a), end: C.str(z + 1) }; }
      else { const a = Math.floor(a0 / SNAP) * SNAP, moved = Math.abs(d.y - d.y0) > 6, z = d.from.day * 1440 + snap(s.min); p = !moved ? { start: at(a), end: at(a + 60) } : z >= a ? { start: at(a), end: at(Math.max(z, a + SNAP)) } : { start: at(z), end: at(a) }; }
    } else if (d.kind === 'size') p = { start: o.start, end: at(Math.max(snap(abs), absOf(o.start) + SNAP)) };
    else if (long(o)) { // 終日と何日も続くもの。時間の表へ下ろすと1時間の予定になる（何日も続くものは日だけ動く）
      if (!s.strip && C.allDay(o.ev) && C.lastDay(o) === C.num(o.start)) { const a = s.day * 1440 + snap(s.min); p = { start: at(a), end: at(a + 60) }; }
      else { const k = s.day - d.from.day, mv = (t) => C.str(C.num(t) + k) + t.slice(10); p = { start: mv(o.start), end: mv(o.end) }; }
    } else if (s.strip) p = { start: C.str(s.day), end: C.str(s.day + 1) };
    else { const a = absOf(o.start) + (Math.abs(d.y - d.y0) < 5 && !d.rolled ? (s.day - d.from.day) * 1440 : snap(absOf(o.start) + abs - a0) - absOf(o.start)); p = { start: at(a), end: at(a + absOf(o.end) - absOf(o.start)) }; } // 横だけの動きなら時刻は変えない
  }
  d.p = p; paint();
}
function paint() { // 置く場所の見本
  for (const g of document.querySelectorAll('.ghost')) g.remove(); for (const h of document.querySelectorAll('.drop')) h.classList.remove('drop');
  const p = drag && drag.p; if (!p) return; const a = C.num(p.start), z = C.lastDay(p);
  if (drag.month || long(p)) { for (const h of document.querySelectorAll(drag.month ? '.cell' : '.dh')) { const n = C.num(h.dataset.day); if (n >= a && n <= z) h.classList.add('drop'); } return; }
  const H = HOUR();
  for (const c of document.querySelectorAll('#grid .col')) {
    const n = C.num(c.dataset.day); if (n < a || n > z) continue; const from = n === a ? C.min(p.start) : 0, to = n === C.num(p.end) ? C.min(p.end) : 1440;
    const g = el('div', 'ghost'); g.style.cssText = `--c:${drag.o ? colorOf(drag.o.ev) : '#4285f4'};top:${from / 60 * H}px;height:${Math.max(18, (to - from) / 60 * H)}px`; g.append(el('b', '', clock(p.start) + '–' + clock(p.end))); if (drag.o) g.append(drag.o.ev.title); c.append(g);
  }
}
function roll(t) { // 端まで持っていくと、上下は少しずつ、左右は次の期間へ送る
  if (!drag || !drag.on) return; drag.roll = requestAnimationFrame(roll); if (drag.month) return;
  const g = $('grid'), r = g.getBoundingClientRect(), top = g.querySelector('.top').getBoundingClientRect().bottom, { x, y } = drag;
  const v = y > r.bottom - 36 ? 7 : y > top && y < top + 30 && drag.kind !== 'new' && drag.y < drag.y0 ? -7 : 0; if (v) { const b = g.scrollTop; g.scrollTop += v; if (g.scrollTop !== b) { drag.rolled = true; aim(); } }
  const side = drag.kind !== 'move' ? 0 : x > r.right - 22 ? 1 : x < r.left + 22 ? -1 : 0;
  if (!side) drag.edge = 0; else if (!drag.edge) drag.edge = t; else if (t - drag.edge > 700) { drag.edge = t; step(side); aim(); }
}
function drop() { // やめる
  if (!drag) return; clearTimeout(drag.timer); cancelAnimationFrame(drag.roll); const was = drag; drag = null; if (was.on) { endedAt = Date.now(); document.body.classList.remove('dragging'); }
  $('hold').replaceChildren(); paint(); for (const b of document.querySelectorAll('.lift')) b.classList.remove('lift'); return was;
}
async function up(e) {
  if (!drag || e.pointerId !== drag.id) return; const idle = !drag.on, g = document.querySelector('.ghost, .drop'), rect = g && g.getBoundingClientRect(), d = drop();
  if (idle) {
    if (d.o) { endedAt = Date.now(); if (cur && sameOcc(cur.o, d.o)) { if (!cur.el) { write(); seat(); } } else detail(d.o); return; }
    if (editable && !d.touch && !d.shut && !d.month) { const a = d.from.day * 1440 + Math.floor((d.from.min || 0) / 30) * 30; endedAt = Date.now(); begin(d.from.strip ? { start: C.str(d.from.day), end: C.str(d.from.day + 1) } : { start: at(a), end: at(a + 60) }); } return; // マウスは、空いた所を押すだけでも作れる
  }
  if (!d.p) return; if (d.kind === 'new') return editable ? begin(d.p) : offer(d.p, rect); lastRect = rect; if (!sameTime(d.p, d.o)) await put2(d.o, d.p);
}
for (const b of [$('grid'), $('month')]) b.addEventListener('pointerdown', down);
addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', (e) => { if (drag && e.pointerId === drag.id) drop(); });
addEventListener('click', (e) => { if (Date.now() - endedAt < 250 && !e.target.closest('dialog, footer, header')) { e.stopPropagation(); e.preventDefault(); } }, true); // つかんだあとの「押した」は数えない
{ document.addEventListener('touchend', (e) => { if (Date.now() - endedAt < 100 && e.cancelable && !e.target.closest('dialog, header, footer')) e.preventDefault(); }, { passive: false }); document.addEventListener('touchmove', (e) => { if (drag && drag.on && e.cancelable) e.preventDefault(); }, { passive: false }); for (const b of [$('grid'), $('month')]) b.addEventListener('contextmenu', (e) => { if (drag || Date.now() - endedAt < 800) e.preventDefault(); }); }

// ---------- 一行で書く ----------
const baseDay = () => { const t = nowTokyo().slice(0, 10), [a, z] = range(); return mode() === 'month' ? (t.slice(0, 7) === day.slice(0, 7) ? t : day.slice(0, 7) + '-01') : C.num(t) >= a && C.num(t) <= z ? t : C.str(a); };
const quickNow = () => C.quick($('quick').value, nowTokyo().slice(0, 10), baseDay());
$('quick').oninput = () => { $('hint').textContent = $('quick').value.trim() ? when(quickNow()).replace(/^\d+年/, '') : ''; };
$('quick').onkeydown = (e) => {
  if (e.key === 'Escape') return $('quick').blur(); if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return; e.preventDefault(); // 変換の確定の Enter は拾わない
  const q = quickNow(); if (!q.title) return; $('quick').value = ''; $('hint').textContent = '';
  commit([{ before: null, after: C.tidy({ id: C.newId(), ...q, alarm: defAlarm(q.start) }) }]); const [a, z] = range(), n = C.num(q.start); if (n < a || n > z) go(q.start.slice(0, 10));
};

// ---------- 中身を直す ----------
const F = { o: null, color: '', alarm: [], days: [], rule: '' };
const RULES = { '': 'くり返さない', day: '毎日', week: '毎週', week2: '2週ごと', month: '毎月 同じ日', nth: '毎月 第何週', year: '毎年' };
const ruleKey = (r) => (!r ? '' : r.freq === 'week' && r.step === 2 ? 'week2' : r.step > 1 ? 'keep' : r.nth ? 'nth' : r.freq);
function nthName(d) { const n = Math.ceil(+d.slice(8, 10) / 7); return n === 5 ? '最後の' : '第' + n; }
const drawColors = () => dots($('fColors'), F.color, (k) => { F.color = k; tint(k); drawColors(); });
function drawRule() {
  const r = F.o && F.o.ev.rule, d = $('fD1').value || day, s = $('fRule'), keep = ruleKey(r) === 'keep' ? { keep: ruleText(r) } : {};
  s.replaceChildren(...Object.entries({ ...RULES, ...keep }).map(([k, t]) => { const x = el('option', '', k === 'nth' ? `毎月 ${nthName(d)}${WD[C.wd(C.num(d))]}曜` : t); x.value = k; return x; })); s.value = F.rule;
  const week = /^week/.test(F.rule); $('fUntilBox').hidden = !F.rule; $('fDays').hidden = !week; if (!week) return;
  $('fDays').replaceChildren(...[1, 2, 3, 4, 5, 6, 0].map((w) => { const b = el('button', '', WD[w]); b.type = 'button'; b.setAttribute('aria-pressed', F.days.includes(w)); b.onclick = () => { F.touched = true; F.days = F.days.includes(w) ? F.days.filter((x) => x !== w) : [...F.days, w].sort(); drawRule(); }; return b; }));
}
function drawAlarms() {
  const all = $('fAll').checked, o = { start: all ? '2027-01-02' : '2027-01-02T12:00', ev: {} }, name = (m) => alarmText({ ...o, ev: { alarm: [m] } });
  const chips = F.alarm.map((m) => { const b = el('button', '', name(m) + ' ×'); b.type = 'button'; b.title = 'この通知を外す'; b.onclick = () => { F.alarm = F.alarm.filter((x) => x !== m); drawAlarms(); }; return b; });
  const s = el('select'); s.setAttribute('aria-label', '通知を足す'); s.append(Object.assign(el('option', '', '＋通知'), { value: '' }), ...(all ? [-540, 360, 900, 3780] : [0, 10, 30, 60, 180, 1440]).filter((m) => !F.alarm.includes(m)).map((m) => Object.assign(el('option', '', name(m)), { value: m })));
  s.onchange = () => { if (s.value !== '') { F.alarm = [...F.alarm, +s.value].sort((a, b) => a - b); drawAlarms(); } }; $('fAlarms').replaceChildren(...chips, s);
}
const readRule = () => {
  if (!F.rule) return null; if (F.rule === 'keep') { const r = { ...F.o.ev.rule }; delete r.until; if ($('fUntil').value) r.until = $('fUntil').value; return r; }
  const d = $('fD1').value, r = { freq: F.rule === 'week2' ? 'week' : F.rule === 'nth' ? 'month' : F.rule }; if (F.rule === 'week2') r.step = 2; if (F.rule === 'nth') { const n = Math.ceil(+d.slice(8, 10) / 7); r.nth = n === 5 ? -1 : n; }
  if (r.freq === 'week') r.days = [...new Set(F.days)].sort(); if ($('fUntil').value) r.until = $('fUntil').value; return r;
};
function form(o, t) { // 詳しい欄に入れる。o が無ければ t の日時で新しく作る。題と色は、いま書いているものを引き継ぐ
  const e = o ? o.ev : { alarm: defAlarm(t.start) }, p = o || t, all = p.start.length === 10; F.o = o; F.color = cur.color; F.alarm = [...(e.alarm || [])]; F.rule = ruleKey(e.rule); F.days = e.rule && e.rule.days ? [...e.rule.days] : [C.wd(C.num(p.start))];
  $('fTitle').value = cur.title; $('fPlace').value = e.place || ''; $('fNote').value = e.note || ''; $('fErr').textContent = ''; $('fAll').checked = all; $('fUntil').value = (e.rule && e.rule.until) || '';
  $('fD1').value = p.start.slice(0, 10); $('fD2').value = all ? C.str(C.lastDay(p)) : p.end.slice(0, 10); $('fT1').value = all ? '09:00' : clock(p.start); $('fT2').value = all ? '10:00' : clock(p.end);
  F.prev = { d: $('fD1').value, abs: absOf($('fD1').value + 'T' + $('fT1').value) }; F.touched = false;
  allDay(); drawColors(); drawRule(); $('edForm').scrollTop = 0;
}
function allDay() { $('fT1').hidden = $('fT2').hidden = $('fAll').checked; drawAlarms(); }
$('fAll').onchange = () => { F.alarm = F.o && F.o.ev.start.length === 10 === $('fAll').checked ? [...(F.o.ev.alarm || [])] : defAlarm($('fAll').checked ? '2027-01-01' : '2027-01-01T00:00'); allDay(); }; // 終日と時刻ありでは「何分前」の意味が違うので、標準に置き直す
$('fD1').onchange = $('fT1').onchange = () => { // 始まりを動かしたら、長さを保って終わりも動かす
  if (!$('fD1').value || !$('fT1').value) return; const now = absOf($('fD1').value + 'T' + $('fT1').value), k = now - F.prev.abs; if ($('fD2').value && $('fT2').value) { const z = at(absOf($('fD2').value + 'T' + $('fT2').value) + k); $('fD2').value = z.slice(0, 10); $('fT2').value = clock(z); }
  const w0 = C.wd(C.num(F.prev.d)), w1 = C.wd(C.num($('fD1').value)); if (F.days.length === 1 && F.days[0] === w0) F.days = [w1]; F.prev = { d: $('fD1').value, abs: now }; drawRule();
};
$('fUntil').onchange = () => { F.touched = true; };
$('fRule').onchange = () => { F.touched = true; F.rule = $('fRule').value; if (!F.days.length) F.days = [C.wd(C.num($('fD1').value))]; drawRule(); };
$('fTitle').oninput = () => { cur.title = $('fTitle').value; if (cur.area) cur.area.value = cur.title; };
$('fCancel').onclick = () => finish(false); $('edForm').onsubmit = (ev) => { ev.preventDefault(); if ($('fTitle').value.trim()) finish(); else $('fErr').textContent = '題がない'; };
function readForm() { // 詳しい欄の中身。足りない所があれば、そう出して null
  $('fErr').textContent = ''; const all = $('fAll').checked, d1 = $('fD1').value, d2 = $('fD2').value, bad = (s) => { $('fErr').textContent = s; return null; };
  if (!d1 || !d2 || (!all && (!$('fT1').value || !$('fT2').value))) return bad('日時が足りない');
  const p = { title: $('fTitle').value.trim(), start: all ? d1 : d1 + 'T' + $('fT1').value, end: all ? C.str(C.num(d2) + 1) : d2 + 'T' + $('fT2').value, color: F.color, place: $('fPlace').value.trim(), note: $('fNote').value.trim(), alarm: F.alarm };
  if (!p.title) return bad('題がない'); if (p.end <= p.start) return bad('終わりが始まりより前'); let rule = readRule(); if (rule && rule.freq === 'week' && !rule.days.length) return bad('曜日を選ぶ'); if (rule && rule.until && rule.until < d1) return bad('最後の日が始まりより前');
  const o = F.o;
  if (rule && rule.freq === 'week') { const first = C.num(d1), off = [0, 1, 2, 3, 4, 5, 6].find((k) => rule.days.includes(C.wd(first + k))); if (off && !(o && o.ev.rule)) { const len = C.num(p.end) - C.num(p.start); p.start = C.str(first + off) + p.start.slice(10); p.end = C.str(first + off + len) + p.end.slice(10); } } // 選んだ曜日の最初の日から始める
  // 繰り返しの欄に触ったときだけ渡す。日を動かしただけなら、曜日は計算のほうでずれる
  if (!o || F.touched) p.rule = rule; return p;
}
$('scDlg').addEventListener('pointerdown', (e) => { if (e.target === $('scDlg')) $('scDlg').close(); });

addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && drag) { e.preventDefault(); e.stopPropagation(); return drop(); }
  if (e.key === 'Escape' && cur && !$('scDlg').open && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); e.stopPropagation(); return finish(false); }
  if (!editable || document.querySelector('dialog[open]') || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return; const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? redoOne() : undoOne(); } else if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); redoOne(); } else if (k === 'n' && !e.ctrlKey && !e.altKey && !e.metaKey) { e.preventDefault(); $('quick').focus(); }
}, true);
if (backend && !drag) render(); // 先に描かれていた分に、つかむ印を付け直す
