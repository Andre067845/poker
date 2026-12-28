'use strict';
/**
 * Reglas de torneo (independientes de la red): estructura de ciegas, reparto de premios y validación.
 */
const { UserError } = require('./auth');

// Repartos sugeridos según cuántos jugadores cobran (porcentajes del pozo, de 1.º a último).
const PAYOUT_PRESETS = {
  1: [[100]],
  2: [[65, 35], [60, 40], [70, 30]],
  3: [[50, 30, 20], [60, 30, 10], [45, 35, 20]],
  4: [[40, 30, 20, 10], [50, 25, 15, 10], [45, 25, 18, 12]],
  5: [[40, 25, 15, 12, 8], [35, 25, 18, 13, 9]],
};

// Cuánto se multiplica la ciega inicial en cada nivel (estructura estándar de torneo).
const LADDER = [1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300, 400, 500, 600, 800, 1000];

/** Redondea a números "lindos" como en los torneos reales (25, 50, 75, 100, 150...). */
function nice(x) {
  if (x < 10) return Math.max(1, Math.round(x));
  const step = x < 50 ? 5 : x < 200 ? 10 : x < 500 ? 25 : x < 2000 ? 50 : x < 5000 ? 100 : x < 20000 ? 500 : 1000;
  return Math.max(step, Math.round(x / step) * step);
}

/** Lista de niveles: [{ level, sb, bb }]. Con "solo SB", bb = 0. */
function blindLevels(cfg, count = LADDER.length) {
  const out = [];
  let prev = null;
  for (let i = 0; i < Math.min(count, LADDER.length); i++) {
    let sb; let bb;
    if (cfg.blindMode === 'sb') {
      sb = i === 0 ? cfg.smallBlind : nice(cfg.smallBlind * LADDER[i]);
      bb = 0;
      if (prev && sb <= prev.sb) sb = nice(prev.sb * 1.25) > prev.sb ? nice(prev.sb * 1.25) : prev.sb + 1;
    } else {
      bb = i === 0 ? cfg.bigBlind : nice(cfg.bigBlind * LADDER[i]);
      if (prev && bb <= prev.bb) bb = prev.bb + Math.max(1, Math.round(prev.bb * 0.25));
      sb = i === 0 ? cfg.smallBlind : Math.max(1, Math.floor(bb / 2));
    }
    prev = { level: i + 1, sb, bb };
    out.push(prev);
  }
  return out;
}

/** Premios en Bs (enteros) que suman exactamente el pozo; lo que sobra por redondeo va al 1.º. */
function prizeAmounts(pool, pcts) {
  const amounts = pcts.map((p) => Math.floor((pool * p) / 100));
  const rest = pool - amounts.reduce((a, b) => a + b, 0);
  if (amounts.length) amounts[0] += rest;
  return amounts;
}

/** Si se anotan menos jugadores de los previstos, cobran a lo sumo (jugadores − 1). */
function effectivePayouts(pcts, entrants) {
  const maxPaid = Math.max(1, entrants - 1);
  if (pcts.length <= maxPaid) return pcts;
  return PAYOUT_PRESETS[maxPaid][0];
}

function validateTournament(input) {
  const num = (k, label) => {
    const v = Number(input[k]);
    if (!Number.isInteger(v)) throw new UserError(`${label}: tiene que ser un número entero`);
    return v;
  };
  const name = String(input.name || '').trim();
  if (name.length < 1 || name.length > 40) throw new UserError('El nombre del torneo debe tener entre 1 y 40 caracteres');
  const blindMode = input.blindMode === 'sb' ? 'sb' : input.blindMode === 'both' ? 'both' : null;
  if (!blindMode) throw new UserError('Elegí si se juega con SB y BB o solo con SB');
  const cfg = {
    name,
    maxPlayers: num('maxPlayers', 'Cantidad de jugadores'),
    entry: num('entry', 'Entrada'),
    startingChips: num('startingChips', 'Fichas iniciales'),
    blindMode,
    smallBlind: num('smallBlind', 'Small blind inicial'),
    bigBlind: blindMode === 'both' ? num('bigBlind', 'Big blind inicial') : 0,
    levelMinutes: num('levelMinutes', 'Minutos por nivel'),
    turnSeconds: num('turnSeconds', 'Tiempo por turno'),
    bonus72: !!input.bonus72,
    // Recompras: en los primeros N minutos de juego se puede volver a pagar la entrada (0 = sin recompras).
    rebuyMinutes: input.rebuyMinutes == null ? 0 : Number(input.rebuyMinutes),
    payouts: Array.isArray(input.payouts) ? input.payouts.map(Number) : [],
  };
  if (cfg.maxPlayers < 2 || cfg.maxPlayers > 9) throw new UserError('La cantidad de jugadores debe estar entre 2 y 9');
  if (cfg.entry < 1 || cfg.entry > 1_000_000) throw new UserError('La entrada debe estar entre Bs 1 y Bs 1.000.000');
  if (cfg.smallBlind < 1) throw new UserError('La small blind inicial debe ser al menos 1');
  if (blindMode === 'both' && cfg.bigBlind <= cfg.smallBlind) throw new UserError('La big blind tiene que ser mayor que la small blind (lo habitual es el doble)');
  const unit = blindMode === 'both' ? cfg.bigBlind : cfg.smallBlind;
  if (cfg.startingChips < unit * 20) throw new UserError(`Las fichas iniciales tienen que ser al menos 20 veces la ${blindMode === 'both' ? 'big' : 'small'} blind (${unit * 20})`);
  if (cfg.startingChips > 10_000_000) throw new UserError('Demasiadas fichas iniciales');
  if (cfg.levelMinutes < 2 || cfg.levelMinutes > 60) throw new UserError('Las ciegas tienen que subir cada 2 a 60 minutos');
  if (cfg.turnSeconds < 10 || cfg.turnSeconds > 300) throw new UserError('El tiempo por turno debe estar entre 10 y 300 segundos');
  if (!REBUY_OPTIONS.includes(cfg.rebuyMinutes)) throw new UserError('Elegí un período de recompras válido');
  const p = cfg.payouts;
  if (!p.length || p.length > 5) throw new UserError('Elegí cuántos jugadores cobran (de 1 a 5)');
  if (p.length > cfg.maxPlayers - 1 && !(cfg.maxPlayers === 2 && p.length === 1)) throw new UserError('No pueden cobrar tantos jugadores como los que entran: tiene que haber al menos un perdedor');
  if (p.some((x) => !Number.isInteger(x) || x < 1)) throw new UserError('Cada premio debe ser un porcentaje entero de al menos 1%');
  if (p.reduce((a, b) => a + b, 0) !== 100) throw new UserError('Los porcentajes de los premios tienen que sumar 100%');
  for (let i = 1; i < p.length; i++) if (p[i] > p[i - 1]) throw new UserError('Cada puesto tiene que cobrar igual o menos que el anterior');
  return cfg;
}

const REBUY_OPTIONS = [0, 10, 15, 20, 30, 45, 60];

const ordinal = (n) => `${n}.º`;

module.exports = { REBUY_OPTIONS, PAYOUT_PRESETS, LADDER, blindLevels, prizeAmounts, effectivePayouts, validateTournament, ordinal, nice };
