/**
 * M2 — Simic Control: one rules scenario per card (exact oracle behavior), plus the engine
 * machinery they need ("sacrifice another Serpent" costs, "choose one" activated abilities,
 * "its activated abilities can't be activated this turn", "whenever this creature blocks",
 * "prevent all damage dealt to and dealt by" a permanent until your next turn, an additional
 * land drop, overload, putting a shock land onto the battlefield from an effect).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const G = require('../server/engine/game');
const db = require('../server/engine/cardDb');
const K = require('../server/engine/testkit');

db._registerTestCard({ name: 'T Serpent', type_line: 'Creature — Serpent', mana_cost: '{1}', cmc: 1, power: '1', toughness: '1', keywords: [] });

const life = (s, p) => s.players[p].life;
const perm = (c) => ({ kind: 'perm', id: c.id });
const player = (p) => ({ kind: 'player', player: p });
const spell = (s, i = s.stack.length - 1) => ({ kind: 'spell', id: s.stack[i].sid });
const resolveTop = (s) => { K.pass(s); K.pass(s); };
const activations = (s, c) => G.legalActions(s).filter(a => a.type === 'activate' && a.cardId === c.id);
const named = (s, name) => s.battlefield.filter(c => c.name === name);
const casts = (s, card) => G.legalActions(s).filter(a => a.type === 'cast' && a.cardId === card.id);
const landPlays = (s) => G.legalActions(s).filter(a => a.type === 'playLand');
const simicLands = (s, p, g = 1, u = 1) => { K.lands(s, p, 'Forest', g); K.lands(s, p, 'Island', u); };
/** A token on the battlefield, as an effect would create it. */
const token = (s, p, name, def) => {
  const t = { id: `t${s.nextId++}`, name, owner: p, controller: p, token: def, tapped: false, sick: false, damage: 0, deathtouched: false, counters: {}, mods: [], oid: s.nextId++ };
  s.battlefield.push(t);
  return t;
};
const coil = (s, p) => token(s, p, "Koma's Coil", { types: ['Creature'], subtypes: ['Serpent'], power: 3, toughness: 3, colors: ['U'] });

test("Koma, Cosmos Serpent: can't be countered; a 3/3 Koma's Coil at the beginning of each upkeep", () => {
  const s = K.setup();
  simicLands(s, 0, 4, 3);
  K.lands(s, 1, 'Island', 2);
  const koma = K.add(s, 0, 'Koma, Cosmos Serpent', 'hand');
  const cs = K.add(s, 1, 'Counterspell', 'hand');
  K.act(s, { type: 'cast', cardId: koma.id });
  K.pass(s);
  K.act(s, { type: 'cast', cardId: cs.id, targets: [spell(s)] });
  resolveTop(s);
  assert.equal(K.where(s, cs), 'graveyard');
  assert.equal(K.where(s, koma), 'stack', 'Counterspell did nothing');
  resolveTop(s);
  assert.equal(K.where(s, koma), 'battlefield');

  K.skipTo(s, x => x.turn === 4 && x.step === 'upkeep');
  assert.equal(s.stack.length, 1, "the opponent's upkeep too");
  resolveTop(s);
  const [c1] = named(s, "Koma's Coil");
  assert.equal(c1.controller, 0, "Koma's controller creates it");
  assert.deepEqual([G.powerOf(s, c1), G.toughOf(s, c1)], [3, 3]);
  assert.deepEqual(G.colorsOf(c1), ['U']);
  assert.ok(G.baseChar(c1).subtypes.includes('Serpent'));
  K.skipTo(s, x => x.turn === 5 && x.step === 'upkeep');
  resolveTop(s);
  assert.equal(named(s, "Koma's Coil").length, 2, 'and its own upkeep');
});

test("Koma: sacrifice another Serpent → tap target permanent (its activated abilities can't be activated this turn) or Koma gains indestructible", () => {
  const s = K.setup();
  const koma = K.add(s, 0, 'Koma, Cosmos Serpent');
  assert.deepEqual(activations(s, koma), [], 'Koma itself is not "another Serpent"');
  const kiora = K.add(s, 0, 'Kiora, the Crashing Wave');
  const forest = K.add(s, 1, 'Forest');
  K.add(s, 0, 'T Bear');
  const c1 = coil(s, 0);
  const serpent = K.add(s, 0, 'T Serpent');
  const acts = activations(s, koma);
  assert.deepEqual([...new Set(acts.map(a => a.sacrifice))].sort(), [c1.id, serpent.id].sort(), 'any other Serpent, token or not');
  assert.ok(acts.some(a => a.mode === 0 && a.targets[0].id === forest.id), 'any permanent');
  assert.ok(acts.some(a => a.mode === 1 && a.targets.length === 0));
  assert.throws(() => K.act(s, { type: 'activate', cardId: koma.id, ability: 'serpent', mode: 1, targets: [], sacrifice: koma.id }), /sacrifice/);
  assert.throws(() => K.act(s, { type: 'activate', cardId: koma.id, ability: 'serpent', targets: [], sacrifice: c1.id }), /mode/);

  // Tap your own planeswalker: no loyalty ability this turn.
  assert.ok(activations(s, kiora).length > 0);
  K.act(s, acts.find(a => a.mode === 0 && a.targets[0].id === kiora.id && a.sacrifice === c1.id));
  assert.equal(K.where(s, c1), 'nowhere', 'sacrificed as a cost');
  resolveTop(s);
  assert.ok(kiora.tapped);
  assert.deepEqual(activations(s, kiora), [], "its activated abilities can't be activated");

  // A land: tapped, and even if it untaps, its mana ability is off this turn.
  K.act(s, activations(s, koma).find(a => a.mode === 0 && a.targets[0].id === forest.id));
  resolveTop(s);
  assert.equal(K.where(s, serpent), 'graveyard');
  assert.ok(forest.tapped);
  forest.tapped = false;
  assert.ok(!G.manaSources(s, 1).some(m => m.id === forest.id));
  K.skipTo(s, x => x.turn === 4 && x.step === 'main1');
  assert.ok(G.manaSources(s, 1).some(m => m.id === forest.id), 'only this turn');
  K.skipTo(s, x => x.turn === 5 && x.step === 'main1');
  assert.ok(activations(s, kiora).length > 0);

  // Indestructible until end of turn, at instant speed in response to removal.
  const t = K.setup();
  const k2 = K.add(t, 0, 'Koma, Cosmos Serpent');
  const c2 = coil(t, 0);
  K.lands(t, 1, 'Swamp', 3);
  K.pass(t);
  K.act(t, { type: 'cast', cardId: K.add(t, 1, "Hero's Downfall", 'hand').id, targets: [perm(k2)] });
  K.pass(t);
  K.act(t, activations(t, k2).find(a => a.mode === 1 && a.sacrifice === c2.id));
  resolveTop(t);
  assert.ok(G.isIndestructible(t, k2));
  resolveTop(t);
  assert.equal(K.where(t, k2), 'battlefield', 'survives the destroy');
  K.skipTo(t, x => x.turn === 4);
  assert.ok(!G.isIndestructible(t, k2), 'until end of turn');
});

test('Elder Gargaroth: reach, vigilance, trample; attacks or blocks → choose one: 3/3 Beast, gain 3 life, or draw a card', () => {
  const s = K.setup({ step: 'beginCombat' });
  const g = K.add(s, 0, 'Elder Gargaroth');
  const bear = K.add(s, 0, 'T Bear');
  assert.ok(['reach', 'vigilance', 'trample'].every(k => G.hasKw(g, k)));
  K.passUntil(s, x => x.pending.kind === 'attackers');
  K.act(s, { type: 'declareAttackers', attackers: [{ id: g.id, target: 'player' }, { id: bear.id, target: 'player' }] });
  assert.equal(s.pending.kind, 'triggerTargets', 'one trigger: only its own attack');
  const opts = G.legalActions(s);
  assert.deepEqual(opts.map(a => a.mode), [0, 1, 2]);
  assert.ok(!g.tapped, 'vigilance');
  const hand = s.players[0].hand.length;
  K.act(s, opts.find(a => a.mode === 2));
  assert.equal(s.stack.length, 1);
  resolveTop(s);
  assert.equal(s.players[0].hand.length, hand + 1, 'draw a card');
  K.passUntil(s, x => x.step === 'endCombat');
  assert.equal(life(s, 1), 12);

  const t = K.setup({ step: 'beginCombat' });
  const g2 = K.add(t, 0, 'Elder Gargaroth');
  K.passUntil(t, x => x.pending.kind === 'attackers');
  K.act(t, { type: 'declareAttackers', attackers: [{ id: g2.id, target: 'player' }] });
  K.act(t, G.legalActions(t).find(a => a.mode === 1));
  resolveTop(t);
  assert.equal(life(t, 0), 23, 'gain 3 life');

  // Blocks: the trigger comes from blocking.
  const u = K.setup({ active: 1, step: 'beginCombat' });
  const g3 = K.add(u, 0, 'Elder Gargaroth');
  const atk = K.add(u, 1, 'T Bear');
  K.passUntil(u, x => x.pending.kind === 'attackers');
  K.act(u, { type: 'declareAttackers', attackers: [{ id: atk.id, target: 'player' }] });
  assert.equal(u.stack.length, 0, "the opponent's attack doesn't trigger it");
  K.passUntil(u, x => x.pending.kind === 'blockers');
  K.act(u, { type: 'declareBlockers', blocks: [{ blocker: g3.id, attacker: atk.id }] });
  assert.equal(u.pending.kind, 'triggerTargets');
  assert.equal(u.pending.player, 0);
  K.act(u, G.legalActions(u).find(a => a.mode === 0));
  resolveTop(u);
  const [beast] = named(u, 'Beast');
  assert.ok(beast && beast.controller === 0);
  assert.deepEqual([G.powerOf(u, beast), G.toughOf(u, beast)], [3, 3]);
  assert.deepEqual(G.colorsOf(beast), ['G']);
});

test('Kiora, the Crashing Wave +1: until your next turn, prevent all damage dealt to and by target permanent an opponent controls', () => {
  const s = K.setup();
  const kiora = K.add(s, 0, 'Kiora, the Crashing Wave');
  const mine = K.add(s, 0, 'T Bear');
  const bear = K.add(s, 1, 'T Bear');
  const land = K.add(s, 1, 'Forest');
  const plus = activations(s, kiora).filter(a => a.ability === 'prevent');
  assert.deepEqual(plus.map(a => a.targets[0].id).sort(), [bear.id, land.id].sort(), "only permanents an opponent controls");
  K.act(s, plus.find(a => a.targets[0].id === bear.id));
  resolveTop(s);
  assert.equal(kiora.counters.loyalty, 3);
  K.lands(s, 0, 'Mountain', 2);
  K.act(s, { type: 'cast', cardId: K.add(s, 0, 'Lightning Strike', 'hand').id, targets: [perm(bear)] });
  resolveTop(s);
  assert.equal(bear.damage, 0, 'damage to it is prevented');
  assert.equal(K.where(s, bear), 'battlefield');
  // On the opponent's turn: its combat damage (and damage to it) is prevented.
  K.skipTo(s, x => x.turn === 4 && x.step === 'beginCombat');
  K.combat(s, [bear.id], [{ blocker: mine.id, attacker: bear.id }]);
  assert.deepEqual([K.where(s, mine), K.where(s, bear)], ['battlefield', 'battlefield']);
  assert.deepEqual([mine.damage, bear.damage], [0, 0], 'dealt to and dealt by');
  // Until your next turn.
  K.skipTo(s, x => x.turn === 5 && x.step === 'main1');
  K.act(s, { type: 'cast', cardId: K.add(s, 0, 'Lightning Strike', 'hand').id, targets: [perm(bear)] });
  resolveTop(s);
  assert.equal(K.where(s, bear), 'graveyard');

  // Unblocked: no damage to the player.
  const u = K.setup();
  const k2 = K.add(u, 0, 'Kiora, the Crashing Wave');
  const b2 = K.add(u, 1, 'T Bear');
  K.act(u, activations(u, k2).find(a => a.ability === 'prevent'));
  resolveTop(u);
  K.skipTo(u, x => x.turn === 4 && x.step === 'beginCombat');
  K.combat(u, [b2.id]);
  assert.equal(life(u, 0), 20);

  // A new object (it left and came back) is not protected.
  const v = K.setup();
  const k3 = K.add(v, 0, 'Kiora, the Crashing Wave');
  const b3 = K.add(v, 1, 'T Bear');
  K.act(v, activations(v, k3).find(a => a.ability === 'prevent'));
  resolveTop(v);
  v.battlefield.splice(v.battlefield.indexOf(b3), 1);
  G.enterBattlefield(v, b3, 1);
  K.lands(v, 0, 'Mountain', 2);
  K.act(v, { type: 'cast', cardId: K.add(v, 0, 'Lightning Strike', 'hand').id, targets: [perm(b3)] });
  resolveTop(v);
  assert.equal(K.where(v, b3), 'graveyard');
});

test('Kiora −1: draw a card, you may play an additional land this turn; −5: emblem with a 9/9 Kraken at your end step', () => {
  const s = K.setup();
  const kiora = K.add(s, 0, 'Kiora, the Crashing Wave');
  const [i1, i2, i3] = [1, 2, 3].map(() => K.add(s, 0, 'Island', 'hand'));
  K.act(s, activations(s, kiora).find(a => a.ability === 'draw'));
  resolveTop(s);
  assert.equal(s.players[0].hand.length, 4, 'drew a card');
  assert.equal(kiora.counters.loyalty, 1);
  K.act(s, { type: 'playLand', cardId: i1.id });
  K.act(s, { type: 'playLand', cardId: i2.id });
  assert.deepEqual(landPlays(s), [], 'two lands, not three');
  assert.equal(K.where(s, i3), 'hand');
  K.skipTo(s, x => x.turn === 5 && x.step === 'main1');
  K.act(s, { type: 'playLand', cardId: i3.id });
  assert.deepEqual(landPlays(s), [], 'only this turn');

  const t = K.setup();
  const k2 = K.add(t, 0, 'Kiora, the Crashing Wave', 'battlefield', { counters: { loyalty: 5 } });
  K.act(t, activations(t, k2).find(a => a.ability === 'ultimate'));
  resolveTop(t);
  assert.deepEqual(t.players[0].emblems, ['Kiora, the Crashing Wave#emblemKraken']);
  assert.equal(K.where(t, k2), 'graveyard');
  K.skipTo(t, x => x.step === 'end');
  assert.equal(t.stack.length, 1);
  resolveTop(t);
  const [kraken] = named(t, 'Kraken');
  assert.ok(kraken && kraken.controller === 0);
  assert.deepEqual([G.powerOf(t, kraken), G.toughOf(t, kraken)], [9, 9]);
  assert.deepEqual(G.colorsOf(kraken), ['U']);
  K.skipTo(t, x => x.turn === 4 && x.step === 'end');
  assert.equal(t.stack.length, 0, "not at the opponent's end step");
});

test('Growth Spiral: draw a card, then you may put a land card from your hand onto the battlefield', () => {
  const s = K.setup({ active: 1 });
  simicLands(s, 0);
  const isl = K.add(s, 0, 'Island', 'hand');
  const gs = K.add(s, 0, 'Growth Spiral', 'hand');
  K.pass(s);
  K.act(s, { type: 'cast', cardId: gs.id });
  resolveTop(s);
  assert.equal(s.pending.kind, 'chooseCards');
  assert.equal(s.players[0].hand.length, 2, 'drew first');
  assert.deepEqual([s.pending.min, s.pending.max], [0, 1]);
  assert.ok(s.pending.options.includes(isl.id));
  K.act(s, { type: 'chooseCards', cardIds: [isl.id] });
  assert.equal(K.where(s, isl), 'battlefield');
  assert.ok(!isl.tapped);
  assert.equal(s.players[0].landsPlayed, 0, 'not a land play');

  // A shock land asks: pay 2 life or it enters tapped. Declining keeps the land in hand.
  const run = (answer) => {
    const t = K.setup();
    simicLands(t, 0);
    const bp = K.add(t, 0, 'Breeding Pool', 'hand');
    K.act(t, { type: 'cast', cardId: K.add(t, 0, 'Growth Spiral', 'hand').id });
    resolveTop(t);
    if (answer === 'none') { K.act(t, { type: 'chooseCards', cardIds: [] }); return { t, bp }; }
    K.act(t, { type: 'chooseCards', cardIds: [bp.id] });
    assert.deepEqual(t.pending.options, ['pay', 'tapped']);
    K.act(t, { type: 'choose', option: answer });
    return { t, bp };
  };
  const paid = run('pay');
  assert.deepEqual([paid.bp.tapped, life(paid.t, 0)], [false, 18]);
  assert.ok(landPlays(paid.t).length > 0, 'the land drop is still there');
  const tapped = run('tapped');
  assert.deepEqual([tapped.bp.tapped, life(tapped.t, 0)], [true, 20]);
  const none = run('none');
  assert.equal(K.where(none.t, none.bp), 'hand');
});

test("Decisive Denial: choose one — your creature fights one you don't control / counter a noncreature spell unless its controller pays {3}", () => {
  const s = K.setup();
  simicLands(s, 0);
  const g = K.add(s, 0, 'Elder Gargaroth');
  const mine = K.add(s, 0, 'T Bear');
  const bear = K.add(s, 1, 'T Bear');
  const dd = K.add(s, 0, 'Decisive Denial', 'hand');
  const fights = casts(s, dd).filter(a => a.modes[0] === 0);
  assert.ok(fights.length > 0 && fights.every(a => [g.id, mine.id].includes(a.targets[0].id) && a.targets[1].id === bear.id));
  assert.deepEqual(casts(s, dd).filter(a => a.modes[0] === 1), [], 'no spell to counter');
  K.act(s, { type: 'cast', cardId: dd.id, targets: [perm(g), perm(bear)], modes: [0] });
  resolveTop(s);
  assert.equal(K.where(s, bear), 'graveyard');
  assert.equal(g.damage, 2, 'each deals damage to the other');

  // One target became illegal (their creature gained hexproof) → no fight at all.
  const f = K.setup();
  simicLands(f, 0);
  simicLands(f, 1);
  const m2 = K.add(f, 0, 'T Bear');
  const b2 = K.add(f, 1, 'T Bear');
  K.act(f, { type: 'cast', cardId: K.add(f, 0, 'Decisive Denial', 'hand').id, targets: [perm(m2), perm(b2)], modes: [0] });
  K.pass(f);
  K.act(f, { type: 'cast', cardId: K.add(f, 1, 'Simic Charm', 'hand').id, targets: [], modes: [1] });
  resolveTop(f);
  resolveTop(f);
  assert.equal(K.where(f, b2), 'battlefield');
  assert.deepEqual([m2.damage, b2.damage], [0, 0], 'neither deals nor is dealt damage');

  // Counter mode: the controller can't pay → countered; can pay → their choice.
  const counterRun = (mountains, answer) => {
    const t = K.setup();
    simicLands(t, 0);
    K.lands(t, 1, 'Mountain', mountains);
    const strike = K.add(t, 1, 'Lightning Strike', 'hand');
    const d = K.add(t, 0, 'Decisive Denial', 'hand');
    K.pass(t);
    K.act(t, { type: 'cast', cardId: strike.id, targets: [player(0)] });
    K.pass(t);
    K.act(t, { type: 'cast', cardId: d.id, targets: [spell(t)], modes: [1] });
    resolveTop(t);
    if (answer) K.act(t, { type: 'choose', option: answer });
    if (t.stack.length) resolveTop(t);
    return { t, strike };
  };
  const broke = counterRun(4);
  assert.deepEqual([K.where(broke.t, broke.strike), life(broke.t, 0)], ['graveyard', 20], "two lands left: can't pay {3}");
  const paid = counterRun(5, 'pay');
  assert.equal(life(paid.t, 0), 17, 'paid {3}: it resolves');
  const declined = counterRun(5, 'decline');
  assert.equal(life(declined.t, 0), 20);

  // Noncreature spells only.
  const c = K.setup();
  simicLands(c, 0);
  K.lands(c, 1, 'Forest', 1);
  const d2 = K.add(c, 0, 'Decisive Denial', 'hand');
  K.pass(c);
  K.act(c, { type: 'cast', cardId: K.add(c, 1, 'T Flash Bear', 'hand').id });
  K.pass(c);
  assert.deepEqual(casts(c, d2).filter(a => a.modes[0] === 1), [], "a creature spell can't be targeted");
});

test('Simic Charm: choose one — +3/+3 / your permanents gain hexproof until end of turn / bounce a creature', () => {
  const s = K.setup();
  simicLands(s, 0);
  const mine = K.add(s, 0, 'T Bear');
  const theirs = K.add(s, 1, 'T Bear');
  const sc = K.add(s, 0, 'Simic Charm', 'hand');
  const by = (m) => casts(s, sc).filter(a => a.modes[0] === m);
  assert.deepEqual(by(0).map(a => a.targets[0].id).sort(), [mine.id, theirs.id].sort());
  assert.deepEqual(by(1).map(a => a.targets), [[]]);
  assert.deepEqual(by(2).map(a => a.targets[0].id).sort(), [mine.id, theirs.id].sort());
  K.act(s, { type: 'cast', cardId: sc.id, targets: [perm(mine)], modes: [0] });
  resolveTop(s);
  assert.deepEqual([G.powerOf(s, mine), G.toughOf(s, mine)], [5, 5]);
  K.skipTo(s, x => x.turn === 4);
  assert.deepEqual([G.powerOf(s, mine), G.toughOf(s, mine)], [2, 2], 'until end of turn');

  // Hexproof: the opponent can't target your permanents (you still can); not later arrivals.
  const t = K.setup();
  simicLands(t, 0, 2, 2);
  K.lands(t, 1, 'Mountain', 2);
  const m2 = K.add(t, 0, 'T Bear');
  const t2 = K.add(t, 1, 'T Bear');
  K.act(t, { type: 'cast', cardId: K.add(t, 0, 'Simic Charm', 'hand').id, targets: [], modes: [1] });
  resolveTop(t);
  assert.ok(G.hasKw(m2, 'hexproof') && !G.hasKw(t2, 'hexproof'));
  const late = K.add(t, 0, 'T Bear');
  const again = K.add(t, 0, 'Simic Charm', 'hand');
  assert.ok(casts(t, again).some(a => a.targets[0] && a.targets[0].id === m2.id), 'its controller can still target it');
  K.pass(t);
  const strike = K.add(t, 1, 'Lightning Strike', 'hand');
  const ids = casts(t, strike).map(a => (a.targets[0].kind === 'player' ? `p${a.targets[0].player}` : a.targets[0].id));
  assert.ok(!ids.includes(m2.id), "the opponent can't");
  assert.ok(ids.includes(late.id) && ids.includes('p0'), 'not later permanents, not you');

  // Bounce: to its owner's hand.
  const u = K.setup();
  simicLands(u, 0);
  const t3 = K.add(u, 1, 'T Bear');
  K.act(u, { type: 'cast', cardId: K.add(u, 0, 'Simic Charm', 'hand').id, targets: [perm(t3)], modes: [2] });
  resolveTop(u);
  assert.equal(K.where(u, t3), 'hand');
  assert.ok(u.players[1].hand.includes(t3));
});

test("Cyclonic Rift: bounce target nonland permanent you don't control; overload {6}{U}: each of them", () => {
  const s = K.setup();
  K.lands(s, 0, 'Island', 2);
  const mine = K.add(s, 0, 'T Bear');
  const theirs = K.add(s, 1, 'T Bear');
  const land = K.add(s, 1, 'Forest');
  const pw = K.add(s, 1, 'Chandra, Torch of Defiance');
  const rift = K.add(s, 0, 'Cyclonic Rift', 'hand');
  const opts = casts(s, rift);
  assert.ok(opts.every(a => !a.alt), 'overload needs {6}{U}');
  assert.deepEqual(opts.map(a => a.targets[0].id).sort(), [theirs.id, pw.id].sort(), 'not yours, not lands');
  K.act(s, { type: 'cast', cardId: rift.id, targets: [perm(pw)] });
  resolveTop(s);
  assert.equal(K.where(s, pw), 'hand');
  assert.equal(K.where(s, mine), 'battlefield');
  void land;

  // Overloaded, at instant speed on the opponent's turn: no target, each one.
  const t = K.setup({ active: 1 });
  K.lands(t, 0, 'Island', 7);
  const m2 = K.add(t, 0, 'T Bear');
  const t2 = K.add(t, 1, 'T Bear');
  const l2 = K.add(t, 1, 'Forest');
  const tok = coil(t, 1);
  const r2 = K.add(t, 0, 'Cyclonic Rift', 'hand');
  K.pass(t);
  const over = casts(t, r2).filter(a => a.alt === 'overload');
  assert.deepEqual(over.map(a => a.targets), [[]]);
  assert.throws(() => K.act(t, { type: 'cast', cardId: r2.id, targets: [perm(t2)], alt: 'overload' }), /target/);
  K.act(t, over[0]);
  resolveTop(t);
  assert.equal(K.where(t, t2), 'hand');
  assert.ok(!t.battlefield.includes(tok), 'a token ceases to exist');
  assert.equal(K.where(t, m2), 'battlefield');
  assert.equal(K.where(t, l2), 'battlefield');
  assert.equal(K.where(t, r2), 'graveyard');
});

test('Breeding Pool: pay 2 life or it enters tapped; taps for {G} or {U}; Forest Island', () => {
  const s = K.setup();
  const bp = K.add(s, 0, 'Breeding Pool', 'hand');
  const plays = landPlays(s).filter(a => a.cardId === bp.id);
  assert.deepEqual(plays.map(a => !!a.payLife), [false, true]);
  K.act(s, plays[1]);
  assert.deepEqual([bp.tapped, life(s, 0)], [false, 18]);
  assert.deepEqual(G.manaUnits(s, bp), [['G', 'U']]);
  assert.deepEqual(db.char('Breeding Pool').subtypes.slice().sort(), ['Forest', 'Island']);
  const t = K.setup();
  const bp2 = K.add(t, 0, 'Breeding Pool', 'hand');
  K.act(t, { type: 'playLand', cardId: bp2.id });
  assert.deepEqual([bp2.tapped, life(t, 0)], [true, 20]);
});

test('Hinterland Harbor: enters tapped unless you control a Forest or an Island', () => {
  const play = (mine, theirs = []) => {
    const s = K.setup();
    for (const n of mine) K.add(s, 0, n);
    for (const n of theirs) K.add(s, 1, n);
    const hh = K.add(s, 0, 'Hinterland Harbor', 'hand');
    K.act(s, { type: 'playLand', cardId: hh.id });
    assert.deepEqual(G.manaUnits(s, hh), [['G', 'U']]);
    return hh.tapped;
  };
  assert.equal(play([]), true);
  assert.equal(play(['Forest']), false);
  assert.equal(play(['Island']), false);
  assert.equal(play(['Breeding Pool']), false, 'a Forest Island counts');
  assert.equal(play(['Mountain']), true);
  assert.equal(play(['Hinterland Harbor']), true, 'not a Forest or Island itself');
  assert.equal(play([], ['Forest', 'Island']), true, "the opponent's lands don't count");
});

test('Yavimaya Coast: {C} is painless; {G}/{U} deals 1 damage to you', () => {
  const pay = (name, extra) => {
    const s = K.setup();
    K.add(s, 0, 'Yavimaya Coast');
    K.add(s, 1, 'T Bear'); // something for Cyclonic Rift to target
    for (const n of extra) K.add(s, 0, n);
    const c = K.add(s, 0, name, 'hand');
    K.act(s, casts(s, c)[0]);
    return life(s, 0);
  };
  assert.equal(pay('T Flash Bear', []), 19, '{G} from the Coast hurts');
  assert.equal(pay('Growth Spiral', ['Forest']), 19, 'the Forest makes {G}, the Coast {U}');
  assert.equal(pay('Cyclonic Rift', ['Island']), 20, 'the Island pays {U}, the Coast {C}');
});

test('Simic Control: every card in the deck is fully implemented', () => {
  const missing = db.getDeck('Simic Control (Pokemon)').cards.filter(c => G.unimplementedText(c.name)).map(c => c.name);
  assert.deepEqual(missing, []);
});
