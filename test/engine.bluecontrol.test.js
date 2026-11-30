/**
 * M2 — Blue Control: one rules scenario per card (exact oracle behavior), plus the engine
 * machinery they need (spells as targets, counter / "unless pays", "can't be countered",
 * casualty + spell copies with new targets, flashback, mana spent, surveil, cycling from
 * hand, cast triggers with mana value, "until your next turn" triggers, ward, casting
 * without paying during resolution).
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
const inLibrary = (s, p, names) => {
  const cards = names.map(n => K.add(s, p, n, 'library'));
  const lib = s.players[p].library;
  for (const c of cards.slice().reverse()) { lib.splice(lib.indexOf(c), 1); lib.unshift(c); }
  return cards;
};

test("Counterspell: counters target spell; Hullbreaker Horror can't be countered", () => {
  const s = K.setup();
  K.lands(s, 0, 'Forest', 1);
  K.lands(s, 1, 'Island', 2);
  const bear = K.add(s, 0, 'T Bear', 'hand');
  K.act(s, { type: 'cast', cardId: bear.id });
  K.pass(s);
  const cs = K.add(s, 1, 'Counterspell', 'hand');
  const offered = G.legalActions(s).filter(a => a.cardId === cs.id);
  assert.deepEqual(offered.map(a => a.targets), [[targetSpell(s, bear)]], 'the only spell on the stack');
  K.act(s, offered[0]);
  resolveTop(s);
  assert.equal(K.where(s, bear), 'graveyard', 'countered');
  assert.equal(s.stack.length, 0);
  assert.equal(K.where(s, cs), 'graveyard');

  const t = K.setup();
  K.lands(t, 0, 'Island', 7);
  K.lands(t, 1, 'Island', 2);
  const horror = K.add(t, 0, 'Hullbreaker Horror', 'hand');
  K.act(t, { type: 'cast', cardId: horror.id });
  K.pass(t);
  const cs2 = K.add(t, 1, 'Counterspell', 'hand');
  K.act(t, { type: 'cast', cardId: cs2.id, targets: [targetSpell(t, horror)] });
  resolveTop(t);
  assert.ok(spellOf(t, horror), "can't be countered: still on the stack");
  resolveTop(t);
  assert.equal(K.where(t, horror), 'battlefield');
});

test('Make Disappear: counter unless its controller pays {2}; casualty copies it', () => {
  const run = (forests, answer) => {
    const s = K.setup();
    K.lands(s, 0, 'Forest', forests);
    K.lands(s, 1, 'Island', 2);
    const bear = K.add(s, 0, 'T Bear', 'hand');
    K.act(s, { type: 'cast', cardId: bear.id });
    K.pass(s);
    const md = K.add(s, 1, 'Make Disappear', 'hand');
    K.act(s, { type: 'cast', cardId: md.id, targets: [targetSpell(s, bear)] });
    resolveTop(s);
    if (answer) {
      assert.equal(s.pending.kind, 'choice');
      assert.equal(s.pending.player, 0, "the spell's controller decides");
      K.act(s, { type: 'choose', option: answer });
    }
    return { s, bear };
  };
  const paid = run(3, 'pay');
  assert.ok(spellOf(paid.s, paid.bear), 'paid: not countered');
  assert.equal(paid.s.battlefield.filter(c => c.name === 'Forest' && c.tapped).length, 3);
  const declined = run(3, 'decline');
  assert.equal(K.where(declined.s, declined.bear), 'graveyard');
  const broke = run(1, null);
  assert.equal(K.where(broke.s, broke.bear), 'graveyard', "can't pay: countered without asking");

  // Casualty 1: sacrifice a creature with power 1+ → a copy that may get new targets.
  const s = K.setup();
  K.lands(s, 0, 'Forest', 3);
  K.lands(s, 1, 'Island', 2);
  const bear = K.add(s, 0, 'T Bear', 'hand');
  K.act(s, { type: 'cast', cardId: bear.id });
  K.pass(s);
  const fodder = K.add(s, 1, 'T Bear');
  K.add(s, 1, 'T Wall'); // power 0: not eligible
  const md = K.add(s, 1, 'Make Disappear', 'hand');
  const cas = G.legalActions(s).filter(a => a.cardId === md.id && a.casualty);
  assert.deepEqual(cas.map(a => a.casualty), [fodder.id], 'only a creature with power 1 or greater');
  K.act(s, cas[0]);
  assert.equal(K.where(s, fodder), 'graveyard', 'sacrificed as the spell is cast');
  assert.equal(s.stack.length, 3, 'Bear, Make Disappear, and the casualty trigger');
  resolveTop(s);
  assert.equal(s.pending.kind, 'choice', 'choose targets for the copy');
  K.act(s, { type: 'choose', option: s.pending.options[0] }); // keep: the Bear
  const copy = s.stack[s.stack.length - 1];
  assert.ok(copy.copy && copy.card.name === 'Make Disappear');
  resolveTop(s); // the copy: P0 pays {2}
  K.act(s, { type: 'choose', option: 'pay' });
  assert.equal(s.stack.includes(copy), false, 'a resolved copy ceases to exist');
  resolveTop(s); // the original: P0 has only one Forest left — countered
  assert.equal(K.where(s, bear), 'graveyard');
  assert.equal(K.where(s, md), 'graveyard');
});

test('Consider: surveil 1, then draw a card', () => {
  const s = K.setup();
  K.lands(s, 0, 'Island', 1);
  const [junk, next] = inLibrary(s, 0, ['Lightning Strike', 'Counterspell']);
  const c = K.add(s, 0, 'Consider', 'hand');
  K.act(s, { type: 'cast', cardId: c.id, targets: [] });
  resolveTop(s);
  assert.equal(s.pending.kind, 'surveil');
  assert.deepEqual(s.pending.cards, [junk.id]);
  K.act(s, { type: 'surveil', top: [], graveyard: [junk.id] });
  assert.equal(K.where(s, junk), 'graveyard');
  assert.equal(K.where(s, next), 'hand', 'then draws the next card');

  const t = K.setup();
  K.lands(t, 0, 'Island', 1);
  const [keep] = inLibrary(t, 0, ['Counterspell']);
  const c2 = K.add(t, 0, 'Consider', 'hand');
  K.act(t, { type: 'cast', cardId: c2.id, targets: [] });
  resolveTop(t);
  K.act(t, { type: 'surveil', top: [keep.id], graveyard: [] });
  assert.equal(K.where(t, keep), 'hand', 'kept on top, then drawn');
});

test('Memory Deluge: looks at as many cards as mana spent (incl. flashback and Thalia), two to hand, rest random bottom, flashback exiles', () => {
  const s = K.setup();
  K.lands(s, 0, 'Island', 7);
  const md = K.add(s, 0, 'Memory Deluge', 'hand');
  K.act(s, { type: 'cast', cardId: md.id, targets: [] });
  resolveTop(s);
  assert.equal(s.pending.kind, 'chooseCards');
  assert.equal(s.pending.options.length, 4, 'X = 4 mana spent');
  assert.equal(s.pending.min, 2);
  const looked = s.pending.options.slice();
  K.act(s, { type: 'chooseCards', cardIds: looked.slice(0, 2) });
  assert.equal(s.players[0].hand.length, 2);
  assert.deepEqual(s.players[0].library.slice(-2).map(c => c.id).sort(), looked.slice(2).sort(), 'the rest on the bottom');
  assert.equal(K.where(s, md), 'graveyard');

  K.skipTo(s, x => x.turn === 5 && x.step === 'main1');
  for (const c of s.battlefield) c.tapped = false;
  const fb = G.legalActions(s).find(a => a.cardId === md.id);
  assert.equal(fb.alt, 'flashback', 'castable from the graveyard with flashback');
  K.act(s, fb);
  resolveTop(s);
  assert.equal(s.pending.options.length, 7, 'X = 7 with flashback');
  K.act(s, { type: 'chooseCards', cardIds: s.pending.options.slice(0, 2) });
  assert.equal(K.where(s, md), 'exile', 'then exile it');

  const t = K.setup();
  K.lands(t, 0, 'Island', 5);
  K.add(t, 1, 'Thalia, Guardian of Thraben');
  const md2 = K.add(t, 0, 'Memory Deluge', 'hand');
  K.act(t, { type: 'cast', cardId: md2.id, targets: [] });
  resolveTop(t);
  assert.equal(t.pending.options.length, 5, 'Thalia: five mana spent');

  const u = K.setup();
  K.lands(u, 0, 'Island', 7);
  K.lands(u, 1, 'Island', 2);
  const md3 = K.add(u, 0, 'Memory Deluge', 'graveyard');
  K.act(u, G.legalActions(u).find(a => a.cardId === md3.id));
  K.pass(u);
  const cs = K.add(u, 1, 'Counterspell', 'hand');
  K.act(u, { type: 'cast', cardId: cs.id, targets: [targetSpell(u, md3)] });
  resolveTop(u);
  assert.equal(K.where(u, md3), 'exile', 'a countered flashback spell is exiled too');
});

test('Fading Hope: returns target creature to hand; scry 1 only if its mana value was 3 or less', () => {
  const s = K.setup();
  K.lands(s, 0, 'Island', 1);
  const bear = K.add(s, 1, 'T Bear');
  const fh = K.add(s, 0, 'Fading Hope', 'hand');
  K.act(s, { type: 'cast', cardId: fh.id, targets: [perm(bear)] });
  resolveTop(s);
  assert.equal(K.where(s, bear), 'hand');
  assert.equal(s.pending.kind, 'scry');
  K.act(s, { type: 'scry', top: s.pending.cards, bottom: [] });

  const t = K.setup();
  K.lands(t, 0, 'Island', 1);
  const raptor = K.add(t, 1, 'Ripjaw Raptor'); // mana value 4
  const fh2 = K.add(t, 0, 'Fading Hope', 'hand');
  K.act(t, { type: 'cast', cardId: fh2.id, targets: [perm(raptor)] });
  resolveTop(t);
  assert.equal(K.where(t, raptor), 'hand');
  assert.equal(t.pending.kind, 'priority', 'no scry');
});

test('Impulse: top four, one into your hand, the rest on the bottom', () => {
  const s = K.setup();
  K.lands(s, 0, 'Island', 2);
  const four = inLibrary(s, 0, ['Counterspell', 'Consider', 'Impulse', 'Fading Hope']);
  const fifth = s.players[0].library[4];
  const imp = K.add(s, 0, 'Impulse', 'hand');
  K.act(s, { type: 'cast', cardId: imp.id, targets: [] });
  resolveTop(s);
  assert.deepEqual(s.pending.options, four.map(c => c.id));
  assert.equal(s.pending.max, 1);
  K.act(s, { type: 'chooseCards', cardIds: [four[0].id] });
  assert.equal(K.where(s, four[0]), 'hand');
  assert.equal(s.players[0].library[0], fifth);
  assert.deepEqual(s.players[0].library.slice(-3).map(c => c.id), four.slice(1).map(c => c.id));
});

test('Shark Typhoon: noncreature spells make X/X flying Sharks; cycling {X}{1}{U} draws and makes an X/X Shark', () => {
  const s = K.setup();
  K.lands(s, 0, 'Island', 3);
  K.add(s, 0, 'Shark Typhoon');
  const con = K.add(s, 0, 'Consider', 'hand');
  K.act(s, { type: 'cast', cardId: con.id, targets: [] });
  assert.equal(s.stack.length, 2, 'cast trigger above the spell');
  resolveTop(s);
  const shark = named(s, 'Shark')[0];
  assert.ok(shark && G.hasKw(shark, 'flying'));
  assert.equal(G.powerOf(s, shark), 1, 'X = mana value of Consider');
  resolveTop(s);
  K.act(s, { type: 'surveil', top: s.pending.cards, graveyard: [] });
  const bear = K.add(s, 0, 'T Bear', 'hand');
  K.act(s, { type: 'cast', cardId: bear.id });
  assert.equal(s.stack.length, 1, 'a creature spell: no Shark');

  const x = K.setup();
  K.lands(x, 0, 'Forest', 3);
  K.add(x, 0, 'Shark Typhoon');
  const mine = K.add(x, 0, 'T Bear');
  const pm = K.add(x, 0, 'Primal Might', 'hand');
  K.act(x, { type: 'cast', cardId: pm.id, targets: [perm(mine), null], x: 2 });
  resolveTop(x);
  assert.equal(G.powerOf(x, named(x, 'Shark')[0]), 3, 'an X spell: X counts in its mana value ({X}{G}, X = 2)');

  const t = K.setup();
  K.lands(t, 0, 'Island', 4);
  const st = K.add(t, 0, 'Shark Typhoon', 'hand');
  const cyc = activations(t, st);
  assert.equal(cyc.length, 1, 'cycling from the hand');
  assert.equal(cyc[0].x, 2, 'X listed at the maximum');
  const hand = t.players[0].hand.length;
  K.act(t, cyc[0]);
  assert.equal(K.where(t, st), 'graveyard', 'discarded as the cost');
  assert.equal(t.battlefield.filter(c => c.tapped).length, 4);
  resolveTop(t); // the cycle trigger is on top
  assert.equal(G.powerOf(t, named(t, 'Shark')[0]), 2);
  resolveTop(t);
  assert.equal(t.players[0].hand.length, hand, 'drew a card (the cycled card left the hand)');
});

test('Brazen Borrower: Petty Theft at instant speed, then the Borrower from exile; it blocks only flyers', () => {
  const s = K.setup({ active: 1 });
  K.lands(s, 0, 'Island', 5);
  const theirs = K.add(s, 1, 'T Bear');
  const mine = K.add(s, 0, 'T Wall');
  const bb = K.add(s, 0, 'Brazen Borrower', 'hand');
  K.pass(s);
  const theft = G.legalActions(s).filter(a => a.cardId === bb.id && a.face === 'adventure');
  assert.deepEqual(theft.map(a => a.targets[0].id), [theirs.id], "only a nonland permanent an opponent controls (not mine)");
  K.act(s, theft[0]);
  K.pass(s); K.pass(s);
  assert.equal(K.where(s, theirs), 'hand');
  assert.ok(bb.onAdventure);
  assert.equal(s.pending.player, 1, 'the active player gets priority after resolution');
  K.pass(s);
  const cast = G.legalActions(s).find(a => a.cardId === bb.id);
  assert.ok(cast, "flash: castable from exile on the opponent's turn");
  K.act(s, cast);
  K.pass(s); K.pass(s);
  assert.equal(K.where(s, bb), 'battlefield');
  assert.ok(G.hasKw(bb, 'flying'));
  assert.equal(K.where(s, mine), 'battlefield');

  const t = K.setup();
  const blocker = K.add(t, 1, 'Brazen Borrower');
  assert.equal(G.canBlock(blocker, K.add(t, 0, 'T Bear'), t), false);
  assert.equal(G.canBlock(blocker, K.add(t, 0, 'T Flyer'), t), true);
});

test('Hullbreaker Horror: whenever you cast a spell, return a spell you don\'t control or a nonland permanent (or nothing)', () => {
  const s = K.setup({ active: 1 });
  K.add(s, 0, 'Hullbreaker Horror');
  K.lands(s, 0, 'Island', 1);
  K.lands(s, 1, 'Forest', 1);
  const theirSpell = K.add(s, 1, 'T Bear', 'hand');
  const theirPerm = K.add(s, 1, 'T Wall');
  K.act(s, { type: 'cast', cardId: theirSpell.id });
  K.pass(s);
  const con = K.add(s, 0, 'Consider', 'hand');
  K.act(s, { type: 'cast', cardId: con.id, targets: [] });
  assert.equal(s.pending.kind, 'triggerTargets');
  const modes = s.pending.options;
  assert.ok(modes.some(o => o.mode === 0), 'up to one: no mode is allowed');
  assert.ok(modes.some(o => o.mode === 1 && o.targets[0].kind === 'spell'));
  assert.ok(modes.some(o => o.mode === 2 && o.targets[0].id === theirPerm.id));
  assert.ok(!modes.some(o => o.mode === 1 && o.targets[0].id === spellOf(s, con).sid), 'not a spell you control');
  K.act(s, { type: 'chooseTargets', mode: 1, targets: [targetSpell(s, theirSpell)] });
  K.pass(s); K.pass(s);
  assert.equal(K.where(s, theirSpell), 'hand', 'the spell went back to its owner');
});

test('Hall of Storm Giants: enters tapped with 2+ other lands; becomes a 7/7 Giant with ward {3}', () => {
  const a = K.setup();
  K.lands(a, 0, 'Island', 2);
  const hall0 = K.add(a, 0, 'Hall of Storm Giants', 'hand');
  K.act(a, { type: 'playLand', cardId: hall0.id });
  assert.equal(hall0.tapped, true);

  const run = (swamps, answer) => {
    const s = K.setup();
    K.lands(s, 0, 'Island', 6);
    K.lands(s, 1, 'Swamp', swamps);
    const hall = K.add(s, 0, 'Hall of Storm Giants');
    K.act(s, activations(s, hall)[0]);
    resolveTop(s);
    assert.equal(G.powerOf(s, hall), 7);
    assert.deepEqual(G.colorsOf(hall), ['U']);
    K.pass(s);
    const grasp = K.add(s, 1, 'Infernal Grasp', 'hand');
    K.act(s, { type: 'cast', cardId: grasp.id, targets: [perm(hall)] });
    assert.equal(s.stack.length, 2, 'ward triggered');
    K.pass(s); K.pass(s);
    if (answer) { assert.equal(s.pending.player, 1); K.act(s, { type: 'choose', option: answer }); }
    K.pass(s); K.pass(s);
    return { s, hall, grasp };
  };
  const declined = run(5, 'decline');
  assert.equal(K.where(declined.s, declined.hall), 'battlefield', 'Grasp countered');
  assert.equal(K.where(declined.s, declined.grasp), 'graveyard');
  const paid = run(5, 'pay');
  assert.equal(K.where(paid.s, paid.hall), 'graveyard', 'paid {3}: Grasp resolves');
  const broke = run(4, null); // two Swamps left after Grasp
  assert.equal(K.where(broke.s, broke.hall), 'battlefield', "can't pay {3}: countered");

  const own = K.setup();
  K.lands(own, 0, 'Island', 7);
  const hall = K.add(own, 0, 'Hall of Storm Giants');
  K.act(own, activations(own, hall)[0]);
  resolveTop(own);
  const fh = K.add(own, 0, 'Fading Hope', 'hand');
  K.act(own, { type: 'cast', cardId: fh.id, targets: [perm(hall)] });
  assert.equal(own.stack.length, 1, 'ward only triggers on spells and abilities an opponent controls');
});

test('Jace, Architect of Thought: +1 shrinks attackers until your next turn; −2 piles; −8 casts both players\' cards free', () => {
  const s = K.setup();
  const jace = K.add(s, 0, 'Jace, Architect of Thought');
  K.act(s, activations(s, jace).find(a => a.ability === 'plus'));
  resolveTop(s);
  assert.equal(jace.counters.loyalty, 5);
  const own = K.add(s, 0, 'T Bear');
  K.passUntil(s, x => x.pending.kind === 'attackers');
  K.act(s, { type: 'declareAttackers', attackers: [{ id: own.id, target: 'player' }] });
  assert.equal(s.stack.length + s.triggerQueue.length, 0, 'only creatures an opponent controls');
  const atk = K.add(s, 1, 'T Trampler');
  K.skipTo(s, x => x.turn === 4 && x.step === 'beginCombat');
  K.passUntil(s, x => x.pending.kind === 'attackers');
  K.act(s, { type: 'declareAttackers', attackers: [{ id: atk.id, target: 'player' }] });
  assert.equal(s.stack.length, 1, "Jace's effect triggers");
  resolveTop(s);
  assert.equal(G.powerOf(s, atk), 4);
  K.passUntil(s, x => x.step === 'endCombat');
  assert.equal(life(s, 0), 16, '5 − 1');
  K.skipTo(s, x => x.turn === 5);
  assert.equal(s.timedTriggers.length, 0, 'ends at your next turn');
  assert.equal(G.hasKw(jace, 'flying'), false);

  const t = K.setup();
  const j2 = K.add(t, 0, 'Jace, Architect of Thought');
  const three = inLibrary(t, 0, ['Counterspell', 'Consider', 'Impulse']);
  K.act(t, activations(t, j2).find(a => a.ability === 'piles'));
  resolveTop(t);
  assert.equal(t.pending.kind, 'chooseCards');
  assert.equal(t.pending.player, 1, 'an opponent separates the piles');
  K.act(t, { type: 'chooseCards', cardIds: [three[0].id] });
  assert.equal(t.pending.player, 0);
  assert.deepEqual(t.pending.options, [[three[0].id], [three[1].id, three[2].id]]);
  K.act(t, { type: 'choose', option: [three[1].id, three[2].id] });
  assert.equal(K.where(t, three[1]), 'hand');
  assert.equal(K.where(t, three[2]), 'hand');
  assert.equal(t.players[0].library[t.players[0].library.length - 1], three[0], 'the other pile on the bottom');

  const u = K.setup();
  const j3 = K.add(u, 0, 'Jace, Architect of Thought', 'battlefield', { counters: { loyalty: 8 } });
  const mine = K.add(u, 0, 'Consider', 'library');
  const theirs = K.add(u, 1, 'Lightning Strike', 'library');
  K.act(u, activations(u, j3).find(a => a.ability === 'ultimate'));
  resolveTop(u);
  assert.deepEqual(u.pending.options, [mine.id], 'search your library for a nonland card');
  K.act(u, { type: 'chooseCards', cardIds: [mine.id] });
  assert.deepEqual(u.pending.options, [theirs.id], "then the opponent's");
  K.act(u, { type: 'chooseCards', cardIds: [theirs.id] });
  assert.equal(u.pending.kind, 'choice');
  K.act(u, { type: 'choose', option: 'decline' }); // don't cast Consider
  assert.equal(K.where(u, mine), 'exile');
  const strike = u.pending.options.find(o => o !== 'decline' && o.targets[0].kind === 'player' && o.targets[0].player === 1);
  K.act(u, { type: 'choose', option: strike });
  assert.equal(spellOf(u, theirs).controller, 0, 'cast by Jace\'s controller, without paying');
  resolveTop(u);
  assert.equal(life(u, 1), 17);
  assert.equal(K.where(u, theirs), 'graveyard');
  assert.ok(u.players[1].graveyard.includes(theirs), "into its owner's graveyard");
});

test('Blue Control: every card in the deck is fully implemented', () => {
  const missing = db.getDeck('Blue Control').cards.filter(c => G.unimplementedText(c.name)).map(c => c.name);
  assert.deepEqual(missing, []);
});
