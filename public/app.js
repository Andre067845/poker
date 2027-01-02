/* wakapoker — cliente. Sin dependencias salvo socket.io. */
import { sounds } from './sound.js';
import { VERSION, CHANGELOG } from './changelog.js';
import { avatarSvg, handsHtml, LABELS, ORDER, labelOf, DEALER } from './avatar.js';

const $app = document.getElementById('app');
const state = { user: null, avatarOptions: null };

// ------------------------------------------------------------------ utilidades
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => Number(n || 0).toLocaleString('es-AR');
// Todas las cantidades del juego se muestran en Bs.
let chipUnit = false; // true en una mesa de torneo: las pilas y apuestas son fichas, no Bs
const bs = (n) => `Bs\u00a0${num(n)}`;
const fmt = (n) => (chipUnit ? num(n) : bs(n));
const blindsText = (t) => (!t ? '' : t.bigBlind ? `SB ${fmt(t.smallBlind)} / BB ${fmt(t.bigBlind)}` : t.smallBlind ? `Solo SB ${fmt(t.smallBlind)}` : 'Sin ciegas');
const signed = (n) => (n > 0 ? '+' : n < 0 ? '−' : '') + fmt(Math.abs(n));
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const dtFmt = new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeStyle: 'short' });
const tFmt = new Intl.DateTimeFormat('es', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmtDate = (iso) => (iso ? dtFmt.format(new Date(iso)) : '—');
const fmtTime = (iso) => (iso ? tFmt.format(new Date(iso)) : '—');
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`);
const initial = (name) => esc(String(name || '?').slice(0, 1).toUpperCase());

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method, credentials: 'same-origin',
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('No se pudo conectar con el servidor. Revisá tu conexión.');
  }
  let data = {};
  try { data = await res.json(); } catch { /* vacío */ }
  if (!res.ok) {
    const err = new Error(data.error || `Error ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  const box = document.getElementById('toasts');
  while (box.children.length >= 2) box.firstElementChild.remove();
  box.appendChild(el);
  // entra deslizándose y se va desvaneciéndose
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 260); }, kind === 'err' ? 5000 : 3200);
}

function modal(html, onMount, { cls = '', focus = true } = {}) {
  const root = document.getElementById('modal-root');
  const back = document.createElement('div');
  back.className = `modal-back ${cls}`;
  back.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
  root.appendChild(back);
  let closed = false;
  const onKey = (e) => {
    if (e.key !== 'Escape' || closed) return;
    // con varias ventanas abiertas, Escape cierra solo la de arriba de todo
    const open = [...root.querySelectorAll('.modal-back:not(.closing)')];
    if (open[open.length - 1] !== back) return;
    e.preventDefault(); back.dispatchEvent(new CustomEvent('modal-cancel')); close();
  };
  // se va con un desvanecido corto; mientras tanto ya no recibe toques
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    back.classList.add('closing');
    setTimeout(() => back.remove(), 190);
  };
  document.addEventListener('keydown', onKey);
  // un doble toque sin querer (el segundo cae en el fondo oscuro) no cierra la ventana recién abierta
  const openedAt = performance.now();
  back.addEventListener('click', (e) => {
    if (e.target !== back || performance.now() - openedAt < 400) return;
    back.dispatchEvent(new CustomEvent('modal-cancel')); close();
  });
  back.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close));
  onMount && onMount(back.querySelector('.modal'), close);
  if (focus) { const f = back.querySelector('input, button.primary, button'); f && f.focus(); }
  return close;
}

/** Tapa invisible que se traga los toques un momento (después de que algo se cierra solo). */
function tapShield(ms) {
  const d = document.createElement('div');
  d.className = 'tap-shield';
  d.setAttribute('aria-hidden', 'true');
  document.body.appendChild(d);
  setTimeout(() => d.remove(), ms);
}

function confirmDialog(title, text, okLabel = 'Confirmar', danger = true) {
  return new Promise((resolve) => {
    modal(`<h2>${esc(title)}</h2><p>${esc(text)}</p>
      <div class="row"><button class="btn ghost" data-close>Cancelar</button>
      <button class="btn ${danger ? 'red' : 'primary'}" id="ok">${esc(okLabel)}</button></div>`, (m, close) => {
      m.querySelector('#ok').addEventListener('click', () => { close(); resolve(true); });
      m.parentElement.addEventListener('modal-cancel', () => resolve(false));
      m.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => resolve(false)));
    });
  });
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copiado al portapapeles', 'ok'); }
  catch {
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('Copiado al portapapeles', 'ok'); } catch { toast('No se pudo copiar. Copialo manualmente.', 'err'); }
    ta.remove();
  }
}

const inviteLink = (code) => `${location.origin}/m/${code}`;

const SUIT = { s: '♠', h: '♥', d: '♦', c: '♣' };
const SUIT_NAME = { s: 'picas', h: 'corazones', d: 'diamantes', c: 'tréboles' };
const RANK_TXT = (r) => (r === 'T' ? '10' : r);
function cardHtml(c, extra = '') {
  if (!c) return `<div class="card back ${extra}" aria-label="carta oculta"></div>`;
  const red = c[1] === 'h' || c[1] === 'd';
  return `<div class="card ${red ? 'red' : ''} ${extra}" aria-label="${RANK_TXT(c[0])} de ${SUIT_NAME[c[1]]}"><span class="r">${RANK_TXT(c[0])}</span><span class="s">${SUIT[c[1]]}</span></div>`;
}
function miniCards(cards) {
  return `<span class="minicards">${(cards || []).map((c) => `<span class="minicard ${c[1] === 'h' || c[1] === 'd' ? 'red' : ''}">${RANK_TXT(c[0])}${SUIT[c[1]]}</span>`).join('')}</span>`;
}

// ------------------------------------------------------------------ router
let cleanup = null;
function navigate(path, replace = false) {
  if (replace) history.replaceState({}, '', path); else history.pushState({}, '', path);
  route();
}
window.addEventListener('popstate', () => route());
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-link]');
  if (a && !e.ctrlKey && !e.metaKey && !e.shiftKey) { e.preventDefault(); navigate(a.getAttribute('href')); }
});

async function loadMe() {
  try {
    const r = await api('GET', '/api/me');
    state.user = r.user;
    state.avatarOptions = r.avatarOptions || state.avatarOptions;
  } catch { /* sin conexión */ }
}

async function route() {
  if (cleanup) { const c = cleanup; cleanup = null; c(); }
  document.getElementById('modal-root').innerHTML = '';
  const path = location.pathname;

  if (!state.user) {
    if (path.startsWith('/m/') || path.startsWith('/historial')) sessionStorage.setItem('afterLogin', path);
    return renderAuth();
  }
  if (!state.user.avatar) await loadMe();
  if (!state.user) return renderAuth();
  const after = sessionStorage.getItem('afterLogin');
  if (after) { sessionStorage.removeItem('afterLogin'); if (after !== path) return navigate(after, true); }

  let m;
  if (path === '/' || path === '/mesas') return renderLobby();
  if (path === '/crear') return renderCreate();
  if (path === '/torneo') return renderCreateTournament();
  if (path === '/historial') return renderHistory();
  if ((m = path.match(/^\/historial\/([\w-]+)$/))) return renderSession(m[1]);
  if (path === '/reglas') return renderRules();
  if (path === '/cuenta') return renderAccount();
  if ((m = path.match(/^\/m\/([A-Za-z0-9]{4,12})$/))) return renderJoin(m[1].toUpperCase());
  navigate('/', true);
}

// ------------------------------------------------------------------ chrome
function shell(active, inner) {
  const u = state.user;
  $app.innerHTML = `
  <header class="topbar">
    <a class="brand" href="/" data-link>♠ waka<span>poker</span></a>
    <nav class="tabs" aria-label="Secciones">
      <a class="tab ${active === 'lobby' ? 'active' : ''}" href="/" data-link>Mesas</a>
      <a class="tab ${active === 'history' ? 'active' : ''}" href="/historial" data-link>Historial<span class="hide-sm"> de partidas</span></a>
      <a class="tab ${active === 'rules' ? 'active' : ''}" href="/reglas" data-link>Reglas</a>
      <a class="tab ${active === 'account' ? 'active' : ''}" href="/cuenta" data-link>Cuenta</a>
    </nav>
    <div class="userchip">
      <span class="uname">${esc(u.username)}</span><span class="code-pill" title="Tu código de jugador">${esc(u.code)}</span>
      <button class="icon-btn" id="sound-toggle" title="Sonido" aria-label="Activar o desactivar sonido">${sounds.enabled ? '🔊' : '🔇'}</button>
      <button class="btn small ghost" id="logout">Cambiar nombre</button>
    </div>
  </header>
  <main class="page">${inner}</main>
  <footer class="ver-foot"><a href="/cuenta#novedades" data-link>wakapoker v${VERSION}</a></footer>`;
  bindShell();
}

function bindShell() {
  const st = document.getElementById('sound-toggle');
  st && st.addEventListener('click', () => {
    sounds.setEnabled(!sounds.enabled);
    st.textContent = sounds.enabled ? '🔊' : '🔇';
    if (sounds.enabled) sounds.play('check');
    toast(sounds.enabled ? 'Sonido activado' : 'Sonido desactivado');
  });
  const lo = document.getElementById('logout');
  lo && lo.addEventListener('click', async () => {
    await api('POST', '/api/auth/logout', {}).catch(() => {});
    state.user = null;
    navigate('/');
  });

}

// ------------------------------------------------------------------ novedades
function changelogHtml({ compact = false } = {}) {
  const [cur, ...old] = CHANGELOG;
  const list = (v) => `<ul class="cl-list">${v.changes.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>`;
  return `<section class="card-panel changelog" id="novedades">
    <div class="cl-head"><span class="cl-badge">Novedades</span><b>Versión ${esc(cur.version)}</b><span class="muted small">· ${esc(cur.title)}</span></div>
    ${compact ? `<details><summary>Ver qué cambió</summary>${list(cur)}</details>` : list(cur)}
    ${!compact && old.length ? `<details class="cl-old"><summary>Versiones anteriores</summary>${old.map((v) => `<h4>Versión ${esc(v.version)} · ${esc(v.title)}</h4>${list(v)}`).join('')}</details>` : ''}
  </section>`;
}
/** En el lobby: abierta si hay una versión que todavía no viste; después queda plegada. */
function lobbyChangelog() {
  let seen = null;
  try { seen = localStorage.getItem('seenVersion'); } catch { /* sin almacenamiento */ }
  const fresh = seen !== VERSION;
  try { localStorage.setItem('seenVersion', VERSION); } catch { /* sin almacenamiento */ }
  const cur = CHANGELOG[0];
  return `<details class="card-panel changelog" ${fresh ? 'open' : ''}>
    <summary class="cl-head"><span class="cl-badge">${fresh ? 'Nuevo' : 'Novedades'}</span><b>Versión ${esc(cur.version)}</b><span class="muted small">· ${esc(cur.title)}</span></summary>
    <ul class="cl-list">${cur.changes.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
    <a class="small" href="/cuenta#novedades" data-link>Ver todas las versiones</a>
  </details>`;
}

// ------------------------------------------------------------------ autenticación
function renderAuth() {
  const pending = sessionStorage.getItem('afterLogin');
  const invited = !!(pending && pending.startsWith('/m/'));
  $app.innerHTML = `
  <div class="auth-wrap"><div class="auth-box">
    <div class="auth-hero">
      <div class="suits">♠<span class="r">♥</span>♣<span class="r">♦</span></div>
      <h1>wakapoker</h1>
      <p class="muted">Texas Hold'em en tiempo real con tus amigos.</p>
      ${invited ? '<p class="form-ok">Te invitaron a una mesa. Escribí tu nombre y te llevamos directo.</p>' : ''}
    </div>
    <div class="card-panel">
      <form id="f" novalidate>
        <label for="username">¿Cómo te llamás?</label>
        <input id="username" name="username" type="text" autocomplete="nickname" autocapitalize="words" maxlength="20" placeholder="Tu nombre en la mesa" required>
        <div class="hint">Solo tu nombre, sin contraseña. Entre 3 y 20 caracteres.</div>
        <div id="err"></div>
        <button class="btn primary block" style="margin-top:1em">Entrar</button>
      </form>
      <p class="muted small" style="text-align:center;margin-top:1em">Si ya jugaste antes, escribí el mismo nombre: ahí están tu historial y tus estadísticas. Queda guardado en este dispositivo.</p>
    </div>
    ${changelogHtml({ compact: true })}
    <p class="disclaimer">La app no maneja dinero: solo lleva la cuenta de cada partida y muestra quién le paga a quién. v${VERSION}</p>
  </div></div>`;
  const f = document.getElementById('f');
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = document.getElementById('err');
    const btn = f.querySelector('button');
    btn.disabled = true;
    try {
      const r = await api('POST', '/api/auth/name', { username: f.username.value });
      state.user = r.user;
      route();
    } catch (e2) {
      err.innerHTML = `<div class="form-error">${esc(e2.message)}</div>`;
      btn.disabled = false;
    }
  });
}

// ------------------------------------------------------------------ cuenta
async function renderAccount() {
  shell('account', '<h1>Cuenta</h1><div id="acc"><p class="muted">Cargando…</p></div>');
  let a;
  try { a = (await api('GET', '/api/account')).account; } catch (e) {
    const box = document.getElementById('acc'); if (box) box.innerHTML = `<div class="form-error">${esc(e.message)}</div>`; return;
  }
  const box = document.getElementById('acc');
  if (!box) return;
  // períodos con la hora de este dispositivo
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekStart = new Date(dayStart); weekStart.setDate(dayStart.getDate() - ((dayStart.getDay() + 6) % 7)); // semana desde el lunes
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const period = (from) => {
    const rs = a.results.filter((r) => !from || new Date(r.at) >= from);
    const won = rs.filter((r) => r.net > 0).reduce((x, r) => x + r.net, 0);
    const lost = rs.filter((r) => r.net < 0).reduce((x, r) => x - r.net, 0);
    return { won, lost, net: won - lost, n: rs.length };
  };
  const signed = (n) => `<b class="${n > 0 ? 'pos' : n < 0 ? 'neg' : ''}">${n > 0 ? '+' : n < 0 ? '−' : ''}${bs(Math.abs(n))}</b>`;
  const card = (label, p) => `<div class="stat-card"><div class="stat-lbl">${label}</div><div class="stat-net">${signed(p.net)}</div>
    <div class="stat-sub"><span class="pos">Ganado ${bs(p.won)}</span><span class="neg">Perdido ${bs(p.lost)}</span></div>
    <div class="muted small">${p.n} ${p.n === 1 ? 'partida' : 'partidas'}</div></div>`;
  // últimos 14 días
  const days = [];
  for (let i = 13; i >= 0; i--) { const d = new Date(dayStart); d.setDate(d.getDate() - i); days.push(d); }
  const perDay = days.map((d) => { const e = new Date(d); e.setDate(e.getDate() + 1); return a.results.filter((r) => { const t = new Date(r.at); return t >= d && t < e; }).reduce((x, r) => x + r.net, 0); });
  const maxAbs = Math.max(1, ...perDay.map(Math.abs));
  const bars = perDay.map((v, i) => `<div class="bar-col" title="${days[i].toLocaleDateString('es')}: ${v >= 0 ? '+' : '−'}Bs ${Math.abs(v)}">
    <div class="bar-up">${v > 0 ? `<i class="pos-bg" style="height:${(v / maxAbs) * 100}%"></i>` : ''}</div>
    <div class="bar-down">${v < 0 ? `<i class="neg-bg" style="height:${(-v / maxAbs) * 100}%"></i>` : ''}</div>
    <span>${days[i].getDate()}</span></div>`).join('');
  const T = a.tournaments;
  const since = new Date(a.memberSince);
  box.innerHTML = `
    <section class="card-panel hello">
      <div class="avatar-big">${avatarSvg(state.user.avatar)}</div>
      <div style="flex:1;min-width:180px">
        <h2 style="margin:0">${esc(a.username)}</h2>
        <div class="muted small">Código <span class="code-pill">${esc(a.code)}</span> · jugando desde ${since.toLocaleDateString('es', { day: 'numeric', month: 'long', year: 'numeric' })}</div>
      </div>
    </section>
    <h2>Resultados</h2>
    <div class="stat-grid">${card('Hoy', period(dayStart))}${card('Esta semana', period(weekStart))}${card('Este mes', period(monthStart))}${card('Toda la historia', period(null))}</div>
    <div class="card-panel" style="margin-top:.8em"><div class="stat-lbl">Últimos 14 días</div><div class="bars">${bars}</div></div>
    <div class="stat-grid" style="margin-top:.8em">
      <div class="stat-card"><div class="stat-lbl">🏆 Torneos ganados</div><div class="stat-net"><b>${T.won}</b> <span class="muted small">de ${T.played} jugados</span></div>
        <div class="muted small">${T.podiums} en el podio · ${T.inMoney} con premio (${bs(T.prizes)} en premios)</div></div>
      <div class="stat-card"><div class="stat-lbl">🃏 Manos</div><div class="stat-net"><b>${num(a.hands.won)}</b> <span class="muted small">ganadas de ${num(a.hands.played)}</span></div>
        <div class="muted small">${a.hands.played ? Math.round((a.hands.won / a.hands.played) * 100) : 0}% de manos ganadas · ${a.totals.positive} de ${a.totals.sessions} partidas en positivo</div></div>
      <div class="stat-card rival"><div class="stat-lbl">😈 Tu mayor rival</div>
        ${a.rival ? `<div class="stat-net"><b>${esc(a.rival.username)}</b></div><div class="muted small">Es el que más te ganó: ${bs(a.rival.amount)} en ${a.rival.hands} ${a.rival.hands === 1 ? 'mano' : 'manos'}.</div>` : '<div class="muted small">Todavía nadie te ganó plata en mesas normales.</div>'}</div>
      <div class="stat-card"><div class="stat-lbl">🎯 Al que más le ganaste</div>
        ${a.victim ? `<div class="stat-net"><b>${esc(a.victim.username)}</b></div><div class="muted small">Le ganaste ${bs(a.victim.amount)} en ${a.victim.hands} ${a.victim.hands === 1 ? 'mano' : 'manos'}.</div>` : '<div class="muted small">Todavía no le ganaste plata a nadie en mesas normales.</div>'}</div>
    </div>
    ${a.best || a.worst ? `<div class="stat-grid" style="margin-top:.8em">
      ${a.best ? `<div class="stat-card"><div class="stat-lbl">Mejor partida</div><div class="stat-net">${signed(a.best.net)}</div><div class="muted small">${esc(a.best.tableName)} · ${fmtDate(a.best.at)}</div></div>` : ''}
      ${a.worst ? `<div class="stat-card"><div class="stat-lbl">Peor partida</div><div class="stat-net">${signed(a.worst.net)}</div><div class="muted small">${esc(a.worst.tableName)} · ${fmtDate(a.worst.at)}</div></div>` : ''}
    </div>` : ''}
    <h2>Últimas partidas</h2>
    ${a.results.length ? `<div class="card-panel"><table class="t-table"><thead><tr><th>Fecha</th><th>Mesa</th><th class="num">Resultado</th></tr></thead><tbody>
      ${a.results.slice(0, 15).map((r) => `<tr><td>${fmtDate(r.at)}</td><td><a href="/historial/${esc(r.id)}" data-link>${r.tournament ? '🏆 ' : ''}${esc(r.tableName)}</a>${r.tournament && r.place ? ` <span class="muted small">(${r.place}.º de ${r.entrants})</span>` : ''}${r.open ? ' <span class="badge live">en curso</span>' : ''}</td><td class="num">${signed(r.net)}</td></tr>`).join('')}
    </tbody></table></div>` : '<p class="muted">Todavía no jugaste ninguna partida.</p>'}
    <p class="muted small">Los torneos cuentan premio + bono 7 y 2 − entrada. El rival se calcula con las manos de mesas normales (en los torneos las fichas no son Bs).</p>
    ${changelogHtml()}`;
  if (location.hash === '#novedades') document.getElementById('novedades').scrollIntoView({ block: 'start' });
}

// ------------------------------------------------------------------ personaje
/** Editor de personaje: guarda solo al cambiar algo. */
function avatarEditor(container, { onSaved } = {}) {
  const opts = state.avatarOptions;
  let av = { ...(state.user.avatar || {}) };
  let timer = null;
  function render() {
    const row = (key) => {
      const isColor = key === 'skin' || key === 'hairColor' || key === 'shirt';
      const items = opts[key].map((v) => isColor
        ? `<button type="button" class="swatch ${av[key] === v ? 'active' : ''}" data-k="${key}" data-v="${esc(v)}" style="background:${esc(v)}" aria-label="${esc(LABELS[key])}"></button>`
        : `<button type="button" class="chip ${av[key] === v ? 'active' : ''}" data-k="${key}" data-v="${esc(v)}">${esc(labelOf(v))}</button>`).join('');
      return `<div class="av-row"><div class="av-label">${esc(LABELS[key])}</div><div class="av-opts">${items}</div></div>`;
    };
    container.innerHTML = `<div class="av-editor">
      <div class="av-preview">${avatarSvg(av)}${handsHtml(av, '<span class="mini-back"></span><span class="mini-back"></span>')}</div>
      <div class="av-fields">${ORDER.filter((k) => opts[k] && !(k === 'shirt' && av.body && av.body !== 'con polera')).map(row).join('')}</div>
      <div class="av-status muted small" aria-live="polite"></div>
    </div>`;
    container.querySelectorAll('[data-k]').forEach((b) => b.addEventListener('click', () => {
      av = { ...av, [b.dataset.k]: b.dataset.v };
      render();
      clearTimeout(timer);
      timer = setTimeout(save, 350);
    }));
  }
  async function save() {
    const status = container.querySelector('.av-status');
    try {
      const r = await api('POST', '/api/avatar', av);
      state.user = { ...state.user, avatar: r.avatar, avatarSet: true };
      if (status) status.textContent = 'Guardado ✓';
      onSaved && onSaved(r.avatar);
    } catch (e) { if (status) status.textContent = e.message; }
  }
  render();
}

function openAvatarModal(onSaved) {
  modal(`<h2>Tu personaje</h2><p class="muted small">Así te van a ver en la mesa.</p><div id="av-box"></div>
    <div class="row"><button class="btn primary" data-close>Listo</button></div>`, (m) => avatarEditor(m.querySelector('#av-box'), { onSaved }));
}

// ------------------------------------------------------------------ lobby
async function renderLobby() {
  const u = state.user;
  shell('lobby', `
    ${lobbyChangelog()}
    <section class="card-panel hello">
      <button class="avatar-big" id="my-avatar" title="Personalizar personaje" aria-label="Personalizar personaje">${avatarSvg(u.avatar)}</button>
      <div style="flex:1;min-width:180px">
        <h1 style="margin:0">Hola, ${esc(u.username)}</h1>
        <div class="muted">Tu código de jugador: <span class="code-pill">${esc(u.code)}</span></div>
      </div>
      <div class="row">
        <a class="btn primary" href="/crear" data-link>＋ Crear mesa</a>
        <a class="btn trophy-btn" href="/torneo" data-link>🏆 Crear torneo</a>
        <button class="btn" id="join-btn">Unirse a una mesa</button>
        <button class="btn" id="avatar-btn">🎭 Mi personaje</button>
      </div>
    </section>
    <h2 style="margin-top:1.4em">Tus mesas</h2>
    <div id="tables"><p class="muted">Cargando…</p></div>`);
  document.getElementById('join-btn').addEventListener('click', openJoinModal);
  const reAvatar = () => { const b = document.getElementById('my-avatar'); if (b) b.innerHTML = avatarSvg(state.user.avatar); };
  document.getElementById('avatar-btn').addEventListener('click', () => openAvatarModal(reAvatar));
  document.getElementById('my-avatar').addEventListener('click', () => openAvatarModal(reAvatar));
  try {
    const { tables } = await api('GET', '/api/tables');
    const box = document.getElementById('tables');
    if (!box) return;
    if (!tables.length) {
      box.innerHTML = `<div class="card-panel empty">
        <div class="big">🃏</div>
        <h3>Todavía no tenés mesas</h3>
        <p class="muted">Creá una mesa e invitá a tus amigos con el enlace, o unite con el código que te pasaron.</p>
        <div class="row" style="justify-content:center"><a class="btn primary" href="/crear" data-link>Crear una mesa</a></div>
      </div>`;
      return;
    }
    box.innerHTML = `<div class="table-list">${tables.map((t) => `
      <article class="table-item">
        <div class="row"><h3>${esc(t.name)}</h3><span class="spacer"></span>
          ${t.tournament ? '<span class="badge trophy">🏆 Torneo</span>' : ''}
          ${t.status === 'closed' ? `<span class="badge closed">${t.tournament ? 'Terminado' : 'Cerrada'}</span>` : t.gameStarted ? '<span class="badge live">En juego</span>' : `<span class="badge">${t.tournament ? 'Inscripción abierta' : 'Esperando'}</span>`}
        </div>
        <div class="muted small">Código <span class="mono">${esc(t.code)}</span> · creada por ${t.isOwner ? 'vos' : esc(t.ownerName)}</div>
        <div class="small">Ciegas ${blindsText(t)} · Entrada ${fmt(t.startingStack)} · ${t.seated}/${t.maxPlayers} sentados</div>
        <div class="row" style="margin-top:.3em">
          ${t.status === 'open' ? `<a class="btn small primary" href="/m/${esc(t.code)}" data-link>${t.mySeat ? 'Volver a la mesa' : 'Entrar'}</a>
          <button class="btn small" data-copy="${esc(t.code)}">Copiar invitación</button>` : '<span class="muted small">Consultá sus sesiones en el historial.</span>'}
        </div>
      </article>`).join('')}</div>`;
    box.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyText(inviteLink(b.dataset.copy))));
  } catch (e) {
    const box = document.getElementById('tables');
    if (box) box.innerHTML = `<div class="form-error">${esc(e.message)}</div>`;
  }
}

function openJoinModal() {
  modal(`<h2>Unirse a una mesa</h2>
    <form id="jf"><label for="jcode">Código o enlace de invitación</label>
    <input id="jcode" type="text" placeholder="Ej.: K7P2QM o ${esc(location.origin)}/m/K7P2QM" autocomplete="off" autocapitalize="characters">
    <div id="jerr"></div>
    <div class="row"><button type="button" class="btn ghost" data-close>Cancelar</button><button class="btn primary">Continuar</button></div></form>`,
  (m, close) => {
    m.querySelector('#jf').addEventListener('submit', (e) => {
      e.preventDefault();
      const raw = m.querySelector('#jcode').value.trim();
      const code = (raw.match(/([A-Za-z0-9]{4,12})\/?$/) || [])[1];
      if (!code) { m.querySelector('#jerr').innerHTML = '<div class="form-error">Ingresá un código válido</div>'; return; }
      close();
      navigate(`/m/${code.toUpperCase()}`);
    });
  });
}

// ------------------------------------------------------------------ crear mesa
function renderCreate() {
  shell('lobby', `
    <section class="card-panel" style="max-width:640px;margin:0 auto">
      <h1>Crear mesa</h1>
      <p class="muted small">Texas Hold'em No Limit. Las cantidades se cuentan en Bs.</p>
      <form id="cf" novalidate>
        <label for="name">Nombre de la mesa</label>
        <input id="name" name="name" type="text" maxlength="40" value="Mesa de ${esc(state.user.username)}" required>
        <label>¿Cómo se juega?</label>
        <div class="seg yesno" role="radiogroup" aria-label="¿Cómo se juega?">
          <button type="button" data-blinds="both" role="radio" aria-checked="false">Con SB y BB</button>
          <button type="button" data-blinds="sb" role="radio" aria-checked="false">Solo SB</button>
        </div>
        <div class="grid2 hidden" id="blinds-fields">
          <div><label for="smallBlind">¿De cuánto la small blind?</label>
            <input id="smallBlind" name="smallBlind" type="number" min="1" value="1" inputmode="numeric">
            <div class="hint" id="sb-hint"></div></div>
          <div id="bb-field"><label for="bigBlind">¿De cuánto la big blind?</label>
            <input id="bigBlind" name="bigBlind" type="number" min="1" value="2" inputmode="numeric">
            <div class="hint">Sugerencia: el doble de la small blind.</div></div>
        </div>
        <div class="grid2">
          <div><label for="maxPlayers">Cantidad de jugadores</label>
            <select id="maxPlayers" name="maxPlayers">${[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<option ${n === 6 ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
          <div><label for="turnSeconds">Tiempo máximo por turno (segundos)</label>
            <input id="turnSeconds" name="turnSeconds" type="number" min="10" max="300" value="30" inputmode="numeric"></div>
          <div><label for="startingStack">Entrada inicial (Bs)</label>
            <input id="startingStack" name="startingStack" type="number" min="1" value="30" inputmode="numeric">
            <div class="hint" id="stack-hint"></div></div>
          <div><label for="maxBuyin">Importe máximo por jugador al entrar</label>
            <input id="maxBuyin" name="maxBuyin" type="number" min="1" value="200" inputmode="numeric">
            <div class="hint">También es el tope de Bs al recargar.</div></div>
        </div>
        <label class="check"><input type="checkbox" name="allowRebuy" id="allowRebuy" checked> Permitir recargas de Bs (solo entre manos)</label>
        <label>¿Pagar Bs 1 al que gane con la mano 7 y 2?</label>
        <div class="seg yesno" role="radiogroup" aria-label="Bono 7 y 2">
          <button type="button" data-b72="1" role="radio" aria-checked="false">Sí</button>
          <button type="button" data-b72="0" role="radio" aria-checked="false">No</button>
        </div>
        <div class="hint">Si alguien gana una mano teniendo 7 y 2, cada uno de los demás jugadores le paga Bs 1 automáticamente.</div>
        <div id="err"></div>
        <div class="row" style="margin-top:1em"><a class="btn ghost" href="/" data-link>Cancelar</a><span class="spacer"></span><button class="btn primary">Crear mesa</button></div>
      </form>
    </section>`);
  const f = document.getElementById('cf');
  const sb = f.smallBlind; const bb = f.bigBlind; const st = f.startingStack; const mx = f.maxBuyin;
  let bbTouched = false; let mxTouched = false;
  let b72 = null;
  f.querySelectorAll('[data-b72]').forEach((b) => b.addEventListener('click', () => {
    b72 = b.dataset.b72 === '1';
    document.getElementById('err').innerHTML = '';
    f.querySelectorAll('[data-b72]').forEach((x) => { x.classList.toggle('active', x === b); x.setAttribute('aria-checked', String(x === b)); });
  }));
  let mode = null; // 'both' | 'sb'
  f.querySelectorAll('[data-blinds]').forEach((b) => b.addEventListener('click', () => {
    mode = b.dataset.blinds;
    document.getElementById('err').innerHTML = '';
    f.querySelectorAll('[data-blinds]').forEach((x) => { x.classList.toggle('active', x === b); x.setAttribute('aria-checked', String(x === b)); });
    document.getElementById('blinds-fields').classList.remove('hidden');
    document.getElementById('bb-field').classList.toggle('hidden', mode !== 'both');
    document.getElementById('sb-hint').textContent = mode === 'sb' ? 'La pone siempre el jugador a la izquierda del dealer. No hay big blind.' : '';
    hint();
  }));
  bb.addEventListener('input', () => { bbTouched = true; hint(); });
  mx.addEventListener('input', () => { mxTouched = true; });
  sb.addEventListener('input', () => { if (!bbTouched && Number(sb.value) > 0) bb.value = Number(sb.value) * 2; hint(); });
  st.addEventListener('input', () => { if (!mxTouched && Number(st.value) > 0) mx.value = Number(st.value) * 2; hint(); });
  function hint() {
    const b = mode === 'both' ? Number(bb.value) || 0 : mode === 'sb' ? Number(sb.value) || 0 : 0;
    const what = mode === 'both' ? 'big blinds' : 'small blinds';
    document.getElementById('stack-hint').textContent = b ? `Equivale a ${Math.floor((Number(st.value) || 0) / b)} ${what} (mínimo 10).` : '';
  }
  hint();
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = document.getElementById('err');
    const d = {
      name: f.name.value, maxPlayers: Number(f.maxPlayers.value), turnSeconds: Number(f.turnSeconds.value),
      blindMode: mode, smallBlind: Number(sb.value), bigBlind: mode === 'both' ? Number(bb.value) : 0, startingStack: Number(st.value),
      maxBuyin: Number(mx.value), allowRebuy: f.allowRebuy.checked, bonus72: !!b72,
    };
    const problems = [];
    if (!d.name.trim()) problems.push('Poné un nombre para la mesa.');
    if (!mode) problems.push('Elegí si se juega con SB y BB o solo con SB.');
    if (b72 === null) problems.push('Elegí si se paga Bs 1 al que gane con 7 y 2.');
    if (mode && !(d.smallBlind >= 1)) problems.push('La small blind debe ser al menos 1.');
    if (mode === 'both' && d.bigBlind < d.smallBlind) problems.push('La big blind no puede ser menor que la small blind.');
    if (mode === 'both' && d.startingStack < d.bigBlind * 10) problems.push(`La entrada inicial debe ser al menos ${fmt(d.bigBlind * 10)} (10 big blinds).`);
    if (mode === 'sb' && d.startingStack < d.smallBlind * 10) problems.push(`La entrada inicial debe ser al menos ${fmt(d.smallBlind * 10)} (10 small blinds).`);
    if (d.maxBuyin < d.startingStack) problems.push('El máximo de entrada no puede ser menor que la entrada inicial.');
    if (problems.length) { err.innerHTML = `<div class="form-error">${problems.map(esc).join('<br>')}</div>`; return; }
    try {
      const { table } = await api('POST', '/api/tables', d);
      showInvite(table);
    } catch (e2) { err.innerHTML = `<div class="form-error">${esc(e2.message)}</div>`; }
  });
}

// ------------------------------------------------------------------ torneo
const PAYOUT_PRESETS = {
  1: [[100]],
  2: [[65, 35], [60, 40], [70, 30]],
  3: [[50, 30, 20], [60, 30, 10], [45, 35, 20]],
  4: [[40, 30, 20, 10], [50, 25, 15, 10], [45, 25, 18, 12]],
  5: [[40, 25, 15, 12, 8], [35, 25, 18, 13, 9]],
};
const LADDER = [1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300, 400, 500, 600, 800, 1000];
function niceNum(x) {
  if (x < 10) return Math.max(1, Math.round(x));
  const step = x < 50 ? 5 : x < 200 ? 10 : x < 500 ? 25 : x < 2000 ? 50 : x < 5000 ? 100 : x < 20000 ? 500 : 1000;
  return Math.max(step, Math.round(x / step) * step);
}
/** Misma estructura de ciegas que usa el servidor. */
function blindLevelsClient(cfg, count) {
  const out = []; let prev = null;
  for (let i = 0; i < Math.min(count, LADDER.length); i++) {
    let sb; let bb;
    if (cfg.blindMode === 'sb') {
      sb = i === 0 ? cfg.smallBlind : niceNum(cfg.smallBlind * LADDER[i]); bb = 0;
      if (prev && sb <= prev.sb) sb = niceNum(prev.sb * 1.25) > prev.sb ? niceNum(prev.sb * 1.25) : prev.sb + 1;
    } else {
      bb = i === 0 ? cfg.bigBlind : niceNum(cfg.bigBlind * LADDER[i]);
      if (prev && bb <= prev.bb) bb = prev.bb + Math.max(1, Math.round(prev.bb * 0.25));
      sb = i === 0 ? cfg.smallBlind : Math.max(1, Math.floor(bb / 2));
    }
    prev = { level: i + 1, sb, bb }; out.push(prev);
  }
  return out;
}
function prizeAmountsClient(pool, pcts) {
  const a = pcts.map((p) => Math.floor((pool * p) / 100));
  const rest = pool - a.reduce((x, y) => x + y, 0);
  if (a.length) a[0] += rest;
  return a;
}
const place = (n) => `${n}.º`;
const blindLbl = (l) => (l.bb ? `${num(l.sb)} / ${num(l.bb)}` : `${num(l.sb)} (solo SB)`);
const mmss = (ms) => { const t = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };

function renderCreateTournament() {
  shell('lobby', `
    <section class="card-panel t-form" style="max-width:760px;margin:0 auto">
      <h1>🏆 Crear torneo</h1>
      <p class="muted small">Todos pagan la misma entrada en Bs, reciben las mismas fichas y juegan hasta que queda uno. Las ciegas suben solas cada tantos minutos y el pozo se reparte entre los mejores puestos.</p>
      <form id="tf" novalidate>
        <div class="t-step"><span class="t-n">1</span><h3>Datos del torneo</h3></div>
        <div class="grid2">
          <div><label for="tname">Nombre del torneo</label><input id="tname" type="text" maxlength="40" value="Torneo de ${esc(state.user.username)}"></div>
          <div><label for="tmax">¿Cuántos jugadores como máximo?</label>
            <select id="tmax">${[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<option ${n === 8 ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
        </div>

        <div class="t-step"><span class="t-n">2</span><h3>Entrada y pozo</h3></div>
        <div class="grid2">
          <div><label for="tentry">¿Cuánto paga cada jugador para entrar? (Bs)</label><input id="tentry" type="number" inputmode="numeric" min="1" value="100"></div>
          <div><label>Pozo de premios</label><div class="t-pool" id="tpool"></div></div>
        </div>
        <div class="hint">El pozo es la suma de todas las entradas. Si entran menos jugadores de los previstos, el pozo es menor y los premios se recalculan solos.</div>

        <div class="t-step"><span class="t-n">3</span><h3>Fichas iniciales</h3></div>
        <label for="tchips">¿Cuántas fichas recibe cada jugador?</label>
        <div class="chips-row" id="tchips-q">${[1000, 1500, 3000, 5000].map((v) => `<button type="button" class="chip" data-chips="${v}">${num(v)}</button>`).join('')}
          <input id="tchips" type="number" inputmode="numeric" min="1" value="1500" aria-label="Fichas iniciales"></div>
        <div class="hint" id="tchips-hint"></div>

        <div class="t-step"><span class="t-n">4</span><h3>Ciegas</h3></div>
        <label>¿Cómo se juega?</label>
        <div class="seg yesno" role="radiogroup" aria-label="Ciegas">
          <button type="button" data-tb="both" class="active" aria-checked="true">Con SB y BB</button>
          <button type="button" data-tb="sb" aria-checked="false">Solo SB</button>
        </div>
        <div class="grid2">
          <div><label for="tsb">Small blind del primer nivel</label><input id="tsb" type="number" inputmode="numeric" min="1" value="10"></div>
          <div id="tbb-box"><label for="tbb">Big blind del primer nivel</label><input id="tbb" type="number" inputmode="numeric" min="2" value="20">
            <div class="hint">Lo habitual es el doble de la small blind.</div></div>
        </div>
        <label>¿Cada cuánto suben las ciegas?</label>
        <div class="chips-row" id="tlevel-q">${[[5, 'Turbo'], [8, 'Rápido'], [10, 'Normal'], [15, 'Lento'], [20, 'Muy lento']].map(([m, l]) => `<button type="button" class="chip" data-lvl="${m}">${l} · ${m} min</button>`).join('')}
          <input id="tlevel" type="number" inputmode="numeric" min="2" max="60" value="10" aria-label="Minutos por nivel"></div>
        <details class="t-struct" open><summary>Ver la estructura de ciegas</summary><div id="tstruct"></div></details>

        <div class="t-step"><span class="t-n">5</span><h3>Premios</h3></div>
        <label>¿Cuántos jugadores cobran?</label>
        <div class="seg" id="tpaid" role="radiogroup"></div>
        <label>¿Cómo se reparte el pozo?</label>
        <div class="t-payouts" id="tpay"></div>
        <div id="tcustom" class="t-custom hidden"></div>

        <div class="t-step"><span class="t-n">6</span><h3>Otras reglas</h3></div>
        <div class="grid2">
          <div><label>¿Bono por ganar con 7 y 2?</label>
            <div class="seg yesno" role="radiogroup" aria-label="Bono 7 y 2">
              <button type="button" data-t72="1" aria-checked="false">Sí</button>
              <button type="button" data-t72="0" class="active" aria-checked="true">No</button>
            </div>
            <div class="hint">Si alguien gana una mano con 7 y 2, cada uno de los demás jugadores de esa mano le debe Bs 1 (va a las cuentas, no cambia las fichas).</div></div>
          <div><label for="tturn">Tiempo para jugar cada turno (segundos)</label><input id="tturn" type="number" inputmode="numeric" min="10" max="300" value="30"></div>
        </div>
        <label>¿Se puede recomprar al principio?</label>
        <div class="chips-row" id="trebuy-q">${[[0, 'No'], [10, '10 min'], [15, '15 min'], [20, '20 min'], [30, '30 min']].map(([m, l]) => `<button type="button" class="chip ${m === 15 ? 'active' : ''}" data-rebuy="${m}">${m ? `Primeros ${l}` : 'Sin recompras'}</button>`).join('')}</div>
        <div class="hint" id="trebuy-hint"></div>

        <div class="t-summary" id="tsummary"></div>
        <div id="err"></div>
        <div class="row" style="margin-top:1em"><a class="btn ghost" href="/" data-link>Cancelar</a><span class="spacer"></span><button class="btn primary">Crear torneo</button></div>
      </form>
    </section>`);

  const $ = (id) => document.getElementById(id);
  let blindMode = 'both'; let bonus72 = false; let paid = 3; let presetIdx = 0; let custom = null; let rebuyMinutes = 15;
  const cfg = () => ({
    name: $('tname').value, maxPlayers: Number($('tmax').value), entry: Number($('tentry').value),
    startingChips: Number($('tchips').value), blindMode, smallBlind: Number($('tsb').value),
    bigBlind: blindMode === 'both' ? Number($('tbb').value) : 0, levelMinutes: Number($('tlevel').value),
    turnSeconds: Number($('tturn').value), bonus72, payouts: currentPayouts(), rebuyMinutes,
  });
  function currentPayouts() { return presetIdx === 'custom' ? (custom || []) : PAYOUT_PRESETS[paid][presetIdx]; }

  function update() {
    const c = cfg();
    const maxPaid = Math.max(1, Math.min(5, c.maxPlayers - 1));
    if (paid > maxPaid) { paid = maxPaid; presetIdx = 0; custom = null; }
    const pool = (c.entry > 0 ? c.entry : 0) * c.maxPlayers;
    $('tpool').innerHTML = `<b>${bs(pool)}</b> <span class="muted small">(${c.maxPlayers} × ${bs(c.entry || 0)})</span>`;
    // fichas
    const unit = blindMode === 'both' ? c.bigBlind : c.smallBlind;
    $('tchips-hint').textContent = unit > 0 ? `Cada jugador arranca con ${num(c.startingChips || 0)} fichas = ${Math.floor((c.startingChips || 0) / unit)} ${blindMode === 'both' ? 'big blinds' : 'small blinds'} del primer nivel (lo recomendable es entre 50 y 100).` : '';
    document.querySelectorAll('[data-chips]').forEach((b) => b.classList.toggle('active', Number(b.dataset.chips) === c.startingChips));
    document.querySelectorAll('[data-lvl]').forEach((b) => b.classList.toggle('active', Number(b.dataset.lvl) === c.levelMinutes));
    $('tbb-box').classList.toggle('hidden', blindMode !== 'both');
    // estructura de ciegas
    if (c.smallBlind > 0 && (blindMode === 'sb' || c.bigBlind > c.smallBlind) && c.levelMinutes > 0) {
      const lv = blindLevelsClient(c, 14);
      $('tstruct').innerHTML = `<table class="t-table"><thead><tr><th>Nivel</th><th>Ciegas</th><th>Empieza</th><th class="num">Fichas iniciales en ciegas</th></tr></thead><tbody>
        ${lv.map((l, i) => `<tr><td>${l.level}</td><td><b>${blindLbl(l)}</b></td><td>${i === 0 ? 'al empezar' : `a los ${fmtMin(i * c.levelMinutes)}`}</td><td class="num">${Math.floor((c.startingChips || 0) / (l.bb || l.sb))}</td></tr>`).join('')}
      </tbody></table><div class="hint">Las ciegas nuevas rigen desde la mano siguiente al cambio de nivel. Después del nivel ${lv.length} siguen subiendo con el mismo ritmo.</div>`;
    } else {
      $('tstruct').innerHTML = '<p class="muted small">Completá las ciegas para ver la estructura.</p>';
    }
    // cuántos cobran
    $('tpaid').innerHTML = [1, 2, 3, 4, 5].filter((n) => n <= maxPaid).map((n) => `<button type="button" data-paid="${n}" class="${n === paid ? 'active' : ''}">${n === 1 ? 'Solo el 1.º' : `Top ${n}`}</button>`).join('');
    $('tpaid').style.gridTemplateColumns = `repeat(${Math.min(5, maxPaid)}, 1fr)`;
    $('tpaid').querySelectorAll('[data-paid]').forEach((b) => b.addEventListener('click', () => { paid = Number(b.dataset.paid); presetIdx = 0; custom = null; update(); }));
    // repartos con ejemplos en Bs
    const cards = PAYOUT_PRESETS[paid].map((pcts, i) => {
      const amts = prizeAmountsClient(pool, pcts);
      return `<button type="button" class="t-pay ${presetIdx === i ? 'active' : ''}" data-preset="${i}">
        <div class="t-pay-pct">${pcts.map((x) => `${x}%`).join(' / ')}${i === 0 ? ' <span class="badge">recomendado</span>' : ''}</div>
        <div class="t-pay-ex">${amts.map((a, k) => `<span>${place(k + 1)} = <b>${bs(a)}</b></span>`).join('')}</div></button>`;
    }).join('') + `<button type="button" class="t-pay ${presetIdx === 'custom' ? 'active' : ''}" data-preset="custom"><div class="t-pay-pct">Personalizado</div><div class="t-pay-ex"><span>Elegís el % de cada puesto</span></div></button>`;
    $('tpay').innerHTML = cards;
    $('tpay').querySelectorAll('[data-preset]').forEach((b) => b.addEventListener('click', () => {
      presetIdx = b.dataset.preset === 'custom' ? 'custom' : Number(b.dataset.preset);
      if (presetIdx === 'custom' && (!custom || custom.length !== paid)) custom = PAYOUT_PRESETS[paid][0].slice();
      update();
    }));
    // personalizado
    $('tcustom').classList.toggle('hidden', presetIdx !== 'custom');
    if (presetIdx === 'custom') {
      const sum = custom.reduce((a, b) => a + (Number(b) || 0), 0);
      const amts = prizeAmountsClient(pool, custom.map((x) => Number(x) || 0));
      $('tcustom').innerHTML = `<div class="t-custom-grid">${custom.map((v, k) => `<label>${place(k + 1)} <input type="number" inputmode="numeric" min="1" max="100" value="${v}" data-cpct="${k}"> % <span class="muted small">= ${bs(amts[k])}</span></label>`).join('')}</div>
        <div class="${sum === 100 ? 'muted' : 'neg'} small">Suma: ${sum}% ${sum === 100 ? '✓' : '(tiene que dar 100%)'}</div>`;
      $('tcustom').querySelectorAll('[data-cpct]').forEach((inp) => inp.addEventListener('change', () => { custom[Number(inp.dataset.cpct)] = Number(inp.value); update(); }));
    }
    // recompras
    document.querySelectorAll('[data-rebuy]').forEach((b) => b.classList.toggle('active', Number(b.dataset.rebuy) === rebuyMinutes));
    $('trebuy-hint').innerHTML = rebuyMinutes
      ? `Durante los primeros <b>${rebuyMinutes} minutos</b> de juego, el que se queda sin fichas (o con menos de las iniciales) puede <b>recomprar pagando otra entrada de ${bs(c.entry || 0)}</b> y recibe ${num(c.startingChips || 0)} fichas. Cada recompra se suma entera al pozo de premios.`
      : 'Una vez eliminado, no se vuelve a entrar.';
    // resumen
    const pcts = currentPayouts();
    const amts = prizeAmountsClient(pool, pcts.map((x) => Number(x) || 0));
    $('tsummary').innerHTML = `<h3>Resumen</h3><ul>
      <li><b>${c.maxPlayers}</b> jugadores como máximo · entrada <b>${bs(c.entry || 0)}</b> · pozo de hasta <b>${bs(pool)}</b></li>
      <li>Cada uno arranca con <b>${num(c.startingChips || 0)}</b> fichas</li>
      <li>Ciegas: ${blindMode === 'both' ? `<b>${num(c.smallBlind || 0)} / ${num(c.bigBlind || 0)}</b>` : `<b>solo SB ${num(c.smallBlind || 0)}</b>`} al empezar, suben cada <b>${c.levelMinutes || 0} min</b></li>
      <li>Premios: ${amts.map((a, k) => `${place(k + 1)} <b>${bs(a)}</b>`).join(' · ')}</li>
      <li>Recompras: <b>${rebuyMinutes ? `en los primeros ${rebuyMinutes} min, por ${bs(c.entry || 0)} (van al pozo)` : 'no'}</b></li>
      <li>Bono 7 y 2: <b>${bonus72 ? 'sí (Bs 1 de cada jugador)' : 'no'}</b> · ${c.turnSeconds || 0} s por turno</li></ul>`;
  }
  function fmtMin(m) { return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`; }

  document.querySelectorAll('[data-chips]').forEach((b) => b.addEventListener('click', () => { $('tchips').value = b.dataset.chips; update(); }));
  document.querySelectorAll('[data-lvl]').forEach((b) => b.addEventListener('click', () => { $('tlevel').value = b.dataset.lvl; update(); }));
  document.querySelectorAll('[data-tb]').forEach((b) => b.addEventListener('click', () => {
    blindMode = b.dataset.tb;
    document.querySelectorAll('[data-tb]').forEach((x) => { x.classList.toggle('active', x === b); x.setAttribute('aria-checked', String(x === b)); });
    if (blindMode === 'sb' && Number($('tsb').value) >= 10) $('tsb').value = 10;
    update();
  }));
  document.querySelectorAll('[data-rebuy]').forEach((b) => b.addEventListener('click', () => { rebuyMinutes = Number(b.dataset.rebuy); update(); }));
  document.querySelectorAll('[data-t72]').forEach((b) => b.addEventListener('click', () => {
    bonus72 = b.dataset.t72 === '1';
    document.querySelectorAll('[data-t72]').forEach((x) => { x.classList.toggle('active', x === b); x.setAttribute('aria-checked', String(x === b)); });
    update();
  }));
  let bbTouched = false;
  $('tbb').addEventListener('input', () => { bbTouched = true; });
  $('tsb').addEventListener('input', () => { if (!bbTouched && Number($('tsb').value) > 0) $('tbb').value = Number($('tsb').value) * 2; });
  ['tname', 'tmax', 'tentry', 'tchips', 'tsb', 'tbb', 'tlevel', 'tturn'].forEach((id) => $(id).addEventListener('input', update));
  update();

  $('tf').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('err');
    try {
      const { table } = await api('POST', '/api/tournaments', cfg());
      showInvite(table);
    } catch (e2) { err.innerHTML = `<div class="form-error">${esc(e2.message)}</div>`; err.scrollIntoView({ block: 'center' }); }
  });
}

/** Texto del manual (pestaña "Manual" del chat). Si la mesa es un torneo, incluye sus datos. */
function manualHtml(stt) {
  const tt = stt && stt.tournament;
  const t = stt && stt.table && stt.table.tournament;
  let mine = '';
  if (tt && t) {
    mine = `<div class="man-box"><h4>📋 Este torneo</h4><ul>
      <li>Entrada: <b>${bs(tt.entry)}</b> por jugador. Pozo${tt.status === 'registro' ? ' por ahora' : ''}: <b>${bs(tt.pool)}</b> (${tt.entrants} jugadores).</li>
      <li>Premios: ${tt.prizes.map((a, k) => `${place(k + 1)} <b>${bs(a)}</b> (${tt.payouts[k]}%)`).join(' · ')}.</li>
      <li>Fichas iniciales: <b>${num(tt.startingChips)}</b>. Las ciegas suben cada <b>${tt.levelMinutes} minutos</b>.</li>
      <li>Recompras: <b>${tt.rebuy ? `sí, en los primeros ${tt.rebuy.minutes} minutos (${bs(tt.entry)} cada una)${tt.rebuy.count ? ` · van ${tt.rebuy.count}` : ''}` : 'no'}</b>.</li>
      <li>Bono 7 y 2: <b>${tt.bonus72 ? 'sí' : 'no'}</b>.</li></ul>
      <table class="t-table"><thead><tr><th>Nivel</th><th>Ciegas</th><th>Desde el minuto</th></tr></thead><tbody>
      ${tt.levels.slice(0, 12).map((l, i) => `<tr class="${l.level === tt.level && tt.status === 'jugando' ? 'now' : ''}"><td>${l.level}</td><td>${blindLbl(l)}</td><td>${i * tt.levelMinutes}</td></tr>`).join('')}
      </tbody></table></div>`;
  }
  return `<div class="manual">
    <h3>📘 Manual del torneo</h3>
    ${mine}
    <h4>1. Cómo funciona</h4>
    <p>Cada jugador paga la <b>entrada</b> en Bs y recibe la <b>misma cantidad de fichas</b>. Las fichas solo sirven dentro del torneo: no son Bs. Se juega Texas Hold'em No Limit normal hasta que <b>uno se queda con todas las fichas</b>.</p>
    <h4>2. El pozo de premios</h4>
    <p>El pozo es la suma de todas las entradas. Ejemplo: 8 jugadores × Bs 100 = <b>Bs 800</b>. Al empezar el torneo se fija con los jugadores que entraron de verdad. Si hay recompras, cada una suma otra entrada al pozo y los premios suben.</p>
    <h4>3. Cómo se reparte</h4>
    <p>Cobran los mejores puestos según los porcentajes elegidos al crear el torneo. Con un pozo de Bs 800:</p>
    <ul><li><b>50 / 30 / 20</b> → 1.º Bs 400 · 2.º Bs 240 · 3.º Bs 160</li>
      <li><b>60 / 30 / 10</b> → 1.º Bs 480 · 2.º Bs 240 · 3.º Bs 80</li>
      <li><b>65 / 35</b> → 1.º Bs 520 · 2.º Bs 280</li>
      <li><b>Solo el ganador</b> → 1.º Bs 800</li></ul>
    <p>Si el reparto no da exacto, los Bs que sobran por redondeo van al 1.º. Si entran menos jugadores de los previstos, cobran como máximo todos menos uno.</p>
    <h4>4. Las ciegas suben</h4>
    <p>El torneo tiene <b>niveles</b>. Cada nivel dura los minutos elegidos y al terminar las ciegas suben (por ejemplo 10/20 → 15/30 → 20/40 → 30/60…). La subida <b>rige desde la mano siguiente</b>, nunca a mitad de una mano. Arriba de la mesa se ve el nivel actual, cuánto falta y las próximas ciegas. Así el torneo no se hace eterno: cada vez cuesta más esperar.</p>
    <p>Con <b>"Solo SB"</b>, solo la pone el jugador a la izquierda del dealer y es la que sube en cada nivel.</p>
    <h4>5. Eliminación y puestos</h4>
    <p>El que se queda sin fichas queda <b>eliminado</b> y se anota su puesto: el primero en caer es el último puesto. Si dos caen en la misma mano, queda mejor ubicado el que empezó la mano con más fichas.</p>
    <h4>5 bis. Recompras (si el torneo las tiene)</h4>
    <p>Durante los <b>primeros minutos de juego</b> que eligió el creador (por ejemplo 15), se puede <b>recomprar</b>: se paga <b>otra entrada completa</b> (el mismo monto que la entrada, ni más ni menos) y se reciben de nuevo las <b>fichas iniciales</b>. Arriba de la mesa se ve cuánto falta para que se cierren.</p>
    <ul><li>Solo se recompra cuando <b>perdés todas tus fichas</b>. Mientras tengas fichas, seguís jugando con las que tenés.</li>
      <li>Al quedarte sin fichas en ese período te aparecen dos opciones: <b>Recomprar</b> o <b>Observar</b> (quedás eliminado y seguís mirando). Tenés <b>1 minuto</b> para elegir; si no elegís, pasás a observar.</li>
      <li><b>Toda la plata de las recompras va al pozo de premios.</b> Ejemplo: 8 × Bs 100 = Bs 800 y 2 recompras = <b>Bs 1.000</b>. Con 50/30/20: 1.º Bs 500 · 2.º Bs 300 · 3.º Bs 200.</li>
      <li>En las cuentas, cada recompra cuenta como otra entrada: resultado = premio + bono 7 y 2 − (entrada × (1 + recompras)).</li>
      <li>El tiempo de recompras se frena con la pausa, igual que las ciegas. Cuando termina, se avisa en el chat y el pozo queda fijo.</li></ul>
    <p>La <b>burbuja</b> es el momento en que el próximo eliminado se va sin premio (por ejemplo, cuando quedan 4 y cobran 3). Se avisa en el chat.</p>
    <h4>6. Abandonar o desconectarse</h4>
    <p>Si alguien <b>abandona</b>, queda eliminado en ese momento. Si se <b>desconecta</b>, sigue en el torneo: cuando le toca, pasa si puede y si no se retira de la mano, y va pagando las ciegas. Puede volver a entrar con el link y seguir jugando con lo que le quede.</p>
    <h4>7. Pausa</h4>
    <p>El creador puede <b>pausar</b> el torneo: la mano en curso termina, no se reparten nuevas y el reloj de las ciegas se frena. Al reanudar sigue donde quedó.</p>
    <h4>8. Bono 7 y 2 (si está activado)</h4>
    <p>Si alguien gana una mano teniendo 7 y 2, cada uno de los demás jugadores de esa mano le debe <b>Bs 1</b>. No cambia las fichas: se suma en las cuentas finales.</p>
    <h4>9. Al terminar</h4>
    <p>Cuando queda uno, aparece el <b>podio</b> con los premios y las cuentas de <b>quién le paga a quién</b>: el resultado de cada uno es <b>premio + bono 7 y 2 − entradas pagadas</b> (la entrada más las recompras). Todo queda guardado en el historial de partidas.</p>
    <h4>10. Otras herramientas</h4>
    <p>El creador puede abrir una <b>votación para expulsar</b> a un jugador desde el chat (se decide con el 70%). En un torneo, el expulsado queda eliminado.</p>
    <p>En el chat podés escribir <b>/masaje nombre</b> (por ejemplo <code>/masaje Andre</code>) y a ese jugador le aparecen unas manos en los hombros haciéndole masajes.</p>
  </div>`;
}

function showInvite(table) {
  const link = inviteLink(table.code);
  shell('lobby', `
    <section class="card-panel invite-box" style="max-width:640px;margin:0 auto">
      <h1>¡Mesa creada!</h1>
      <p>Compartí el enlace con tus amigos. Solo quienes lo tengan pueden entrar.</p>
      <label>Código de la mesa</label>
      <div class="copy-row"><input type="text" readonly value="${esc(table.code)}" class="mono"><button class="btn" id="cc">Copiar código</button></div>
      <label>Enlace de invitación</label>
      <div class="copy-row"><input type="text" readonly value="${esc(link)}"><button class="btn" id="cl">Copiar enlace</button></div>
      ${navigator.share ? '<button class="btn" id="share">Compartir…</button>' : ''}
      <div class="row" style="margin-top:1em"><a class="btn ghost" href="/" data-link>Volver al lobby</a><span class="spacer"></span>
        <a class="btn primary" href="/m/${esc(table.code)}" data-link>Ir a la mesa</a></div>
    </section>`);
  document.getElementById('cc').addEventListener('click', () => copyText(table.code));
  document.getElementById('cl').addEventListener('click', () => copyText(link));
  const sh = document.getElementById('share');
  sh && sh.addEventListener('click', () => navigator.share({ title: `Mesa ${table.name}`, text: `¡Sumate a mi mesa de póker "${table.name}"!`, url: link }).catch(() => {}));
}

// ------------------------------------------------------------------ unirse (vista previa)
async function renderJoin(code) {
  shell('lobby', '<p class="muted">Cargando mesa…</p>');
  let data;
  try { data = await api('GET', `/api/tables/${code}`); } catch (e) {
    shell('lobby', `<div class="card-panel empty"><div class="big">🔍</div><h2>${esc(e.message)}</h2>
      <p class="muted">Revisá el código o pedile a quien te invitó un enlace nuevo.</p>
      <a class="btn primary" href="/" data-link>Volver al lobby</a></div>`);
    return;
  }
  const t = data.table;
  if (data.seated) return renderTable(code);
  if (t.status !== 'open') {
    shell('lobby', `<div class="card-panel empty"><div class="big">🔒</div><h2>La mesa “${esc(t.name)}” está cerrada</h2>
      <p class="muted">Podés consultar las sesiones en las que jugaste desde el historial.</p><a class="btn primary" href="/historial" data-link>Ver historial</a></div>`);
    return;
  }
  if (t.tournament) return renderJoinTournament(code, t);
  const full = t.freeSeats === 0;
  shell('lobby', `
    <section class="card-panel" style="max-width:640px;margin:0 auto">
      <h1>${esc(t.name)}</h1>
      <p class="muted">Mesa de ${esc(t.ownerName)} · código <span class="mono">${esc(t.code)}</span></p>
      <dl class="info-list">
        <dt>Jugadores dentro</dt><dd>${t.players.length ? t.players.map((p) => `${esc(p.username)} <span class="muted small">(${fmt(p.stack)})</span>`).join(', ') : 'Nadie todavía'}</dd>
        <dt>Asientos disponibles</dt><dd>${t.freeSeats} de ${t.maxPlayers}</dd>
        <dt>Entrada inicial</dt><dd>${fmt(t.startingStack)}</dd>
        <dt>Ciegas</dt><dd>${blindsText(t)}</dd>
        <dt>Tiempo por turno</dt><dd>${t.turnSeconds} s</dd>
        <dt>Partida</dt><dd>${t.gameStarted ? (t.handInProgress ? 'Ya comenzó (hay una mano en curso: vas a recibir cartas en la siguiente)' : 'Ya comenzó') : 'Todavía no comenzó'}</dd>
        <dt>Recargas</dt><dd>${t.allowRebuy ? 'Permitidas entre manos' : 'No permitidas'}</dd>
        <dt>Bono 7 y 2</dt><dd>${t.bonus72 ? 'Sí: Bs 1 de cada jugador al que gane con 7 y 2' : 'No'}</dd>
      </dl>
      ${full ? '<div class="form-error">La mesa está completa. Podés entrar a mirar y sentarte cuando se libere un lugar.</div>' : `
      <h2 style="margin-top:1.2em">${state.user.avatarSet ? 'Tu personaje' : 'Antes de entrar, armá tu personaje'}</h2>
      <div id="join-avatar"></div>
      <form id="sf" novalidate>
        <label for="amount">¿Con cuántos Bs querés entrar?</label>
        <input id="amount" type="number" inputmode="numeric" min="${t.minBuyin}" max="${t.maxBuyin}" value="${t.startingStack}">
        <div class="hint">Mínimo ${fmt(t.minBuyin)} · máximo ${fmt(t.maxBuyin)} (virtuales).</div>
        <div id="err"></div>
        <div class="row" style="margin-top:1em"><a class="btn ghost" href="/" data-link>Cancelar</a><span class="spacer"></span>
          <button class="btn primary">Entrar a la mesa</button></div>
      </form>`}
      ${full ? `<div class="row" style="margin-top:1em"><button class="btn primary" id="watch">Mirar la mesa</button></div>` : ''}
    </section>`);
  const ja = document.getElementById('join-avatar');
  if (ja) avatarEditor(ja);
  const w = document.getElementById('watch');
  w && w.addEventListener('click', () => renderTable(code));
  const f = document.getElementById('sf');
  f && f.addEventListener('submit', (e) => {
    e.preventDefault();
    const amount = Number(f.amount.value);
    if (!Number.isInteger(amount) || amount < t.minBuyin || amount > t.maxBuyin) {
      document.getElementById('err').innerHTML = `<div class="form-error">Ingresá un número entero entre ${fmt(t.minBuyin)} y ${fmt(t.maxBuyin)}.</div>`;
      return;
    }
    renderTable(code, { sitAmount: amount });
  });
}

function renderJoinTournament(code, t) {
  const tt = t.tournament;
  const seated = t.players.length;
  const poolNow = tt.entry * Math.max(seated, 1);
  const started = t.tournamentStatus && t.tournamentStatus !== 'registro';
  const full = t.freeSeats === 0;
  shell('lobby', `
    <section class="card-panel" style="max-width:680px;margin:0 auto">
      <h1>🏆 ${esc(t.name)}</h1>
      <p class="muted">Torneo de ${esc(t.ownerName)} · código <span class="mono">${esc(t.code)}</span></p>
      <dl class="info-list">
        <dt>Entrada</dt><dd>${bs(tt.entry)} por jugador</dd>
        <dt>Inscriptos</dt><dd>${seated} de ${tt.maxPlayers}${seated ? `: ${t.players.map((p) => esc(p.username)).join(', ')}` : ''}</dd>
        <dt>Pozo</dt><dd>${bs(poolNow)} ahora · hasta ${bs(tt.estimatedPool)} si se llena</dd>
        <dt>Premios (si se llena)</dt><dd>${tt.estimatedPrizes.map((a, k) => `${place(k + 1)} ${bs(a)}`).join(' · ')}</dd>
        <dt>Fichas iniciales</dt><dd>${num(tt.startingChips)}</dd>
        <dt>Ciegas</dt><dd>${blindLbl(tt.levels[0])} al empezar · suben cada ${tt.levelMinutes} min</dd>
        <dt>Recompras</dt><dd>${tt.rebuyMinutes ? `En los primeros ${tt.rebuyMinutes} min, por ${bs(tt.entry)} (van al pozo)` : 'No'}</dd>
        <dt>Bono 7 y 2</dt><dd>${tt.bonus72 ? 'Sí (Bs 1 de cada jugador)' : 'No'}</dd>
        <dt>Estado</dt><dd>${started ? 'El torneo ya empezó' : 'Inscripción abierta'}</dd>
      </dl>
      ${started || full ? `<div class="form-error">${started ? 'El torneo ya empezó: no se puede entrar, pero podés mirarlo.' : 'El torneo está completo.'}</div>
        <div class="row" style="margin-top:1em"><button class="btn primary" id="watch">Mirar el torneo</button></div>` : `
      <h2 style="margin-top:1.2em">${state.user.avatarSet ? 'Tu personaje' : 'Antes de entrar, armá tu personaje'}</h2>
      <div id="join-avatar"></div>
      <div class="row" style="margin-top:1em"><a class="btn ghost" href="/" data-link>Cancelar</a><span class="spacer"></span>
        <button class="btn primary" id="tjoin">Entrar al torneo (entrada ${bs(tt.entry)})</button></div>`}
    </section>`);
  const ja = document.getElementById('join-avatar');
  if (ja) avatarEditor(ja);
  const w = document.getElementById('watch');
  w && w.addEventListener('click', () => renderTable(code));
  const j = document.getElementById('tjoin');
  j && j.addEventListener('click', () => renderTable(code, { sitAmount: tt.startingChips }));
}

// ------------------------------------------------------------------ mesa
function renderTable(code, opts = {}) {
  $app.innerHTML = `
  <div class="table-page">
    <div class="table-top">
      <button class="btn small ghost" id="to-lobby" title="Volver al lobby">←<span class="hide-xs"> Lobby</span></button>
      <div class="title" id="t-title">Mesa ${esc(code)}</div>
      <span class="conn warn" id="conn">Conectando…</span>
      <button class="icon-btn chat-btn" id="t-chat" title="Chat" aria-label="Abrir chat">💬<span class="badge-n hidden" id="chat-badge">0</span></button>
      <button class="icon-btn" id="t-accounts" title="Cuentas: quién le paga a quién" aria-label="Ver cuentas">💰</button>
      <button class="icon-btn" id="t-invite" title="Copiar invitación">🔗</button>
      <button class="icon-btn wide-only" id="t-rules" title="Reglas y combinaciones">?</button>
      <button class="icon-btn wide-only" id="t-sound" title="Sonido">${sounds.enabled ? '🔊' : '🔇'}</button>
      <button class="icon-btn" id="t-menu" title="Más opciones">⋯</button>
    </div>
    <div class="t-bar hidden" id="t-bar"></div>
    <div class="vote-banner hidden" id="vote-banner" role="status" aria-live="polite"></div>
    <div class="table-stage"><div class="table-area" id="area"><div class="felt"></div></div></div>
    <div class="action-panel" id="panel"></div>
    <aside class="chat-drawer hidden" id="chat" aria-label="Chat de la mesa">
      <div class="chat-head"><div class="chat-tabs" role="tablist"><button type="button" class="active" data-ctab="chat" role="tab">💬 Chat</button><button type="button" data-ctab="manual" role="tab">📘 Manual</button></div><span class="spacer"></span><button class="icon-btn" id="chat-close" aria-label="Cerrar chat">✕</button></div>
      <div class="chat-manual hidden" id="chat-manual"></div>
      <div class="chat-list" id="chat-list"><p class="muted small chat-empty">Todavía no hay mensajes. ¡Saludá a la mesa!</p></div>
      <div class="vote-admin hidden" id="vote-admin">
        <div class="vote-admin-title">🗳️ Votación para expulsar <span class="muted small">(solo el creador)</span></div>
        <div class="vote-admin-row"><select id="vote-target" aria-label="Jugador a expulsar"></select>
          <button type="button" class="btn small red" id="vote-start">Crear votación</button></div>
        <div class="muted small">Votan los demás jugadores sentados. Se decide cuando el Sí o el No llegan al 70%.</div>
      </div>
      <div class="chat-quick" id="chat-quick"></div>
      <form class="chat-form" id="chat-form"><input type="text" id="chat-input" maxlength="200" placeholder="Mensaje… (o /masaje nombre)" autocomplete="off" aria-label="Mensaje">
        <button class="btn primary">Enviar</button></form>
    </aside>
  </div>`;

  const socket = window.io({ transports: ['websocket', 'polling'], reconnectionDelayMax: 4000 });
  let st = null;
  let clockOffset = 0;
  let pendingSit = opts.sitAmount ? { amount: opts.sitAmount, requestId: uid() } : null;
  let sending = false;
  // cuándo vimos empezar cada turno (para que las animaciones del turno no se reinicien al redibujar)
  let turnSeen = { id: null, t: 0 };
  const turnSeenAt = (id) => { if (turnSeen.id !== id) turnSeen = { id, t: performance.now() }; return turnSeen.t; };
  let allinAsk = null; // ventana "¿Seguro que querés ir all-in?" abierta (se cierra sola si se acaba tu turno)
  // cuándo apareció el resultado y cuándo empezó el all-in: si la mesa se redibuja en medio, sus animaciones
  // (cartel, brillo del ganador, fichas al ganador) siguen desde donde iban en vez de cortarse o repetirse
  let resultSeen = { at: null, t: -1e9 };
  let runoutSeen = { n: null, t: 0 };
  let actionKey = '';
  let lastTurnSeat = null;
  let timerInt = null;
  let closedByOwner = false;
  const pendingAnims = new Map(); // asiento -> tipo de acción recién hecha
  let lastHandNo = null;
  let lastBoardLen = 0;
  // reparto de cada carta comunitaria: cuándo empezó, para que un redibujo no corte la animación
  let boardAnim = { key: null, t: [] };
  let lastDrawSize = '';
  let lastResultAt = null;
  // Primer dibujo (entrar, recargar o volver a la app con la mano empezada): se muestra todo como está, sin repetir el reparto.
  let tableDrawn = false;
  let massageTimer = 0;
  const MASSAGE_MS = 6000;
  // masaje: alguien parado detrás. Los brazos van detrás del personaje y las manos encima de los hombros.
  // Se dibujan con la misma grilla (0-100) que el personaje, así caen justo en sus hombros.
  const M_SKIN = '#f3cba5'; const M_SKIN_D = '#c9976e';
  const mArm = (side) => {
    const f = side === 'r' ? 'transform="translate(100 0) scale(-1 1)"' : '';
    // el antebrazo sube desde el hombro y se pierde detrás de la cabeza
    return `<g ${f}><g class="ma ${side}"><path d="M27 77 L35 56 L42 34" stroke="#e9eef2" stroke-width="10" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
      <path d="M27 77 L35 56" stroke="#b9c3cc" stroke-width="1" fill="none" transform="translate(-4.6 -1.2)"/>
      <path d="M26.6 77.5 L29.2 70.6" stroke="#25a99a" stroke-width="10.5" stroke-linecap="butt"/></g></g>`;
  };
  const mHand = (side) => {
    const f = side === 'r' ? 'transform="translate(100 0) scale(-1 1)"' : '';
    const fing = [[18.6, 90.5], [22.6, 92], [26.6, 92], [30.6, 90]].map(([x, y]) => `<rect x="${x}" y="78" width="3.9" height="${y - 78}" rx="1.95" fill="${M_SKIN}" stroke="${M_SKIN_D}" stroke-width=".55"/>`).join('');
    return `<g ${f}><g class="mh ${side}">${fing}<path d="M17.8 79.5 Q18 72.5 26 71.5 Q34 72 35 79.5 Q26.5 83 17.8 79.5 Z" fill="${M_SKIN}" stroke="${M_SKIN_D}" stroke-width=".6"/>
      <path d="M20.5 79.6 l0 1.4 M24.5 80.3 l0 1.4 M28.5 80.3 l0 1.4 M32.4 79.6 l0 1.4" stroke="${M_SKIN_D}" stroke-width=".55" stroke-linecap="round"/></g></g>`;
  };
  const MASSAGE_ARMS = `<svg class="m-arms" viewBox="0 0 100 100" aria-hidden="true">${mArm('l')}${mArm('r')}</svg>`;
  const MASSAGE_HANDS = `<svg class="m-hands" viewBox="0 0 100 100" aria-hidden="true">${mHand('l')}${mHand('r')}</svg>`;
  let chatOpen = false;
  let unread = 0;
  const chatIds = new Set();
  const bubbles = new Map(); // seat -> { text, until }
  let bubbleTimer = null;
  const conn = document.getElementById('conn');
  const setConn = (cls, txt) => { conn.className = `conn ${cls}`; conn.textContent = txt; };

  const call = (ev, payload) => new Promise((resolve) => {
    if (!socket.connected) { resolve({ ok: false, error: 'Sin conexión con el servidor. Reintentando…' }); return; }
    socket.timeout(8000).emit(ev, payload, (err, res) => resolve(err ? { ok: false, error: 'El servidor no respondió a tiempo' } : res));
  });

  async function join() {
    const r = await call('table:join', { code });
    if (!r.ok) {
      toast(r.error, 'err');
      if (/No existe/.test(r.error)) navigate('/', true);
      return;
    }
    applyState(r.state);
    if (r.quickChat) renderQuick(r.quickChat);
    (r.chat || []).forEach((m) => addChat(m, true));
    if (pendingSit && r.state.mySeat == null) {
      const s = await call('table:sit', pendingSit);
      if (!s.ok) toast(s.error, 'err'); else { toast('¡Te sentaste! Marcá “Estoy listo” cuando quieras jugar.', 'ok'); sounds.play('chips'); }
    }
    pendingSit = null;
  }

  socket.on('connect', () => { setConn('ok', 'Conectado'); join(); });
  // Safari en iPhone corta la conexión cuando la app queda en segundo plano: al volver, reconectar.
  const onVisible = () => { if (document.visibilityState === 'visible' && !socket.connected) socket.connect(); };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('pageshow', onVisible);
  socket.on('disconnect', () => setConn('warn', 'Reconectando…'));
  socket.io.on('reconnect_attempt', () => setConn('warn', 'Reconectando…'));
  socket.io.on('reconnect_failed', () => setConn('bad', 'Sin conexión'));
  socket.on('connect_error', (e) => {
    if (e && e.message === 'no-auth') { state.user = null; sessionStorage.setItem('afterLogin', `/m/${code}`); navigate('/'); return; }
    setConn('bad', 'Sin conexión — reintentando');
  });
  socket.on('table:state', applyState);
  socket.on('table:chat', (m) => addChat(m, false));
  socket.on('table:accounts', saveLocalAccounts);
  socket.on('table:closed', (m) => {
    closedByOwner = true;
    if (m.accounts) saveLocalAccounts(m.accounts);
    toast(m.message, 'err');
    if (m.accounts) modal(`${accountsHtml(m.accounts, 'Cuentas finales')}<div class="row"><a class="btn" href="/historial" data-link data-close>Ver historial</a><button class="btn primary" data-close>Cerrar</button></div>`);
  });
  socket.on('table:tournament-end', (m) => {
    closedByOwner = true;
    if (m.accounts) {
      saveLocalAccounts(m.accounts);
      // se deja ver la última mano (fichas al ganador) antes del podio
      setTimeout(() => { if (!document.getElementById('area')) return;
      modal(`${accountsHtml(m.accounts, '🏆 Resultado del torneo')}<div class="row"><a class="btn" href="/historial" data-link data-close>Ver historial</a><button class="btn primary" data-close>Cerrar</button></div>`);
      sounds.play('win');
      }, 1200);
    }
  });
  socket.on('table:event', (ev) => {
    if (ev.kind === 'eliminated' && state.user && ev.userId === state.user.id) {
      toast(`Quedaste eliminado en ${place(ev.place)} lugar. Podés seguir mirando el torneo.`, 'err');
    }
    if (ev.kind === 'level') sounds.play('turn');
    if (ev.kind === 'runout') sounds.play('turn');
    if (ev.kind === 'kicked' && state.user && ev.userId === state.user.id) {
      toast('Fuiste expulsado de la mesa por votación. Podés volver a sentarte cuando quieras.', 'err');
    }
    if (ev.kind === 'deal') sounds.play('deal');
    else if (ev.kind === 'action') {
      pendingAnims.set(ev.seat, ev.type);
      sounds.play(ev.type === 'fold' ? 'fold' : ev.type === 'check' ? 'check' : 'chips');
    }
    else if (ev.kind === 'win') sounds.play('win');
    else if (ev.kind === 'massage') sounds.play('check');
    else if (ev.kind === 'show') { sounds.play('deal'); if (st && ev.seat !== st.mySeat) toast(`${ev.username} mostró sus cartas`); }
    else if (ev.kind === 'standup' && st && ev.reason === 'disconnect') toast(`${ev.username} perdió la conexión y dejó la mesa`);
  });

  // ---------- torneo: barra de nivel, pozo y premios
  let tbarKey = '';
  function renderTBar() {
    const bar = document.getElementById('t-bar');
    const tt = st.tournament;
    bar.classList.toggle('hidden', !tt);
    if (!tt) return;
    const key = JSON.stringify([tt, st.isOwner]);
    if (key === tbarKey) return;
    tbarKey = key;
    let html;
    if (tt.status === 'registro') {
      html = `<span class="t-chip">🏆 Torneo · inscripción abierta</span><span>Inscriptos <b>${tt.entrants}</b></span><span>Entrada <b>${bs(tt.entry)}</b></span>${tt.rebuy ? `<span>💵 Recompras los primeros <b>${tt.rebuy.minutes} min</b></span>` : ''}<span>Pozo <b>${bs(tt.pool)}</b></span><span>Fichas <b>${num(tt.startingChips)}</b></span><span>Ciegas <b>${blindLbl(tt.levels[0])}</b> · suben cada ${tt.levelMinutes} min</span>`;
    } else if (tt.status === 'jugando') {
      html = `<span class="t-chip">${tt.paused ? '⏸️ En pausa' : `🏆 Nivel ${tt.level}`}</span>
        <span>Ciegas <b>${blindLbl(tt)}</b></span>
        <span>${tt.next ? `Suben en <b data-level-ends="${tt.levelEndsAt || ''}" data-level-left="${tt.levelLeftMs}">${mmss(tt.levelLeftMs)}</b> a ${blindLbl(tt.next)}` : 'Último nivel'}</span>
        <span>Quedan <b>${tt.alive}</b> de ${tt.entrants}</span>
        <span>Pozo <b>${bs(tt.pool)}</b>${tt.rebuy && tt.rebuy.count ? ` <span class="muted small">(${tt.rebuy.count} ${tt.rebuy.count === 1 ? 'recompra' : 'recompras'})</span>` : ''}</span>
        ${tt.rebuy && tt.rebuy.open ? `<span class="t-rebuy">💵 Recompras ${tt.paused ? 'en pausa' : `cierran en <b data-ends="${tt.rebuy.endsAt || ''}">${mmss(tt.rebuy.leftMs)}</b>`}</span>` : ''}
        <span class="t-prizes">${tt.prizes.map((a, k) => `${place(k + 1)} ${bs(a)}`).join(' · ')}</span>
        ${st.isOwner ? `<button type="button" class="btn small" id="t-pause">${tt.paused ? '▶️ Reanudar' : '⏸️ Pausar'}</button>` : ''}`;
    } else {
      html = `<span class="t-chip">🏁 Torneo ${tt.status === 'cancelado' ? 'cancelado' : 'terminado'}</span><span>Pozo <b>${bs(tt.pool)}</b></span>`;
    }
    bar.innerHTML = html;
    const pb = document.getElementById('t-pause');
    pb && pb.addEventListener('click', async () => {
      const r = await call('table:pause', { paused: !tt.paused });
      if (!r.ok) toast(r.error, 'err');
    });
    const man = document.getElementById('chat-manual');
    if (man && !man.classList.contains('hidden')) man.innerHTML = manualHtml(st);
  }
  function tickLevel() {
    document.querySelectorAll('[data-ends]').forEach((x) => { if (x.dataset.ends) x.textContent = mmss(Number(x.dataset.ends) - (Date.now() + clockOffset)); });
    document.querySelectorAll('[data-ends-local]').forEach((x) => { x.textContent = mmss(Number(x.dataset.endsLocal) - Date.now()); });
    const el = document.querySelector('[data-level-ends]');
    if (!el || !el.dataset.levelEnds) return;
    el.textContent = mmss(Number(el.dataset.levelEnds) - (Date.now() + clockOffset));
  }

  // ---------- votación para expulsar
  let voteKey = '';
  function renderVote() {
    const banner = document.getElementById('vote-banner');
    const admin = document.getElementById('vote-admin');
    if (!banner || !st) return;
    // apartado del creador en el chat
    const others = st.seats.filter((x) => x && x.userId !== state.user.id);
    const showAdmin = st.isOwner && st.table.status === 'open' && others.length > 0;
    admin.classList.toggle('hidden', !showAdmin);
    if (showAdmin) {
      const sel = document.getElementById('vote-target');
      const opts = others.map((x) => `<option value="${x.seat}">${esc(x.username)}</option>`).join('');
      if (sel.dataset.opts !== opts) { const prev = sel.value; sel.innerHTML = opts; sel.dataset.opts = opts; if ([...sel.options].some((o) => o.value === prev)) sel.value = prev; }
      document.getElementById('vote-start').disabled = !!st.vote;
    }
    // cartel de la votación en curso, para todos
    const v = st.vote;
    const key = JSON.stringify(v);
    if (key === voteKey) return;
    voteKey = key;
    banner.classList.toggle('hidden', !v);
    if (!v) { banner.innerHTML = ''; return; }
    let actions;
    if (v.isTarget) actions = '<span class="muted small">Se está votando tu expulsión.</span>';
    else if (v.canVote) actions = '<button type="button" class="btn small red" data-vote="1">Sí, expulsar</button><button type="button" class="btn small" data-vote="0">No</button>';
    else if (v.myVote) actions = `<span class="muted small">Votaste ${v.myVote === 'si' ? 'Sí' : 'No'}.</span>`;
    else actions = '<span class="muted small">No votás en esta votación.</span>';
    banner.innerHTML = `<div class="vote-q">🗳️ ¿Expulsar a <b>${esc(v.targetName)}</b>?</div>
      <div class="vote-count">Sí <b>${v.yes}</b> · No <b>${v.no}</b> · de ${v.voters} (hacen falta ${v.needed}) · <span data-vote-ends="${v.endsAt}"></span></div>
      <div class="vote-actions">${actions}</div>`;
    banner.querySelectorAll('[data-vote]').forEach((b) => b.addEventListener('click', async () => {
      banner.querySelectorAll('[data-vote]').forEach((x) => { x.disabled = true; });
      const r = await call('table:vote', { voteId: v.id, yes: b.dataset.vote === '1' });
      if (!r.ok) { toast(r.error, 'err'); voteKey = ''; renderVote(); }
    }));
    tickVote();
  }
  function tickVote() {
    const el = document.querySelector('[data-vote-ends]');
    if (!el) return;
    const left = Math.max(0, Math.ceil((Number(el.dataset.voteEnds) - (Date.now() + clockOffset)) / 1000));
    el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  }

  function applyState(s) {
    if (!s) return;
    st = s;
    chipUnit = !!s.table.tournament;
    renderTBar();
    renderVote();
    clockOffset = s.serverTime - Date.now();
    document.getElementById('t-title').textContent = s.table.tournament ? `🏆 ${s.table.name}` : `${s.table.name} · ${blindsText(s.table)}`;
    const myTurn = s.hand && s.mySeat != null && s.hand.turnSeat === s.mySeat;
    if (myTurn && lastTurnSeat !== s.mySeat) { sounds.play('turn'); if (navigator.vibrate) navigator.vibrate(120); }
    lastTurnSeat = s.hand ? s.hand.turnSeat : null;
    // primero el panel de abajo (cambia de alto según el turno) y después la mesa, con el espacio real
    drawPanel();
    drawTable();
  }

  // ---------- dibujo de la mesa
  // Modo de dibujo: mesa verde normal, o tapiz de torneo horizontal (tzh) o vertical (tzv).
  function layoutMode() {
    if (!st || !st.table.tournament) return 'normal';
    // Celular vertical: siempre el tapiz vertical (aunque el panel de abajo crezca en tu turno).
    if (window.innerWidth < window.innerHeight && window.innerWidth < 820) return 'tzv';
    const stage = document.querySelector('.table-stage');
    if (!stage) return 'tzh';
    const r = stage.getBoundingClientRect();
    return r.width / Math.max(1, r.height) < 1.05 ? 'tzv' : 'tzh';
  }
  const TZ_RATIO = { tzh: 1600 / 767, tzv: 930 / 1500 };
  // Geometría del tapiz dentro de la mesa: sx/sy = tamaño del tapiz / tamaño del área.
  let tzGeom = { sx: 1, sy: 1, rx: 45, ry: 41 };
  const TZ_SEAT = { tzh: { rx: 45, ry: 39 }, tzv: { rx: 42, ry: 44 } };
  /** Punto en % del tapiz → punto en % del área de la mesa. */
  const fp = (pt) => ({ x: 50 + (pt.x - 50) * tzGeom.sx, y: 50 + (pt.y - 50) * tzGeom.sy });
  // Centros de las 5 cajas de cartas y de la franja POT dibujadas en el tapiz horizontal (en % del tapiz).
  const TZ_CARDS_X = [34.80, 41.68, 48.58, 57.49, 65.43];
  const TZ_CARDS_Y = 54.76;
  const posFor = (mode) => {
    if (mode === 'tzh') return { dealer: fp({ x: 23, y: 42 }), pile: fp({ x: 77, y: 50 }), muck: fp({ x: 50, y: 55 }) };
    if (mode === 'tzv') return { dealer: fp({ x: 50, y: 29 }), pile: fp({ x: 50, y: 38.5 }), muck: fp({ x: 50, y: 45 }) };
    return { dealer: { x: 50, y: 23 }, pile: { x: 50, y: 33.5 }, muck: { x: 50, y: 45 } };
  };

  function seatPos(seatIdx, n, mySeat) {
    const anchor = mySeat == null ? 0 : mySeat;
    const k = ((seatIdx - anchor) % n + n) % n;
    const ang = Math.PI / 2 + (k * 2 * Math.PI) / n;
    const mode = layoutMode();
    const narrow = mode === 'tzv' || window.matchMedia('(max-width: 700px) and (orientation: portrait)').matches;
    let rx = narrow ? 40 : 44; let ry = narrow ? 44 : 38;
    if (mode !== 'normal') { rx = tzGeom.rx; ry = tzGeom.ry; }
    // (si alguno queda cortado arriba o abajo, lo corrige resolveLayout con las medidas reales)
    const y = 50 + ry * Math.sin(ang);
    return { x: 50 + rx * Math.cos(ang), y, ang };
  }
  function lastActionText(a) {
    if (!a) return '';
    switch (a.type) {
      case 'fold': return 'Se retiró';
      case 'check': return 'Pasó';
      case 'call': return `Igualó ${fmt(a.amount)}`;
      case 'bet': return `Apostó ${fmt(a.amount)}`;
      case 'raise': return `Subió a ${fmt(a.amount)}`;
      case 'allin': return `All-in ${fmt(a.amount)}`;
      case 'sb': return `Small blind ${fmt(a.amount)}`;
      case 'bb': return `Big blind ${fmt(a.amount)}`;
      default: return '';
    }
  }

  /** Texto del resultado: ganador normal o "Empate entre A y B, A gana 4 y B 4". */
  function resultText(lr) {
    const tiedSeats = new Set();
    for (const pot of lr.pots) if (pot.winners.length > 1) pot.winners.forEach((w) => tiedSeats.add(w.seat));
    const join = (arr) => (arr.length <= 1 ? arr.join('') : `${arr.slice(0, -1).join(', ')} y ${arr[arr.length - 1]}`);
    const normal = (w) => `${esc(w.username)} gana ${fmt(w.amount)}${w.handName ? ` con ${esc(w.handName)}` : ''}`;
    if (!tiedSeats.size) return `🏆 ${lr.winners.map(normal).join(' · ')}`;
    const tied = lr.winners.filter((w) => tiedSeats.has(w.seat));
    const others = lr.winners.filter((w) => !tiedSeats.has(w.seat));
    const hand = tied[0] && tied[0].handName ? ` <span class="tie-hand">(${esc(tied[0].handName)})</span>` : '';
    let txt = `🤝 Empate entre ${join(tied.map((w) => esc(w.username)))}, ${join(tied.map((w, i) => `${esc(w.username)} ${i === 0 ? 'gana ' : ''}${fmt(w.amount)}`))}${hand}`;
    if (others.length) txt += ` · 🏆 ${others.map(normal).join(' · ')}`;
    return txt;
  }

  function betPos(p) {
    const mode = layoutMode();
    // en el tapiz vertical, el de arriba del todo apuesta al costado para no tapar al crupier
    if (mode === 'tzv' && p.y < 35 && Math.abs(p.x - 50) < 6) return { x: p.x + 19, y: p.y + 13 };
    if (mode !== 'tzh') return { x: 50 + (p.x - 50) * 0.6, y: 50 + (p.y - 50) * 0.56 };
    // en el tapiz horizontal, los de arriba y abajo apuestan al costado para no tapar el POT ni las cartas
    const side = Math.abs(p.x - 50) < 12 ? 8 : 0;
    return { x: 50 + (p.x - 50) * 0.62 + side, y: 50 + (p.y - 50) * (side ? 0.8 : 0.74) };
  }

  // ---------- fichas: blancas, rojas, azules y negras según el monto
    function chipUnitValue() {
    if (st.tournament) return Math.max(1, st.tournament.bb || st.tournament.sb || 1);
    return Math.max(1, st.table.bigBlind || st.table.smallBlind || 1);
  }
  function chipColors(amount, max = 24, seed = 1) {
    const x = Math.max(0, amount) / chipUnitValue(); // monto en ciegas grandes
    if (x <= 0) return [];
    const n = Math.max(1, Math.min(max, Math.round(1.2 + 2.4 * Math.sqrt(x))));
    const mix = x < 2 ? [['white', 0.6], ['red', 0.4]] : x < 8 ? [['white', 0.3], ['red', 0.45], ['blue', 0.25]]
      : x < 30 ? [['white', 0.1], ['red', 0.35], ['blue', 0.4], ['black', 0.15]] : [['red', 0.15], ['blue', 0.35], ['black', 0.5]];
    const R = rng(Math.round(amount) * 31 + seed);
    const out = [];
    for (let i = 0; i < n; i++) { let t = R(); const c = mix.find(([, w]) => (t -= w) < 0) || mix[mix.length - 1]; out.push(c[0]); }
    const order = { black: 0, blue: 1, red: 2, white: 3 };
    return out.sort((a, b) => order[a] - order[b]);
  }
  function rng(seed) { // números pseudoaleatorios repetibles (mulberry32)
    let a = seed >>> 0;
    return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  const chipI = (c, style = '', extra = '') => `<i class="pchip c-${c} ${extra}" style="${style}"></i>`;
  function betStack(amount) {
    const cols = chipColors(amount, 7);
    return `<span class="bstack" style="--n:${cols.length}">${cols.map((c, i) => chipI(c, `bottom:${i * 3}px`)).join('')}</span>`;
  }

  // Pozo: las fichas se van sumando por mano; cada una tiene su lugar fijo (no salta al redibujar).
  let pileHand = null; let pileColors = []; let pileDrawn = 0; let lastCollected = 0; let pileFadeFor = null;
  let prevBets = new Map(); let prevHandKey = null;
  let shownHand = null; let shownSeats = new Map(); // asiento -> cuándo se dieron vuelta sus cartas
  let dealStart = { hand: null, t0: 0 }; // cuándo empezó el reparto de la mano actual
  const DEAL_GAP = 120; const DEAL_DUR = 440; // ritmo del crupier

  function fitArea() {
    const area = document.getElementById('area');
    const stage = area && area.parentElement;
    if (!stage) return;
    const r = stage.getBoundingClientRect();
    let w = Math.max(200, r.width - 16);
    let h = Math.max(200, r.height - 16);
    const mode = layoutMode();
    // La mesa ocupa todo el espacio, pero sin deformarse demasiado.
    if (w / h > 1.9) w = h * 1.9;
    if (w / h < 0.62) h = w / 0.62;
    if (w > 1400) { h = h * (1400 / w); w = 1400; }
    area.style.width = `${w}px`;
    area.style.height = `${h}px`;
    if (mode !== 'normal') {
      // El tapiz no se deforma: entra entero en el área. Si sobra lugar, los jugadores se sientan alrededor.
      const ratio = TZ_RATIO[mode];
      let fw = w; let fh = h * (mode === 'tzv' ? 0.9 : h < 340 ? 0.72 : 0.92);
      if (fw / fh > ratio) fw = fh * ratio; else fh = fw / ratio;
      const sx = fw / w; const sy = fh / h; const base = TZ_SEAT[mode];
      const out = (r, sc, cap) => Math.min(cap, r * sc + (1 - sc) * 40);
      tzGeom = { sx, sy, rx: out(base.rx, sx, 45), ry: out(base.ry, sy, 44) };
      area.style.setProperty('--fw', `${fw}px`);
      area.style.setProperty('--fh', `${fh}px`);
      area.style.setProperty('--tzc', `${Math.round(fw * 0.0572)}px`);
    }
  }

  /** Capas de la mesa: "main" se redibuja; "fx" guarda las animaciones para que no se corten. */
  function layers(area) {
    let main = area.querySelector(':scope > .tb-main');
    let fx = area.querySelector(':scope > .tb-fx');
    if (!main) {
      area.innerHTML = '<div class="tb-main"></div><div class="tb-fx" aria-hidden="true"></div>';
      main = area.querySelector('.tb-main'); fx = area.querySelector('.tb-fx');
    }
    return { main, fx };
  }

  /** Hace volar una carta o ficha de un punto a otro de la mesa (en %), con movimiento suave. */
  function fly(fx, from, to, cls, delay = 0, dur = 450, rot = 0) {
    const el = document.createElement('div');
    el.className = `flyer ${cls}`;
    el.style.left = `${from.x}%`;
    el.style.top = `${from.y}%`;
    el.style.transitionDuration = `${dur}ms`;
    el.style.setProperty('--rot', `${rot}deg`);
    el.style.opacity = '0';
    fx.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '1';
      el.style.left = `${to.x}%`;
      el.style.top = `${to.y}%`;
      el.classList.add('go');
    }, delay + 20);
    setTimeout(() => { el.style.opacity = '0'; }, delay + dur + 40);
    setTimeout(() => el.remove(), delay + dur + 320);
  }
  // ---------- reparto realista
  const rnd = (a, b) => a + Math.random() * (b - a);
  const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  /** El crupier tira una carta boca abajo: sale girando, se desliza y frena sobre el paño. */
  function dealCard(fx, from, to, delay, dur = 440) {
    const area = fx.parentElement;
    const W = area.clientWidth; const H = area.clientHeight;
    const dx = ((from.x - to.x) / 100) * W; const dy = ((from.y - to.y) / 100) * H;
    const end = rnd(-8, 8);
    const spin = (Math.random() < 0.5 ? -1 : 1) * rnd(110, 210);
    const el = document.createElement('div');
    el.className = 'flyer deal-card';
    el.style.left = `${to.x}%`; el.style.top = `${to.y}%`;
    fx.appendChild(el);
    if (reduceMotion() || !el.animate) { setTimeout(() => el.remove(), delay + 50); return; }
    const base = 'translate(-50%, -50%)';
    const a = el.animate([
      { transform: `${base} translate(${dx}px, ${dy}px) rotate(${end + spin}deg) scale(.82)`, opacity: 0, boxShadow: '0 1px 2px rgba(0,0,0,.4)' },
      { offset: 0.1, opacity: 1 },
      { offset: 0.62, transform: `${base} translate(${dx * 0.1}px, ${dy * 0.1 - 3}px) rotate(${end + spin * 0.08}deg) scale(1.06)`, boxShadow: '0 8px 14px rgba(0,0,0,.45)' },
      { transform: `${base} rotate(${end}deg) scale(1)`, opacity: 1, boxShadow: '0 2px 3px rgba(0,0,0,.5)' },
    ], { duration: dur, delay, easing: 'cubic-bezier(.12,.72,.25,1)', fill: 'both' });
    a.finished.then(() => el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, fill: 'forwards' }).finished).then(() => el.remove()).catch(() => el.remove());
  }
  /** Carta comunitaria: llega boca abajo desde el crupier y se da vuelta. */
  function dealBoardCard(el, from, flyDelay, flipDelay) {
    const area = document.getElementById('area');
    if (!area || reduceMotion() || !el.animate) { el.classList.remove('down', 'pre'); return; }
    const ar = area.getBoundingClientRect(); const r = el.getBoundingClientRect();
    const dx = ar.left + (from.x / 100) * ar.width - (r.left + r.width / 2);
    const dy = ar.top + (from.y / 100) * ar.height - (r.top + r.height / 2);
    const rot = rnd(-30, 30);
    el.classList.remove('pre');
    el.animate([
      { transform: `translate(${dx}px, ${dy}px) rotate(${rot}deg) scale(.5)`, opacity: 0 },
      { offset: 0.12, opacity: 1 },
      { offset: 0.7, transform: `translate(${dx * 0.06}px, ${dy * 0.06 - 4}px) rotate(${rot * 0.05}deg) scale(1.05)` },
      { transform: 'none', opacity: 1 },
    ], { duration: 460, delay: flyDelay, easing: 'cubic-bezier(.12,.72,.25,1)', fill: 'backwards' });
    if (flipDelay < -170) { el.classList.remove('down'); return; } // ya se había dado vuelta
    setTimeout(() => {
      if (!el.isConnected) return;
      el.animate([{ transform: 'perspective(700px) rotateY(0deg) translateY(0)' }, { transform: 'perspective(700px) rotateY(90deg) translateY(-3px)' }], { duration: 170, easing: 'ease-in' })
        .finished.then(() => {
          el.classList.remove('down');
          return el.animate([{ transform: 'perspective(700px) rotateY(-90deg) translateY(-3px)' }, { transform: 'perspective(700px) rotateY(0deg) translateY(0)' }], { duration: 220, easing: 'cubic-bezier(.2,.8,.3,1)' }).finished;
        }).catch(() => el.classList.remove('down'));
    }, Math.max(0, flipDelay));
  }

  function flyChips(fx, from, to, colors, { delay = 0, spread = 1 } = {}) {
    const r = Math.random;
    colors.forEach((c, i) => {
      const jitter = { x: to.x + (r() - 0.5) * 2.2 * spread, y: to.y + (r() - 0.5) * 2.2 * spread };
      fly(fx, from, jitter, `fchip c-${c}`, delay + i * (55 + r() * 45), 380 + r() * 200, (r() - 0.5) * 140);
    });
  }

  /** Lo que se va (cartas de la mano anterior, cartel) se desvanece en vez de desaparecer de golpe. */
  function ghostOut(area, main, fx) {
    const base = area.getBoundingClientRect();
    main.querySelectorAll('.board .card, .tz-slot .card, .seat .hand-cards .card:not(.back), .result-banner, .tz-msg, .bonus-banner').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (!r.width) return;
      const g = el.cloneNode(true);
      g.classList.add('fx-ghost');
      Object.assign(g.style, { position: 'absolute', left: `${r.left - base.left}px`, top: `${r.top - base.top}px`, width: `${r.width}px`, height: `${r.height}px`, margin: '0', animationDelay: '0ms' });
      fx.appendChild(g);
      setTimeout(() => g.remove(), 700);
    });
  }

  // ---------- acomodo final: nada tapa las cartas ni a los jugadores
  // Después de dibujar se mide todo en píxeles reales: si los jugadores se pisan entre ellos o con las
  // cartas se achican, el que queda cortado se corre, y las fichas (bote y apuestas) van a un lugar libre.
  const rectOf = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
  const inter = (a, b) => Math.max(0, Math.min(a.r, b.r) - Math.max(a.l, b.l)) * Math.max(0, Math.min(a.b, b.b) - Math.max(a.t, b.t));
  const moved = (a, dx, dy) => ({ l: a.l + dx, r: a.r + dx, t: a.t + dy, b: a.b + dy });
  const inset = (a, k) => ({ l: a.l + k, r: a.r - k, t: a.t + k, b: a.b - k });
  const unionR = (rs) => (rs.length ? { l: Math.min(...rs.map((r) => r.l)), t: Math.min(...rs.map((r) => r.t)), r: Math.max(...rs.map((r) => r.r)), b: Math.max(...rs.map((r) => r.b)) } : null);
  // tamaño normal siempre que entren; solo con la mesa llena en una pantalla chica se achican (mínimo 0.6)
  let ssHold = { key: '', k: 1 };
  const SEAT_SCALES = [1, 0.94, 0.88, 0.82, 0.76, 0.7, 0.65, 0.6];
  let pileSpot = { key: null, x: 0, y: 0 };
  /** Elige, de una lista de corrimientos, el primero que no pisa nada (o el que menos pisa). */
  function bestSpot(r, offsets, obstacles, lim, oobW = 40) {
    let best = null;
    for (const [dx, dy] of offsets) {
      const m = moved(r, dx, dy);
      let sc = 0;
      for (const o of obstacles) sc += inter(m, o);
      // fuera del área de la mesa también cuenta
      sc += (Math.max(0, lim.l - m.l) + Math.max(0, m.r - lim.r) + Math.max(0, lim.t - m.t) + Math.max(0, m.b - lim.b)) * oobW;
      if (!best || sc < best.sc - 1) best = { dx, dy, sc };
      if (sc < 1) break;
    }
    return best;
  }
  function resolveLayout(area, main, mode, P, inHand, handKey) {
    const ar = area.getBoundingClientRect();
    const sr = area.parentElement.getBoundingClientRect();
    if (!ar.width || !ar.height) return;
    // límite: todo el escenario visible (la mesa puede ser más chica que el lugar disponible)
    const lim = { l: sr.left + 2, t: sr.top + 2, r: sr.right - 2, b: sr.bottom - 2 };
    const seats = [...main.querySelectorAll('.seat')];
    const boardEls = [...main.querySelectorAll('.center .board, .center .pots, .tz-slot, .tz-pot')];
    const msgEls = [...main.querySelectorAll('.center .result-banner, .center .bonus-banner, .center .status-line, .tz-msg > *')];
    // 1) tamaño de los jugadores: el más grande con el que nadie se pisa
    // el jugador completo: caja, personaje, manos y cartas (algunas partes se salen de la caja)
    const seatRect = (el) => {
      const parts = [el, ...el.querySelectorAll('.figure, .avatar-svg, .hands, .hand-cards .card, .seat-box')].map(rectOf).filter((r) => r.r > r.l);
      // antes de que lleguen las cartas ya se les guarda el lugar: así nada salta al repartir
      const hands = el.querySelector('.hands');
      const hc = el.querySelector('.hand-cards');
      if (hands && hc && !hc.querySelector('.card')) {
        const k = parseFloat(getComputedStyle(el).scale) || 1;
        const cw = (parseFloat(getComputedStyle(hc).getPropertyValue('--card-w')) || 21) * k;
        const hr = rectOf(hands); const cx = (hr.l + hr.r) / 2; const half = (hr.r - hr.l) / 2 + cw + 1;
        parts.push({ l: cx - half, r: cx + half, t: hr.t, b: hr.t + cw * 1.4 });
      }
      return unionR(parts);
    };
    // el que se sale un poco de la pantalla después se corre adentro (paso 2), así que se mide ya corrido:
    // achicar a todos solo se justifica si se pisan entre ellos o tapan las cartas
    const clampIn = (r) => {
      let dx = 0; let dy = 0;
      if (r.t < lim.t + 2) dy = lim.t + 2 - r.t; else if (r.b > lim.b - 2) dy = lim.b - 2 - r.b;
      if (r.l < lim.l + 2) dx = lim.l + 2 - r.l; else if (r.r > lim.r - 2) dx = lim.r - 2 - r.r;
      return moved(r, dx, dy);
    };
    const seatScore = () => {
      const rs = seats.map((el) => inset(clampIn(seatRect(el)), 4));
      const br = boardEls.map(rectOf);
      let sc = 0;
      for (let i = 0; i < rs.length; i++) {
        for (let j = i + 1; j < rs.length; j++) sc += inter(rs[i], rs[j]);
        for (const b of br) sc += inter(rs[i], b) * 3;
      }
      return sc;
    };
    // durante una mano los jugadores pueden achicarse si hace falta, pero no agrandarse y achicarse de nuevo
    const holdKey = `${handKey}|${Math.round(ar.width)}x${Math.round(ar.height)}|${seats.length}|${mode}`;
    const maxK = ssHold.key === holdKey ? ssHold.k : 1;
    let best = null;
    for (const k of SEAT_SCALES) {
      if (k > maxK + 1e-9) continue;
      area.style.setProperty('--ss', k);
      if (!seats.length) break;
      const sc = seatScore();
      if (!best || sc < best.sc * 0.8) best = { k, sc };
      if (sc < 30) { best = { k, sc }; break; }
    }
    if (best) area.style.setProperty('--ss', best.k);
    ssHold = { key: holdKey, k: best ? best.k : 1 };
    // si ni achicando a los jugadores alcanza, se achican un poco las cartas de la mesa
    area.style.setProperty('--bsc', 1);
    if (best && best.sc >= 30 && boardEls.length) {
      let bb = { b: 1, sc: best.sc };
      for (const b of [0.9, 0.8, 0.72]) {
        area.style.setProperty('--bsc', b);
        const sc = seatScore();
        if (sc < bb.sc * 0.8) bb = { b, sc };
        if (sc < 30) { bb = { b, sc }; break; }
      }
      area.style.setProperty('--bsc', bb.b);
    }
    // 2) el que queda cortado se corre adentro, y el que todavía toca las cartas se corre al lugar libre más cercano
    const boardNow = boardEls.map(rectOf);
    const placed = [];
    for (const el of seats) {
      const r = seatRect(el);
      let dy = 0; let dx = 0;
      if (r.t < lim.t + 2) dy = lim.t + 2 - r.t;
      else if (r.b > lim.b - 2) dy = lim.b - 2 - r.b;
      if (r.l < lim.l + 2) dx = lim.l + 2 - r.l;
      else if (r.r > lim.r - 2) dx = lim.r - 2 - r.r;
      const r1 = moved(r, dx, dy);
      // los que ya se acomodaron cuentan donde quedaron (placed); los que faltan, donde están
      const others = seats.slice(seats.indexOf(el) + 1).map((x) => inset(seatRect(x), 3));
      const hitsBoard = boardNow.some((b) => inter(inset(r1, 1), b) > 0);
      const hitsSeat = placed.some((o) => inter(inset(r1, 3), o) > 40);
      if (hitsBoard || hitsSeat) {
        const B = unionR(boardNow) || r1;
        const offs = [[0, 0]];
        const toL = B.l - 3 - r1.r; const toR = B.r + 3 - r1.l; const toT = B.t - 3 - r1.b; const toB = B.b + 3 - r1.t;
        if (hitsBoard) offs.push([toL, 0], [toR, 0], [0, toT], [0, toB], [toL, toT], [toR, toT], [toL, toB], [toR, toB]);
        // pasitos en las 8 direcciones para despegarse de otro jugador
        for (const d of [8, 16, 24, 34, 46]) for (const [ux, uy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [0.7, 0.7], [-0.7, 0.7], [0.7, -0.7], [-0.7, -0.7]]) offs.push([ux * d, uy * d]);
        // solo empujoncitos (nunca cruzar la mesa) y, entre los lugares libres, el más cercano
        const maxMove = Math.max(30, (r1.b - r1.t) * 0.55);
        const near = offs.filter(([x, y]) => Math.hypot(x, y) <= maxMove).sort((p, q) => Math.hypot(p[0], p[1]) - Math.hypot(q[0], q[1]));
        // salirse de la pantalla es peor que rozar a otro jugador
        const sp = bestSpot(r1, near, [...boardNow, ...boardNow, ...boardNow, ...boardNow, ...boardNow, ...others, ...placed], lim, (r1.b - r1.t + r1.r - r1.l) * 4);
        if (sp) { dx += sp.dx; dy += sp.dy; }
      }
      placed.push(inset(moved(r, dx, dy), 3));
      if (Math.abs(dy) < 1 && Math.abs(dx) < 1) continue;
      const tr = `${Math.round(dx)}px ${Math.round(dy)}px`;
      el.style.translate = tr;
      const bub = main.querySelector(`.bubble-anchor[data-seat="${el.dataset.seat}"]`);
      if (bub) bub.style.translate = tr;
    }
    const seatR = seats.map(seatRect);
    const boardR = boardEls.map(rectOf);
    const msgR = msgEls.map(rectOf);
    const dealerEl = main.querySelector('.dealer-fig');
    const fixed = [...seatR, ...boardR, ...msgR];
    // 3) mensajes del tapiz horizontal (ganador, all-in): donde no tapen a nadie
    const tzMsg = main.querySelector('.tz-msg');
    if (tzMsg && tzMsg.children.length) {
      // se mide lo que se ve (el texto), no la caja ancha que lo contiene
      const r = unionR([...tzMsg.children].map(rectOf)) || rectOf(tzMsg);
      const B = unionR(boardR) || r;
      const cy = (r.t + r.b) / 2; const hh = (r.b - r.t) / 2;
      const want = [0, (B.t - 6 - hh) - cy, (B.b + 6 + hh) - cy, (ar.top + ar.height * 0.4) - cy, (B.t - 30 - hh) - cy, (B.b + 30 + hh) - cy];
      // tapar una carta pesa mucho más que rozar un asiento
      const sp = bestSpot(r, want.map((dy) => [0, dy]), [...seatR, ...boardR, ...boardR, ...boardR, ...boardR], lim);
      if (sp && sp.dy) tzMsg.style.translate = `0 ${Math.round(sp.dy)}px`;
      fixed.push(moved(r, 0, sp ? sp.dy : 0));
    }
    // 4) apuestas: al lado de cada jugador, sin tapar cartas ni a otros
    const cx = ar.left + ar.width / 2; const cyA = ar.top + ar.height / 2;
    const betObs = [...fixed];
    for (const el of main.querySelectorAll('.bet[data-seat]')) {
      const r = rectOf(el);
      const bx = (r.l + r.r) / 2; const by = (r.t + r.b) / 2;
      let vx = cx - bx; let vy = cyA - by; const len = Math.hypot(vx, vy) || 1; vx /= len; vy /= len;
      const px = -vy; const py = vx;
      const offs = [[0, 0]];
      for (const d of [18, 34, 50]) offs.push([px * d, py * d], [-px * d, -py * d], [vx * d, vy * d], [-vx * d * 0.6, -vy * d * 0.6]);
      const sp = bestSpot(r, offs, betObs, lim);
      if (sp && (sp.dx || sp.dy)) el.style.translate = `${Math.round(sp.dx)}px ${Math.round(sp.dy)}px`;
      betObs.push(moved(r, sp ? sp.dx : 0, sp ? sp.dy : 0));
    }
    // 5) pozo de fichas: nunca encima de las cartas
    const pile = main.querySelector('.pile');
    if (pile) {
      // se calcula con la posición final de cada ficha (las que están cayendo todavía no llegaron)
      const k = parseFloat(getComputedStyle(pile).scale) || 1;
      const pr = pile.getBoundingClientRect();
      const half = 11 * k;
      const chips = [...pile.querySelectorAll('.pchip')].map((c) => {
        const x = pr.left + parseFloat(c.style.left) * k; const y = pr.top + parseFloat(c.style.top) * k;
        return { l: x - half, r: x + half, t: y - half, b: y + half };
      });
      const r = unionR(chips);
      if (r) {
        let spot;
        if (!inHand && pileSpot.key === handKey) spot = { x: pileSpot.x, y: pileSpot.y }; // al terminar la mano no salta: vuela al ganador desde donde estaba
        else {
          const w = r.r - r.l; const hgt = r.b - r.t;
          const pcx = (r.l + r.r) / 2; const pcy = (r.t + r.b) / 2;
          const B = unionR(boardR.filter((b, i) => boardEls[i].matches('.board, .tz-slot'))) || unionR(boardR);
          const BF = unionR(boardR);
          const cand = [[0, 0]];
          if (B) {
            const bcx = (B.l + B.r) / 2; const bcy = (B.t + B.b) / 2;
            cand.push([bcx - pcx, BF.b + 8 + hgt / 2 - pcy], [bcx - pcx, B.t - 8 - hgt / 2 - pcy],
              [BF.r + 10 + w / 2 - pcx, bcy - pcy], [BF.l - 10 - w / 2 - pcx, bcy - pcy],
              [BF.r + 10 + w / 2 - pcx, BF.b + hgt / 2 - pcy], [BF.l - 10 - w / 2 - pcx, BF.b + hgt / 2 - pcy],
              [bcx - pcx, BF.b + 28 + hgt / 2 - pcy]);
          }
          const obs = [...betObs];
          if (dealerEl) obs.push(rectOf(dealerEl));
          const sp = bestSpot(r, cand, obs, lim) || { dx: 0, dy: 0 };
          // el centro de las fichas no es exactamente el punto del pozo: se corre el punto lo mismo
          const base = { x: parseFloat(pile.style.left), y: parseFloat(pile.style.top) };
          spot = { x: base.x + (sp.dx / ar.width) * 100, y: base.y + (sp.dy / ar.height) * 100 };
          if (inHand) pileSpot = { key: handKey, x: spot.x, y: spot.y };
        }
        pile.style.left = `${spot.x}%`; pile.style.top = `${spot.y}%`;
        P.pile = { x: spot.x, y: spot.y };
      }
    } else if (inHand && pileSpot.key === handKey) P.pile = { x: pileSpot.x, y: pileSpot.y };
  }

  function drawTable() {
    const area = document.getElementById('area');
    if (!area || !st) return;
    const { main, fx } = layers(area);
    fitArea(); // la geometría del tapiz depende del tamaño actual
    { const sr = area.getBoundingClientRect(); lastDrawSize = `${Math.round(sr.width)}x${Math.round(sr.height)}`; }
    const mode = layoutMode();
    const P = posFor(mode);
    area.classList.toggle('tz', mode !== 'normal');
    area.classList.toggle('tzv', mode === 'tzv');
    area.classList.toggle('tzv-phone', mode === 'tzv' && area.clientWidth < 560);
    const n0 = st.table.maxPlayers;
    const hand0 = st.hand;
    const initial = !tableDrawn;
    tableDrawn = true;
    const newHand = !!(hand0 && hand0.number !== lastHandNo) && !initial;
    const boardNow = hand0 ? hand0.board.length : (st.lastResult ? st.lastResult.board.length : 0);
    const boardFrom = initial ? boardNow : newHand ? 0 : (hand0 && boardNow > lastBoardLen ? lastBoardLen : boardNow);
    const dealing = newHand || boardFrom < boardNow;
    const n = st.table.maxPlayers;
    const h = st.hand;
    const lr = st.lastResult;
    const resultIsNew = !!(lr && !h && lr.at !== lastResultAt) && !initial;
    if (lr && resultSeen.at !== lr.at) resultSeen = { at: lr.at, t: resultIsNew ? performance.now() : -1e9 };
    const rEl = lr && !h ? Math.min(1e6, performance.now() - resultSeen.t) : 1e6; // ms desde que apareció el resultado
    area.style.setProperty('--rd', `${-Math.round(rEl)}ms`);
    const winSeats = new Set(lr && !h ? lr.winners.map((w) => w.seat) : []);
    const bestCards = new Set();
    if (lr && !h) for (const s of lr.showdown) if (winSeats.has(s.seat)) (s.bestCards || []).forEach((c) => bestCards.add(c));
    if (newHand && lastHandNo != null) ghostOut(area, main, fx);

    let html = '';
    let feltInner = '';
    let bubbleHtml = '';

    // ---- cartas comunitarias y bote
    const board = h ? h.board : lr ? lr.board : [];
    const myCore = h && h.myHand ? h.myHand.core : [];
    const cardCls = (c) => (bestCards.size && !bestCards.has(c) ? 'dim' : bestCards.has(c) ? 'win' : myCore.includes(c) ? 'core' : '');
    const nowT = performance.now();
    const boardKey = h ? h.number : lr ? lr.handNumber : null;
    if (boardAnim.key !== boardKey) boardAnim = { key: boardKey, t: [] };
    const animating = (i) => i >= boardFrom || (boardAnim.t[i] && nowT < boardAnim.t[i].t0 + boardAnim.t[i].flipAt + 420);
    const flip = (i) => (animating(i) ? ` flip-in down pre" data-deal="${i}` : '');
    const potTotal = h ? h.totalPot : lr ? lr.pots.reduce((a, p) => a + p.amount, 0) : 0;
    if (h && h.runout && runoutSeen.n !== h.number) runoutSeen = { n: h.number, t: initial ? -1e9 : nowT };
    const allinLine = h && h.runout ? `<div class="status-line allin-line" style="animation-delay:${-Math.round(Math.min(1e6, nowT - runoutSeen.t))}ms">🔥 All-in · se dan vuelta las cartas que faltan</div>` : '';
    const resultHtml = () => {
      const enter = rEl < 950 ? 'enter' : '';
      let x = `<div class="result-banner ${enter}">${resultText(lr)}</div>`;
      if (lr.bonus72 && lr.bonus72.length) x += lr.bonus72.map((b) => `<div class="bonus-banner ${enter}">🎉 ${esc(b.username)} se lleva ${bs(b.amount)} por ganar con 7 y 2</div>`).join('');
      if (lr.shown && lr.shown.length) x += `<div class="status-line">👁 ${lr.shown.map((s) => `${esc(s.username)} mostró ${miniCards(s.cards)}`).join(' · ')}</div>`;
      if (lr.pots.length > 1) x += `<div class="pots">${lr.pots.map((p, i) => `<span class="pot">${i === 0 ? 'Principal' : `Secundario ${i}`}: ${fmt(p.amount)} → ${p.winners.map((w) => esc(w.username)).join(', ')}</span>`).join('')}</div>`;
      const tEnd = st.tournament && st.tournament.finishing;
      x += `<div class="status-line next-line">${tEnd ? `🏆 ¡${esc(lr.winners[0] ? lr.winners[0].username : '')} ganó el torneo!` : st.gameStarted ? 'La próxima mano empieza en unos segundos…' : ''}</div>`;
      return x;
    };
    const waitingText = () => {
      const seated = st.seats.filter(Boolean).length;
      const ready = st.seats.filter((s) => s && s.ready).length;
      return st.gameStarted ? (st.tournament && st.tournament.paused ? 'Torneo en pausa' : 'Esperando la próxima mano…')
        : `Esperando para empezar · ${seated} sentados · ${ready} listos`;
    };

    if (mode === 'tzh') {
      // cartas reales encima de las cajas dibujadas en el tapiz
      for (let i = 0; i < 5; i++) {
        if (board[i]) feltInner += `<div class="tz-slot" style="left:${TZ_CARDS_X[i]}%;top:${TZ_CARDS_Y}%">${cardHtml(board[i], cardCls(board[i]) + flip(i))}</div>`;
      }
      const side = h && h.pots.length > 1 ? `<span class="tz-side">${h.pots.slice(1).map((p, i) => `lateral ${i + 1}: ${fmt(p.amount)}`).join(' · ')}</span>` : '';
      feltInner += `<div class="tz-pot"><span>POT</span>${potTotal ? `<b>${fmt(potTotal)}</b>` : ''}${side}</div>`;
      if (h && h.runout) feltInner += `<div class="tz-msg">${allinLine}</div>`;
      if (!h) feltInner += `<div class="tz-msg">${lr ? resultHtml() : `<div class="status-line">${waitingText()}</div>`}</div>`;
    } else {
      let center = '<div class="board">';
      for (let i = 0; i < 5; i++) center += board[i] ? cardHtml(board[i], cardCls(board[i]) + flip(i)) : '<div class="slot"></div>';
      center += '</div>';
      if (h) {
        const side = h.pots.length > 1 ? h.pots.map((p, i) => `<span class="pot">${i === 0 ? 'Principal' : `Secundario ${i}`}: ${fmt(p.amount)}</span>`).join('') : '';
        center += `<div class="pots"><span class="pot"><span class="chip-ico">●</span> Bote: ${fmt(h.totalPot)}</span></div>`;
        if (side) center += `<div class="pots">${side}</div>`;
        center += h.runout ? allinLine
          : `<div class="status-line">Mano #${h.number}<span class="street-lbl"> · ${({ preflop: 'Preflop', flop: 'Flop', turn: 'Turn', river: 'River' })[h.street]}</span></div>`;
      } else if (lr) {
        center += resultHtml();
      } else {
        center += `<div class="status-line">${waitingText()}</div>`;
      }
      // en el tapiz vertical las cartas quedan siempre a la misma altura y lo demás crece hacia abajo
      const cTop = mode === 'tzv' ? ` style="top:${fp({ x: 50, y: 39 }).y.toFixed(2)}%"` : '';
      html += `<div class="center${h ? ' in-hand' : ''}"${cTop}>${center}</div>`;
    }
    html = (mode === 'normal' ? '<div class="felt"></div>' : `<div class="felt tzfelt ${mode}">${feltInner}</div>`) + html;
    html += `<div class="dealer-fig" style="left:${P.dealer.x}%;top:${P.dealer.y}%" aria-label="Crupier">
      ${avatarSvg(DEALER)}${handsHtml(DEALER, '', dealing ? 'dealing' : '')}<div class="dealer-tag">Crupier</div></div>`;

    // ---- pozo de fichas tiradas
    const handKey = h ? h.number : lr ? lr.handNumber : null;
    if (handKey !== pileHand) { pileHand = handKey; pileColors = []; pileDrawn = 0; lastCollected = 0; }
    const collected = h ? h.pots.reduce((a, p) => a + p.amount, 0) : lr ? potTotal : 0;
    let collectedNow = false;
    if (handKey != null && collected > lastCollected) {
      pileColors = pileColors.concat(chipColors(collected - lastCollected, 14, pileColors.length + 7)).slice(0, 34);
      lastCollected = collected;
      collectedNow = true;
    }
    if (initial) { pileDrawn = pileColors.length; collectedNow = false; }
    const showPile = handKey != null && pileColors.length && !(lr && !h && pileFadeFor === lr.at && rEl >= 1450);
    if (showPile) {
      const R = rng(handKey * 7919 + 13);
      const chips = pileColors.map((c, i) => {
        const ang = R() * Math.PI * 2;
        const dist = (R() * 0.7 + 0.3) * (6 + Math.sqrt(i) * 6.5);
        const x = Math.cos(ang) * dist * 1.5;
        const y = Math.sin(ang) * dist * 0.75;
        const isNew = i >= pileDrawn;
        return chipI(c, `left:${x.toFixed(1)}px;top:${y.toFixed(1)}px;--rot:${Math.round(R() * 360)}deg;animation-delay:${isNew ? 380 + (i - pileDrawn) * 45 : 0}ms`, isNew ? 'drop' : '');
      }).join('');
      html += `<div class="pile ${lr && !h ? 'to-winner' : ''}" style="left:${P.pile.x}%;top:${P.pile.y}%">${chips}</div>`;
    }

    // ---- asientos
    if (handKey !== shownHand) { shownHand = handKey; shownSeats = new Map(); }
    if (newHand && h) dealStart = { hand: h.number, t0: nowT };
    const dealEl = h && dealStart.hand === h.number ? nowT - dealStart.t0 : Infinity;
    const dealTotal = h ? (2 * h.dealOrder.length) * DEAL_GAP + DEAL_DUR + 400 : 0;
    const nowShown = new Set();
    const dealer = st.dealerSeat;
    const now = Date.now() + clockOffset;
    const curBets = new Map();
    let massageNext = Infinity;
    for (let i = 0; i < n; i++) {
      const p = seatPos(i, n, st.mySeat);
      const s = st.seats[i];
      if (!s) {
        const canSit = st.mySeat == null && st.table.status === 'open' && !(st.tournament && st.tournament.status !== 'registro');
        html += `<div class="empty-seat" style="left:${p.x}%;top:${p.y}%">${canSit ? `<button class="btn small" data-sit="${i}">Sentarse</button>` : '<span class="lbl">Libre</span>'}</div>`;
        continue;
      }
      const isTurn = h && h.turnSeat === i;
      const me = i === st.mySeat;
      const cls = ['seat', isTurn ? 'turn' : '', me ? 'me' : '', s.folded ? 'folded' : '', h && s.allIn && !s.folded ? 'allin' : '', winSeats.has(i) && rEl < 4100 ? 'winner' : ''].join(' ');
      let inner = '';
      if (s.cards && (!me || !h || s.hasCards)) inner = s.cards.map((c) => cardHtml(c, bestCards.has(c) ? 'win' : '')).join('');
      else if (s.hasCards) inner = `${cardHtml(null)}${cardHtml(null)}`;
      const anim = pendingAnims.get(i);
      const animCls = anim === 'check' ? 'knock' : (anim === 'bet' || anim === 'raise' || anim === 'call' || anim === 'allin') ? 'push' : '';
      // si se redibuja en medio del reparto o de dar vuelta cartas, la animación sigue donde iba (no salta)
      const dealOrder = h && dealEl < dealTotal ? h.dealOrder.indexOf(i) : -1;
      const shownAt = shownSeats.get(i);
      if (dealOrder >= 0 && inner) {
        const cards = s.cards && (!me || s.hasCards) ? s.cards.map((c) => cardHtml(c)) : [cardHtml(null), cardHtml(null)];
        inner = cards.map((c, r) => `<div class="deal-in" style="animation-delay:${Math.round((r * h.dealOrder.length + dealOrder) * DEAL_GAP + DEAL_DUR - 40 - dealEl)}ms">${c}</div>`).join('');
      } else if (inner && s.cards && !me && handKey != null && (shownAt == null ? !initial : nowT - shownAt < 520)) {
        inner = `<div class="flip-up" style="animation-delay:${shownAt == null ? 0 : -Math.round(nowT - shownAt)}ms">${inner}</div>`; // se dan vuelta las cartas (all-in o showdown)
      }
      if (s.cards && !me) nowShown.add(i);
      // masaje (/masaje nombre): unas manos en los hombros; sigue donde iba aunque se redibuje
      const mLeft = s.massage ? s.massage.until - now : 0;
      if (mLeft > 0) massageNext = Math.min(massageNext, mLeft);
      const av = avatarSvg(s.avatar, { title: s.username });
      // --md: cuánto lleva el masaje; --kd: fase del amasado (así no se reinicia cuando se redibuja la mesa)
      const massaged = mLeft > 0 ? `<div class="av-wrap" style="--md:${Math.round(mLeft - MASSAGE_MS)}ms;--kd:${-(now % 1200)}ms" title="Masaje de parte de ${esc(s.massage.from)}">${MASSAGE_ARMS}${av}${MASSAGE_HANDS}<span class="massage-ah">😌</span></div>` : '';
      const figure = `<div class="figure${mLeft > 0 ? ' massaged' : ''}">${mLeft > 0 ? massaged : av}${handsHtml(s.avatar, inner, animCls)}</div>`;
      let marks = '';
      if (dealer === i) marks += '<span class="mk d" title="Dealer">D</span>';
      if (h && h.sbSeat === i) marks += '<span class="mk sb" title="Small blind">SB</span>';
      if (h && h.bbSeat === i) marks += '<span class="mk bb" title="Big blind">BB</span>';
      let sub = lastActionText(s.lastAction);
      let subCls = '';
      if (s.waiting) sub = 'Espera la próxima mano';
      else if (!h && winSeats.has(i)) { const w = lr.winners.find((x) => x.seat === i); sub = `Ganó ${fmt(w.amount)}`; subCls = 'hl'; }
      else if (!h && !st.gameStarted) sub = s.ready ? '✓ Listo' : 'No está listo';
      else if (!h && s.stack === 0) sub = st.tournament ? 'Sin fichas' : 'Sin Bs';
      if (s.deciding) { sub = '💵 ¿Recompra?'; subCls = 'hl'; }
      if (s.leaving) sub = 'Se va al terminar la mano';
      let timer = '';
      if (isTurn && h.deadline) {
        const total = st.table.turnSeconds * 1000;
        const left = Math.max(0, h.deadline - now);
        timer = `<div class="timer ${left < 5000 ? 'low' : ''}" data-deadline="${h.deadline}" data-total="${total}"><i style="width:${(left / total) * 100}%"></i></div><div class="timer-num" data-deadline-num="${h.deadline}">${Math.ceil(left / 1000)} s</div>`;
      }
      const bub = bubbles.get(i);
      const bubOn = !!(bub && bub.until > Date.now());
      const bubCls = p.y < 34 && Math.abs(p.x - 50) < 12 ? ' side' : `${p.y < 34 ? ' below' : ''}${p.x < 24 ? ' to-right' : p.x > 76 ? ' to-left' : ''}`;
      // el globo va en su propia capa, por encima de todos los jugadores
      // el globo sigue su animación (aparece, se queda, se desvanece) aunque la mesa se redibuje
      if (bubOn) bubbleHtml += `<div class="bubble-anchor${bubCls}" data-seat="${i}" style="left:${p.x}%;top:${p.y}%;--bd:${-(Date.now() - (bub.at || Date.now()))}ms"><div class="bubble${bubCls}">${esc(bub.text)}</div></div>`;
      const tdel = isTurn ? `;--td:${-Math.min(2000, Math.round(nowT - turnSeenAt(h.turnId)))}ms` : '';
      html += `<div class="${cls}" data-seat="${i}" style="left:${p.x}%;top:${p.y}%${tdel}">
        ${figure}
        <div class="seat-box">
          <div class="markers">${marks}</div>
          <div class="name" title="${esc(s.username)} · ${esc(s.code)}">${esc(s.username)}${me ? ' (vos)' : ''}</div>
          <div class="stack">${fmt(s.stack)}</div>
          <div class="last ${subCls}">${esc(sub)}</div>
          ${!s.connected ? '<div class="offline">⚠ desconectado</div>' : ''}
          ${s.pendingRebuy ? `<div class="offline" style="color:#b6f0cd">+${fmt(s.pendingRebuy)} al terminar la mano</div>` : ''}
          ${timer}
        </div>
      </div>`;
      if (h && s.bet > 0) {
        curBets.set(i, s.bet);
        const bp = betPos(p);
        const changed = !initial && (prevHandKey !== handKey || prevBets.get(i) !== s.bet);
        html += `<div class="bet ${changed ? 'bet-in' : ''}" data-seat="${i}" style="left:${bp.x}%;top:${bp.y}%">${betStack(s.bet)}<span class="bamt">${fmt(s.bet)}</span></div>`;
      }
    }
    main.innerHTML = html + bubbleHtml;
    // cuando termina un masaje se redibuja para sacar las manos
    clearTimeout(massageTimer);
    if (massageNext < Infinity) massageTimer = setTimeout(() => drawTable(), massageNext + 80);
    resolveLayout(area, main, mode, P, !!h, handKey);
    nowShown.forEach((x) => { if (!shownSeats.has(x)) shownSeats.set(x, nowT); });
    // cartas comunitarias nuevas: del crupier al paño, boca abajo, y se dan vuelta
    const fresh = [...main.querySelectorAll('.card.flip-in[data-deal]')];
    const flop = boardNow - boardFrom >= 3;
    let dealtNew = false;
    fresh.forEach((el) => {
      const i = Number(el.dataset.deal);
      let a = i >= boardFrom ? null : boardAnim.t[i];
      if (!a) {
        // carta nueva: de a una, y en el flop las tres seguidas
        const k = i - boardFrom;
        a = { t0: nowT, fly: k * 150, flipAt: flop ? 2 * 150 + 460 + 140 + k * 200 : 460 + 160 };
        boardAnim.t[i] = a;
        dealtNew = true;
      }
      // si se redibujó en medio del reparto, la animación sigue desde donde iba
      const el0 = nowT - a.t0;
      dealBoardCard(el, P.dealer, a.fly - el0, a.flipAt - el0);
    });
    if (dealtNew) setTimeout(() => sounds.play('deal'), 120);
    main.querySelectorAll('[data-sit]').forEach((b) => b.addEventListener('click', () => sitModal(Number(b.dataset.sit))));

    // ---- animaciones (en la capa fx, que no se borra al redibujar)
    if (newHand && h) {
      h.dealOrder.forEach((seat, k) => {
        const p = seatPos(seat, n0, st.mySeat);
        for (let r = 0; r < 2; r++) dealCard(fx, P.dealer, { x: p.x + (r ? 1.2 : -1.2), y: p.y - 5 }, (r * h.dealOrder.length + k) * DEAL_GAP, DEAL_DUR);
      });
    }
    for (const [seat, type] of pendingAnims) {
      const p = seatPos(seat, n0, st.mySeat);
      if (type === 'fold') {
        fly(fx, p, { x: P.dealer.x - 0.6, y: P.dealer.y + 2 }, 'fly-card muck', 0, 420, 160);
        fly(fx, p, { x: P.dealer.x + 0.6, y: P.dealer.y + 2.4 }, 'fly-card muck', 70, 420, 220);
      } else if (type !== 'check' && h) {
        const added = (curBets.get(seat) || 0) - (prevHandKey === handKey ? (prevBets.get(seat) || 0) : 0);
        const cols = chipColors(Math.max(added, 1), 5);
        flyChips(fx, { x: p.x, y: p.y + 2 }, betPos(p), cols.length ? cols : ['white'], { spread: 0.6 });
      }
    }
    pendingAnims.clear();
    // fin de la ronda: las apuestas se juntan en el pozo
    if (collectedNow && prevHandKey === handKey) {
      for (const [seat, amount] of prevBets) {
        if ((curBets.get(seat) || 0) >= amount) continue;
        const bp = betPos(seatPos(seat, n0, st.mySeat));
        flyChips(fx, bp, P.pile, chipColors(amount, 4), { spread: 2.5 });
      }
    }
    // el pozo va al ganador
    if (resultIsNew) {
      pileFadeFor = lr.at;
      const cols = pileColors.length ? pileColors : chipColors(potTotal, 12);
      lr.winners.forEach((w, wi) => {
        const p = seatPos(w.seat, n0, st.mySeat);
        const share = cols.filter((_, i) => i % lr.winners.length === wi).slice(0, 10);
        flyChips(fx, P.pile, { x: p.x, y: p.y + 3 }, share.length ? share : ['red'], { delay: 900, spread: 1.4 });
      });
    }
    pileDrawn = showPile ? pileColors.length : pileDrawn;
    prevBets = curBets;
    prevHandKey = handKey;
    lastResultAt = lr ? lr.at : lastResultAt;
    if (hand0) { lastHandNo = hand0.number; lastBoardLen = boardNow; }
  }

  // ---------- chat
  function renderQuick(list) {
    const box = document.getElementById('chat-quick');
    if (!box) return;
    box.innerHTML = list.map((t, i) => `<button type="button" class="btn small" data-quick="${i}">${esc(t)}</button>`).join('');
    box.querySelectorAll('[data-quick]').forEach((b) => b.addEventListener('click', () => sendChat({ quick: Number(b.dataset.quick) })));
  }

  let chatSending = false;
  async function sendChat(payload) {
    if (chatSending) return false; // doble toque en "Enviar": se manda una sola vez
    chatSending = true;
    const btn = document.querySelector('#chat-form button');
    if (btn) btn.disabled = true;
    let r;
    try { r = await call('table:chat', payload); } finally { chatSending = false; if (btn) btn.disabled = false; }
    if (!r.ok) { toast(r.error, 'err'); return false; }
    // en el celular el chat tapa la mesa: se cierra para que veas tu mensaje en el globo.
    // Justo debajo están los botones de la mano: por un momento no se aceptan toques,
    // así un segundo toque en "Enviar" no termina en All-in o Retirarse.
    if (window.innerWidth < 700 && st && st.mySeat != null) {
      tapShield(750);
      const inp = document.getElementById('chat-input');
      if (inp && document.activeElement === inp) inp.blur();
      setChatOpen(false);
    }
    return true;
  }

  function addChat(m, fromHistory) {
    if (chatIds.has(m.id)) return;
    chatIds.add(m.id);
    const list = document.getElementById('chat-list');
    if (!list) return;
    const empty = list.querySelector('.chat-empty');
    if (empty) empty.remove();
    const mine = state.user && m.userId === state.user.id;
    const el = document.createElement('div');
    el.className = `chat-msg ${mine ? 'mine' : ''} ${m.quick ? 'quick' : ''} ${m.system ? 'system' : ''}`;
    el.innerHTML = `<span class="who">${esc(m.username)}</span> <span class="when">${fmtTime(new Date(m.at).toISOString()).slice(0, 5)}</span><div class="txt">${esc(m.text)}</div>`;
    list.appendChild(el);
    while (list.children.length > 80) list.firstElementChild.remove();
    list.scrollTop = list.scrollHeight;
    if (fromHistory) return;
    if (m.seat != null) {
      bubbles.set(m.seat, { text: m.text, at: Date.now(), until: Date.now() + 4500 });
      drawTable();
      clearTimeout(bubbleTimer);
      bubbleTimer = setTimeout(() => drawTable(), 4600);
    }
    if (!mine) {
      sounds.play('chat');
      if (!chatOpen) {
        unread++; updateBadge();
        // quien no está sentado (mirando o eliminado) no tiene globo: se muestra un aviso arriba
        if (m.seat == null && !m.system) toast(`💬 ${m.username}: ${m.text}`);
      }
    }
  }

  function updateBadge() {
    const b = document.getElementById('chat-badge');
    if (!b) return;
    b.textContent = unread > 9 ? '9+' : String(unread);
    b.classList.toggle('hidden', unread === 0);
  }

  let chatAnimTimer = 0;
  function setChatOpen(open) {
    chatOpen = open;
    // entra y sale deslizándose en vez de aparecer de golpe
    const drawer = document.getElementById('chat');
    clearTimeout(chatAnimTimer);
    drawer.classList.remove('opening', 'closing');
    if (open) {
      drawer.classList.remove('hidden');
      void drawer.offsetWidth;
      drawer.classList.add('opening');
    } else if (!drawer.classList.contains('hidden')) {
      drawer.classList.add('closing');
      chatAnimTimer = setTimeout(() => { drawer.classList.add('hidden'); drawer.classList.remove('closing'); }, 210);
    }
    document.querySelector('.table-page').classList.toggle('chat-open', open);
    if (open) {
      unread = 0; updateBadge();
      const list = document.getElementById('chat-list');
      list.scrollTop = list.scrollHeight;
      if (!window.matchMedia('(max-width: 700px)').matches) document.getElementById('chat-input').focus();
    }
  }
  document.getElementById('t-chat').addEventListener('click', () => setChatOpen(!chatOpen));
  document.getElementById('chat-close').addEventListener('click', () => setChatOpen(false));
  // tocar "Enviar" no le saca el foco al texto: en el celular el teclado no se cierra a mitad del toque
  // (eso movía la pantalla y el toque caía en otro botón)
  const chatSendBtn = document.querySelector('#chat-form button');
  chatSendBtn.addEventListener('mousedown', (e) => e.preventDefault());
  chatSendBtn.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse') e.preventDefault(); });
  document.getElementById('chat-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = document.getElementById('chat-input');
    const text = inp.value.trim();
    if (!text) return;
    if (await sendChat({ text })) inp.value = '';
  });

  document.querySelectorAll('[data-ctab]').forEach((b) => b.addEventListener('click', () => {
    const manual = b.dataset.ctab === 'manual';
    document.querySelectorAll('[data-ctab]').forEach((x) => x.classList.toggle('active', x === b));
    document.getElementById('chat').classList.toggle('show-manual', manual);
    const man = document.getElementById('chat-manual');
    man.classList.toggle('hidden', !manual);
    if (manual) { man.innerHTML = manualHtml(st); man.scrollTop = 0; }
  }));

  document.getElementById('vote-start').addEventListener('click', async () => {
    const sel = document.getElementById('vote-target');
    const name = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].textContent : '';
    if (!sel.value) return;
    const ok = await confirmDialog('¿Crear votación?', `Se va a votar si ${name} es expulsado de la mesa. Si se expulsa, se va con sus Bs y puede volver a entrar cuando quiera.`, 'Crear votación');
    if (!ok) return;
    const r = await call('table:vote-start', { seat: Number(sel.value) });
    if (!r.ok) toast(r.error, 'err');
  });

  function tickTimers() {
    tickVote();
    tickLevel();
    const now = Date.now() + clockOffset;
    document.querySelectorAll('.timer[data-deadline]').forEach((el) => {
      const left = Math.max(0, Number(el.dataset.deadline) - now);
      const total = Number(el.dataset.total);
      el.firstElementChild.style.width = `${(left / total) * 100}%`;
      el.classList.toggle('low', left < 5000);
    });
    document.querySelectorAll('[data-deadline-num]').forEach((el) => {
      el.textContent = `${Math.ceil(Math.max(0, Number(el.dataset.deadlineNum) - now) / 1000)} s`;
    });
  }
  timerInt = setInterval(tickTimers, 250);
  // Mantiene despierto el servidor gratuito mientras alguien está en la mesa.
  const keepAlive = setInterval(() => { fetch('/healthz', { cache: 'no-store' }).catch(() => {}); }, 4 * 60 * 1000);

  // ---------- panel inferior
  function drawPanel() {
    const panel = document.getElementById('panel');
    if (!panel || !st) return;
    const h = st.hand;
    const me = st.mySeat != null ? st.seats[st.mySeat] : null;
    const L = h && me && h.turnSeat === st.mySeat ? h.legal : null;
    const key = JSON.stringify([st.mySeat, h && h.number, h && h.turnId, !!L, me && me.cards, me && me.stack, me && me.ready,
      st.gameStarted, st.canStart, me && me.pendingRebuy, st.table.status, h && h.turnSeat, me && me.leaving, me && me.folded, st.canShowCards,
      h && h.myHand && h.myHand.name, h && h.board.length, !h && st.lastResult && st.lastResult.at,
      st.tournament && st.tournament.rebuy && [st.tournament.rebuy.can, st.tournament.rebuy.pending, st.tournament.rebuy.bustLeftMs != null]]);
    if (allinAsk && (!L || h.turnId !== allinAsk.turnId)) allinAsk.close();
    if (key === actionKey) return;
    actionKey = key;
    panel.style.minHeight = ''; panel.classList.remove('reserved', 'turn-in');

    if (st.table.status !== 'open' && st.tournament) {
      panel.innerHTML = '<div class="row"><b>El torneo terminó.</b><span class="spacer"></span><button class="btn" id="p-acc">Ver resultado</button><a class="btn primary" href="/historial" data-link>Ver historial</a></div>';
      document.getElementById('p-acc').addEventListener('click', showAccounts);
      return;
    }
    if (st.table.status !== 'open') {
      panel.innerHTML = '<div class="row"><b>La mesa está cerrada.</b><span class="spacer"></span><a class="btn primary" href="/historial" data-link>Ver historial</a></div>';
      return;
    }
    // En el celular el cartel del ganador va acá abajo (en la mesa no entra sin tapar a nadie)
    const lr0 = !h && st.lastResult;
    const pResult = lr0 ? `<div class="p-result">${resultText(lr0)}${(lr0.bonus72 || []).map((b) => `<div>🎉 ${esc(b.username)} se lleva ${bs(b.amount)} por ganar con 7 y 2</div>`).join('')}</div>` : '';
    if (!me) {
      const free = st.seats.some((s) => !s) && !(st.tournament && st.tournament.status !== 'registro');
      const tOn = st.tournament && st.tournament.status !== 'registro';
      panel.innerHTML = `${pResult}<div class="row"><span class="muted">${tOn ? (st.tournament.myPlace ? `Quedaste ${place(st.tournament.myPlace)}. Estás mirando el torneo.` : 'Estás mirando el torneo.') : 'Estás mirando la mesa.'}</span><span class="spacer"></span>
        ${free ? '<button class="btn primary" id="p-sit">Sentarme</button>' : tOn ? '' : '<span class="muted">La mesa está completa.</span>'}</div>`;
      const b = document.getElementById('p-sit');
      b && b.addEventListener('click', () => sitModal(null));
      return;
    }

    const rb = st.tournament && st.tournament.rebuy;
    if (rb && rb.bustLeftMs != null) {
      // se quedó sin fichas en el período de recompras: decide
      const tt = st.tournament;
      panel.innerHTML = `<div class="bust-box">
        <div><div class="bust-title">😬 Te quedaste sin fichas</div>
          <div class="muted small">Recomprá y seguís con ${num(tt.startingChips)} fichas (va al pozo), u observá el torneo. Elegí en <b data-ends-local="${Date.now() + rb.bustLeftMs}">${mmss(rb.bustLeftMs)}</b>.</div></div>
        <div class="actions"><button class="btn primary" id="p-trebuy">💵 Recomprar · ${bs(tt.entry)}</button><button class="btn" id="p-tdecline">👀 Observar</button></div>
      </div>`;
      panel.classList.remove('my-turn');
      reservePanel(panel, me);
      bindPanel(null);
      return;
    }
    const core = h && h.myHand ? h.myHand.core : [];
    const myCards = me.cards ? me.cards.map((c) => cardHtml(c, core.includes(c) ? 'core' : '')).join('') : '';
    let info = `<div class="big">${fmt(me.stack)}</div>`;
    if (h && h.myHand) info += `<div class="my-hand-pill" aria-live="polite">🃏 Tenés: <b>${esc(h.myHand.name)}</b></div>`;
    if (h && me.waiting) info += '<div class="muted small">Vas a recibir cartas en la próxima mano.</div>';
    else if (h && me.folded) info += '<div class="muted small">Te retiraste de esta mano.</div>';
    else if (h && h.runout) info += '<div class="muted small">🔥 All-in: se dan vuelta las cartas que faltan…</div>';
    else if (h && !L) {
      const ts = st.seats[h.turnSeat];
      info += `<div class="muted small">Turno de ${esc(ts ? ts.username : '—')}…</div>`;
    }
    if (st.canShowCards) info += '<button class="btn small blue show-btn" id="p-show">👁 Mostrar mis cartas</button>';
    let html = `${pResult}<div class="my-row"><div class="my-cards">${myCards}</div><div class="my-info">${info}</div>
      <div class="row">${extraButtons(me)}</div></div>`;

    if (L) {
      html += turnHtml(L, h);
    } else if (!st.gameStarted) {
      html += `<div class="actions">
        <button class="btn ${me.ready ? '' : 'green'}" id="p-ready">${me.ready ? 'Ya no estoy listo' : 'Estoy listo'}</button>
        ${st.canStart ? `<button class="btn primary" id="p-start">${st.tournament ? 'Iniciar torneo' : 'Iniciar partida'}</button>` : ''}
      </div>
      <div class="facts">${st.isOwner ? `Podés iniciar ${st.tournament ? 'el torneo' : 'la partida'} cuando haya al menos dos jugadores listos.${st.tournament ? ' Al empezar se cierra la inscripción.' : ''}` : `Esperando que ${esc(st.table.ownerName)} inicie ${st.tournament ? 'el torneo' : 'la partida'}.`}
        Invitá amigos con el botón 🔗.</div>`;
    }
    panel.innerHTML = html;
    const wasTurn = panel.classList.contains('my-turn');
    panel.classList.toggle('my-turn', !!L);
    // los botones de tu turno aparecen con un fundido corto (solo cuando empieza el turno)
    if (L && !wasTurn) {
      panel.classList.add('turn-in');
      clearTimeout(turnInTimer);
      turnInTimer = setTimeout(() => panel.classList.remove('turn-in'), 450);
    } else if (!L) panel.classList.remove('turn-in');
    reservePanel(panel, me);
    bindPanel(L);
  }

  /** Lo que aparece cuando te toca: importes, atajos y botones. */
  function turnHtml(L, h) {
    let out = '';
    const aggressive = L.canBet || L.canRaise;
    out += `<div class="facts">${L.toCall > 0 ? `Para igualar: <b>${fmt(L.callAmount)}</b>${L.callAmount < L.toCall ? ' (all-in)' : ''}` : 'No hay apuesta para igualar'}
      ${aggressive ? `<span class="facts-more"> · ${L.canBet ? 'Apuesta mínima' : 'Subida mínima a'}: <b>${fmt(L.minTo)}</b> · Máximo: <b>${fmt(L.maxTo)}</b></span>` : ''}</div>`;
    if (aggressive && L.maxTo > L.minTo) {
      const pot = h.totalPot;
      const potRaise = Math.min(L.maxTo, Math.max(L.minTo, L.currentBet + L.toCall + pot));
      const half = Math.min(L.maxTo, Math.max(L.minTo, L.currentBet + Math.floor((pot + L.toCall) / 2)));
      out += `<div class="sizer"><input type="range" id="amt-range" min="${L.minTo}" max="${L.maxTo}" step="1" value="${L.minTo}" aria-label="Importe">
        <input type="number" id="amt" inputmode="numeric" min="${L.minTo}" max="${L.maxTo}" value="${L.minTo}" aria-label="Importe exacto"></div>
        <div class="quick"><button class="btn" data-q="${L.minTo}">Mínimo</button><button class="btn" data-q="${half}">½ bote</button><button class="btn" data-q="${potRaise}">Bote</button></div>`;
    }
    out += '<div class="actions">';
    out += '<button class="btn red" data-act="fold">Retirarse</button>';
    if (L.canCheck) out += '<button class="btn" data-act="check">Pasar</button>';
    if (L.canCall) out += `<button class="btn blue" data-act="call">${L.callAmount >= L.stack ? 'Igualar all-in' : 'Igualar'} ${fmt(L.callAmount)}</button>`;
    if (aggressive && L.maxTo > L.minTo) out += `<button class="btn green" data-act="${L.canBet ? 'bet' : 'raise'}" id="agg-btn">${L.canBet ? 'Apostar' : 'Subir a'} ${fmt(L.minTo)}</button>`;
    if (L.canAllIn && !(L.canCall && L.callAmount >= L.stack)) out += `<button class="btn primary" data-act="allin">All-in ${fmt(L.stack + L.bet)}</button>`;
    out += '</div>';
    return out;
  }

  // El panel de abajo guarda el alto que tiene cuando te toca, así la mesa no se agranda y
  // se achica en cada turno (en la compu y en el celular vertical; en horizontal va al costado).
  let turnPanelH = 0; let turnPanelFor = ''; let turnInTimer = 0;
  function reservePanel(panel, me) {
    const sizeKey = `${window.innerWidth}x${window.innerHeight}`;
    if (sizeKey !== turnPanelFor) { turnPanelFor = sizeKey; turnPanelH = 0; }
    panel.style.minHeight = '';
    panel.classList.remove('reserved');
    const bottom = panel.offsetWidth > window.innerWidth * 0.6;
    const playing = !!(me && st.gameStarted && st.table.status === 'open');
    if (!bottom || !playing) return;
    if (!turnPanelH) turnPanelH = measureTurnPanel(panel, me);
    turnPanelH = Math.max(turnPanelH, panel.offsetHeight);
    const hh = Math.min(turnPanelH, Math.round(window.innerHeight * 0.58));
    // en pantallas chicas se reserva solo lo que deja a la mesa con lugar de sobra
    const stage = document.querySelector('.table-stage');
    const room = stage ? stage.offsetHeight - Math.max(340, Math.round(window.innerHeight * 0.5)) : 0;
    const extra = Math.min(hh - panel.offsetHeight, room);
    if (extra > 8) { panel.style.minHeight = `${panel.offsetHeight + extra}px`; panel.classList.add('reserved'); }
  }
  /** Mide (sin mostrarlo) cómo queda el panel de tu turno con todos sus controles. */
  function measureTurnPanel(panel, me) {
    // el caso más largo: hay que igualar, se puede subir, textos con importes grandes
    const big = Math.max(888888, me.stack * 10);
    const fakeL = { canBet: false, canRaise: true, canCall: true, canCheck: false, canAllIn: true, toCall: Math.round(big / 10), callAmount: Math.round(big / 10), stack: big, bet: 0, minTo: Math.round(big / 5), maxTo: big, currentBet: Math.round(big / 10) };
    const cards = `<div class="my-cards">${cardHtml('As', '')}${cardHtml('Kd', '')}</div>`;
    const pill = '<div class="my-hand-pill">🃏 Tenés: <b>Doble pareja de Dieces y Cuatros</b></div>';
    const measure = (cls, html) => {
      const ghost = document.createElement('div');
      ghost.className = `${panel.className.replace(/\b(my-turn|reserved|turn-in)\b/g, '')} ${cls}`;
      ghost.style.cssText = `position:fixed;left:0;top:0;width:${panel.offsetWidth}px;visibility:hidden;pointer-events:none;min-height:0;height:auto`;
      ghost.setAttribute('aria-hidden', 'true');
      ghost.innerHTML = html;
      ghost.querySelectorAll('[id]').forEach((x) => x.removeAttribute('id'));
      panel.parentElement.appendChild(ghost);
      const hgt = ghost.offsetHeight;
      ghost.remove();
      return hgt;
    };
    // tu turno con todos los controles, y el momento entre manos (resultado + "Mostrar mis cartas")
    const turn = measure('my-turn', `<div class="my-row">${cards}<div class="my-info"><div class="big">${fmt(me.stack)}</div>${pill}</div>
      <div class="row">${extraButtons(me)}</div></div>${turnHtml(fakeL, { totalPot: Math.round(big / 3) })}`);
    const between = measure('', `<div class="p-result">🏆 Jugador gana ${fmt(big)} con Doble pareja de Dieces y Cuatros</div>
      <div class="my-row">${cards}<div class="my-info"><div class="big">${fmt(me.stack)}</div>${pill}<div class="muted small">Te retiraste de esta mano.</div>
      <button class="btn small blue show-btn">👁 Mostrar mis cartas</button></div><div class="row">${extraButtons(me)}</div></div>`);
    return Math.max(turn, between);
  }

  function extraButtons(me) {
    let b = '';
    if (!st.tournament && st.table.allowRebuy && me.stack + me.pendingRebuy < st.table.maxBuyin) b += '<button class="btn small" id="p-rebuy">Recargar</button>';
    b += '<button class="btn small red" id="p-leave">Abandonar</button>';
    return b;
  }

  function bindPanel(L) {
    const q = (id) => document.getElementById(id);
    q('p-ready') && q('p-ready').addEventListener('click', async () => {
      const me = st.seats[st.mySeat];
      const r = await call('table:ready', { ready: !me.ready });
      if (!r.ok) toast(r.error, 'err');
    });
    q('p-start') && q('p-start').addEventListener('click', async () => {
      const r = await call('table:start');
      if (!r.ok) toast(r.error, 'err');
    });
    q('p-rebuy') && q('p-rebuy').addEventListener('click', rebuyModal);
    q('p-trebuy') && q('p-trebuy').addEventListener('click', async () => {
      const tt = st.tournament;
      const ok = await confirmDialog('Recomprar', `Pagás otra entrada de Bs ${tt.entry} (va al pozo de premios) y recibís ${num(tt.startingChips)} fichas más.`, `Recomprar por Bs ${tt.entry}`, false);
      if (!ok) return;
      const r = await call('table:t-rebuy', { requestId: uid() });
      if (!r.ok) toast(r.error, 'err');
    });
    q('p-tdecline') && q('p-tdecline').addEventListener('click', async () => {
      const ok = await confirmDialog('Observar', 'Quedás eliminado del torneo y seguís mirando la mesa.', 'Observar');
      if (!ok) return;
      const r = await call('table:t-decline');
      if (!r.ok) toast(r.error, 'err');
    });
    q('p-show') && q('p-show').addEventListener('click', async () => {
      const r = await call('table:show');
      if (!r.ok) toast(r.error, 'err');
    });
    q('p-leave') && q('p-leave').addEventListener('click', leaveTable);

    const range = q('amt-range'); const amtIn = q('amt'); const agg = q('agg-btn');
    const setAmt = (v) => {
      v = Math.round(Number(v));
      if (!Number.isFinite(v)) return;
      if (range) range.value = v;
      if (amtIn && Number(amtIn.value) !== v) amtIn.value = v;
      if (agg) {
        const c = Math.min(Math.max(v, L.minTo), L.maxTo);
        agg.textContent = `${L.canBet ? 'Apostar' : 'Subir a'} ${fmt(c)}${c === L.maxTo ? ' (all-in)' : ''}`;
      }
    };
    range && range.addEventListener('input', () => setAmt(range.value));
    amtIn && amtIn.addEventListener('input', () => { if (amtIn.value !== '') setAmt(amtIn.value); });
    document.querySelectorAll('[data-q]').forEach((b) => b.addEventListener('click', () => setAmt(b.dataset.q)));
    document.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', async () => {
      if (sending) return;
      const type = b.dataset.act;
      const payload = { type, turnId: st.hand.turnId, actionId: uid() };
      if (type === 'bet' || type === 'raise') {
        const v = Math.round(Number(amtIn ? amtIn.value : L.minTo));
        if (!Number.isInteger(v) || v < L.minTo || v > L.maxTo) { toast(`Elegí un importe entre ${fmt(L.minTo)} y ${fmt(L.maxTo)}`, 'err'); return; }
        payload.amount = v;
        if (v === L.maxTo) { payload.type = 'allin'; delete payload.amount; }
      }
      // todo lo que pone todas tus fichas (All-in, subir al máximo o igualar con todo) se confirma antes
      if (payload.type === 'allin' || (type === 'call' && L.callAmount >= L.stack)) {
        if (allinAsk) return;
        const ok = await confirmAllIn(L.stack, payload.turnId);
        if (!ok) return;
        if (!st.hand || st.hand.turnId !== payload.turnId || st.hand.turnSeat !== st.mySeat) { toast('Ya no es tu turno', 'err'); return; }
        if (sending) return;
      }
      sending = true;
      document.querySelectorAll('[data-act]').forEach((x) => { x.disabled = true; });
      const r = await call('table:action', payload);
      sending = false;
      if (!r.ok) { toast(r.error, 'err'); actionKey = ''; drawPanel(); }
    }));
  }

  /** "¿Seguro que querés ir all-in?": el botón de confirmar tarda un instante en activarse,
   *  así un doble toque sin querer (o un toque que se escapa del chat) no confirma. */
  function confirmAllIn(stack, turnId) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; allinAsk = null; resolve(v); };
      const close = modal(`<div class="allin-ask"><div class="allin-ico" aria-hidden="true">🔥</div>
        <h2>¿Seguro que querés ir all-in?</h2>
        <p>Vas a poner <b>todas tus fichas (${fmt(stack)})</b> en esta mano.</p>
        <div class="row"><button type="button" class="btn ghost" data-close id="ai-no">Cancelar</button>
        <button type="button" class="btn primary" id="ai-yes" disabled>Sí, all-in</button></div></div>`, (m, cl) => {
        const yes = m.querySelector('#ai-yes');
        setTimeout(() => { if (!done) yes.disabled = false; }, 450);
        yes.addEventListener('click', () => { if (yes.disabled) return; cl(); finish(true); });
        m.querySelector('#ai-no').addEventListener('click', () => finish(false));
        m.parentElement.addEventListener('modal-cancel', () => finish(false));
        m.querySelector('#ai-no').focus();
      }, { cls: 'allin-modal', focus: false });
      allinAsk = { turnId, close: () => { close(); finish(false); } };
    });
  }

  function sitModal(seat) {
    const t = st.table;
    if (t.tournament) {
      if (!st.tournament || st.tournament.status !== 'registro') { toast('El torneo ya empezó: no se puede entrar'); return; }
      confirmDialog('¿Entrar al torneo?', `La entrada es de ${bs(t.tournament.entry)} y recibís ${num(t.tournament.startingChips)} fichas.`, 'Entrar al torneo', false).then(async (ok) => {
        if (!ok) return;
        const r = await call('table:sit', { amount: t.tournament.startingChips, seat, requestId: uid() });
        if (!r.ok) toast(r.error, 'err'); else sounds.play('chips');
      });
      return;
    }
    modal(`<h2>Sentarse a la mesa</h2>
      <form id="smf"><label for="sm-amt">¿Con cuántos Bs querés entrar?</label>
      <input id="sm-amt" type="number" inputmode="numeric" min="${t.minBuyin}" max="${t.maxBuyin}" value="${t.startingStack}">
      <div class="hint">Mínimo ${fmt(t.minBuyin)} · máximo ${fmt(t.maxBuyin)}. ${st.hand ? 'Hay una mano en curso: vas a jugar desde la siguiente.' : ''}</div>
      <div id="sm-err"></div>
      <div class="row"><button type="button" class="btn ghost" data-close>Cancelar</button><button class="btn primary">Sentarme</button></div></form>`,
    (m, close) => {
      const requestId = uid();
      m.querySelector('#smf').addEventListener('submit', async (e) => {
        e.preventDefault();
        const amount = Number(m.querySelector('#sm-amt').value);
        const r = await call('table:sit', { amount, seat, requestId });
        if (!r.ok) { m.querySelector('#sm-err').innerHTML = `<div class="form-error">${esc(r.error)}</div>`; return; }
        close(); sounds.play('chips');
      });
    });
  }

  function rebuyModal() {
    const t = st.table;
    const me = st.seats[st.mySeat];
    const room = t.maxBuyin - me.stack - me.pendingRebuy;
    modal(`<h2>Recargar Bs</h2>
      <p class="muted small">Las recargas se aplican entre manos. Tope por jugador: ${fmt(t.maxBuyin)}.</p>
      <form id="rf"><label for="r-amt">¿Cuántos Bs querés agregar?</label>
      <input id="r-amt" type="number" inputmode="numeric" min="1" max="${room}" value="${Math.min(room, t.startingStack)}">
      <div class="hint">Podés agregar hasta ${fmt(room)}.</div><div id="r-err"></div>
      <div class="row"><button type="button" class="btn ghost" data-close>Cancelar</button><button class="btn primary">Recargar</button></div></form>`,
    (m, close) => {
      const requestId = uid();
      m.querySelector('#rf').addEventListener('submit', async (e) => {
        e.preventDefault();
        const r = await call('table:rebuy', { amount: Number(m.querySelector('#r-amt').value), requestId });
        if (!r.ok) { m.querySelector('#r-err').innerHTML = `<div class="form-error">${esc(r.error)}</div>`; return; }
        close();
        toast(st.hand ? 'Recarga solicitada: se aplica al terminar la mano' : 'Recarga aplicada', 'ok');
      });
    });
  }

  async function showAccounts() {
    const r = await call('table:accounts');
    if (!r.ok) { toast(r.error, 'err'); return; }
    if (!r.accounts) { toast('Todavía no hay movimientos en esta mesa'); return; }
    saveLocalAccounts(r.accounts);
    modal(`${accountsHtml(r.accounts, 'Cuentas de la partida')}<div class="row"><button class="btn primary" data-close>Cerrar</button></div>`);
  }
  document.getElementById('t-accounts').addEventListener('click', showAccounts);

  async function leaveTable() {
    const inHand = st.hand && st.seats[st.mySeat] && st.seats[st.mySeat].hasCards;
    if (st.tournament && st.tournament.status === 'jugando') {
      const okT = await confirmDialog('¿Abandonar el torneo?', 'Si abandonás quedás eliminado ahora mismo (no se recupera la entrada). Si solo querés salir un rato, usá "← Lobby": seguís en el torneo y podés volver con el link.', 'Abandonar el torneo');
      if (!okT) return;
      const rt = await call('table:leave');
      if (!rt.ok) { toast(rt.error, 'err'); return; }
      return;
    }
    const ok = await confirmDialog('¿Abandonar la mesa?',
      `${inHand ? 'Estás jugando una mano: si te vas, te retirás de ella. ' : ''}Te vas a levantar con ${fmt(st.seats[st.mySeat].stack)}, que quedan registrados en el historial.`,
      'Abandonar la mesa');
    if (!ok) return;
    const r = await call('table:leave');
    if (!r.ok) { toast(r.error, 'err'); return; }
    toast('Dejaste la mesa', 'ok');
    navigate('/');
  }

  document.getElementById('to-lobby').addEventListener('click', async () => {
    if (st && st.mySeat != null && !closedByOwner) {
      const ok = await confirmDialog('¿Volver al lobby?',
        'Vas a seguir sentado con tus Bs. Si estás en una mano y se vence tu turno, se pasará o te retirará automáticamente. Si no volvés en unos minutos se libera tu asiento.',
        'Ir al lobby', false);
      if (!ok) return;
    }
    navigate('/');
  });
  document.getElementById('t-invite').addEventListener('click', () => copyText(inviteLink(code)));
  document.getElementById('t-rules').addEventListener('click', () => modal(`${rulesHtml()}<div class="row"><button class="btn primary" data-close>Cerrar</button></div>`));
  document.getElementById('t-sound').addEventListener('click', (e) => {
    sounds.setEnabled(!sounds.enabled);
    e.currentTarget.textContent = sounds.enabled ? '🔊' : '🔇';
  });
  document.getElementById('t-menu').addEventListener('click', () => {
    const me = st && st.mySeat != null;
    modal(`<h2>Opciones de la mesa</h2>
      <div class="stack">
        <div class="invite-box"><label>Enlace de invitación</label>
          <div class="copy-row"><input type="text" readonly value="${esc(inviteLink(code))}"><button class="btn" id="m-copy">Copiar</button></div>
          <div class="muted small">Código: <span class="mono">${esc(code)}</span></div></div>
        ${st ? `<dl class="info-list small"><dt>Ciegas</dt><dd>${blindsText(st.table)}</dd>
          <dt>Entrada</dt><dd>${fmt(st.table.startingStack)} (máx. ${fmt(st.table.maxBuyin)})</dd>
          <dt>Turno</dt><dd>${st.table.turnSeconds} s</dd><dt>Recargas</dt><dd>${st.table.allowRebuy ? 'Sí, entre manos' : 'No'}</dd>
          <dt>Bono 7 y 2</dt><dd>${st.table.bonus72 ? 'Sí (Bs 1 de cada uno)' : 'No'}</dd>
          <dt>Creador</dt><dd>${esc(st.table.ownerName)}</dd></dl>` : ''}
        <div class="row"><button class="btn" id="m-rules">Reglas y combinaciones</button>
          <button class="btn" id="m-sound">${sounds.enabled ? '🔇 Silenciar' : '🔊 Activar sonido'}</button></div>
        ${me && st.table.allowRebuy ? '<button class="btn" id="m-rebuy">Recargar Bs</button>' : ''}
        ${me ? '<button class="btn red" id="m-leave">Abandonar la mesa</button>' : ''}
        ${st && st.isOwner && st.table.status === 'open' ? '<button class="btn" id="m-close">Cerrar la mesa para todos</button>' : ''}
        <button class="btn ghost" data-close>Cerrar</button>
      </div>`, (m, close) => {
      m.querySelector('#m-copy').addEventListener('click', () => copyText(inviteLink(code)));
      m.querySelector('#m-rules').addEventListener('click', () => { close(); document.getElementById('t-rules').click(); });
      m.querySelector('#m-sound').addEventListener('click', () => {
        close();
        sounds.setEnabled(!sounds.enabled);
        document.getElementById('t-sound').textContent = sounds.enabled ? '🔊' : '🔇';
        toast(sounds.enabled ? 'Sonido activado' : 'Sonido desactivado');
      });
      const rb = m.querySelector('#m-rebuy');
      rb && rb.addEventListener('click', () => { close(); rebuyModal(); });
      const lv = m.querySelector('#m-leave');
      lv && lv.addEventListener('click', () => { close(); leaveTable(); });
      const cl = m.querySelector('#m-close');
      cl && cl.addEventListener('click', async () => {
        close();
        const ok = await confirmDialog('¿Cerrar la mesa?', 'La sesión termina para todos. Los Bs que queden en la mesa se registran como “restantes” en el historial.', 'Cerrar mesa');
        if (!ok) return;
        const r = await call('table:close');
        if (!r.ok) toast(r.error, 'err');
      });
    });
  });

  const onResize = () => {
    fitArea(); pendingAnims.clear();
    // el alto guardado del panel se recalcula sin redibujarlo (si estás escribiendo un importe, no se pierde)
    const pnl = document.getElementById('panel');
    if (pnl && st) reservePanel(pnl, st.mySeat != null ? st.seats[st.mySeat] : null);
    drawTable();
  };
  fitArea();
  window.addEventListener('resize', onResize);
  // Si cambia el espacio de la mesa (panel de abajo, barra del torneo, teclado), se redibuja todo junto:
  // nunca queda el tapiz de un tamaño con los jugadores ubicados para otro.
  let stageSize = '';
  let stageRaf = 0;
  const stageEl = document.querySelector('.table-stage');
  const stageObs = window.ResizeObserver && stageEl ? new ResizeObserver(() => {
    cancelAnimationFrame(stageRaf);
    stageRaf = requestAnimationFrame(() => {
      fitArea();
      const ar = document.getElementById('area');
      if (!ar || !st) return;
      const r = ar.getBoundingClientRect();
      const key = `${Math.round(r.width)}x${Math.round(r.height)}`;
      // solo si la mesa quedó de otro tamaño que en el último dibujo
      if (key === stageSize || key === lastDrawSize) { stageSize = key; return; }
      stageSize = key;
      drawTable();
    });
  }) : null;
  if (stageObs) stageObs.observe(stageEl);
  const beforeUnload = (e) => { if (st && st.hand && st.mySeat != null && st.seats[st.mySeat] && st.seats[st.mySeat].hasCards) { e.preventDefault(); e.returnValue = ''; } };
  window.addEventListener('beforeunload', beforeUnload);

  cleanup = () => {
    clearInterval(timerInt);
    chipUnit = false;
    clearInterval(keepAlive);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('pageshow', onVisible);
    clearTimeout(bubbleTimer);
    window.removeEventListener('resize', onResize);
    if (stageObs) stageObs.disconnect();
    window.removeEventListener('beforeunload', beforeUnload);
    socket.emit('table:exit');
    socket.close();
  };
}

// ------------------------------------------------------------------ historial local
// Copia de las cuentas de cada partida en este dispositivo: si el servidor gratuito
// se reinicia y pierde sus datos, el registro sigue estando acá.
const LOCAL_KEY = 'pk_historial';
function localHistory() {
  try { return JSON.parse(localStorage.getItem(LOCAL_KEY) || '{}') || {}; } catch { return {}; }
}
function saveLocalAccounts(acc) {
  if (!acc || !acc.sessionId) return;
  try {
    const all = localHistory();
    const prev = all[acc.sessionId];
    if (prev && prev.endedAt && !acc.endedAt) return; // no pisar una cuenta final con una parcial
    all[acc.sessionId] = { ...acc, savedAt: new Date().toISOString() };
    const keys = Object.keys(all).sort((a, b) => String(all[b].startedAt).localeCompare(String(all[a].startedAt)));
    for (const k of keys.slice(200)) delete all[k];
    localStorage.setItem(LOCAL_KEY, JSON.stringify(all));
  } catch { /* almacenamiento lleno o bloqueado */ }
}

// ------------------------------------------------------------------ cuentas
/** "Entró con 30 → +20 → +50 → +10" */
function loadsText(p) {
  return [`Entró con ${fmt(p.initial)}`, ...p.reloads.map((r) => `+${fmt(r.amount)}`)].join(' → ');
}

function paymentsHtml(payments, money = fmt) {
  if (!payments || !payments.length) return '<p class="muted">Nadie le debe nada a nadie.</p>';
  return `<div class="pay-list">${payments.map((x) => `<div class="pay"><b>${esc(x.from)}</b> le paga a <b>${esc(x.to)}</b><span class="amt">${money(x.amount)}</span></div>`).join('')}</div>`;
}

function tournamentAccountsHtml(acc, title) {
  const t = acc.tournament;
  const done = t.status === 'terminado' || t.status === 'cancelado';
  const medal = (p) => (p === 1 ? '🥇' : p === 2 ? '🥈' : p === 3 ? '🥉' : '');
  const statusText = { registro: 'Inscripción abierta.', jugando: 'Torneo en curso: los premios se definen al final.', terminado: 'Torneo terminado.', cancelado: 'Torneo cancelado: no se reparten premios (solo cuentan los bonos 7 y 2).' }[t.status] || '';
  return `<h2>${esc(title)}</h2>
    <p class="muted small">${statusText} Pozo ${bs(t.pool)} · entrada ${bs(t.entry)} · ${t.entrants} jugadores${t.rebuys ? ` · ${t.rebuys} ${t.rebuys === 1 ? 'recompra' : 'recompras'} (van al pozo)` : ''}.</p>
    ${t.prizes && t.prizes.length ? `<div class="podium">${t.prizes.map((a, k) => { const pl = acc.players.find((x) => x.place === k + 1); return `<div class="pod p${k + 1}"><div class="pod-m">${medal(k + 1) || place(k + 1)}</div><div class="pod-n">${pl ? esc(pl.username) : '—'}</div><div class="pod-a">${bs(a)}</div></div>`; }).join('')}</div>` : ''}
    ${done ? `<h3>Quién le paga a quién</h3>${paymentsHtml(acc.payments, bs)}` : ''}
    <h3 style="margin-top:1em">Detalle por jugador</h3>
    <div class="acc-cards">${acc.players.map((p) => `<div class="acc-card">
      <div class="acc-head"><b>${p.place ? `${medal(p.place)} ${place(p.place)}` : ''} ${esc(p.username)}</b><span class="muted small mono">${esc(p.code)}</span><span class="spacer"></span>
        ${done ? `<b class="${p.balance > 0 ? 'pos' : p.balance < 0 ? 'neg' : ''}">${p.balance > 0 ? '+' : p.balance < 0 ? '−' : ''}${bs(Math.abs(p.balance))}</b>` : ''}</div>
      <div class="muted small">${p.rebuys ? `Entradas ${bs(p.entry)} (1 + ${p.rebuys} ${p.rebuys === 1 ? 'recompra' : 'recompras'})` : `Entrada ${bs(p.entry)}`} · Premio ${bs(p.prize)}${p.bonusNet ? ` · Bono 7 y 2 ${p.bonusNet > 0 ? '+' : '−'}${bs(Math.abs(p.bonusNet))}` : ''}</div>
    </div>`).join('')}</div>`;
}

function accountsHtml(acc, title) {
  if (acc.tournament) return tournamentAccountsHtml(acc, title);
  const ended = !!acc.endedAt;
  return `<h2>${esc(title)}</h2>
    <p class="muted small">${ended ? 'Partida terminada.' : 'Partida en curso: los saldos son los de la última mano terminada.'}</p>
    <h3>Quién le paga a quién</h3>
    ${paymentsHtml(acc.payments)}
    <h3 style="margin-top:1em">Detalle por jugador</h3>
    <div class="acc-cards">${acc.players.map((p) => `<div class="acc-card">
      <div class="acc-head"><b>${esc(p.username)}</b><span class="muted small mono">${esc(p.code)}</span><span class="spacer"></span>
        <b class="${p.balance > 0 ? 'pos' : p.balance < 0 ? 'neg' : ''}">${signed(p.balance)} ${p.balance > 0 ? 'arriba' : p.balance < 0 ? 'abajo' : ''}</b></div>
      <div class="loads">${esc(loadsText(p))}</div>
      <div class="muted small">Cargó ${p.reloadCount} ${p.reloadCount === 1 ? 'vez' : 'veces'} · Total cargado ${fmt(p.totalLoaded)} · Quedó con ${fmt(p.finalAmount)}</div>
    </div>`).join('')}</div>`;
}

// ------------------------------------------------------------------ historial
async function renderHistory() {
  shell('history', `<h1>Historial de partidas</h1><p class="muted small">Horarios en tu zona horaria (${esc(tz)}).</p><div id="hl"><p class="muted">Cargando…</p></div>`);
  let sessions = [];
  try { ({ sessions } = await api('GET', '/api/history')); } catch { sessions = []; }
  try {
    const local = localHistory();
    const seen = new Set(sessions.map((x) => x.id));
    for (const a of Object.values(local)) {
      if (seen.has(a.sessionId)) continue;
      sessions.push({ id: a.sessionId, tableName: a.tableName || 'Mesa', tableCode: a.tableCode || '', startedAt: a.startedAt, endedAt: a.endedAt, hands: a.hands ?? '—', players: a.players.length, local: true });
    }
    sessions.sort((x, y) => String(y.startedAt).localeCompare(String(x.startedAt)));
    const box = document.getElementById('hl');
    if (!box) return;
    if (!sessions.length) {
      box.innerHTML = `<div class="card-panel empty"><div class="big">📜</div><h3>Todavía no jugaste ninguna sesión</h3>
        <p class="muted">Cuando te sientes en una mesa, la sesión aparecerá acá con todos los movimientos de Bs.</p>
        <a class="btn primary" href="/crear" data-link>Crear una mesa</a></div>`;
      return;
    }
    box.innerHTML = `<div class="tablewrap"><table class="data"><thead><tr>
      <th>Mesa</th><th>Sesión</th><th>Inicio</th><th>Cierre</th><th class="num">Manos</th><th class="num">Jugadores</th><th></th></tr></thead><tbody>
      ${sessions.map((s) => `<tr><td><b>${esc(s.tableName)}</b><div class="muted small mono">${esc(s.tableCode)}</div></td>
        <td class="mono small">${s.isTournament ? '<span class="badge trophy">🏆 Torneo</span><br>' : ''}${esc(s.id.slice(0, 8))}${s.local ? '<div class="muted small">guardada en este dispositivo</div>' : ''}</td>
        <td>${fmtDate(s.startedAt)}</td><td>${s.endedAt ? fmtDate(s.endedAt) : s.local ? '<span class="muted small">sin cierre registrado</span>' : '<span class="badge live">En curso</span>'}</td>
        <td class="num">${s.hands}</td><td class="num">${s.players}</td>
        <td><a class="btn small" href="/historial/${esc(s.id)}" data-link>Ver detalle</a></td></tr>`).join('')}
      </tbody></table></div>`;
  } catch (e) {
    const box = document.getElementById('hl');
    if (box) box.innerHTML = `<div class="form-error">${esc(e.message)}</div>`;
  }
}

async function renderSession(id) {
  shell('history', '<p class="muted">Cargando…</p>');
  let s;
  try { ({ session: s } = await api('GET', `/api/history/${id}`)); } catch (e) {
    const local = localHistory()[id];
    if (local) {
      shell('history', `<p><a href="/historial" data-link>← Historial de partidas</a></p>
        <h1>${esc(local.tableName || 'Mesa')}</h1>
        <div class="card-panel"><dl class="info-list">
          <dt>Inicio</dt><dd>${fmtDate(local.startedAt)}</dd>
          <dt>Cierre</dt><dd>${local.endedAt ? fmtDate(local.endedAt) : 'Sin cierre registrado'}</dd>
          <dt>Guardada</dt><dd>${fmtDate(local.savedAt)} en este dispositivo</dd>
        </dl></div>
        <div class="card-panel" style="margin-top:1em">${accountsHtml(local, 'Cuentas')}</div>`);
      return;
    }
    shell('history', `<div class="card-panel empty"><h2>${esc(e.message)}</h2><a class="btn" href="/historial" data-link>Volver</a></div>`);
    return;
  }
  if (s.tournament) {
    shell('history', `<p><a href="/historial" data-link>← Historial de partidas</a></p>
      <h1>🏆 ${esc(s.tableName)}</h1>
      <div class="card-panel"><dl class="info-list">
        <dt>Identificador</dt><dd class="mono small">${esc(s.id)}</dd>
        <dt>Inicio</dt><dd>${fmtDate(s.startedAt)}</dd>
        <dt>Cierre</dt><dd>${s.endedAt ? fmtDate(s.endedAt) : 'En curso'}</dd>
        <dt>Fichas iniciales</dt><dd>${num(s.tournament.startingChips)}</dd>
        <dt>Ciegas</dt><dd>suben cada ${s.tournament.levelMinutes} min</dd>
        <dt>Manos jugadas</dt><dd>${s.hands.length}</dd>
      </dl></div>
      <div class="card-panel" style="margin-top:1em">${tournamentAccountsHtml({ ...s, sessionId: s.id }, 'Resultado')}</div>`);
    return;
  }
  const totals = s.players.reduce((a, p) => ({ loaded: a.loaded + p.totalLoaded, w: a.w + p.withdrawn, r: a.r + p.remaining, b: a.b + p.balance }), { loaded: 0, w: 0, r: 0, b: 0 });
  const live = !s.endedAt;
  shell('history', `
    <p><a href="/historial" data-link>← Historial de partidas</a></p>
    <h1>${esc(s.tableName)}</h1>
    <div class="card-panel"><dl class="info-list">
      <dt>Identificador de sesión</dt><dd class="mono small">${esc(s.id)}</dd>
      <dt>Fecha y hora de inicio</dt><dd>${fmtDate(s.startedAt)}</dd>
      <dt>Hora de cierre</dt><dd>${s.endedAt ? fmtDate(s.endedAt) : 'Sesión en curso'}</dd>
      <dt>Ciegas</dt><dd>${blindsText(s)}</dd>
      <dt>Zona horaria</dt><dd>${esc(tz)}</dd>
    </dl></div>
    <h2 style="margin-top:1.2em">Jugadores, cargas y con cuánto quedaron</h2>
    ${live ? '<p class="muted small">La sesión sigue abierta: los Bs restantes son los de la última mano terminada.</p>' : ''}
    <div class="tablewrap"><table class="data"><thead><tr>
      <th>Jugador</th><th>Código</th><th class="num">Entró con</th><th>Cargas (hora)</th><th class="num">Veces que cargó</th><th class="num">Total cargado</th>
      <th class="num">Retiradas</th><th class="num">Restantes</th><th class="num">Quedó con</th><th class="num">Balance neto</th></tr></thead><tbody>
      ${s.players.map((p) => `<tr>
        <td><b>${esc(p.username)}</b>${p.seated ? ' <span class="badge live">en la mesa</span>' : ''}</td>
        <td class="mono">${esc(p.code)}</td>
        <td class="num">${fmt(p.initial)}<div class="muted small">${fmtTime(p.initialAt)}</div></td>
        <td>${p.reloads.length ? p.reloads.map((r) => `<div>+${fmt(r.amount)} <span class="muted small">· ${fmtTime(r.at)}${r.kind === 'reentry' ? ' · reingreso' : ''}</span></div>`).join('') : '<span class="muted">—</span>'}
          <div class="muted small loads">${esc(loadsText(p))}</div></td>
        <td class="num">${p.reloadCount}</td>
        <td class="num">${fmt(p.totalLoaded)}</td>
        <td class="num">${fmt(p.withdrawn)}</td>
        <td class="num">${fmt(p.remaining)}</td>
        <td class="num"><b>${fmt(p.finalAmount)}</b></td>
        <td class="num ${p.balance > 0 ? 'pos' : p.balance < 0 ? 'neg' : ''}"><b>${signed(p.balance)}</b></td></tr>`).join('')}
      <tr><td colspan="5"><b>Total</b></td><td class="num">${fmt(totals.loaded)}</td><td class="num">${fmt(totals.w)}</td><td class="num">${fmt(totals.r)}</td><td class="num">${fmt(totals.w + totals.r)}</td><td class="num"><b>${signed(totals.b)}</b></td></tr>
      </tbody></table></div>
    <h2 style="margin-top:1.2em">Quién le paga a quién</h2>
    ${live ? '<p class="muted small">La partida sigue abierta: esto es lo que habría que pagar si terminara ahora.</p>' : ''}
    <div class="card-panel">${paymentsHtml(s.payments)}</div>
    <p class="muted small">Balance = Bs retirados + Bs restantes − total de Bs cargados.</p>
    <h2 style="margin-top:1.2em">Manos jugadas (${s.hands.length})</h2>
    <div class="card-panel">${s.hands.length ? s.hands.slice().reverse().map((h) => `
      <div class="hand-row"><div><b>Mano #${h.number}</b> <span class="muted small">· ${fmtTime(h.startedAt)}${h.endedAt ? ` – ${fmtTime(h.endedAt)}` : ' · en curso'}</span></div>
      ${h.voided ? '<div class="muted small">Mano anulada (reinicio del servidor). Los Bs volvieron a sus dueños.</div>' : `
      <div class="small">${h.winners.map((w) => `🏆 ${esc(w.username)} +${fmt(w.amount)}${w.handName ? ` con ${esc(w.handName)}` : ''}`).join(' · ') || '—'}</div>
      ${h.bonus72 && h.bonus72.length ? `<div class="small">${h.bonus72.map((b) => `🎉 ${esc(b.username)} se llevó ${fmt(b.amount)} por ganar con 7 y 2`).join(' · ')}</div>` : ''}
      ${h.board.length ? `<div class="small">Mesa: ${miniCards(h.board)}</div>` : ''}
      ${h.shown && h.shown.length ? `<div class="small muted">Mostró voluntariamente: ${h.shown.map((x) => `${esc(x.username)} ${miniCards(x.cards)}`).join(' · ')}</div>` : ''}
      ${h.showdown.length ? `<div class="small muted">Showdown: ${h.showdown.map((x) => `${esc(x.username)} ${miniCards(x.cards)} (${esc(x.handName)})`).join(' · ')}</div>` : ''}`}
      </div>`).join('') : '<p class="muted">No se jugaron manos en esta sesión.</p>'}</div>`);
}

// ------------------------------------------------------------------ reglas
function rulesHtml() {
  const ex = (cs) => miniCards(cs);
  return `<h2>Cómo se juega</h2>
  <p>Cada jugador recibe <b>dos cartas privadas</b>. Se reparten hasta <b>cinco cartas comunitarias</b> (flop: 3, turn: 1, river: 1). Gana quien forme la <b>mejor combinación de cinco cartas</b> usando cualquier mezcla de sus dos cartas y las comunitarias, o quien quede solo cuando los demás se retiran.</p>
  <ul>
    <li><b>Solo SB:</b> si la mesa se juega así, el jugador a la izquierda del dealer pone la small blind y no hay big blind; al final de la ronda tiene la opción de pasar o subir.</li>
    <li><b>Ciegas (SB y BB):</b> antes de repartir, los dos jugadores a la izquierda del botón (D) ponen la small blind y la big blind. Con dos jugadores, el botón pone la small blind y habla primero antes del flop.</li>
    <li><b>Rondas:</b> preflop, flop, turn y river. En cada una podés <b>pasar</b> (si no hay apuesta), <b>igualar</b>, <b>apostar/subir</b> o <b>retirarte</b>.</li>
    <li><b>No Limit:</b> podés apostar todos tus Bs (all-in). La subida mínima es igual a la última subida (o a la big blind).</li>
    <li><b>All-in y botes secundarios:</b> si alguien va all-in por menos, solo puede ganar lo que igualó; el resto se juega en un bote secundario.</li>
    <li><b>Empates:</b> el bote se reparte. El palo nunca desempata.</li>
  </ul>
  <h3>Chat y comandos</h3>
  <ul>
    <li><b>/masaje nombre</b> — escribilo en el chat (por ejemplo <code>/masaje Andre</code>) y a ese jugador le aparecen unas manos en los hombros haciéndole masajes durante unos segundos. Sirve el nombre sin acentos, en minúsculas o solo el comienzo. Se puede pedir uno cada 8 segundos.</li>
  </ul>
  <h3>Combinaciones (de mayor a menor)</h3>
  <div class="rank-list">
    <div class="rank-item"><span class="n">1</span><div><b>Escalera real</b> ${ex(['As', 'Ks', 'Qs', 'Js', 'Ts'])}<div class="muted small">A-K-Q-J-10 del mismo palo.</div></div></div>
    <div class="rank-item"><span class="n">2</span><div><b>Escalera de color</b> ${ex(['9h', '8h', '7h', '6h', '5h'])}<div class="muted small">Cinco seguidas del mismo palo.</div></div></div>
    <div class="rank-item"><span class="n">3</span><div><b>Póker</b> ${ex(['Qs', 'Qh', 'Qd', 'Qc', '7s'])}<div class="muted small">Cuatro cartas del mismo valor.</div></div></div>
    <div class="rank-item"><span class="n">4</span><div><b>Full</b> ${ex(['Kh', 'Kd', 'Kc', '4s', '4h'])}<div class="muted small">Un trío y una pareja.</div></div></div>
    <div class="rank-item"><span class="n">5</span><div><b>Color</b> ${ex(['Ad', 'Jd', '8d', '6d', '2d'])}<div class="muted small">Cinco del mismo palo.</div></div></div>
    <div class="rank-item"><span class="n">6</span><div><b>Escalera</b> ${ex(['Tc', '9d', '8s', '7h', '6c'])}<div class="muted small">Cinco seguidas. El As puede ser bajo: A-2-3-4-5.</div></div></div>
    <div class="rank-item"><span class="n">7</span><div><b>Trío</b> ${ex(['7s', '7h', '7d', 'Kc', '2s'])}</div></div>
    <div class="rank-item"><span class="n">8</span><div><b>Doble pareja</b> ${ex(['Js', 'Jd', '5c', '5h', 'As'])}</div></div>
    <div class="rank-item"><span class="n">9</span><div><b>Pareja</b> ${ex(['Ts', 'Th', 'Ad', '8c', '3s'])}</div></div>
    <div class="rank-item"><span class="n">10</span><div><b>Carta alta</b> ${ex(['Ah', 'Qd', '9s', '6c', '3h'])}</div></div>
  </div>
  <p class="muted small" style="margin-top:1em">Si se te vence el tiempo, el sistema pasa por vos si es posible; si no, te retira de la mano. Los Bs son virtuales y gratuitos: no tienen valor monetario.</p>`;
}

function renderRules() {
  shell('rules', `<div class="card-panel">${rulesHtml()}</div>`);
}

// ------------------------------------------------------------------ inicio
(async function boot() {
  try {
    const r = await api('GET', '/api/me');
    state.user = r.user;
    state.avatarOptions = r.avatarOptions;
  } catch { state.user = null; }
  route();
}());
