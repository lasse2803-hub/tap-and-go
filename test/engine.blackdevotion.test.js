/**
 * M2 — Black Devotion: one rules scenario per card (exact oracle behavior), plus the
 * engine machinery they need (dies triggers, undying, damage triggers, blitz, revolt,
 * choosing cards during resolution, "up to two" targets, player/opponent targets,
 * {T}-cost abilities).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const G = require('../server/engine/game');
const db = require('../server/engine/cardDb');
const K = require('../server/engine/testkit');

const life = (s, p) => s.players[p].life;
const perm = (c) => ({ kind: 'perm', id: c.id });
const card = (c) => ({ kind: 'card', id: c.id });
const resolveTop = (s) => { K.pass(s); K.pass(s); };
const activations = (s, c) => G.legalActions(s).filter(a => a.type === 'activate' && a.cardId === c.id);

test('Tymaret: toughness = devotion to black; exiles up to two graveyard cards, +1 life per creature', () => {
  const s = K.setup();
  const ty = K.add(s, 0, 'Tymaret, Chosen from Death');
  assert.equal(G.toughOf(s, ty), 2, 'its own {B}{B}');
  K.add(s, 0, 'Gifted Aetherborn');
  assert.equal(G.toughOf(s, ty), 4);
  K.lands(s, 0, 'Swamp', 2);
  const bear = K.add(s, 1, 'T Bear', 'graveyard');
  const strike = K.add(s, 1, 'Lightning Strike', 'graveyard');
  const opts = activations(s, ty);
  assert.equal(opts.length, 4, 'none, either one, or both — as unordered sets');
  K.act(s, opts.find(a => a.targets.every(Boolean)));
  resolveTop(s);
  assert.equal(K.where(s, bear), 'exile');
  assert.equal(K.where(s, strike), 'exile');
  assert.equal(life(s, 0), 21, 'one creature card exiled');
});

test("Geralf's Messenger: enters tapped, opponent loses 2; undying returns it once", () => {
  const s = K.setup();
  K.lands(s, 0, 'Swamp', 3);
  K.lands(s, 1, 'Swamp', 4);
  const gm = K.add(s, 0, "Geralf's Messenger", 'hand');
  K.act(s, { type: 'cast', cardId: gm.id });
  resolveTop(s);
  assert.equal(gm.tapped, true);
  assert.equal(s.stack.length, 1, 'only one legal target (the opponent) → no choice needed');
  resolveTop(s);
  assert.equal(life(s, 1), 18);

  K.pass(s);
  const g1 = K.add(s, 1, 'Infernal Grasp', 'hand');
  K.act(s, { type: 'cast', cardId: g1.id, targets: [perm(gm)] });
  resolveTop(s); // Grasp: Messenger dies → undying
  resolveTop(s); // undying returns it → its ETB triggers again
  assert.equal(K.where(s, gm), 'battlefield');
  assert.equal(gm.counters['+1/+1'], 1);
  assert.equal(gm.tapped, true);
  resolveTop(s);
  assert.equal(life(s, 1), 20 - 2 - 2 - 2, 'ETB twice + Grasp');

  K.pass(s);
  const g2 = K.add(s, 1, 'Infernal Grasp', 'hand');
  K.act(s, { type: 'cast', cardId: g2.id, targets: [perm(gm)] });
  resolveTop(s);
  assert.equal(K.where(s, gm), 'graveyard', 'had a +1/+1 counter → stays dead');
  assert.equal(s.stack.length + s.triggerQueue.length, 0);
});

test("Phyrexian Obliterator: the damage source's controller sacrifices that many permanents", () => {
  const s = K.setup();
  const ob = K.add(s, 0, 'Phyrexian Obliterator');
  const lands = K.lands(s, 1, 'Mountain', 3);
  const bear = K.add(s, 1, 'T Bear');
  const wall = K.add(s, 1, 'T Wall');
  K.pass(s);
  const ls = K.add(s, 1, 'Lightning Strike', 'hand');
  K.act(s, { type: 'cast', cardId: ls.id, targets: [perm(ob)] });
  resolveTop(s); // Strike: 3 damage → trigger
  resolveTop(s); // trigger → P1 chooses 3 of their 5 permanents
  assert.equal(s.pending.kind, 'chooseCards');
  assert.equal(s.pending.player, 1, 'the source controller chooses');
  assert.equal(s.pending.min, 3);
  assert.throws(() => K.act(s, { type: 'chooseCards', cardIds: [lands[0].id, bear.id] }), /between 3 and 3/, 'must sacrifice exactly 3');
  assert.throws(() => K.act(s, { type: 'chooseCards', cardIds: [lands[0].id, lands[1].id, ob.id] }), /offered/, "can't pick the opponent's permanent");
  K.act(s, { type: 'chooseCards', cardIds: [lands[0].id, lands[1].id, bear.id] });
  assert.equal(s.battlefield.filter(c => c.controller === 1).length, 2);
  assert.equal(K.where(s, bear), 'graveyard');
  assert.equal(K.where(s, wall), 'battlefield');
  assert.equal(K.where(s, ob), 'battlefield');
  assert.equal(ob.damage, 3);

  const all = K.setup();
  const ob2 = K.add(all, 0, 'Phyrexian Obliterator');
  K.lands(all, 1, 'Mountain', 2);
  K.pass(all);
  const ls2 = K.add(all, 1, 'Lightning Strike', 'hand');
  K.act(all, { type: 'cast', cardId: ls2.id, targets: [perm(ob2)] });
  resolveTop(all); resolveTop(all);
  assert.equal(all.battlefield.filter(c => c.controller === 1).length, 0, 'fewer permanents than damage → all of them');
});

test('Tenacious Underdog: blitz (pay life, haste, dies → draw, sacrificed at end step), also from graveyard', () => {
  const s = K.setup();
  K.lands(s, 0, 'Swamp', 4);
  const dog = K.add(s, 0, 'Tenacious Underdog', 'hand');
  const casts = G.legalActions(s).filter(a => a.cardId === dog.id);
  assert.ok(casts.some(a => !a.alt) && casts.some(a => a.alt === 'blitz'));
  K.act(s, casts.find(a => a.alt === 'blitz'));
  assert.equal(life(s, 0), 18, 'pay 2 life');
  resolveTop(s);
  assert.ok(G.hasKw(dog, 'haste'));
  assert.ok(G.eligibleAttackers(s).some(c => c.id === dog.id), 'can attack the turn it arrives');
  const handBefore = s.players[0].hand.length;
  K.skipTo(s, x => x.step === 'end');
  assert.equal(s.stack.length, 1, 'sacrifice trigger at the beginning of the end step');
  resolveTop(s);
  assert.equal(K.where(s, dog), 'graveyard');
  resolveTop(s); // dies → draw
  assert.equal(s.players[0].hand.length, handBefore + 1);

  K.skipTo(s, x => x.turn === 5 && x.step === 'main1');
  const fromGy = G.legalActions(s).filter(a => a.cardId === dog.id);
  assert.ok(fromGy.length > 0, 'castable from the graveyard');
  assert.ok(fromGy.every(a => a.alt === 'blitz'), 'only with its blitz cost');
  assert.throws(() => K.act(s, { type: 'cast', cardId: dog.id, targets: [] }), /alternative cost/);
});

test('Gray Merchant: each opponent loses X = devotion to black (incl. itself); you gain that much', () => {
  const s = K.setup();
  K.add(s, 0, 'Tymaret, Chosen from Death'); // {B}{B}
  K.lands(s, 0, 'Swamp', 5);
  const gm = K.add(s, 0, 'Gray Merchant of Asphodel', 'hand');
  K.act(s, { type: 'cast', cardId: gm.id });
  resolveTop(s); resolveTop(s);
  assert.equal(life(s, 1), 16);
  assert.equal(life(s, 0), 24);
});

test('Thoughtseize: you choose a nonland card from their hand; they discard it; you lose 2', () => {
  const s = K.setup();
  K.lands(s, 0, 'Swamp', 2);
  const strike = K.add(s, 1, 'Lightning Strike', 'hand');
  const bear = K.add(s, 1, 'T Bear', 'hand');
  const forest = K.add(s, 1, 'Forest', 'hand');
  const ts = K.add(s, 0, 'Thoughtseize', 'hand');
  K.act(s, { type: 'cast', cardId: ts.id, targets: [{ kind: 'player', player: 1 }] });
  resolveTop(s);
  assert.equal(s.pending.kind, 'chooseCards');
  assert.equal(s.pending.player, 0);
  assert.deepEqual(s.pending.options.slice().sort(), [strike.id, bear.id].sort(), 'lands are not choosable');
  K.act(s, { type: 'chooseCards', cardIds: [bear.id] });
  assert.equal(K.where(s, bear), 'graveyard');
  assert.equal(K.where(s, forest), 'hand');
  assert.equal(life(s, 0), 18);

  const ts2 = K.add(s, 0, 'Thoughtseize', 'hand');
  s.players[1].hand = s.players[1].hand.filter(c => c !== strike);
  s.players[1].graveyard.push(strike);
  K.act(s, { type: 'cast', cardId: ts2.id, targets: [{ kind: 'player', player: 1 }] });
  resolveTop(s);
  assert.equal(s.pending.kind, 'priority', 'only lands in hand → nothing to choose');
  assert.equal(life(s, 0), 16);
});

test('Fatal Push: MV ≤ 2; with revolt (your permanent left this turn) MV ≤ 4', () => {
  const s = K.setup();
  K.lands(s, 0, 'Swamp', 4);
  const hawk = K.add(s, 1, 'Vampire Nighthawk'); // MV 3
  const p1 = K.add(s, 0, 'Fatal Push', 'hand');
  K.act(s, { type: 'cast', cardId: p1.id, targets: [perm(hawk)] });
  resolveTop(s);
  assert.equal(K.where(s, hawk), 'battlefield', 'MV 3 without revolt');

  const mine = K.add(s, 0, 'T Bear');
  const grasp = K.add(s, 0, 'Infernal Grasp', 'hand');
  K.act(s, { type: 'cast', cardId: grasp.id, targets: [perm(mine)] });
  resolveTop(s);
  assert.equal(s.players[0].permanentLeftThisTurn, true);
  const p2 = K.add(s, 0, 'Fatal Push', 'hand');
  K.act(s, { type: 'cast', cardId: p2.id, targets: [perm(hawk)] });
  resolveTop(s);
  assert.equal(K.where(s, hawk), 'graveyard', 'revolt: MV 4 or less');
  K.skipTo(s, x => x.turn === 4);
  assert.equal(s.players[0].permanentLeftThisTurn, false, 'revolt resets each turn');
});

test('Liliana, the Necromancer: +1 drain, −1 regrowth, −7 destroy two and reanimate two', () => {
  const s = K.setup();
  const lili = K.add(s, 0, 'Liliana, the Necromancer');
  const dead = K.add(s, 0, 'T Bear', 'graveyard');
  const opts = activations(s, lili);
  assert.ok(opts.some(a => a.ability === 'drain'));
  assert.ok(opts.some(a => a.ability === 'raise' && a.targets[0].id === dead.id));
  assert.ok(!opts.some(a => a.ability === 'ultimate'), 'loyalty 4 < 7');
  K.act(s, opts.find(a => a.ability === 'drain' && a.targets[0].player === 1));
  resolveTop(s);
  assert.equal(life(s, 1), 18);
  assert.equal(lili.counters.loyalty, 5);
  assert.equal(activations(s, lili).length, 0, 'one loyalty ability per turn');

  const t = K.setup();
  const li2 = K.add(t, 0, 'Liliana, the Necromancer', 'battlefield', { counters: { loyalty: 7 } });
  const bear = K.add(t, 1, 'T Bear');
  const wall = K.add(t, 1, 'T Wall');
  const merchant = K.add(t, 0, 'Gray Merchant of Asphodel', 'graveyard');
  const ult = activations(t, li2).filter(a => a.ability === 'ultimate');
  assert.equal(ult.length, 4, 'up to two target creatures, unordered');
  K.act(t, ult.find(a => a.targets.every(Boolean)));
  assert.equal(K.where(t, li2), 'graveyard', '0 loyalty — the ability still resolves');
  resolveTop(t);
  assert.equal(t.pending.kind, 'chooseCards');
  assert.deepEqual(t.pending.options.slice().sort(), [bear.id, wall.id, merchant.id].sort(), 'creature cards from all graveyards');
  K.act(t, { type: 'chooseCards', cardIds: [merchant.id, wall.id] });
  assert.equal(K.where(t, merchant), 'battlefield');
  assert.equal(merchant.controller, 0);
  assert.equal(wall.controller, 0, "the opponent's creature, now under your control");
  assert.equal(K.where(t, bear), 'graveyard');
});

test('Castle Locthwain: tapped unless you control a Swamp; {1}{B}{B},{T}: draw, lose life = hand', () => {
  const a = K.setup();
  const c1 = K.add(a, 0, 'Castle Locthwain', 'hand');
  K.act(a, { type: 'playLand', cardId: c1.id });
  assert.equal(c1.tapped, true);

  const b = K.setup();
  K.lands(b, 0, 'Swamp', 1);
  const c2 = K.add(b, 0, 'Castle Locthwain', 'hand');
  K.act(b, { type: 'playLand', cardId: c2.id });
  assert.equal(c2.tapped, false);

  const d = K.setup();
  K.lands(d, 0, 'Swamp', 2);
  const c3 = K.add(d, 0, 'Castle Locthwain');
  assert.equal(activations(d, c3).length, 0, "it can't tap for mana AND for its own {T} cost");
  K.lands(d, 0, 'Swamp', 1);
  K.act(d, activations(d, c3)[0]);
  assert.equal(c3.tapped, true);
  resolveTop(d);
  assert.equal(d.players[0].hand.length, 1);
  assert.equal(life(d, 0), 19);
});

test('Black Devotion: every card in the deck is fully implemented', () => {
  const missing = db.getDeck('Black Devotion').cards.filter(c => G.unimplementedText(c.name)).map(c => c.name);
  assert.deepEqual(missing, []);
});
