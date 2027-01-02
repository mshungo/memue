// 更新。新しい版が届いたら、書いていないときに、見ていた場所のまま開き直す（書いている途中なら待ち、離れたときに）。
// 取りに行って入れ替えるのは sw.js。Android アプリの本体（APK）は、アプリの側が落として確かめ、ここは知らせを出すだけ。
// ページごとの事情は、window.memueBusy（書きかけ・送りかけがあるか）と window.memueKeep（開き直す先の #…）で聞く。
'use strict';
(() => {
  const AT = 'memue.update.at', sw = navigator.serviceWorker, app = window.MemueAndroid && MemueAndroid.checkApp ? MemueAndroid : null, $u = (id) => document.getElementById(id);
  let late = false, touched = 0, typed = false, seen = Date.now(), asked = Date.now(), timer = 0;
  for (const t of ['pointerdown', 'keydown', 'wheel', 'touchmove']) addEventListener(t, () => { touched = Date.now(); }, { capture: true, passive: true });
  addEventListener('input', () => { touched = Date.now(); typed = true; }, true);

  const field = () => { const a = document.activeElement; return !!a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)); };
  const filled = () => [...document.querySelectorAll('input:not([type]), input[type=search], input[type=text], textarea')].some((i) => i.value && i.offsetParent && !i.disabled && !/^(ed|title|hPost)$/.test(i.id) && (!i.classList.contains('tx') || i === document.activeElement));
  const busy = () => !!document.querySelector('dialog[open]') || filled() || !!(window.memueBusy && memueBusy());
  function calm() { // いま開き直しても、気づかれないか
    if (busy()) return false;
    const now = Date.now();
    if (document.hidden) return now - seen > (typed ? 20000 : 300); // 少し離れただけで、書いたものの「元に戻す」が消えないように
    return now - Math.max(touched, seen) > (field() && (typed || !matchMedia('(pointer: fine)').matches) ? 120000 : 5000); // PC では開くだけで編集欄にカーソルが入る。スマホではキーボードが出ている
  }
  function reopen() {
    try { sessionStorage.setItem(AT, Date.now()); } catch {}
    const h = window.memueKeep ? memueKeep() : location.hash;
    history.replaceState(null, '', location.pathname + location.search + h); location.reload();
  }
  const recent = () => { try { return Date.now() - (+sessionStorage.getItem(AT) || 0) < 60000; } catch { return true; } }; // 万一にも開き直しを繰り返さない
  function wait() { clearTimeout(timer); if (!late) return; if (calm() && !recent()) return reopen(); timer = setTimeout(wait, 1000); }

  // 新しい版を確かめる：'new'（届いた）・'same'（いまのが最新）・'fail'（つながらない）
  const check = () => new Promise((res) => {
    if (!sw) return res('fail');
    asked = Date.now(); setTimeout(res, 20000, 'fail');
    sw.ready.then((reg) => { const c = new MessageChannel(); c.port1.onmessage = (e) => res(e.data); reg.active.postMessage({ t: 'check', since: performance.timeOrigin }, [c.port2]); }).catch(() => res('fail'));
  }).then((r) => { if (r === 'new') { late = true; wait(); } return r; });
  const again = () => { if (!document.hidden && Date.now() - asked > 600000) check(); }; // 開いたままのとき。開いた直後は sw.js が自分で確かめる
  if (sw) {
    sw.addEventListener('message', (e) => { if (e.data && e.data.t === 'new' && e.data.at > performance.timeOrigin) { late = true; wait(); } });
    if (!/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) sw.register('sw.js').catch(() => {});
    setInterval(again, 60000);
  }
  document.addEventListener('visibilitychange', () => { seen = Date.now(); again(); wait(); });

  // 「更新」ボタン（一覧の下）と、本体の新しい版の知らせ（ホームの下）
  const btn = $u('updBtn'), bar = $u('hUpd'); if (!btn) return;
  const own = app ? app.version() : ''; let ready = app ? app.appReady() : '', told = null, back = 0;
  const label = () => { btn.textContent = ready ? ready + ' に更新' : '更新'; if (bar) { bar.hidden = !ready; bar.textContent = ready + ' に更新'; } };
  const say = (t, ms) => { clearTimeout(back); btn.textContent = t; if (ms) back = setTimeout(label, ms); };
  window.memueApp = (state, name) => { if (state === 'ready') { ready = name; label(); } if (told) { told(state); told = null; } };
  const askApp = () => new Promise((res) => { if (!app) return res('same'); told = res; setTimeout(res, 60000, 'fail'); app.checkApp(); });
  const settle = async () => !busy() || !window.memueFlush || (await memueFlush());
  const install = async () => { if (await settle()) app.installApp(); };
  if (bar) bar.onclick = install;
  btn.onclick = async () => {
    if (ready) return install();
    btn.disabled = true; say('確かめています…');
    const [page, body] = await Promise.all([late ? 'new' : check(), askApp()]);
    btn.disabled = false;
    if (page === 'new') { if (await settle()) return reopen(); return label(); }
    if (body === 'ready') return label();
    if (page === 'fail' || body === 'fail') return say(navigator.onLine ? '確かめられませんでした' : 'オフラインです', 4000);
    say('最新です' + (own ? '（' + own + '）' : ''), 4000);
  };
  label();
})();
