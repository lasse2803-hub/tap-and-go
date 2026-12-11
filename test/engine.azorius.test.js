/**
 * M2 — Azorius Control: one rules scenario per card (exact oracle behavior), plus the engine
 * machinery they need ("draw" events, emblems with static abilities, casting-timing
 * restrictions on opponents, sorceries with flash, delayed "untap up to two lands", putting a
 * permanent into its library Nth from the top, "choose one or more" spells, Map tokens +
 * explore, shock lands, pain lands in the payment solver).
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
const spellOf = (s, card) => s.stack.find(i => i.card && i.card.id === card.id);
const targetSpell = (s, card) => ({ kind: 'spell', id: spellOf(s, card).sid });
const casts = (s, card) => G.legalActions(s).filter(a => a.type === 'cast' && a.cardId === card.id);
const inLibrary = (s, p, names) => {
  const cards = names.map(n => K.add(s, p, n, 'library'));
  const lib = s.players[p].library;
  for (const c of cards.slice().reverse()) { lib.splice(lib.indexOf(c), 1); lib.unshift(c); }
  return cards;
};

test('Teferi, Hero of Dominaria: +1 draws and untaps up to two lands at the next end step; −3 tucks third from the top; −8 emblem exiles on each draw', () => {
  const s = K.setup();
  const tef = K.add(s, 0, 'Teferi, Hero of Dominaria');
  const mine = K.lands(s, 0, 'Plains', 3);
  for (const l of mine) l.tapped = true;
  const theirs = K.add(s, 1, 'Island', 'battlefield', { tapped: true });
  const hand = s.players[0].hand.length;
  K.act(s, activations(s, tef).find(a => a.ability === 'plus'));
  resolveTop(s);
  assert.equal(tef.counters.loyalty, 5);
  assert.equal(s.players[0].hand.length, hand + 1, 'draws a card');
  assert.equal(s.stack.length, 0, 'nothing untaps before the end step');
  K.skipTo(s, x => x.step === 'end');
  assert.equal(s.stack.length, 1, 'the delayed trigger at the beginning of the end step');
  resolveTop(s);
  assert.equal(s.pending.kind, 'chooseCards');
  assert.deepEqual(s.pending.options.slice().sort(), [...mine, theirs].map(c => c.id).sort(), 'any tapped lands (not targeted)');
  assert.equal(s.pending.max, 2);
  K.act(s, { type: 'chooseCards', cardIds: [mine[0].id, mine[1].id] });
  assert.deepEqual(mine.map(l => l.tapped), [false, false, true], 'up to two');

  // −3: a nonland permanent into its owner's library third from the top; lands can't be chosen.
  const t = K.setup();
  const tef2 = K.add(t, 0, 'Teferi, Hero of Dominaria');
  const bear = K.add(t, 1, 'T Bear');
  const land = K.add(t, 1, 'Island');
  const tucks = activations(t, tef2).filter(a => a.ability === 'tuck');
  assert.ok(tucks.some(a => a.targets[0].id === bear.id));
  assert.ok(!tucks.some(a => a.targets[0].id === land.id), 'nonland only');
  K.act(t, tucks.find(a => a.targets[0].id === bear.id));
  resolveTop(t);
  assert.equal(t.players[1].library.indexOf(bear), 2, 'third from the top');
  assert.equal(tef2.counters.loyalty, 1);

  // −8: emblem — "Whenever you draw a card, exile target permanent an opponent controls."
  const u = K.setup();
  const tef3 = K.add(u, 0, 'Teferi, Hero of Dominaria', 'battlefield', { counters: { loyalty: 8 } });
  const victims = [K.add(u, 1, 'T Bear'), K.add(u, 1, 'T Wall')];
  K.act(u, activations(u, tef3).find(a => a.ability === 'ultimate'));
  resolveTop(u);
  assert.equal(K.where(u, tef3), 'graveyard', '0 loyalty');
  assert.deepEqual(u.players[0].emblems, ['Teferi, Hero of Dominaria#emblemExile']);
  K.lands(u, 0, 'Swamp', 2);
  K.lands(u, 1, 'Island', 1);
  const nw = K.add(u, 0, "Night's Whisper", 'hand');
  K.act(u, { type: 'cast', cardId: nw.id, targets: [] });
  K.pass(u);
  const consider = K.add(u, 1, 'Consider', 'hand');
  K.act(u, { type: 'cast', cardId: consider.id, targets: [] }); // the opponent draws: no trigger
  resolveTop(u);
  K.act(u, { type: 'surveil', top: u.pending.cards, graveyard: [] });
  assert.equal(u.triggerQueue.length + u.stack.length, 1, "only Night's Whisper on the stack");
  resolveTop(u); // you draw two → two triggers
  for (const v of victims) {
    assert.equal(u.pending.kind, 'triggerTargets');
    const opts = G.legalActions(u);
    assert.ok(opts.every(a => u.battlefield.find(c => c.id === a.targets[0].id).controller === 1), 'a permanent an opponent controls');
    K.act(u, opts.find(a => a.targets[0].id === v.id));
  }
  resolveTop(u);
  resolveTop(u);
  assert.deepEqual(victims.map(v => K.where(u, v)), ['exile', 'exile']);
});

test("Teferi, Time Raveler: opponents cast only at sorcery speed; +1 sorceries with flash until your next turn; −3 bounces up to one and draws", () => {
  const s = K.setup();
  K.add(s, 0, 'Teferi, Time Raveler');
  K.lands(s, 0, 'Forest', 1);
  K.lands(s, 1, 'Island', 2);
  K.lands(s, 1, 'Forest', 1);
  const cs = K.add(s, 1, 'Counterspell', 'hand');
  const flash = K.add(s, 1, 'T Flash Bear', 'hand');
  const bear = K.add(s, 0, 'T Bear', 'hand');
  K.act(s, { type: 'cast', cardId: bear.id });
  K.pass(s);
  assert.equal(s.pending.player, 1);
  assert.deepEqual(casts(s, cs), [], 'no instants while Teferi is out');
  assert.deepEqual(casts(s, flash), [], 'no flash either');
  assert.throws(() => K.act(s, { type: 'cast', cardId: cs.id, targets: [targetSpell(s, bear)] }), /cannot cast/);
  K.pass(s);
  K.skipTo(s, x => x.turn === 4 && x.step === 'main1');
  assert.equal(casts(s, flash).length, 1, 'at sorcery speed in their own main phase');

  // Teferi doesn't restrict its controller.
  const t = K.setup({ active: 1 });
  K.add(t, 0, 'Teferi, Time Raveler');
  K.lands(t, 0, 'Island', 2);
  K.lands(t, 1, 'Forest', 1);
  const cs2 = K.add(t, 0, 'Counterspell', 'hand');
  const b2 = K.add(t, 1, 'T Bear', 'hand');
  K.act(t, { type: 'cast', cardId: b2.id });
  K.pass(t);
  assert.equal(casts(t, cs2).length, 1);

  // +1: until your next turn, you may cast sorceries as though they had flash.
  const u = K.setup();
  const tef = K.add(u, 0, 'Teferi, Time Raveler');
  K.lands(u, 0, 'Swamp', 2);
  const nw = K.add(u, 0, "Night's Whisper", 'hand');
  K.act(u, activations(u, tef).find(a => a.ability === 'plus'));
  resolveTop(u);
  assert.equal(tef.counters.loyalty, 5);
  K.skipTo(u, x => x.turn === 4 && x.step === 'upkeep' && x.pending.player === 0);
  assert.equal(casts(u, nw).length, 1, "in the opponent's upkeep");
  K.skipTo(u, x => x.turn === 5 && x.step === 'upkeep' && x.pending.player === 0);
  assert.deepEqual(casts(u, nw), [], 'over at your next turn');
  const v = K.setup();
  K.lands(v, 0, 'Swamp', 2);
  K.add(v, 0, "Night's Whisper", 'hand');
  K.pass(v);
  assert.equal(G.legalActions(v).filter(a => a.type === 'cast').length, 0, 'without the +1: sorcery timing only');

  // −3: up to one target artifact, creature, or enchantment to its owner's hand; draw a card.
  const w = K.setup();
  const tef2 = K.add(w, 0, 'Teferi, Time Raveler');
  const wBear = K.add(w, 1, 'T Bear');
  const omen = K.add(w, 1, 'Omen of the Sea');
  const land = K.add(w, 1, 'Island');
  const bounces = activations(w, tef2).filter(a => a.ability === 'bounce');
  const ids = bounces.map(a => a.targets[0] && a.targets[0].id);
  assert.ok(ids.includes(wBear.id) && ids.includes(omen.id) && ids.includes(null));
  assert.ok(!ids.includes(land.id), 'not a land');
  const hand = w.players[0].hand.length;
  K.act(w, bounces.find(a => a.targets[0] && a.targets[0].id === wBear.id));
  resolveTop(w);
  assert.equal(K.where(w, wBear), 'hand');
  assert.equal(w.players[0].hand.length, hand + 1, 'draws');
  assert.equal(tef2.counters.loyalty, 1);
  const x = K.setup();
  const tef3 = K.add(x, 0, 'Teferi, Time Raveler');
  const handX = x.players[0].hand.length;
  K.act(x, activations(x, tef3).find(a => a.ability === 'bounce' && !a.targets[0]));
  resolveTop(x);
  assert.equal(x.players[0].hand.length, handX + 1, 'no target: still draws');
});

test("Elspeth, Sun's Champion: +1 three Soldiers; −3 destroys creatures with power 4+; −7 emblem +2/+2 and flying", () => {
  const s = K.setup();
  const el = K.add(s, 0, "Elspeth, Sun's Champion");
  K.act(s, activations(s, el).find(a => a.ability === 'soldiers'));
  resolveTop(s);
  const soldiers = named(s, 'Soldier');
  assert.equal(soldiers.length, 3);
  assert.ok(soldiers.every(c => c.controller === 0 && G.powerOf(s, c) === 1 && G.toughOf(s, c) === 1));
  assert.deepEqual(soldiers[0].token.colors, ['W']);
  assert.equal(el.counters.loyalty, 5);

  const t = K.setup();
  const el2 = K.add(t, 0, "Elspeth, Sun's Champion");
  const big = K.add(t, 1, 'T Trampler');
  const bear = K.add(t, 1, 'T Bear');
  const pumped = K.add(t, 0, 'T Bear', 'battlefield', { counters: { '+1/+1': 2 } });
  K.act(t, activations(t, el2).find(a => a.ability === 'wipe'));
  resolveTop(t);
  assert.equal(K.where(t, big), 'graveyard');
  assert.equal(K.where(t, pumped), 'graveyard', 'power 4, any controller');
  assert.equal(K.where(t, bear), 'battlefield');

  const u = K.setup();
  const el3 = K.add(u, 0, "Elspeth, Sun's Champion", 'battlefield', { counters: { loyalty: 7 } });
  const mine = K.add(u, 0, 'T Bear');
  const theirs = K.add(u, 1, 'T Bear');
  K.act(u, activations(u, el3).find(a => a.ability === 'ultimate'));
  resolveTop(u);
  assert.equal(G.powerOf(u, mine), 4);
  assert.equal(G.toughOf(u, mine), 4);
  assert.ok(G.hasKw(mine, 'flying'));
  assert.equal(G.powerOf(u, theirs), 2, "the opponent's creatures don't");
  assert.ok(!G.hasKw(theirs, 'flying'));
  K.lands(u, 0, 'Forest', 1);
  const later = K.add(u, 0, 'T Bear', 'hand');
  K.act(u, { type: 'cast', cardId: later.id });
  resolveTop(u);
  assert.equal(G.powerOf(u, later), 4, 'also creatures that enter later');
  const cc = K.add(u, 0, 'Celestial Colonnade');
  K.lands(u, 0, 'Plains', 3);
  K.lands(u, 0, 'Island', 2);
  K.act(u, activations(u, cc).find(a => a.ability === 'animate'));
  resolveTop(u);
  assert.equal(G.powerOf(u, cc), 6, 'a land that becomes a creature later gets it too (4/4 + 2/+2)');
  K.skipTo(u, x => x.turn === 5);
  assert.equal(G.powerOf(u, mine), 4, 'forever');
});

test('Absorb: counters target spell and gains 3 life', () => {
  const s = K.setup();
  K.lands(s, 0, 'Forest', 1);
  K.lands(s, 1, 'Island', 2);
  K.lands(s, 1, 'Plains', 1);
  const bear = K.add(s, 0, 'T Bear', 'hand');
  K.act(s, { type: 'cast', cardId: bear.id });
  K.pass(s);
  const ab = K.add(s, 1, 'Absorb', 'hand');
  K.act(s, { type: 'cast', cardId: ab.id, targets: [targetSpell(s, bear)] });
  resolveTop(s);
  assert.equal(K.where(s, bear), 'graveyard');
  assert.equal(life(s, 1), 23);
});

test("Dovin's Veto: counters only noncreature spells and can't be countered", () => {
  const s = K.setup();
  K.lands(s, 0, 'Forest', 1);
  K.lands(s, 0, 'Mountain', 2);
  K.lands(s, 0, 'Island', 2);
  K.lands(s, 1, 'Plains', 1);
  K.lands(s, 1, 'Island', 1);
  const bear = K.add(s, 0, 'T Flash Bear', 'hand');
  K.act(s, { type: 'cast', cardId: bear.id });
  const strike = K.add(s, 0, 'Lightning Strike', 'hand');
  K.act(s, { type: 'cast', cardId: strike.id, targets: [{ kind: 'player', player: 1 }] });
  K.pass(s);
  const veto = K.add(s, 1, "Dovin's Veto", 'hand');
  const offered = casts(s, veto).map(a => a.targets[0].id);
  assert.deepEqual(offered, [spellOf(s, strike).sid], 'not the creature spell');
  K.act(s, casts(s, veto)[0]);
  K.pass(s); // back to P0, who tries to counter the Veto
  const cs = K.add(s, 0, 'Counterspell', 'hand');
  K.act(s, { type: 'cast', cardId: cs.id, targets: [targetSpell(s, veto)] });
  resolveTop(s);
  assert.ok(spellOf(s, veto), "can't be countered");
  resolveTop(s);
  assert.equal(K.where(s, strike), 'graveyard');
  assert.equal(life(s, 1), 20);
  resolveTop(s);
  assert.equal(K.where(s, bear), 'battlefield');
});

test("Supreme Verdict: destroys all creatures, can't be countered, sorcery speed", () => {
  const s = K.setup();
  K.lands(s, 0, 'Plains', 2);
  K.lands(s, 0, 'Island', 2);
  K.lands(s, 1, 'Island', 2);
  const mine = K.add(s, 0, 'T Bear');
  const theirs = K.add(s, 1, 'T Trampler');
  const tough = K.add(s, 1, 'T Indestructible');
  const sv = K.add(s, 0, 'Supreme Verdict', 'hand');
  K.act(s, { type: 'cast', cardId: sv.id, targets: [] });
  K.pass(s);
  const cs = K.add(s, 1, 'Counterspell', 'hand');
  K.act(s, { type: 'cast', cardId: cs.id, targets: [targetSpell(s, sv)] });
  resolveTop(s);
  assert.ok(spellOf(s, sv), "can't be countered");
  resolveTop(s);
  assert.equal(K.where(s, mine), 'graveyard');
  assert.equal(K.where(s, theirs), 'graveyard');
  assert.equal(K.where(s, tough), 'battlefield', 'indestructible');

  const t = K.setup({ active: 1 });
  K.lands(t, 0, 'Plains', 2);
  K.lands(t, 0, 'Island', 2);
  const sv2 = K.add(t, 0, 'Supreme Verdict', 'hand');
  K.pass(t);
  assert.deepEqual(casts(t, sv2), [], "not on the opponent's turn");
});

test('Farewell: choose one or more modes; exiles exactly the chosen kinds', () => {
  const board = () => {
    const s = K.setup();
    K.lands(s, 0, 'Plains', 6);
    const f = K.add(s, 0, 'Farewell', 'hand');
    const items = {
      bear: K.add(s, 1, 'T Bear'),
      omen: K.add(s, 1, 'Omen of the Sea'),
      elixir: K.add(s, 0, 'Elixir of Immortality'),
      land: K.add(s, 1, 'Island'),
      dead: K.add(s, 1, 'Lightning Strike', 'graveyard'),
      mineDead: K.add(s, 0, 'Consider', 'graveyard'),
    };
    return { s, f, items };
  };
  const { s, f } = board();
  const modeSets = casts(s, f).map(a => JSON.stringify(a.modes));
  assert.equal(modeSets.length, 15, 'every non-empty set of the four modes');
  assert.throws(() => K.act(s, { type: 'cast', cardId: f.id, targets: [], modes: [] }), /modes/);
  assert.throws(() => K.act(s, { type: 'cast', cardId: f.id, targets: [], modes: [3, 1] }), /modes/);
  assert.throws(() => K.act(s, { type: 'cast', cardId: f.id, targets: [], modes: [4] }), /modes/);
  assert.throws(() => K.act(s, { type: 'cast', cardId: f.id, targets: [] }), /modes/);

  const one = board();
  K.act(one.s, { type: 'cast', cardId: one.f.id, targets: [], modes: [1, 3] });
  resolveTop(one.s);
  const w = (c) => K.where(one.s, c);
  assert.equal(w(one.items.bear), 'exile');
  assert.equal(w(one.items.omen), 'battlefield');
  assert.equal(w(one.items.elixir), 'battlefield');
  assert.equal(w(one.items.dead), 'exile');
  assert.equal(w(one.items.mineDead), 'exile', 'all graveyards');
  assert.equal(w(one.f), 'graveyard', 'Farewell itself goes to the graveyard after resolving');

  const two = board();
  K.act(two.s, { type: 'cast', cardId: two.f.id, targets: [], modes: [0, 2] });
  resolveTop(two.s);
  const w2 = (c) => K.where(two.s, c);
  assert.deepEqual([w2(two.items.bear), w2(two.items.omen), w2(two.items.elixir), w2(two.items.land), w2(two.items.dead)],
    ['battlefield', 'exile', 'exile', 'battlefield', 'graveyard']);
});

test('Omen of the Sea: flash; enters → scry 2 then draw; {2}{U}, sacrifice: scry 2', () => {
  const s = K.setup({ active: 1 });
  K.lands(s, 0, 'Island', 5);
  const [a, b, c] = inLibrary(s, 0, ['Counterspell', 'Consider', 'Absorb']);
  const omen = K.add(s, 0, 'Omen of the Sea', 'hand');
  K.pass(s);
  assert.equal(casts(s, omen).length, 1, "flash: on the opponent's turn");
  K.act(s, casts(s, omen)[0]);
  resolveTop(s); // the Omen resolves; its trigger goes on the stack
  resolveTop(s);
  assert.equal(s.pending.kind, 'scry');
  assert.deepEqual(s.pending.cards, [a.id, b.id]);
  K.act(s, { type: 'scry', top: [b.id], bottom: [a.id] });
  assert.equal(K.where(s, b), 'hand', 'then draws');
  assert.equal(s.players[0].library[0], c);
  assert.equal(s.players[0].library[s.players[0].library.length - 1], a);
  K.pass(s); // the active player passes: priority to Omen's controller
  const sac = G.legalActions(s).find(x => x.type === 'activate' && x.cardId === omen.id);
  assert.ok(sac);
  K.act(s, sac);
  assert.equal(K.where(s, omen), 'graveyard', 'sacrificed as a cost');
  resolveTop(s);
  assert.equal(s.pending.kind, 'scry');
  assert.equal(s.pending.cards.length, 2);
});

test('Get Lost: destroys a creature, enchantment, or planeswalker; its controller gets two Maps that make a creature explore', () => {
  const s = K.setup();
  K.lands(s, 0, 'Plains', 2);
  const bear = K.add(s, 1, 'T Bear');
  const omen = K.add(s, 1, 'Omen of the Sea');
  const pw = K.add(s, 1, 'Teferi, Time Raveler');
  const land = K.add(s, 1, 'Island');
  const gl = K.add(s, 0, 'Get Lost', 'hand');
  const ids = casts(s, gl).map(a => a.targets[0].id);
  assert.ok([bear, omen, pw].every(c => ids.includes(c.id)));
  assert.ok(!ids.includes(land.id));
  K.act(s, { type: 'cast', cardId: gl.id, targets: [perm(bear)] });
  resolveTop(s);
  assert.equal(K.where(s, bear), 'graveyard');
  const maps = named(s, 'Map');
  assert.equal(maps.length, 2);
  assert.ok(maps.every(m => m.controller === 1 && G.isType(m, 'Artifact', s)));

  // Indestructible survives, but its controller still gets the Maps.
  const t = K.setup();
  K.lands(t, 0, 'Plains', 2);
  const ind = K.add(t, 1, 'T Indestructible');
  const gl2 = K.add(t, 0, 'Get Lost', 'hand');
  K.act(t, { type: 'cast', cardId: gl2.id, targets: [perm(ind)] });
  resolveTop(t);
  assert.equal(K.where(t, ind), 'battlefield');
  assert.equal(named(t, 'Map').length, 2);

  // Map: {1}, {T}, sacrifice: target creature you control explores. Sorcery speed.
  const u = K.setup();
  K.lands(u, 0, 'Plains', 4);
  const explorer = K.add(u, 0, 'T Bear');
  K.add(u, 1, 'T Bear');
  const [landTop] = inLibrary(u, 0, ['Plains']);
  K.act(u, { type: 'cast', cardId: K.add(u, 0, 'Get Lost', 'hand').id, targets: [perm(explorer)] });
  resolveTop(u);
  assert.equal(K.where(u, explorer), 'graveyard');
  const pal = K.add(u, 0, 'T Wall');
  const [map1, map2] = named(u, 'Map');
  const acts = activations(u, map1);
  assert.deepEqual(acts.map(a => a.targets[0].id), [pal.id], 'a creature you control');
  K.act(u, acts[0]);
  assert.equal(K.where(u, map1), 'nowhere', 'sacrificed token ceases to exist');
  resolveTop(u);
  assert.equal(K.where(u, landTop), 'hand', 'a land is put into your hand');
  assert.equal(pal.counters['+1/+1'] || 0, 0);
  const [spell] = inLibrary(u, 0, ['Counterspell']);
  K.act(u, activations(u, map2)[0]);
  resolveTop(u);
  assert.equal(pal.counters['+1/+1'], 1, 'nonland: +1/+1 counter');
  assert.equal(u.pending.kind, 'choice');
  K.act(u, { type: 'choose', option: 'graveyard' });
  assert.equal(K.where(u, spell), 'graveyard');

  const v = K.setup();
  K.lands(v, 0, 'Plains', 3);
  K.add(v, 0, 'T Bear');
  K.act(v, { type: 'cast', cardId: K.add(v, 0, 'Get Lost', 'hand').id, targets: [perm(K.add(v, 0, 'T Wall'))] });
  resolveTop(v);
  const vMap = named(v, 'Map')[0];
  assert.equal(activations(v, vMap).length, 1);
  K.passUntil(v, x => x.step === 'beginCombat');
  assert.deepEqual(activations(v, vMap), [], 'only as a sorcery');
});

test('Elixir of Immortality: {2}, {T}: gain 5 life, shuffle it and your graveyard into your library', () => {
  const s = K.setup();
  K.lands(s, 0, 'Plains', 2);
  const elixir = K.add(s, 0, 'Elixir of Immortality');
  const gy = [K.add(s, 0, 'Consider', 'graveyard'), K.add(s, 0, 'Absorb', 'graveyard')];
  const theirs = K.add(s, 1, 'Counterspell', 'graveyard');
  const libBefore = s.players[0].library.length;
  K.act(s, activations(s, elixir)[0]);
  assert.ok(elixir.tapped);
  resolveTop(s);
  assert.equal(life(s, 0), 25);
  assert.equal(K.where(s, elixir), 'library');
  assert.ok(gy.every(c => K.where(s, c) === 'library'));
  assert.equal(K.where(s, theirs), 'graveyard', 'only your graveyard');
  assert.equal(s.players[0].library.length, libBefore + 3);
  assert.equal(s.players[0].graveyard.length, 0);
});

test('Hallowed Fountain: pay 2 life or it enters tapped', () => {
  const s = K.setup();
  const hf = K.add(s, 0, 'Hallowed Fountain', 'hand');
  const plays = G.legalActions(s).filter(a => a.type === 'playLand' && a.cardId === hf.id);
  assert.deepEqual(plays.map(a => !!a.payLife), [false, true]);
  K.act(s, plays[1]);
  assert.equal(hf.tapped, false);
  assert.equal(life(s, 0), 18);
  const t = K.setup();
  const hf2 = K.add(t, 0, 'Hallowed Fountain', 'hand');
  K.act(t, { type: 'playLand', cardId: hf2.id });
  assert.equal(hf2.tapped, true);
  assert.equal(life(t, 0), 20);
  const u = K.setup({ life: [1, 20] });
  const hf3 = K.add(u, 0, 'Hallowed Fountain', 'hand');
  assert.deepEqual(G.legalActions(u).filter(a => a.type === 'playLand' && a.cardId === hf3.id).map(a => !!a.payLife), [false], "can't pay 2 life with 1");
  assert.throws(() => K.act(u, { type: 'playLand', cardId: hf3.id, payLife: true }), /pay life/);
});

test('Glacial Fortress: enters tapped unless you control a Plains or an Island', () => {
  const play = (setupFn) => {
    const s = K.setup();
    setupFn(s);
    const gf = K.add(s, 0, 'Glacial Fortress', 'hand');
    K.act(s, { type: 'playLand', cardId: gf.id });
    return gf.tapped;
  };
  assert.equal(play(() => {}), true);
  assert.equal(play(s => K.add(s, 0, 'Forest')), true);
  assert.equal(play(s => K.add(s, 1, 'Island')), true, "the opponent's Island doesn't count");
  assert.equal(play(s => K.add(s, 0, 'Island')), false);
  assert.equal(play(s => K.add(s, 0, 'Plains')), false);
  assert.equal(play(s => K.add(s, 0, 'Hallowed Fountain')), false, 'Plains Island land type');
});

test('Deserted Beach: enters tapped unless you control two or more other lands', () => {
  const play = (n) => {
    const s = K.setup();
    K.lands(s, 0, 'Forest', n);
    K.lands(s, 1, 'Forest', 3);
    const db2 = K.add(s, 0, 'Deserted Beach', 'hand');
    K.act(s, { type: 'playLand', cardId: db2.id });
    return db2.tapped;
  };
  assert.equal(play(1), true);
  assert.equal(play(2), false);
});

test('Celestial Colonnade: enters tapped; {3}{W}{U}: 4/4 W/U Elemental with flying and vigilance until end of turn', () => {
  const s = K.setup();
  const cc = K.add(s, 0, 'Celestial Colonnade', 'hand');
  K.act(s, { type: 'playLand', cardId: cc.id });
  assert.equal(cc.tapped, true);
  cc.tapped = false;
  K.lands(s, 0, 'Plains', 3);
  K.lands(s, 0, 'Island', 2);
  const anim = activations(s, cc).find(a => a.ability === 'animate');
  K.act(s, anim);
  resolveTop(s);
  assert.ok(G.isType(cc, 'Creature', s) && G.isType(cc, 'Land', s));
  assert.equal(G.powerOf(s, cc), 4);
  assert.equal(G.toughOf(s, cc), 4);
  assert.ok(G.hasKw(cc, 'flying') && G.hasKw(cc, 'vigilance'));
  K.skipTo(s, x => x.turn === 4);
  assert.ok(!G.isType(cc, 'Creature', s), 'until end of turn');
});

test('Adarkar Wastes: {C} is painless; {W}/{U} for a colored symbol deals 1 damage to you', () => {
  const pay = (cost, extra) => {
    const s = K.setup();
    K.add(s, 0, 'Adarkar Wastes');
    for (const n of extra) K.add(s, 0, n);
    const c = K.add(s, 0, cost, 'hand');
    K.act(s, casts(s, c)[0]);
    return life(s, 0);
  };
  assert.equal(pay('Elixir of Immortality', []), 20, '{1}: colorless, no damage');
  assert.equal(pay('Consider', []), 19, '{U} from the Wastes hurts');
  assert.equal(pay('Omen of the Sea', ['Island']), 20, 'the Island makes {U}, the Wastes {C}');
  assert.equal(pay('Omen of the Sea', ['Plains']), 19, 'only the Wastes can make {U}');
  // A {C} symbol is paid with the painless {C}.
  const { parseCost, solvePayment } = require('../server/engine/mana');
  const wastes = { id: 'w', units: [['C', 'U', 'W']], pain: ['W', 'U'] };
  assert.deepEqual(solvePayment(parseCost('{C}'), [wastes]).pain, []);
  assert.deepEqual(solvePayment(parseCost('{W}'), [wastes]).pain, ['w']);
});

test('Azorius Control: every card in the deck is fully implemented', () => {
  const missing = db.getDeck('Azorius Control').cards.filter(c => G.unimplementedText(c.name)).map(c => c.name);
  assert.deepEqual(missing, []);
});
