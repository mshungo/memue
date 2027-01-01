// 予定の計算（画面からも、Google から写す道具からも使う。画面には触らない）
//
// 予定1件 = 1行の JSON。時刻は日本時間の壁時計のまま。
//   id, title, start, end        start は "2027-01-04T10:40"、終日は "2027-01-04"（end は翌日の日付）
//   color（Google の色番号）, place, note, alarm（何分前か。終日は 0:00 から数え、当日の朝はマイナス）
//   guests, link, free, off（祝日.jsonl だけ。休みになる日）, cal（ALL 以外から写したもの）
//   rule { freq: day|week|month|year, step, days（0=日）, nth（month のとき第何週。-1 は最後）, until（その日を含む） }
//   except（規則から外す回の start）, of / at（規則から外れて動いた回：元の予定の id と、元の start）
'use strict';
(function (g) {
  const DAY = 864e5, p2 = (n) => String(n).padStart(2, '0');
  const num = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / DAY; // 日付 → 通し番号
  const str = (n) => new Date(n * DAY).toISOString().slice(0, 10);
  const wd = (n) => (((n + 4) % 7) + 7) % 7; // 1970-01-01 は木曜
  const min = (s) => (s.length > 10 ? +s.slice(11, 13) * 60 + +s.slice(14, 16) : 0);
  const stamp = (n, m) => str(n + Math.floor(m / 1440)) + 'T' + p2(Math.floor((((m % 1440) + 1440) % 1440) / 60)) + ':' + p2((((m % 1440) + 1440) % 1440) % 60);
  const allDay = (e) => e.start.length === 10;
  // 予定が占める最後の日。0:00 に終わるものは前の日まで
  const lastDay = (e) => { const a = num(e.start), z = num(e.end); return Math.max(a, allDay(e) || (min(e.end) === 0 && z > a) ? z - 1 : z); };

  const nthOf = (y, m, w, nth) => { // y年 m月（0始まり）の第 nth w曜日。無ければ null
    if (nth > 0) { const a = Date.UTC(y, m, 1) / DAY, d = a + ((w - wd(a) + 7) % 7) + (nth - 1) * 7; return new Date(d * DAY).getUTCMonth() === m ? d : null; }
    const z = Date.UTC(y, m + 1, 0) / DAY; return z - ((wd(z) - w + 7) % 7);
  };
  // 規則に合う日を from〜to（通し番号、両端を含む）の間だけ並べる
  function days(rule, first, from, to) {
    const out = [], step = rule.step || 1; to = rule.until ? Math.min(to, num(rule.until)) : to; from = Math.max(from, first);
    if (from > to) return out;
    if (rule.freq === 'day') { for (let d = first + Math.ceil((from - first) / step) * step; d <= to; d += step) out.push(d); return out; }
    if (rule.freq === 'week') {
      const mon = (d) => d - ((wd(d) + 6) % 7), base = mon(first), want = rule.days && rule.days.length ? rule.days : [wd(first)];
      for (let w = base + Math.floor((mon(from) - base) / 7 / step) * 7 * step; w <= to; w += 7 * step)
        for (let i = 0; i < 7; i++) if (w + i >= from && w + i <= to && want.includes(wd(w + i))) out.push(w + i);
      return out;
    }
    const f = new Date(first * DAY), y0 = f.getUTCFullYear(), m0 = f.getUTCMonth(), dd = f.getUTCDate(), by = (rule.freq === 'year' ? 12 : 1) * step;
    const a = new Date(from * DAY), gap = (a.getUTCFullYear() - y0) * 12 + a.getUTCMonth() - m0;
    for (let k = Math.max(0, Math.floor(gap / by) * by); ; k += by) {
      const y = y0 + Math.floor((m0 + k) / 12), m = (m0 + k) % 12;
      if (Date.UTC(y, m, 1) / DAY > to) return out;
      let d; if (rule.nth) d = nthOf(y, m, wd(first), rule.nth); else { d = Date.UTC(y, m, dd) / DAY; if (new Date(d * DAY).getUTCMonth() !== m) d = null; } // 31日が無い月は飛ばす
      if (d != null && d >= from && d <= to) out.push(d);
    }
  }
  // 予定を from〜to（"2027-01-04"、両端を含む）に開く。規則のものは1回ずつ { ev, start, end } になる
  function expand(ev, from, to) {
    const a = num(from), z = num(to), s = num(ev.start), span = lastDay(ev) - s;
    if (!ev.rule) return s <= z && s + span >= a ? [{ ev, start: ev.start, end: ev.end }] : [];
    const skip = new Set(ev.except || []), tail = ev.start.slice(10), len = num(ev.end) - s;
    return days(ev.rule, s, a - span, z).filter((d) => !skip.has(str(d) + tail)).map((d) => ({ ev, start: str(d) + tail, end: str(d + len) + ev.end.slice(10) }));
  }
  const cmp = (x, y) => (x.start < y.start ? -1 : x.start > y.start ? 1 : x.end > y.end ? -1 : x.end < y.end ? 1 : 0);
  const parse = (text) => text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const write = (evs) => evs.slice().sort((x, y) => cmp(x, y) || (x.id < y.id ? -1 : 1)).map((e) => JSON.stringify(e) + '\n').join('');
  // どのファイルに入れるか。規則のものと月をまたぐものは「通し」
  const fileOf = (ev) => (ev.rule || str(lastDay(ev)).slice(0, 7) !== ev.start.slice(0, 7) ? '通し' : ev.start.slice(0, 7)) + '.jsonl';
  // 重なる予定を横に並べる：[{ from, to（分） }] に lane と lanes を付ける
  function lanes(list) {
    let group = [], ends = [], far = -1;
    const close = () => { for (const x of group) x.lanes = ends.length; group = []; ends = []; far = -1; };
    for (const x of list.sort((p, q) => p.from - q.from || q.to - p.to)) {
      if (x.from >= far) close();
      let l = ends.findIndex((e) => e <= x.from); if (l < 0) l = ends.push(0) - 1;
      ends[l] = x.to; x.lane = l; group.push(x); far = Math.max(far, x.to);
    }
    close(); return list;
  }
  // ---------- 直す（どれも { before, after } の並びを返すだけ。before が無ければ新規、after が無ければ削除） ----------
  const newId = () => 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const ORDER = ['id', 'title', 'start', 'end', 'color', 'place', 'note', 'alarm', 'guests', 'link', 'free', 'cal', 'of', 'at', 'rule', 'except'];
  const tidy = (e) => { const o = {}; for (const k of [...ORDER, ...Object.keys(e).filter((k) => !ORDER.includes(k))]) { const v = e[k]; if (v == null || v === '' || v === false || (Array.isArray(v) && !v.length)) continue; o[k] = v; } o.title = o.title || ''; return o; };
  const dom = (n) => new Date(n * DAY).getUTCDate();
  const earlier = (ev, o) => expand(ev, ev.start.slice(0, 10), str(num(o.start) - 1)).length > 0;
  // o は expand が返した1回分。p はその回の新しい中身（title, start, end, …）。p.rule は繰り返し方を変えたときだけ入れる（null でやめる）
  // scope：'one' この回だけ / 'after' これ以降 / 'all' 全部
  function edit(ev, o, scope, p) {
    if (!ev.rule) return [{ before: ev, after: tidy({ ...ev, ...p }) }];
    const d = num(p.start) - num(o.start), tail = p.start.slice(10), len = num(p.end) - num(p.start), slide = (s) => str(num(s) + d) + tail;
    const turn = (r, first) => { if ('rule' in p) return p.rule; const x = { ...r }; if (x.days) x.days = x.days.map((w) => (((w + d) % 7) + 7) % 7).sort((a, b) => a - b); if (x.until) x.until = str(num(x.until) + d); if (x.nth && d) x.nth = x.nth < 0 && dom(num(first) + 7) < 8 ? -1 : Math.ceil(dom(num(first)) / 7); return x; };
    const ex = ev.except || [];
    if (scope === 'one') { const { rule, except, ...rest } = ev; return [{ before: ev, after: tidy({ ...ev, except: [...new Set([...ex, o.start])].sort() }) }, { before: null, after: tidy({ ...rest, ...p, rule: null, id: newId(), of: ev.id, at: o.start }) }]; }
    if (scope === 'after' && earlier(ev, o)) return [
      { before: ev, after: tidy({ ...ev, rule: { ...ev.rule, until: str(num(o.start) - 1) }, except: ex.filter((s) => s < o.start) }) },
      { before: null, after: tidy({ ...ev, ...p, id: newId(), rule: turn(ev.rule, p.start), except: ex.filter((s) => s > o.start).map(slide), of: null, at: null }) }];
    const start = slide(ev.start); return [{ before: ev, after: tidy({ ...ev, ...p, start, end: str(num(start) + len) + p.end.slice(10), rule: turn(ev.rule, start), except: ex.map(slide) }) }];
  }
  // kids は、この予定から外れて動いた回（of が ev.id のもの）。これ以降・全部を消すときに一緒に消す
  function remove(ev, o, scope, kids) {
    if (!ev.rule) return [{ before: ev, after: null }];
    if (scope === 'one') return [{ before: ev, after: tidy({ ...ev, except: [...new Set([...(ev.except || []), o.start])].sort() }) }];
    const gone = (kids || []).filter((k) => scope === 'all' || k.at >= o.start).map((k) => ({ before: k, after: null }));
    return [{ before: ev, after: scope === 'after' && earlier(ev, o) ? tidy({ ...ev, rule: { ...ev.rule, until: str(num(o.start) - 1) }, except: (ev.except || []).filter((s) => s < o.start) }) : null }, ...gone];
  }
  const undo = (ch) => ch.map((c) => ({ before: c.after, after: c.before })).reverse();
  // あるファイルの中身に、まだ送っていない直しを当てる。何度当てても同じ結果になる
  const touches = (c, file) => (c.before && fileOf(c.before) === file) || (c.after && fileOf(c.after) === file);
  function apply(evs, file, list) {
    const mine = list.filter((c) => touches(c, file)); if (!mine.length) return evs;
    const m = new Map(evs.map((e) => [e.id, e])); for (const c of mine) { const id = (c.after || c.before).id; if (c.after && fileOf(c.after) === file) m.set(id, c.after); else m.delete(id); }
    return [...m.values()];
  }
  // ほかの端末が先に直していて、こちらの直しで消えてしまう中身
  function lost(evs, file, list) {
    const seen = new Map(), J = JSON.stringify; for (const c of list.filter((x) => touches(x, file))) { const id = (c.after || c.before).id; if (!seen.has(id)) seen.set(id, new Set()); for (const e of [c.before, c.after]) if (e) seen.get(id).add(J(e)); }
    return evs.filter((e) => seen.has(e.id) && !seen.get(e.id).has(J(e)));
  }

  // ---------- 一行の入力（Calma の予定の欄と同じ書き方） ----------
  const half = (s) => s.replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  function quick(text, today, base) { // 例：「明日 10:30 面談」。日付が無ければ base の日、時刻が無ければ終日
    let s = text.trim(), day = base; const t = num(today), ahead = (w) => t + ((w - wd(t) + 7) % 7 || 7);
    let m = half(s).match(/^(今日|明日|明後日|あさって|来週|[月火水木金土日]曜日?|\d{1,2}\/\d{1,2})[ 　]+(?=\S)/);
    if (m) {
      const w = m[1]; let d;
      if (w === '今日') d = t; else if (w === '明日') d = t + 1; else if (w === '明後日' || w === 'あさって') d = t + 2; else if (w === '来週') d = ahead(1);
      else if (w.includes('/')) { const [a, b] = w.split('/').map(Number), y = +today.slice(0, 4), at = (yy) => { const n = Date.UTC(yy, a - 1, b) / DAY; return a >= 1 && new Date(n * DAY).getUTCMonth() === a - 1 && b >= 1 ? n : null; }; d = at(y); if (d == null || d < t) d = at(y + 1); } // 過ぎた日付は来年
      else d = ahead('日月火水木金土'.indexOf(w[0]));
      if (d != null) { day = str(d); s = s.slice(m[0].length).trim(); }
    }
    m = half(s).match(/^(\d{1,2})(?::(\d{2})|(時)(半|\d{1,2}分?)?)?(?:\s*[-~〜–]\s*(\d{1,2})(?::(\d{2})|時(半|\d{1,2}分?)?)?)?[ 　]+(?=\S)/);
    const mo = (x) => (!x ? 0 : x === '半' ? 30 : parseInt(x, 10));
    if (m && (m[2] || m[3] || m[5])) {
      const h1 = +m[1], m1 = m[2] ? +m[2] : mo(m[4]), h2 = m[5] ? +m[5] : -1, m2 = m[6] ? +m[6] : mo(m[7]);
      if (h1 <= 24 && m1 <= 59 && h2 <= 24 && m2 <= 59) {
        const a = h1 * 60 + m1; let z = h2 < 0 ? a + 60 : h2 * 60 + m2; if (z <= a) z += 720; if (z <= a) z = a + 60; // 「10-1」は午後1時まで
        return { title: s.slice(m[0].length).trim(), start: stamp(num(day), a), end: stamp(num(day), z) };
      }
    }
    return { title: s, start: day, end: str(num(day) + 1) };
  }
  // 予定の画面とホームで同じ見せ方をするためのもの
  const COLORS = { 1: '#7986cb', 2: '#33b679', 3: '#8e24aa', 4: '#e67c73', 5: '#f6bf26', 6: '#f4511e', 7: '#039be5', 8: '#616161', 9: '#3f51b5', 10: '#0b8043', 11: '#d50000' };
  const isDue = (e) => /^\s*[【[（(]?\s*(〆切|〆|締切|締め切り|しめきり)/.test(e.title);
  g.MemueCal = { COLORS, isDue, num, str, wd, min, stamp, allDay, lastDay, days, expand, cmp, parse, write, fileOf, lanes, newId, tidy, edit, remove, undo, touches, apply, lost, quick };
})(globalThis);
