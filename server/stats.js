'use strict';
const { sessionPlayers, tournamentInfo } = require('./history');

/**
 * Estadísticas de una cuenta con todo su historial (incluye lo jugado antes de tener contraseña,
 * porque es la misma cuenta). Los períodos (hoy, semana, mes) los arma el navegador con su hora local.
 */
function accountStats(db, userId) {
  const me = db.prepare('SELECT id, username, code, created_at FROM users WHERE id = ?').get(userId);
  const sessions = db.prepare(`
    SELECT s.*, t.name AS table_name, t.tourney
    FROM table_sessions s JOIN poker_tables t ON t.id = s.table_id
    WHERE EXISTS (SELECT 1 FROM session_players sp WHERE sp.session_id = s.id AND sp.user_id = ?)
    ORDER BY s.started_at`).all(userId);

  const results = [];
  const tour = { played: 0, won: 0, podiums: 0, inMoney: 0, prizes: 0 };
  for (const s of sessions) {
    if (s.tourney) {
      const t = tournamentInfo(db, s);
      const row = t && t.players.find((p) => p.code === me.code);
      if (!row) continue;
      const st = t.tournament.status;
      if (st === 'terminado') {
        tour.played += 1;
        if (row.place === 1) tour.won += 1;
        if (row.place && row.place <= 3) tour.podiums += 1;
        if (row.prize > 0) { tour.inMoney += 1; tour.prizes += row.prize; }
      }
      if (st !== 'terminado' && !(st === 'cancelado' && row.bonusNet)) continue; // en curso o sin movimiento
      results.push({
        id: s.id, tableName: s.table_name, at: s.ended_at || s.started_at, net: row.balance, open: false,
        tournament: true, place: row.place, entrants: t.tournament.entrants,
      });
    } else {
      const row = sessionPlayers(db, s.id, !!s.ended_at).find((p) => p.code === me.code);
      if (!row || !row.totalLoaded) continue;
      results.push({ id: s.id, tableName: s.table_name, at: s.ended_at || s.started_at, net: row.balance, open: !s.ended_at, tournament: false });
    }
  }

  // Manos: jugadas, ganadas y a quién le gana / quién le gana (solo mesas normales: ahí las fichas son Bs).
  const hands = { played: 0, won: 0 };
  const lostTo = new Map(); // userId → { username, amount, hands }
  const wonFrom = new Map();
  const add = (map, id, username, amount) => {
    const x = map.get(id) || { username, amount: 0, hands: 0 };
    x.username = username; x.amount += amount; x.hands += 1;
    map.set(id, x);
  };
  const rows = db.prepare(`
    SELECT h.summary, t.tourney IS NOT NULL AS tour FROM hands h
    JOIN table_sessions s ON s.id = h.session_id JOIN poker_tables t ON t.id = s.table_id
    WHERE h.ended_at IS NOT NULL AND h.summary IS NOT NULL
      AND EXISTS (SELECT 1 FROM session_players sp WHERE sp.session_id = h.session_id AND sp.user_id = ?)`).all(userId);
  for (const r of rows) {
    let sum;
    try { sum = JSON.parse(r.summary); } catch { continue; }
    if (!sum || sum.voided || !Array.isArray(sum.players)) continue;
    const mine = sum.players.find((p) => p.userId === userId);
    if (!mine) continue;
    hands.played += 1;
    const winners = (sum.winners || []).filter((w) => w.userId !== userId && w.amount > 0);
    if ((sum.winners || []).some((w) => w.userId === userId)) hands.won += 1;
    if (r.tour) continue;
    const net = mine.end - mine.start;
    if (net < 0 && winners.length) {
      // lo que perdí se reparte entre los que ganaron, en proporción a lo que cobró cada uno
      const total = winners.reduce((a, w) => a + w.amount, 0);
      for (const w of winners) add(lostTo, w.userId, w.username, (-net * w.amount) / total);
    } else if (net > 0) {
      const losers = sum.players.filter((p) => p.userId !== userId && p.end < p.start);
      const total = losers.reduce((a, p) => a + (p.start - p.end), 0);
      for (const p of losers) add(wonFrom, p.userId, p.username, (net * (p.start - p.end)) / total);
    }
  }
  const top = (map) => {
    let best = null;
    for (const [id, x] of map) if (!best || x.amount > best.amount) best = { userId: id, ...x };
    if (!best || best.amount < 0.5) return null;
    const u = db.prepare('SELECT username FROM users WHERE id = ?').get(best.userId);
    return { username: u ? u.username : best.username, amount: Math.round(best.amount), hands: best.hands };
  };

  const won = results.filter((x) => x.net > 0).reduce((a, x) => a + x.net, 0);
  const lost = results.filter((x) => x.net < 0).reduce((a, x) => a - x.net, 0);
  const sorted = results.slice().sort((a, b) => b.net - a.net);
  return {
    username: me.username, code: me.code, memberSince: me.created_at,
    results: results.reverse(),
    totals: { won, lost, net: won - lost, sessions: results.length, positive: results.filter((x) => x.net > 0).length },
    tournaments: tour,
    hands,
    rival: top(lostTo),
    victim: top(wonFrom),
    best: sorted.length && sorted[0].net > 0 ? sorted[0] : null,
    worst: sorted.length && sorted[sorted.length - 1].net < 0 ? sorted[sorted.length - 1] : null,
  };
}

module.exports = { accountStats };
