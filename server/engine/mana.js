/**
 * Mana costs and payment.
 *
 * parseCost('{2}{R}{G/P}', x) → { generic, colored: { W,U,B,R,G,C }, phyrexian: ['G'], hasX }
 * solvePayment(cost, sources, life, pool) → { tap, fromPool, life, excess, pain } or null
 *   (a source may carry pain: [colors] — making one of those colors for a colored
 *   requirement deals 1 damage; generic and floating mana use its painless {C} first)
 *
 * A source taps for ALL of its units at once: units = [[colors], [colors], …].
 *   Forest                     [['G']]
 *   Forest + Nissa             [['G'], ['G']]        ("tap a Forest → add an additional {G}")
 *   Overgrown Tomb + Nissa     [['B','G'], ['G']]
 * (legacy { options } is read as a single unit). Floating mana in the pool pays first;
 * mana produced but not needed is returned as `excess` and goes back into the pool.
 * The solver is exact: "can I pay this?" is never answered wrongly.
 */
const COLORS = ['W', 'U', 'B', 'R', 'G'];
const POOL_COLORS = [...COLORS, 'C'];

function parseCost(str, x = 0) {
  const cost = { generic: 0, colored: { W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 }, phyrexian: [], hasX: false };
  for (const sym of (str || '').match(/\{[^}]+\}/g) || []) {
    const s = sym.slice(1, -1);
    if (/^\d+$/.test(s)) cost.generic += parseInt(s, 10);
    else if (s === 'X') { cost.hasX = true; cost.generic += x; }
    else if (COLORS.includes(s) || s === 'C') cost.colored[s] += 1;
    else if (/^[WUBRG]\/P$/.test(s)) cost.phyrexian.push(s[0]);
    else throw new Error(`Unsupported mana symbol ${sym} in ${str}`);
  }
  return cost;
}

function totalMana(cost) {
  return cost.generic + Object.values(cost.colored).reduce((a, b) => a + b, 0) + cost.phyrexian.length;
}

const emptyPool = () => ({ W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 });

/**
 * Find how to pay `cost` from floating `pool` mana and `sources` (tapped whole).
 * Prefers mana over life for Phyrexian symbols; pays life only while staying above 2.
 */
function solvePayment(cost, sources, life = 20, pool = null) {
  const srcs = sources.map(s => ({ id: s.id, units: s.units || [s.options], pain: s.pain || null }));
  const poolLeft = { ...emptyPool(), ...(pool || {}) };
  const reqs = [];
  for (const c of POOL_COLORS) for (let i = 0; i < cost.colored[c]; i++) reqs.push({ color: c, phy: false });
  for (const c of cost.phyrexian) reqs.push({ color: c, phy: true });
  const supply = (color) => poolLeft[color] + srcs.reduce((n, s) => n + s.units.filter(u => u.includes(color)).length, 0);
  reqs.sort((a, b) => (a.phy - b.phy) || (supply(a.color) - supply(b.color)));

  // Identical sources are interchangeable: try one per signature (kills permutation blow-up).
  const groups = new Map();
  // Painless sources first, then the least flexible.
  for (const s of srcs.slice().sort((a, b) => (!!a.pain - !!b.pain) || a.units.length - b.units.length || a.units.flat().length - b.units.flat().length)) {
    const key = JSON.stringify(s.units.map(u => u.slice().sort()).sort());
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const tapped = new Map(); // id → used flags per unit
  const byId = new Map(srcs.map(s => [s.id, s]));
  let lifePaid = 0;
  const fromPool = emptyPool();
  const pain = []; // sources that made a color that hurts (Adarkar Wastes: {W} or {U} deals 1 damage)
  const hurts = (src, color) => !!src.pain && src.pain.includes(color);

  // Least flexible unit of a source that can make `color`.
  const pickUnit = (units, used, color) => {
    let best = -1;
    units.forEach((u, i) => { if (!used[i] && u.includes(color) && (best === -1 || u.length < units[best].length)) best = i; });
    return best;
  };
  const capacity = () => Object.values(poolLeft).reduce((a, b) => a + b, 0)
    + [...tapped].reduce((n, [id, used]) => n + used.filter(u => !u).length, 0)
    + srcs.filter(s => !tapped.has(s.id)).reduce((n, s) => n + s.units.length, 0);

  const dfs = (i) => {
    if (i === reqs.length) return capacity() >= cost.generic;
    const { color, phy } = reqs[i];
    if (poolLeft[color] > 0) {
      poolLeft[color]--; fromPool[color]++;
      if (dfs(i + 1)) return true;
      poolLeft[color]++; fromPool[color]--;
    }
    for (const [id, used] of tapped) {
      const u = pickUnit(byId.get(id).units, used, color);
      if (u === -1) continue;
      used[u] = true;
      const h = hurts(byId.get(id), color); if (h) pain.push(id);
      if (dfs(i + 1)) return true;
      used[u] = false; if (h) pain.pop();
    }
    for (const members of groups.values()) {
      const s = members.find(m => !tapped.has(m.id));
      if (!s) continue;
      const used = s.units.map(() => false);
      const u = pickUnit(s.units, used, color);
      if (u === -1) continue;
      used[u] = true;
      tapped.set(s.id, used);
      const h = hurts(s, color); if (h) pain.push(s.id);
      if (dfs(i + 1)) return true;
      tapped.delete(s.id); if (h) pain.pop();
    }
    if (phy && life - lifePaid - 2 > 2) {
      lifePaid += 2;
      if (dfs(i + 1)) return true;
      lifePaid -= 2;
    }
    return false;
  };
  if (!dfs(0)) return null;

  // Generic: already-produced units first, then floating mana, then tap more (smallest first).
  let need = cost.generic;
  const excess = emptyPool();
  for (const [id, used] of tapped) {
    byId.get(id).units.forEach((u, i) => {
      if (used[i]) return;
      if (need > 0) { used[i] = true; need--; }
    });
  }
  for (const c of POOL_COLORS) { const k = Math.min(poolLeft[c], need); poolLeft[c] -= k; fromPool[c] += k; need -= k; }
  for (const s of srcs.filter(x => !tapped.has(x.id)).sort((a, b) => a.units.length - b.units.length)) {
    if (need <= 0) break;
    const used = s.units.map(() => false);
    for (let i = 0; i < used.length && need > 0; i++) { used[i] = true; need--; }
    tapped.set(s.id, used);
  }
  // Whatever tapped sources produced beyond the cost floats in the pool.
  for (const [id, used] of tapped) byId.get(id).units.forEach((u, i) => { if (!used[i]) excess[u[0]]++; });
  return { tap: [...tapped.keys()], fromPool, life: lifePaid, excess, pain };
}

module.exports = { parseCost, solvePayment, totalMana, emptyPool, COLORS, POOL_COLORS };
