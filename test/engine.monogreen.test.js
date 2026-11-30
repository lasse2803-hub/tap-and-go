/**
 * M2 — Mono-Green Nissa: one rules scenario per card (exact oracle behavior), plus the
 * engine machinery they need (mana pool + multi-mana sources, explicit mana abilities,
 * Auras, transforming cards, modal triggers, fight, X counters, compleated, loyalty −X,
 * emblems, library search, graveyard abilities and token copies, cost reduction).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const G = require('../server/engine/game');
const db = require('../server/engine/cardDb');
const K = require('../server/engine/testkit');

const life = (s, p) => s.players[p].life;
const perm = (c) => ({ kind: 'perm', id: c.id });
const resolveTop = (s) => { K.pass(s); K.pass(s); };
const activations = (s, c) => G.legalActions(s).filter(a => a.type === 'activate' && a.cardId === c.id);
const named = (s, name) => s.battlefield.filter(c => c.name === name);
const toTop = (s, p, card) => { const lib = s.players[p].library; lib.splice(lib.indexOf(card), 1); lib.unshift(card); };
const killWithGrasp = (s, target) => {
  if (s.pending.player !== 1) K.pass(s);
  const g = K.add(s, 1, 'Infernal Grasp', 'hand');
  K.act(s, { type: 'cast', cardId: g.id, targets: [perm(target)] });
  resolveTop(s);
};

test('Mana pool: Nissa makes a Forest tap for {G}{G}; the extra mana floats, then empties', () => {
  const s = K.setup();
  K.add(s, 0, 'Nissa, Who Shakes the World');
  const forest = K.add(s, 0, 'Forest');
  assert.equal(G.manaUnits(s, forest).length, 2);
  const b1 = K.add(s, 0, 'T Flash Bear', 'hand');
  const b2 = K.add(s, 0, 'T Flash Bear', 'hand');
  K.act(s, { type: 'cast', cardId: b1.id });
  assert.equal(forest.tapped, true);
  assert.equal(s.players[0].pool.G, 1, 'the second {G} floats');
  assert.ok(G.legalActions(s).some(a => a.cardId === b2.id), 'castable from floating mana');
  K.act(s, { type: 'cast', cardId: b2.id });
  assert.equal(s.players[0].pool.G, 0);

  const t = K.setup();
  K.add(t, 0, 'Nissa, Who Shakes the World');
  K.add(t, 0, 'Forest');
  const b3 = K.add(t, 0, 'T Flash Bear', 'hand');
  K.act(t, { type: 'cast', cardId: b3.id });
  resolveTop(t);
  assert.equal(t.players[0].pool.G, 1);
  K.pass(t); K.pass(t); // main1 → beginning of combat
  assert.equal(t.players[0].pool.G, 0, 'mana empties between steps');
});

test('Fanatic of Rhonas: {G}, or {G}{G}{G}{G} with a power-4 creature; eternalize from the graveyard', () => {
  const s = K.setup();
  const fan = K.add(s, 0, 'Fanatic of Rhonas');
  assert.equal(G.manaUnits(s, fan).length, 1);
  K.add(s, 0, 'T Trampler'); // 5/5
  assert.equal(G.manaUnits(s, fan).length, 4, 'ferocious');

  const t = K.setup();
  K.lands(t, 0, 'Forest', 4);
  const dead = K.add(t, 0, 'Fanatic of Rhonas', 'graveyard');
  const et = activations(t, dead);
  assert.equal(et.length, 1, 'eternalize is activated from the graveyard');
  K.act(t, et[0]);
  assert.equal(K.where(t, dead), 'exile', 'exiling it is part of the cost');
  resolveTop(t);
  const tok = named(t, 'Fanatic of Rhonas')[0];
  assert.ok(tok && tok.token);
  assert.equal(G.powerOf(t, tok), 4);
  assert.deepEqual(G.colorsOf(tok), ['B']);
  assert.equal(G.manaUnits(t, tok).length, 4, 'a 4/4 copy: ferocious from itself');

  const u = K.setup({ active: 1 });
  K.lands(u, 0, 'Forest', 4);
  const dead2 = K.add(u, 0, 'Fanatic of Rhonas', 'graveyard');
  K.pass(u);
  assert.equal(activations(u, dead2).length, 0, 'eternalize only as a sorcery');
});

test('Old-Growth Troll: dies → returns as an Aura on your Forest ({G}{G} + Troll ability), only once', () => {
  const s = K.setup();
  const troll = K.add(s, 0, 'Old-Growth Troll');
  const forest = K.add(s, 0, 'Forest');
  K.add(s, 0, 'Swamp');
  K.lands(s, 1, 'Swamp', 2);
  killWithGrasp(s, troll);
  assert.equal(s.stack.length, 1, 'dies trigger');
  resolveTop(s);
  assert.equal(K.where(s, troll), 'battlefield');
  assert.equal(troll.attachedTo, forest.id, 'enchanting the only Forest');
  assert.equal(G.isType(troll, 'Creature', s), false, "it's an Aura enchantment, not a creature");
  assert.ok(G.isType(troll, 'Enchantment', s));
  assert.equal(G.manaUnits(s, forest).length, 2, 'enchanted Forest taps for {G}{G}');

  assert.equal(s.pending.player, 0);
  const make = activations(s, forest);
  assert.equal(make.length, 1);
  assert.equal(make[0].ability, 'Old-Growth Troll#trollToken');
  K.act(s, make[0]);
  assert.equal(K.where(s, forest), 'graveyard', 'sacrificed as a cost');
  resolveTop(s);
  const warrior = named(s, 'Troll Warrior')[0];
  assert.ok(warrior && warrior.tapped, 'tapped 4/4');
  assert.equal(G.powerOf(s, warrior), 4);
  assert.ok(G.hasKw(warrior, 'trample'));
  assert.equal(K.where(s, troll), 'graveyard', 'the Aura falls off with its Forest');
  assert.equal(s.stack.length + s.triggerQueue.length, 0, 'and does NOT come back — it was not a creature');

  const two = K.setup();
  const t2 = K.add(two, 0, 'Old-Growth Troll');
  const fa = K.add(two, 0, 'Forest'), fb = K.add(two, 0, 'Forest');
  K.lands(two, 1, 'Swamp', 2);
  killWithGrasp(two, t2);
  resolveTop(two);
  assert.equal(two.pending.kind, 'chooseCards', 'several Forests: you choose');
  assert.deepEqual(two.pending.options.slice().sort(), [fa.id, fb.id].sort());
  K.act(two, { type: 'chooseCards', cardIds: [fb.id] });
  assert.equal(t2.attachedTo, fb.id);

  const none = K.setup();
  const t3 = K.add(none, 0, 'Old-Growth Troll');
  K.lands(none, 1, 'Swamp', 2);
  killWithGrasp(none, t3);
  resolveTop(none);
  assert.equal(K.where(none, t3), 'graveyard', 'no Forest to enchant: it stays in the graveyard');
});

test('Polukranos Reborn: reach only; transforms for {6}{W/P} into a 6/6 lifelink that makes Hydras', () => {
  const s = K.setup();
  const pk = K.add(s, 0, 'Polukranos Reborn');
  assert.ok(G.hasKw(pk, 'reach'));
  assert.equal(G.hasKw(pk, 'lifelink'), false, "lifelink is the back face's");
  K.lands(s, 0, 'Forest', 6);
  const tf = activations(s, pk);
  assert.equal(tf.length, 1);
  K.act(s, tf[0]);
  assert.equal(life(s, 0), 18, '{W/P} paid with 2 life');
  resolveTop(s);
  assert.equal(pk.transformed, true);
  assert.equal(G.powerOf(s, pk), 6);
  assert.ok(G.hasKw(pk, 'lifelink') && G.hasKw(pk, 'reach'));
  K.lands(s, 0, 'Forest', 6); // enough mana — so only the face can stop it
  assert.equal(activations(s, pk).length, 0, 'the transform ability is only on the front');

  K.lands(s, 1, 'Swamp', 6);
  const hydra = K.add(s, 0, 'Voracious Hydra'); // a nontoken Hydra
  killWithGrasp(s, hydra);
  resolveTop(s);
  assert.equal(named(s, 'Phyrexian Hydra').length, 2, 'another nontoken Hydra died');
  killWithGrasp(s, named(s, 'Phyrexian Hydra')[0]);
  assert.equal(s.stack.length + s.triggerQueue.length, 0, 'a token Hydra dying does not trigger');
  killWithGrasp(s, pk);
  resolveTop(s);
  assert.equal(named(s, 'Phyrexian Hydra').length, 3, 'Polukranos itself died: two more');
  const kws = named(s, 'Phyrexian Hydra').map(c => (G.hasKw(c, 'reach') ? 'reach' : 'lifelink')).sort();
  assert.deepEqual(kws, ['lifelink', 'lifelink', 'reach']);

  const front = K.setup();
  const pk2 = K.add(front, 0, 'Polukranos Reborn'); // not transformed
  K.lands(front, 1, 'Swamp', 2);
  killWithGrasp(front, pk2);
  assert.equal(named(front, 'Phyrexian Hydra').length, 0, 'the Hydra-making ability is only on the back face');
  assert.equal(front.stack.length + front.triggerQueue.length, 0);
});

test('Cavalier of Thorns: reveal 5, a land enters, the rest to graveyard; dies → recycle a card', () => {
  const s = K.setup();
  K.lands(s, 0, 'Forest', 5);
  const five = [K.add(s, 0, 'Forest', 'library'), K.add(s, 0, 'T Bear', 'library'), K.add(s, 0, 'Lightning Strike', 'library'),
    K.add(s, 0, 'Forest', 'library'), K.add(s, 0, 'T Bear', 'library')];
  for (const c of five.slice().reverse()) toTop(s, 0, c);
  const cav = K.add(s, 0, 'Cavalier of Thorns', 'hand');
  K.act(s, { type: 'cast', cardId: cav.id });
  resolveTop(s); resolveTop(s);
  assert.equal(s.pending.kind, 'chooseCards');
  assert.deepEqual(s.pending.options.slice().sort(), [five[0].id, five[3].id].sort(), 'only the lands');
  K.act(s, { type: 'chooseCards', cardIds: [five[3].id] });
  assert.equal(K.where(s, five[3]), 'battlefield');
  for (const c of [five[0], five[1], five[2], five[4]]) assert.equal(K.where(s, c), 'graveyard');

  K.lands(s, 1, 'Swamp', 2);
  killWithGrasp(s, cav);
  assert.equal(s.pending.kind, 'triggerTargets', 'choose another card in your graveyard');
  assert.ok(!G.legalActions(s).some(a => a.targets[0].id === cav.id), 'not itself');
  K.act(s, { type: 'chooseTargets', targets: [{ kind: 'card', id: five[1].id }] });
  resolveTop(s);
  assert.equal(s.pending.kind, 'choice');
  K.act(s, { type: 'choose', option: 'exile' });
  assert.equal(K.where(s, cav), 'exile');
  assert.equal(s.players[0].library[0], five[1], 'on top of your library');
});

test('Voracious Hydra: enters with X counters; choose double them or fight', () => {
  const s = K.setup();
  K.lands(s, 0, 'Forest', 5);
  const vh = K.add(s, 0, 'Voracious Hydra', 'hand');
  const cast = G.legalActions(s).find(a => a.cardId === vh.id);
  assert.equal(cast.x, 3, 'X = 3 with five Forests');
  K.act(s, cast);
  resolveTop(s);
  assert.equal(vh.counters['+1/+1'], 3);
  resolveTop(s); // no opposing creature: "double" is the only choice
  assert.equal(vh.counters['+1/+1'], 6);

  const t = K.setup();
  K.lands(t, 0, 'Forest', 5);
  const bear = K.add(t, 1, 'T Bear');
  const vh2 = K.add(t, 0, 'Voracious Hydra', 'hand');
  K.act(t, G.legalActions(t).find(a => a.cardId === vh2.id));
  resolveTop(t);
  assert.equal(t.pending.kind, 'triggerTargets');
  const modes = G.legalActions(t).map(a => a.mode).sort();
  assert.deepEqual(modes, [0, 1]);
  K.act(t, { type: 'chooseTargets', mode: 1, targets: [perm(bear)] });
  resolveTop(t);
  assert.equal(K.where(t, bear), 'graveyard', 'fight: 4 damage');
  assert.equal(vh2.damage, 2, 'and the bear hits back');
});

test('Nissa, Who Shakes the World: +1 animates a land for good; −8 emblem + Forests', () => {
  const s = K.setup();
  const nissa = K.add(s, 0, 'Nissa, Who Shakes the World');
  const forest = K.add(s, 0, 'Forest', 'battlefield', { tapped: true });
  const plus = activations(s, nissa).find(a => a.ability === 'animate' && a.targets[0] && a.targets[0].id === forest.id);
  K.act(s, plus);
  resolveTop(s);
  assert.equal(forest.tapped, false, 'untapped');
  assert.ok(G.isType(forest, 'Creature', s) && G.isType(forest, 'Land', s));
  assert.equal(G.powerOf(s, forest), 3);
  assert.ok(G.hasKw(forest, 'vigilance') && G.hasKw(forest, 'haste'));
  K.skipTo(s, x => x.turn === 4);
  assert.ok(G.isType(forest, 'Creature', s), 'no duration: still a creature');

  const t = K.setup();
  const n8 = K.add(t, 0, 'Nissa, Who Shakes the World', 'battlefield', { counters: { loyalty: 8 } });
  K.act(t, activations(t, n8).find(a => a.ability === 'ultimate'));
  resolveTop(t);
  assert.equal(t.pending.kind, 'chooseCards');
  assert.equal(t.pending.options.length, 10, 'every Forest in the library');
  K.act(t, { type: 'chooseCards', cardIds: t.pending.options.slice(0, 3) });
  const lands = t.battlefield.filter(c => c.name === 'Forest');
  assert.equal(lands.length, 3);
  assert.ok(lands.every(c => c.tapped));
  assert.ok(t.players[0].emblems.includes('landsIndestructible'));
  assert.ok(G.isIndestructible(t, lands[0]), 'lands you control have indestructible');
  assert.equal(t.players[0].library.length, 7);
});

test('Nissa, Ascended Animist: compleated (life → fewer loyalty), +1 makes an X/X', () => {
  const s = K.setup();
  K.lands(s, 0, 'Forest', 5);
  const nissa = K.add(s, 0, 'Nissa, Ascended Animist', 'hand');
  K.act(s, G.legalActions(s).find(a => a.cardId === nissa.id));
  assert.equal(life(s, 0), 16, 'both {G/P} paid with life');
  resolveTop(s);
  assert.equal(nissa.counters.loyalty, 3, '7 − 2×2');
  K.act(s, activations(s, nissa).find(a => a.ability === 'horror'));
  resolveTop(s);
  const horror = named(s, 'Phyrexian Horror')[0];
  assert.equal(G.powerOf(s, horror), 4, "X = Nissa's loyalty after +1");
});

test('Nissa, Voice of Zendikar: +1 Plant, −2 counters on your creatures, −7 life and cards = lands', () => {
  const s = K.setup();
  const n = K.add(s, 0, 'Nissa, Voice of Zendikar');
  K.act(s, activations(s, n).find(a => a.ability === 'plant'));
  resolveTop(s);
  const plant = named(s, 'Plant')[0];
  assert.ok(plant && plant.controller === 0);
  assert.deepEqual([G.powerOf(s, plant), G.toughOf(s, plant)], [0, 1]);
  assert.equal(n.counters.loyalty, 4);

  const t = K.setup();
  const n2 = K.add(t, 0, 'Nissa, Voice of Zendikar');
  const mine = K.add(t, 0, 'T Bear');
  const theirs = K.add(t, 1, 'T Bear');
  K.act(t, activations(t, n2).find(a => a.ability === 'grow'));
  resolveTop(t);
  assert.equal(G.powerOf(t, mine), 3);
  assert.equal(G.powerOf(t, theirs), 2, "only creatures you control");
  assert.equal(n2.counters.loyalty, 1);

  const u = K.setup();
  const n7 = K.add(u, 0, 'Nissa, Voice of Zendikar', 'battlefield', { counters: { loyalty: 7 } });
  K.lands(u, 0, 'Forest', 4);
  K.add(u, 1, 'Forest'); // the opponent's lands don't count
  K.act(u, activations(u, n7).find(a => a.ability === 'ultimate'));
  resolveTop(u);
  assert.equal(life(u, 0), 24);
  assert.equal(u.players[0].hand.length, 4);
  assert.equal(K.where(u, n7), 'graveyard', '0 loyalty');
});

test('Nissa of Shadowed Boughs: landfall loyalty, +1 untap/animate, −5 puts a creature in', () => {
  const s = K.setup();
  const nissa = K.add(s, 0, 'Nissa of Shadowed Boughs');
  const f = K.add(s, 0, 'Forest', 'hand');
  K.act(s, { type: 'playLand', cardId: f.id });
  resolveTop(s);
  assert.equal(nissa.counters.loyalty, 5, 'landfall');
  f.tapped = true;
  K.act(s, activations(s, nissa).find(a => a.ability === 'untap' && a.targets[0].id === f.id));
  resolveTop(s);
  assert.equal(f.tapped, false);
  K.act(s, { type: 'choose', option: 'animate' });
  assert.equal(G.powerOf(s, f), 3);
  assert.ok(G.hasKw(f, 'menace') && G.hasKw(f, 'haste'));
  K.skipTo(s, x => x.turn === 4);
  assert.equal(G.isType(f, 'Creature', s), false, 'only until end of turn');

  const t = K.setup();
  const n5 = K.add(t, 0, 'Nissa of Shadowed Boughs', 'battlefield', { counters: { loyalty: 5 } });
  K.lands(t, 0, 'Forest', 4);
  const bear = K.add(t, 0, 'T Bear', 'graveyard');
  K.add(t, 0, 'Cavalier of Thorns', 'hand'); // MV 5 > 4 lands
  K.act(t, activations(t, n5).find(a => a.ability === 'ultimate'));
  resolveTop(t);
  assert.deepEqual(t.pending.options, [bear.id], 'MV ≤ lands, from hand or graveyard');
  K.act(t, { type: 'chooseCards', cardIds: [bear.id] });
  assert.equal(K.where(t, bear), 'battlefield');
  assert.equal(G.powerOf(t, bear), 4, 'two +1/+1 counters');
});

test('Ugin, the Ineffable: colorless spells cost {2} less; +1 Spirit returns the exiled card; −3', () => {
  const s = K.setup();
  K.add(s, 0, 'Ugin, the Ineffable');
  K.lands(s, 0, 'Forest', 6);
  const big = K.add(s, 0, 'Ugin, the Spirit Dragon', 'hand');
  assert.ok(G.legalActions(s).some(a => a.cardId === big.id), '{8} costs {6}');
  const c = K.setup();
  K.add(c, 0, 'Ugin, the Ineffable');
  K.lands(c, 0, 'Forest', 3);
  const cav = K.add(c, 0, 'Cavalier of Thorns', 'hand'); // green, {2}{G}{G}{G}
  assert.ok(!G.legalActions(c).some(a => a.cardId === cav.id), 'colored spells are not reduced');

  const t = K.setup();
  const ugin = K.add(t, 0, 'Ugin, the Ineffable');
  const top = t.players[0].library[0];
  K.act(t, activations(t, ugin).find(a => a.ability === 'spirit'));
  resolveTop(t);
  assert.equal(K.where(t, top), 'exile');
  assert.ok(top.faceDown);
  const spirit = named(t, 'Spirit')[0];
  assert.deepEqual(G.colorsOf(spirit), []);
  K.lands(t, 1, 'Swamp', 2);
  killWithGrasp(t, spirit);
  resolveTop(t);
  assert.equal(K.where(t, top), 'hand', 'the token left: the exiled card goes to your hand');

  const u = K.setup();
  const ug3 = K.add(u, 0, 'Ugin, the Ineffable');
  const elf = K.add(u, 1, 'Llanowar Elves');
  K.add(u, 1, 'Forest');
  const targets = activations(u, ug3).filter(a => a.ability === 'destroy').map(a => a.targets[0].id);
  assert.deepEqual(targets, [elf.id], 'only permanents with a color');
});

test('Ugin, the Spirit Dragon: +2 deals 3; −X exiles colored permanents with MV ≤ X; −10', () => {
  const s = K.setup();
  const ugin = K.add(s, 0, 'Ugin, the Spirit Dragon');
  const elf = K.add(s, 1, 'Llanowar Elves');
  const merchant = K.add(s, 1, 'Gray Merchant of Asphodel');
  const forest = K.add(s, 1, 'Forest');
  const sweeps = activations(s, ugin).filter(a => a.ability === 'sweep');
  assert.equal(sweeps.length, 8, 'X from 0 to 7');
  K.act(s, sweeps.find(a => a.x === 3));
  resolveTop(s);
  assert.equal(K.where(s, elf), 'exile');
  assert.equal(K.where(s, merchant), 'battlefield', 'MV 5');
  assert.equal(K.where(s, forest), 'battlefield', 'colorless');
  assert.equal(ugin.counters.loyalty, 4);

  const t = K.setup();
  const u2 = K.add(t, 0, 'Ugin, the Spirit Dragon');
  K.act(t, activations(t, u2).find(a => a.ability === 'bolt' && a.targets[0].kind === 'player' && a.targets[0].player === 1));
  resolveTop(t);
  assert.equal(life(t, 1), 17);

  const u = K.setup();
  const u10 = K.add(u, 0, 'Ugin, the Spirit Dragon', 'battlefield', { counters: { loyalty: 10 } });
  K.act(u, activations(u, u10).find(a => a.ability === 'ultimate'));
  resolveTop(u);
  assert.equal(life(u, 0), 27);
  assert.equal(u.pending.kind, 'chooseCards');
  assert.equal(u.pending.max, 7);
  K.act(u, { type: 'chooseCards', cardIds: u.pending.options.slice(0, 7) });
  assert.equal(u.battlefield.filter(c => c.controller === 0 && c.name === 'Forest').length, 7);
});

test('Cultivate: up to two basics — one onto the battlefield tapped, the other to hand', () => {
  const s = K.setup();
  K.lands(s, 0, 'Forest', 3);
  const cv = K.add(s, 0, 'Cultivate', 'hand');
  K.act(s, { type: 'cast', cardId: cv.id });
  resolveTop(s);
  assert.equal(s.pending.max, 2);
  const [a, b] = s.pending.options;
  K.act(s, { type: 'chooseCards', cardIds: [a, b] });
  assert.equal(s.pending.kind, 'chooseCards', 'which one goes onto the battlefield');
  K.act(s, { type: 'chooseCards', cardIds: [b] });
  const onBf = s.battlefield.find(c => c.id === b);
  assert.ok(onBf && onBf.tapped);
  assert.ok(s.players[0].hand.some(c => c.id === a));
  assert.equal(s.players[0].library.length, 8);
  assert.equal(s.pending.kind, 'priority');
});

test('Nykthos: {T}: {C}; {2},{T}: mana equal to your devotion (no stack), spent from the pool', () => {
  const s = K.setup();
  const nyk = K.add(s, 0, 'Nykthos, Shrine to Nyx');
  assert.deepEqual(G.manaUnits(s, nyk), [['C']]);
  K.lands(s, 0, 'Forest', 2);
  K.add(s, 0, 'Polukranos Reborn');  // {G}{G}{G}
  K.add(s, 0, 'Old-Growth Troll');   // {G}{G}{G}
  const opts = G.legalActions(s).filter(a => a.type === 'activateMana' && a.cardId === nyk.id);
  assert.deepEqual(opts.map(a => a.choice), ['G'], 'only colors you have devotion to');
  K.act(s, opts[0]);
  assert.equal(s.players[0].pool.G, 6);
  assert.equal(nyk.tapped, true);
  assert.equal(s.stack.length, 0, 'mana abilities do not use the stack');
  const cav = K.add(s, 0, 'Cavalier of Thorns', 'hand');
  K.act(s, { type: 'cast', cardId: cav.id });
  assert.equal(s.players[0].pool.G, 1);
});

test('Mono-Green Nissa (parked Level 3 deck): every card of its list is fully implemented', () => {
  const list = require('../server/engine/data/level3-decks.js').find(d => d.name === 'Mono-Green Nissa').list;
  const names = [...new Set(list.split('\n').map(l => l.trim().match(/^\d+\s+(.+?)(\s+\([A-Z0-9]+\).*)?$/)).filter(Boolean).map(m => m[1]))];
  const missing = names.filter(n => G.unimplementedText(n));
  assert.deepEqual(missing, []);
});
