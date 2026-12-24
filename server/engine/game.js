/**
 * Tap & Go rules engine — the single authority over a game.
 *
 * Pure game logic: no sockets, no UI, no randomness except the seeded RNG stored in
 * the state. The state is plain JSON (serializable, replayable from its seed).
 *
 *   const s = createGame({ decks: ['Red Aggro', 'Blue Control'], seed: 7 });
 *   while (!s.over) applyAction(s, chooseFrom(legalActions(s)));
 *
 * Every step waits for a DECISION (s.pending = { player, kind }):
 *   mulligan · bottom · priority · attackers · blockers · discard
 *   triggerTargets (choose targets for a triggered ability going on the stack)
 *   choice (a "you may" / mode choice during resolution) · scry
 * legalActions(s) lists what the deciding player may do (multi-select decisions return
 * one template); applyAction(s, a) validates fully and applies, then advances.
 *
 * Card rules come ONLY from explicit implementations in ./cards. Engine-level pieces
 * (keywords, triggers, stack, costs, tokens, continuous effects) live here.
 *
 * Characteristics can depend on the game state (Heliod's devotion, Adeline's power), so
 * isType(c, t, s) / powerOf(s, c) take the state; calling them without it for such a
 * card throws instead of silently computing a wrong answer.
 */
const db = require('./cardDb');
const { parseCost, solvePayment, totalMana, emptyPool, POOL_COLORS } = require('./mana');
const R = require('./rng');
const IMPLS = require('./cards');

const STEPS = ['untap', 'upkeep', 'draw', 'main1', 'beginCombat', 'declareAttackers', 'declareBlockers',
  'firstStrikeDamage', 'combatDamage', 'endCombat', 'main2', 'end', 'cleanup'];
const MAX_HAND = 7;
const IMPLEMENTED_KEYWORDS = new Set(['flying', 'reach', 'trample', 'haste', 'vigilance', 'deathtouch', 'lifelink',
  'first strike', 'double strike', 'menace', 'indestructible', 'flash', 'hexproof', 'defender', 'prowess',
  'training', 'battle cry', 'undying']);
const CLUE = { name: 'Clue', types: ['Artifact'], subtypes: ['Clue'], impl: 'token:Clue' };

// ─── Characteristics (base + continuous effects + counters) ──────────────────
const tokenChars = new Map();
/** Printed characteristics: the card's face (back face once transformed) or the token's definition. */
function baseChar(c) {
  if (!c.token) {
    const ch = db.char(c.name);
    return c.transformed && ch.back ? ch.back : ch;
  }
  const key = `${c.name}|${JSON.stringify(c.token)}`;
  let ch = tokenChars.get(key);
  if (!ch) {
    // A token copy (e.g. eternalize) keeps the original's keywords and supertypes.
    const orig = c.token.copyOf ? db.char(c.token.copyOf) : null;
    ch = db.makeTokenChar({ name: c.name, ...(orig ? { keywords: orig.keywords, supertypes: orig.supertypes } : {}), ...c.token });
    tokenChars.set(key, ch);
  }
  return ch;
}
const modsOf = (c) => c.mods || [];
const implOf = (c) => (c.token ? IMPLS[c.token.impl || c.token.copyOf] : IMPLS[c.name]) || null;
const staticOf = (c) => {
  const st = (implOf(c) && implOf(c).static) || {};
  return st.face === 'front' && c.transformed ? {} : st; // a front-face static doesn't work on the back face
};
const prefixOf = (c) => (c.token ? (c.token.impl || c.token.copyOf) : c.name);
/** Colors: set by effects (Den becomes red), else the printed/token colors. */
function colorsOf(c) {
  let colors = baseChar(c).colors || [];
  for (const m of modsOf(c)) if (m.colors) colors = m.colors;
  return colors;
}

function needState(s, c, what) {
  if (!s) throw new Error(`${what} of ${c.name} depends on the game state — pass the state`);
}

/** Helpers handed to card implementations (bound to one state). */
function helpers(s) {
  return {
    isType: (c, t) => isType(c, t, s),
    isCardType: (c, t) => baseChar(c).is(t),
    subtypes: (c) => baseChar(c).subtypes.slice(),
    find: (id) => find(s, id),
    devotion: (p, color) => devotion(s, p, color),
    mv: (c) => (c.token ? 0 : baseChar(c).cmc),
    powerOf: (c) => powerOf(s, c),
    toughnessOf: (c) => toughOf(s, c),
    colors: (c) => colorsOf(c),
    isIndestructible: (c) => isIndestructible(s, c),
    isBasicLand: (c) => baseChar(c).is('Land') && baseChar(c).supertypes.includes('Basic'),
    isPermanentCard: (c) => baseChar(c).isPermanent,
    /** Shock lands: life it asks for as it enters (0 if none). */
    etbPayLife: (c) => staticOf(c).etbPayLife || 0,
    card: (id) => find(s, id) || (findAnywhere(s, id) || {}).card || null,
    /** Card types of a spell on the stack (its cast face). */
    spellTypes: (it) => (it.kind === 'spell' ? faceInfo(it.card, it.face, it.alt).types.slice() : []),
  };
}

function typesOf(c, s) {
  let base = baseChar(c).types;
  for (const m of modsOf(c)) if (m.setTypes) base = m.setTypes; // "It's an Aura enchantment" replaces its types
  const t = new Set(base);
  for (const m of modsOf(c)) for (const x of m.types || []) t.add(x);
  let types = [...t];
  const st = staticOf(c);
  if (st.types) { // type-changing static ability (e.g. Heliod), only on the battlefield
    needState(s, c, 'types');
    if (s.battlefield.includes(c)) types = st.types(s, c, types, helpers(s));
  }
  return types;
}
const isType = (c, t, s) => typesOf(c, s).includes(t);
const hasKw = (c, kw) => baseChar(c).keywords.includes(kw) || modsOf(c).some(m => (m.keywords || []).includes(kw));

function ptOf(s, c, i) {
  const ch = baseChar(c);
  let v = db.num(i === 0 ? ch.power : ch.toughness);
  const cda = i === 0 ? staticOf(c).power : staticOf(c).toughness; // characteristic-defining
  if (cda) { needState(s, c, 'P/T'); v = cda(s, c, helpers(s)); }
  for (const m of modsOf(c)) if (m.setPT) v = m.setPT[i];          // characteristic-setting
  for (const m of modsOf(c)) v += (i === 0 ? m.power : m.toughness) || 0; // modifications
  return v + ((c.counters && c.counters['+1/+1']) || 0) - ((c.counters && c.counters['-1/-1']) || 0);
}
const powerOf = (s, c) => ptOf(s, c, 0);
const toughOf = (s, c) => ptOf(s, c, 1);
const find = (s, id) => s.battlefield.find(c => c.id === id);
/** Indestructible, incl. from emblems (Nissa −8: "Lands you control have indestructible"). */
const isIndestructible = (s, c) => hasKw(c, 'indestructible')
  || (isType(c, 'Land', s) && s.players[c.controller].emblems.includes('landsIndestructible'));

/** Emblems with a static ability over your creatures (Elspeth, Sun's Champion −7). */
const EMBLEM_STATICS = {
  creaturesPlus2Flying: { power: 2, toughness: 2, keywords: ['flying'] },
};
/**
 * Continuous effects from static abilities and emblems: a permanent's effects on itself
 * (`static.selfMods` — "as long as this is monstrous, it has hexproof"), anthems of other
 * permanents (`static.anthem(s, source, creature, h)` → a mod or null — "creatures you control
 * get +1/+1") and emblems. They apply to permanents that enter later too, so they are kept as
 * `derived` mods, recomputed before every SBA check and when a permanent enters (so any
 * characteristic query sees them).
 */
function refreshDerived(s, only) {
  const anthems = s.battlefield.filter(x => staticOf(x).anthem);
  for (const c of only ? [only] : s.battlefield) {
    c.mods = modsOf(c).filter(m => !m.derived);
    const st = staticOf(c);
    if (st.selfMods) for (const m of st.selfMods(s, c, helpers(s))) c.mods.push({ derived: true, ...m });
    if (!isType(c, 'Creature', s)) continue;
    for (const src of anthems) {
      const m = staticOf(src).anthem(s, src, c, helpers(s));
      if (m) c.mods.push({ derived: true, ...m });
    }
    for (const e of s.players[c.controller].emblems) if (EMBLEM_STATICS[e]) c.mods.push({ derived: true, ...EMBLEM_STATICS[e] });
  }
}

/** Devotion to a color: mana symbols of that color among mana costs of p's permanents. */
function devotion(s, p, color) {
  let n = 0;
  for (const c of s.battlefield) {
    if (c.controller !== p || c.token) continue;
    for (const sym of (baseChar(c).manaCost || '').match(/\{[^}]+\}/g) || []) if (sym.slice(1, -1).split('/').includes(color)) n++;
  }
  return n;
}

/** Mods with a "for as long as" duration are active only while their condition holds. */
function modActive(s, c, m) {
  if (m.until !== 'whileSource') return true;
  const src = s.battlefield.find(x => x.oid === m.sourceOid);
  return !!src && src.controller === c.controller;
}
const restricted = (s, c, flag) => modsOf(c).some(m => m[flag] && modActive(s, c, m));

// ─── Abilities: lookup by stable string key (keeps state serializable) ───────
// '#prowess' → engine keyword; 'Card Name#spell' / '#adventure' → spell faces;
// 'Card Name#abilityKey' → IMPLS[name].abilities[abilityKey]; tokens use 'token:Name#…'.
const BUILTIN = {
  prowess: {
    kind: 'trigger', on: 'cast',
    match: (s, ev, c) => ev.player === c.controller && ev.noncreature,
    resolve: (fx, ctx) => fx.pump(ctx.sourceId, 1, 1),
  },
  // "Whenever this creature attacks with another creature with greater power, put a +1/+1 counter on it."
  training: {
    kind: 'trigger', on: 'attacks',
    match: (s, ev, c) => ev.attackerId === c.id && s.combat.attackers.some(a => {
      const o = find(s, a.id);
      return a.id !== c.id && o && powerOf(s, o) > powerOf(s, c);
    }),
    resolve: (fx, ctx) => fx.addCounter(ctx.sourceId, '+1/+1', 1),
  },
  // "Whenever this creature attacks, each other attacking creature gets +1/+0 until end of turn."
  battleCry: {
    kind: 'trigger', on: 'attacks',
    match: (s, ev, c) => ev.attackerId === c.id,
    resolve: (fx, ctx) => { for (const a of fx.attackers()) if (a.id !== ctx.sourceId) fx.pump(a.id, 1, 0); },
  },
  // Undying: "When this creature dies, if it had no +1/+1 counters on it, return it to the
  // battlefield under its owner's control with a +1/+1 counter on it."
  undying: {
    kind: 'trigger', on: 'dies', self: true,
    resolve: (fx, ctx) => fx.graveyardToBattlefield(ctx.sourceId, { counters: { '+1/+1': 1 } }),
  },
  // Blitz: the creature has "When this creature dies, draw a card." …
  blitzDraw: { kind: 'trigger', on: 'dies', self: true, resolve: (fx, ctx) => fx.draw(ctx.controller, 1) },
  // … and is sacrificed at the beginning of the next end step.
  blitzSacrifice: { kind: 'delayed', resolve: (fx, ctx) => fx.sacrificeIfSame(ctx.ev.cardId, ctx.ev.oid) },
  // Casualty: "When you do [sacrifice], copy this spell and you may choose new targets for the copy."
  casualty: {
    kind: 'trigger', on: 'casualty', // reflexive: queued by the cast itself, never by an event
    resolve: (fx, ctx) => fx.copySpell(ctx.ev.spell),
  },
};

/** Continuations of engine-level decisions (fx.copySpell), named '#name' in s.suspended.cont. */
const ENGINE_CONTINUATIONS = {
  copyTargets: (s, ctx, targets) => putCopy(s, ctx.controller, ctx.data, targets),
};

/** Double-faced cards: abilities marked face: 'back' work only while transformed, others only before. */
const abilityActive = (c, a) => (a.face === 'back') === !!(c && c.transformed);

/** Spell faces of an implementation: the spell, its adventure, its overloaded version. */
const SPELL_PARTS = ['spell', 'adventure', 'overload'];
function lookup(key) {
  const i = key.lastIndexOf('#');
  const name = key.slice(0, i), part = key.slice(i + 1);
  if (!name) return BUILTIN[part];
  const impl = IMPLS[name];
  if (!impl) throw new Error(`No implementation for ${key}`);
  const out = SPELL_PARTS.includes(part) ? impl[part] : (impl.abilities && impl.abilities[part]);
  if (!out) throw new Error(`No ability ${key}`);
  return out;
}

/** Triggered-ability keys a permanent currently has on the battlefield. */
function abilitiesOf(c) {
  const keys = [];
  if (hasKw(c, 'prowess')) keys.push('#prowess');
  if (hasKw(c, 'training')) keys.push('#training');
  if (hasKw(c, 'battle cry')) keys.push('#battleCry');
  const impl = implOf(c);
  if (impl && impl.abilities) {
    for (const [k, a] of Object.entries(impl.abilities)) {
      if (a.kind === 'trigger' && !a.granted && !a.detached && (a.zone || 'battlefield') === 'battlefield' && abilityActive(c, a)) keys.push(`${prefixOf(c)}#${k}`);
    }
  }
  for (const m of modsOf(c)) for (const g of m.grant || []) keys.push(g);
  return keys;
}

/** Rules text the engine does NOT yet execute for this card (null = fully handled). */
function unimplementedText(name) {
  if (IMPLS[name] && IMPLS[name].complete) return null;
  const c = db.char(name);
  const lines = c.oracle.replace(/\([^)]*\)/g, '').split('\n').map(l => l.trim()).filter(Boolean).filter(line => {
    const parts = line.replace(/\.$/, '').split(/,\s*/).map(p => p.toLowerCase());
    if (parts.every(p => IMPLEMENTED_KEYWORDS.has(p))) return false;
    if (/^\{T\}: Add [^.]*\.$/.test(line) && db.manaOptions(name)) return false;
    return true;
  });
  return lines.length ? lines.join(' / ') : null;
}

// ─── Creation ────────────────────────────────────────────────────────────────
function newCard(s, name, owner) {
  db.char(name); // validates the name
  return { id: `c${s.nextId++}`, name, owner, controller: owner, tapped: false, sick: false, damage: 0, deathtouched: false, counters: {}, mods: [] };
}

function blankState(seed) {
  return {
    seed, rng: R.seedState(seed),
    turn: 0, active: 0, step: 'mulligan', priority: null, passes: 0,
    players: [0, 1].map(i => ({ name: `P${i}`, deck: null, life: 20, poison: 0, library: [], hand: [], graveyard: [], exile: [],
      landsPlayed: 0, extraLands: 0, mulligans: 0, kept: false, drewFromEmpty: false, lostLifeThisTurn: false, permanentLeftThisTurn: false,
      pool: emptyPool(), emblems: [], cardCount: 0 })),
    battlefield: [], stack: [], combat: null, pending: null,
    triggerQueue: [], delayed: [], timedTriggers: [], timedEffects: [], tokenLki: {}, suspended: null, resumePriority: null, noPrevention: false, preventCombatDamage: false,
    over: false, winner: null, reason: null, firstPlayer: 0, nextId: 1,
    stats: { actions: 0, casts: {}, resolvedWithoutImpl: {}, enteredWithoutImpl: {} },
  };
}

function createGame({ decks, seed = 1, names } = {}) {
  if (!Array.isArray(decks) || decks.length !== 2) throw new Error('createGame needs two deck names');
  const s = blankState(seed);
  for (const p of [0, 1]) {
    const P = s.players[p];
    P.deck = decks[p];
    if (names && names[p]) P.name = names[p];
    for (const { name, qty } of db.getDeck(decks[p]).cards) for (let i = 0; i < qty; i++) P.library.push(newCard(s, name, p));
    P.cardCount = P.library.length;
    R.shuffle(s, P.library);
  }
  s.firstPlayer = R.int(s, 2);
  s.active = s.firstPlayer;
  for (const p of [0, 1]) drawCards(s, p, 7);
  s.pending = { player: s.firstPlayer, kind: 'mulligan' };
  return s;
}

// ─── Zones ───────────────────────────────────────────────────────────────────
function resetCard(c) {
  c.controller = c.owner; c.tapped = false; c.sick = false; c.damage = 0; c.deathtouched = false; c.counters = {}; c.mods = [];
  delete c.playable; delete c.onAdventure; delete c.linked; delete c.exiledUntilLeaves;
  delete c.oid; delete c.enteredTurn; delete c.loyaltyUsedTurn; delete c.attachedTo; delete c.transformed; delete c.faceDown;
  delete c.skipNextUntap; delete c.monstrous;
}

function drawCards(s, p, n) {
  const P = s.players[p];
  for (let i = 0; i < n; i++) {
    if (!P.library.length) { P.drewFromEmpty = true; return; }
    P.hand.push(P.library.shift());
    if (s.turn > 0) emit(s, { type: 'draw', player: p });
  }
}

function findAnywhere(s, id) {
  for (const p of [0, 1]) for (const z of ['graveyard', 'exile', 'hand', 'library']) {
    const c = s.players[p][z].find(x => x.id === id);
    if (c) return { card: c, zone: z, player: p };
  }
  return null;
}

/** opts: { tapped, attacking: target ('player' | pwId), counters: {name: n}, mods: [...], attachTo: id, loyaltyDelta } */
function enterBattlefield(s, card, controller, opts = {}) {
  resetCard(card);
  card.controller = controller;
  card.sick = true;
  card.oid = s.nextId++;      // a new object (rule 400.7): links to the old one end
  card.enteredTurn = s.turn;
  if (isType(card, 'Planeswalker', s)) card.counters.loyalty = db.num(baseChar(card).loyalty) + (opts.loyaltyDelta || 0);
  if (opts.attachTo) card.attachedTo = opts.attachTo; // an Aura put onto the battlefield attached
  const st = staticOf(card);
  if (st.etbTapped && st.etbTapped(s, card, controller, helpers(s))) card.tapped = true;
  if (opts.tapped) card.tapped = true;
  for (const [k, n] of Object.entries(opts.counters || {})) card.counters[k] = (card.counters[k] || 0) + n;
  for (const m of opts.mods || []) card.mods.push({ ...m });
  if (st.etbPayLife) { // shock lands: "you may pay 2 life. If you don't, it enters tapped."
    if (opts.payLife) loseLife(s, controller, st.etbPayLife); else card.tapped = true;
  }
  s.battlefield.push(card);
  refreshDerived(s, st.anthem ? null : card); // an anthem entering affects every creature
  if (opts.attacking && s.combat) s.combat.attackers.push({ id: card.id, target: opts.attacking });
  if (!card.token && unimplementedText(card.name)) s.stats.enteredWithoutImpl[card.name] = (s.stats.enteredWithoutImpl[card.name] || 0) + 1;
  emit(s, { type: 'etb', cardId: card.id });
}

function leaveBattlefield(s, id, zone) {
  const i = s.battlefield.findIndex(c => c.id === id);
  if (i === -1) return null;
  const died = zone === 'graveyard' && isType(s.battlefield[i], 'Creature', s); // before it leaves (types may depend on it)
  const [card] = s.battlefield.splice(i, 1);
  if (s.combat) {
    s.combat.attackers = s.combat.attackers.filter(a => a.id !== id);
    s.combat.blocks = s.combat.blocks.filter(b => b.blocker !== id && b.attacker !== id);
  }
  s.players[card.controller].permanentLeftThisTurn = true; // revolt
  // Its own leaves-the-battlefield / dies triggers look back at it as it last existed.
  const lki = { counters: { ...card.counters }, controller: card.controller, oid: card.oid, token: !!card.token, subtypes: baseChar(card).subtypes.slice() };
  const selfKeys = [];
  const impl = implOf(card);
  if (impl && impl.abilities) {
    for (const [k, a] of Object.entries(impl.abilities)) {
      if (a.kind === 'trigger' && abilityActive(card, a) && (a.on === 'ltb' || (died && a.on === 'dies' && a.self))) selfKeys.push(`${prefixOf(card)}#${k}`);
    }
  }
  if (died) {
    for (const m of modsOf(card)) for (const g of m.grant || []) if (lookup(g).on === 'dies' && lookup(g).self) selfKeys.push(g);
    if (hasKw(card, 'undying') && !(card.counters['+1/+1'] > 0)) selfKeys.push('#undying'); // intervening "if"
  }
  for (const key of selfKeys) {
    s.triggerQueue.push({ key, sourceId: card.id, sourceOid: card.oid, sourceName: card.name, controller: card.controller,
      ev: { type: lookup(key).on, cardId: card.id, lki, linked: card.linked ? JSON.parse(JSON.stringify(card.linked)) : null } });
  }
  const returning = card.exiledUntilLeaves || [];
  if (!card.token) { resetCard(card); s.players[card.owner][zone].push(card); } // tokens cease to exist
  else s.tokenLki[card.id] = { name: card.name, token: card.token, owner: card.owner, controller: card.controller, counters: { ...card.counters }, mods: modsOf(card).slice() }; // its abilities still know what it was
  // "Exile … until this leaves the battlefield" ends now: those cards return (Portable Hole).
  for (const rid of returning) {
    const f = findAnywhere(s, rid);
    if (f && f.zone === 'exile') {
      s.players[f.player].exile.splice(s.players[f.player].exile.indexOf(f.card), 1);
      enterBattlefield(s, f.card, f.card.owner);
    }
  }
  if (died) emit(s, { type: 'dies', cardId: card.id, controller: lki.controller, token: lki.token, subtypes: lki.subtypes });
  return card;
}

// ─── Life & damage ───────────────────────────────────────────────────────────
function loseLife(s, p, n) {
  if (!(n > 0)) return;
  s.players[p].life -= n;
  s.players[p].lostLifeThisTurn = true;
}
function gainLife(s, p, n) {
  if (!(n > 0)) return;
  if (s.timedEffects.some(e => e.kind === 'opponentsCantGainLife' && e.controller !== p)) return; // Roiling Vortex
  s.players[p].life += n;
  emit(s, { type: 'gainLife', player: p, amount: n });
}

/** Is damage from `source` to `target` prevented by a "to and by that permanent" effect? */
function damagePreventedFor(s, source, target) {
  const shielded = (id, oid) => s.timedEffects.some(e => e.kind === 'preventDamage' && e.id === id && e.oid === oid);
  if (source && find(s, source.id) === source && shielded(source.id, source.oid)) return true; // a source on the battlefield
  if (target.kind === 'perm') { const t = find(s, target.id); if (t && shielded(t.id, t.oid)) return true; }
  return false;
}

/**
 * Deal damage, applying replacement effects. Returns { dealt }. opts.combat marks combat
 * damage; opts.gains collects lifelink so simultaneous combat damage is ONE life-gain event.
 */
function applyDamage(s, source, target, n, opts = {}) {
  if (!(n > 0)) return { dealt: 0 };
  // "Prevent all combat damage that would be dealt this turn" (Tangle) — unless damage can't be prevented.
  if (opts.combat && s.preventCombatDamage && !s.noPrevention) return { dealt: 0 };
  // "Prevent all damage that would be dealt to and dealt by target permanent" (Kiora +1).
  if (!s.noPrevention && damagePreventedFor(s, source, target)) return { dealt: 0 };
  let ev = { source, sourceController: source ? source.controller : null, target, n, combat: !!opts.combat, asCounters: false };
  for (const perm of s.battlefield) {
    const st = staticOf(perm);
    if (st.replaceDamage) ev = st.replaceDamage(s, perm, ev, helpers(s));
  }
  if (ev.target.kind === 'player') {
    loseLife(s, ev.target.player, ev.n);
    emit(s, { type: 'playerDamaged', player: ev.target.player, sourceId: source ? source.id : null, sourceController: ev.sourceController, amount: ev.n, combat: ev.combat });
  } else {
    const t = find(s, ev.target.id);
    if (!t) return { dealt: 0 };
    if (ev.asCounters) { t.counters['-1/-1'] = (t.counters['-1/-1'] || 0) + ev.n; return { dealt: 0 }; }
    if (isType(t, 'Creature', s)) { t.damage += ev.n; if (source && hasKw(source, 'deathtouch')) t.deathtouched = true; }
    if (isType(t, 'Planeswalker', s)) t.counters.loyalty = (t.counters.loyalty || 0) - ev.n;
    emit(s, { type: 'damaged', targetId: t.id, sourceId: source ? source.id : null, sourceController: ev.sourceController, amount: ev.n, combat: ev.combat });
  }
  if (source && hasKw(source, 'lifelink')) {
    if (opts.gains) opts.gains[source.controller] += ev.n; else gainLife(s, source.controller, ev.n);
  }
  return { dealt: ev.n };
}

// ─── Triggers ────────────────────────────────────────────────────────────────
/** An event happened: queue every triggered ability that triggers on it. */
function emit(s, ev) {
  for (const c of s.battlefield) {
    for (const key of abilitiesOf(c)) {
      const ab = lookup(key);
      if (ab.kind !== 'trigger' || ab.on !== ev.type || ab.self) continue; // self triggers: see leaveBattlefield
      if (ab.match && !ab.match(s, ev, c, helpers(s))) continue;
      s.triggerQueue.push({ key, sourceId: c.id, sourceOid: c.oid, sourceName: c.name, controller: c.controller, ev: { ...ev } });
    }
  }
  // Emblems with a triggered ability (Garruk, Unleashed −7). An emblem is stored as its ability key.
  for (const p of [0, 1]) {
    for (const key of s.players[p].emblems) {
      if (!key.includes('#')) continue;
      const ab = lookup(key);
      if (ab.kind !== 'trigger' || ab.on !== ev.type) continue;
      if (ab.match && !ab.match(s, ev, { id: null, controller: p, owner: p }, helpers(s))) continue;
      s.triggerQueue.push({ key, sourceId: null, sourceOid: null, sourceName: `${key.split('#')[0]} emblem`, controller: p, ev: { ...ev } });
    }
  }
  // Effects that create a triggered ability for a while (Jace +1: "until your next turn, whenever …").
  for (const e of s.timedTriggers) {
    const ab = lookup(e.key);
    if (ab.on !== ev.type) continue;
    if (ab.match && !ab.match(s, ev, { id: null, controller: e.controller, owner: e.controller }, helpers(s))) continue;
    s.triggerQueue.push({ key: e.key, sourceId: null, sourceOid: null, sourceName: e.key.split('#')[0], controller: e.controller, ev: { ...ev } });
  }
  for (const p of [0, 1]) {
    for (const c of s.players[p].graveyard) {
      const impl = IMPLS[c.name];
      if (!impl || !impl.abilities) continue;
      for (const [k, ab] of Object.entries(impl.abilities)) {
        if (ab.kind !== 'trigger' || ab.zone !== 'graveyard' || ab.on !== ev.type) continue;
        if (ab.match && !ab.match(s, ev, c, helpers(s))) continue;
        s.triggerQueue.push({ key: `${c.name}#${k}`, sourceId: c.id, sourceOid: null, sourceName: c.name, controller: c.owner, ev: { ...ev } });
      }
    }
  }
}

/** Put queued triggers on the stack (APNAP). Returns false if a target choice is needed. */
function placeTriggers(s) {
  const order = (t) => (t.controller === s.active ? 0 : 1);
  s.triggerQueue.sort((a, b) => order(a) - order(b));
  while (s.triggerQueue.length) {
    const t = s.triggerQueue[0];
    const choices = triggerChoices(s, t);
    if (!choices.length) { s.triggerQueue.shift(); continue; } // no legal target: removed from the stack
    if (choices.length > 1) {
      s.pending = { player: t.controller, kind: 'triggerTargets', source: t.sourceName, key: t.key, options: choices };
      return false;
    }
    s.triggerQueue.shift();
    emitTargeted(s, pushStack(s, abilityItem(s, t, choices[0])));
  }
  return true;
}
/** Every stack object gets an id (sid): spells and abilities can be targeted and countered. */
function pushStack(s, item) { item.sid = `s${s.nextId++}`; s.stack.push(item); return item; }
const stackItem = (s, sid) => s.stack.find(i => i.sid === sid) || null;
/** "Becomes the target of a spell or ability" (Bonecrusher Giant, ward). */
function emitTargeted(s, item) {
  for (const t of item.targets || []) {
    if (t && t.kind === 'perm') emit(s, { type: 'becomesTarget', targetId: t.id, bySpell: item.kind === 'spell', spellController: item.controller, controller: item.controller, stackId: item.sid });
  }
}
const abilityItem = (s, t, choice) => ({ kind: 'ability', key: t.key, sourceId: t.sourceId, sourceOid: t.sourceOid, sourceName: t.sourceName, controller: t.controller, targets: lockTargets(s, choice.targets), mode: choice.mode, ev: t.ev });

/** Ways to put a trigger on the stack: its targets, and for "choose one" triggers its mode. */
function triggerChoices(s, t) {
  const ab = lookup(t.key);
  if (!ab.modes) return targetCombos(s, t.controller, ab.targets, t.sourceId).map(targets => ({ targets }));
  return ab.modes.flatMap((m, mode) => targetCombos(s, t.controller, m.targets, t.sourceId).map(targets => ({ mode, targets })));
}

// ─── Targets ─────────────────────────────────────────────────────────────────
// A target spec entry is a named kind or an object:
//   { players: bool, perm(s, c, controller, sourceId, h), card(s, c, controller, sourceId, h), upTo: bool }
// perm → a permanent on the battlefield; card → a card in a graveyard; upTo → "up to one".
const TARGET_KINDS = {
  player: { players: true },
  opponent: { players: (p, controller) => p !== controller },
  any: { players: true, perm: (s, c) => isType(c, 'Creature', s) || isType(c, 'Planeswalker', s) },
  creature: { perm: (s, c) => isType(c, 'Creature', s) },
  creatureYouDontControl: { perm: (s, c, ctrl) => isType(c, 'Creature', s) && c.controller !== ctrl },
  creatureOrPlaneswalker: { perm: (s, c) => isType(c, 'Creature', s) || isType(c, 'Planeswalker', s) },
  playerOrPlaneswalker: { players: true, perm: (s, c) => isType(c, 'Planeswalker', s) },
  spell: { spell: (s, it) => it.kind === 'spell' },
};
function normSpec(e) {
  if (typeof e !== 'string') return e;
  if (!TARGET_KINDS[e]) throw new Error(`Unknown target kind ${e}`);
  return TARGET_KINDS[e];
}
const sameTarget = (a, b) => !!a && !!b && a.kind === b.kind && (a.kind === 'player' ? a.player === b.player : a.id === b.id);

function isTargetLegal(s, caster, entry, t, sourceId) {
  if (!t) return false;
  const spec = normSpec(entry);
  if (t.kind === 'player') {
    if (!spec.players || (t.player !== 0 && t.player !== 1)) return false;
    return typeof spec.players === 'function' ? !!spec.players(t.player, caster) : true;
  }
  if (t.kind === 'perm') {
    if (!spec.perm) return false;
    const c = find(s, t.id);
    if (!c) return false;
    if (t.oid !== undefined && c.oid !== t.oid) return false; // 400.7: it left and came back — a new object
    if (c.controller !== caster && hasKw(c, 'hexproof')) return false;
    return !!spec.perm(s, c, caster, sourceId, helpers(s));
  }
  if (t.kind === 'spell') { // a spell (or ability) on the stack; a spell can't target itself
    if (!spec.spell) return false;
    const it = stackItem(s, t.id);
    return !!it && !(it.card && it.card.id === sourceId) && !!spec.spell(s, it, caster, sourceId, helpers(s));
  }
  if (t.kind === 'card') {
    if (!spec.card) return false;
    const f = findAnywhere(s, t.id);
    return !!f && f.zone === 'graveyard' && !!spec.card(s, f.card, caster, sourceId, helpers(s));
  }
  return false;
}

/** Targets as they go on the stack: a permanent target remembers WHICH object it was (400.7). */
function lockTargets(s, targets) {
  return (targets || []).map(t => {
    if (!t) return null;
    const c = t.kind === 'perm' ? find(s, t.id) : null;
    return c && c.oid !== undefined ? { ...t, oid: c.oid } : { ...t };
  });
}

function legalTargets(s, caster, entry, sourceId) {
  const spec = normSpec(entry);
  const out = [];
  if (spec.players) for (const p of [0, 1]) { const t = { kind: 'player', player: p }; if (isTargetLegal(s, caster, entry, t, sourceId)) out.push(t); }
  if (spec.perm) for (const c of s.battlefield) { const t = { kind: 'perm', id: c.id }; if (isTargetLegal(s, caster, entry, t, sourceId)) out.push(t); }
  if (spec.card) for (const p of [0, 1]) for (const c of s.players[p].graveyard) { const t = { kind: 'card', id: c.id }; if (isTargetLegal(s, caster, entry, t, sourceId)) out.push(t); }
  if (spec.spell) for (const it of s.stack) { const t = { kind: 'spell', id: it.sid }; if (isTargetLegal(s, caster, entry, t, sourceId)) out.push(t); }
  return out;
}

/**
 * Every legal way to choose targets. Repeating the SAME spec object with upTo means
 * "up to N targets" (e.g. Tymaret, Liliana −7): those are enumerated as unordered sets —
 * empty slots last, picks in board order — so {A,B} and {B,A} are one option.
 */
function targetCombos(s, controller, specList, sourceId) {
  let combos = [[]];
  const list = specList || [];
  list.forEach((e, k) => {
    const ts = legalTargets(s, controller, e, sourceId);
    const opts = normSpec(e).upTo ? [null, ...ts] : ts;
    const group = k > 0 && list[k - 1] === e && normSpec(e).upTo;
    const pos = (t) => ts.findIndex(x => sameTarget(x, t));
    combos = combos.flatMap(prev => {
      const last = prev[prev.length - 1];
      return opts.filter(t => {
        if (t && prev.some(x => sameTarget(x, t))) return false;
        if (group && last === null && t !== null) return false;
        if (group && last && t && pos(t) < pos(last)) return false;
        return true;
      }).map(t => [...prev, t]);
    });
  });
  return combos;
}

/** 608.2b: a spell/ability with targets does nothing if ALL its chosen targets are illegal. */
function allTargetsIllegal(s, controller, specList, targets, sourceId) {
  const chosen = targets.map((t, i) => [t, i]).filter(([t]) => t);
  return chosen.length > 0 && chosen.every(([t, i]) => !isTargetLegal(s, controller, specList[i], t, sourceId));
}

// ─── Effects API for card implementations (./cards) ──────────────────────────
const plainCtx = (ctx) => ({ controller: ctx.controller, sourceId: ctx.sourceId, sourceOid: ctx.sourceOid || null, sourceName: ctx.sourceName, targets: ctx.targets, ev: ctx.ev || null, x: ctx.x || 0, manaSpent: ctx.manaSpent || 0, modes: ctx.modes || null, data: ctx.data || null });

/**
 * Delayed triggers. 'endCombat' fires at the next end of combat; 'end' at the beginning of
 * the NEXT end step (if created during an end step or cleanup, that is next turn's).
 */
function addDelayed(s, when, key, ctx, ev) {
  const turn = when === 'end' && (s.step === 'end' || s.step === 'cleanup') ? s.turn + 1 : s.turn;
  s.delayed.push({ when, turn, key, controller: ctx.controller, sourceId: ctx.sourceId, sourceOid: null, sourceName: ctx.sourceName, ev: ev || null });
}

function fireDelayed(s, when) {
  const due = s.delayed.filter(d => d.when === when && (when !== 'end' || d.turn <= s.turn));
  s.delayed = s.delayed.filter(d => !due.includes(d));
  for (const d of due) s.triggerQueue.push({ key: d.key, sourceId: d.sourceId, sourceOid: d.sourceOid, sourceName: d.sourceName, controller: d.controller, ev: d.ev });
}

function sourceRef(s, ctx) {
  const onBf = find(s, ctx.sourceId);
  if (onBf) return onBf;
  const f = findAnywhere(s, ctx.sourceId);
  if (f) return f.card;
  const onStack = s.stack.find(i => i.card && i.card.id === ctx.sourceId);
  if (onStack) return onStack.card;
  const gone = s.tokenLki[ctx.sourceId];
  if (gone) return { id: ctx.sourceId, ...gone }; // a token that has ceased to exist (last known info)
  return { id: ctx.sourceId, name: ctx.sourceName, controller: ctx.controller, owner: ctx.controller, counters: {}, mods: [] }; // last known info
}

/** The source permanent if it is still the same object on the battlefield. */
function sameObject(s, id, oid) {
  const c = find(s, id);
  return c && (!oid || c.oid === oid) ? c : null;
}

function makeFx(s, key, ctx) {
  const suspend = (pending, cont) => { s.pending = pending; s.suspended = { key, sid: s.resolvingSid, cont: cont || null, ctx: plainCtx(ctx) }; };
  const createToken = (p, def, opts = {}) => {
    const { name, ...rest } = def;
    const t = { id: `t${s.nextId++}`, name, owner: p, controller: p, token: rest, tapped: false, sick: false, damage: 0, deathtouched: false, counters: {}, mods: [] };
    enterBattlefield(s, t, p, opts);
    return t.id;
  };
  const h = helpers(s);
  const fx = {
    state: s,
    ...h,
    damage: (source, target, n) => applyDamage(s, source, target, n),
    destroy: (id) => { const c = find(s, id); if (c && !isIndestructible(s, c)) leaveBattlefield(s, id, 'graveyard'); },
    exile: (id) => { if (find(s, id)) leaveBattlefield(s, id, 'exile'); },
    draw: (p, n) => drawCards(s, p, n),
    loseLife: (p, n) => loseLife(s, p, n),
    gainLife: (p, n) => gainLife(s, p, n),
    creatures: () => s.battlefield.filter(c => isType(c, 'Creature', s)),
    attackers: () => (s.combat ? s.combat.attackers.map(a => find(s, a.id)).filter(Boolean) : []),
    addCounter: (id, type, n) => { const c = find(s, id); if (c) c.counters[type] = (c.counters[type] || 0) + n; },
    /** +P/+T (and keywords) until end of turn. */
    pump: (id, power, toughness, keywords) => { const c = find(s, id); if (c) c.mods.push({ until: 'eot', power, toughness, keywords }); },
    addMod: (id, mod) => { const c = find(s, id); if (c) c.mods.push({ until: 'eot', ...mod }); },
    /** An effect with no duration (e.g. Nissa: the land stays a creature). */
    addPermanentMod: (id, mod) => { const c = find(s, id); if (c) c.mods.push({ ...mod }); },
    untap: (id) => { const c = find(s, id); if (c) c.tapped = false; },
    tap: (id) => { const c = find(s, id); if (c) c.tapped = true; },
    /** "You may play an additional land this turn." */
    extraLandDrop: (p) => { s.players[p].extraLands += 1; },
    /** "Until your next turn, prevent all damage that would be dealt to and dealt by" that permanent (this object only). */
    preventDamageToAndBy: (id) => {
      const c = find(s, id);
      if (c) s.timedEffects.push({ kind: 'preventDamage', controller: ctx.controller, createdTurn: s.turn, id: c.id, oid: c.oid });
    },
    createToken,
    investigate: (p) => createToken(p, CLUE),
    /** A delayed triggered ability ("at end of combat", "at the beginning of the next end step"). */
    delayed: (when, abilityKey, ev) => addDelayed(s, when, abilityKey, ctx, ev),
    hand: (p) => s.players[p].hand.slice(),
    opponentOf: (p) => 1 - p,
    /**
     * Discard a specific card from p's hand. A card with `static.opponentDiscardToBattlefield`
     * (Loxodon Smiter) discarded by an opponent's spell or ability enters the battlefield instead.
     */
    discard: (p, cardId) => {
      const P = s.players[p];
      const c = P.hand.find(x => x.id === cardId);
      if (!c) return;
      P.hand.splice(P.hand.indexOf(c), 1);
      if (ctx.controller !== p && staticOf(c).opponentDiscardToBattlefield) enterBattlefield(s, c, p);
      else P.graveyard.push(c);
    },
    /** Monstrosity N (701.37): if it isn't monstrous, put N +1/+1 counters on it and it becomes monstrous. */
    monstrosity: (id, n) => {
      const c = find(s, id);
      if (!c || c.monstrous) return;
      c.counters['+1/+1'] = (c.counters['+1/+1'] || 0) + n;
      c.monstrous = true;
      refreshDerived(s, c);
    },
    /** Sacrifice a permanent (ignores indestructible). */
    sacrifice: (id) => { if (find(s, id)) leaveBattlefield(s, id, 'graveyard'); },
    sacrificeIfSame: (id, oid) => { if (sameObject(s, id, oid)) leaveBattlefield(s, id, 'graveyard'); },
    graveyardToHand: (id) => {
      const f = findAnywhere(s, id);
      if (!f || f.zone !== 'graveyard') return false;
      s.players[f.player].graveyard.splice(s.players[f.player].graveyard.indexOf(f.card), 1);
      s.players[f.card.owner].hand.push(f.card);
      return true;
    },
    exileFromGraveyard: (id) => {
      const f = findAnywhere(s, id);
      if (!f || f.zone !== 'graveyard') return null;
      s.players[f.player].graveyard.splice(s.players[f.player].graveyard.indexOf(f.card), 1);
      s.players[f.card.owner].exile.push(f.card);
      return f.card;
    },
    /** Graveyard cards (both players) matching a filter on the card. */
    graveyardCards: (filter) => [0, 1].flatMap(p => s.players[p].graveyard).filter(c => !filter || filter(c)),
    /**
     * Player p chooses min..max of `options` (card ids). Answer goes to
     * holder[contName](fx, ctx, ids). pick: 'best' | 'worst' hints bots. Must be LAST in resolve().
     */
    chooseCards: (p, options, { min = 0, max = 1, cont, prompt = '', pick = 'best', data } = {}) => {
      suspend({ player: p, kind: 'chooseCards', options: options.slice(), min, max, prompt, pick }, cont);
      s.suspended.ctx.data = data || null;
    },
    noPrevention: () => { s.noPrevention = true; },
    /** "Prevent all combat damage that would be dealt this turn." */
    preventCombatDamage: () => { s.preventCombatDamage = true; },
    /** "… doesn't untap during its controller's next untap step." */
    skipNextUntap: (id) => { const c = find(s, id); if (c) c.skipNextUntap = true; },
    /** Exile the top n of p's library; p may play them until the end of p's next turn. */
    exileTopPlayable: (p, n) => {
      const P = s.players[p];
      const untilTurn = s.active === p ? s.turn + 2 : s.turn + 1;
      for (const c of P.library.splice(0, n)) { c.playable = { player: p, untilTurn }; P.exile.push(c); }
    },
    /** Exile a permanent and remember it on the source (Skyclave Apparition). */
    exileLinked: (targetId) => {
      const t = find(s, targetId);
      if (!t) return;
      const info = { id: t.id, owner: t.owner, mv: t.token ? 0 : baseChar(t).cmc, token: !!t.token };
      leaveBattlefield(s, targetId, 'exile');
      const src = sameObject(s, ctx.sourceId, ctx.sourceOid);
      if (src) { src.linked = src.linked || { exiled: [] }; src.linked.exiled.push(info); }
    },
    /** Exile a permanent until the source leaves the battlefield (Portable Hole, 610.3c). */
    exileUntilLeaves: (targetId) => {
      const src = sameObject(s, ctx.sourceId, ctx.sourceOid);
      const t = find(s, targetId);
      if (!src || !t) return; // the source already left: nothing is exiled
      const keep = !t.token;
      leaveBattlefield(s, targetId, 'exile');
      if (keep) src.exiledUntilLeaves = [...(src.exiledUntilLeaves || []), targetId];
    },
    /** Is target t (still) legal for spec entry `entry`? For spells whose targets matter one by one. */
    isLegalTarget: (entry, t) => isTargetLegal(s, ctx.controller, entry, t, ctx.sourceId),
    canPay: (p, cost) => !!payCost(s, p, cost, 0),
    pay: (p, cost) => {
      const pay = payCost(s, p, cost, 0);
      if (!pay) return false;
      applyPayment(s, p, pay);
      return true;
    },
    inGraveyard: (id) => { const f = findAnywhere(s, id); return !!(f && f.zone === 'graveyard'); },
    /** Return a card from a graveyard to the battlefield (opts as enterBattlefield + controller). */
    graveyardToBattlefield: (id, opts = {}) => {
      const f = findAnywhere(s, id);
      if (!f || f.zone !== 'graveyard') return false;
      s.players[f.player].graveyard.splice(s.players[f.player].graveyard.indexOf(f.card), 1);
      enterBattlefield(s, f.card, opts.controller !== undefined ? opts.controller : f.card.owner, opts);
      return true;
    },
    /** 701.12: each deals damage equal to its power to the other (nothing if either is gone). */
    fight: (aId, bId) => {
      const A = find(s, aId), B = find(s, bId);
      if (!A || !B || !isType(A, 'Creature', s) || !isType(B, 'Creature', s)) return;
      const pa = Math.max(0, powerOf(s, A)), pb = Math.max(0, powerOf(s, B));
      applyDamage(s, A, { kind: 'perm', id: B.id }, pa);
      applyDamage(s, B, { kind: 'perm', id: A.id }, pb);
    },
    transform: (id) => { const c = find(s, id); if (c && db.char(c.name).back) c.transformed = !c.transformed; },
    emblem: (p, name) => { s.players[p].emblems.push(name); refreshDerived(s); },
    /** "Until your next turn …" effects that aren't triggers (Teferi, Time Raveler +1); { eot: true } = "this turn". */
    timedEffect: (kind, opts = {}) => s.timedEffects.push({ kind, controller: ctx.controller, createdTurn: s.turn, ...(opts.eot ? { eot: true } : {}) }),
    /** Put a permanent into its owner's library `fromTop` cards down (0 = top); tokens cease to exist. */
    tuck: (id, fromTop) => {
      const c = find(s, id);
      if (!c) return;
      const card = leaveBattlefield(s, id, 'library');
      if (card.token) return;
      const lib = s.players[card.owner].library;
      lib.splice(lib.indexOf(card), 1);
      lib.splice(Math.min(fromTop, lib.length), 0, card);
    },
    library: (p) => s.players[p].library.slice(),
    shuffle: (p) => R.shuffle(s, s.players[p].library),
    /** Move a card (by id) from one of its owner's zones to another; returns it or null. */
    move: (id, fromZones, to, opts = {}) => {
      const f = findAnywhere(s, id);
      if (!f || !fromZones.includes(f.zone)) return null;
      s.players[f.player][f.zone].splice(s.players[f.player][f.zone].indexOf(f.card), 1);
      if (to === 'battlefield') { enterBattlefield(s, f.card, opts.controller !== undefined ? opts.controller : f.card.owner, opts); return f.card; }
      delete f.card.faceDown; delete f.card.playable; delete f.card.onAdventure;
      if (to === 'libraryTop') s.players[f.card.owner].library.unshift(f.card);
      else if (to === 'libraryBottom') s.players[f.card.owner].library.push(f.card);
      else s.players[f.card.owner][to].push(f.card);
      return f.card;
    },
    /** Exile the top card of p's library face down; returns its id. */
    exileTopFaceDown: (p) => {
      const c = s.players[p].library.shift();
      if (!c) return null;
      c.faceDown = true;
      s.players[p].exile.push(c);
      return c.id;
    },
    /** Return a permanent to its owner's hand (tokens cease to exist). */
    bounce: (id) => { if (find(s, id)) leaveBattlefield(s, id, 'hand'); },
    /** A spell or ability on the stack (by sid), or null. */
    stackItem: (sid) => stackItem(s, sid),
    /** Counter a spell or ability. Returns false if it's gone or can't be countered. */
    counter: (sid) => {
      const it = stackItem(s, sid);
      if (!it || (it.kind === 'spell' && staticOf(it.card).cantBeCountered)) return false;
      removeFromStack(s, it, 'graveyard');
      return true;
    },
    /** Return a spell to its owner's hand (Hullbreaker Horror). A copy ceases to exist. */
    spellToHand: (sid) => { const it = stackItem(s, sid); if (it && it.kind === 'spell') removeFromStack(s, it, 'hand'); },
    /** Copy a spell (snapshot from the cast) onto the stack; its controller may choose new targets. */
    copySpell: (snap) => {
      const f = faceInfo({ name: snap.name }, snap.face, null);
      const spec = spellSpec(f.impl, snap.modes);
      const data = { ...snap, copyId: `cp${s.nextId++}` };
      if (!spec.length) { putCopy(s, ctx.controller, data, []); return; }
      const keep = snap.targets.map(t => (t ? { ...t } : null));
      const options = [keep, ...targetCombos(s, ctx.controller, spec, data.copyId)
        .filter(ts => JSON.stringify(ts.map(t => t && { kind: t.kind, id: t.id, player: t.player })) !== JSON.stringify(keep.map(t => t && { kind: t.kind, id: t.id, player: t.player })))];
      suspend({ player: ctx.controller, kind: 'choice', options, prompt: 'Targets for the copy (first = keep)' }, '#copyTargets');
      s.suspended.ctx.data = data;
    },
    /** "Until your next turn, whenever …": a triggered ability that lasts until p's next turn. */
    timedTrigger: (abilityKey) => s.timedTriggers.push({ key: abilityKey, controller: ctx.controller, createdTurn: s.turn }),
    /** Surveil n: look at the top n, put any of them into the graveyard. Then holder[cont](). LAST call. */
    surveil: (p, n, cont) => {
      const cards = s.players[p].library.slice(0, n).map(c => c.id);
      if (cards.length) suspend({ player: p, kind: 'surveil', cards }, cont || null);
      else if (cont) lookup(key)[cont](fx, ctx, null);
    },
    /** Put cards (ids) from p's library on the bottom in a random order. */
    bottomRandom: (p, ids) => {
      const lib = s.players[p].library;
      const cards = ids.map(id => lib.find(c => c.id === id)).filter(Boolean);
      for (const c of cards) lib.splice(lib.indexOf(c), 1);
      R.shuffle(s, cards);
      lib.push(...cards);
    },
    /** Ways to cast `card` without paying its mana cost right now: [{ face, targets }]. */
    freeCastOptions: (cardId) => {
      const f0 = findAnywhere(s, cardId);
      if (!f0) return [];
      const card = f0.card, out = [];
      if (baseChar(card).is('Land')) return out;
      if (s.battlefield.some(c => c.controller !== ctx.controller && staticOf(c).opponentsSorcerySpeed)) return out;
      for (const face of ['main', ...(baseChar(card).adventure ? ['adventure'] : [])]) {
        const f = faceInfo(card, face, null);
        for (const modes of spellModeSets(f.impl)) {
          for (const targets of targetCombos(s, ctx.controller, spellSpec(f.impl, modes), card.id)) {
            out.push(modes ? { face, targets, modes } : { face, targets });
          }
        }
      }
      return out;
    },
    /**
     * Ways to cast `card` right now during a resolution, paying its costs (timing permissions
     * ignored, Chandra +1): [{ face, alt?, targets, x, modes? }].
     */
    paidCastOptions: (cardId) => {
      const f0 = findAnywhere(s, cardId);
      if (!f0) return [];
      const p = ctx.controller, card = f0.card, out = [];
      if (baseChar(card).is('Land')) return out;
      if (s.battlefield.some(c => c.controller !== p && staticOf(c).opponentsSorcerySpeed)) return out;
      for (const face of ['main', ...(baseChar(card).adventure ? ['adventure'] : [])]) {
        for (const alt of face === 'main' ? [null, ...altsFor(s, p, card, f0.zone)] : [null]) {
          const f = faceInfo(card, face, alt);
          if (!f || s.players[p].life < (f.life || 0)) continue;
          const extra = costDelta(s, p, f);
          const x = parseCost(f.cost, 0).hasX ? maxX(s, p, f.cost, extra) : 0;
          if (x < 0 || !payCost(s, p, f.cost, x, undefined, extra)) continue;
          for (const modes of spellModeSets(f.impl)) {
            for (const targets of targetCombos(s, p, spellSpec(f.impl, modes), card.id)) {
              const o = { face, targets, x };
              if (alt) o.alt = alt;
              if (modes) o.modes = modes;
              out.push(o);
            }
          }
        }
      }
      return out;
    },
    /** Cast a card during resolution, paying for it (an option from paidCastOptions). */
    castPaid: (cardId, o) => {
      const f0 = findAnywhere(s, cardId);
      if (!f0) return false;
      const p = ctx.controller, f = faceInfo(f0.card, o.face, o.alt || null);
      const extra = costDelta(s, p, f);
      const pay = payCost(s, p, f.cost, o.x || 0, undefined, extra);
      if (!pay) return false;
      applyPayment(s, p, pay);
      loseLife(s, p, f.life || 0);
      const spent = parseCost(f.cost, o.x || 0);
      spent.generic = Math.max(0, spent.generic + extra);
      putSpellOnStack(s, p, f0.card, { face: o.face, alt: o.alt || null, targets: o.targets, x: o.x || 0, phyrexianLife: pay.life / 2, manaSpent: totalMana(spent) - pay.life / 2, modes: o.modes });
      return true;
    },
    /** Add mana to p's pool (e.g. "+1: Add {R}{R}"); it empties at the end of the step. */
    addMana: (p, color, n) => { s.players[p].pool[color] += n; },
    /** Cast a card (from wherever it is) without paying its mana cost, during resolution. */
    castFree: (cardId, face, targets, modes) => {
      const f0 = findAnywhere(s, cardId);
      if (f0) putSpellOnStack(s, ctx.controller, f0.card, { face, targets, x: 0, modes });
    },
    /** The source permanent, if it is still the same object on the battlefield (else null). */
    sourcePermanent: () => sameObject(s, ctx.sourceId, ctx.sourceOid),
    link: (id, data) => { const c = find(s, id); if (c) c.linked = data; },
    attackTargetOf: (id) => { const a = s.combat && s.combat.attackers.find(x => x.id === id); return a ? a.target : 'player'; },
    /** Ask the controller to scry n. Must be the LAST thing a resolve() does. */
    scry: (p, n, cont) => {
      const cards = s.players[p].library.slice(0, n).map(c => c.id);
      if (cards.length) suspend({ player: p, kind: 'scry', cards }, cont || null);
      else if (cont) lookup(key)[cont](fx, ctx, null);
    },
    /** Ask a choice; answer goes to holder[contName](fx, ctx, option). Must be LAST in resolve(). */
    ask: (p, options, contName, prompt, data) => {
      suspend({ player: p, kind: 'choice', options, prompt: prompt || '' }, contName);
      if (data !== undefined) s.suspended.ctx.data = data;
    },
  };
  return fx;
}

// ─── Mana ────────────────────────────────────────────────────────────────────
// Each player has a mana pool. Payments use floating mana first, then tap sources; a
// source taps for all its units and whatever isn't needed floats in the pool. Pools
// empty at the end of every step and phase (500.4).
const auraOf = (s, c) => s.battlefield.filter(a => a.attachedTo === c.id);

/** What tapping `c` for mana produces: [[colors], …] (one entry per mana), or null. */
function manaUnits(s, c) {
  const name = c.token ? c.token.copyOf : c.name;
  const base = name ? db.manaOptions(name) : null;
  let units = base ? [base] : null;
  for (const a of auraOf(s, c)) {               // e.g. Old-Growth Troll: enchanted Forest taps for {G}{G}
    const u = staticOf(a).enchantedLandMana;
    if (u && (!units || u.length > units.length)) units = u.map(x => x.slice());
  }
  const st = staticOf(c);
  if (st.manaUnits) { const u = st.manaUnits(s, c, helpers(s)); if (u) units = u; } // e.g. ferocious {G}{G}{G}{G}
  if (!units) return null;
  // Nissa, Who Shakes the World: "Whenever you tap a Forest for mana, add an additional {G}."
  if (isType(c, 'Land', s) && baseChar(c).subtypes.includes('Forest')) {
    for (const n of s.battlefield) if (n.controller === c.controller && staticOf(n).forestExtraMana) units.push(['G']);
  }
  return units;
}

function manaSources(s, p, excludeId) {
  const out = [];
  for (const c of s.battlefield) {
    if (c.controller !== p || c.tapped || c.id === excludeId) continue;
    if (restricted(s, c, 'cantActivate')) continue; // Koma: "its activated abilities can't be activated"
    const units = manaUnits(s, c);
    if (!units) continue;
    if (isType(c, 'Creature', s) && c.sick && !hasKw(c, 'haste')) continue;
    out.push({ id: c.id, units, pain: staticOf(c).painColors || null });
  }
  return out;
}

const poolTotal = (P) => Object.values(P.pool).reduce((a, b) => a + b, 0);
function emptyPools(s) { for (const P of s.players) P.pool = emptyPool(); }

/**
 * Payment for a cost string (+ extra generic: Thalia +1, Ugin −2). Prefers not to tap
 * avoidId; with strict (the ability itself costs {T}) the source never pays for itself.
 */
function payCost(s, p, costStr, x, avoidId, extra = 0, strict = false) {
  const cost = parseCost(costStr, x);
  cost.generic = Math.max(0, cost.generic + extra); // reductions only reduce generic mana
  const P = s.players[p];
  if (strict) return solvePayment(cost, manaSources(s, p, avoidId), P.life, P.pool);
  if (avoidId) { const r = solvePayment(cost, manaSources(s, p, avoidId), P.life, P.pool); if (r) return r; }
  return solvePayment(cost, manaSources(s, p), P.life, P.pool);
}

/** Carry out a payment: tap sources, spend floating mana, float the excess, pay life. */
function applyPayment(s, p, pay) {
  const P = s.players[p];
  for (const id of pay.tap) find(s, id).tapped = true;
  for (const id of pay.pain || []) applyDamage(s, find(s, id), { kind: 'player', player: p }, 1); // pain lands
  for (const c of POOL_COLORS) P.pool[c] += (pay.excess[c] || 0) - (pay.fromPool[c] || 0);
  loseLife(s, p, pay.life);
}

function maxX(s, p, costStr, extra) {
  const cap = poolTotal(s.players[p]) + manaSources(s, p).reduce((n, x) => n + x.units.length, 0);
  for (let x = cap; x >= 0; x--) if (payCost(s, p, costStr, x, undefined, extra)) return x;
  return -1;
}

/** Mana abilities activated explicitly (no stack), e.g. Nykthos: {2},{T}: devotion mana. */
function manaAbilityOptions(s, p) {
  const out = [];
  for (const c of s.battlefield) {
    if (c.controller !== p || restricted(s, c, 'cantActivate')) continue;
    const impl = implOf(c);
    if (!impl || !impl.abilities) continue;
    for (const [k, a] of Object.entries(impl.abilities)) {
      if (a.kind !== 'mana' || !abilityActive(c, a)) continue;
      if (a.tap && (c.tapped || (isType(c, 'Creature', s) && c.sick && !hasKw(c, 'haste')))) continue;
      if (a.cost && !payCost(s, p, a.cost, 0, c.id, 0, !!a.tap)) continue;
      for (const choice of a.choices ? a.choices(s, c, helpers(s)) : [null]) out.push({ type: 'activateMana', player: p, cardId: c.id, ability: k, choice });
    }
  }
  return out;
}

// ─── Casting & playing ───────────────────────────────────────────────────────
const isMain = (s) => s.step === 'main1' || s.step === 'main2';
/** Can p cast this face right now (timing only)? */
function canCastNow(s, p, f) {
  const opponentLock = s.battlefield.some(c => c.controller !== p && staticOf(c).opponentsSorcerySpeed); // Teferi, Time Raveler
  if (opponentLock) return sorceryTiming(s, p);
  const sorceryFlash = f.types.includes('Sorcery') && s.timedEffects.some(e => e.kind === 'sorceryFlash' && e.controller === p);
  return f.types.includes('Instant') || f.flash || sorceryFlash || sorceryTiming(s, p);
}
const sorceryTiming = (s, p) => p === s.active && isMain(s) && s.stack.length === 0;

const ALT_CONDITIONS = {
  spectacle: (s, p) => s.players[1 - p].lostLifeThisTurn, // an opponent lost life this turn
  blitz: () => true,                                      // haste, dies → draw, sacrificed at next end step
  flashback: () => true,                                  // from the graveyard; exiled when it leaves the stack
  overload: () => true,                                   // "change 'target' in its text to 'each'"
};

/** Alternative costs usable for a card cast from `zone` (altCosts[].zones defaults to hand/exile). */
function altsFor(s, p, card, zone) {
  const impl = IMPLS[card.name] || {};
  return (impl.altCosts || []).filter(a => (a.zones || ['hand', 'exile']).includes(zone)
    && ALT_CONDITIONS[a.kind] && ALT_CONDITIONS[a.kind](s, p) && s.players[p].life >= (a.life || 0)).map(a => a.kind);
}

/** What casting `card` with `face`/`alt` means: types, cost, implementation. */
function faceInfo(card, face, alt) {
  const ch = baseChar(card);
  const impl = IMPLS[card.name] || {};
  if (face === 'adventure') {
    if (!ch.adventure) return null;
    return { name: ch.adventure.name, types: ch.adventure.types, colors: ch.colors || [], cost: ch.adventure.manaCost, impl: impl.adventure, permanent: false, flash: false };
  }
  let cost = ch.manaCost, life = 0, part = 'spell';
  if (alt) {
    const a = (impl.altCosts || []).find(x => x.kind === alt);
    if (!a) return null;
    cost = a.cost;
    life = a.life || 0;
    if (a.spell) part = a.spell; // overload: the spell with "each" instead of "target"
  }
  return { name: ch.name, types: ch.types, colors: ch.colors || [], cost, life, impl: impl[part], part, permanent: ch.isPermanent, flash: ch.keywords.includes('flash') };
}

/** Cost increases/reductions from static abilities (Thalia: noncreature spells cost {1} more). */
function costDelta(s, p, f) {
  let n = 0;
  for (const c of s.battlefield) {
    const st = staticOf(c);
    if (st.spellCostDelta) n += st.spellCostDelta(s, c, { player: p, types: f.types, colors: f.colors }, helpers(s));
  }
  return n;
}

/** Cards p may cast or play right now from each zone. */
function castSources(s, p) {
  const P = s.players[p];
  const out = P.hand.map(card => ({ card, from: 'hand' }));
  for (const card of P.exile) {
    if (card.playable && card.playable.player === p && s.turn <= card.playable.untilTurn) out.push({ card, from: 'exile' });
    else if (card.onAdventure && card.owner === p) out.push({ card, from: 'exile', onlyMain: true });
  }
  // Cards with an alternative cost castable from the graveyard (e.g. blitz on Tenacious Underdog).
  for (const card of P.graveyard) {
    const impl = IMPLS[card.name];
    if (impl && (impl.altCosts || []).some(a => (a.zones || []).includes('graveyard'))) out.push({ card, from: 'graveyard', altOnly: true });
  }
  return out;
}

function canPlayLand(s, p, src) {
  return isType(src.card, 'Land', s) && !src.onlyMain && !src.altOnly && sorceryTiming(s, p) && s.players[p].landsPlayed < 1 + s.players[p].extraLands;
}

/** Concrete cast options for one source: [{ face, alt, targets, x }]. */
function castOptions(s, p, src) {
  const { card } = src;
  if (isType(card, 'Land', s)) return [];
  const out = [];
  const faces = ['main'];
  if (src.from === 'hand' && baseChar(card).adventure) faces.push('adventure');
  for (const face of faces) {
    const alts = src.altOnly ? [] : [null];
    if (face === 'main') alts.push(...altsFor(s, p, card, src.from));
    for (const alt of alts) {
      const f = faceInfo(card, face, alt);
      if (!f) continue;
      if (!canCastNow(s, p, f)) continue;
      const extra = costDelta(s, p, f);
      const x = parseCost(f.cost, 0).hasX ? maxX(s, p, f.cost, extra) : 0;
      if (x < 0 || !payCost(s, p, f.cost, x, undefined, extra)) continue;
      const cas = face === 'main' ? [null, ...casualtyOptions(s, p, card)] : [null];
      for (const modes of spellModeSets(f.impl)) {
        for (const targets of targetCombos(s, p, spellSpec(f.impl, modes), card.id)) {
          for (const casualty of cas) out.push({ face, alt, targets, x, casualty, modes });
        }
      }
    }
  }
  return out;
}

/** Mode sets a spell offers: "choose one" → each single mode; otherwise every non-empty subset. */
function spellModeSets(impl) {
  if (!impl || !impl.modes) return [undefined];
  return impl.chooseOne ? impl.modes.map((m, i) => [i]) : modeSubsets(impl.modes.length);
}

/** Target spec of a spell with the chosen modes: per-mode targets in mode order (Boros Charm). */
function spellSpec(impl, modes) {
  if (!impl) return [];
  if (modes && impl.modes && impl.modes.some(m => m && m.targets)) return modes.flatMap(i => impl.modes[i].targets || []);
  return impl.targets || [];
}

/** "Choose one or more": every non-empty set of mode indexes (ascending). */
function modeSubsets(n) {
  const out = [];
  for (let m = 1; m < (1 << n); m++) out.push([...Array(n).keys()].filter(i => m & (1 << i)));
  return out;
}

/** Casualty N: creatures p may sacrifice as the spell's additional cost (power N or greater). */
function casualtyOptions(s, p, card) {
  const n = (IMPLS[card.name] || {}).casualty;
  if (!n) return [];
  return s.battlefield.filter(c => c.controller === p && isType(c, 'Creature', s) && powerOf(s, c) >= n).map(c => c.id);
}

/** "Remove N counters from among creatures you control": every way to pick them. */
function counterRemovalOptions(s, p, rc) {
  const pool = s.battlefield.filter(c => c.controller === p && isType(c, 'Creature', s) && (c.counters[rc.type] || 0) > 0);
  const out = [];
  const rec = (i, left, acc) => {
    if (!left) { out.push(acc.slice()); return; }
    if (i >= pool.length) return;
    const c = pool[i];
    for (let k = Math.min(left, c.counters[rc.type]); k >= 0; k--) {
      for (let j = 0; j < k; j++) acc.push(c.id);
      rec(i + 1, left - k, acc);
      acc.length -= k;
    }
  };
  rec(0, rc.n, []);
  return out;
}

/**
 * Activated abilities a card has in a zone: its own, plus (on the battlefield) abilities
 * granted by effects or by Auras attached to it (Old-Growth Troll's Forest). Returns
 * [{ ability, key, a }] — ability is the id used in actions (local name or full key).
 */
function activatedOf(s, c, zone) {
  const out = [];
  const impl = implOf(c);
  if (impl && impl.abilities) {
    for (const [k, a] of Object.entries(impl.abilities)) {
      if (a.kind !== 'activated' || a.granted || !abilityActive(c, a) || (a.zone || 'battlefield') !== zone) continue;
      out.push({ ability: k, key: `${prefixOf(c)}#${k}`, a });
    }
  }
  if (zone === 'battlefield') {
    const granted = [...modsOf(c).flatMap(m => m.grant || []), ...auraOf(s, c).flatMap(x => staticOf(x).enchantedAbilities || [])];
    for (const key of granted) { const a = lookup(key); if (a.kind === 'activated') out.push({ ability: key, key, a }); }
  }
  return out;
}

/** "Sacrifice another <kind>" costs: the permanents p could sacrifice for ability `a` of `c`. */
function sacrificeOptions(s, p, c, a) {
  return s.battlefield.filter(x => x.controller === p && x.id !== c.id && a.sacrificeOther(s, x, c, helpers(s))).map(x => x.id);
}

function canActivate(s, p, c, a, zone = 'battlefield') {
  if (zone === 'battlefield' && restricted(s, c, 'cantActivate')) return false; // Koma
  if (a.sacrificeOther && !sacrificeOptions(s, p, c, a).length) return false;
  if (a.loyalty !== undefined) {
    const st = staticOf(c);
    const instant = st.loyaltyInstantSpeed && st.loyaltyInstantSpeed(s, c);
    if (!instant && !sorceryTiming(s, p)) return false;
    if (c.loyaltyUsedTurn === s.turn) return false; // one loyalty ability per turn
    if (a.loyalty !== 'X' && (c.counters.loyalty || 0) + a.loyalty < 0) return false;
  } else if (a.sorcerySpeed && !sorceryTiming(s, p)) return false;
  if (zone === 'battlefield' && a.tap && (c.tapped || (isType(c, 'Creature', s) && c.sick && !hasKw(c, 'haste')))) return false;
  if (a.cost && !payCost(s, p, a.cost, a.minX || 0, zone === 'battlefield' ? c.id : undefined, 0, !!a.tap)) return false;
  return true;
}

/** An {X} in an activated ability's cost (Lair of the Hydra): listed at the maximum affordable X. */
const hasManaX = (a) => !!a.cost && parseCost(a.cost, 0).hasX;

function activationOptions(s, p) {
  const out = [];
  const consider = (c, zone) => {
    for (const { ability, a } of activatedOf(s, c, zone)) {
      if (!canActivate(s, p, c, a, zone)) continue;
      const removals = a.removeCounters ? counterRemovalOptions(s, p, a.removeCounters) : [null];
      let xs = [undefined];
      if (a.loyalty === 'X') xs = Array.from({ length: (c.counters.loyalty || 0) + 1 }, (_, n) => n);
      else if (hasManaX(a)) xs = [maxX(s, p, a.cost, 0)];
      const sacs = a.sacrificeOther ? sacrificeOptions(s, p, c, a) : [null];
      for (const mode of a.modes ? a.modes.map((m, i) => i) : [undefined]) {
        for (const targets of targetCombos(s, p, mode === undefined ? a.targets : a.modes[mode].targets, c.id)) {
          for (const rem of removals) {
            for (const x of xs) {
              for (const sac of sacs) {
                const act = { type: 'activate', player: p, cardId: c.id, ability, targets };
                if (mode !== undefined) act.mode = mode;
                if (rem) act.removeFrom = rem;
                if (x !== undefined) act.x = x;
                if (sac) act.sacrifice = sac;
                out.push(act);
              }
            }
          }
        }
      }
    }
  };
  for (const c of s.battlefield) if (c.controller === p) consider(c, 'battlefield');
  for (const c of s.players[p].graveyard) consider(c, 'graveyard'); // e.g. eternalize
  for (const c of s.players[p].hand) consider(c, 'hand');           // e.g. cycling
  return out;
}

// ─── Combat ──────────────────────────────────────────────────────────────────
/** A static "can't attack/block (unless …)": true, or a condition (s, card, h) => bool. */
const staticSays = (s, c, flag) => { const v = staticOf(c)[flag]; return typeof v === 'function' ? !!v(s, c, helpers(s)) : !!v; };

function eligibleAttackers(s) {
  return s.battlefield.filter(c => c.controller === s.active && isType(c, 'Creature', s) && !c.tapped
    && (!c.sick || hasKw(c, 'haste')) && !hasKw(c, 'defender') && !restricted(s, c, 'cantAttack') && !staticSays(s, c, 'cantAttack'));
}

function eligibleBlockers(s) {
  return s.battlefield.filter(c => c.controller !== s.active && isType(c, 'Creature', s) && !c.tapped
    && !staticSays(s, c, 'cantBlock') && !restricted(s, c, 'cantBlock'));
}

function canBlock(blocker, attacker, s) {
  if (hasKw(attacker, 'flying') && !hasKw(blocker, 'flying') && !hasKw(blocker, 'reach')) return false;
  if (staticOf(blocker).blocksOnlyFlyers && !hasKw(attacker, 'flying')) return false; // Brazen Borrower
  const st = staticOf(attacker); // e.g. Steel Leaf Champion: "can't be blocked by creatures with power 2 or less"
  if (st.cantBeBlockedBy) { needState(s, attacker, 'blocking restriction'); if (st.cantBeBlockedBy(s, attacker, blocker, helpers(s))) return false; }
  return true;
}

function combatHasFirstStrike(s) {
  if (!s.combat) return false;
  const ids = [...s.combat.attackers.map(a => a.id), ...s.combat.blocks.map(b => b.blocker)];
  return ids.some(id => { const c = find(s, id); return c && (hasKw(c, 'first strike') || hasKw(c, 'double strike')); });
}

function dealCombatDamage(s, firstStrikeStep) {
  const cb = s.combat;
  if (!cb) return;
  const deals = (c) => {
    const fs = hasKw(c, 'first strike'), ds = hasKw(c, 'double strike');
    if (firstStrikeStep) return fs || ds;
    return cb.hadFirstStrike ? (!fs || ds) : true;
  };
  const defender = 1 - s.active;
  const dmg = [];
  for (const atk of cb.attackers) {
    const A = find(s, atk.id);
    if (!A || !deals(A)) continue;
    const power = Math.max(0, powerOf(s, A));
    if (!power) continue;
    const blockerIds = cb.blocks.filter(b => b.attacker === A.id).map(b => b.blocker);
    const wasBlocked = blockerIds.length > 0 || (cb.blockedIds || []).includes(A.id);
    const blockers = blockerIds.map(id => find(s, id)).filter(Boolean);
    let defTarget = null;
    if (atk.target === 'player') defTarget = { kind: 'player', player: defender };
    else if (find(s, atk.target)) defTarget = { kind: 'perm', id: atk.target };
    if (!wasBlocked) { if (defTarget) dmg.push({ source: A, target: defTarget, n: power }); continue; }
    if (!blockers.length) { if (hasKw(A, 'trample') && defTarget) dmg.push({ source: A, target: defTarget, n: power }); continue; }
    let rem = power;
    const trample = hasKw(A, 'trample');
    blockers.forEach((B, i) => {
      if (rem <= 0) return;
      const lethal = hasKw(A, 'deathtouch') ? 1 : Math.max(0, toughOf(s, B) - B.damage);
      const last = i === blockers.length - 1;
      const n = (last && !trample) ? rem : Math.min(rem, lethal);
      if (n > 0) { dmg.push({ source: A, target: { kind: 'perm', id: B.id }, n }); rem -= n; }
    });
    if (rem > 0 && trample && defTarget) dmg.push({ source: A, target: defTarget, n: rem });
  }
  for (const b of cb.blocks) {
    const B = find(s, b.blocker), A = find(s, b.attacker);
    if (!B || !A || !deals(B)) continue;
    const p = Math.max(0, powerOf(s, B));
    if (p) dmg.push({ source: B, target: { kind: 'perm', id: A.id }, n: p });
  }
  // Combat damage is dealt simultaneously: compute everything first, then apply.
  const gains = [0, 0];
  for (const d of dmg) applyDamage(s, d.source, d.target, d.n, { combat: true, gains });
  for (const p of [0, 1]) gainLife(s, p, gains[p]); // one life-gain event per player
  if (firstStrikeStep) cb.hadFirstStrike = true;
}

// ─── State-based actions ─────────────────────────────────────────────────────
function endGame(s, losers, reason) {
  s.over = true;
  s.pending = null;
  s.priority = null;
  s.winner = losers.length === 2 ? null : 1 - losers[0];
  s.reason = reason;
}

function checkSBA(s) {
  for (let guard = 0; guard < 100; guard++) {
    refreshDerived(s);
    const losers = [], why = [];
    for (const p of [0, 1]) {
      const P = s.players[p];
      if (P.life <= 0) { losers.push(p); why.push(`P${p} at ${P.life} life`); }
      else if (P.poison >= 10) { losers.push(p); why.push(`P${p} has 10 poison`); }
      else if (P.drewFromEmpty) { losers.push(p); why.push(`P${p} drew from an empty library`); }
    }
    if (losers.length) { endGame(s, losers, why.join('; ')); return; }

    // 506.4: a permanent that stops being a creature is removed from combat.
    if (s.combat) {
      const isCr = (id) => { const c = find(s, id); return !!c && isType(c, 'Creature', s); };
      s.combat.attackers = s.combat.attackers.filter(a => isCr(a.id));
      s.combat.blocks = s.combat.blocks.filter(b => isCr(b.blocker) && isCr(b.attacker));
    }

    let changed = false;
    for (const c of s.battlefield.slice()) {
      if (isType(c, 'Creature', s)) {
        const t = toughOf(s, c);
        const lethal = c.damage >= t || (c.deathtouched && c.damage > 0);
        if (t <= 0 || (lethal && !isIndestructible(s, c))) { leaveBattlefield(s, c.id, 'graveyard'); changed = true; continue; }
      }
      if (isType(c, 'Planeswalker', s) && (c.counters.loyalty || 0) <= 0) { leaveBattlefield(s, c.id, 'graveyard'); changed = true; continue; }
      // 704.5m: an Aura attached to nothing (or to something it can't enchant) goes to the graveyard.
      if (c.attachedTo !== undefined) {
        const host = find(s, c.attachedTo);
        const legal = staticOf(c).enchantLegal;
        if (!host || (legal && !legal(s, c, host, helpers(s)))) { leaveBattlefield(s, c.id, 'graveyard'); changed = true; }
      }
    }
    // Legend rule: keep the newest of each legendary name per controller.
    const seen = new Set();
    for (const c of s.battlefield.slice().reverse()) {
      if (!baseChar(c).isLegendary) continue;
      const key = `${c.controller}|${c.name}`;
      if (seen.has(key)) { leaveBattlefield(s, c.id, 'graveyard'); changed = true; } else seen.add(key);
    }
    if (!changed) return;
  }
  throw new Error('State-based actions did not stabilize');
}

// ─── Turn structure ──────────────────────────────────────────────────────────
/** 117.5/704.3: SBAs and pending triggers are handled before a player gets priority. */
function givePriority(s, p) {
  for (;;) {
    checkSBA(s);
    if (s.over) return;
    if (!s.triggerQueue.length) break;
    if (!placeTriggers(s)) { s.resumePriority = p; return; }
  }
  s.priority = p;
  s.pending = { player: p, kind: 'priority' };
}

function goToStep(s, step) {
  emptyPools(s); // mana empties at the end of each step and phase
  s.step = step;
  s.passes = 0;
  s.pending = null;
  runStep(s);
}

/** Turn-based actions of the current step; stops at the next decision. */
function runStep(s) {
  for (;;) {
    if (s.over) return;
    const a = s.active;
    switch (s.step) {
      case 'untap':
        s.timedTriggers = s.timedTriggers.filter(e => !(e.controller === a && e.createdTurn < s.turn)); // "until your next turn"
        s.timedEffects = s.timedEffects.filter(e => !(e.controller === a && e.createdTurn < s.turn));
        for (const c of s.battlefield) {
          if (c.controller !== a) continue;
          c.sick = false;
          if (c.skipNextUntap) { delete c.skipNextUntap; continue; } // Tangle
          c.tapped = false;
        }
        for (const P of s.players) { P.lostLifeThisTurn = false; P.permanentLeftThisTurn = false; P.landsPlayed = 0; P.extraLands = 0; } // "this turn" counters
        s.step = 'upkeep';
        continue;
      case 'upkeep':
        emit(s, { type: 'upkeep', player: a }); // "at the beginning of your upkeep" / "each player's upkeep"
        return givePriority(s, a);
      case 'draw':
        if (s.turn > 1) drawCards(s, a, 1); // the starting player skips their first draw
        return givePriority(s, a);
      case 'beginCombat':
        emit(s, { type: 'beginCombat', player: a }); // "at the beginning of combat on your turn"
        return givePriority(s, a);
      case 'declareAttackers':
        if (!eligibleAttackers(s).length) { s.combat = { attackers: [], blocks: [], blockedIds: [] }; return givePriority(s, a); }
        s.pending = { player: a, kind: 'attackers' };
        return;
      case 'declareBlockers':
        if (eligibleBlockers(s).some(b => s.combat.attackers.some(at => { const A = find(s, at.id); return A && canBlock(b, A, s); }))) {
          s.pending = { player: 1 - a, kind: 'blockers' };
          return;
        }
        return givePriority(s, a);
      case 'firstStrikeDamage':
        dealCombatDamage(s, true);
        return givePriority(s, a);
      case 'combatDamage':
        dealCombatDamage(s, false);
        return givePriority(s, a);
      case 'endCombat':
        fireDelayed(s, 'endCombat'); // "at end of combat" (e.g. exile Kari Zev's Ragavan)
        return givePriority(s, a);
      case 'end':
        fireDelayed(s, 'end');       // "at the beginning of the next end step" (e.g. blitz)
        emit(s, { type: 'endStep', player: a }); // "at the beginning of your end step"
        return givePriority(s, a);
      case 'cleanup': {
        const excess = s.players[a].hand.length - MAX_HAND;
        if (excess > 0) { s.pending = { player: a, kind: 'discard', count: excess }; return; }
        for (const c of s.battlefield) {
          c.damage = 0; c.deathtouched = false;
          // "until end of turn" effects end; "for as long as" effects whose condition ended are dropped.
          c.mods = modsOf(c).filter(m => m.until !== 'eot' && modActive(s, c, m));
        }
        s.noPrevention = false;
        s.preventCombatDamage = false;
        s.timedEffects = s.timedEffects.filter(e => !e.eot); // "this turn" effects end
        s.combat = null;
        emptyPools(s);
        s.handAtTurnEnd = s.players[a].hand.length; // checked by the invariants (cleanup discard happened)
        s.active = 1 - a;
        s.turn += 1;
        s.step = 'untap';
        continue;
      }
      default: // main1, main2
        return givePriority(s, a);
    }
  }
}

function nextStep(s) {
  switch (s.step) {
    case 'declareAttackers':
      return goToStep(s, s.combat && s.combat.attackers.length ? 'declareBlockers' : 'endCombat');
    case 'declareBlockers':
      return goToStep(s, combatHasFirstStrike(s) ? 'firstStrikeDamage' : 'combatDamage');
    case 'endCombat':
      s.combat = null;
      return goToStep(s, 'main2');
    default:
      return goToStep(s, STEPS[STEPS.indexOf(s.step) + 1]);
  }
}

function startFirstTurn(s) {
  s.turn = 1;
  s.active = s.firstPlayer;
  goToStep(s, 'untap');
}

// ─── Stack resolution ────────────────────────────────────────────────────────
/** A spell or ability leaves the stack: spells go to `zone` (flashback → exile; a copy ceases to exist). */
function removeFromStack(s, item, zone) {
  const i = s.stack.indexOf(item);
  if (i !== -1) s.stack.splice(i, 1);
  if (item.kind !== 'spell' || item.copy) return;
  const card = item.card;
  resetCard(card);
  if (item.alt === 'flashback') s.players[card.owner].exile.push(card); // "then exile it" — wherever it would go
  else s.players[card.owner][zone].push(card);
}

function finishSpell(s, item, resolved) {
  if (item.face === 'adventure' && resolved && !item.copy && item.alt !== 'flashback') {
    s.stack.splice(s.stack.indexOf(item), 1);
    resetCard(item.card);
    item.card.onAdventure = true;
    s.players[item.card.owner].exile.push(item.card);
  } else removeFromStack(s, item, 'graveyard');
}

/** Spell's mana value on the stack: X counts (Shark Typhoon). */
function spellMv(card, face, x) {
  const ch = baseChar(card);
  if (face === 'adventure') return totalMana(parseCost(ch.adventure.manaCost, 0));
  return ch.cmc + x * ((ch.manaCost || '').match(/\{X\}/g) || []).length;
}

/** Put a spell on the stack as cast by p (also used for "cast without paying"). */
function putSpellOnStack(s, p, card, { face = 'main', alt = null, targets = [], x = 0, phyrexianLife = 0, manaSpent = 0, modes }) {
  removeFromZone(s, card);
  delete card.playable; delete card.onAdventure;
  card.controller = p;
  const item = pushStack(s, { kind: 'spell', card, controller: p, face, alt, targets: lockTargets(s, targets), x, phyrexianLife, manaSpent });
  if (modes) item.modes = modes.slice();
  s.stats.casts[card.name] = (s.stats.casts[card.name] || 0) + 1;
  const f = faceInfo(card, face, alt);
  emit(s, { type: 'cast', player: p, cardId: card.id, noncreature: !f.types.includes('Creature'), mv: spellMv(card, face, x), stackId: item.sid, manaSpent });
  emitTargeted(s, item);
  return item;
}

/** A copy of a spell on the stack (not cast). */
function putCopy(s, p, data, targets) {
  const card = { id: data.copyId, name: data.name, owner: p, controller: p, copy: true, tapped: false, sick: false, damage: 0, deathtouched: false, counters: {}, mods: [] };
  const item = pushStack(s, { kind: 'spell', card, controller: p, face: data.face, alt: null, targets: lockTargets(s, targets), x: data.x || 0, copy: true, manaSpent: 0 });
  if (data.modes) item.modes = data.modes.slice(); // a copy copies the chosen modes (707.10)
  emitTargeted(s, item);
}

/** Resolve the top item. Returns false if resolution paused for a decision. */
function resolveTop(s) {
  const item = s.stack[s.stack.length - 1];
  s.resolvingSid = item.sid;
  if (item.kind === 'ability') {
    const ab0 = lookup(item.key);
    const ab = item.mode !== undefined ? ab0.modes[item.mode] : ab0; // "choose one": the chosen mode
    if (!allTargetsIllegal(s, item.controller, ab.targets || [], item.targets, item.sourceId)) {
      const ctx = { controller: item.controller, sourceId: item.sourceId, sourceOid: item.sourceOid, sourceName: item.sourceName, targets: item.targets, ev: item.ev, x: item.x || 0 };
      ctx.source = sourceRef(s, ctx);
      ab.resolve(makeFx(s, item.key, ctx), ctx);
    }
    if (s.suspended) return false;
    removeFromStack(s, item);
    return true;
  }
  const card = item.card;
  const f = faceInfo(card, item.face, item.alt);
  if (f.permanent && item.face !== 'adventure') {
    s.stack.splice(s.stack.indexOf(item), 1);
    const opts = {};
    if (staticOf(card).entersWithXCounters && item.x) opts.counters = { '+1/+1': item.x }; // "enters with X +1/+1 counters"
    if (hasKw(card, 'compleated') && item.phyrexianLife) opts.loyaltyDelta = -2 * item.phyrexianLife; // two fewer per {P} paid with life
    if (item.alt === 'blitz') {
      // Blitz: haste and "When this creature dies, draw a card"; sacrifice it at the next end step.
      opts.mods = [{ keywords: ['haste'], grant: ['#blitzDraw'] }];
      enterBattlefield(s, card, item.controller, opts);
      addDelayed(s, 'end', '#blitzSacrifice', { controller: item.controller, sourceId: card.id, sourceName: card.name }, { cardId: card.id, oid: card.oid });
    } else enterBattlefield(s, card, item.controller, opts);
    return true;
  }
  let fizzled = false;
  if (f.impl) {
    fizzled = allTargetsIllegal(s, item.controller, spellSpec(f.impl, item.modes), item.targets, card.id);
    if (!fizzled) {
      const key = `${card.name}#${item.face === 'adventure' ? 'adventure' : f.part}`;
      const ctx = { controller: item.controller, sourceId: card.id, sourceOid: null, sourceName: card.name, targets: item.targets, ev: null, x: item.x || 0, manaSpent: item.manaSpent || 0, modes: item.modes || null, source: card };
      f.impl.resolve(makeFx(s, key, ctx), ctx);
    }
  } else {
    s.stats.resolvedWithoutImpl[card.name] = (s.stats.resolvedWithoutImpl[card.name] || 0) + 1;
  }
  if (s.suspended) return false;
  finishSpell(s, item, !fizzled);
  return true;
}

/** A decision taken mid-resolution: run the continuation, then finish the stack item. */
function continueResolution(s, answer) {
  const sus = s.suspended;
  s.suspended = null;
  s.pending = null;
  if (sus.cont) {
    const ctx = { ...sus.ctx };
    ctx.source = sourceRef(s, ctx);
    if (sus.cont.startsWith('#')) ENGINE_CONTINUATIONS[sus.cont.slice(1)](s, ctx, answer);
    else lookup(sus.key)[sus.cont](makeFx(s, sus.key, ctx), ctx, answer);
  }
  if (s.suspended || s.over) return;
  const item = stackItem(s, sus.sid); // the item that was resolving (spells may have been put above it)
  if (item) { if (item.kind === 'ability') removeFromStack(s, item); else finishSpell(s, item, true); }
  givePriority(s, s.active);
}

// ─── Public API ──────────────────────────────────────────────────────────────
function legalActions(s) {
  const pend = s.pending;
  if (!pend || s.over) return [];
  const p = pend.player;
  const P = s.players[p];
  const handIds = P.hand.map(c => c.id);
  switch (pend.kind) {
    case 'mulligan':
      return P.mulligans >= MAX_HAND ? [{ type: 'keep', player: p }] : [{ type: 'keep', player: p }, { type: 'mulligan', player: p }];
    case 'bottom':
      return [{ type: 'bottom', player: p, template: true, count: pend.count, options: handIds }];
    case 'discard':
      return [{ type: 'discard', player: p, template: true, count: pend.count, options: handIds }];
    case 'attackers': {
      const defender = 1 - s.active;
      const pws = s.battlefield.filter(c => c.controller === defender && isType(c, 'Planeswalker', s)).map(c => c.id);
      return [{ type: 'declareAttackers', player: p, template: true, eligible: eligibleAttackers(s).map(c => c.id), targets: ['player', ...pws] }];
    }
    case 'blockers':
      return [{ type: 'declareBlockers', player: p, template: true, eligible: eligibleBlockers(s).map(c => c.id), attackers: s.combat.attackers.map(a => a.id) }];
    case 'triggerTargets':
      return pend.options.map(o => (o.mode === undefined ? { type: 'chooseTargets', player: p, targets: o.targets } : { type: 'chooseTargets', player: p, mode: o.mode, targets: o.targets }));
    case 'choice':
      return pend.options.map(option => ({ type: 'choose', player: p, option }));
    case 'scry':
      return [{ type: 'scry', player: p, template: true, cards: pend.cards.slice() }];
    case 'surveil':
      return [{ type: 'surveil', player: p, template: true, cards: pend.cards.slice() }];
    case 'chooseCards':
      return [{ type: 'chooseCards', player: p, template: true, options: pend.options.slice(), min: pend.min, max: pend.max, pick: pend.pick }];
    case 'priority': {
      const acts = [{ type: 'pass', player: p }];
      for (const src of castSources(s, p)) {
        if (canPlayLand(s, p, src)) {
          acts.push({ type: 'playLand', player: p, cardId: src.card.id });
          const pl = staticOf(src.card).etbPayLife;
          if (pl && P.life >= pl) acts.push({ type: 'playLand', player: p, cardId: src.card.id, payLife: true });
        }
        for (const o of castOptions(s, p, src)) {
          const a = { type: 'cast', player: p, cardId: src.card.id, targets: o.targets, x: o.x };
          if (o.face !== 'main') a.face = o.face;
          if (o.alt) a.alt = o.alt;
          if (o.casualty) a.casualty = o.casualty;
          if (o.modes) a.modes = o.modes;
          acts.push(a);
        }
      }
      acts.push(...activationOptions(s, p));
      acts.push(...manaAbilityOptions(s, p));
      return acts;
    }
    default:
      throw new Error(`Unknown pending kind ${pend.kind}`);
  }
}

function fail(msg) { throw new Error(`Illegal action: ${msg}`); }

function pickFromHand(P, ids, count) {
  if (!Array.isArray(ids) || ids.length !== count || new Set(ids).size !== count) fail(`choose exactly ${count} distinct cards`);
  const cards = ids.map(id => P.hand.find(c => c.id === id));
  if (cards.some(c => !c)) fail('card not in hand');
  return cards;
}

function nextMulliganDecision(s) {
  const first = s.firstPlayer, second = 1 - first;
  if (!s.players[first].kept) s.pending = { player: first, kind: 'mulligan' };
  else if (!s.players[second].kept) s.pending = { player: second, kind: 'mulligan' };
  else startFirstTurn(s);
}

function validateTargets(s, p, spec, targets, label, sourceId) {
  if (!Array.isArray(targets) || targets.length !== spec.length) fail(`${label} needs ${spec.length} target(s)`);
  spec.forEach((entry, i) => {
    if (targets[i] === null) { if (!normSpec(entry).upTo) fail(`${label} requires a target`); return; }
    if (!isTargetLegal(s, p, entry, targets[i], sourceId)) fail(`illegal target for ${label}`);
  });
  for (let i = 0; i < targets.length; i++) for (let j = i + 1; j < targets.length; j++) if (sameTarget(targets[i], targets[j])) fail('same target chosen twice');
}

function removeFromZone(s, card) {
  for (const p of [0, 1]) for (const z of ['hand', 'exile', 'graveyard', 'library']) {
    const i = s.players[p][z].indexOf(card);
    if (i !== -1) { s.players[p][z].splice(i, 1); return; }
  }
}

function applyAction(s, action) {
  if (s.over) fail('game is over');
  const pend = s.pending;
  if (!pend) fail('no decision pending');
  if (!action || action.player !== pend.player) fail(`it is P${pend.player}'s decision`);
  const p = pend.player;
  const P = s.players[p];
  s.stats.actions++;

  switch (pend.kind) {
    case 'mulligan': {
      if (action.type === 'keep') {
        P.kept = true;
        if (P.mulligans > 0) { s.pending = { player: p, kind: 'bottom', count: P.mulligans }; return s; }
        nextMulliganDecision(s);
      } else if (action.type === 'mulligan') {
        if (P.mulligans >= MAX_HAND) fail('no more mulligans');
        P.library.push(...P.hand.splice(0));
        R.shuffle(s, P.library);
        drawCards(s, p, 7);
        P.mulligans += 1;
      } else fail(`expected keep/mulligan, got ${action.type}`);
      return s;
    }
    case 'bottom': {
      if (action.type !== 'bottom') fail('expected bottom');
      for (const c of pickFromHand(P, action.cardIds, pend.count)) { P.hand.splice(P.hand.indexOf(c), 1); P.library.push(c); }
      nextMulliganDecision(s);
      return s;
    }
    case 'discard': {
      if (action.type !== 'discard') fail('expected discard');
      for (const c of pickFromHand(P, action.cardIds, pend.count)) { P.hand.splice(P.hand.indexOf(c), 1); P.graveyard.push(c); }
      s.pending = null;
      runStep(s); // finish cleanup → next turn
      return s;
    }
    case 'triggerTargets': {
      if (action.type !== 'chooseTargets') fail('expected chooseTargets');
      const chosen = pend.options.find(o => JSON.stringify(o.targets) === JSON.stringify(action.targets)
        && (o.mode === undefined ? action.mode === undefined : o.mode === action.mode));
      if (!chosen) fail('not one of the offered target choices');
      const t = s.triggerQueue.shift();
      emitTargeted(s, pushStack(s, abilityItem(s, t, chosen)));
      s.pending = null;
      givePriority(s, s.resumePriority);
      return s;
    }
    case 'choice': {
      const opt = action.type === 'choose' ? pend.options.find(o => JSON.stringify(o) === JSON.stringify(action.option)) : undefined;
      if (opt === undefined) fail('not one of the offered options');
      continueResolution(s, opt);
      return s;
    }
    case 'chooseCards': {
      if (action.type !== 'chooseCards') fail('expected chooseCards');
      const ids = action.cardIds || [];
      if (ids.length < pend.min || ids.length > pend.max) fail(`choose between ${pend.min} and ${pend.max}`);
      if (new Set(ids).size !== ids.length || !ids.every(id => pend.options.includes(id))) fail('not among the offered cards');
      continueResolution(s, ids);
      return s;
    }
    case 'scry': {
      if (action.type !== 'scry') fail('expected scry');
      const top = action.top || [], bottom = action.bottom || [];
      const all = [...top, ...bottom];
      if (all.length !== pend.cards.length || new Set(all).size !== all.length || !all.every(id => pend.cards.includes(id))) fail('scry must place each looked-at card exactly once');
      const lib = P.library;
      const looked = lib.splice(0, pend.cards.length);
      const byId = (id) => looked.find(c => c.id === id);
      lib.unshift(...top.map(byId));
      lib.push(...bottom.map(byId));
      continueResolution(s, null);
      return s;
    }
    case 'surveil': {
      if (action.type !== 'surveil') fail('expected surveil');
      const top = action.top || [], gy = action.graveyard || [];
      const all = [...top, ...gy];
      if (all.length !== pend.cards.length || new Set(all).size !== all.length || !all.every(id => pend.cards.includes(id))) fail('surveil must place each looked-at card exactly once');
      const looked = P.library.splice(0, pend.cards.length);
      const byId = (id) => looked.find(c => c.id === id);
      P.library.unshift(...top.map(byId));
      P.graveyard.push(...gy.map(byId));
      continueResolution(s, null);
      return s;
    }
    case 'attackers': {
      if (action.type !== 'declareAttackers') fail('expected declareAttackers');
      const eligible = new Set(eligibleAttackers(s).map(c => c.id));
      const defender = 1 - s.active;
      const list = action.attackers || [];
      if (new Set(list.map(a => a.id)).size !== list.length) fail('duplicate attacker');
      for (const a of list) {
        if (!eligible.has(a.id)) fail(`${a.id} cannot attack`);
        if (a.target !== 'player') {
          const pw = find(s, a.target);
          if (!pw || pw.controller !== defender || !isType(pw, 'Planeswalker', s)) fail('invalid attack target');
        }
      }
      for (const a of list) { const c = find(s, a.id); if (!hasKw(c, 'vigilance')) c.tapped = true; }
      // Pack tactics looks at the total power as attackers were declared.
      const attackPower = list.reduce((n, a) => n + Math.max(0, powerOf(s, find(s, a.id))), 0);
      s.combat = { attackers: list.map(a => ({ id: a.id, target: a.target })), blocks: [], blockedIds: [], attackPower };
      for (const a of list) emit(s, { type: 'attacks', attackerId: a.id });
      if (list.length) emit(s, { type: 'attackWith', player: s.active, count: list.length });
      givePriority(s, s.active);
      return s;
    }
    case 'blockers': {
      if (action.type !== 'declareBlockers') fail('expected declareBlockers');
      const eligible = new Set(eligibleBlockers(s).map(c => c.id));
      const attackerIds = new Set(s.combat.attackers.map(a => a.id));
      const blocks = action.blocks || [];
      if (new Set(blocks.map(b => b.blocker)).size !== blocks.length) fail('a creature can block only one attacker');
      for (const b of blocks) {
        if (!eligible.has(b.blocker)) fail(`${b.blocker} cannot block`);
        if (!attackerIds.has(b.attacker)) fail(`${b.attacker} is not attacking`);
        if (!canBlock(find(s, b.blocker), find(s, b.attacker), s)) fail(`${b.blocker} cannot block ${b.attacker} (evasion)`);
      }
      for (const id of attackerIds) {
        const n = blocks.filter(b => b.attacker === id).length;
        if (n === 1 && hasKw(find(s, id), 'menace')) fail(`${id} has menace and needs two or more blockers`);
      }
      s.combat.blocks = blocks.map(b => ({ blocker: b.blocker, attacker: b.attacker }));
      s.combat.blockedIds = [...new Set(blocks.map(b => b.attacker))];
      for (const b of s.combat.blocks) emit(s, { type: 'blocks', blockerId: b.blocker, attackerId: b.attacker }); // "whenever this creature blocks"
      givePriority(s, s.active);
      return s;
    }
    case 'priority': {
      if (action.type === 'pass') {
        s.passes += 1;
        if (s.passes < 2) { givePriority(s, 1 - p); return s; }
        s.passes = 0;
        if (s.stack.length) { if (resolveTop(s)) givePriority(s, s.active); } else nextStep(s);
        return s;
      }
      if (action.type === 'playLand') {
        const src = castSources(s, p).find(x => x.card.id === action.cardId);
        if (!src || !canPlayLand(s, p, src)) fail('cannot play that land now');
        const pl = staticOf(src.card).etbPayLife;
        if (action.payLife && !(pl && P.life >= pl)) fail('cannot pay life for that land');
        removeFromZone(s, src.card);
        P.landsPlayed += 1;
        enterBattlefield(s, src.card, p, { payLife: !!action.payLife });
        s.passes = 0;
        givePriority(s, p);
        return s;
      }
      if (action.type === 'cast') {
        const src = castSources(s, p).find(x => x.card.id === action.cardId);
        if (!src) fail('cannot cast that card from where it is');
        const card = src.card;
        if (isType(card, 'Land', s)) fail('lands are played, not cast');
        const face = action.face || 'main';
        if (face !== 'main' && face !== 'adventure') fail('unknown face');
        if (face === 'adventure' && (src.from !== 'hand' || !baseChar(card).adventure)) fail('no adventure to cast');
        const alt = action.alt || null;
        if (src.altOnly && !alt) fail('castable from there only with an alternative cost');
        if (alt && (face !== 'main' || !altsFor(s, p, card, src.from).includes(alt))) fail(`alternative cost ${alt} not available`);
        const f = faceInfo(card, face, alt);
        if (!f) fail('unknown cost');
        if (!canCastNow(s, p, f)) fail(`cannot cast ${f.name} now`);
        const x = action.x || 0;
        if (!Number.isInteger(x) || x < 0) fail('invalid X');
        if (x > 0 && !parseCost(f.cost, 0).hasX) fail('X given for a spell without X');
        const targets = action.targets || [];
        let modes;
        if (f.impl && f.impl.modes) {
          modes = action.modes;
          const valid = Array.isArray(modes) && modes.length > 0 && modes.every((m, i) => Number.isInteger(m) && m >= 0 && m < f.impl.modes.length && (i === 0 || m > modes[i - 1]));
          if (!valid) fail('choose one or more modes (ascending, no repeats)');
          if (f.impl.chooseOne && modes.length !== 1) fail('choose exactly one mode');
        } else if (action.modes !== undefined) fail('this spell has no modes');
        validateTargets(s, p, spellSpec(f.impl, modes), targets, f.name, card.id);
        const casualty = action.casualty || null; // additional cost: sacrifice a creature with power N+
        if (casualty && (face !== 'main' || !casualtyOptions(s, p, card).includes(casualty))) fail('invalid casualty');
        const delta = costDelta(s, p, f);
        const pay = payCost(s, p, f.cost, x, casualty || undefined, delta);
        if (!pay) fail(`cannot pay for ${f.name}`);
        applyPayment(s, p, pay);
        loseLife(s, p, f.life); // "pay N life" in an alternative cost (blitz)
        if (casualty) leaveBattlefield(s, casualty, 'graveyard');
        const spent = parseCost(f.cost, x);
        spent.generic = Math.max(0, spent.generic + delta);
        const item = putSpellOnStack(s, p, card, { face, alt, targets, x, phyrexianLife: pay.life / 2, manaSpent: totalMana(spent) - pay.life / 2, modes });
        if (casualty) {
          s.triggerQueue.push({ key: '#casualty', sourceId: card.id, sourceOid: null, sourceName: card.name, controller: p,
            ev: { type: 'casualty', spell: { name: card.name, face, targets: item.targets.map(t => (t ? { ...t } : null)), x, modes: modes || null } } });
        }
        s.passes = 0;
        givePriority(s, p);
        return s;
      }
      if (action.type === 'activateMana') {
        // Mana abilities don't use the stack: the mana goes straight into the pool.
        const c = find(s, action.cardId);
        if (!c || c.controller !== p) fail('not your permanent');
        const a = implOf(c) && implOf(c).abilities && implOf(c).abilities[action.ability];
        if (!a || a.kind !== 'mana' || !abilityActive(c, a)) fail('no such mana ability');
        const choice = action.choice === undefined ? null : action.choice;
        const offered = manaAbilityOptions(s, p).some(o => o.cardId === c.id && o.ability === action.ability && JSON.stringify(o.choice) === JSON.stringify(choice));
        if (!offered) fail('mana ability not available');
        if (a.cost) applyPayment(s, p, payCost(s, p, a.cost, 0, c.id, 0, !!a.tap));
        if (a.tap) c.tapped = true;
        for (const [col, n] of Object.entries(a.produce(s, c, helpers(s), choice))) P.pool[col] += n;
        s.passes = 0;
        givePriority(s, p);
        return s;
      }
      if (action.type === 'activate') {
        let c = find(s, action.cardId), zone = 'battlefield';
        if (!c) { c = P.graveyard.find(x => x.id === action.cardId); zone = 'graveyard'; }
        if (!c) { c = P.hand.find(x => x.id === action.cardId); zone = 'hand'; }
        if (!c || (zone === 'battlefield' && c.controller !== p)) fail('not your permanent');
        const entry = activatedOf(s, c, zone).find(e => e.ability === action.ability);
        if (!entry) fail('no such activated ability');
        const a = entry.a;
        if (!canActivate(s, p, c, a, zone)) fail(`cannot activate ${c.name} now`);
        let x = 0;
        if (a.loyalty === 'X') {
          x = action.x;
          if (!Number.isInteger(x) || x < 0 || x > (c.counters.loyalty || 0)) fail('invalid X');
        } else if (hasManaX(a)) {
          x = action.x;
          if (!Number.isInteger(x) || x < (a.minX || 0)) fail('invalid X'); // e.g. "X can't be 0"
        }
        const targets = action.targets || [];
        let mode;
        if (a.modes) { // "choose one" activated ability
          mode = action.mode;
          if (!Number.isInteger(mode) || mode < 0 || mode >= a.modes.length) fail('choose one mode');
        } else if (action.mode !== undefined) fail('this ability has no modes');
        validateTargets(s, p, (mode === undefined ? a.targets : a.modes[mode].targets) || [], targets, `${c.name} ability`, c.id);
        if (a.sacrificeOther) { if (!sacrificeOptions(s, p, c, a).includes(action.sacrifice)) fail('invalid permanent to sacrifice'); }
        else if (action.sacrifice !== undefined) fail('this ability sacrifices nothing else');
        if (a.removeCounters) {
          const want = JSON.stringify((action.removeFrom || []).slice().sort());
          if (!counterRemovalOptions(s, p, a.removeCounters).some(o => JSON.stringify(o.slice().sort()) === want)) fail('invalid counters to remove');
        }
        const pay = a.cost ? payCost(s, p, a.cost, hasManaX(a) ? x : 0, zone === 'battlefield' ? c.id : undefined, 0, !!a.tap) : { tap: [], life: 0, fromPool: {}, excess: {} };
        if (!pay) fail(`cannot pay ${a.cost}`);
        applyPayment(s, p, pay);
        if (a.removeCounters) for (const id of action.removeFrom) find(s, id).counters[a.removeCounters.type] -= 1;
        if (a.tap) c.tapped = true;
        let ev = null;
        if (a.loyalty !== undefined) {
          c.counters.loyalty = (c.counters.loyalty || 0) + (a.loyalty === 'X' ? -x : a.loyalty);
          c.loyaltyUsedTurn = s.turn;
          ev = { loyalty: c.counters.loyalty }; // last known loyalty, if it leaves before resolving
        }
        const item = { kind: 'ability', key: entry.key, sourceId: c.id, sourceOid: c.oid || null, sourceName: c.name, controller: p, targets: lockTargets(s, targets), ev, x };
        if (mode !== undefined) item.mode = mode;
        if (a.sacrificeOther) leaveBattlefield(s, action.sacrifice, 'graveyard');
        if (a.sacrifice) leaveBattlefield(s, c.id, 'graveyard');
        if (a.exileSelf) { P.graveyard.splice(P.graveyard.indexOf(c), 1); P.exile.push(c); } // e.g. eternalize
        if (a.discardSelf) { P.hand.splice(P.hand.indexOf(c), 1); P.graveyard.push(c); }     // e.g. cycling
        pushStack(s, item);
        emitTargeted(s, item);
        if (a.cycling) emit(s, { type: 'cycle', player: p, cardId: c.id, x }); // "when you cycle this card"
        s.passes = 0;
        givePriority(s, p);
        return s;
      }
      fail(`unknown priority action ${action.type}`);
    }
    // eslint-disable-next-line no-fallthrough
    default:
      fail(`unknown pending kind ${pend.kind}`);
  }
  return s;
}

module.exports = {
  createGame, legalActions, applyAction,
  // exposed for tests, invariants and the bot
  STEPS, IMPLEMENTED_KEYWORDS, unimplementedText, spellSpec, faceInfo, powerOf, toughOf, hasKw, isType, find, baseChar, staticOf, helpers,
  isIndestructible, colorsOf, manaUnits,
  lookup, devotion, eligibleAttackers, eligibleBlockers, canBlock, manaSources, checkSBA, blankState, newCard,
  enterBattlefield, runStep, givePriority, MAX_HAND,
};
