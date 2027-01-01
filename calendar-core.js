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
  g.MemueCal = { num, str, wd, min, stamp, allDay, lastDay, days, expand, cmp, parse, write, fileOf, lanes };
})(globalThis);
