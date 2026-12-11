/**
 * M2 — Boros Burn: one rules scenario per card (exact oracle behavior), plus the engine
 * machinery they need (upkeep triggers, "deals combat damage to a player" triggers,
 * "choose one" spells with per-mode targets, casting a card while an ability resolves and
 * paying for it, loyalty abilities that add mana, "if no mana was spent" cast triggers,
 * "can't gain life this turn", last known information of tokens that ceased to exist).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const G = require('../server/engine/game');
const db = require('../server/engine/cardDb');
const K = require('../server/engine/testkit');

db._registerTestCard({ name: 'T Zero', type_line: 'Artifact Creature — Test', mana_cost: '{0}', cmc: 0, power: '1', toughness: '1', keywords: [] });

const life = (s, p) => s.players[p].life;
const perm = (c) => ({ kind: 'perm', id: c.id });
const player = (p) => ({ kind: 'player', player: p });
const resolveTop = (s) => { K.pass(s); K.pass(s); };
const activations = (s, c) => G.legalActions(s).filter(a => a.type === 'activate' && a.cardId === c.id);
const named = (s, name) => s.battlefield.filter(c => c.name === name);
const casts = (s, card) => G.legalActions(s).filter(a => a.type === 'cast' && a.cardId === card.id);
const inLibrary = (s, p, names) => {
  const cards = names.map(n => K.add(s, p, n, 'library'));
  const lib = s.players[p].library;
  for (const c of cards.slice().reverse()) { lib.splice(lib.indexOf(c), 1); lib.unshift(c); }
  return cards;
};
const borosLands = (s, p, r = 1, w = 1) => { K.lands(s, p, 'Mountain', r); K.lands(s, p, 'Plains', w); };

test("Relic Robber: combat damage to a player → that player gets a 0/1 Goblin Construct that can't block and pings its controller each upkeep", () => {
  const s = K.setup();
  const robber = K.add(s, 0, 'Relic Robber', 'battlefield', { sick: true });
  const blocker = K.add(s, 1, 'T Bear');
  K.combat(s, [robber.id]);
  assert.equal(life(s, 1), 18, 'haste: attacks the turn it arrives');
  const [construct] = named(s, 'Goblin Construct');
  assert.ok(construct, 'a token is created');
  assert.equal(construct.controller, 1, 'that player creates it');
  assert.ok(G.isType(construct, 'Artifact', s) && G.isType(construct, 'Creature', s));
  assert.deepEqual([G.powerOf(s, construct), G.toughOf(s, construct)], [0, 1]);
  assert.deepEqual(construct.token.colors, [], 'colorless');
  assert.ok(G.eligibleBlockers(s).includes(blocker));
  assert.ok(!G.eligibleBlockers(s).includes(construct), "can't block");

  // "At the beginning of your upkeep, this token deals 1 damage to you."
  K.skipTo(s, x => x.turn === 4 && x.step === 'upkeep');
  assert.equal(s.stack.length, 1, "its controller's upkeep");
  resolveTop(s);
  assert.equal(life(s, 1), 17);
  K.skipTo(s, x => x.turn === 5 && x.step === 'upkeep');
  assert.equal(s.stack.length, 0, 'not in the other player\'s upkeep');
  assert.equal(life(s, 0), 20);

  // Blocked: no combat damage to a player → no token.
  const t = K.setup();
  const r2 = K.add(t, 0, 'Relic Robber');
  const wall = K.add(t, 1, 'T Wall');
  K.combat(t, [r2.id], [{ blocker: wall.id, attacker: r2.id }]);
  assert.equal(named(t, 'Goblin Construct').length, 0);

  // Only its own combat damage: another attacker hitting the player makes no token.
  const v = K.setup();
  const r3 = K.add(v, 0, 'Relic Robber');
  const bear = K.add(v, 0, 'T Bear');
  K.combat(v, [r3.id, bear.id]);
  assert.equal(life(v, 1), 16);
  assert.equal(named(v, 'Goblin Construct').length, 1);

  // Damage from another source doesn't make a token.
  const u = K.setup();
  K.add(u, 0, 'Relic Robber');
  K.lands(u, 0, 'Mountain', 1);
  K.act(u, { type: 'cast', cardId: K.add(u, 0, 'Lava Spike', 'hand').id, targets: [player(1)] });
  resolveTop(u);
  assert.equal(life(u, 1), 17);
  assert.equal(named(u, 'Goblin Construct').length, 0);
});

test('Goblin Construct: its upkeep damage uses last known information when the token is already gone', () => {
  const s = K.setup();
  const robber = K.add(s, 0, 'Relic Robber');
  K.combat(s, [robber.id]);
  const [construct] = named(s, 'Goblin Construct');
  K.lands(s, 0, 'Mountain', 1);
  const pwf = K.add(s, 0, 'Play with Fire', 'hand');
  K.skipTo(s, x => x.turn === 4 && x.step === 'upkeep');
  assert.equal(s.stack.length, 1);
  K.pass(s); // P1 passes; P0 kills the token in response
  K.act(s, { type: 'cast', cardId: pwf.id, targets: [perm(construct)] });
  resolveTop(s);
  assert.equal(K.where(s, construct), 'nowhere', 'the token ceased to exist');
  resolveTop(s);
  assert.equal(life(s, 1), 17, 'its ability still deals the damage (20 − 2 combat − 1)');
});

test('Lightning Helix: 3 damage to any target and you gain 3 life', () => {
  const s = K.setup();
  borosLands(s, 0);
  const bear = K.add(s, 1, 'T Bear');
  const h = K.add(s, 0, 'Lightning Helix', 'hand');
  const ids = casts(s, h).map(a => a.targets[0].kind === 'player' ? `p${a.targets[0].player}` : a.targets[0].id);
  assert.ok(ids.includes('p0') && ids.includes('p1') && ids.includes(bear.id), 'any target');
  K.act(s, { type: 'cast', cardId: h.id, targets: [perm(bear)] });
  resolveTop(s);
  assert.equal(K.where(s, bear), 'graveyard');
  assert.equal(life(s, 0), 23);

  const t = K.setup({ active: 1 });
  borosLands(t, 0);
  const h2 = K.add(t, 0, 'Lightning Helix', 'hand');
  K.pass(t);
  K.act(t, { type: 'cast', cardId: h2.id, targets: [player(1)] });
  resolveTop(t);
  assert.deepEqual([life(t, 0), life(t, 1)], [23, 17], 'instant');
});

test('Boros Charm: choose one — 4 to a player or planeswalker / indestructible / double strike', () => {
  const s = K.setup();
  borosLands(s, 0);
  const myBear = K.add(s, 0, 'T Bear');
  const theirBear = K.add(s, 1, 'T Bear');
  const pw = K.add(s, 1, 'Chandra, Torch of Defiance');
  const bc = K.add(s, 0, 'Boros Charm', 'hand');
  const opts = casts(s, bc);
  const by = (m) => opts.filter(a => a.modes[0] === m);
  assert.ok(opts.every(a => a.modes.length === 1), 'exactly one mode');
  assert.deepEqual(by(0).map(a => a.targets[0].kind === 'player' ? a.targets[0].player : a.targets[0].id).sort(), [0, 1, pw.id].sort(), 'player or planeswalker');
  assert.deepEqual(by(1).map(a => a.targets), [[]], 'no target');
  assert.deepEqual(by(2).map(a => a.targets[0].id).sort(), [myBear.id, theirBear.id].sort(), 'any creature');
  assert.throws(() => K.act(s, { type: 'cast', cardId: bc.id, targets: [player(1)], modes: [0, 1] }), /exactly one/);
  assert.throws(() => K.act(s, { type: 'cast', cardId: bc.id, targets: [], modes: [0] }), /target/);
  assert.throws(() => K.act(s, { type: 'cast', cardId: bc.id, targets: [perm(myBear)], modes: [0] }), /illegal target/);
  K.act(s, { type: 'cast', cardId: bc.id, targets: [perm(pw)], modes: [0] });
  resolveTop(s);
  assert.equal(K.where(s, pw), 'graveyard', '4 damage to a planeswalker with 4 loyalty');

  const t = K.setup();
  borosLands(t, 0);
  const bc2 = K.add(t, 0, 'Boros Charm', 'hand');
  K.act(t, { type: 'cast', cardId: bc2.id, targets: [player(1)], modes: [0] });
  resolveTop(t);
  assert.equal(life(t, 1), 16);

  // Second mode: permanents you control (at resolution) gain indestructible until end of turn.
  const u = K.setup();
  borosLands(u, 0);
  const mine = K.add(u, 0, 'T Bear');
  const theirs = K.add(u, 1, 'T Bear');
  const bc3 = K.add(u, 0, 'Boros Charm', 'hand');
  K.act(u, { type: 'cast', cardId: bc3.id, targets: [], modes: [1] });
  resolveTop(u);
  const myLand = u.battlefield.find(c => c.controller === 0 && c.name === 'Plains');
  assert.ok(G.isIndestructible(u, mine) && G.isIndestructible(u, myLand), 'all your permanents');
  assert.ok(!G.isIndestructible(u, theirs));
  const later = K.add(u, 0, 'T Bear');
  assert.ok(!G.isIndestructible(u, later), 'not permanents that arrive later');
  K.skipTo(u, x => x.turn === 4);
  assert.ok(!G.isIndestructible(u, mine), 'until end of turn');

  // Third mode: target creature gains double strike until end of turn.
  const v = K.setup({ step: 'beginCombat' });
  borosLands(v, 0);
  const atk = K.add(v, 0, 'T Bear');
  const bc4 = K.add(v, 0, 'Boros Charm', 'hand');
  K.act(v, { type: 'cast', cardId: bc4.id, targets: [perm(atk)], modes: [2] });
  resolveTop(v);
  assert.ok(G.hasKw(atk, 'double strike'));
  K.combat(v, [atk.id]);
  assert.equal(life(v, 1), 16, 'first-strike and regular damage');
  K.skipTo(v, x => x.turn === 4);
  assert.ok(!G.hasKw(atk, 'double strike'));
});

test('Lava Spike: 3 damage to target player or planeswalker (not creatures)', () => {
  const s = K.setup();
  K.lands(s, 0, 'Mountain', 1);
  const bear = K.add(s, 1, 'T Bear');
  const pw = K.add(s, 1, 'Chandra, Torch of Defiance');
  const ls = K.add(s, 0, 'Lava Spike', 'hand');
  const ids = casts(s, ls).map(a => a.targets[0].kind === 'player' ? `p${a.targets[0].player}` : a.targets[0].id);
  assert.ok(ids.includes('p1') && ids.includes(pw.id));
  assert.ok(!ids.includes(bear.id), 'no creatures');
  K.act(s, { type: 'cast', cardId: ls.id, targets: [player(1)] });
  resolveTop(s);
  assert.equal(life(s, 1), 17);
  const t = K.setup();
  K.lands(t, 0, 'Mountain', 1);
  const pw2 = K.add(t, 1, 'Chandra, Torch of Defiance');
  K.act(t, { type: 'cast', cardId: K.add(t, 0, 'Lava Spike', 'hand').id, targets: [perm(pw2)] });
  resolveTop(t);
  assert.equal(pw2.counters.loyalty, 1);
  const u = K.setup({ active: 1 });
  K.lands(u, 0, 'Mountain', 1);
  const ls3 = K.add(u, 0, 'Lava Spike', 'hand');
  K.pass(u);
  assert.deepEqual(casts(u, ls3), [], 'sorcery');
});

test('Chandra, Torch of Defiance: +1 exile top and cast it (paying) or 2 damage; +1 {R}{R}; −3 4 to a creature; −7 emblem', () => {
  // +1: cast the exiled card now, paying for it — even a sorcery while the ability resolves.
  const s = K.setup();
  const ch = K.add(s, 0, 'Chandra, Torch of Defiance');
  K.lands(s, 0, 'Mountain', 1);
  const [spike] = inLibrary(s, 0, ['Lava Spike']);
  K.act(s, activations(s, ch).find(a => a.ability === 'exile'));
  resolveTop(s);
  assert.equal(ch.counters.loyalty, 5);
  assert.equal(K.where(s, spike), 'exile');
  assert.equal(s.pending.kind, 'choice');
  const castOpt = s.pending.options.find(o => o !== 'decline' && o.targets[0].kind === 'player' && o.targets[0].player === 1);
  assert.ok(castOpt);
  assert.ok(s.pending.options.includes('decline'));
  K.act(s, { type: 'choose', option: castOpt });
  assert.equal(K.where(s, spike), 'stack');
  assert.ok(s.battlefield.find(c => c.name === 'Mountain').tapped, 'paid for');
  resolveTop(s);
  assert.equal(life(s, 1), 17, 'Lava Spike, no extra 2 damage');
  assert.equal(K.where(s, spike), 'graveyard');

  // Decline → 2 damage to each opponent; the card stays exiled.
  const t = K.setup();
  const ch2 = K.add(t, 0, 'Chandra, Torch of Defiance');
  K.lands(t, 0, 'Mountain', 1);
  const [spike2] = inLibrary(t, 0, ['Lava Spike']);
  K.act(t, activations(t, ch2).find(a => a.ability === 'exile'));
  resolveTop(t);
  K.act(t, { type: 'choose', option: 'decline' });
  assert.equal(life(t, 1), 18);
  assert.equal(K.where(t, spike2), 'exile');
  assert.ok(!t.battlefield.find(c => c.name === 'Mountain').tapped);

  // A land, or a card you can't pay for → no choice, 2 damage.
  const u = K.setup();
  const ch3 = K.add(u, 0, 'Chandra, Torch of Defiance');
  K.lands(u, 0, 'Mountain', 2);
  inLibrary(u, 0, ['Mountain', 'Chandra, Torch of Defiance']);
  K.act(u, activations(u, ch3).find(a => a.ability === 'exile'));
  resolveTop(u);
  assert.equal(u.pending.kind, 'priority', 'a land can\'t be cast');
  assert.equal(life(u, 1), 18);
  const u2 = K.setup();
  const ch3b = K.add(u2, 0, 'Chandra, Torch of Defiance');
  K.lands(u2, 0, 'Mountain', 2);
  const [pricey] = inLibrary(u2, 0, ['Chandra, Torch of Defiance']);
  K.act(u2, activations(u2, ch3b).find(a => a.ability === 'exile'));
  resolveTop(u2);
  assert.equal(u2.pending.kind, 'priority');
  assert.equal(life(u2, 1), 18, "can't pay {2}{R}{R} with two lands");
  assert.equal(K.where(u2, pricey), 'exile');

  // Empty library: nothing to cast → 2 damage.
  const w = K.setup({ library: 0 });
  const ch4 = K.add(w, 0, 'Chandra, Torch of Defiance');
  K.act(w, activations(w, ch4).find(a => a.ability === 'exile'));
  resolveTop(w);
  assert.equal(life(w, 1), 18);

  // +1: add {R}{R} (it uses the stack: a loyalty ability is not a mana ability).
  const m = K.setup();
  const ch5 = K.add(m, 0, 'Chandra, Torch of Defiance');
  const sk = K.add(m, 0, 'Lava Spike', 'hand');
  assert.deepEqual(casts(m, sk), []);
  K.act(m, activations(m, ch5).find(a => a.ability === 'mana'));
  assert.equal(m.players[0].pool.R, 0, 'not until it resolves');
  resolveTop(m);
  assert.equal(m.players[0].pool.R, 2);
  assert.equal(ch5.counters.loyalty, 5);
  K.act(m, { type: 'cast', cardId: sk.id, targets: [player(1)] });
  assert.equal(m.players[0].pool.R, 1, 'paid from the pool');
  resolveTop(m);
  assert.equal(life(m, 1), 17);
  K.passUntil(m, x => x.step !== 'main1');
  assert.equal(m.players[0].pool.R, 0, 'empties at the end of the step');

  // −3: 4 damage to target creature.
  const b = K.setup();
  const ch6 = K.add(b, 0, 'Chandra, Torch of Defiance');
  const wall = K.add(b, 1, 'T Wall');
  const bolts = activations(b, ch6).filter(a => a.ability === 'bolt');
  assert.ok(bolts.every(a => a.targets[0].kind === 'perm'), 'creatures only');
  K.act(b, bolts.find(a => a.targets[0].id === wall.id));
  resolveTop(b);
  assert.equal(wall.damage, 4);
  assert.equal(ch6.counters.loyalty, 1);

  // −7: emblem — whenever you cast a spell, 5 damage to any target.
  const e = K.setup();
  const ch7 = K.add(e, 0, 'Chandra, Torch of Defiance', 'battlefield', { counters: { loyalty: 7 } });
  K.act(e, activations(e, ch7).find(a => a.ability === 'ultimate'));
  resolveTop(e);
  assert.deepEqual(e.players[0].emblems, ['Chandra, Torch of Defiance#emblemDamage']);
  assert.equal(K.where(e, ch7), 'graveyard');
  K.lands(e, 0, 'Mountain', 1);
  K.act(e, { type: 'cast', cardId: K.add(e, 0, 'Lava Spike', 'hand').id, targets: [player(1)] });
  assert.equal(e.pending.kind, 'triggerTargets');
  const bear = K.add(e, 1, 'T Bear');
  assert.ok(G.legalActions(e).some(a => a.targets[0].kind === 'player'), 'any target');
  K.act(e, G.legalActions(e).find(a => a.targets[0].kind === 'player' && a.targets[0].player === 1));
  resolveTop(e); // the emblem trigger
  assert.equal(life(e, 1), 15);
  resolveTop(e); // Lava Spike
  assert.equal(life(e, 1), 12);
  K.lands(e, 1, 'Mountain', 2);
  K.pass(e);
  const h = K.add(e, 1, 'Play with Fire', 'hand');
  K.act(e, { type: 'cast', cardId: h.id, targets: [perm(bear)] });
  assert.equal(e.pending.kind, 'priority', "the opponent's spells don't trigger it");
});

test("Roiling Vortex: 1 damage in each player's upkeep; 5 to whoever casts a spell with no mana spent; {R}: opponents can't gain life this turn", () => {
  const s = K.setup();
  K.add(s, 0, 'Roiling Vortex');
  K.skipTo(s, x => x.turn === 4 && x.step === 'upkeep');
  assert.equal(s.stack.length, 1);
  resolveTop(s);
  assert.equal(life(s, 1), 19, "the opponent's upkeep");
  K.skipTo(s, x => x.turn === 5 && x.step === 'upkeep');
  resolveTop(s);
  assert.equal(life(s, 0), 19, 'and its controller\'s');

  // No mana spent → 5 damage to that player (either player); spending mana → nothing.
  const t = K.setup();
  K.add(t, 1, 'Roiling Vortex');
  K.act(t, { type: 'cast', cardId: K.add(t, 0, 'T Zero', 'hand').id });
  assert.equal(t.stack.length, 2, 'triggers on cast');
  resolveTop(t);
  assert.equal(life(t, 0), 15);
  resolveTop(t);
  const own = K.setup();
  K.add(own, 0, 'Roiling Vortex');
  K.act(own, { type: 'cast', cardId: K.add(own, 0, 'T Zero', 'hand').id });
  resolveTop(own);
  assert.deepEqual([life(own, 0), life(own, 1)], [15, 20], 'its own controller too: whoever cast it');
  K.lands(t, 0, 'Mountain', 1);
  K.act(t, { type: 'cast', cardId: K.add(t, 0, 'Lava Spike', 'hand').id, targets: [player(1)] });
  assert.equal(t.stack.length, 1, 'mana was spent');
  resolveTop(t);
  // Spectacle {R} spends mana too.
  K.lands(t, 0, 'Mountain', 1);
  K.act(t, { type: 'cast', cardId: K.add(t, 0, 'Skewer the Critics', 'hand').id, targets: [player(1)], alt: 'spectacle' });
  assert.equal(t.stack.length, 1);

  // {R}: your opponents can't gain life this turn (you still can).
  const u = K.setup();
  const rv = K.add(u, 0, 'Roiling Vortex');
  K.lands(u, 0, 'Mountain', 2);
  K.lands(u, 0, 'Plains', 1);
  borosLands(u, 1, 2, 2);
  K.act(u, activations(u, rv)[0]);
  resolveTop(u);
  K.pass(u);
  K.act(u, { type: 'cast', cardId: K.add(u, 1, 'Lightning Helix', 'hand').id, targets: [player(0)] });
  resolveTop(u);
  assert.deepEqual([life(u, 0), life(u, 1)], [17, 20], "the opponent can't gain life");
  K.act(u, { type: 'cast', cardId: K.add(u, 0, 'Lightning Helix', 'hand').id, targets: [player(1)] });
  resolveTop(u);
  assert.deepEqual([life(u, 0), life(u, 1)], [20, 17], 'its controller can');
  K.skipTo(u, x => x.turn === 4 && x.step === 'upkeep');
  resolveTop(u); // Vortex: 1 damage to P1
  K.skipTo(u, x => x.turn === 4 && x.step === 'main1');
  K.act(u, { type: 'cast', cardId: K.add(u, 1, 'Lightning Helix', 'hand').id, targets: [player(0)] });
  resolveTop(u);
  assert.equal(life(u, 1), 17 - 1 + 3, 'next turn they can again (after 1 upkeep damage)');
});

test('Sacred Foundry: pay 2 life or it enters tapped; taps for {R} or {W}', () => {
  const s = K.setup();
  const sf = K.add(s, 0, 'Sacred Foundry', 'hand');
  const plays = G.legalActions(s).filter(a => a.type === 'playLand' && a.cardId === sf.id);
  assert.deepEqual(plays.map(a => !!a.payLife), [false, true]);
  K.act(s, plays[1]);
  assert.equal(sf.tapped, false);
  assert.equal(life(s, 0), 18);
  assert.deepEqual(G.manaUnits(s, sf), [['R', 'W']]);
  const t = K.setup();
  const sf2 = K.add(t, 0, 'Sacred Foundry', 'hand');
  K.act(t, { type: 'playLand', cardId: sf2.id });
  assert.equal(sf2.tapped, true);
  assert.equal(life(t, 0), 20);
  assert.ok(db.char('Sacred Foundry').subtypes.includes('Mountain'), 'Mountain Plains');
});

test('Inspiring Vantage: enters tapped unless you control two or fewer other lands', () => {
  const play = (n, theirs = 0) => {
    const s = K.setup();
    K.lands(s, 0, 'Mountain', n);
    K.lands(s, 1, 'Mountain', theirs);
    const iv = K.add(s, 0, 'Inspiring Vantage', 'hand');
    K.act(s, { type: 'playLand', cardId: iv.id });
    return iv.tapped;
  };
  assert.equal(play(0), false);
  assert.equal(play(2), false);
  assert.equal(play(3), true);
  assert.equal(play(2, 4), false, "the opponent's lands don't count");
});

test('Battlefield Forge: {C} is painless; {R}/{W} deals 1 damage to you', () => {
  const pay = (name, extra) => {
    const s = K.setup();
    K.add(s, 0, 'Battlefield Forge');
    for (const n of extra) K.add(s, 0, n);
    const c = K.add(s, 0, name, 'hand');
    K.act(s, casts(s, c)[0]);
    return life(s, 0);
  };
  assert.equal(pay('Lava Spike', []), 19, '{R} from the Forge hurts');
  assert.equal(pay('Lightning Helix', ['Mountain']), 19, 'the Mountain makes {R}, the Forge {W}');
  assert.equal(pay('Play with Fire', ['Mountain']), 20, 'the Mountain pays');
  assert.equal(pay('Elixir of Immortality', ['Mountain']), 20, '{1}: the Forge makes {C}');
});

test('A copy of a modal spell keeps its mode and offers new targets for that mode only', () => {
  const s = K.setup();
  const bear = K.add(s, 1, 'T Bear');
  s.triggerQueue.push({ key: '#casualty', sourceId: 'x', sourceOid: null, sourceName: 'Boros Charm', controller: 0,
    ev: { type: 'casualty', spell: { name: 'Boros Charm', face: 'main', targets: [player(1)], x: 0, modes: [0] } } });
  K.pass(s); // the copy trigger goes on the stack
  K.pass(s);
  assert.equal(s.pending.kind, 'choice');
  assert.ok(s.pending.options.every(ts => ts.length === 1 && (ts[0].kind === 'player' || ts[0].id !== bear.id)), 'the first mode\'s targets only');
  K.act(s, { type: 'choose', option: s.pending.options[0] });
  resolveTop(s);
  assert.equal(life(s, 1), 16, 'the copy uses the first mode');
});

test('Boros Burn: every card in the deck is fully implemented', () => {
  const missing = db.getDeck('Boros Burn').cards.filter(c => G.unimplementedText(c.name)).map(c => c.name);
  assert.deepEqual(missing, []);
});
