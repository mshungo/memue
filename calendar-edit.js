// 予定の画面の、つかむ・書く・直す・消す・元に戻す。切り替えが済むまでは「練習」を押している間だけ働く（calendar.js のあとに読む）
'use strict';
const SNAP = 10, HOUR = () => parseFloat(getComputedStyle(document.body).getPropertyValue('--hour'));
const DEF_ALARM = [30, 1440]; // 新しい予定の通知。Google カレンダーの今の設定と同じ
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
    d.onclose = () => { if (!d.open) res(null); }; d.showModal(); // 閉じた合図は遅れて届くことがあるので、選んだときはそれを待たない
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
  if (!lone(o)) return;
  if (!long(o) && !(absOf(o.end) - absOf(o.start) <= 20)) b.classList.add('grip');
  if (drag && drag.on && drag.o && drag.o.ev.id === o.ev.id && drag.o.start === o.start) b.classList.add('lift');
  if (fresh && o.ev.id === fresh) b.classList.add('fresh');
};
window.calHold = () => { if (drag && drag.el && drag.el.isConnected && !$('hold').contains(drag.el)) $('hold').append(drag.el); }; // つかんでいる間に描き直しても、指の動きが途切れないように残しておく
window.calPainted = () => { $('undoBtn').disabled = !done.length; $('redoBtn').disabled = !undone.length; if (drag && drag.on) paint(); };
window.calBusy = () => !!(drag && drag.on) || Date.now() - endedAt < 500;
window.calDetail = (o) => {
  $('evDel').hidden = $('evEdit').hidden = !lone(o);
  $('evDel').onclick = () => { $('evDlg').close(); erase(o); }; $('evEdit').onclick = () => { $('evDlg').close(); form(o); };
};

// ---------- つかんで動かす・端を引く・なぞって作る ----------
function spot(x, y) { // 画面の位置 → 日と分。見出しと終日の段の上なら strip
  const top = document.querySelector('#grid .top'), cols = [...document.querySelectorAll('#grid .col')]; if (!cols.length) return null;
  const r0 = cols[0].getBoundingClientRect(), i = Math.max(0, Math.min(cols.length - 1, Math.floor((x - r0.left) / r0.width)));
  return { day: C.num(cols[i].dataset.day), min: Math.max(0, Math.min(1440, (y - r0.top) / HOUR() * 60)), strip: y < top.getBoundingClientRect().bottom };
}
const cellAt = (x, y) => { const c = document.elementsFromPoint(x, y).find((e) => e.classList.contains('cell')); return c ? C.num(c.dataset.day) : null; };
function down(e) {
  if (!editable || e.button || !e.isPrimary || drag || $('found').hidden === false) return;
  const chip0 = e.target.closest('.ev'), o = chip0 && chip0.occ, touch0 = e.pointerType !== 'mouse'; if (o && !lone(o)) return;
  const month = !$('month').hidden; if (month && !o) return; if (!o && e.target.closest('.dh, .axis')) return;
  const s = month ? { day: cellAt(e.clientX, e.clientY) } : spot(e.clientX, e.clientY); if (!s || s.day == null) return;
  let kind = o ? 'move' : 'new';
  if (o && chip0.classList.contains('grip') && chip0.parentElement.dataset.day === C.str(C.min(o.end) ? C.num(o.end) : C.num(o.end) - 1)) { const r = chip0.getBoundingClientRect(); if (r.bottom - e.clientY < (touch0 ? 16 : 7) && r.height > (touch0 ? 44 : 20)) kind = 'size'; }
  drag = { kind, o, month, el: e.target, from: s, x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, touch: touch0, on: false, p: null, id: e.pointerId };
  if (touch0) drag.timer = setTimeout(start, 350); // 長押し。それまでに指が動けば、画面の送りとして扱う
}
function start() {
  if (!drag) return; drag.on = true; document.body.classList.add('dragging'); if (drag.touch && navigator.vibrate) navigator.vibrate(15);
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
  if (!drag || e.pointerId !== drag.id) return; const idle = !drag.on, d = drop();
  if (idle) { if (!d.touch && d.kind === 'new' && !d.month) { const a = d.from.day * 1440 + Math.floor((d.from.min || 0) / 30) * 30; endedAt = Date.now(); form(null, d.from.strip ? { start: C.str(d.from.day), end: C.str(d.from.day + 1) } : { start: at(a), end: at(a + 60) }); } return; } // マウスは、空いた所を押すだけでも作れる
  if (!d.p) return; if (d.kind === 'new') return form(null, d.p); if (!sameTime(d.p, d.o)) await put2(d.o, d.p);
}
for (const b of [$('grid'), $('month')]) b.addEventListener('pointerdown', down);
addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', (e) => { if (drag && e.pointerId === drag.id) drop(); });
addEventListener('click', (e) => { if (Date.now() - endedAt < 250 && !e.target.closest('dialog, footer, header')) { e.stopPropagation(); e.preventDefault(); } }, true); // つかんだあとの「押した」は数えない
if (editable) { document.addEventListener('touchmove', (e) => { if (drag && drag.on && e.cancelable) e.preventDefault(); }, { passive: false }); for (const b of [$('grid'), $('month')]) b.addEventListener('contextmenu', (e) => { if (drag || Date.now() - endedAt < 800) e.preventDefault(); }); }

// ---------- 一行で書く ----------
const baseDay = () => { const t = nowTokyo().slice(0, 10), [a, z] = range(); return mode() === 'month' ? (t.slice(0, 7) === day.slice(0, 7) ? t : day.slice(0, 7) + '-01') : C.num(t) >= a && C.num(t) <= z ? t : C.str(a); };
const quickNow = () => C.quick($('quick').value, nowTokyo().slice(0, 10), baseDay());
$('quick').oninput = () => { $('hint').textContent = $('quick').value.trim() ? when(quickNow()).replace(/^\d+年/, '') : ''; };
$('quick').onkeydown = (e) => {
  if (e.key === 'Escape') return $('quick').blur(); if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return; e.preventDefault(); // 変換の確定の Enter は拾わない
  const q = quickNow(); if (!q.title) return; $('quick').value = ''; $('hint').textContent = '';
  commit([{ before: null, after: C.tidy({ id: C.newId(), ...q, alarm: DEF_ALARM }) }]); const [a, z] = range(), n = C.num(q.start); if (n < a || n > z) go(q.start.slice(0, 10));
};

// ---------- 中身を直す ----------
const F = { o: null, color: '', alarm: [], days: [], rule: '' };
const RULES = { '': 'くり返さない', day: '毎日', week: '毎週', week2: '2週ごと', month: '毎月 同じ日', nth: '毎月 第何週', year: '毎年' };
const ruleKey = (r) => (!r ? '' : r.freq === 'week' && r.step === 2 ? 'week2' : r.step > 1 ? 'keep' : r.nth ? 'nth' : r.freq);
function nthName(d) { const n = Math.ceil(+d.slice(8, 10) / 7); return n === 5 ? '最後の' : '第' + n; }
function drawColors() { $('fColors').replaceChildren(...['', ...Object.keys(COLORS)].map((k) => { const b = el('button'); b.type = 'button'; b.style.setProperty('--c', COLORS[k] || '#4285f4'); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', k === F.color); b.setAttribute('aria-label', '色' + (k || '（標準）')); b.onclick = () => { F.color = k; drawColors(); }; return b; })); }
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
function form(o, t) { // o を直す。o が無ければ t の日時で新しく作る
  const e = o ? o.ev : { title: '', alarm: DEF_ALARM }, p = o || t, all = p.start.length === 10; F.o = o; F.color = e.color || ''; F.alarm = [...(e.alarm || [])]; F.rule = ruleKey(e.rule); F.days = e.rule && e.rule.days ? [...e.rule.days] : [C.wd(C.num(p.start))];
  $('fTitle').value = e.title; $('fPlace').value = e.place || ''; $('fNote').value = e.note || ''; $('fErr').textContent = ''; $('fAll').checked = all; $('fUntil').value = (e.rule && e.rule.until) || '';
  $('fD1').value = p.start.slice(0, 10); $('fD2').value = all ? C.str(C.lastDay(p)) : p.end.slice(0, 10); $('fT1').value = all ? '09:00' : clock(p.start); $('fT2').value = all ? '10:00' : clock(p.end);
  F.prev = { d: $('fD1').value, abs: absOf($('fD1').value + 'T' + $('fT1').value) }; F.touched = false;
  allDay(); drawColors(); drawRule(); $('edDlg').showModal(); $('fTitle').focus(); if (!o) $('edDlg').scrollTop = 0;
}
function allDay() { $('fT1').hidden = $('fT2').hidden = $('fAll').checked; drawAlarms(); }
$('fAll').onchange = () => { F.alarm = F.o && F.o.ev.start.length === 10 === $('fAll').checked ? [...(F.o.ev.alarm || [])] : $('fAll').checked ? [900] : [...DEF_ALARM]; allDay(); }; // 終日と時刻ありでは「何分前」の意味が違うので、標準に置き直す
$('fD1').onchange = $('fT1').onchange = () => { // 始まりを動かしたら、長さを保って終わりも動かす
  if (!$('fD1').value || !$('fT1').value) return; const now = absOf($('fD1').value + 'T' + $('fT1').value), k = now - F.prev.abs; if ($('fD2').value && $('fT2').value) { const z = at(absOf($('fD2').value + 'T' + $('fT2').value) + k); $('fD2').value = z.slice(0, 10); $('fT2').value = clock(z); }
  const w0 = C.wd(C.num(F.prev.d)), w1 = C.wd(C.num($('fD1').value)); if (F.days.length === 1 && F.days[0] === w0) F.days = [w1]; F.prev = { d: $('fD1').value, abs: now }; drawRule();
};
$('fUntil').onchange = () => { F.touched = true; };
$('fRule').onchange = () => { F.touched = true; F.rule = $('fRule').value; if (!F.days.length) F.days = [C.wd(C.num($('fD1').value))]; drawRule(); };
$('fCancel').onclick = () => $('edDlg').close();
$('edForm').onsubmit = async (ev) => {
  ev.preventDefault(); const all = $('fAll').checked, d1 = $('fD1').value, d2 = $('fD2').value, bad = (s) => { $('fErr').textContent = s; };
  if (!d1 || !d2 || (!all && (!$('fT1').value || !$('fT2').value))) return bad('日時が足りない');
  const p = { title: $('fTitle').value.trim(), start: all ? d1 : d1 + 'T' + $('fT1').value, end: all ? C.str(C.num(d2) + 1) : d2 + 'T' + $('fT2').value, color: F.color, place: $('fPlace').value.trim(), note: $('fNote').value.trim(), alarm: F.alarm };
  if (!p.title) return bad('題がない'); if (p.end <= p.start) return bad('終わりが始まりより前'); let rule = readRule(); if (rule && rule.freq === 'week' && !rule.days.length) return bad('曜日を選ぶ'); if (rule && rule.until && rule.until < d1) return bad('最後の日が始まりより前');
  const o = F.o;
  if (rule && rule.freq === 'week') { const first = C.num(d1), off = [0, 1, 2, 3, 4, 5, 6].find((k) => rule.days.includes(C.wd(first + k))); if (off && !(o && o.ev.rule)) { const len = C.num(p.end) - C.num(p.start); p.start = C.str(first + off) + p.start.slice(10); p.end = C.str(first + off + len) + p.end.slice(10); } } // 選んだ曜日の最初の日から始める
  if (!o) { $('edDlg').close(); return commit([{ before: null, after: C.tidy({ id: C.newId(), ...p, rule }) }]); }
  // 繰り返しの欄に触ったときだけ渡す。日を動かしただけなら、曜日は計算のほうでずれる
  if (F.touched) p.rule = rule;
  $('edDlg').close(); const same = JSON.stringify(C.tidy({ ...o.ev, ...p, start: o.ev.start, end: o.ev.end })) === JSON.stringify(C.tidy(o.ev)) && sameTime(p, o); if (!same) await put2(o, p);
};
for (const d of [$('edDlg'), $('scDlg')]) d.addEventListener('pointerdown', (e) => { if (e.target === d && d === $('scDlg')) d.close(); });

addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && drag) { e.preventDefault(); e.stopPropagation(); return drop(); }
  if (!editable || document.querySelector('dialog[open]') || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return; const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? redoOne() : undoOne(); } else if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); redoOne(); } else if (k === 'n' && !e.ctrlKey && !e.altKey && !e.metaKey) { e.preventDefault(); $('quick').focus(); }
}, true);
if (backend && !drag) render(); // 先に描かれていた分に、つかむ印を付け直す
