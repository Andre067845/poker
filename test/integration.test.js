'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { io: ioc } = require('socket.io-client');
const { createApp } = require('../server/app');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Cliente HTTP con su propia cookie (= una sesión de navegador independiente). */
function client(base) {
  let cookie = '';
  async function req(method, path, body) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', origin: base, ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const data = await res.json();
    return { status: res.status, data };
  }
  return {
    get: (p) => req('GET', p), post: (p, b) => req('POST', p, b),
    get cookie() { return cookie; },
    socket() {
      const s = ioc(base, { extraHeaders: { cookie, origin: base }, transports: ['websocket'], forceNew: true, reconnection: false });
      s.state = null;
      s.events = [];
      s.on('table:state', (st) => { s.state = st; });
      s.on('table:event', (e) => s.events.push(e));
      s.call = (ev, payload) => new Promise((resolve) => s.emit(ev, payload, resolve));
      s.ready = new Promise((resolve, reject) => { s.on('connect', resolve); s.on('connect_error', reject); });
      return s;
    },
  };
}

async function until(fn, ms = 5000, label = 'condición') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(20); }
  throw new Error(`Tiempo agotado esperando: ${label}`);
}

const rid = () => crypto.randomUUID();

test('partida completa entre dos sesiones independientes', async (t) => {
  const inst = createApp({
    dbFile: ':memory:', resultDelayMs: 150, graceMs: 1200, sweepMs: 200,
    turnMsOverride: 1500,
  });
  const port = await inst.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const sockets = [];
  t.after(async () => { for (const s of sockets) s.close(); await inst.close(); });

  const alice = client(base);
  const bob = client(base);
  const carol = client(base);

  // ---------- ingreso solo con nombre y códigos únicos
  let r = await alice.post('/api/auth/name', { username: 'alicia' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.match(r.data.user.code, /^PKR-[A-Z2-9]{6}$/);
  const aliceUser = r.data.user;
  r = await bob.post('/api/auth/name', { username: 'beto' });
  const bobUser = r.data.user;
  assert.ok(!('email' in bobUser));
  assert.notEqual(aliceUser.code, bobUser.code);
  r = await carol.post('/api/auth/name', { username: 'carola' });
  r = await client(base).post('/api/auth/register', { username: 'otro', password: 'secreto123' });
  assert.equal(r.status, 404, 'ya no hay registro con contraseña');
  r = await client(base).post('/api/auth/name', { username: 'ab' });
  assert.equal(r.status, 400, 'nombre demasiado corto');

  // ---------- crear mesa con validaciones
  const settings = { name: 'Viernes', maxPlayers: 6, startingStack: 1000, smallBlind: 5, bigBlind: 10, turnSeconds: 30, allowRebuy: true, maxBuyin: 2000 };
  r = await alice.post('/api/tables', { ...settings, bigBlind: 4 });
  assert.equal(r.status, 400);
  r = await alice.post('/api/tables', { ...settings, startingStack: 50 });
  assert.equal(r.status, 400);
  r = await alice.post('/api/tables', { ...settings, maxPlayers: 10 });
  assert.equal(r.status, 400);
  r = await alice.post('/api/tables', settings);
  assert.equal(r.status, 200);
  const code = r.data.table.code;

  r = await bob.get('/api/tables');
  assert.equal(r.data.tables.length, 0, 'bob todavía no fue invitado');

  // ---------- invitación: vista previa
  r = await bob.get(`/api/tables/${code}`);
  assert.equal(r.data.table.name, 'Viernes');
  assert.equal(r.data.table.freeSeats, 6);
  assert.equal(r.data.table.allowRebuy, true);
  r = await bob.get('/api/tables');
  assert.equal(r.data.tables.length, 1, 'ahora aparece en su lobby');

  // ---------- sockets
  const sa = alice.socket(); const sb = bob.socket();
  sockets.push(sa, sb);
  await Promise.all([sa.ready, sb.ready]);
  assert.ok((await sa.call('table:join', { code })).ok);
  assert.ok((await sb.call('table:join', { code })).ok);

  let ack = await sa.call('table:sit', { amount: 1000, requestId: 'a-sit-1234' });
  assert.ok(ack.ok, ack.error);
  ack = await sa.call('table:sit', { amount: 1000, requestId: 'a-sit-1234' });
  assert.ok(ack.ok, 'reintento idempotente');
  ack = await sa.call('table:sit', { amount: 1000, requestId: 'a-sit-otra' });
  assert.equal(ack.ok, false, 'una cuenta no puede ocupar dos asientos');
  ack = await sb.call('table:sit', { amount: 5000, requestId: 'b-sit-1234' });
  assert.equal(ack.ok, false, 'importe fuera de rango');
  ack = await sb.call('table:sit', { amount: 800, requestId: 'b-sit-5678' });
  assert.ok(ack.ok, ack.error);

  ack = await sb.call('table:start');
  assert.equal(ack.ok, false, 'solo el creador inicia');
  ack = await sa.call('table:start');
  assert.equal(ack.ok, false, 'faltan jugadores listos');
  await sa.call('table:ready', { ready: true });
  await sb.call('table:ready', { ready: true });
  await until(() => sa.state && sa.state.canStart, 2000, 'canStart');
  ack = await sa.call('table:start');
  assert.ok(ack.ok, ack.error);

  await until(() => sa.state.hand && sb.state.hand, 2000, 'mano iniciada');
  const aSeat = sa.state.mySeat; const bSeat = sb.state.mySeat;
  assert.notEqual(aSeat, bSeat);

  // cada uno ve su propio juego
  assert.ok(sa.state.hand.myHand && sa.state.hand.myHand.name, 'A ve su juego');
  assert.ok(sb.state.hand.myHand && sb.state.hand.myHand.name, 'B ve su juego');
  assert.ok(sa.state.hand.myHand.core.every((c) => sa.state.seats[aSeat].cards.includes(c) || sa.state.hand.board.includes(c)), 'solo con sus cartas y las de la mesa');
  // privacidad de cartas
  const aMine = sa.state.seats[aSeat].cards;
  assert.equal(aMine.length, 2);
  assert.equal(sa.state.seats[bSeat].cards, null, 'no ve cartas rivales');
  assert.equal(sb.state.seats[aSeat].cards, null);
  assert.equal(sb.state.seats[bSeat].cards.length, 2);
  assert.ok(!JSON.stringify(sb.state).includes(`"${aMine[0]}"`) || sb.state.hand.board.includes(aMine[0]), 'las cartas de A no viajan a B');

  // fuera de turno / turno vencido / duplicados
  const turnSock = () => (sa.state.hand.turnSeat === aSeat ? sa : sb);
  const otherSock = () => (turnSock() === sa ? sb : sa);
  ack = await otherSock().call('table:action', { type: 'check', turnId: sa.state.hand.turnId, actionId: rid() });
  assert.equal(ack.ok, false);
  assert.match(ack.error, /turno/);
  ack = await turnSock().call('table:action', { type: 'call', turnId: sa.state.hand.turnId - 1, actionId: rid() });
  assert.equal(ack.ok, false, 'turnId viejo');

  // recarga pedida durante la mano queda pendiente
  ack = await sb.call('table:rebuy', { amount: 300, requestId: 'b-rebuy-0001' });
  assert.ok(ack.ok, ack.error);
  ack = await sb.call('table:rebuy', { amount: 300, requestId: 'b-rebuy-0001' });
  assert.ok(ack.ok);
  await until(() => sb.state.seats[bSeat].pendingRebuy === 300, 2000, 'recarga pendiente');

  // acción duplicada con el mismo actionId
  const st = turnSock().state;
  const dupId = rid();
  const firstSock = turnSock();
  ack = await firstSock.call('table:action', { type: 'call', turnId: st.hand.turnId, actionId: dupId });
  assert.ok(ack.ok, ack.error);
  ack = await firstSock.call('table:action', { type: 'call', turnId: st.hand.turnId, actionId: dupId });
  assert.ok(ack.duplicate, 'acción duplicada ignorada');

  // ---------- reconexión a mitad de mano
  const cardsBefore = sb.state.seats[bSeat].cards;
  sb.close();
  await until(() => sa.state.seats[bSeat] && !sa.state.seats[bSeat].connected, 2000, 'B desconectado');
  const sb2 = bob.socket(); sockets.push(sb2);
  await sb2.ready;
  ack = await sb2.call('table:join', { code });
  assert.ok(ack.ok);
  assert.equal(ack.state.mySeat, bSeat, 'vuelve al mismo asiento');
  if (ack.state.hand) assert.deepEqual(ack.state.seats[bSeat].cards, cardsBefore, 'mismas cartas');
  await until(() => sa.state.seats[bSeat].connected, 2000, 'B reconectado');

  // ---------- jugar varias manos pasando/igualando
  const socks = { [aSeat]: sa, [bSeat]: sb2 };
  async function playHand(stopAfter = 100) {
    const startNum = sa.state.hand ? sa.state.hand.number : null;
    for (let i = 0; i < stopAfter; i++) {
      const s = sa.state;
      if (!s.hand || s.hand.number !== startNum) return;
      const seat = s.hand.turnSeat;
      const sock = socks[seat];
      await until(() => sock.state.hand && sock.state.hand.turnId === s.hand.turnId, 2000, 'estado sincronizado');
      const L = sock.state.hand.legal;
      const type = L.canCheck ? 'check' : 'call';
      const a = await sock.call('table:action', { type, turnId: sock.state.hand.turnId, actionId: rid() });
      if (!a.ok && !/cambió|turno/.test(a.error)) throw new Error(a.error);
      await sleep(30);
    }
  }
  const handNo = sa.state.hand.number;
  await playHand();
  await until(() => sa.state.lastResult && sa.state.lastResult.handNumber === handNo, 3000, 'resultado mano 1');
  assert.ok(sa.state.lastResult.winners.length >= 1);
  // la recarga se aplicó al terminar la mano
  await until(() => sb2.state.seats[bSeat] && sb2.state.seats[bSeat].pendingRebuy === 0, 2000, 'recarga aplicada');

  for (let k = 0; k < 3; k++) {
    await until(() => sa.state.hand && sa.state.hand.number > handNo + k, 3000, `mano ${handNo + k + 1}`);
    await playHand();
  }

  // ---------- vencimiento de turno: nadie actúa → pasa o se retira automáticamente
  await until(() => sa.state.hand, 3000, 'siguiente mano');
  const timedHand = sa.state.hand.number;
  await until(() => sa.state.lastResult && sa.state.lastResult.handNumber === timedHand, 8000, 'mano resuelta por tiempo');
  assert.ok(sa.events.some((e) => e.kind === 'action' && e.auto), 'hubo acción automática');

  // ---------- recarga no permitida por encima del tope
  ack = await sa.call('table:rebuy', { amount: 999999, requestId: 'a-rebuy-big' });
  assert.equal(ack.ok, false);

  // ---------- historial: carol no puede verlo
  const sessionId = sa.state.sessionId;
  r = await carol.get(`/api/history/${sessionId}`);
  assert.equal(r.status, 404);
  r = await carol.get('/api/history');
  assert.equal(r.data.sessions.length, 0);

  // ---------- B se desconecta y pierde el asiento tras el período de gracia
  sb2.close();
  await until(() => !sa.state.seats[bSeat], 10000, 'asiento liberado tras gracia');

  r = await alice.get(`/api/history/${sessionId}`);
  assert.equal(r.status, 200);
  const detail = r.data.session;
  const pa = detail.players.find((p) => p.code === aliceUser.code);
  const pb = detail.players.find((p) => p.code === bobUser.code);
  assert.equal(pa.initial, 1000);
  assert.equal(pb.initial, 800);
  assert.equal(pb.reloads.length, 1, 'una sola recarga pese al reintento');
  assert.equal(pb.reloads[0].amount, 300);
  assert.equal(pb.totalLoaded, 1100);
  assert.equal(pb.remaining, 0);
  assert.ok(pb.withdrawn >= 0);
  assert.equal(pa.balance + pb.balance, 0, 'conservación: los balances suman cero');
  assert.equal(pa.withdrawn + pa.remaining + pb.withdrawn + pb.remaining, 1000 + 1100);
  assert.ok(detail.hands.length >= 5);
  assert.deepEqual(detail.hands.map((h) => h.number), detail.hands.map((_, i) => i + 1));

  // ---------- A se levanta: se cierra la sesión
  ack = await sa.call('table:leave');
  assert.ok(ack.ok);
  r = await alice.get(`/api/history/${sessionId}`);
  assert.ok(r.data.session.endedAt, 'sesión cerrada al quedar vacía');
  const fin = r.data.session.players;
  assert.equal(fin.reduce((s, p) => s + p.balance, 0), 0);
  r = await bob.get('/api/history');
  assert.equal(r.data.sessions.length, 1);
});

test('reinicio del servidor: se conservan asientos y fichas', async () => {
  const os = require('node:os');
  const path = require('node:path');
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-'));
  const dbFile = path.join(dir, 'p.db');
  const cfg = { dbFile, resultDelayMs: 100000, graceMs: 60000, sweepMs: 1000 };
  let inst = createApp(cfg);
  let port = await inst.listen(0);
  let base = `http://127.0.0.1:${port}`;
  const a = client(base); const b = client(base);
  await a.post('/api/auth/name', { username: 'ana' });
  await b.post('/api/auth/name', { username: 'bruno' });
  const code = (await a.post('/api/tables', { name: 'R', maxPlayers: 2, startingStack: 500, smallBlind: 1, bigBlind: 2, turnSeconds: 30, allowRebuy: false, maxBuyin: 500 })).data.table.code;
  let sa = a.socket(); let sb = b.socket();
  await Promise.all([sa.ready, sb.ready]);
  await sa.call('table:join', { code }); await sb.call('table:join', { code });
  await sa.call('table:sit', { amount: 500, requestId: 'ana-sit-0001' });
  await sb.call('table:sit', { amount: 300, requestId: 'bru-sit-0001' });
  await sa.call('table:ready', { ready: true }); await sb.call('table:ready', { ready: true });
  assert.ok((await sa.call('table:start')).ok);
  await until(() => sa.state && sa.state.hand, 2000, 'mano');
  // la mano queda a medias y el servidor se reinicia
  sa.close(); sb.close();
  await inst.close();

  inst = createApp(cfg);
  port = await inst.listen(0);
  base = `http://127.0.0.1:${port}`;
  const a2 = client(base);
  await a2.post('/api/auth/name', { username: 'ana' });
  sa = a2.socket(); await sa.ready;
  const ack = await sa.call('table:join', { code });
  assert.ok(ack.ok);
  const seats = ack.state.seats.filter(Boolean);
  assert.equal(seats.length, 2);
  assert.equal(seats.reduce((s, x) => s + x.stack, 0), 800, 'las fichas vuelven a la pila previa a la mano anulada');
  assert.equal(ack.state.gameStarted, true);
  sa.close();
  await inst.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('mostrar cartas voluntariamente y chat de la mesa', async (t) => {
  const inst = createApp({ dbFile: ':memory:', resultDelayMs: 60000, graceMs: 60000, sweepMs: 1000 });
  const port = await inst.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const a = client(base); const b = client(base);
  await a.post('/api/auth/name', { username: 'sofi' });
  await b.post('/api/auth/name', { username: 'tomi' });
  const code = (await a.post('/api/tables', { name: 'Chat', maxPlayers: 4, startingStack: 500, smallBlind: 5, bigBlind: 10, turnSeconds: 30, allowRebuy: false, maxBuyin: 500 })).data.table.code;
  const sa = a.socket(); const sb = b.socket();
  t.after(async () => { sa.close(); sb.close(); await inst.close(); });
  const chatA = []; const chatB = [];
  sa.on('table:chat', (m) => chatA.push(m)); sb.on('table:chat', (m) => chatB.push(m));
  await Promise.all([sa.ready, sb.ready]);
  const joinA = await sa.call('table:join', { code });
  assert.deepEqual(joinA.quickChat, ['Check de caballero', 'Te recomiendo irte', 'Te chingué', 'Farol histórico', 'Farol', '¿Vas de farol, verdad?', 'Cagón', 'Mete gay']);
  assert.ok(joinA.quickChat.includes('¿Vas de farol, verdad?'));
  await sb.call('table:join', { code });

  // chat rápido y libre
  let ack = await sb.call('table:chat', { quick: 5 });
  assert.ok(ack.ok, ack.error);
  ack = await sa.call('table:chat', { text: '  <b>hola</b> mesa  ' });
  assert.ok(ack.ok);
  await until(() => chatA.length === 2 && chatB.length === 2, 2000, 'mensajes de chat');
  assert.equal(chatA[0].text, '¿Vas de farol, verdad?');
  assert.equal(chatA[0].username, 'tomi');
  assert.equal(chatB[1].text, '<b>hola</b> mesa', 'el texto viaja tal cual; el cliente lo escapa al mostrarlo');
  assert.equal((await sa.call('table:chat', { text: '' })).ok, false);
  assert.equal((await sa.call('table:chat', { text: 'x'.repeat(201) })).ok, false);
  assert.equal((await sa.call('table:chat', { quick: 99 })).ok, false);
  // anti-spam
  let blocked = false;
  for (let i = 0; i < 8; i++) if (!(await sa.call('table:chat', { text: `spam ${i}` })).ok) blocked = true;
  assert.ok(blocked, 'limita mensajes muy seguidos');
  // quien entra después recibe el historial reciente
  const sb2 = b.socket(); await sb2.ready;
  const j2 = await sb2.call('table:join', { code });
  assert.ok(j2.chat.length >= 2);
  sb2.close();

  // mano: el primero en hablar se retira, el otro gana sin showdown
  await sa.call('table:sit', { amount: 500, requestId: 'sofi-sit-01' });
  await sb.call('table:sit', { amount: 500, requestId: 'tomi-sit-01' });
  await sa.call('table:ready', { ready: true }); await sb.call('table:ready', { ready: true });
  assert.ok((await sa.call('table:start')).ok);
  await until(() => sa.state && sa.state.hand && sb.state && sb.state.hand, 2000, 'mano');
  assert.equal((await sa.call('table:show')).ok, false, 'no se puede mostrar durante la mano');
  const turn = sa.state.hand.turnSeat === sa.state.mySeat ? sa : sb;
  const winner = turn === sa ? sb : sa;
  const myCards = winner.state.seats[winner.state.mySeat].cards;
  ack = await turn.call('table:action', { type: 'fold', turnId: turn.state.hand.turnId, actionId: rid() });
  assert.ok(ack.ok, ack.error);
  await until(() => turn.state.lastResult && !turn.state.hand && winner.state.lastResult, 2000, 'resultado');
  assert.equal(turn.state.lastResult.type, 'uncontested');
  assert.equal(turn.state.seats[winner.state.mySeat].cards, null, 'sin mostrar, las cartas siguen ocultas');
  assert.equal(winner.state.canShowCards, true);
  ack = await winner.call('table:show');
  assert.ok(ack.ok, ack.error);
  await until(() => turn.state.seats[winner.state.mySeat].cards, 2000, 'cartas reveladas');
  assert.deepEqual(turn.state.seats[winner.state.mySeat].cards, myCards);
  assert.equal(winner.state.canShowCards, false);
  // el que se retiró también puede mostrar las suyas
  assert.equal(turn.state.canShowCards, true);
  assert.ok((await turn.call('table:show')).ok);
  await until(() => winner.state.seats[turn.state.mySeat].cards, 2000, 'cartas del retirado');
  // queda registrado en el historial
  const r = await a.get(`/api/history/${sa.state.sessionId}`);
  assert.equal(r.data.session.hands[0].shown.length, 2);
});

test('respaldo externo: los datos sobreviven a un servidor sin disco', async () => {
  const os = require('node:os');
  const path = require('node:path');
  const fs = require('node:fs');
  const { restoreSnapshot } = require('../server/persist');
  // almacenamiento falso que imita a Postgres
  let stored = null; let saves = 0;
  const store = { async load() { return stored; }, async save(b) { stored = Buffer.from(b); saves++; } };
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-a-'));
  let inst = createApp({ dbFile: path.join(dir1, 'p.db'), store, backupMs: 50 });
  let base = `http://127.0.0.1:${await inst.listen(0)}`;
  const c = client(base);
  let r = await c.post('/api/auth/name', { username: 'persistente' });
  const code = r.data.user.code;
  await until(() => saves > 0, 3000, 'copia periódica');
  await c.post('/api/tables', { name: 'Persistida', maxPlayers: 2, startingStack: 500, smallBlind: 1, bigBlind: 2, turnSeconds: 30, allowRebuy: false, maxBuyin: 500 });
  await inst.close(); // copia final al apagarse
  fs.rmSync(dir1, { recursive: true, force: true }); // el "disco" se pierde

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-b-'));
  const file2 = path.join(dir2, 'p.db');
  assert.equal(await restoreSnapshot(store, file2), true);
  inst = createApp({ dbFile: file2, store, backupMs: 50 });
  base = `http://127.0.0.1:${await inst.listen(0)}`;
  const c2 = client(base);
  r = await c2.post('/api/auth/name', { username: 'persistente' });
  assert.equal(r.status, 200);
  assert.equal(r.data.user.code, code, 'mismo código de jugador');
  r = await c2.get('/api/tables');
  assert.equal(r.data.tables[0].name, 'Persistida');
  await inst.close();
  fs.rmSync(dir2, { recursive: true, force: true });
});

test('no se puede entrar sin cuenta (sin modo invitado)', async () => {
  const inst = createApp({ dbFile: ':memory:' });
  const base = `http://127.0.0.1:${await inst.listen(0)}`;
  const r = await client(base).post('/api/auth/guest', { username: 'Pepe' });
  assert.equal(r.status, 404);
  const me = await client(base).get('/api/tables');
  assert.equal(me.status, 401, 'sin sesión no se ve nada');
  await inst.close();
});

test('liquidación: quién le paga a quién', () => {
  const { settle } = require('../server/history');
  const P = (username, balance) => ({ username, code: username, balance });
  // André cargó 30 y quedó con 100 (+70); Beto -50; Caro -20
  const pay = settle([P('André', 70), P('Beto', -50), P('Caro', -20)]);
  assert.deepEqual(pay.map((x) => [x.from, x.to, x.amount]), [['Beto', 'André', 50], ['Caro', 'André', 20]]);
  const pay2 = settle([P('A', 60), P('B', 40), P('C', -70), P('D', -30)]);
  const total = (who, key) => pay2.filter((x) => x[key] === who).reduce((a, x) => a + x.amount, 0);
  assert.equal(total('A', 'to'), 60);
  assert.equal(total('B', 'to'), 40);
  assert.equal(total('C', 'from'), 70);
  assert.equal(total('D', 'from'), 30);
  assert.deepEqual(settle([P('A', 0), P('B', 0)]), []);
});

test('mesa sin ciegas, personaje y cuentas en vivo', async (t) => {
  const inst = createApp({ dbFile: ':memory:', resultDelayMs: 60000, graceMs: 60000, sweepMs: 1000 });
  const base = `http://127.0.0.1:${await inst.listen(0)}`;
  const a = client(base); const b = client(base);
  await a.post('/api/auth/name', { username: 'andre' });
  await b.post('/api/auth/name', { username: 'beto' });

  // personaje: solo valores de la lista
  let r = await a.get('/api/me');
  assert.ok(r.data.avatarOptions.hat.includes('vaquero'));
  assert.equal(r.data.user.avatarSet, false);
  r = await a.post('/api/avatar', { skin: r.data.avatarOptions.skin[4], hat: 'vaquero', glasses: 'sol', beard: 'bigote', hair: 'rulos', hairColor: '<script>' });
  assert.equal(r.status, 200);
  assert.equal(r.data.avatar.hat, 'vaquero');
  assert.notEqual(r.data.avatar.hairColor, '<script>', 'valores inventados se descartan');
  r = await a.get('/api/me');
  assert.equal(r.data.user.avatarSet, true);

  // mesa sin ciegas
  r = await a.post('/api/tables', { name: 'Sin ciegas', maxPlayers: 4, startingStack: 30, useBlinds: false, turnSeconds: 30, allowRebuy: true, maxBuyin: 200 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.table.useBlinds, false);
  assert.equal(r.data.table.bigBlind, 0);
  const code = r.data.table.code;
  const sa = a.socket(); const sb = b.socket();
  t.after(async () => { sa.close(); sb.close(); await inst.close(); });
  await Promise.all([sa.ready, sb.ready]);
  await sa.call('table:join', { code }); await sb.call('table:join', { code });
  assert.ok((await sa.call('table:sit', { amount: 30, requestId: 'andre-sit-1' })).ok);
  assert.ok((await sb.call('table:sit', { amount: 30, requestId: 'beto-sit-01' })).ok);
  await until(() => sb.state && sb.state.seats.filter(Boolean).length === 2, 2000, 'dos sentados');
  assert.equal(sb.state.seats[sa.state.mySeat].avatar.hat, 'vaquero', 'los demás ven el personaje');
  // recargas antes de empezar: 20, 50, 10
  for (const [amt, id] of [[20, 'r-0000001'], [50, 'r-0000002'], [10, 'r-0000003']]) {
    assert.ok((await sa.call('table:rebuy', { amount: amt, requestId: id })).ok);
  }
  await sa.call('table:ready', { ready: true }); await sb.call('table:ready', { ready: true });
  assert.ok((await sa.call('table:start')).ok);
  await until(() => sa.state.hand, 2000, 'mano');
  assert.equal(sa.state.hand.sbSeat, null);
  assert.equal(sa.state.hand.totalPot, 0, 'nadie pone ciegas');
  const first = sa.state.hand.turnSeat === sa.state.mySeat ? sa : sb;
  await until(() => first.state.hand && first.state.hand.legal, 2000, 'estado del primero');
  assert.equal(first.state.hand.legal.minTo, 1);
  // B se retira enseguida si le toca; si no, A apuesta y B se retira
  if (first === sa) {
    await sa.call('table:action', { type: 'bet', amount: 5, turnId: sa.state.hand.turnId, actionId: rid() });
    await until(() => sb.state.hand && sb.state.hand.turnSeat === sb.state.mySeat, 2000, 'turno B');
  }
  await until(() => sb.state.hand && sb.state.hand.turnSeat === sb.state.mySeat && sb.state.hand.legal, 2000, 'turno de B sincronizado');
  const f = await sb.call('table:action', { type: 'fold', turnId: sb.state.hand.turnId, actionId: rid() });
  assert.ok(f.ok, f.error);
  await until(() => sa.state.lastResult, 2000, 'resultado');

  // cuentas en vivo, visibles para todos los de la mesa
  const acc = (await sb.call('table:accounts')).accounts;
  const pa = acc.players.find((p) => p.username === 'andre');
  const pb = acc.players.find((p) => p.username === 'beto');
  assert.equal(pa.initial, 30);
  assert.deepEqual(pa.reloads.map((x) => x.amount), [20, 50, 10]);
  assert.equal(pa.reloadCount, 3);
  assert.equal(pa.totalLoaded, 110);
  assert.equal(pa.balance + pb.balance, 0);
  if (pb.balance < 0) assert.deepEqual(acc.payments.map((x) => [x.from, x.to, x.amount]), [['beto', 'andre', -pb.balance]]);

  // al cerrar la mesa todos reciben las cuentas finales
  const closed = new Promise((res) => sb.once('table:closed', res));
  assert.ok((await sa.call('table:close')).ok);
  const msg = await closed;
  assert.equal(msg.accounts.players.length, 2);
  r = await b.get(`/api/history/${acc.sessionId}`);
  assert.ok(Array.isArray(r.data.session.payments));
  assert.equal(r.data.session.players.find((p) => p.username === 'andre').reloadCount, 3);
});

test('entrar solo con el nombre: los registros se guardan por nombre y la sesión queda guardada', async (t) => {
  const inst = createApp({ dbFile: ':memory:', resultDelayMs: 60000, graceMs: 60000, sweepMs: 1000 });
  const base = `http://127.0.0.1:${await inst.listen(0)}`;
  const a = client(base); const b = client(base);
  // una cuenta que en la versión 1.01 le puso contraseña: ahora entra solo con el nombre y es la misma
  const { createAuth } = require('../server/auth');
  const au = createAuth(inst.db);
  const withPw = au.register({ username: 'Andre', password: 'clave1234' }).user;
  let r = await a.post('/api/auth/name', { username: 'andre' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.user.id, withPw.id, 'es el mismo registro: no se pierde nada');
  assert.equal(r.data.user.username, 'Andre');
  r = await client(base).post('/api/auth/check', { username: 'Andre' });
  assert.equal(r.status, 404, 'ya no se piden contraseñas');
  r = await b.post('/api/auth/name', { username: 'Beto' });
  assert.equal(r.status, 200);
  r = await a.get('/api/me');
  assert.equal(r.data.user.username, 'Andre', 'queda guardado en el navegador');
  const code = (await a.post('/api/tables', { name: 'Viernes', maxPlayers: 4, startingStack: 30, smallBlind: 1, bigBlind: 2, turnSeconds: 30, allowRebuy: true, maxBuyin: 300 })).data.table.code;
  const sa = a.socket(); const sb = b.socket();
  t.after(async () => { sa.close(); sb.close(); await inst.close(); });
  const accA = []; const accB = [];
  sa.on('table:accounts', (x) => accA.push(x)); sb.on('table:accounts', (x) => accB.push(x));
  await Promise.all([sa.ready, sb.ready]);
  await sa.call('table:join', { code }); await sb.call('table:join', { code });
  r = await client(base).post('/api/auth/name', { username: 'Andre' });
  assert.equal(r.status, 409, 'si está conectado, nadie más puede entrar con su nombre');
  await sa.call('table:sit', { amount: 30, requestId: 'andre-sit-1' });
  await sb.call('table:sit', { amount: 30, requestId: 'beto-sit-01' });
  await sb.call('table:rebuy', { amount: 20, requestId: 'beto-rb-001' });
  await until(() => accB.some((x) => x.players.some((p) => p.username === 'Beto' && p.reloadCount === 1)), 2000, 'cuentas con la carga');
  assert.equal(accA[accA.length - 1].tableName, 'Viernes');
  await sa.call('table:ready', { ready: true }); await sb.call('table:ready', { ready: true });
  await sa.call('table:start');
  await until(() => sa.state && sa.state.hand && sb.state && sb.state.hand, 2000, 'mano');
  const n = accA.length;
  const turn = sa.state.hand.turnSeat === sa.state.mySeat ? sa : sb;
  await until(() => turn.state.hand && turn.state.hand.legal, 2000, 'turno');
  await turn.call('table:action', { type: 'fold', turnId: turn.state.hand.turnId, actionId: rid() });
  await until(() => accA.length > n, 2000, 'cuentas tras la mano');
  const last = accA[accA.length - 1];
  assert.equal(last.players.reduce((x, p) => x + p.balance, 0), 0);
  // el último que se levanta cierra la sesión: llega la cuenta final
  await sa.call('table:leave'); await sb.call('table:leave');
  await until(() => accB.some((x) => x.endedAt), 2000, 'cuenta final');
  // apartado Cuenta: todo el historial, incluido lo jugado
  const accA2 = (await a.get('/api/account')).data.account;
  const accB2 = (await b.get('/api/account')).data.account;
  assert.equal(accA2.username, 'Andre');
  assert.equal(accA2.results.length, 1);
  assert.equal(accA2.totals.net + accB2.totals.net, 0, 'lo que gana uno lo pierde el otro');
  assert.equal(accA2.hands.played, 1);
  const winner = accA2.totals.net > 0 ? accA2 : accB2; const loser = winner === accA2 ? accB2 : accA2;
  assert.equal(loser.rival && loser.rival.username, winner.username, 'el mayor rival es el que más le ganó');
  assert.equal(winner.victim && winner.victim.username, loser.username);
});

test('mesa con solo SB', async () => {
  const inst = createApp({ dbFile: ':memory:' });
  const base = `http://127.0.0.1:${await inst.listen(0)}`;
  const a = client(base);
  await a.post('/api/auth/name', { username: 'Andre' });
  let r = await a.post('/api/tables', { name: 'SB', maxPlayers: 6, startingStack: 5, blindMode: 'sb', smallBlind: 1, turnSeconds: 30, allowRebuy: true, maxBuyin: 100 });
  assert.equal(r.status, 400, 'entrada mínima: 10 SB');
  r = await a.post('/api/tables', { name: 'SB', maxPlayers: 6, startingStack: 30, blindMode: 'sb', smallBlind: 1, turnSeconds: 30, allowRebuy: true, maxBuyin: 100 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.table.blindMode, 'sb');
  assert.equal(r.data.table.smallBlind, 1);
  assert.equal(r.data.table.bigBlind, 0);
  await inst.close();
});

test('bono 7-2: quien gana con 7 y 2 cobra Bs 1 de cada jugador', async (t) => {
  const inst = createApp({ dbFile: ':memory:', resultDelayMs: 60000, graceMs: 60000, sweepMs: 1000 });
  const base = `http://127.0.0.1:${await inst.listen(0)}`;
  const cs = [client(base), client(base), client(base)];
  const names = ['Andre', 'Benja', 'Caro'];
  for (let i = 0; i < 3; i++) await cs[i].post('/api/auth/name', { username: names[i] });
  let r = await cs[0].post('/api/tables', { name: 'Siete dos', maxPlayers: 4, startingStack: 30, blindMode: 'sb', smallBlind: 1, turnSeconds: 30, allowRebuy: false, maxBuyin: 100, bonus72: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.table.bonus72, true);
  const code = r.data.table.code;
  const ss = cs.map((c) => c.socket());
  t.after(async () => { ss.forEach((s) => s.close()); await inst.close(); });
  await Promise.all(ss.map((s) => s.ready));
  for (let i = 0; i < 3; i++) { await ss[i].call('table:join', { code }); await ss[i].call('table:sit', { amount: 30, requestId: `sit-7-2-00${i}` }); await ss[i].call('table:ready', { ready: true }); }
  assert.ok((await ss[0].call('table:start')).ok);
  await until(() => ss.every((s) => s.state && s.state.hand), 2000, 'mano');
  // se fuerza la mano del primero en hablar: 7 y 2
  const room = inst.tables.roomByCode(code);
  const first = room.hand.turnSeat;
  room.hand.player(first).hole = ['7h', '2c'];
  const sockOf = (seat) => ss.find((s) => s.state.mySeat === seat);
  // el del 7-2 sube y los demás se retiran: gana sin showdown
  const w = sockOf(first);
  let ack = await w.call('table:action', { type: 'raise', amount: 5, turnId: room.turnId, actionId: rid() });
  assert.ok(ack.ok, ack.error);
  for (let k = 0; k < 2; k++) {
    const seat = room.hand.turnSeat;
    ack = await sockOf(seat).call('table:action', { type: 'fold', turnId: room.turnId, actionId: rid() });
    assert.ok(ack.ok, ack.error);
  }
  await until(() => ss.every((s) => s.state.lastResult), 2000, 'resultado');
  const lr = ss[0].state.lastResult;
  assert.equal(lr.bonus72.length, 1);
  assert.equal(lr.bonus72[0].amount, 2, 'Bs 1 de cada uno de los otros dos');
  assert.equal(lr.bonus72[0].seat, first);
  assert.ok(lr.shown.some((x) => x.seat === first), 'se muestra el 7-2');
  const total = ss[0].state.seats.filter(Boolean).reduce((a, s) => a + s.stack, 0);
  assert.equal(total, 90, 'el total de Bs no cambia');
  const acc = (await ss[0].call('table:accounts')).accounts;
  assert.equal(acc.players.reduce((a, p) => a + p.balance, 0), 0);
});

test('si la base de respaldo falla, el servidor arranca igual y no pisa la copia', async () => {
  const os = require('node:os');
  const path = require('node:path');
  const fs = require('node:fs');
  const { restoreWithRetries } = require('../server/persist');
  let saves = 0; let loads = 0;
  const broken = { async load() { loads++; throw new Error('getaddrinfo ENOTFOUND'); }, async save() { saves++; } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-x-'));
  const ok = await restoreWithRetries(broken, path.join(dir, 'p.db'), { tries: 2, waitMs: 10 });
  assert.equal(ok, false);
  assert.equal(loads, 2, 'reintenta');
  const inst = createApp({ dbFile: path.join(dir, 'p.db'), backupStatus: 'sin conexión' });
  const base = `http://127.0.0.1:${await inst.listen(0)}`;
  const r = await client(base).get('/healthz');
  assert.equal(r.data.ok, true);
  assert.equal(r.data.respaldo, 'sin conexión');
  const e = await client(base).post('/api/auth/name', { username: 'Andre' });
  assert.equal(e.status, 200, 'se puede entrar igual');
  await inst.close();
  assert.equal(saves, 0, 'no sube una base vacía encima de la copia buena');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('votación para expulsar: solo el creador la abre, 70% decide y el expulsado puede volver', async (t) => {
  const inst = createApp({ dbFile: ':memory:', resultDelayMs: 60000, graceMs: 60000, sweepMs: 1000, voteMs: 400 });
  const base = `http://127.0.0.1:${await inst.listen(0)}`;
  const names = ['Dueno', 'Benja', 'Caro', 'Dani'];
  const cs = names.map(() => client(base));
  for (let i = 0; i < 4; i++) await cs[i].post('/api/auth/name', { username: names[i] });
  const code = (await cs[0].post('/api/tables', { name: 'Votos', maxPlayers: 6, startingStack: 30, blindMode: 'sb', smallBlind: 1, turnSeconds: 30, allowRebuy: true, maxBuyin: 100 })).data.table.code;
  const ss = cs.map((c) => c.socket());
  t.after(async () => { ss.forEach((s) => s.close()); await inst.close(); });
  const chats = [];
  ss[0].on('table:chat', (m) => chats.push(m));
  const kicked = [];
  ss[1].on('table:event', (e) => { if (e.kind === 'kicked') kicked.push(e); });
  await Promise.all(ss.map((s) => s.ready));
  for (let i = 0; i < 4; i++) { await ss[i].call('table:join', { code }); assert.ok((await ss[i].call('table:sit', { amount: 30, requestId: `vote-sit-0${i}` })).ok); }
  await until(() => ss.every((s) => s.state && s.state.seats.filter(Boolean).length === 4), 2000, 'cuatro sentados');
  const seatOf = (i) => ss[i].state.mySeat;

  // solo el creador puede abrir la votación
  let ack = await ss[2].call('table:vote-start', { seat: seatOf(1) });
  assert.equal(ack.ok, false);
  ack = await ss[0].call('table:vote-start', { seat: seatOf(0) });
  assert.equal(ack.ok, false, 'no puede expulsarse a sí mismo');

  // votación 1: 3 votantes (sin el votado), hacen falta 3 (70% de 3 = 2,1 → 3). Un "no" alcanza para que no se pueda llegar.
  ack = await ss[0].call('table:vote-start', { seat: seatOf(1) });
  assert.ok(ack.ok, ack.error);
  await until(() => ss[1].state.vote, 2000, 'todos ven la votación');
  assert.equal(ss[1].state.vote.isTarget, true);
  assert.equal(ss[1].state.vote.canVote, false, 'el votado no vota');
  assert.equal(ss[2].state.vote.needed, 3);
  assert.equal((await ss[0].call('table:vote-start', { seat: seatOf(2) })).ok, false, 'una votación por vez');
  const vid = ss[2].state.vote.id;
  assert.ok((await ss[0].call('table:vote', { voteId: vid, yes: true })).ok);
  assert.equal((await ss[0].call('table:vote', { voteId: vid, yes: true })).ok, false, 'un voto por persona');
  assert.equal((await ss[1].call('table:vote', { voteId: vid, yes: false })).ok, false);
  assert.ok((await ss[2].call('table:vote', { voteId: vid, yes: false })).ok);
  await until(() => !ss[0].state.vote, 2000, 'votación terminada');
  assert.ok(ss[0].state.seats[seatOf(1)], 'no fue expulsado');
  assert.ok(chats.some((m) => m.system && /no fue expulsado/.test(m.text)));

  // votación 2: todos sí → expulsado
  const benjaSeat = seatOf(1);
  ack = await ss[0].call('table:vote-start', { seat: benjaSeat });
  await until(() => ss[2].state.vote && ss[2].state.vote.id !== vid, 2000, 'nueva votación');
  const vid2 = ss[2].state.vote.id;
  for (const i of [0, 2, 3]) assert.ok((await ss[i].call('table:vote', { voteId: vid2, yes: true })).ok);
  await until(() => kicked.length === 1 && !ss[0].state.seats[benjaSeat], 2000, 'expulsado');
  assert.equal(ss[1].state.mySeat, null, 'el expulsado queda mirando');
  assert.ok(chats.some((m) => m.system && /fue expulsado/.test(m.text)));
  // sus Bs quedan en las cuentas como retirados
  const acc = (await ss[0].call('table:accounts')).accounts;
  assert.equal(acc.players.find((p) => p.username === 'Benja').withdrawn, 30);
  // puede volver a entrar sin problema
  ack = await ss[1].call('table:sit', { amount: 30, requestId: 'vote-sit-volver' });
  assert.ok(ack.ok, ack.error);

  // votación 3: nadie vota → se vence el tiempo y no se expulsa
  ack = await ss[0].call('table:vote-start', { seat: seatOf(3) });
  assert.ok(ack.ok);
  await until(() => chats.some((m) => m.system && /se terminó el tiempo/.test(m.text)), 3000, 'vencimiento');
  assert.ok(ss[0].state.seats[seatOf(3)]);
});

test('torneo: inscripción, niveles, pausa, eliminaciones, premios y cuentas', async (t) => {
  const T = require('../server/tournament');
  // validaciones y reglas puras
  assert.deepEqual(T.prizeAmounts(800, [50, 30, 20]), [400, 240, 160]);
  assert.deepEqual(T.prizeAmounts(700, [45, 35, 20]), [315, 245, 140], 'lo que sobra por redondeo va al 1.º');
  assert.deepEqual(T.blindLevels({ blindMode: 'both', smallBlind: 10, bigBlind: 20 }, 4).map((l) => [l.sb, l.bb]), [[10, 20], [15, 30], [20, 40], [30, 60]]);
  assert.deepEqual(T.blindLevels({ blindMode: 'sb', smallBlind: 1 }, 3).map((l) => [l.sb, l.bb]), [[1, 0], [2, 0], [3, 0]]);
  assert.deepEqual(T.effectivePayouts([50, 30, 20], 3), [65, 35], 'con 3 jugadores cobran 2');

  const inst = createApp({ dbFile: ':memory:', resultDelayMs: 80, graceMs: 60000, sweepMs: 1000 });
  const base = `http://127.0.0.1:${await inst.listen(0)}`;
  const names = ['Andre', 'Benja', 'Caro', 'Dani'];
  const cs = names.map(() => client(base));
  for (let i = 0; i < 4; i++) await cs[i].post('/api/auth/name', { username: names[i] });
  const cfg = { name: 'Copa', maxPlayers: 4, entry: 100, startingChips: 400, blindMode: 'both', smallBlind: 10, bigBlind: 20, levelMinutes: 10, turnSeconds: 30, bonus72: false, payouts: [50, 30, 20] };
  let r = await cs[0].post('/api/tournaments', { ...cfg, payouts: [50, 30] });
  assert.equal(r.status, 400, 'los porcentajes tienen que sumar 100');
  r = await cs[0].post('/api/tournaments', { ...cfg, payouts: [30, 30, 20, 20] });
  assert.equal(r.status, 400, 'no pueden cobrar todos');
  r = await cs[0].post('/api/tournaments', { ...cfg, startingChips: 100 });
  assert.equal(r.status, 400, 'fichas: al menos 20 big blinds');
  r = await cs[0].post('/api/tournaments', cfg);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.table.tournament.estimatedPool, 400);
  assert.deepEqual(r.data.table.tournament.estimatedPrizes, [200, 120, 80]);
  const code = r.data.table.code;
  r = await cs[1].get(`/api/tables/${code}`);
  assert.equal(r.data.table.tournamentStatus, 'registro');

  const ss = cs.map((c) => c.socket());
  t.after(async () => { ss.forEach((s) => s.close()); await inst.close(); });
  const chats = [];
  ss[0].on('table:chat', (m) => chats.push(m.text));
  let ended = null;
  ss[1].on('table:tournament-end', (x) => { ended = x; });
  await Promise.all(ss.map((s) => s.ready));
  for (let i = 0; i < 4; i++) {
    await ss[i].call('table:join', { code });
    const a = await ss[i].call('table:sit', { amount: 5, requestId: `t-sit-000${i}` });
    assert.ok(a.ok, a.error);
  }
  await until(() => ss[0].state && ss[0].state.seats.filter(Boolean).length === 4, 2000, 'inscriptos');
  assert.ok(ss[0].state.seats.filter(Boolean).every((x) => x.stack === 400), 'todos con las mismas fichas');
  assert.equal(ss[0].state.tournament.pool, 400);
  for (const s of ss) await s.call('table:ready', { ready: true });
  assert.equal((await ss[1].call('table:start')).ok, false, 'solo el creador inicia');
  assert.ok((await ss[0].call('table:start')).ok);
  await until(() => ss[0].state.tournament.status === 'jugando' && ss[0].state.hand, 2000, 'en juego');
  const room = inst.tables.roomByCode(code);
  assert.deepEqual(room.ts.prizes, [200, 120, 80]);
  assert.equal(ss[0].state.hand.sbSeat != null, true);
  assert.equal((await ss[1].call('table:rebuy', { amount: 100, requestId: 'no-rebuy-01' })).ok, false, 'sin recargas');
  const late = client(base); await late.post('/api/auth/name', { username: 'Tarde' });
  const sl = late.socket(); await sl.ready; await sl.call('table:join', { code });
  assert.equal((await sl.call('table:sit', { amount: 400, requestId: 'late-sit-01' })).ok, false, 'no se entra con el torneo empezado');
  sl.close();

  // pausa: solo el creador; el reloj se frena
  assert.equal((await ss[1].call('table:pause', { paused: true })).ok, false);
  assert.ok((await ss[0].call('table:pause', { paused: true })).ok);
  const e1 = room._elapsed(); await sleep(150);
  assert.equal(room._elapsed(), e1, 'en pausa no corre el reloj');
  assert.ok((await ss[0].call('table:pause', { paused: false })).ok);
  // sube el nivel: se simula que pasaron 10 minutos de juego
  room.ts.elapsedMs += 10 * 60000;
  room.broadcast();
  await until(() => ss[0].state.tournament.level === 2, 3000, 'nivel 2');
  assert.equal(ss[0].state.tournament.sb, 15);

  // Dani abandona → queda eliminado (4.º, sin premio)
  const daniSeat = ss[3].state.mySeat;
  assert.ok((await ss[3].call('table:leave')).ok);

  // el resto juega todo-al-medio hasta que quede uno
  const sockByName = { Andre: ss[0], Benja: ss[1], Caro: ss[2] };
  for (let guard = 0; guard < 400 && !ended; guard++) {
    const h = room.hand;
    if (!h || h.finished || h.turnSeat == null) { await sleep(40); continue; }
    const seat = room.seats[h.turnSeat];
    const L = h.legalActions(h.turnSeat);
    const type = L.canAllIn ? 'allin' : L.canCall ? 'call' : 'check';
    await sockByName[seat.username].call('table:action', { type, turnId: room.turnId, actionId: rid() });
  }
  await until(() => ended, 8000, 'fin del torneo');
  assert.equal(room.ts.eliminated.find((e) => e.username === 'Dani').place, 4, 'el que abandona queda eliminado');
  const acc = ended.accounts;
  assert.equal(acc.tournament.status, 'terminado');
  const byPlace = acc.players.slice().sort((a, b) => a.place - b.place);
  assert.deepEqual(byPlace.map((p) => p.place), [1, 2, 3, 4]);
  assert.deepEqual(byPlace.map((p) => p.prize), [200, 120, 80, 0]);
  assert.deepEqual(byPlace.map((p) => p.balance), [100, 20, -20, -100]);
  assert.equal(acc.payments.reduce((a, p) => a + p.amount, 0), 120, 'pagan los que pierden');
  assert.ok(chats.some((x) => /ganó el torneo/.test(x)));
  assert.ok(chats.some((x) => /Burbuja/.test(x)), 'aviso de burbuja');
  r = await cs[2].get(`/api/history/${acc.sessionId}`);
  assert.equal(r.data.session.tournament.status, 'terminado');
  assert.equal(daniSeat != null, true);
  // apartado Cuenta: torneos ganados y resultado del torneo
  for (const p of byPlace) {
    const st = (await cs[names.indexOf(p.username)].get('/api/account')).data.account;
    assert.equal(st.tournaments.played, 1);
    assert.equal(st.tournaments.won, p.place === 1 ? 1 : 0);
    assert.equal(st.totals.net, p.balance);
  }
});

test('all-in: se muestran las cartas y se reparte el resto de a una calle', async (t) => {
  const inst = createApp({ dbFile: ':memory:', resultDelayMs: 60000, graceMs: 60000, sweepMs: 1000, runoutMs: 250 });
  const base = `http://127.0.0.1:${await inst.listen(0)}`;
  const a = client(base); const b = client(base);
  await a.post('/api/auth/name', { username: 'Andre' });
  await b.post('/api/auth/name', { username: 'Benja' });
  const r = await a.post('/api/tables', { name: 'AllIn', maxPlayers: 4, blindMode: 'both', smallBlind: 1, bigBlind: 2, startingStack: 40, turnSeconds: 30, allowRebuy: true, maxBuyin: 200, bonus72: false });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const code = r.data.table.code;
  const sa = a.socket(); const sb = b.socket();
  t.after(async () => { sa.close(); sb.close(); await inst.close(); });
  await Promise.all([sa.ready, sb.ready]);
  for (const [s, i] of [[sa, 0], [sb, 1]]) {
    await s.call('table:join', { code });
    assert.ok((await s.call('table:sit', { amount: 40, requestId: `ai-sit-000${i}` })).ok);
    await s.call('table:ready', { ready: true });
  }
  assert.ok((await sa.call('table:start')).ok);
  await until(() => sa.state && sa.state.hand && sa.state.hand.turnSeat != null, 3000, 'mano');
  const sockOf = (seat) => (sa.state.mySeat === seat ? sa : sb);
  let st = sa.state;
  let ack = await sockOf(st.hand.turnSeat).call('table:action', { type: 'allin', turnId: st.hand.turnId, actionId: rid() });
  assert.ok(ack.ok, ack.error);
  await until(() => sa.state.hand && sa.state.hand.turnSeat != null && sa.state.hand.legal == null || (sa.state.hand && sa.state.hand.turnSeat !== st.hand.turnSeat), 2000, 'turno del otro');
  st = sa.state;
  ack = await sockOf(st.hand.turnSeat).call('table:action', { type: 'call', turnId: st.hand.turnId, actionId: rid() });
  assert.ok(ack.ok, ack.error);

  // fase de cartas: las dos manos a la vista, sin turno y sin ganador todavía
  await until(() => sa.state.hand && sa.state.hand.runout, 2000, 'fase de all-in');
  const rs = sa.state;
  assert.equal(rs.hand.board.length, 0, 'todavía no salió el flop');
  assert.equal(rs.hand.turnSeat, null);
  assert.equal(rs.lastResult, null, 'no se anuncia el ganador antes de tiempo');
  assert.ok(rs.seats.filter(Boolean).every((x) => x.cards && x.cards.length === 2), 'se ven las cartas de los dos');
  assert.ok(rs.seats.filter(Boolean).every((x) => x.stack === 0), 'no se ve quién cobró');
  assert.equal((await sa.call('table:close')).ok, false, 'no se cierra a mitad del all-in');
  const lens = new Set();
  await until(() => { if (sa.state.hand) lens.add(sa.state.hand.board.length); return sa.state.lastResult; }, 5000, 'resultado');
  assert.deepEqual([...lens].sort(), [0, 3, 4, 5], 'flop, turn y river por separado');
  assert.equal(sa.state.lastResult.board.length, 5);
  assert.equal(sa.state.seats.filter(Boolean).reduce((s, x) => s + x.stack, 0), 80, 'las fichas no se pierden');
});

test('torneo con recompras: solo al quedarse sin fichas, la entrada completa, van al pozo y vencen a los 15 minutos', async (t) => {
  const inst = createApp({ dbFile: ':memory:', resultDelayMs: 60, graceMs: 60000, sweepMs: 1000, rebuyDecisionMs: 1500, runoutMs: 20 });
  const base = `http://127.0.0.1:${await inst.listen(0)}`;
  const names = ['Andre', 'Benja', 'Caro'];
  const cs = names.map(() => client(base));
  for (let i = 0; i < 3; i++) await cs[i].post('/api/auth/name', { username: names[i] });
  const cfg = { name: 'Copa R', maxPlayers: 3, entry: 100, startingChips: 400, blindMode: 'both', smallBlind: 10, bigBlind: 20, levelMinutes: 10, turnSeconds: 30, bonus72: false, payouts: [65, 35], rebuyMinutes: 15 };
  let r = await cs[0].post('/api/tournaments', { ...cfg, rebuyMinutes: 7 });
  assert.equal(r.status, 400, 'período de recompras inválido');
  r = await cs[0].post('/api/tournaments', cfg);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.table.tournament.rebuyMinutes, 15);
  const code = r.data.table.code;
  const ss = cs.map((c) => c.socket());
  t.after(async () => { ss.forEach((s) => s.close()); await inst.close(); });
  const chats = [];
  ss[0].on('table:chat', (m) => chats.push(m.text));
  let ended = null;
  ss[1].on('table:tournament-end', (x) => { ended = x; });
  await Promise.all(ss.map((s) => s.ready));
  for (let i = 0; i < 3; i++) { await ss[i].call('table:join', { code }); await ss[i].call('table:sit', { amount: 1, requestId: `r-sit-000${i}` }); }
  for (const s of ss) await s.call('table:ready', { ready: true });
  assert.ok((await ss[0].call('table:start')).ok);
  const room = inst.tables.roomByCode(code);
  await until(() => ss[0].state.tournament.status === 'jugando' && ss[0].state.hand, 2000, 'en juego');
  assert.equal(room.ts.pool, 300);
  assert.equal(ss[0].state.tournament.rebuy.open, true);
  assert.ok(ss[0].state.tournament.rebuy.leftMs > 14 * 60000);
  // con las fichas iniciales completas no se puede recomprar
  const full = room.seats.findIndex((x) => x && x.stack >= 400 && !room.hand.player(room.seats.indexOf(x)).bet);
  if (full >= 0) {
    const sock = ss[names.indexOf(room.seats[full].username)];
    const a = await sock.call('table:t-rebuy', { requestId: rid() });
    assert.equal(a.ok, false, 'con las fichas iniciales no se recompra');
  }
  const sockOf = (uid) => ss[names.indexOf(room.seats[room.seatOf(uid)].username)];
  let acting = true;
  const play = async (cond, label) => {
    for (let g = 0; g < 600; g++) {
      if (cond()) return;
      const h = room.hand;
      if (acting && h && !h.finished && h.turnSeat != null && !room.runout) {
        const seat = room.seats[h.turnSeat];
        const L = h.legalActions(h.turnSeat);
        const type = L.canAllIn ? 'allin' : L.canCall ? 'call' : 'check';
        await ss[names.indexOf(seat.username)].call('table:action', { type, turnId: room.turnId, actionId: rid() });
      } else await sleep(20);
    }
    throw new Error(`No se llegó a: ${label} ` + JSON.stringify({ hand: room.hand && { fin: room.hand.finished, turn: room.hand.turnSeat }, runout: !!room.runout, seats: room.seats.map((x) => x && [x.username, x.stack, x.ready]), ts: { st: room.ts.status, fin: room.ts.finishing, busts: room.ts.busts, el: room.ts.eliminated.map((e) => e.username) }, started: room.session && room.session.game_started, timer: !!room.nextHandTimer }));
  };
  const bustIds = () => Object.keys(room.ts.busts || {}).map(Number);

  // alguien se queda sin fichas: no queda eliminado, decide
  await play(() => bustIds().length > 0, 'alguien sin fichas');
  assert.equal(room.ts.eliminated.length, 0, 'en el período de recompras no se elimina en el acto');
  const first = bustIds()[0];
  // con fichas (aunque sean menos que las iniciales) no se puede recomprar: solo el que perdió todo
  for (const x of room.seats) if (x && x.stack > 0) {
    const a = await sockOf(x.userId).call('table:t-rebuy', { requestId: rid() });
    assert.equal(a.ok, false, 'con fichas no se recompra');
    assert.match(a.error, /sin fichas/);
    assert.equal(sockOf(x.userId).state.tournament.rebuy.can, false);
  }
  const sf = sockOf(first);
  await until(() => sf.state.tournament.rebuy.bustLeftMs != null, 2000, 'aviso de recompra');
  const other = ss.find((x) => x !== sf);
  await until(() => other.state.seats.some((x) => x && x.userId === first && x.deciding), 2000, 'los demás ven que decide');
  const poolBefore = room.ts.pool;
  assert.ok((await sf.call('table:t-rebuy', { requestId: 'rebuy-req-0001' })).ok);
  assert.ok((await sf.call('table:t-rebuy', { requestId: 'rebuy-req-0001' })).ok, 'la misma solicitud no se cobra dos veces');
  assert.equal(room.ts.pool, poolBefore + 100, 'la recompra (la entrada completa) va al pozo');
  assert.deepEqual(room.ts.prizes, [260, 140]);
  assert.equal(room.seats[room.seatOf(first)].stack, 400, 'recibe las fichas iniciales');
  assert.equal(room.ts.rebuys.length, 1);
  await until(() => chats.some((x) => /recompró/.test(x)), 2000, 'aviso de recompra en el chat');

  // otro se queda sin fichas y no recompra: vence el plazo y queda eliminado
  await play(() => bustIds().length > 0 || ended, 'otro sin fichas');
  acting = false;
  await until(() => !bustIds().length, 4000, 'vence el plazo');
  assert.ok(room.ts.eliminated.length >= 1 || ended, 'el que no recompra queda eliminado ' + JSON.stringify({ el: room.ts.eliminated, rb: room.ts.rebuys.length, seats: room.seats.map((x) => x && [x.username, x.stack, !!x.tRebuyPending]), status: room.ts.status, chats: chats.slice(-6) }));
  if (!ended) {
    // se cierra el período (se simula que pasaron 15 minutos)
    room.ts.elapsedMs += 15 * 60000;
    room._checkBusts();
    await until(() => chats.some((x) => /Terminó el período de recompras/.test(x)), 2000, 'aviso de fin de recompras');
    const alive = room.seats.find((x) => x && x.stack > 0);
    const a = await sockOf(alive.userId).call('table:t-rebuy', { requestId: rid() });
    assert.equal(a.ok, false, 'después de los 15 minutos no se recompra');
    acting = true;
    room._scheduleNextHand(10);
    await play(() => ended, 'fin del torneo');
  }
  await until(() => ended, 4000, 'fin');
  const acc = ended.accounts;
  assert.equal(acc.tournament.pool, 400);
  assert.equal(acc.tournament.rebuys, 1);
  const rebuyer = acc.players.find((p) => p.rebuys === 1);
  assert.equal(rebuyer.entry, 200, 'paga la entrada más la recompra');
  assert.equal(acc.players.reduce((a, p) => a + p.balance, 0), 0, 'lo que se paga es lo que se cobra');
  assert.deepEqual(acc.players.filter((p) => p.prize).map((p) => p.prize).sort((x, y) => y - x), [260, 140]);
  const st = (await cs[names.indexOf(rebuyer.username)].get('/api/account')).data.account;
  assert.equal(st.totals.net, rebuyer.balance, 'en Cuenta la recompra cuenta como otra entrada');
});

test('/masaje nombre: manos en los hombros del jugador, con errores claros y sin abusar', async (t) => {
  const inst = createApp({ dbFile: ':memory:', resultDelayMs: 60000, graceMs: 60000 });
  const port = await inst.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const a = client(base); const b = client(base); const c = client(base);
  await a.post('/api/auth/name', { username: 'Andre' });
  await b.post('/api/auth/name', { username: 'Joaquín' });
  await c.post('/api/auth/name', { username: 'Joaco' });
  const code = (await a.post('/api/tables', { name: 'Masajes', maxPlayers: 4, startingStack: 500, smallBlind: 5, bigBlind: 10, turnSeconds: 30, allowRebuy: false, maxBuyin: 500 })).data.table.code;
  const sa = a.socket(); const sb = b.socket(); const sc = c.socket();
  t.after(async () => { sa.close(); sb.close(); sc.close(); await inst.close(); });
  const chat = []; const events = [];
  sb.on('table:chat', (m) => chat.push(m));
  sb.on('table:event', (e) => events.push(e));
  await Promise.all([sa.ready, sb.ready, sc.ready]);
  for (const s of [sa, sb, sc]) await s.call('table:join', { code });
  assert.ok((await sa.call('table:sit', { amount: 500, requestId: rid() })).ok);
  assert.ok((await sb.call('table:sit', { amount: 500, requestId: rid() })).ok);
  // c mira sin sentarse, pero puede pedir masajes

  // sin acentos y sin importar mayúsculas: "joaquin" encuentra a "Joaquín"
  const ack = await sc.call('table:chat', { text: '/masaje joaquin' });
  assert.ok(ack.ok, ack.error);
  await until(() => events.some((e) => e.kind === 'massage'), 2000, 'evento de masaje');
  const ev = events.find((e) => e.kind === 'massage');
  assert.equal(ev.to, 'Joaquín'); assert.equal(ev.from, 'Joaco');
  await until(() => chat.some((m) => m.system && /Joaco le pidió un masaje para Joaquín/.test(m.text)), 2000, 'aviso en el chat');
  assert.ok(!chat.some((m) => !m.system && /masaje/.test(m.text)), 'el comando no aparece como mensaje común');
  await until(() => sb.state && sb.state.seats.find((s) => s && s.username === 'Joaquín').massage, 2000, 'masaje en el estado');
  const m = sb.state.seats.find((s) => s && s.username === 'Joaquín').massage;
  assert.equal(m.from, 'Joaco');
  assert.ok(m.until > Date.now() + 4000);
  // con comillas y prefijo único
  assert.ok((await sb.call('table:chat', { text: '/masaje "And"' })).ok);
  // errores
  assert.match((await sa.call('table:chat', { text: '/masaje' })).error, /nombre del jugador/);
  assert.match((await sa.call('table:chat', { text: '/masaje Pepito' })).error, /No hay ningún jugador/);
  assert.match((await sa.call('table:chat', { text: '/bailar Andre' })).error, /comando no existe/);
  // no se puede pedir otro enseguida
  assert.match((await sc.call('table:chat', { text: '/masaje Andre' })).error, /Esperá unos segundos/);
  // se termina solo
  const room = inst.tables.roomByCode(code);
  room.seats.find((s) => s && s.username === 'Joaquín').massage.until = Date.now() - 1;
  assert.equal(room.view(room.seats.find((s) => s).userId).seats.find((s) => s && s.username === 'Joaquín').massage, null);
});
