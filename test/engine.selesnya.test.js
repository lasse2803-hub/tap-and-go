/**
 * M2 — Selesnya Midrange: one rules scenario per card (exact oracle behavior), plus the engine
 * machinery they need (anthems — "creatures you control get +1/+1", effects a permanent has on
 * itself while a condition holds, monstrosity, "if an opponent causes you to discard this card",
 * power/toughness equal to the number of creatures you control).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const G = require('../server/engine/game');
const db = require('../server/engine/cardDb');
const K = require('../server/engine/testkit');

const life = (s, p) => s.players[p].life;
const perm = (c) => ({ kind: 'perm', id: c.id });
const player = (p) => ({ kind: 'player', player: p });
const card = (c) => ({ kind: 'card', id: c.id });
const spell = (s, i = s.stack.length - 1) => ({ kind: 'spell', id: s.stack[i].sid });
const resolveTop = (s) => { K.pass(s); K.pass(s); };
const activations = (s, c) => G.legalActions(s).filter(a => a.type === 'activate' && a.cardId === c.id);
const named = (s, name) => s.battlefield.filter(c => c.name === name);
const casts = (s, c) => G.legalActions(s).filter(a => a.type === 'cast' && a.cardId === c.id);
const landPlays = (s) => G.legalActions(s).filter(a => a.type === 'playLand');
const pt = (s, c) => [G.powerOf(s, c), G.toughOf(s, c)];
const gw = (s, p, g = 1, w = 1) => { K.lands(s, p, 'Forest', g); K.lands(s, p, 'Plains', w); };
/** What player p's Lightning Strike could target if p had priority now (p needs two Mountains). */
const strikeTargets = (s, p) => {
  const strike = K.add(s, p, 'Lightning Strike', 'hand');
  const saved = [s.pending, s.priority];
  s.pending = { player: p, kind: 'priority' }; s.priority = p;
  const ids = casts(s, strike).map(a => (a.targets[0].kind === 'player' ? `p${a.targets[0].player}` : a.targets[0].id));
  [s.pending, s.priority] = saved;
  s.players[p].hand.splice(s.players[p].hand.indexOf(strike), 1);
  s.players[p].cardCount -= 1;
  return ids;
};

test('Voice of Resurgence: an opponent casts a spell during your turn, or it dies → an Elemental whose P/T = creatures you control', () => {
  const s = K.setup();
  const voice = K.add(s, 0, 'Voice of Resurgence');
  K.lands(s, 1, 'Mountain', 4);
  K.pass(s);
  K.act(s, { type: 'cast', cardId: K.add(s, 1, 'Lightning Strike', 'hand').id, targets: [player(0)] });
  assert.equal(s.stack.length, 2, 'triggers on the opponent casting during your turn');
  resolveTop(s);
  const [el] = named(s, 'Elemental');
  assert.ok(el && el.controller === 0);
  assert.deepEqual(G.colorsOf(el), ['G', 'W']);
  assert.ok(G.baseChar(el).subtypes.includes('Elemental'));
  assert.deepEqual(pt(s, el), [2, 2], 'Voice + the token');
  K.add(s, 0, 'T Bear');
  K.add(s, 1, 'T Bear');
  assert.deepEqual(pt(s, el), [3, 3], "your creatures only, counted continuously");
  resolveTop(s);
  assert.equal(life(s, 0), 17);

  // Your own spells don't count; nor do the opponent's on their own turn.
  K.lands(s, 0, 'Forest', 1);
  K.act(s, { type: 'cast', cardId: K.add(s, 0, 'T Flash Bear', 'hand').id });
  assert.equal(s.stack.length, 1, 'your own spell');
  resolveTop(s);
  K.skipTo(s, x => x.turn === 4 && x.step === 'main1');
  K.act(s, { type: 'cast', cardId: K.add(s, 1, 'Lightning Strike', 'hand').id, targets: [perm(voice)] });
  assert.equal(s.stack.length, 1, "not during the opponent's turn");
  resolveTop(s);
  // … but it died: another Elemental.
  assert.equal(K.where(s, voice), 'graveyard');
  assert.equal(s.stack.length, 1, 'dies trigger');
  resolveTop(s);
  assert.equal(named(s, 'Elemental').length, 2);
  assert.deepEqual(pt(s, named(s, 'Elemental')[1]), [4, 4], 'two Elementals, T Bear, T Flash Bear');
});

test('Fleecemane Lion: {3}{G}{W}: monstrosity 1; while monstrous it has hexproof and indestructible', () => {
  const s = K.setup();
  gw(s, 0, 4, 2);
  K.lands(s, 1, 'Mountain', 2);
  const lion = K.add(s, 0, 'Fleecemane Lion');
  assert.ok(strikeTargets(s, 1).includes(lion.id), 'no hexproof yet');
  assert.ok(!G.isIndestructible(s, lion));
  const [mon] = activations(s, lion);
  assert.equal(mon.ability, 'monstrosity');
  K.act(s, mon);
  resolveTop(s);
  assert.equal(lion.counters['+1/+1'], 1);
  assert.deepEqual(pt(s, lion), [4, 4]);
  assert.ok(lion.monstrous);
  assert.ok(G.hasKw(lion, 'hexproof') && G.isIndestructible(s, lion));
  assert.ok(!strikeTargets(s, 1).includes(lion.id), "the opponent can't target it");
  // Already monstrous: activating again does nothing.
  K.lands(s, 0, 'Forest', 5);
  K.act(s, activations(s, lion)[0]);
  resolveTop(s);
  assert.equal(lion.counters['+1/+1'], 1, 'no second counter');
  K.skipTo(s, x => x.turn === 4 && x.step === 'main1');
  assert.ok(G.hasKw(lion, 'hexproof'), 'monstrous for good, not until end of turn');

  // Indestructible: survives a wrath.
  K.lands(s, 1, 'Swamp', 4);
  K.act(s, { type: 'cast', cardId: K.add(s, 1, 'Damnation', 'hand').id });
  resolveTop(s);
  assert.equal(K.where(s, lion), 'battlefield');

  // A new object isn't monstrous.
  s.battlefield.splice(s.battlefield.indexOf(lion), 1);
  G.enterBattlefield(s, lion, 0);
  assert.ok(!lion.monstrous && !G.hasKw(lion, 'hexproof'));
  assert.deepEqual(pt(s, lion), [3, 3]);
});

test("Loxodon Smiter: can't be countered; discarded by an opponent's spell → onto the battlefield instead", () => {
  const s = K.setup();
  gw(s, 0, 2, 1);
  K.lands(s, 1, 'Island', 2);
  const smiter = K.add(s, 0, 'Loxodon Smiter', 'hand');
  K.act(s, { type: 'cast', cardId: smiter.id });
  K.pass(s);
  K.act(s, { type: 'cast', cardId: K.add(s, 1, 'Counterspell', 'hand').id, targets: [spell(s)] });
  resolveTop(s);
  assert.equal(K.where(s, smiter), 'stack', "Counterspell did nothing");
  resolveTop(s);
  assert.equal(K.where(s, smiter), 'battlefield');
  assert.deepEqual(pt(s, smiter), [4, 4]);

  // The opponent's Thoughtseize: it enters the battlefield under its owner's control.
  const t = K.setup({ active: 1 });
  K.lands(t, 1, 'Swamp', 1);
  const sm2 = K.add(t, 0, 'Loxodon Smiter', 'hand');
  K.act(t, { type: 'cast', cardId: K.add(t, 1, 'Thoughtseize', 'hand').id, targets: [player(0)] });
  resolveTop(t);
  K.act(t, { type: 'chooseCards', cardIds: [sm2.id] });
  assert.equal(K.where(t, sm2), 'battlefield');
  assert.equal(sm2.controller, 0);
  assert.deepEqual([life(t, 0), life(t, 1)], [20, 18]);

  // Your own discard effect, or discarding to hand size: the graveyard.
  const u = K.setup();
  K.lands(u, 0, 'Swamp', 1);
  const sm3 = K.add(u, 0, 'Loxodon Smiter', 'hand');
  K.act(u, { type: 'cast', cardId: K.add(u, 0, 'Thoughtseize', 'hand').id, targets: [player(0)] });
  resolveTop(u);
  K.act(u, { type: 'chooseCards', cardIds: [sm3.id] });
  assert.equal(K.where(u, sm3), 'graveyard');

  const v = K.setup();
  const sm4 = K.add(v, 0, 'Loxodon Smiter', 'hand');
  for (let i = 0; i < 7; i++) K.add(v, 0, 'T Bear', 'hand');
  K.skipTo(v, x => x.pending.kind === 'discard');
  K.act(v, { type: 'discard', cardIds: [sm4.id] });
  assert.equal(K.where(v, sm4), 'graveyard');
});

test('Burrowguard Mentor: trample; power and toughness = the number of creatures you control', () => {
  const s = K.setup();
  const bm = K.add(s, 0, 'Burrowguard Mentor');
  assert.ok(G.hasKw(bm, 'trample'));
  assert.deepEqual(pt(s, bm), [1, 1], 'itself');
  K.add(s, 0, 'T Bear');
  K.add(s, 1, 'T Bear');
  K.add(s, 0, 'Forest');
  assert.deepEqual(pt(s, bm), [2, 2], "creatures only, yours only");
  const t = K.setup();
  const bm2 = K.add(t, 0, 'Burrowguard Mentor', 'hand');
  gw(t, 0, 1, 1);
  K.act(t, { type: 'cast', cardId: bm2.id });
  resolveTop(t);
  assert.equal(K.where(t, bm2), 'battlefield', 'not a 0/0 on the battlefield');
});

test('Selfless Spirit: flying; sacrifice it: creatures you control gain indestructible until end of turn', () => {
  const s = K.setup({ active: 1 });
  const spirit = K.add(s, 0, 'Selfless Spirit');
  const bear = K.add(s, 0, 'T Bear');
  const land = K.add(s, 0, 'Forest');
  const theirs = K.add(s, 1, 'T Bear');
  assert.ok(G.hasKw(spirit, 'flying'));
  K.lands(s, 1, 'Swamp', 4);
  K.act(s, { type: 'cast', cardId: K.add(s, 1, 'Damnation', 'hand').id });
  K.pass(s);
  const [sac] = activations(s, spirit);
  K.act(s, sac);
  assert.equal(K.where(s, spirit), 'graveyard', 'sacrificed as the cost');
  resolveTop(s);
  assert.ok(G.isIndestructible(s, bear));
  assert.ok(!G.hasKw(land, 'indestructible'), 'creatures only');
  resolveTop(s);
  assert.equal(K.where(s, bear), 'battlefield');
  assert.equal(K.where(s, theirs), 'graveyard', "not the opponent's");
  K.skipTo(s, x => x.turn === 4);
  assert.ok(!G.isIndestructible(s, bear), 'until end of turn');
});

test('Advent of the Wurm: an instant that creates a 5/5 green Wurm with trample', () => {
  const s = K.setup({ active: 1 });
  gw(s, 0, 3, 1);
  K.pass(s);
  K.act(s, { type: 'cast', cardId: K.add(s, 0, 'Advent of the Wurm', 'hand').id });
  resolveTop(s);
  const [w] = named(s, 'Wurm');
  assert.ok(w && w.controller === 0);
  assert.deepEqual(pt(s, w), [5, 5]);
  assert.ok(G.hasKw(w, 'trample'));
  assert.deepEqual(G.colorsOf(w), ['G']);
});

test('Selesnya Charm: +2/+2 and trample / exile a creature with power 5+ / a 2/2 vigilant Knight', () => {
  const s = K.setup();
  gw(s, 0, 2, 2);
  const mine = K.add(s, 0, 'T Bear');
  const big = K.add(s, 1, 'T Trampler');
  const small = K.add(s, 1, 'T Bear');
  const ch = K.add(s, 0, 'Selesnya Charm', 'hand');
  const by = (m) => casts(s, ch).filter(a => a.modes[0] === m);
  assert.deepEqual(by(0).map(a => a.targets[0].id).sort(), [mine.id, big.id, small.id].sort());
  assert.deepEqual(by(1).map(a => a.targets[0].id), [big.id], 'power 5 or greater only');
  assert.deepEqual(by(2).map(a => a.targets), [[]]);
  K.act(s, { type: 'cast', cardId: ch.id, targets: [perm(mine)], modes: [0] });
  resolveTop(s);
  assert.deepEqual(pt(s, mine), [4, 4]);
  assert.ok(G.hasKw(mine, 'trample'));
  // The pumped bear isn't 5 yet; pumped again it is.
  const ch2 = K.add(s, 0, 'Selesnya Charm', 'hand');
  assert.ok(!casts(s, ch2).some(a => a.modes[0] === 1 && a.targets[0].id === mine.id));
  K.act(s, { type: 'cast', cardId: ch2.id, targets: [perm(big)], modes: [1] });
  resolveTop(s);
  assert.equal(K.where(s, big), 'exile');
  K.skipTo(s, x => x.turn === 4);
  assert.deepEqual(pt(s, mine), [2, 2], 'until end of turn');
  assert.ok(!G.hasKw(mine, 'trample'));

  const t = K.setup();
  gw(t, 0);
  K.act(t, { type: 'cast', cardId: K.add(t, 0, 'Selesnya Charm', 'hand').id, targets: [], modes: [2] });
  resolveTop(t);
  const [kn] = named(t, 'Knight');
  assert.ok(kn && kn.controller === 0);
  assert.deepEqual(pt(t, kn), [2, 2]);
  assert.ok(G.hasKw(kn, 'vigilance'));
  assert.deepEqual(G.colorsOf(kn), ['W']);

  // Exile: the target must still have power 5+ on resolution.
  const u = K.setup();
  gw(u, 0, 2, 2);
  const b2 = K.add(u, 1, 'T Trampler');
  K.act(u, { type: 'cast', cardId: K.add(u, 0, 'Selesnya Charm', 'hand').id, targets: [perm(b2)], modes: [1] });
  b2.mods.push({ until: 'eot', power: -1 });
  resolveTop(u);
  assert.equal(K.where(u, b2), 'battlefield', 'power 4 now: an illegal target');
});

test('Heroic Intervention: permanents you control gain hexproof and indestructible until end of turn', () => {
  const s = K.setup({ active: 1 });
  K.lands(s, 0, 'Forest', 2);
  const bear = K.add(s, 0, 'T Bear');
  const theirs = K.add(s, 1, 'T Bear');
  K.lands(s, 1, 'Swamp', 4);
  K.lands(s, 1, 'Mountain', 2);
  K.act(s, { type: 'cast', cardId: K.add(s, 1, 'Damnation', 'hand').id });
  K.pass(s);
  K.act(s, { type: 'cast', cardId: K.add(s, 0, 'Heroic Intervention', 'hand').id });
  resolveTop(s);
  const forest = s.battlefield.find(c => c.name === 'Forest' && c.controller === 0);
  assert.ok(G.hasKw(forest, 'hexproof') && G.isIndestructible(s, forest), 'every permanent you control');
  assert.ok(!G.hasKw(theirs, 'hexproof'));
  resolveTop(s);
  assert.equal(K.where(s, bear), 'battlefield');
  assert.equal(K.where(s, theirs), 'graveyard');
  const ids = strikeTargets(s, 1);
  assert.ok(!ids.includes(bear.id) && ids.includes('p0'), "the opponent can't target them (you still can be)");
  K.skipTo(s, x => x.turn === 5);
  assert.ok(!G.hasKw(bear, 'hexproof') && !G.isIndestructible(s, bear));
});

test('Anthem of Champions: creatures you control get +1/+1 — also later ones, only while it stays', () => {
  const s = K.setup();
  gw(s, 0, 2, 1);
  K.lands(s, 1, 'Island', 2);
  const bear = K.add(s, 0, 'T Bear');
  const theirs = K.add(s, 1, 'T Bear');
  const anthem = K.add(s, 0, 'Anthem of Champions', 'hand');
  K.act(s, { type: 'cast', cardId: anthem.id });
  resolveTop(s);
  assert.deepEqual(pt(s, bear), [3, 3]);
  assert.deepEqual(pt(s, theirs), [2, 2], "not the opponent's");
  K.act(s, { type: 'cast', cardId: K.add(s, 0, 'T Flash Bear', 'hand').id });
  resolveTop(s);
  const fb = named(s, 'T Flash Bear')[0];
  assert.deepEqual(pt(s, fb), [3, 3], 'a creature that enters later');
  K.skipTo(s, x => x.turn === 4);
  assert.deepEqual(pt(s, bear), [3, 3], 'not until end of turn');
  K.act(s, { type: 'cast', cardId: K.add(s, 1, 'Cyclonic Rift', 'hand').id, targets: [perm(anthem)] });
  resolveTop(s);
  assert.equal(K.where(s, anthem), 'hand');
  assert.deepEqual(pt(s, bear), [2, 2], 'gone with it');
  // Two Anthems stack.
  const t = K.setup();
  gw(t, 0, 2, 2);
  const b2 = K.add(t, 0, 'T Bear');
  for (let i = 0; i < 2; i++) { K.act(t, { type: 'cast', cardId: K.add(t, 0, 'Anthem of Champions', 'hand').id }); resolveTop(t); }
  assert.deepEqual(pt(t, b2), [4, 4]);
});

test('Ajani, Adversary of Tyrants: +1 counters on up to two creatures; −2 reanimate MV ≤ 2; −7 emblem with three lifelink Cats', () => {
  const s = K.setup();
  const ajani = K.add(s, 0, 'Ajani, Adversary of Tyrants');
  const a = K.add(s, 0, 'T Bear');
  const b = K.add(s, 1, 'T Bear');
  const plus = activations(s, ajani).filter(x => x.ability === 'counters');
  assert.equal(plus.length, 4, 'up to two target creatures (any), unordered');
  K.act(s, plus.find(x => x.targets.every(Boolean)));
  resolveTop(s);
  assert.equal(ajani.counters.loyalty, 5);
  assert.deepEqual([a.counters['+1/+1'], b.counters['+1/+1']], [1, 1]);

  // −2: a creature card with mana value 2 or less from YOUR graveyard.
  const t = K.setup();
  const aj2 = K.add(t, 0, 'Ajani, Adversary of Tyrants');
  const lion = K.add(t, 0, 'Fleecemane Lion', 'graveyard');
  const smiter = K.add(t, 0, 'Loxodon Smiter', 'graveyard');
  const theirs = K.add(t, 1, 'Voice of Resurgence', 'graveyard');
  const anthem = K.add(t, 0, 'Anthem of Champions', 'graveyard');
  const minus = activations(t, aj2).filter(x => x.ability === 'raise');
  assert.deepEqual(minus.map(x => x.targets[0].id), [lion.id], 'not MV 3, not the opponent\'s, not a noncreature');
  void smiter; void theirs; void anthem;
  K.act(t, minus[0]);
  resolveTop(t);
  assert.equal(K.where(t, lion), 'battlefield');
  assert.equal(lion.controller, 0);
  assert.equal(aj2.counters.loyalty, 2);
  assert.deepEqual(minus[0].targets, [card(lion)]);

  // −7: at the beginning of your end step, three 1/1 white Cats with lifelink.
  const u = K.setup();
  const aj3 = K.add(u, 0, 'Ajani, Adversary of Tyrants', 'battlefield', { counters: { loyalty: 7 } });
  K.act(u, activations(u, aj3).find(x => x.ability === 'ultimate'));
  resolveTop(u);
  assert.deepEqual(u.players[0].emblems, ['Ajani, Adversary of Tyrants#emblemCats']);
  assert.equal(K.where(u, aj3), 'graveyard');
  K.skipTo(u, x => x.step === 'end');
  resolveTop(u);
  const cats = named(u, 'Cat');
  assert.equal(cats.length, 3);
  assert.ok(cats.every(c => c.controller === 0 && G.hasKw(c, 'lifelink') && pt(u, c).join() === '1,1' && G.colorsOf(c).join() === 'W'));
  K.skipTo(u, x => x.turn === 4 && x.step === 'end');
  assert.equal(u.stack.length, 0, "not at the opponent's end step");
  K.skipTo(u, x => x.turn === 5 && x.step === 'end');
  assert.equal(u.stack.length, 1, 'every one of your end steps');
});

test('Temple Garden: pay 2 life or it enters tapped; {G} or {W}; Forest Plains', () => {
  const s = K.setup();
  const tg = K.add(s, 0, 'Temple Garden', 'hand');
  const plays = landPlays(s).filter(a => a.cardId === tg.id);
  assert.deepEqual(plays.map(a => !!a.payLife), [false, true]);
  K.act(s, plays[1]);
  assert.deepEqual([tg.tapped, life(s, 0)], [false, 18]);
  assert.deepEqual(G.manaUnits(s, tg), [['G', 'W']]);
  assert.deepEqual(db.char('Temple Garden').subtypes.slice().sort(), ['Forest', 'Plains']);
  const t = K.setup();
  const tg2 = K.add(t, 0, 'Temple Garden', 'hand');
  K.act(t, { type: 'playLand', cardId: tg2.id });
  assert.deepEqual([tg2.tapped, life(t, 0)], [true, 20]);
});

test('Sunpetal Grove: enters tapped unless you control a Forest or a Plains', () => {
  const play = (mine, theirs = []) => {
    const s = K.setup();
    for (const n of mine) K.add(s, 0, n);
    for (const n of theirs) K.add(s, 1, n);
    const sg = K.add(s, 0, 'Sunpetal Grove', 'hand');
    K.act(s, { type: 'playLand', cardId: sg.id });
    assert.deepEqual(G.manaUnits(s, sg), [['G', 'W']]);
    return sg.tapped;
  };
  assert.equal(play([]), true);
  assert.equal(play(['Forest']), false);
  assert.equal(play(['Plains']), false);
  assert.equal(play(['Temple Garden']), false, 'a Forest Plains counts');
  assert.equal(play(['Island']), true);
  assert.equal(play(['Sunpetal Grove']), true, 'not a Forest or Plains itself');
  assert.equal(play([], ['Forest', 'Plains']), true, "the opponent's lands don't count");
});

test('Razorverge Thicket: enters tapped unless you control two or fewer other lands', () => {
  const play = (n) => {
    const s = K.setup();
    K.lands(s, 0, 'Forest', n);
    K.lands(s, 1, 'Forest', 4);
    const rt = K.add(s, 0, 'Razorverge Thicket', 'hand');
    K.act(s, { type: 'playLand', cardId: rt.id });
    assert.deepEqual(G.manaUnits(s, rt), [['G', 'W']]);
    return rt.tapped;
  };
  assert.deepEqual([0, 1, 2, 3, 4].map(play), [false, false, false, true, true]);
});

test('Gavony Township: {T}: {C}; {2}{G}{W}, {T}: a +1/+1 counter on each creature you control', () => {
  const s = K.setup({ active: 1 });
  const gav = K.add(s, 0, 'Gavony Township');
  assert.deepEqual(G.manaUnits(s, gav), [['C']]);
  const bear = K.add(s, 0, 'T Bear');
  const fb = K.add(s, 0, 'T Flash Bear');
  const theirs = K.add(s, 1, 'T Bear');
  gw(s, 0, 2, 1);
  K.pass(s);
  assert.deepEqual(activations(s, gav), [], "it can't tap for its own cost: three other lands aren't enough");
  K.lands(s, 0, 'Plains', 1);
  const [grow] = activations(s, gav);
  K.act(s, grow);
  assert.ok(gav.tapped);
  resolveTop(s);
  assert.deepEqual([bear.counters['+1/+1'], fb.counters['+1/+1'], theirs.counters['+1/+1']], [1, 1, undefined]);
  assert.deepEqual(pt(s, bear), [3, 3]);
});

test('Selesnya Midrange: every card in the deck is fully implemented', () => {
  const missing = db.getDeck('Selesnya Midrange (Star Wars)').cards.filter(c => G.unimplementedText(c.name)).map(c => c.name);
  assert.deepEqual(missing, []);
});
