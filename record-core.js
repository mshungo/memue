// 記録（した事と時間）の計算。画面には触らない。スマホの Memue（android の montre\Records.kt）も同じ形を読み書きする
//
// 置き場所は Dropbox の 記録\
//   活動.json        { projects: [{ id, name, color }], acts: [{ id, name, project, bell }] }
//                    color は予定と同じ色番号。bell は何分たったら時計が知らせるか（0 は知らせない）。off: true は使わなくなったもの（前の記録の名前を出すために残す）
//   2027-01.jsonl    記録1件 = 1行の JSON。始まった月のファイルに入れる
//                    { id, act, title, project, color, start, end }   時刻は日本時間 "2027-01-08T14:03:10"。end が無ければ計っている途中
//                    活動から始めたものは act だけ。予定から始めたものは act が無く、title と、予定の色か project を持つ
'use strict';
(function (g) {
  const DIR = '記録', ACTS = '活動.json', p2 = (n) => String(n).padStart(2, '0');
  const DEFAULTS = {
    projects: [{ id: 'kenkyu', name: '研究', color: 9 }, { id: 'daigaku', name: '大学', color: 6 }, { id: 'gogaku', name: '語学', color: 3 }, { id: 'seikatsu', name: '生活', color: 10 }],
    acts: [
      { id: 'dokusho', name: '読書', project: 'kenkyu', bell: 25 }, { id: 'ronbun', name: '論文', project: 'kenkyu', bell: 25 },
      { id: 'jugyo', name: '授業', project: 'daigaku', bell: 0 }, { id: 'junbi', name: '授業準備', project: 'daigaku', bell: 25 }, { id: 'jimu', name: '事務', project: 'daigaku', bell: 25 },
      { id: 'gogaku1', name: '語学', project: 'gogaku', bell: 25 }, { id: 'sanpo', name: '散歩', project: 'seikatsu', bell: 0 },
    ],
  };
  const sec = (s) => Date.parse(s + (s.length === 16 ? ':00Z' : 'Z')) / 1000; // 壁時計のままの通し秒
  const at = (n) => new Date(n * 1000).toISOString().slice(0, 19);
  const fileOf = (e) => e.start.slice(0, 7) + '.jsonl';
  const isPart = (n) => /^\d{4}-\d\d\.jsonl$/.test(n);
  const ORDER = ['id', 'act', 'title', 'project', 'color', 'start', 'end'];
  const tidy = (e) => { const o = {}; for (const k of [...ORDER, ...Object.keys(e).filter((k) => !ORDER.includes(k))]) if (e[k] != null && e[k] !== '') o[k] = e[k]; return o; };
  const cmp = (x, y) => (x.start < y.start ? -1 : x.start > y.start ? 1 : x.id < y.id ? -1 : 1);
  const parse = (t) => t.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const write = (l) => l.slice().sort(cmp).map((e) => JSON.stringify(tidy(e)) + '\n').join('');
  const newId = () => 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  // 計っている途中のものは一つだけ。二つあれば、先のものは次が始まったところで終わりにする
  function settle(list) {
    const run = list.filter((e) => !e.end).sort(cmp); if (run.length < 2) return [];
    return run.slice(0, -1).map((e, i) => ({ before: e, after: { ...e, end: run[i + 1].start } }));
  }
  const running = (list) => list.filter((e) => !e.end).sort(cmp).pop() || null;
  // 直しは { before, after } の並び。before が無ければ新しい記録、after が無ければ削除
  function start(list, what, now) { const e = tidy({ id: newId(), ...what, start: now }), r = running(list); return [...(r ? [{ before: r, after: { ...r, end: now } }] : []), { before: null, after: e }]; }
  const stop = (list, now) => { const r = running(list); return r ? [{ before: r, after: { ...r, end: now } }] : []; };
  const undo = (ch) => ch.map((c) => ({ before: c.after, after: c.before })).reverse();
  const touches = (c, f) => (c.before && fileOf(c.before) === f) || (c.after && fileOf(c.after) === f);
  function apply(list, f, ch) {
    const m = new Map(list.map((e) => [e.id, e]));
    for (const c of ch) if (touches(c, f)) { const id = (c.after || c.before).id; if (c.after && fileOf(c.after) === f) m.set(id, c.after); else m.delete(id); }
    return [...m.values()];
  }

  // 名前・プロジェクト・色。C は予定の色の表
  function look(e, conf, COLORS) {
    const a = e.act && conf.acts.find((x) => x.id === e.act), p = conf.projects.find((x) => x.id === (a ? a.project : e.project));
    return { name: a ? a.name : e.title || '（名前なし）', project: p ? p.name : '', pid: p ? p.id : '', color: COLORS[p ? p.color : e.color] || '#616161' };
  }
  // その日（"2027-01-08"）にかかる部分だけを、分で。now は計っている途中のものの終わり
  function onDay(list, d, now) {
    const a = sec(d + 'T00:00'), z = a + 86400, out = [];
    for (const e of list) { const s = sec(e.start), t = sec(e.end || now); if (s < z && t >= a && (t > a || s === a)) out.push({ e, from: (Math.max(s, a) - a) / 60, to: (Math.min(Math.max(t, s), z) - a) / 60 }); }
    return out.sort((x, y) => x.from - y.from || cmp(x.e, y.e));
  }
  // プロジェクト別の合計（秒）。長い順
  function totals(parts, conf, COLORS) {
    const m = new Map();
    for (const { e, from, to } of parts) {
      const l = look(e, conf, COLORS), k = l.pid || 'title:' + l.name, s = Math.round((to - from) * 60);
      if (!m.has(k)) m.set(k, { name: l.project || l.name, color: l.color, sec: 0, acts: new Map() });
      const t = m.get(k); t.sec += s; if (l.pid) t.acts.set(l.name, (t.acts.get(l.name) || 0) + s);
    }
    return [...m.values()].map((t) => ({ ...t, acts: [...t.acts].sort((x, y) => y[1] - x[1]) })).sort((x, y) => y.sec - x.sec);
  }
  // 記録と記録の間の空き（分）。min 分以上のものだけ
  function gaps(parts, min) { const out = []; let far = null; for (const p of parts) { if (far != null && p.from - far >= min) out.push({ from: far, to: p.from }); far = Math.max(far ?? 0, p.to); } return out; }
  const hm = (s) => Math.floor(s / 3600) + ':' + p2(Math.floor(s / 60) % 60), hms = (s) => hm(s) + ':' + p2(s % 60);
  g.MemueRec = { DIR, ACTS, DEFAULTS, sec, at, fileOf, isPart, tidy, cmp, parse, write, newId, settle, running, start, stop, undo, apply, look, onDay, totals, gaps, hm, hms };
})(globalThis);
