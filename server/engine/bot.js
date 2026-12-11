/**
 * Bots for the simulator. They only ever pick from legalActions(s) (or fill a
 * template with choices the engine then validates) — a bot can't cheat, so any
 * illegal state reached is an engine bug.
 *
 *  'chaos'    uniformly random legal choices — explores odd corners of the engine.
 *  'sensible' plays like a simple human — lands first, spends mana, attacks, blocks
 *             sensibly — so games look like real games and actually finish.
 */
const R = require('./rng');
const db = require('./cardDb');
const G = require('./game');

const isLandName = (n) => db.char(n).is('Land');
const cardIn = (s, id) => {
  for (const p of [0, 1]) for (const z of ['hand', 'library', 'graveyard', 'exile']) {
    const c = s.players[p][z].find(x => x.id === id); if (c) return c;
  }
  return G.find(s, id);
};

function randomSubset(rng, ids, k) {
  return R.shuffle(rng, ids.slice()).slice(0, k);
}

// ─── Template filling (shared) ──────────────────────────────────────────────
function fillBlocks(s, rng, tpl, wantBlock) {
  const attackers = tpl.attackers.map(id => G.find(s, id)).filter(Boolean);
  const blocks = [];
  for (const bid of R.shuffle(rng, tpl.eligible.slice())) {
    const B = G.find(s, bid);
    const options = attackers.filter(A => G.canBlock(B, A, s) && wantBlock(B, A));
    if (options.length) blocks.push({ blocker: bid, attacker: R.pick(rng, options).id });
  }
  // Menace: a lone blocker on a menace attacker is illegal — drop it.
  return blocks.filter(b => !(G.hasKw(G.find(s, b.attacker), 'menace') && blocks.filter(x => x.attacker === b.attacker).length === 1));
}

// ─── Chaos ──────────────────────────────────────────────────────────────────
function chaos(s, actions, rng) {
  const a = R.pick(rng, actions);
  if (!a.template) return a;
  switch (a.type) {
    case 'bottom':
    case 'discard':
      return { type: a.type, player: a.player, cardIds: randomSubset(rng, a.options, a.count) };
    case 'declareAttackers':
      return { type: a.type, player: a.player, attackers: a.eligible.filter(() => R.rand(rng) < 0.5).map(id => ({ id, target: R.pick(rng, a.targets) })) };
    case 'declareBlockers':
      return { type: a.type, player: a.player, blocks: fillBlocks(s, rng, a, () => R.rand(rng) < 0.5) };
    case 'scry':
    case 'surveil': {
      const cards = R.shuffle(rng, a.cards.slice());
      const k = R.int(rng, cards.length + 1);
      return a.type === 'scry'
        ? { type: 'scry', player: a.player, top: cards.slice(0, k), bottom: cards.slice(k) }
        : { type: 'surveil', player: a.player, top: cards.slice(0, k), graveyard: cards.slice(k) };
    }
    case 'chooseCards': {
      const n = a.min + R.int(rng, a.max - a.min + 1);
      return { type: 'chooseCards', player: a.player, cardIds: randomSubset(rng, a.options, n) };
    }
    default: throw new Error(`chaos: unknown template ${a.type}`);
  }
}

// ─── Sensible ───────────────────────────────────────────────────────────────
function sensible(s, actions, rng) {
  const first = actions[0];
  const p = first.player;
  const P = s.players[p];
  const opp = 1 - p;

  switch (first.type) {
    case 'keep':
    case 'mulligan': {
      const lands = P.hand.filter(c => isLandName(c.name)).length;
      const ok = (lands >= 2 && lands <= 5) || P.mulligans >= 2;
      return actions.find(a => a.type === (ok ? 'keep' : 'mulligan')) || first;
    }
    case 'bottom':
    case 'discard': {
      const lands = P.hand.filter(c => isLandName(c.name));
      const spells = P.hand.filter(c => !isLandName(c.name)).sort((a, b) => db.char(b.name).cmc - db.char(a.name).cmc);
      // Drop excess lands when flooded, else the most expensive spells.
      const order = lands.length > 3 ? [...lands, ...spells] : [...spells, ...lands];
      return { type: first.type, player: p, cardIds: order.slice(0, first.count).map(c => c.id) };
    }
    case 'declareAttackers': {
      const blockers = s.battlefield.filter(c => c.controller === opp && G.isType(c, 'Creature', s) && !c.tapped);
      const attackers = first.eligible.filter(id => {
        const A = G.find(s, id);
        const pow = G.powerOf(s, A);
        if (pow <= 0) return false;
        // Attack unless an untapped blocker would kill it without dying.
        const badBlock = blockers.some(B => G.canBlock(B, A, s) && G.powerOf(s, B) >= G.toughOf(s, A) && G.toughOf(s, B) > pow);
        return !badBlock || R.rand(rng) < 0.2;
      });
      return { type: first.type, player: p, attackers: attackers.map(id => ({ id, target: 'player' })) };
    }
    case 'declareBlockers': {
      const incoming = first.attackers.reduce((n, id) => n + Math.max(0, G.powerOf(s, G.find(s, id))), 0);
      const desperate = incoming >= P.life - 3;
      return {
        type: first.type, player: p,
        blocks: fillBlocks(s, rng, first, (B, A) => {
          const kills = G.powerOf(s, B) >= G.toughOf(s, A);
          const survives = G.toughOf(s, B) > G.powerOf(s, A);
          return survives || kills || desperate;
        }),
      };
    }
    case 'chooseTargets': {
      const beneficial = !!G.lookup(s.pending.key).beneficial;
      const good = actions.filter(a => goodTargets(s, a.targets, opp, beneficial) && a.targets.some(Boolean));
      return R.pick(rng, good.length ? good : actions);
    }
    case 'choose':
      return actions.find(a => a.option === 'pay') || first;
    case 'scry':
    case 'surveil': {
      const landsOut = s.battlefield.filter(c => c.controller === p && G.isType(c, 'Land', s)).length;
      const keep = (id) => {
        const c = cardIn(s, id);
        const ch = db.char(c.name);
        return ch.is('Land') ? landsOut < 5 : ch.cmc <= landsOut + 1;
      };
      const top = first.cards.filter(keep), rest = first.cards.filter(id => !keep(id));
      return first.type === 'scry' ? { type: 'scry', player: p, top, bottom: rest } : { type: 'surveil', player: p, top, graveyard: rest };
    }
    case 'chooseCards': {
      // Value: tokens and lands are cheap to lose; otherwise mana value.
      const value = (id) => {
        const c = cardIn(s, id);
        if (c.token) return 0;
        const ch = db.char(c.name);
        return ch.is('Land') ? 0.5 : ch.cmc + 1;
      };
      const best = first.pick !== 'worst';
      // Permanents someone else controls are worth nothing to "best" picks (Teferi: untap lands).
      const mine = (id) => { const c = G.find(s, id); return !c || c.controller === p; };
      if (best && !first.options.every(mine)) {
        const ranked = first.options.slice().sort((x, y) => (mine(y) ? value(y) : -1) - (mine(x) ? value(x) : -1));
        const n = Math.max(first.min, Math.min(first.max, first.options.filter(mine).length));
        return { type: 'chooseCards', player: p, cardIds: ranked.slice(0, n) };
      }
      const sorted = first.options.slice().sort((x, y) => (best ? value(y) - value(x) : value(x) - value(y)));
      return { type: 'chooseCards', player: p, cardIds: sorted.slice(0, best ? first.max : first.min) };
    }
    default: break;
  }

  // Priority. Lands first — exiled "may play" cards before they expire.
  const lands = actions.filter(a => a.type === 'playLand');
  if (lands.length) {
    const exiled = lands.find(a => P.exile.some(c => c.id === a.cardId));
    if (exiled) return exiled;
    const choice = lands[0];
    // Shock lands: pay 2 life to have it untapped while life is comfortable.
    const pay = lands.find(a => a.cardId === choice.cardId && a.payLife);
    return pay && P.life >= 10 ? pay : choice;
  }
  const casts = actions.filter(a => a.type === 'cast');
  const myMain = s.active === p && (s.step === 'main1' || s.step === 'main2') && s.stack.length === 0;
  // Big mana abilities (Nykthos: devotion mana) before casting, when they net real mana.
  const bigMana = actions.filter(a => a.type === 'activateMana' && a.choice && G.devotion(s, p, a.choice) >= 3);
  if (bigMana.length && myMain && R.rand(rng) < 0.5) return R.pick(rng, bigMana);
  const sane = casts.filter(a => goodTargets(s, a.targets, opp, false, spellSpecs(s, a)) && botWants(s, p, a));
  if (sane.length) {
    if (myMain) {
      const cmc = (a) => db.char(cardIn(s, a.cardId).name).cmc;
      const best = Math.max(...sane.map(cmc));
      const top = sane.filter(a => cmc(a) === best);
      const cheap = top.filter(a => a.alt === 'spectacle'); // same spell, less mana
      return R.pick(rng, cheap.length ? cheap : top);
    }
    // Instant-speed play outside own main phase, now and then (exercises the stack).
    if (R.rand(rng) < 0.25) return R.pick(rng, sane);
  }
  // Activated abilities, with targets that make sense for the ability.
  // Granted abilities already carry their full key; graveyard abilities aren't on the battlefield.
  const abilityOf = (a) => G.lookup(a.ability.includes('#') ? a.ability : `${prefixOf(cardIn(s, a.cardId))}#${a.ability}`);
  const specOf = (a) => (a.mode === undefined ? abilityOf(a).targets : abilityOf(a).modes[a.mode].targets); // "choose one" abilities
  const acts = actions.filter(a => a.type === 'activate' && goodTargets(s, a.targets, opp, !!abilityOf(a).beneficial, specOf(a))
    && (!abilityOf(a).botWants || abilityOf(a).botWants(s, p, a, G.helpers(s))));
  // Planeswalkers: use a loyalty ability every turn in the main phase.
  const loyalty = acts.filter(a => abilityOf(a).loyalty !== undefined);
  if (loyalty.length && myMain && R.rand(rng) < 0.9) return R.pick(rng, loyalty);
  // Others (animate a land, crack a Clue, grant lifelink …): once per permanent per turn.
  const other = acts.filter(a => abilityOf(a).loyalty === undefined && !(cardIn(s, a.cardId).mods || []).length);
  if (other.length && s.active === p && s.step === 'beginCombat' && R.rand(rng) < 0.6) return R.pick(rng, other);
  const sorcerySpeed = other.filter(a => abilityOf(a).sorcerySpeed);
  if (sorcerySpeed.length && myMain && R.rand(rng) < 0.3) return R.pick(rng, sorcerySpeed); // e.g. a Map token
  if (other.length && s.active !== p && s.step === 'end' && R.rand(rng) < 0.3) return R.pick(rng, other);
  return actions.find(a => a.type === 'pass');
}

const prefixOf = (c) => (c.token ? c.token.impl : c.name);

/** A card's own hint for bots (board wipes only when they hurt the opponent more, Farewell's modes). */
function botWants(s, p, a) {
  const face = castImpl(s, a);
  return !face || !face.botWants || face.botWants(s, p, a, G.helpers(s));
}

/** The implementation a cast action casts: its face, or the overloaded version. */
function castImpl(s, a) {
  const f = G.faceInfo(cardIn(s, a.cardId), a.face || 'main', a.alt || null);
  return f ? f.impl : null;
}

/** Target specs of the spell a cast action casts (or [] if it has no implementation). */
function spellSpecs(s, a) {
  return G.spellSpec(castImpl(s, a), a.modes);
}

/**
 * Harmful effects should hit the opponent's things; beneficial ones our own. null = no
 * target. A spec entry with beneficial: true marks that one target as ours (Primal Might).
 */
function goodTargets(s, targets, opp, beneficial = false, specs = []) {
  const me = 1 - opp;
  return targets.every((t, i) => {
    const want = (beneficial || (specs[i] && specs[i].beneficial)) ? me : opp;
    if (!t) return true;
    if (t.kind === 'player') return t.player === want;
    if (t.kind === 'card') return true; // cards in graveyards (e.g. reanimation targets)
    if (t.kind === 'spell') return (s.stack.find(i => i.sid === t.id) || {}).controller === want; // counter THEIR spells
    return (G.find(s, t.id) || {}).controller === want;
  });
}

function makeBot(policy, seed) {
  const rng = { rng: R.seedState(seed) };
  const fn = policy === 'chaos' ? chaos : sensible;
  return (s, actions) => fn(s, actions, rng);
}

module.exports = { makeBot };
