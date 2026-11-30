/**
 * M2 — Green Power: one rules scenario per card (exact oracle behavior), plus the engine
 * machinery they need (attack/block restrictions, "can't be blocked by", pack tactics,
 * combat damage prevention + "doesn't untap", {X} in activated abilities, emblems with a
 * triggered ability, per-target legality on resolution, library bottom).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const G = require('../server/engine/game');
const db = require('../server/engine/cardDb');
const K = require('../server/engine/testkit');

db._registerTestCard({ name: 'T Undying', type_line: 'Creature — Test', mana_cost: '{1}', cmc: 1, power: '2', toughness: '2', keywords: ['Undying'] });

const life = (s, p) => s.players[p].life;
const perm = (c) => ({ kind: 'perm', id: c.id });
const resolveTop = (s) => { K.pass(s); K.pass(s); };
const activations = (s, c) => G.legalActions(s).filter(a => a.type === 'activate' && a.cardId === c.id);
const named = (s, name) => s.battlefield.filter(c => c.name === name);
const eligible = (s) => G.eligibleAttackers(s).map(c => c.id);
/** Put cards on top of p's library, first argument on top. */
const stackLibrary = (s, p, cards) => {
  const lib = s.players[p].library;
  for (const c of cards.slice().reverse()) { lib.splice(lib.indexOf(c), 1); lib.unshift(c); }
};

test("Steel Leaf Champion: can't be blocked by creatures with power 2 or less", () => {
  const s = K.setup({ step: 'beginCombat' });
  const champ = K.add(s, 0, 'Steel Leaf Champion');
  const bear = K.add(s, 1, 'T Bear'); // power 2
  assert.equal(G.canBlock(bear, champ, s), false);
  K.passUntil(s, x => x.pending.kind === 'attackers');
  K.act(s, { type: 'declareAttackers', attackers: [{ id: champ.id, target: 'player' }] });
  K.passUntil(s, x => x.pending.kind === 'blockers' || x.step === 'endCombat');
  assert.notEqual(s.pending.kind, 'blockers', 'no legal block: no blockers decision');
  assert.equal(life(s, 1), 15);

  const t = K.setup({ step: 'beginCombat' });
  const c2 = K.add(t, 0, 'Steel Leaf Champion');
  const bear2 = K.add(t, 1, 'T Bear');
  const big = K.add(t, 1, 'T Menace'); // power 3
  K.passUntil(t, x => x.pending.kind === 'attackers');
  K.act(t, { type: 'declareAttackers', attackers: [{ id: c2.id, target: 'player' }] });
  K.passUntil(t, x => x.pending.kind === 'blockers');
  assert.throws(() => K.act(t, { type: 'declareBlockers', blocks: [{ blocker: bear2.id, attacker: c2.id }] }), /cannot block/);
  K.act(t, { type: 'declareBlockers', blocks: [{ blocker: big.id, attacker: c2.id }] });
  K.passUntil(t, x => x.step === 'endCombat');
  assert.equal(K.where(t, big), 'graveyard', 'a power-3 creature may block it');

  const u = K.setup({ step: 'beginCombat' });
  const c3 = K.add(u, 0, 'Steel Leaf Champion');
  const pumped = K.add(u, 1, 'T Bear', 'battlefield', { counters: { '+1/+1': 1 } }); // 3/3 now
  assert.equal(G.canBlock(pumped, c3, u), true, 'power is checked as it is now, not as printed');
});

test("Lovestruck Beast: can't attack without a 1/1; Heart's Desire makes one, then the Beast is cast from exile", () => {
  const s = K.setup();
  K.lands(s, 0, 'Forest', 4);
  const beast = K.add(s, 0, 'Lovestruck Beast', 'hand');
  const adv = G.legalActions(s).find(a => a.cardId === beast.id && a.face === 'adventure');
  assert.ok(adv, "Heart's Desire castable for {G}");
  K.act(s, adv);
  resolveTop(s);
  const human = named(s, 'Human')[0];
  assert.ok(human && human.token);
  assert.equal(G.powerOf(s, human), 1);
  assert.deepEqual(G.colorsOf(human), ['W']);
  assert.equal(K.where(s, beast), 'exile');
  assert.ok(beast.onAdventure);
  K.act(s, { type: 'cast', cardId: beast.id, targets: [] });
  resolveTop(s);
  assert.equal(K.where(s, beast), 'battlefield', 'cast from exile for {2}{G}');

  const t = K.setup({ step: 'beginCombat' });
  const b = K.add(t, 0, 'Lovestruck Beast');
  assert.ok(!eligible(t).includes(b.id), 'no 1/1: it cannot attack');
  const grown = K.add(t, 0, 'T Deathtoucher', 'battlefield', { counters: { '+1/+1': 1 } }); // 2/2
  assert.ok(!eligible(t).includes(b.id), 'a 2/2 is not a 1/1');
  const tall = K.add(t, 0, 'T Reach'); // 1/3
  assert.ok(!eligible(t).includes(b.id), 'a 1/3 is not a 1/1');
  t.battlefield.splice(t.battlefield.indexOf(tall), 1);
  grown.counters = {};
  assert.ok(eligible(t).includes(b.id), 'with a 1/1 it can attack');
  const opp = K.setup({ step: 'beginCombat' });
  const b2 = K.add(opp, 0, 'Lovestruck Beast');
  K.add(opp, 1, 'T Deathtoucher');
  assert.ok(!eligible(opp).includes(b2.id), "the opponent's 1/1 doesn't count");
});

test('Werewolf Pack Leader: pack tactics draws only with total attacking power 6+; {3}{G} makes it base 5/3 trample', () => {
  const s = K.setup({ step: 'beginCombat' });
  const wolf = K.add(s, 0, 'Werewolf Pack Leader'); // 3/3
  const mate = K.add(s, 0, 'T Menace');             // 3/3
  const hand = s.players[0].hand.length;
  K.passUntil(s, x => x.pending.kind === 'attackers');
  K.act(s, { type: 'declareAttackers', attackers: [wolf.id, mate.id].map(id => ({ id, target: 'player' })) });
  assert.equal(s.stack.length, 1, 'pack tactics triggered (3 + 3 = 6)');
  resolveTop(s);
  assert.equal(s.players[0].hand.length, hand + 1);

  const t = K.setup({ step: 'beginCombat' });
  const w2 = K.add(t, 0, 'Werewolf Pack Leader');
  const bear = K.add(t, 0, 'T Bear');
  K.add(t, 0, 'T Trampler'); // stays home
  K.passUntil(t, x => x.pending.kind === 'attackers');
  K.act(t, { type: 'declareAttackers', attackers: [w2.id, bear.id].map(id => ({ id, target: 'player' })) });
  assert.equal(t.stack.length + t.triggerQueue.length, 0, 'only the creatures that attacked count (3 + 2 = 5 < 6)');

  const u = K.setup();
  K.lands(u, 0, 'Forest', 4);
  const w3 = K.add(u, 0, 'Werewolf Pack Leader', 'battlefield', { counters: { '+1/+1': 1 } });
  const act = activations(u, w3);
  assert.equal(act.length, 1);
  K.act(u, act[0]);
  resolveTop(u);
  assert.equal(G.powerOf(u, w3), 6, 'base 5 + counter');
  assert.equal(G.toughOf(u, w3), 4, 'base 3 + counter');
  assert.ok(G.hasKw(w3, 'trample'));
  K.skipTo(u, x => x.turn === 4);
  assert.equal(G.powerOf(u, w3), 4, 'until end of turn');
  assert.equal(G.hasKw(w3, 'trample'), false);
});

test('Rhonas the Indomitable: attacks/blocks only beside another power-4 creature; {2}{G} gives +2/+0 and trample', () => {
  const s = K.setup({ step: 'beginCombat' });
  const rhonas = K.add(s, 0, 'Rhonas the Indomitable');
  assert.ok(G.hasKw(rhonas, 'deathtouch') && G.isIndestructible(s, rhonas));
  assert.ok(!eligible(s).includes(rhonas.id), 'alone it cannot attack');
  K.add(s, 1, 'T Trampler');
  assert.ok(!eligible(s).includes(rhonas.id), "the opponent's power-5 creature doesn't count");
  K.add(s, 0, 'T Trampler');
  assert.ok(eligible(s).includes(rhonas.id), 'with another power-4+ creature it can');

  const t = K.setup({ step: 'beginCombat' });
  const atk = K.add(t, 0, 'T Bear');
  const r2 = K.add(t, 1, 'Rhonas the Indomitable');
  assert.ok(!G.eligibleBlockers(t).some(c => c.id === r2.id), 'cannot block alone');
  K.add(t, 1, 'T Trampler');
  K.passUntil(t, x => x.pending.kind === 'attackers');
  K.act(t, { type: 'declareAttackers', attackers: [{ id: atk.id, target: 'player' }] });
  K.passUntil(t, x => x.pending.kind === 'blockers');
  K.act(t, { type: 'declareBlockers', blocks: [{ blocker: r2.id, attacker: atk.id }] });
  K.passUntil(t, x => x.step === 'endCombat');
  assert.equal(K.where(t, atk), 'graveyard');

  const u = K.setup();
  K.lands(u, 0, 'Forest', 3);
  const r3 = K.add(u, 0, 'Rhonas the Indomitable');
  const bear = K.add(u, 0, 'T Bear');
  const acts = activations(u, r3);
  assert.ok(acts.length > 0);
  assert.ok(acts.every(a => a.targets[0].id !== r3.id), '"another target creature"');
  K.act(u, acts.find(a => a.targets[0].id === bear.id));
  resolveTop(u);
  assert.equal(G.powerOf(u, bear), 4);
  assert.equal(G.toughOf(u, bear), 2);
  assert.ok(G.hasKw(bear, 'trample'));
  assert.ok(eligible(u).includes(r3.id), 'the pumped Bear (power 4) enables Rhonas');
});

test('Primal Might: +X/+X then fights up to one creature; no fight if your creature is gone', () => {
  const s = K.setup();
  K.lands(s, 0, 'Forest', 3);
  const bear = K.add(s, 0, 'T Bear');
  const foe = K.add(s, 1, 'T Menace'); // 3/3
  const pm = K.add(s, 0, 'Primal Might', 'hand');
  const listed = G.legalActions(s).find(a => a.cardId === pm.id);
  assert.equal(listed.x, 2, 'X listed at the maximum ({X}{G} with three Forests)');
  K.act(s, { type: 'cast', cardId: pm.id, targets: [perm(bear), perm(foe)], x: 2 });
  resolveTop(s);
  assert.equal(G.powerOf(s, bear), 4);
  assert.equal(K.where(s, foe), 'graveyard', '4 damage kills the 3/3');
  assert.equal(bear.damage, 3, 'and the Bear took 3 back');
  assert.equal(K.where(s, bear), 'battlefield');

  const t = K.setup();
  K.lands(t, 0, 'Forest', 1);
  const b2 = K.add(t, 0, 'T Bear');
  const pm2 = K.add(t, 0, 'Primal Might', 'hand');
  K.act(t, { type: 'cast', cardId: pm2.id, targets: [perm(b2), null], x: 0 });
  resolveTop(t);
  assert.equal(G.powerOf(t, b2), 2, 'X = 0, no fight target: fine');

  const u = K.setup();
  K.lands(u, 0, 'Forest', 3);
  K.lands(u, 1, 'Swamp', 2);
  const b3 = K.add(u, 0, 'T Undying', 'battlefield', { oid: 99 });
  const foe3 = K.add(u, 1, 'T Wall'); // 0/5
  const pm3 = K.add(u, 0, 'Primal Might', 'hand');
  K.act(u, { type: 'cast', cardId: pm3.id, targets: [perm(b3), perm(foe3)], x: 2 });
  K.pass(u);
  const grasp = K.add(u, 1, 'Infernal Grasp', 'hand');
  K.act(u, { type: 'cast', cardId: grasp.id, targets: [perm(b3)] });
  resolveTop(u); // Grasp kills it …
  resolveTop(u); // … undying returns it: a NEW object, no longer the spell's target (400.7)
  assert.equal(K.where(u, b3), 'battlefield');
  resolveTop(u); // Primal Might: the Wall is still a legal target, so it resolves — but does nothing
  assert.equal(G.powerOf(u, b3), 3, 'the returned creature is not pumped');
  assert.equal(foe3.damage, 0, 'no fight without your creature');
  assert.equal(K.where(u, pm3), 'graveyard');
});

test('Collected Company: top six → up to two creatures with mana value 3 or less onto the battlefield, rest to the bottom', () => {
  const s = K.setup();
  K.lands(s, 0, 'Forest', 4);
  const top = ['Ripjaw Raptor', 'Forest', 'Llanowar Elves', 'Steel Leaf Champion', 'Tangle', 'Werewolf Pack Leader']
    .map(n => K.add(s, 0, n, 'library'));
  const seventh = s.players[0].library[0];
  stackLibrary(s, 0, top);
  const coco = K.add(s, 0, 'Collected Company', 'hand');
  K.act(s, { type: 'cast', cardId: coco.id, targets: [] });
  resolveTop(s);
  assert.equal(s.pending.kind, 'chooseCards');
  assert.deepEqual(s.pending.options.slice().sort(), [top[2].id, top[3].id, top[5].id].sort(), 'Ripjaw Raptor (MV 4) is not an option');
  assert.equal(s.pending.max, 2);
  K.act(s, { type: 'chooseCards', cardIds: [top[3].id, top[5].id] });
  assert.equal(K.where(s, top[3]), 'battlefield');
  assert.equal(K.where(s, top[5]), 'battlefield');
  const lib = s.players[0].library;
  assert.equal(lib[0], seventh, 'the seventh card is now on top');
  assert.deepEqual(lib.slice(-4).map(c => c.id), [top[0], top[1], top[2], top[4]].map(c => c.id), 'the rest went to the bottom');
  assert.equal(K.where(s, coco), 'graveyard');

  const t = K.setup();
  K.lands(t, 0, 'Forest', 4);
  const coco2 = K.add(t, 0, 'Collected Company', 'hand');
  const before = t.players[0].library.slice(0, 6).map(c => c.id);
  K.act(t, { type: 'cast', cardId: coco2.id, targets: [] });
  resolveTop(t);
  assert.equal(t.pending.kind, 'priority', 'no creature among them: no choice');
  assert.deepEqual(t.players[0].library.slice(-6).map(c => c.id), before);
});

test('Garruk, Unleashed: +1 pump, −2 Beast (+1 loyalty if behind on creatures), −7 emblem searches at your end step', () => {
  const s = K.setup();
  const g = K.add(s, 0, 'Garruk, Unleashed'); // loyalty 4
  const bear = K.add(s, 0, 'T Bear');
  K.act(s, activations(s, g).find(a => a.ability === 'pump' && a.targets[0] && a.targets[0].id === bear.id));
  assert.equal(g.counters.loyalty, 5);
  resolveTop(s);
  assert.equal(G.powerOf(s, bear), 5);
  assert.equal(G.toughOf(s, bear), 5);
  assert.ok(G.hasKw(bear, 'trample'));

  const t = K.setup();
  const g2 = K.add(t, 0, 'Garruk, Unleashed');
  K.add(t, 1, 'T Bear'); K.add(t, 1, 'T Bear');
  K.act(t, activations(t, g2).find(a => a.ability === 'beast'));
  resolveTop(t);
  assert.equal(named(t, 'Beast').length, 1);
  assert.equal(G.powerOf(t, named(t, 'Beast')[0]), 3);
  assert.equal(g2.counters.loyalty, 3, '4 − 2, +1 because the opponent has 2 creatures to our 1');

  const u = K.setup();
  const g3 = K.add(u, 0, 'Garruk, Unleashed');
  K.add(u, 1, 'T Bear');
  K.act(u, activations(u, g3).find(a => a.ability === 'beast'));
  resolveTop(u);
  assert.equal(g3.counters.loyalty, 2, 'equal creature counts: no extra loyalty');

  // Garruk himself doesn't have the emblem's ability.
  const w = K.setup();
  K.add(w, 0, 'Garruk, Unleashed');
  K.add(w, 0, 'Steel Leaf Champion', 'library');
  K.skipTo(w, x => x.turn === 4 || x.pending.kind === 'choice');
  assert.equal(w.turn, 4, 'no search at your end step without the emblem');

  const v = K.setup();
  const g4 = K.add(v, 0, 'Garruk, Unleashed', 'battlefield', { counters: { loyalty: 7 } });
  const champ = K.add(v, 0, 'Steel Leaf Champion', 'library');
  K.act(v, activations(v, g4).find(a => a.ability === 'ultimate'));
  resolveTop(v);
  assert.equal(K.where(v, g4), 'graveyard', 'Garruk at 0 loyalty');
  assert.deepEqual(v.players[0].emblems, ['Garruk, Unleashed#emblemSearch']);
  K.skipTo(v, x => x.pending.kind === 'choice');
  assert.equal(v.step, 'end');
  assert.equal(v.active, 0);
  K.act(v, { type: 'choose', option: 'search' });
  assert.deepEqual(v.pending.options, [champ.id], 'only creature cards');
  K.act(v, { type: 'chooseCards', cardIds: [champ.id] });
  assert.equal(K.where(v, champ), 'battlefield');
  K.skipTo(v, x => x.turn === 5 || x.pending.kind === 'choice');
  assert.equal(v.turn, 5, "no trigger at the opponent's end step");
  const elves = K.add(v, 0, 'Llanowar Elves', 'library');
  K.skipTo(v, x => x.pending.kind === 'choice');
  K.act(v, { type: 'choose', option: 'decline' });
  assert.equal(v.pending.kind, 'priority', 'it is a "may"');
  assert.equal(K.where(v, elves), 'library');
});

test("Tangle: prevents all combat damage this turn; attackers don't untap in their controller's next untap step", () => {
  const s = K.setup({ step: 'beginCombat' });
  const atk = K.add(s, 0, 'T Trampler');
  const fresh = K.add(s, 0, 'T Bear'); // attacks next turn
  const land = K.add(s, 0, 'Forest', 'battlefield', { tapped: true });
  K.lands(s, 1, 'Forest', 2);
  const tangle = K.add(s, 1, 'Tangle', 'hand');
  K.passUntil(s, x => x.pending.kind === 'attackers');
  K.act(s, { type: 'declareAttackers', attackers: [{ id: atk.id, target: 'player' }] });
  K.pass(s);
  K.act(s, { type: 'cast', cardId: tangle.id, targets: [] });
  resolveTop(s);
  K.passUntil(s, x => x.step === 'endCombat');
  assert.equal(life(s, 1), 20, 'combat damage prevented');
  K.skipTo(s, x => x.turn === 5 && x.step === 'main1');
  assert.equal(atk.tapped, true, "it didn't untap");
  assert.equal(land.tapped, false, 'other permanents untap normally');
  K.passUntil(s, x => x.pending.kind === 'attackers');
  K.act(s, { type: 'declareAttackers', attackers: [{ id: fresh.id, target: 'player' }] });
  K.passUntil(s, x => x.step === 'endCombat');
  assert.equal(life(s, 1), 18, 'the prevention lasted only that turn');
  K.skipTo(s, x => x.turn === 7 && x.step === 'main1');
  assert.equal(atk.tapped, false, 'only the NEXT untap step');

  // Stomp ("Damage can't be prevented this turn") beats Tangle.
  const t = K.setup({ step: 'beginCombat' });
  const atk2 = K.add(t, 0, 'T Trampler');
  K.lands(t, 0, 'Mountain', 2);
  K.lands(t, 1, 'Forest', 2);
  const giant = K.add(t, 0, 'Bonecrusher Giant', 'hand');
  const tangle2 = K.add(t, 1, 'Tangle', 'hand');
  K.act(t, { type: 'cast', cardId: giant.id, face: 'adventure', targets: [{ kind: 'player', player: 1 }] });
  resolveTop(t);
  K.passUntil(t, x => x.pending.kind === 'attackers');
  K.act(t, { type: 'declareAttackers', attackers: [{ id: atk2.id, target: 'player' }] });
  K.pass(t);
  K.act(t, { type: 'cast', cardId: tangle2.id, targets: [] });
  resolveTop(t);
  K.passUntil(t, x => x.step === 'endCombat');
  assert.equal(life(t, 1), 20 - 2 - 5, 'Stomp 2 + combat 5: damage could not be prevented');
});

test("Lair of the Hydra: enters tapped with 2+ other lands; {X}{G} makes it an X/X Hydra until end of turn, X can't be 0", () => {
  const a = K.setup();
  K.lands(a, 0, 'Forest', 2);
  const lair = K.add(a, 0, 'Lair of the Hydra', 'hand');
  K.act(a, { type: 'playLand', cardId: lair.id });
  assert.equal(lair.tapped, true);
  const b = K.setup();
  K.lands(b, 0, 'Forest', 1);
  const lair2 = K.add(b, 0, 'Lair of the Hydra', 'hand');
  K.act(b, { type: 'playLand', cardId: lair2.id });
  assert.equal(lair2.tapped, false);

  const s = K.setup();
  K.lands(s, 0, 'Forest', 3);
  const l = K.add(s, 0, 'Lair of the Hydra');
  const acts = activations(s, l);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].x, 3, 'listed at the maximum X (four mana sources incl. itself)');
  assert.throws(() => K.act(s, { ...acts[0], x: 0 }), /invalid X/);
  K.act(s, { ...acts[0], x: 2 });
  assert.equal(l.tapped, false, 'paid with the Forests');
  assert.equal(s.battlefield.filter(c => c.name === 'Forest' && c.tapped).length, 3, '{X}{G} with X = 2 costs three mana');
  resolveTop(s);
  assert.ok(G.isType(l, 'Creature', s) && G.isType(l, 'Land', s));
  assert.equal(G.powerOf(s, l), 2);
  assert.equal(G.toughOf(s, l), 2);
  assert.deepEqual(G.colorsOf(l), ['G']);
  K.skipTo(s, x => x.turn === 4);
  assert.equal(G.isType(l, 'Creature', s), false, 'until end of turn');
});

test('Green Power: every card in the deck is fully implemented', () => {
  const missing = db.getDeck('Green Power').cards.filter(c => G.unimplementedText(c.name)).map(c => c.name);
  assert.deepEqual(missing, []);
});
