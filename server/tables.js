'use strict';
const crypto = require('node:crypto');
const { now } = require('./db');
const { randomCode, UserError } = require('./auth');
const { Hand, GameError } = require('./engine/holdem');
const { currentHand } = require('./engine/evaluator');
const { parseAvatar } = require('./avatar');
const { sessionAccounts } = require('./history');
const T = require('./tournament');

const LIMITS = {
  minPlayers: 2, maxPlayers: 9,
  minTurn: 10, maxTurn: 300,
  maxChips: 10_000_000,
};

function minBuyinFor(t) {
  return Math.max(1, Math.min(t.starting_stack, (t.big_blind || t.small_blind || 1) * 10));
}

function validateTableSettings(input) {
  const name = String(input.name || '').trim();
  const num = (k) => {
    const v = Number(input[k]);
    if (!Number.isInteger(v)) throw new UserError('Todos los valores numéricos deben ser números enteros');
    return v;
  };
  if (name.length < 1 || name.length > 40) throw new UserError('El nombre de la mesa debe tener entre 1 y 40 caracteres');
  // blindMode: 'both' (SB y BB), 'sb' (solo SB, la pone el de la izquierda del botón) o 'none'.
  const blindMode = ['both', 'sb', 'none'].includes(input.blindMode) ? input.blindMode : (input.useBlinds === false ? 'none' : 'both');
  const useBlinds = blindMode === 'both';
  const s = {
    name,
    max_players: num('maxPlayers'),
    starting_stack: num('startingStack'),
    small_blind: blindMode === 'none' ? 0 : num('smallBlind'),
    big_blind: useBlinds ? num('bigBlind') : 0,
    turn_seconds: num('turnSeconds'),
    allow_rebuy: input.allowRebuy ? 1 : 0,
    bonus72: input.bonus72 ? 1 : 0,
    max_buyin: num('maxBuyin'),
  };
  if (s.max_players < LIMITS.minPlayers || s.max_players > LIMITS.maxPlayers) throw new UserError('La cantidad de jugadores debe estar entre 2 y 9');
  if (useBlinds) {
    if (s.small_blind < 1) throw new UserError('La small blind debe ser al menos 1');
    if (s.big_blind < s.small_blind) throw new UserError('La big blind no puede ser menor que la small blind (lo habitual es el doble)');
    if (s.starting_stack < s.big_blind * 10) throw new UserError(`La entrada inicial debe ser al menos 10 big blinds (Bs ${s.big_blind * 10})`);
  } else if (blindMode === 'sb') {
    if (s.small_blind < 1) throw new UserError('La small blind debe ser al menos 1');
    if (s.starting_stack < s.small_blind * 10) throw new UserError(`La entrada inicial debe ser al menos 10 small blinds (Bs ${s.small_blind * 10})`);
  } else if (s.starting_stack < 10) {
    throw new UserError('La entrada inicial debe ser al menos Bs 10');
  }
  if (s.max_buyin < s.starting_stack) throw new UserError('El importe máximo de entrada no puede ser menor que la entrada inicial');
  if (s.max_buyin > LIMITS.maxChips) throw new UserError(`El importe máximo no puede superar Bs ${LIMITS.maxChips.toLocaleString('es')}`);
  if (s.turn_seconds < LIMITS.minTurn || s.turn_seconds > LIMITS.maxTurn) throw new UserError('El tiempo por turno debe estar entre 10 y 300 segundos');
  return s;
}

function publicTable(t) {
  return {
    id: t.id, code: t.code, name: t.name, ownerId: t.owner_id, status: t.status,
    maxPlayers: t.max_players, startingStack: t.starting_stack, smallBlind: t.small_blind, useBlinds: t.big_blind > 0,
    blindMode: t.big_blind > 0 ? 'both' : t.small_blind > 0 ? 'sb' : 'none',
    bigBlind: t.big_blind, turnSeconds: t.turn_seconds, allowRebuy: !!t.allow_rebuy, bonus72: !!t.bonus72,
    maxBuyin: t.max_buyin, minBuyin: minBuyinFor(t), createdAt: t.created_at,
    tournament: t.tourney ? tournamentPublic(JSON.parse(t.tourney)) : null,
  };
}

function tournamentPublic(cfg) {
  const est = cfg.entry * cfg.maxPlayers;
  return {
    ...cfg,
    levels: T.blindLevels(cfg, 16),
    estimatedPool: est,
    estimatedPrizes: T.prizeAmounts(est, cfg.payouts),
  };
}

class Room {
  constructor(mgr, table) {
    this.mgr = mgr;
    this.db = mgr.db;
    this.io = mgr.io;
    this.cfg = mgr.config;
    this.t = table;
    this.seats = new Array(table.max_players).fill(null);
    this.sockets = new Map(); // userId -> Set<socket>
    this.session = null;
    this.hand = null;
    this.handNumber = 0;
    this.handRowId = null;
    this.dealerSeat = null;
    this.lastResult = null;
    this.turnId = 0;
    this.turnDeadline = null;
    this.turnTimer = null;
    this.nextHandTimer = null;
    this.processedActions = new Set();
    this.closing = false;
    this.chat = []; // últimos mensajes (en memoria)
    this.chatTimes = new Map(); // userId -> marcas de tiempo recientes (anti-spam)
    this.massageTimes = new Map(); // userId -> último /masaje pedido
    this.vote = null; // votación para expulsar en curso
    this.tcfg = table.tourney ? JSON.parse(table.tourney) : null; // configuración del torneo (si es torneo)
    this.ts = null; // estado del torneo de la sesión actual
    this.levelTimer = null;
    this._restore();
  }

  get id() { return this.t.id; }
  get isT() { return !!this.tcfg; }
  get tPlaying() { return !!(this.ts && this.ts.status === 'jugando'); }
  get roomName() { return `t:${this.t.id}`; }

  // ------------------------------------------------------------------ persistencia
  _restore() {
    const s = this.db.prepare('SELECT * FROM table_sessions WHERE table_id = ? AND ended_at IS NULL').get(this.t.id);
    if (!s) return;
    this.session = s;
    this.dealerSeat = s.last_dealer_seat;
    if (this.isT) {
      this.ts = s.tourney_state ? JSON.parse(s.tourney_state) : this._newTState();
      if (this.tPlaying && !this.ts.paused) { this.ts.runningSince = Date.now(); this._scheduleLevelTimer(); this._scheduleBustTimer(); }
    }
    const max = this.db.prepare('SELECT MAX(hand_number) AS n FROM hands WHERE session_id = ?').get(s.id);
    this.handNumber = max.n || 0;
    // Manos que quedaron abiertas por un reinicio del servidor: se anulan (las pilas guardadas son las previas).
    this.db.prepare(`UPDATE hands SET ended_at = ?, summary = ? WHERE session_id = ? AND ended_at IS NULL`)
      .run(now(), JSON.stringify({ voided: true, reason: 'Mano anulada por reinicio del servidor' }), s.id);
    const rows = this.db.prepare(`SELECT sp.*, u.username, u.code FROM session_players sp JOIN users u ON u.id = sp.user_id
      WHERE sp.session_id = ? AND sp.seated = 1`).all(s.id);
    for (const r of rows) {
      if (r.seat == null || r.seat >= this.seats.length || this.seats[r.seat]) continue;
      this.seats[r.seat] = this._newSeat(r.user_id, r.username, r.code, r.stack);
      this.seats[r.seat].disconnectedAt = Date.now();
      this.seats[r.seat].ready = true;
    }
    if (this.seatedCount() === 0) this._endSession();
    else this._scheduleNextHand(this.cfg.resultDelayMs);
  }

  _newSeat(userId, username, code, stack) {
    return { userId, username, code, stack, ready: false, disconnectedAt: null, pendingRebuys: [], leaving: false };
  }

  _ensureSession() {
    if (this.session) return this.session;
    const id = crypto.randomUUID();
    this.db.prepare('INSERT INTO table_sessions (id, table_id, started_at) VALUES (?,?,?)').run(id, this.t.id, now());
    this.session = this.db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(id);
    this.handNumber = 0;
    this.dealerSeat = null;
    this.lastResult = null;
    if (this.isT) { this.ts = this._newTState(); this._saveT(); }
    return this.session;
  }

  _endSession() {
    if (!this.session) return;
    clearTimeout(this.levelTimer);
    this.db.prepare('UPDATE table_sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(now(), this.session.id);
    this.session = null;
    this.handNumber = 0;
    this.lastResult = null;
    this.dealerSeat = null;
    clearTimeout(this.nextHandTimer);
  }

  // ------------------------------------------------------------------ torneo
  _newTState() {
    return {
      status: 'registro', entrants: [], eliminated: [], bonus: [], paused: false, elapsedMs: 0, runningSince: null,
      announcedLevel: 0, pool: 0, payouts: this.tcfg.payouts.slice(), prizes: [], startedAt: null, endedAt: null, results: null,
      rebuys: [], busts: {},
    };
  }

  // ---------- recompras del torneo
  _rebuyMs() { return (this.tcfg.rebuyMinutes || 0) * 60000; }
  _rebuyOpen() { return !!(this.tPlaying && !this.ts.finishing && this._rebuyMs() > 0 && this._elapsed() < this._rebuyMs()); }
  _busts() { if (!this.ts.busts) this.ts.busts = {}; return this.ts.busts; }
  _pendingBusts() { return this.ts ? Object.keys(this.ts.busts || {}).length : 0; }

  /** ¿Puede recomprar? Solo el que perdió todas sus fichas, mientras dure el período. */
  _canTRebuy(seat) {
    return !!(seat && this._rebuyOpen() && !seat.forfeit && seat.stack === 0 && this._busts()[seat.userId]);
  }

  /** Recompra: paga otra vez la entrada (va entera al pozo de premios) y recibe las fichas iniciales. */
  tRebuy(user, { requestId } = {}) {
    if (!this.isT) throw new UserError('Esta mesa no es un torneo');
    if (!this.tcfg.rebuyMinutes) throw new UserError('Este torneo no tiene recompras');
    if (!this.tPlaying) throw new UserError('El torneo no está en juego');
    if (typeof requestId !== 'string' || requestId.length < 8 || requestId.length > 80) throw new UserError('Solicitud inválida');
    const si = this.seatOf(user.id);
    if (si < 0) throw new UserError('No estás jugando este torneo');
    const seat = this.seats[si];
    const key = `trebuy:${this.session.id}:${user.id}:${requestId}`;
    if ((this.ts.rebuys || []).some((r) => r.key === key) || seat.tRebuyPending === key) return;
    if (!this._rebuyOpen()) throw new UserError('Ya terminó el período de recompras');
    if (seat.stack > 0 || !this._busts()[user.id]) throw new UserError('Solo se puede recomprar cuando te quedás sin fichas');
    this._applyTRebuy(seat, key);
    this.broadcast();
  }

  _applyTRebuy(seat, key) {
    const ts = this.ts;
    seat.tRebuyPending = null;
    if (!ts.rebuys) ts.rebuys = [];
    ts.rebuys.push({ userId: seat.userId, username: seat.username, key, at: new Date().toISOString() });
    ts.pool += this.tcfg.entry;
    ts.prizes = T.prizeAmounts(ts.pool, ts.payouts);
    seat.stack += this.tcfg.startingChips;
    delete this._busts()[seat.userId];
    this.db.prepare('UPDATE session_players SET stack = ? WHERE session_id = ? AND user_id = ?').run(seat.stack, this.session.id, seat.userId);
    const n = ts.rebuys.filter((r) => r.userId === seat.userId).length;
    this._systemChat(`💵 ${seat.username} recompró${n > 1 ? ` (${n}.ª vez)` : ''}: paga Bs ${this.tcfg.entry} y recibe ${this.tcfg.startingChips.toLocaleString('es')} fichas. Pozo: Bs ${ts.pool} · premios: ${ts.prizes.map((a, i) => `${T.ordinal(i + 1)} Bs ${a}`).join(', ')}.`);
    this.emitEvent({ kind: 'rebuy', seat: this.seats.indexOf(seat), amount: this.tcfg.startingChips });
    this._saveT();
    this.pushAccounts();
    this._scheduleBustTimer();
    if (!this._handOpen()) this._scheduleNextHand(1500);
  }

  /** El que se quedó sin fichas decide no recomprar (elige observar): queda eliminado y sigue mirando la mesa. */
  declineRebuy(user) {
    if (!this.tPlaying) return;
    const si = this.seatOf(user.id);
    if (si < 0 || !this._busts()[user.id]) return;
    this._eliminate([{ seat: si, startStack: 0, reason: 'sin fichas' }]);
    if (this.tPlaying && !this.ts.finishing && !this._handOpen()) this._scheduleNextHand(1200);
    this.pushAccounts();
    this.broadcast();
  }

  /** Vence el plazo para decidir la recompra (o termina el período): quedan eliminados. Avisa el fin del período. */
  _checkBusts() {
    if (!this.tPlaying || this.ts.paused) return;
    const busts = this._busts();
    const open = this._rebuyOpen();
    if (!open && this._rebuyMs() && !this.ts.rebuyClosed) {
      this.ts.rebuyClosed = true;
      const n = (this.ts.rebuys || []).length;
      this._systemChat(`⏱️ Terminó el período de recompras${n ? ` (${n} ${n === 1 ? 'recompra' : 'recompras'})` : ''}. Pozo final: Bs ${this.ts.pool} · premios: ${this.ts.prizes.map((a, i) => `${T.ordinal(i + 1)} Bs ${a}`).join(', ')}.`);
      this.emitEvent({ kind: 'rebuy-closed' });
    }
    const out = [];
    for (const [uid, deadline] of Object.entries(busts)) {
      const si = this.seatOf(Number(uid));
      if (si < 0) { delete busts[uid]; continue; }
      if (!open || Date.now() >= deadline) out.push({ seat: si, startStack: 0, reason: 'sin fichas' });
    }
    if (out.length) this._eliminate(out);
    if (this.tPlaying && !this.ts.finishing && !this._handOpen()) this._scheduleNextHand(1200);
    this._saveT();
    this.pushAccounts();
    this.broadcast();
    this._scheduleBustTimer();
  }

  _scheduleBustTimer() {
    clearTimeout(this.bustTimer);
    if (!this.tPlaying || this.ts.paused || !this._rebuyMs()) return;
    const times = Object.values(this._busts());
    if (!this.ts.rebuyClosed) times.push(Date.now() + Math.max(0, this._rebuyMs() - this._elapsed()));
    if (!times.length) return;
    this.bustTimer = setTimeout(() => { try { this._checkBusts(); } catch (e) { console.error('Error en recompras', e); } },
      Math.max(100, Math.min(...times) - Date.now() + 30));
    this.bustTimer.unref?.();
  }

  _saveT() {
    if (!this.isT || !this.session || !this.ts) return;
    const copy = { ...this.ts, elapsedMs: this._elapsed(), runningSince: this.ts.paused || !this.tPlaying ? null : Date.now() };
    this.db.prepare('UPDATE table_sessions SET tourney_state = ? WHERE id = ?').run(JSON.stringify(copy), this.session.id);
  }

  /** Tiempo de juego del torneo (sin contar las pausas). */
  _elapsed() {
    const ts = this.ts;
    if (!ts) return 0;
    return ts.elapsedMs + (ts.runningSince && !ts.paused ? Date.now() - ts.runningSince : 0);
  }

  _levels() {
    if (!this._levelCache) this._levelCache = T.blindLevels(this.tcfg);
    return this._levelCache;
  }

  _levelIndex() {
    const ms = this.tcfg.levelMinutes * 60000;
    return Math.min(this._levels().length - 1, Math.floor(this._elapsed() / ms));
  }

  _levelEndsAt() {
    const ms = this.tcfg.levelMinutes * 60000;
    const idx = this._levelIndex();
    if (idx >= this._levels().length - 1) return null;
    return Date.now() + ((idx + 1) * ms - this._elapsed());
  }

  /** Avisa en el chat cuando sube el nivel (las ciegas nuevas rigen desde la próxima mano). */
  _scheduleLevelTimer() {
    clearTimeout(this.levelTimer);
    if (!this.tPlaying || this.ts.paused) return;
    const end = this._levelEndsAt();
    if (end == null) return;
    this.levelTimer = setTimeout(() => {
      if (!this.tPlaying || this.ts.paused) return;
      const l = this._levels()[this._levelIndex()];
      this._systemChat(`⏫ Suben las ciegas: nivel ${l.level} · ${this._blindLabel(l)}. Rigen desde la próxima mano.`);
      this.emitEvent({ kind: 'level', level: l.level });
      this._saveT();
      this._scheduleLevelTimer();
      this.broadcast();
    }, Math.max(200, end - Date.now() + 50));
    this.levelTimer.unref?.();
  }

  _blindLabel(l) { return l.bb ? `${l.sb}/${l.bb}` : `solo SB ${l.sb}`; }

  _aliveCount() { return this.seats.filter((x) => x && x.stack > 0 && !x.forfeit).length; }

  /** Pausa o reanuda el torneo (solo el creador). La mano en curso termina normalmente. */
  setPaused(user, paused) {
    if (!this.isT) throw new UserError('Esta mesa no es un torneo');
    if (user.id !== this.t.owner_id) throw new UserError('Solo el creador del torneo puede pausarlo');
    if (!this.tPlaying) throw new UserError('El torneo no está en juego');
    if (!!paused === this.ts.paused) return;
    if (paused) {
      this.ts.elapsedMs = this._elapsed();
      this.ts.runningSince = null;
      this.ts.paused = true;
      clearTimeout(this.levelTimer);
      clearTimeout(this.bustTimer);
      clearTimeout(this.nextHandTimer);
      this._systemChat('⏸️ El torneo está en pausa. El reloj de las ciegas se frena; la mano en curso termina normalmente.');
    } else {
      this.ts.paused = false;
      this.ts.runningSince = Date.now();
      this._scheduleLevelTimer();
      // el que estaba decidiendo si recompra tiene al menos 20 segundos más
      const busts = this._busts();
      for (const k of Object.keys(busts)) busts[k] = Math.max(busts[k], Date.now() + 20000);
      this._scheduleBustTimer();
      this._systemChat('▶️ El torneo sigue.');
      this._scheduleNextHand(800);
    }
    this._saveT();
    this.broadcast();
  }

  /** Saca del torneo a los jugadores indicados (sin fichas o que abandonaron) y les asigna su puesto. */
  _eliminate(list, deferFinish = false) {
    // El que abandona queda peor ubicado (se fue primero); entre los que se quedan sin fichas en la misma
    // mano, el que la empezó con menos fichas queda peor ubicado.
    list.sort((a, b) => ((b.reason === 'abandono') - (a.reason === 'abandono')) || (a.startStack - b.startStack));
    let place = this.ts.entrants.length - this.ts.eliminated.length;
    for (const it of list) {
      const s = this.seats[it.seat];
      if (!s) continue;
      const entry = { userId: s.userId, username: s.username, code: s.code, place, reason: it.reason, at: new Date().toISOString() };
      this.ts.eliminated.push(entry);
      delete this._busts()[s.userId];
      this.db.prepare('UPDATE session_players SET stack = 0, seated = 0 WHERE session_id = ? AND user_id = ?').run(this.session.id, s.userId);
      this.seats[it.seat] = null;
      const prize = this._prizeFor(place);
      this._systemChat(`❌ ${s.username} quedó eliminado en ${T.ordinal(place)} lugar${it.reason === 'abandono' ? ' (abandonó)' : ''}${prize ? ` y cobra ${'Bs ' + prize}` : ''}.`);
      this.emitEvent({ kind: 'eliminated', userId: s.userId, username: s.username, place });
      this._voteSeatGone(s.userId);
      place--;
    }
    const alive = this._aliveCount() + this._pendingBusts(); // los que deciden si recompran siguen en carrera
    const paid = this.ts.payouts.length;
    if (alive <= 1) {
      if (deferFinish) {
        // se deja ver la última mano (cartas, fichas al ganador) antes de cerrar el torneo
        this.ts.finishing = true;
        clearTimeout(this.tFinishTimer);
        this.tFinishTimer = setTimeout(() => { try { this._finishTournament(); } catch (e) { console.error('Error al cerrar el torneo', e); } }, Math.min(this.cfg.resultDelayMs, 3500));
        return;
      }
      this._finishTournament(); return;
    }
    if (list.length && alive === paid + 1) this._systemChat(`🫧 ¡Burbuja! Quedan ${alive}: el próximo eliminado se va sin premio.`);
    if (list.length && alive === paid && paid > 1) this._systemChat(`💰 ¡Todos los que quedan cobran! Quedan ${alive} jugadores.`);
    this._saveT();
  }

  _prizeFor(place) { return this.ts.prizes[place - 1] || 0; }

  _finishTournament() {
    clearTimeout(this.tFinishTimer);
    if (!this.ts || this.ts.status !== 'jugando') return;
    const winnerSeat = this.seats.findIndex((x) => x && x.stack > 0 && !x.forfeit);
    const w = this.seats[winnerSeat] || null;
    if (w) this.ts.eliminated.push({ userId: w.userId, username: w.username, code: w.code, place: 1, reason: 'ganador', at: new Date().toISOString() });
    this.ts.status = 'terminado';
    this.ts.elapsedMs = this._elapsed();
    this.ts.runningSince = null;
    this.ts.endedAt = new Date().toISOString();
    clearTimeout(this.levelTimer);
    clearTimeout(this.bustTimer);
    clearTimeout(this.nextHandTimer);
    this._saveT();
    const podium = this.ts.prizes.map((amt, i) => {
      const e = this.ts.eliminated.find((x) => x.place === i + 1);
      return `${T.ordinal(i + 1)} ${e ? e.username : '—'} Bs ${amt}`;
    }).join(' · ');
    const champ = this.ts.eliminated.find((x) => x.place === 1);
    this._systemChat(`🏆 ¡${champ ? champ.username : 'Nadie'} ganó el torneo! ${podium}`);
    this.db.prepare('UPDATE session_players SET seated = 0 WHERE session_id = ?').run(this.session.id);
    this.db.prepare("UPDATE poker_tables SET status = 'closed' WHERE id = ?").run(this.t.id);
    this.t.status = 'closed';
    const sid = this.session.id;
    this.seats.fill(null);
    this._endSession();
    const accounts = sessionAccounts(this.db, sid);
    this.io.to(this.roomName).emit('table:tournament-end', { accounts });
  }

  _tournamentView(userId) {
    if (!this.isT) return null;
    const ts = this.ts;
    const status = ts ? ts.status : (this.t.status === 'closed' ? 'terminado' : 'registro');
    const levels = this._levels();
    const idx = ts && ts.status !== 'registro' ? this._levelIndex() : 0;
    const me = ts ? ts.eliminated.find((e) => e.userId === userId) : null;
    const seated = this.seats.filter(Boolean).length;
    const entrants = ts && ts.status !== 'registro' ? ts.entrants.length : seated;
    const pool = ts && ts.status !== 'registro' ? ts.pool : this.tcfg.entry * seated;
    const payouts = ts && ts.status !== 'registro' ? ts.payouts : T.effectivePayouts(this.tcfg.payouts, Math.max(2, seated));
    return {
      status,
      finishing: !!(ts && ts.finishing),
      paused: !!(ts && ts.paused),
      entry: this.tcfg.entry,
      startingChips: this.tcfg.startingChips,
      levelMinutes: this.tcfg.levelMinutes,
      level: levels[idx].level,
      sb: levels[idx].sb,
      bb: levels[idx].bb,
      next: levels[idx + 1] || null,
      levelEndsAt: ts && ts.status === 'jugando' && !ts.paused ? this._levelEndsAt() : null,
      levelLeftMs: ts && ts.status === 'jugando' ? (idx + 1) * this.tcfg.levelMinutes * 60000 - this._elapsed() : null,
      alive: ts && ts.status === 'jugando' ? this._aliveCount() + this._pendingBusts() : seated,
      entrants,
      pool,
      payouts,
      prizes: ts && ts.status !== 'registro' ? ts.prizes : T.prizeAmounts(pool, payouts),
      eliminated: ts ? ts.eliminated.map((e) => ({ username: e.username, place: e.place, reason: e.reason })) : [],
      myPlace: me ? me.place : null,
      bonus72: this.tcfg.bonus72,
      blindMode: this.tcfg.blindMode,
      rebuy: this.tcfg.rebuyMinutes ? (() => {
        const si = this.seatOf(userId);
        const seat = si >= 0 ? this.seats[si] : null;
        const open = ts ? this._rebuyOpen() : status === 'registro';
        const left = ts && ts.status === 'jugando' ? Math.max(0, this._rebuyMs() - this._elapsed()) : this._rebuyMs();
        const bust = ts && ts.busts && ts.busts[userId];
        return {
          minutes: this.tcfg.rebuyMinutes, open, leftMs: open ? left : 0,
          endsAt: open && ts && ts.status === 'jugando' && !ts.paused ? Date.now() + left : null,
          count: ts ? (ts.rebuys || []).length : 0,
          mine: ts ? (ts.rebuys || []).filter((r) => r.userId === userId).length : 0,
          can: ts && ts.status === 'jugando' ? this._canTRebuy(seat) : false,
          pending: !!(seat && seat.tRebuyPending),
          bustLeftMs: bust ? Math.max(0, bust - Date.now()) : null,
          waiting: ts ? Object.keys(ts.busts || {}).length : 0,
        };
      })() : null,
      levels: levels.slice(0, 16),
    };
  }

  // ------------------------------------------------------------------ utilidades
  seatOf(userId) { return this.seats.findIndex((s) => s && s.userId === userId); }
  seatedCount() { return this.seats.filter(Boolean).length; }
  isConnected(userId) { const s = this.sockets.get(userId); return !!(s && s.size); }

  /** ¿El asiento participa (aunque se haya retirado) de la mano en curso? */
  _inHand(seatIdx) {
    return !!(this._handOpen() && this.hand.player(seatIdx));
  }

  /** ¿Hay una mano abierta? (incluye el momento en que se muestran las cartas de un all-in) */
  _handOpen() { return !!(this.hand && (!this.hand.finished || this.runout)); }

  _graceExpired(seat) {
    if (this.isT && this.ts && this.ts.status !== 'registro') return false;
    return seat.disconnectedAt && Date.now() - seat.disconnectedAt > this.cfg.graceMs;
  }

  _eligibleSeats() {
    const out = [];
    this.seats.forEach((s, i) => { if (s && s.stack > 0 && !s.leaving && !this._graceExpired(s)) out.push(i); });
    return out;
  }

  // ------------------------------------------------------------------ conexión
  attachSocket(socket, user) {
    socket.join(this.roomName);
    if (!this.sockets.has(user.id)) this.sockets.set(user.id, new Set());
    this.sockets.get(user.id).add(socket);
    const si = this.seatOf(user.id);
    if (si >= 0) this.seats[si].disconnectedAt = null;
    this.db.prepare('INSERT OR IGNORE INTO table_members (table_id, user_id, joined_at) VALUES (?,?,?)').run(this.t.id, user.id, now());
    this.broadcast();
  }

  detachSocket(socket, userId) {
    socket.leave(this.roomName);
    const set = this.sockets.get(userId);
    if (set) { set.delete(socket); if (!set.size) this.sockets.delete(userId); }
    const si = this.seatOf(userId);
    if (si >= 0 && !this.isConnected(userId)) this.seats[si].disconnectedAt = Date.now();
    this.broadcast();
  }

  /** Revisión periódica: libera asientos de quienes superaron el período de gracia. */
  sweep() {
    let changed = false;
    this.seats.forEach((s, i) => {
      if (s && this._graceExpired(s) && !this._inHand(i)) {
        this._standUp(i, 'disconnect');
        changed = true;
      }
    });
    if (changed) this.broadcast();
  }

  // ------------------------------------------------------------------ acciones de jugadores
  sit(user, { amount, seat, requestId }) {
    if (this.t.status !== 'open') throw new UserError('La mesa está cerrada');
    if (typeof requestId !== 'string' || requestId.length < 8 || requestId.length > 80) throw new UserError('Solicitud inválida');
    const key = `sit:${this.t.id}:${user.id}:${requestId}`;
    if (this.db.prepare('SELECT 1 FROM chip_ledger WHERE idempotency_key = ?').get(key)) return; // reintento: ya aplicado
    if (this.seatOf(user.id) >= 0) throw new UserError('Ya estás sentado en esta mesa');
    if (this.isT) {
      if (this.ts && this.ts.status !== 'registro') throw new UserError('El torneo ya empezó: no se puede entrar');
      amount = this.tcfg.startingChips; // todos arrancan con las mismas fichas
    }
    amount = Number(amount);
    const min = minBuyinFor(this.t);
    if (!this.isT && (!Number.isInteger(amount) || amount < min || amount > this.t.max_buyin)) {
      throw new UserError(`El importe debe ser un número entero entre Bs ${min} y Bs ${this.t.max_buyin}`);
    }
    let idx = Number.isInteger(seat) && seat >= 0 && seat < this.seats.length && !this.seats[seat] ? seat : this.seats.findIndex((s) => !s);
    if (idx < 0) throw new UserError('La mesa está completa');

    this.db.tx(() => {
      const session = this._ensureSession();
      const prev = this.db.prepare('SELECT * FROM session_players WHERE session_id = ? AND user_id = ?').get(session.id, user.id);
      if (prev) {
        this.db.prepare('UPDATE session_players SET seat = ?, stack = ?, seated = 1 WHERE session_id = ? AND user_id = ?')
          .run(idx, amount, session.id, user.id);
      } else {
        this.db.prepare('INSERT INTO session_players (session_id, user_id, seat, stack, seated, first_joined_at) VALUES (?,?,?,?,1,?)')
          .run(session.id, user.id, idx, amount, now());
      }
      this.db.prepare('INSERT INTO chip_ledger (session_id, user_id, kind, amount, created_at, idempotency_key) VALUES (?,?,?,?,?,?)')
        .run(session.id, user.id, prev ? 'reentry' : 'buyin', amount, now(), key);
    });
    this.seats[idx] = this._newSeat(user.id, user.username, user.code, amount);
    if (!this.isConnected(user.id)) this.seats[idx].disconnectedAt = Date.now();
    if (this.session.game_started) this.seats[idx].ready = true;
    this.emitEvent({ kind: 'sit', seat: idx });
    this.pushAccounts();
    this._scheduleNextHand(300);
    this.broadcast();
  }

  setReady(user, ready) {
    const si = this.seatOf(user.id);
    if (si < 0) throw new UserError('No estás sentado');
    this.seats[si].ready = !!ready;
    this.broadcast();
  }

  canStart(userId) {
    if (!this.session || this.session.game_started) return false;
    const ownerSeated = this.seatOf(this.t.owner_id) >= 0;
    if (userId !== this.t.owner_id && (ownerSeated || this.seatOf(userId) < 0)) return false;
    return this.seats.filter((s) => s && s.ready && s.stack > 0).length >= 2;
  }

  startGame(user) {
    if (!this.session) throw new UserError('No hay jugadores sentados');
    if (this.session.game_started) throw new UserError('La partida ya comenzó');
    const isOwner = user.id === this.t.owner_id;
    if (!isOwner && this.seatOf(this.t.owner_id) >= 0) throw new UserError('Solo el creador de la mesa puede iniciar la partida');
    if (!isOwner && this.seatOf(user.id) < 0) throw new UserError('Tenés que estar sentado para iniciar la partida');
    if (this.seats.filter((s) => s && s.ready && s.stack > 0).length < 2) throw new UserError('Se necesitan al menos dos jugadores listos');
    this.db.prepare('UPDATE table_sessions SET game_started = 1 WHERE id = ?').run(this.session.id);
    this.session.game_started = 1;
    for (const s of this.seats) if (s) s.ready = true;
    if (this.isT) {
      const ts = this.ts;
      ts.entrants = this.seats.filter(Boolean).map((x) => x.userId);
      ts.pool = this.tcfg.entry * ts.entrants.length;
      ts.payouts = T.effectivePayouts(this.tcfg.payouts, ts.entrants.length);
      ts.prizes = T.prizeAmounts(ts.pool, ts.payouts);
      ts.status = 'jugando';
      ts.startedAt = new Date().toISOString();
      ts.elapsedMs = 0;
      ts.runningSince = Date.now();
      ts.announcedLevel = 1;
      this._saveT();
      const l = this._levels()[0];
      this._systemChat(`🏁 ¡Empieza el torneo! ${ts.entrants.length} jugadores · pozo Bs ${ts.pool} · premios: ${ts.prizes.map((a, i) => `${T.ordinal(i + 1)} Bs ${a}`).join(', ')}. Nivel 1: ${this._blindLabel(l)}; las ciegas suben cada ${this.tcfg.levelMinutes} minutos.`);
      if (ts.payouts.length !== this.tcfg.payouts.length) this._systemChat(`Como son ${ts.entrants.length}, cobran ${ts.payouts.length}.`);
      if (ts.entrants.length === ts.payouts.length + 1) this._systemChat(`🫧 ¡Burbuja desde el arranque! Cobran ${ts.payouts.length} de ${ts.entrants.length}: el primer eliminado se va sin premio.`);
      this._scheduleLevelTimer();
    }
    this._startHand();
  }

  rebuy(user, { amount, requestId }) {
    if (this.isT) throw new UserError('En el torneo no hay recargas');
    if (!this.t.allow_rebuy) throw new UserError('Esta mesa no permite recargas');
    const si = this.seatOf(user.id);
    if (si < 0) throw new UserError('No estás sentado');
    if (typeof requestId !== 'string' || requestId.length < 8 || requestId.length > 80) throw new UserError('Solicitud inválida');
    const key = `rebuy:${this.t.id}:${user.id}:${requestId}`;
    const seat = this.seats[si];
    if (seat.pendingRebuys.some((r) => r.key === key)) return;
    if (this.db.prepare('SELECT 1 FROM chip_ledger WHERE idempotency_key = ?').get(key)) return;
    amount = Number(amount);
    const pending = seat.pendingRebuys.reduce((s, r) => s + r.amount, 0);
    const room = this.t.max_buyin - seat.stack - pending;
    if (!Number.isInteger(amount) || amount < 1) throw new UserError('El importe de la recarga debe ser un número entero positivo');
    if (amount > room) throw new UserError(room > 0 ? `Podés recargar como máximo Bs ${room} (tope por jugador: Bs ${this.t.max_buyin})` : `Ya tenés el máximo permitido (Bs ${this.t.max_buyin})`);
    seat.pendingRebuys.push({ amount, key });
    if (!this._handOpen()) this._applyPendingRebuys();
    this.broadcast();
  }

  _applyPendingRebuys() {
    let applied = false;
    for (const s of this.seats) {
      if (!s || !s.pendingRebuys.length) continue;
      const list = s.pendingRebuys;
      s.pendingRebuys = [];
      for (const r of list) {
        if (s.stack + r.amount > this.t.max_buyin) continue;
        this.db.tx(() => {
          this.db.prepare('INSERT INTO chip_ledger (session_id, user_id, kind, amount, created_at, idempotency_key) VALUES (?,?,?,?,?,?)')
            .run(this.session.id, s.userId, 'rebuy', r.amount, now(), r.key);
          this.db.prepare('UPDATE session_players SET stack = stack + ? WHERE session_id = ? AND user_id = ?')
            .run(r.amount, this.session.id, s.userId);
        });
        s.stack += r.amount;
        applied = true;
        this.emitEvent({ kind: 'rebuy', seat: this.seats.indexOf(s), amount: r.amount });
      }
    }
    if (applied) this.pushAccounts();
  }

  leave(user) {
    const si = this.seatOf(user.id);
    if (si < 0) return;
    if (this.tPlaying && this.ts.finishing) return; // el torneo ya tiene ganador: se cierra en un instante
    if (this.tPlaying) {
      // En el torneo, abandonar es quedar eliminado (se retira de la mano en curso).
      const seat = this.seats[si];
      seat.forfeit = true;
      if (this._inHand(si)) {
        if (!this.hand.player(si).folded) { this.hand.forceFold(si); this._afterHandProgress(); }
      } else {
        this._eliminate([{ seat: si, startStack: seat.stack, reason: 'abandono' }]);
      }
      this.broadcast();
      return;
    }
    if (this._inHand(si)) {
      // Sigue ocupando el asiento hasta que termine la mano; si todavía no se retiró, se retira ya.
      this.seats[si].leaving = true;
      if (!this.hand.player(si).folded) {
        this.hand.forceFold(si);
        this._afterHandProgress();
      }
    } else {
      this._standUp(si, 'leave');
    }
    this.broadcast();
  }

  _standUp(si, reason) {
    const s = this.seats[si];
    if (!s) return;
    this.db.tx(() => {
      this.db.prepare('INSERT INTO chip_ledger (session_id, user_id, kind, amount, created_at, idempotency_key) VALUES (?,?,?,?,?,?)')
        .run(this.session.id, s.userId, 'cashout', s.stack, now(), `cashout:${crypto.randomUUID()}`);
      this.db.prepare('UPDATE session_players SET stack = 0, seated = 0 WHERE session_id = ? AND user_id = ?')
        .run(this.session.id, s.userId);
    });
    this.seats[si] = null;
    this.emitEvent({ kind: 'standup', seat: si, username: s.username, reason });
    this._voteSeatGone(s.userId);
    const sid = this.session.id;
    if (this.seatedCount() === 0) this._endSession();
    this.pushAccounts(sid);
  }

  close(user) {
    if (user.id !== this.t.owner_id) throw new UserError('Solo el creador puede cerrar la mesa');
    if (this.isT && this.ts && this.ts.finishing) { this._finishTournament(); return; }
    if (this._handOpen()) throw new UserError('Esperá a que termine la mano en curso para cerrar la mesa');
    this.db.tx(() => {
      this.db.prepare("UPDATE poker_tables SET status = 'closed' WHERE id = ?").run(this.t.id);
      if (this.session) {
        // Las pilas que quedan en la mesa se registran como "fichas restantes".
        for (const s of this.seats) {
          if (s) this.db.prepare('UPDATE session_players SET stack = ?, seated = 0 WHERE session_id = ? AND user_id = ?').run(s.stack, this.session.id, s.userId);
        }
      }
    });
    if (this.isT && this.ts && this.ts.status !== 'terminado') {
      this.ts.status = 'cancelado';
      this.ts.endedAt = new Date().toISOString();
      clearTimeout(this.levelTimer);
      this._saveT();
      this._systemChat('🛑 El creador canceló el torneo. No se reparten premios.');
    }
    const finalAccounts = this.session ? sessionAccounts(this.db, this.session.id) : null;
    if (this.vote) { clearTimeout(this.vote.timer); this.vote = null; }
    this.t.status = 'closed';
    this.seats.fill(null);
    this._endSession();
    if (finalAccounts) finalAccounts.endedAt = new Date().toISOString();
    clearTimeout(this.turnTimer);
    this.io.to(this.roomName).emit('table:closed', { message: 'El creador cerró la mesa.', accounts: finalAccounts });
    this.broadcast();
  }

  // ------------------------------------------------------------------ manos
  _scheduleNextHand(delay) {
    if (!this.session || !this.session.game_started || this.t.status !== 'open') return;
    if (this._handOpen()) return;
    if (this.isT && (!this.tPlaying || this.ts.paused || this.ts.finishing)) return;
    clearTimeout(this.nextHandTimer);
    this.nextHandTimer = setTimeout(() => {
      try { this._startHand(); } catch (e) { console.error('Error al iniciar mano', e); }
    }, delay);
  }

  _startHand() {
    if (this._handOpen()) return;
    if (!this.session || !this.session.game_started) return;
    if (this.isT && (!this.tPlaying || this.ts.paused)) return;
    clearTimeout(this.nextHandTimer);
    // limpiar asientos: quienes se van o superaron el período de gracia
    this.seats.forEach((s, i) => { if (s && (s.leaving || this._graceExpired(s))) this._standUp(i, s.leaving ? 'leave' : 'disconnect'); });
    if (!this.session) { this.broadcast(); return; }
    this._applyPendingRebuys();
    const eligible = this._eligibleSeats();
    if (eligible.length < 2) { this.hand = null; this.broadcast(); return; }

    let dealer;
    if (this.dealerSeat == null) dealer = eligible[crypto.randomInt(eligible.length)];
    else dealer = eligible.find((i) => i > this.dealerSeat) ?? eligible[0];
    this.dealerSeat = dealer;

    let sbNow = this.t.small_blind; let bbNow = this.t.big_blind;
    if (this.isT) {
      const l = this._levels()[this._levelIndex()];
      sbNow = l.sb; bbNow = l.bb;
      this.ts.announcedLevel = l.level;
    }
    const hand = new Hand({
      players: eligible.map((i) => ({ seat: i, userId: this.seats[i].userId, stack: this.seats[i].stack })),
      dealerSeat: dealer, smallBlind: sbNow, bigBlind: bbNow,
    });
    this.handNumber += 1;
    const startedAt = now();
    const r = this.db.prepare('INSERT INTO hands (session_id, hand_number, started_at) VALUES (?,?,?)')
      .run(this.session.id, this.handNumber, startedAt);
    this.db.prepare('UPDATE table_sessions SET last_dealer_seat = ? WHERE id = ?').run(dealer, this.session.id);
    this.handRowId = r.lastInsertRowid;
    this.hand = hand;
    this.handStartedAt = startedAt;
    this.lastResult = null;
    this.processedActions = new Set();
    this.emitEvent({ kind: 'deal', handNumber: this.handNumber });
    this._afterHandProgress();
  }

  action(user, { type, amount, turnId, actionId }) {
    if (!this.hand || this.hand.finished) throw new UserError('No hay una mano en curso');
    const si = this.seatOf(user.id);
    if (si < 0) throw new UserError('No estás sentado en esta mesa');
    if (typeof actionId !== 'string' || actionId.length < 8 || actionId.length > 80) throw new UserError('Solicitud inválida');
    if (this.processedActions.has(actionId)) return { duplicate: true };
    if (this.hand.turnSeat !== si) throw new UserError('No es tu turno');
    if (turnId !== this.turnId) throw new UserError('La acción llegó tarde: el estado de la mesa cambió');
    const allowed = ['fold', 'check', 'call', 'bet', 'raise', 'allin'];
    if (!allowed.includes(type)) throw new UserError('Acción desconocida');
    const amt = amount == null ? undefined : Number(amount);
    try {
      this.hand.act(si, { type, amount: amt });
    } catch (e) {
      if (e instanceof GameError) throw new UserError(e.message);
      throw e;
    }
    this.processedActions.add(actionId);
    this.emitEvent({ kind: 'action', seat: si, type });
    this._afterHandProgress();
    return { ok: true };
  }

  _afterHandProgress() {
    clearTimeout(this.turnTimer);
    if (!this.hand || this.runout) return;
    if (this.hand.finished) { this._handDone(); return; }
    this.turnId += 1;
    const ms = this.cfg.turnMsOverride || this.t.turn_seconds * 1000;
    this.turnDeadline = Date.now() + ms;
    const seat = this.hand.turnSeat;
    const tid = this.turnId;
    this.turnTimer = setTimeout(() => {
      if (!this.hand || this.hand.finished || this.turnId !== tid) return;
      try {
        const e = this.hand.timeout(seat);
        if (e) this.emitEvent({ kind: 'action', seat, type: e.type, auto: true });
      } catch (err) { console.error('Error en vencimiento de turno', err); }
      this._afterHandProgress();
    }, ms);
    this.emitEvent({ kind: 'turn', seat });
    this.broadcast();
  }

  /**
   * Si la mano terminó con un all-in y faltaban cartas, se muestran las cartas de todos
   * y se dan vuelta las que faltan de a una calle por vez, antes de anunciar al ganador.
   */
  _handDone() {
    const h = this.hand;
    const res = h.result;
    if (res.type !== 'showdown' || h.runoutFrom == null || h.runoutFrom >= 5) { this._finishHand(); return; }
    const base = this.cfg.runoutMs == null ? 1600 : this.cfg.runoutMs;
    this.runout = { h, shown: h.runoutFrom, cards: new Map(res.showdown.map((x) => [x.seat, x.cards])) };
    this.emitEvent({ kind: 'runout' });
    this.broadcast();
    const step = () => {
      const ro = this.runout;
      if (!ro || ro.h !== this.hand) return;
      if (ro.shown >= 5) { this.runout = null; this._finishHand(); return; }
      ro.shown = ro.shown < 3 ? 3 : ro.shown + 1;
      this.broadcast();
      // un poco más de suspenso antes del river
      this.runoutTimer = setTimeout(step, ro.shown === 5 ? base : base * 1.3);
    };
    this.runoutTimer = setTimeout(step, base * 0.9);
  }

  _finishHand() {
    clearTimeout(this.runoutTimer);
    this.runout = null;
    const h = this.hand;
    const res = h.result;
    // Bono 7-2: si la mesa lo tiene activado y alguien gana con 7 y 2 en la mano,
    // cada uno de los demás jugadores de esa mano le paga Bs 1 (si le queda).
    const bonus = [];
    if (this.t.bonus72) {
      for (const w of res.winners) {
        const wp = h.player(w.seat);
        const ranks = wp.hole.map((c) => c[0]).sort().join('');
        if (ranks !== '27') continue;
        let total = 0;
        if (this.isT) {
          // En el torneo las fichas no se tocan: cada uno de los demás le debe Bs 1 (va a las cuentas).
          const from = h.players.filter((p) => p !== wp).map((p) => p.userId);
          total = from.length;
          const ws = this.seats[w.seat];
          this.ts.bonus.push({ userId: wp.userId, username: ws ? ws.username : '—', amount: total, from });
        } else {
          for (const p of h.players) {
            if (p === wp) continue;
            const amt = Math.min(1, p.stack);
            p.stack -= amt; total += amt;
          }
          wp.stack += total;
        }
        if (total > 0) bonus.push({ seat: w.seat, amount: total, cards: wp.hole.slice() });
      }
    }
    for (const p of h.players) if (this.seats[p.seat]) this.seats[p.seat].stack = p.stack;
    const name = (seat) => (this.seats[seat] ? this.seats[seat].username : '—');
    const userOf = (seat) => h.player(seat).userId;
    this.lastResult = {
      handNumber: this.handNumber,
      type: res.type,
      board: res.board,
      winners: res.winners.map((w) => ({ ...w, username: name(w.seat) })),
      pots: res.pots.map((p) => ({ amount: p.amount, winners: p.winners.map((w) => ({ ...w, username: name(w.seat) })) })),
      showdown: res.showdown.map((s) => ({ seat: s.seat, cards: s.cards, handName: s.handName, bestCards: s.bestCards, username: name(s.seat) })),
      uncalled: res.uncalled,
      shown: [],
      bonus72: bonus.map((b) => ({ ...b, username: name(b.seat) })),
      at: Date.now(),
    };
    // Quien cobra el bono muestra su 7-2 (si no se vio en el showdown).
    for (const b of bonus) {
      if (!res.showdown.some((x) => x.seat === b.seat)) this.lastResult.shown.push({ seat: b.seat, cards: b.cards, username: name(b.seat) });
    }
    const summary = {
      board: res.board,
      type: res.type,
      dealerSeat: h.dealerSeat,
      players: h.players.map((p) => ({ userId: p.userId, username: name(p.seat), seat: p.seat, start: p.startStack, end: p.stack })),
      winners: res.winners.map((w) => ({ userId: userOf(w.seat), username: name(w.seat), amount: w.amount, handName: w.handName })),
      showdown: res.showdown.map((s) => ({ userId: userOf(s.seat), username: name(s.seat), cards: s.cards, handName: s.handName })),
      actions: h.log.map((a) => ({ ...a, username: name(a.seat) })),
      bonus72: bonus.map((b) => ({ userId: userOf(b.seat), username: name(b.seat), amount: b.amount })),
      shown: this.lastResult.shown.map((x) => ({ userId: userOf(x.seat), username: x.username, cards: x.cards })),
    };
    this.db.tx(() => {
      this.db.prepare('UPDATE hands SET ended_at = ?, summary = ? WHERE id = ?').run(now(), JSON.stringify(summary), this.handRowId);
      for (const s of this.seats) {
        if (s) this.db.prepare('UPDATE session_players SET stack = ? WHERE session_id = ? AND user_id = ?').run(s.stack, this.session.id, s.userId);
      }
    });
    this.emitEvent({ kind: 'win', winners: this.lastResult.winners });
    this.lastHoles = new Map(h.players.map((p) => [p.userId, p.hole.slice()]));
    this.hand = null;
    this.turnDeadline = null;
    if (this.isT && this.tPlaying) {
      // Recompras pedidas durante la mano
      for (const s of this.seats) if (s && s.tRebuyPending && !s.forfeit) {
        if (this._rebuyOpen()) this._applyTRebuy(s, s.tRebuyPending); else s.tRebuyPending = null;
      }
      // Eliminados: los que se quedaron sin fichas y los que abandonaron durante la mano.
      // En el período de recompras, el que se queda sin fichas tiene un momento para decidir si recompra.
      const out = [];
      for (const p of h.players) {
        const s = this.seats[p.seat];
        if (!s || !(s.stack === 0 || s.forfeit)) continue;
        if (!s.forfeit && this._rebuyOpen()) {
          this._busts()[s.userId] = Date.now() + (this.cfg.rebuyDecisionMs ?? 60000);
          this._systemChat(`😬 ${s.username} se quedó sin fichas. Puede recomprar (Bs ${this.tcfg.entry}) o quedarse a observar.`);
          continue;
        }
        out.push({ seat: p.seat, startStack: p.startStack, reason: s.stack === 0 ? 'sin fichas' : 'abandono' });
      }
      if (out.length) this._eliminate(out, true);
      this._scheduleBustTimer();
      if (!this.tPlaying) { this.broadcast(); return; }
      if (this.ts.finishing) { this._saveT(); this.pushAccounts(); this.broadcast(); return; }
      this._saveT();
      this._scheduleNextHand(this.cfg.resultDelayMs);
      this.pushAccounts();
      this.broadcast();
      return;
    }
    // aplicar recargas y salidas entre manos
    this._applyPendingRebuys();
    this.seats.forEach((s, i) => { if (s && (s.leaving || this._graceExpired(s))) this._standUp(i, s.leaving ? 'leave' : 'disconnect'); });
    this._scheduleNextHand(this.cfg.resultDelayMs);
    this.pushAccounts();
    this.broadcast();
  }

  // ------------------------------------------------------------------ vistas
  /** Tras terminar la mano, un jugador puede mostrar voluntariamente sus cartas. */
  showCards(user) {
    if (this._handOpen()) throw new UserError('Solo podés mostrar tus cartas cuando termina la mano');
    const si = this.seatOf(user.id);
    if (!this.lastResult || si < 0 || !this.lastHoles || !this.lastHoles.has(user.id)) throw new UserError('No tenés cartas para mostrar');
    const lr = this.lastResult;
    if (lr.showdown.some((x) => x.seat === si) || lr.shown.some((x) => x.seat === si)) return;
    const cards = this.lastHoles.get(user.id);
    lr.shown.push({ seat: si, cards, username: this.seats[si].username });
    const row = this.db.prepare('SELECT summary FROM hands WHERE id = ?').get(this.handRowId);
    if (row && row.summary) {
      const sum = JSON.parse(row.summary);
      sum.shown = (sum.shown || []).concat([{ userId: user.id, username: this.seats[si].username, cards }]);
      this.db.prepare('UPDATE hands SET summary = ? WHERE id = ?').run(JSON.stringify(sum), this.handRowId);
    }
    this.emitEvent({ kind: 'show', seat: si, username: this.seats[si].username });
    this.broadcast();
  }

  sendChat(user, { text, quick }) {
    const QUICK = this.mgr.constructor.QUICK_CHAT;
    let msg;
    if (quick != null) {
      msg = QUICK[Number(quick)];
      if (!msg) throw new UserError('Mensaje rápido desconocido');
    } else {
      msg = String(text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
      if (!msg) throw new UserError('El mensaje está vacío');
      if (msg.length > 200) throw new UserError('El mensaje es demasiado largo (máximo 200 caracteres)');
    }
    const now = Date.now();
    const recent = (this.chatTimes.get(user.id) || []).filter((t) => now - t < 10000);
    if (recent.length >= 6) throw new UserError('Estás enviando mensajes muy rápido. Esperá unos segundos.');
    recent.push(now);
    this.chatTimes.set(user.id, recent);
    // comando: /masaje nombre
    if (quick == null && /^\/masajes?(\s|$)/i.test(msg)) return this.massage(user, msg.replace(/^\/masajes?/i, ''));
    if (quick == null && /^\/[a-záéíóúñ]+(\s|$)/i.test(msg)) throw new UserError('Ese comando no existe. Probá con /masaje y el nombre de un jugador.');
    const si = this.seatOf(user.id);
    const m = { id: `${now}-${user.id}-${recent.length}`, userId: user.id, username: user.username, seat: si >= 0 ? si : null, text: msg, quick: quick != null, at: now };
    this.chat.push(m);
    if (this.chat.length > 60) this.chat.shift();
    this.io.to(this.roomName).emit('table:chat', m);
    return m;
  }

  /** /masaje nombre: unas manos le hacen masajes en los hombros al jugador nombrado. */
  massage(user, rawName) {
    const name = String(rawName || '').trim().replace(/^["'«“@]+/, '').replace(/["'»”]+$/, '').trim();
    if (!name) throw new UserError('Escribí /masaje y el nombre del jugador. Por ejemplo: /masaje Andre');
    const norm = (x) => String(x).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    const want = norm(name);
    const seated = this.seats.map((s, i) => (s ? { s, i } : null)).filter(Boolean);
    let target = seated.find((x) => norm(x.s.username) === want);
    if (!target) {
      const pref = seated.filter((x) => norm(x.s.username).startsWith(want));
      if (pref.length > 1) throw new UserError(`Hay varios jugadores que empiezan así: ${pref.map((x) => x.s.username).join(', ')}. Escribí el nombre completo.`);
      target = pref[0];
    }
    if (!target) throw new UserError(`No hay ningún jugador sentado en la mesa que se llame «${name.slice(0, 30)}»`);
    const now = Date.now();
    const last = this.massageTimes.get(user.id) || 0;
    if (now - last < Room.MASSAGE_COOLDOWN_MS) throw new UserError('Esperá unos segundos antes de pedir otro masaje.');
    this.massageTimes.set(user.id, now);
    const t = target.s;
    t.massage = { until: now + Room.MASSAGE_MS, from: user.username };
    this._systemChat(t.userId === user.id ? `💆 ${user.username} se pidió un masaje` : `💆 ${user.username} le pidió un masaje para ${t.username}`);
    this.emitEvent({ kind: 'massage', seat: target.i, from: user.username, to: t.username });
    this.broadcast();
    return { massage: true, to: t.username };
  }

  // ------------------------------------------------------------------ votación para expulsar
  /** Mensaje del sistema en el chat (votaciones). */
  _systemChat(text) {
    const at = Date.now();
    const m = { id: `${at}-sys-${Math.random().toString(36).slice(2, 8)}`, userId: null, username: 'Mesa', seat: null, text, system: true, at };
    this.chat.push(m);
    if (this.chat.length > 60) this.chat.shift();
    this.io.to(this.roomName).emit('table:chat', m);
  }

  /** Solo el creador de la mesa puede abrir una votación para expulsar a un jugador sentado. */
  startKickVote(user, { seat }) {
    if (user.id !== this.t.owner_id) throw new UserError('Solo el creador de la mesa puede crear una votación para expulsar');
    if (this.vote) throw new UserError('Ya hay una votación en curso');
    const target = Number.isInteger(seat) ? this.seats[seat] : null;
    if (!target) throw new UserError('Ese jugador ya no está sentado en la mesa');
    if (target.userId === user.id) throw new UserError('No podés expulsarte a vos mismo');
    const voters = this.seats.filter((x) => x && x.userId !== target.userId).map((x) => x.userId);
    if (!voters.length) throw new UserError('No hay quién vote');
    const ms = this.cfg.voteMs || 120000;
    this.vote = {
      id: crypto.randomUUID(),
      targetId: target.userId,
      targetName: target.username,
      voters: new Set(voters),
      yes: new Set(),
      no: new Set(),
      endsAt: Date.now() + ms,
    };
    const vid = this.vote.id;
    this.vote.timer = setTimeout(() => {
      if (this.vote && this.vote.id === vid) this._finishVote('tiempo');
    }, ms);
    this._systemChat(`🗳️ ${user.username} abrió una votación para expulsar a ${target.username}. Se necesita el 70% de los votos.`);
    this.broadcast();
    return { voteId: vid };
  }

  castVote(user, { voteId, yes }) {
    const v = this.vote;
    if (!v || v.id !== voteId) throw new UserError('Esa votación ya terminó');
    if (!v.voters.has(user.id)) throw new UserError(user.id === v.targetId ? 'No podés votar en tu propia expulsión' : 'No podés votar en esta votación');
    if (v.yes.has(user.id) || v.no.has(user.id)) throw new UserError('Ya votaste');
    (yes ? v.yes : v.no).add(user.id);
    this._checkVote();
    if (this.vote === v) this.broadcast();
  }

  _voteNeeded(v) { return Math.ceil(v.voters.size * 0.7); }

  /** Se decide cuando el Sí o el No llegan al 70% de los votantes; si el Sí ya no puede llegar, no se expulsa. */
  _checkVote() {
    const v = this.vote;
    if (!v) return;
    const need = this._voteNeeded(v);
    const pending = v.voters.size - v.yes.size - v.no.size;
    if (v.yes.size >= need) this._finishVote('si');
    else if (v.no.size >= need || v.yes.size + pending < need) this._finishVote('no');
  }

  _finishVote(outcome) {
    const v = this.vote;
    if (!v) return;
    clearTimeout(v.timer);
    this.vote = null;
    const tally = `(${v.yes.size} a favor, ${v.no.size} en contra de ${v.voters.size})`;
    if (outcome === 'si') {
      this._systemChat(`🚪 ${v.targetName} fue expulsado de la mesa por votación ${tally}. Puede volver a entrar cuando quiera.`);
      this.emitEvent({ kind: 'kicked', userId: v.targetId, username: v.targetName });
      // Igual que si se levantara: se retira de la mano en curso y se va con sus Bs (quedan en las cuentas).
      const si = this.seatOf(v.targetId);
      if (si >= 0) this.leave({ id: v.targetId });
    } else if (outcome === 'cancelada') {
      this._systemChat(`La votación para expulsar a ${v.targetName} se canceló porque dejó la mesa.`);
    } else {
      this._systemChat(`✋ ${v.targetName} no fue expulsado ${tally}${outcome === 'tiempo' ? ': se terminó el tiempo' : ''}.`);
    }
    this.broadcast();
  }

  /** Alguien dejó la mesa: si era el votado se cancela; si era votante, deja de contar. */
  _voteSeatGone(userId) {
    const v = this.vote;
    if (!v) return;
    if (userId === v.targetId) { this._finishVote('cancelada'); return; }
    if (v.voters.delete(userId)) {
      v.yes.delete(userId); v.no.delete(userId);
      if (!v.voters.size) { this._finishVote('no'); return; }
      this._checkVote();
    }
  }

  _voteView(userId) {
    const v = this.vote;
    if (!v) return null;
    const ts = this.seatOf(v.targetId);
    return {
      id: v.id,
      targetName: v.targetName,
      targetSeat: ts >= 0 ? ts : null,
      isTarget: userId === v.targetId,
      yes: v.yes.size,
      no: v.no.size,
      voters: v.voters.size,
      needed: this._voteNeeded(v),
      endsAt: v.endsAt,
      canVote: v.voters.has(userId) && !v.yes.has(userId) && !v.no.has(userId),
      myVote: v.yes.has(userId) ? 'si' : v.no.has(userId) ? 'no' : null,
    };
  }

  /** Manda a todos los de la mesa las cuentas actualizadas (cada uno las guarda en su dispositivo). */
  pushAccounts(sessionId = this.session && this.session.id) {
    if (!sessionId) return;
    const acc = sessionAccounts(this.db, sessionId);
    if (acc) this.io.to(this.roomName).emit('table:accounts', acc);
  }

  /** Cuentas de la sesión: cargas, saldos y quién le paga a quién. */
  accounts() {
    if (!this.session) return null;
    return sessionAccounts(this.db, this.session.id);
  }

  emitEvent(ev) { this.io.to(this.roomName).emit('table:event', ev); }

  broadcast() {
    const sockets = this.io.sockets.adapter.rooms.get(this.roomName);
    if (!sockets) return;
    for (const sid of sockets) {
      const sock = this.io.sockets.sockets.get(sid);
      if (sock && sock.data.user) sock.emit('table:state', this.view(sock.data.user.id));
    }
  }

  view(userId) {
    const h = this._handOpen() ? this.hand : (this.runout ? this.runout.h : null);
    const ro = this.runout && h === this.runout.h ? this.runout : null;
    const mySeat = this.seatOf(userId);
    const revealed = new Map();
    if (!h && this.lastResult) for (const s of [...this.lastResult.showdown, ...this.lastResult.shown]) revealed.set(s.seat, s.cards);

    const seats = this.seats.map((s, i) => {
      if (!s) return null;
      const hp = h ? h.player(i) : null;
      let cards = null;
      if (hp && s.userId === userId) cards = hp.hole.slice();
      else if (ro && ro.cards.has(i)) cards = ro.cards.get(i);
      else if (revealed.has(i)) cards = revealed.get(i);
      else if (!h && this.lastResult && s.userId === userId && this.lastHoles && this.lastHoles.has(userId)) cards = this.lastHoles.get(userId);
      return {
        seat: i, userId: s.userId, username: s.username, code: s.code, avatar: this.mgr.avatarOf(s.userId),
        // durante el all-in todavía no se ve quién cobró
        stack: hp ? (ro ? hp.startStack - hp.total : hp.stack) : s.stack,
        connected: this.isConnected(s.userId),
        ready: s.ready,
        inHand: !!hp,
        folded: hp ? hp.folded : false,
        allIn: hp ? hp.allIn : false,
        bet: hp ? hp.bet : 0,
        lastAction: hp ? hp.lastAction : null,
        hasCards: !!(hp && !hp.folded),
        cards,
        leaving: s.leaving,
        pendingRebuy: s.pendingRebuys.reduce((a, r) => a + r.amount, 0),
        deciding: !!(this.ts && this.ts.busts && this.ts.busts[s.userId]),
        massage: s.massage && s.massage.until > Date.now() ? { until: s.massage.until, from: s.massage.from } : null,
        tRebuyPending: !!s.tRebuyPending,
        waiting: !!(this.session && this.session.game_started && h && !hp),
      };
    });

    let hand = null;
    if (h) {
      const pots = h.pots(true);
      hand = {
        number: this.handNumber,
        street: ro ? (['preflop', 'preflop', 'preflop', 'flop', 'turn', 'river'])[ro.shown] : h.street,
        board: ro ? h.board.slice(0, ro.shown) : h.board.slice(),
        runout: !!ro,
        pots: pots.map((p) => ({ amount: p.amount, players: p.eligible.length })),
        totalPot: h.players.reduce((s, p) => s + p.total, 0),
        currentBet: h.currentBet,
        dealerSeat: h.dealerSeat, sbSeat: h.sbSeat, bbSeat: h.bbSeat,
        dealOrder: h._positionOrder(),
        turnSeat: ro ? null : h.turnSeat,
        turnId: this.turnId,
        deadline: ro ? null : this.turnDeadline,
        legal: mySeat >= 0 && !ro ? h.legalActions(mySeat) : null,
        // Solo el propio jugador recibe su juego actual (calculado con sus cartas y las de la mesa).
        myHand: (() => {
          const me = mySeat >= 0 ? h.player(mySeat) : null;
          return me && !me.folded ? currentHand(me.hole, ro ? h.board.slice(0, ro.shown) : h.board) : null;
        })(),
      };
    }
    return {
      table: { ...publicTable(this.t), ownerName: this.mgr.usernameOf(this.t.owner_id) },
      sessionId: this.session ? this.session.id : null,
      gameStarted: !!(this.session && this.session.game_started),
      isOwner: userId === this.t.owner_id,
      canStart: this.canStart(userId),
      mySeat: mySeat >= 0 ? mySeat : null,
      vote: this._voteView(userId),
      tournament: this._tournamentView(userId),
      canShowCards: !!(!h && this.lastResult && mySeat >= 0 && this.lastHoles && this.lastHoles.has(userId) && !revealed.has(mySeat)),
      seats,
      hand,
      dealerSeat: h ? h.dealerSeat : this.dealerSeat,
      lastResult: this.lastResult,
      nextHandAt: !h && this.lastResult ? this.lastResult.at + this.cfg.resultDelayMs : null,
      serverTime: Date.now(),
    };
  }

  /** Información pública para la pantalla previa a entrar. */
  preview() {
    return {
      ...publicTable(this.t),
      ownerName: this.mgr.usernameOf(this.t.owner_id),
      players: this.seats.filter(Boolean).map((s) => ({ username: s.username, code: s.code, stack: s.stack, avatar: this.mgr.avatarOf(s.userId) })),
      freeSeats: this.seats.filter((s) => !s).length,
      gameStarted: !!(this.session && this.session.game_started),
      handInProgress: !!(this._handOpen()),
      tournamentStatus: this.isT ? (this.ts ? this.ts.status : (this.t.status === 'closed' ? 'terminado' : 'registro')) : null,
    };
  }
}

class TableManager {
  static QUICK_CHAT = [
    'Check de caballero',
    'Te recomiendo irte',
    'Te chingué',
    'Farol histórico',
    'Farol',
    '¿Vas de farol, verdad?',
    'Cagón',
    'Mete gay',
  ];

  constructor({ db, io, config }) {
    this.db = db;
    this.io = io;
    this.config = config;
    this.rooms = new Map();
    this._names = new Map();
  }

  avatarOf(id) {
    if (!this._avatars) this._avatars = new Map();
    if (!this._avatars.has(id)) {
      const u = this.db.prepare('SELECT avatar FROM users WHERE id = ?').get(id);
      this._avatars.set(id, parseAvatar(u && u.avatar, id));
    }
    return this._avatars.get(id);
  }

  /** Tras cambiar el personaje, se actualiza en las mesas donde está el usuario. */
  avatarChanged(id) {
    if (this._avatars) this._avatars.delete(id);
    for (const r of this.rooms.values()) if (r.seatOf(id) >= 0 || r.sockets.has(id)) r.broadcast();
  }

  /** ¿Tiene alguna pestaña abierta en alguna mesa? */
  isUserOnline(id) {
    for (const r of this.rooms.values()) if (r.isConnected(id)) return true;
    return false;
  }

  usernameOf(id) {
    if (!this._names.has(id)) {
      const u = this.db.prepare('SELECT username FROM users WHERE id = ?').get(id);
      this._names.set(id, u ? u.username : '—');
    }
    return this._names.get(id);
  }

  restoreAll() {
    const rows = this.db.prepare('SELECT DISTINCT table_id FROM table_sessions WHERE ended_at IS NULL').all();
    for (const r of rows) this.room(r.table_id);
    this._sweepTimer = setInterval(() => { for (const room of this.rooms.values()) room.sweep(); }, this.config.sweepMs);
    this._sweepTimer.unref();
  }

  stop() {
    clearInterval(this._sweepTimer);
    for (const r of this.rooms.values()) { clearTimeout(r.turnTimer); clearTimeout(r.runoutTimer); clearTimeout(r.tFinishTimer); clearTimeout(r.nextHandTimer); clearTimeout(r.levelTimer); clearTimeout(r.bustTimer); if (r.vote) clearTimeout(r.vote.timer); }
  }

  room(tableId) {
    let r = this.rooms.get(tableId);
    if (!r) {
      const t = this.db.prepare('SELECT * FROM poker_tables WHERE id = ?').get(tableId);
      if (!t) return null;
      r = new Room(this, t);
      this.rooms.set(tableId, r);
    }
    return r;
  }

  roomByCode(code) {
    const t = this.db.prepare('SELECT id FROM poker_tables WHERE code = ?').get(String(code || '').toUpperCase().trim());
    return t ? this.room(t.id) : null;
  }

  createTable(user, input) {
    const s = validateTableSettings(input);
    for (let i = 0; i < 20; i++) {
      const code = randomCode(6);
      try {
        const id = this.db.tx(() => {
          const r = this.db.prepare(`INSERT INTO poker_tables (code, name, owner_id, max_players, starting_stack, small_blind, big_blind,
            turn_seconds, allow_rebuy, max_buyin, bonus72, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(code, s.name, user.id, s.max_players, s.starting_stack, s.small_blind, s.big_blind, s.turn_seconds, s.allow_rebuy, s.max_buyin, s.bonus72, now());
          this.db.prepare('INSERT INTO table_members (table_id, user_id, joined_at) VALUES (?,?,?)').run(r.lastInsertRowid, user.id, now());
          return r.lastInsertRowid;
        });
        return publicTable(this.db.prepare('SELECT * FROM poker_tables WHERE id = ?').get(id));
      } catch (e) {
        if (!/UNIQUE/.test(e.message)) throw e;
      }
    }
    throw new Error('No se pudo generar el código de mesa');
  }

  createTournament(user, input) {
    const cfg = T.validateTournament(input);
    for (let i = 0; i < 20; i++) {
      const code = randomCode(6);
      try {
        const id = this.db.tx(() => {
          const r = this.db.prepare(`INSERT INTO poker_tables (code, name, owner_id, max_players, starting_stack, small_blind, big_blind,
            turn_seconds, allow_rebuy, max_buyin, bonus72, tourney, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(code, cfg.name, user.id, cfg.maxPlayers, cfg.startingChips, cfg.smallBlind, cfg.bigBlind, cfg.turnSeconds, 0,
              cfg.startingChips, cfg.bonus72 ? 1 : 0, JSON.stringify(cfg), now());
          this.db.prepare('INSERT INTO table_members (table_id, user_id, joined_at) VALUES (?,?,?)').run(r.lastInsertRowid, user.id, now());
          return r.lastInsertRowid;
        });
        return publicTable(this.db.prepare('SELECT * FROM poker_tables WHERE id = ?').get(id));
      } catch (e) {
        if (!/UNIQUE/.test(e.message)) throw e;
      }
    }
    throw new Error('No se pudo generar el código del torneo');
  }

  lobby(user) {
    const rows = this.db.prepare(`SELECT t.* FROM poker_tables t JOIN table_members m ON m.table_id = t.id
      WHERE m.user_id = ? ORDER BY (t.status = 'open') DESC, t.created_at DESC LIMIT 100`).all(user.id);
    return rows.map((t) => {
      const live = this.rooms.get(t.id);
      return {
        ...publicTable(t),
        ownerName: this.usernameOf(t.owner_id),
        isOwner: t.owner_id === user.id,
        seated: live ? live.seatedCount() : 0,
        gameStarted: !!(live && live.session && live.session.game_started),
        mySeat: live ? live.seatOf(user.id) >= 0 : false,
      };
    });
  }
}

Room.MASSAGE_MS = 6000;
Room.MASSAGE_COOLDOWN_MS = 8000;

module.exports = { TableManager, validateTableSettings, minBuyinFor, publicTable };
