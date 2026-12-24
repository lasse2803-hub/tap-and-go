/**
 * Explicit card implementations — the ONLY place card rules text becomes behavior.
 *
 * Entry shape:
 *   complete    true only when the card's ENTIRE rules text is executed exactly.
 *   spell       { targets, resolve } — instant/sorcery (main face)
 *   adventure   { targets, resolve } — the adventure half (card then goes to exile)
 *   altCosts    [{ kind: 'spectacle', cost: '{R}' }]
 *   static      { cantBlock, etbTapped(s, card, controller, h), replaceDamage(s, perm, ev, h),
 *                 types(s, card, types, h), power(s, card, h), spellCostDelta(s, perm, spell, h),
 *                 loyaltyInstantSpeed(s, card) }
 *   abilities   { key: ability } where ability.kind is
 *                 'trigger'   { on, match(s, ev, card), zone?, granted?, targets?, resolve, onChoice? }
 *                 'activated' { cost?, tap?, sacrifice?, loyalty?, removeCounters?, sorcerySpeed?, targets?, resolve }
 *                 'delayed'   { resolve } (created by fx.delayed)
 *               beneficial: true tells bots the targets should be their own things.
 *
 * targets: a named kind — 'any' | 'creature' | 'creatureOrPlaneswalker' |
 * 'playerOrPlaneswalker' — or an object { players, perm(s, c, controller, sourceId, h),
 * card(s, c, controller, sourceId, h), upTo } (perm = permanent, card = card in a
 * graveyard, upTo = "up to one", may be null). Chosen when cast / put on the stack,
 * re-checked on resolution. h = helpers (isType, isCardType, mv, devotion, find, powerOf).
 * resolve(fx, ctx): fx is the effects API in game.js (damage, destroy, exile, draw,
 * loseLife, gainLife, pump, addMod, createToken, delayed, exileTopPlayable, scry, ask,
 * pay, …); ctx = { controller, sourceId, sourceName, targets, ev, x, source }.
 * fx.scry / fx.ask pause resolution for a decision and must be the LAST call.
 *
 * Trigger events: cast {player, cardId, noncreature} · etb {cardId} · attacks {attackerId}
 * · attackWith {player, count} · becomesTarget {targetId, bySpell, spellController}
 * · beginCombat {player} · gainLife {player, amount} · damaged {targetId, sourceId,
 * sourceController, amount, combat} · dies {cardId, controller} · ltb / dies with
 * self: true (the card's own; ev.lki = last known counters/controller, ev.linked).
 * Decisions during resolution: fx.scry, fx.ask (choice), fx.chooseCards (min..max).
 */
const RAGAVAN = { name: 'Ragavan', types: ['Creature'], subtypes: ['Monkey'], supertypes: ['Legendary'], power: 2, toughness: 1, colors: ['R'] };
const GOBLIN = { name: 'Goblin', types: ['Creature'], subtypes: ['Goblin'], power: 1, toughness: 1, colors: ['R'] };
const HUMAN = { name: 'Human', types: ['Creature'], subtypes: ['Human'], power: 1, toughness: 1, colors: ['W'] };
const SAMURAI = { name: 'Samurai', types: ['Creature'], subtypes: ['Samurai'], power: 2, toughness: 2, keywords: ['Vigilance'], colors: ['W'] };
const TROLL_WARRIOR = { name: 'Troll Warrior', types: ['Creature'], subtypes: ['Troll', 'Warrior'], power: 4, toughness: 4, keywords: ['Trample'], colors: ['G'] };
const PLANT = { name: 'Plant', types: ['Creature'], subtypes: ['Plant'], power: 0, toughness: 1, colors: ['G'] };
const UGIN_SPIRIT = { name: 'Spirit', types: ['Creature'], subtypes: ['Spirit'], power: 2, toughness: 2, colors: [], impl: 'token:UginSpirit' };
const PHYREXIAN_HYDRA = (keyword) => ({ name: 'Phyrexian Hydra', types: ['Creature'], subtypes: ['Phyrexian', 'Hydra'], power: 3, toughness: 3, keywords: [keyword], colors: ['G', 'W'] });

/** Old-Growth Troll comes back as an Aura enchantment (only) attached to a Forest. */
function returnTrollAura(fx, ctx, forestId) {
  fx.move(ctx.sourceId, ['graveyard'], 'battlefield', { attachTo: forestId, mods: [{ setTypes: ['Enchantment'], subtypes: ['Aura'] }] });
}
/** Polukranos, Engine of Ruin: a 3/3 reach Hydra and a 3/3 lifelink Hydra. */
function makeHydras(fx, ctx) {
  fx.createToken(ctx.controller, PHYREXIAN_HYDRA('Reach'));
  fx.createToken(ctx.controller, PHYREXIAN_HYDRA('Lifelink'));
}

// Reused spec objects: repeating the same object = "up to N" (unordered) targets.
const GRAVEYARD_CARD = { upTo: true, card: () => true };
const UP_TO_CREATURE = { upTo: true, perm: (s, c, ctrl, src, h) => h.isType(c, 'Creature') };
const PRIMAL_MINE = { beneficial: true, perm: (s, c, ctrl, src, h) => h.isType(c, 'Creature') && c.controller === ctrl };
const PRIMAL_THEIRS = { upTo: true, perm: (s, c, ctrl, src, h) => h.isType(c, 'Creature') && c.controller !== ctrl };
const SHARK = (x) => ({ name: 'Shark', types: ['Creature'], subtypes: ['Shark'], power: x, toughness: x, keywords: ['Flying'], colors: ['U'] });
const SPELL_YOU_DONT_CONTROL = { spell: (s, it, ctrl) => it.kind === 'spell' && it.controller !== ctrl };

/** "Counter it unless that player pays {N}" — the player decides (ward, Make Disappear). */
function counterUnlessPays(fx, sid, player, cost) {
  if (!fx.stackItem(sid)) return;
  if (!fx.canPay(player, cost)) { fx.counter(sid); return; }
  fx.ask(player, ['pay', 'decline'], 'onPayOrCounter', `Pay ${cost}, or your spell is countered`, { sid, player, cost });
}
const onPayOrCounter = (fx, ctx, option) => {
  if (option === 'pay' && fx.pay(ctx.data.player, ctx.data.cost)) return;
  fx.counter(ctx.data.sid);
};

/** Jace −8, second search: the opponent's library (after exiling ours and shuffling). */
function ultimateTheirs(fx, ctx, ownIds) {
  for (const id of ownIds) fx.move(id, ['library'], 'exile');
  fx.shuffle(ctx.controller);
  const opp = fx.opponentOf(ctx.controller);
  const theirs = fx.library(opp).filter(c => !fx.isCardType(c, 'Land')).map(c => c.id);
  if (!theirs.length) { fx.shuffle(opp); jaceCastNext(fx, ctx, ownIds); return; }
  fx.chooseCards(ctx.controller, theirs, { min: 0, max: 1, cont: 'onTheirs', pick: 'best', prompt: "Search your opponent's library for a nonland card to exile", data: { exiled: ownIds } });
}

/** Jace −8: offer to cast each exiled card for free, one at a time. */
function jaceCastNext(fx, ctx, queue) {
  while (queue.length) {
    const id = queue[0];
    const opts = fx.freeCastOptions(id);
    if (opts.length) { fx.ask(ctx.controller, [...opts, 'decline'], 'onFreeCast', 'Cast it without paying its mana cost?', { queue }); return; }
    queue = queue.slice(1);
  }
}

const BEAST = { name: 'Beast', types: ['Creature'], subtypes: ['Beast'], power: 3, toughness: 3, colors: ['G'] };

/** Rhonas: "… unless you control another creature with power 4 or greater." */
const rhonasEnabled = (s, card, h) => s.battlefield.some(c => c.id !== card.id && c.controller === card.controller
  && h.isType(c, 'Creature') && h.powerOf(c) >= 4);

const SOLDIER = { name: 'Soldier', types: ['Creature'], subtypes: ['Soldier'], power: 1, toughness: 1, colors: ['W'] };
/** Map token: "{1}, {T}, Sacrifice this token: Target creature you control explores. Activate only as a sorcery." */
const MAP = { name: 'Map', types: ['Artifact'], subtypes: ['Map'], colors: [], impl: 'token:Map' };

/**
 * Explore (701.44): reveal the top card of your library. A land goes to your hand; otherwise
 * (or if nothing is revealed) the creature gets a +1/+1 counter and you may put the card into
 * your graveyard. Must be the LAST call (it may ask).
 */
function explore(fx, ctx, creatureId) {
  const c = fx.find(creatureId);
  const p = c ? c.controller : ctx.controller;
  const top = fx.library(p)[0];
  if (top && fx.isCardType(top, 'Land')) { fx.move(top.id, ['library'], 'hand'); return; }
  fx.addCounter(creatureId, '+1/+1', 1);
  if (top) fx.ask(p, ['keep', 'graveyard'], 'onExplore', `Explore: keep ${top.name} on top, or put it into your graveyard?`, { cardId: top.id });
}
const onExplore = (fx, ctx, option) => { if (option === 'graveyard') fx.move(ctx.data.cardId, ['library'], 'graveyard'); };

/** Bots: a board wipe is worth it only if the opponent loses more than we do. */
const wipeWorthIt = (s, p, doomed) => {
  const mine = doomed.filter(c => c.controller === p).length;
  return doomed.length - mine > mine;
};
const FAREWELL_TYPES = ['Artifact', 'Creature', 'Enchantment'];

/** Relic Robber's gift: "This token can't block" and "At the beginning of your upkeep, this token deals 1 damage to you." */
const GOBLIN_CONSTRUCT = { name: 'Goblin Construct', types: ['Artifact', 'Creature'], subtypes: ['Goblin', 'Construct'], power: 0, toughness: 1, colors: [], impl: 'token:GoblinConstruct' };
/** An emblem as a damage source (no keywords; controlled by its owner). */
const emblemSource = (p, name) => ({ id: null, name, owner: p, controller: p, token: { types: [], colors: [] }, counters: {}, mods: [] });
const CREATURE = { perm: (s, c, ctrl, src, h) => h.isType(c, 'Creature') };

/** Chandra +1: Chandra deals 2 damage to each opponent. */
const chandraPing = (fx, ctx) => fx.damage(ctx.source, { kind: 'player', player: fx.opponentOf(ctx.controller) }, 2);

const KOMAS_COIL = { name: "Koma's Coil", types: ['Creature'], subtypes: ['Serpent'], power: 3, toughness: 3, colors: ['U'] };
const KRAKEN = { name: 'Kraken', types: ['Creature'], subtypes: ['Kraken'], power: 9, toughness: 9, colors: ['U'] };
const NONCREATURE_SPELL = { spell: (s, it, ctrl, src, h) => it.kind === 'spell' && !h.spellTypes(it).includes('Creature') };
const NONLAND_YOU_DONT_CONTROL = { perm: (s, c, ctrl, src, h) => !h.isType(c, 'Land') && c.controller !== ctrl };

/** Elder Gargaroth: "choose one — • Create a 3/3 green Beast creature token. • You gain 3 life. • Draw a card." */
const GARGAROTH_MODES = [
  { label: 'Create a 3/3 green Beast creature token', targets: [], resolve: (fx, ctx) => fx.createToken(ctx.controller, BEAST) },
  { label: 'You gain 3 life', targets: [], resolve: (fx, ctx) => fx.gainLife(ctx.controller, 3) },
  { label: 'Draw a card', targets: [], resolve: (fx, ctx) => fx.draw(ctx.controller, 1) },
];

/** Put a land card from hand onto the battlefield; a shock land asks to pay life (else it enters tapped). Must be LAST. */
function putLandFromHand(fx, ctx, id) {
  const n = fx.etbPayLife(fx.card(id));
  if (n && fx.state.players[ctx.controller].life >= n) {
    fx.ask(ctx.controller, ['pay', 'tapped'], 'onShock', `Pay ${n} life, or it enters tapped?`, { id });
    return;
  }
  fx.move(id, ['hand'], 'battlefield', { controller: ctx.controller });
}
const onShock = (fx, ctx, option) => fx.move(ctx.data.id, ['hand'], 'battlefield', { controller: ctx.controller, payLife: option === 'pay' });

/** Voice of Resurgence's token: "This token's power and toughness are each equal to the number of creatures you control." */
const VOICE_ELEMENTAL = { name: 'Elemental', types: ['Creature'], subtypes: ['Elemental'], power: 0, toughness: 0, colors: ['G', 'W'], impl: 'token:VoiceElemental' };
const WURM = { name: 'Wurm', types: ['Creature'], subtypes: ['Wurm'], power: 5, toughness: 5, keywords: ['Trample'], colors: ['G'] };
const KNIGHT_VIGILANCE = { name: 'Knight', types: ['Creature'], subtypes: ['Knight'], power: 2, toughness: 2, keywords: ['Vigilance'], colors: ['W'] };
const CAT_LIFELINK = { name: 'Cat', types: ['Creature'], subtypes: ['Cat'], power: 1, toughness: 1, keywords: ['Lifelink'], colors: ['W'] };
/** "… equal to the number of creatures you control." */
const creaturesYouControl = (s, card, h) => s.battlefield.filter(c => c.controller === card.controller && h.isType(c, 'Creature')).length;
/** Ajani +1: "up to two target creatures" (the same spec twice = an unordered pair). */
const AJANI_CREATURE = { upTo: true, beneficial: true, perm: (s, c, ctrl, src, h) => h.isType(c, 'Creature') };
/** Bots: protect the team when the opponent has something on the stack. */
const opponentActing = (s, p) => s.stack.some(i => i.controller !== p);
/** "<Permanents | Creatures> you control gain <keywords> until end of turn." (only those there on resolution) */
const teamGains = (fx, ctx, keywords, creaturesOnly) => {
  for (const c of fx.state.battlefield.filter(x => x.controller === ctx.controller && (!creaturesOnly || fx.isType(x, 'Creature')))) fx.addMod(c.id, { keywords });
};

module.exports = {
  // ─── Red Aggro ──────────────────────────────────────────────────────────────
  // Monastery Swiftspear: haste + prowess → engine keywords, no entry needed.

  // "Prowess / If a source you control would deal noncombat damage to a creature an
  //  opponent controls, put that many -1/-1 counters on that creature instead."
  'Soul-Scar Mage': {
    complete: true,
    static: {
      replaceDamage: (s, perm, ev, h) => {
        if (ev.combat || ev.asCounters || ev.sourceController !== perm.controller || ev.target.kind !== 'perm') return ev;
        const t = h.find(ev.target.id);
        if (!t || !h.isType(t, 'Creature') || t.controller === perm.controller) return ev;
        return { ...ev, asCounters: true };
      },
    },
  },

  // "First strike, menace / Whenever Kari Zev attacks, create Ragavan, a legendary 2/1 red
  //  Monkey creature token. Ragavan enters tapped and attacking. Exile that token at end
  //  of combat."  (Ragavan attacks the same player/planeswalker as Kari Zev.)
  'Kari Zev, Skyship Raider': {
    complete: true,
    abilities: {
      ragavan: {
        kind: 'trigger', on: 'attacks', match: (s, ev, c) => ev.attackerId === c.id,
        resolve: (fx, ctx) => {
          const id = fx.createToken(ctx.controller, RAGAVAN, { tapped: true, attacking: fx.attackTargetOf(ctx.sourceId) });
          fx.delayed('endCombat', 'Kari Zev, Skyship Raider#exileRagavan', { tokenId: id });
        },
      },
      exileRagavan: { kind: 'delayed', resolve: (fx, ctx) => fx.exile(ctx.ev.tokenId) },
    },
  },

  // "When this creature enters, it deals 2 damage to target player or planeswalker."
  'Viashino Pyromancer': {
    complete: true,
    abilities: {
      etb: {
        kind: 'trigger', on: 'etb', match: (s, ev, c) => ev.cardId === c.id, targets: ['playerOrPlaneswalker'],
        resolve: (fx, ctx) => fx.damage(ctx.source, ctx.targets[0], 2),
      },
    },
  },

  // Creature: "Whenever this creature becomes the target of a spell, this creature deals
  //  2 damage to that spell's controller."
  // Stomp {1}{R} Instant — Adventure: "Damage can't be prevented this turn. Stomp deals 2
  //  damage to any target."
  'Bonecrusher Giant': {
    complete: true,
    abilities: {
      punish: {
        kind: 'trigger', on: 'becomesTarget', match: (s, ev, c) => ev.bySpell && ev.targetId === c.id,
        resolve: (fx, ctx) => fx.damage(ctx.source, { kind: 'player', player: ctx.ev.spellController }, 2),
      },
    },
    adventure: { targets: ['any'], resolve: (fx, ctx) => { fx.noPrevention(); fx.damage(ctx.source, ctx.targets[0], 2); } },
  },

  // "Flying, haste / This creature can't block. / Whenever you attack with three or more
  //  creatures, you may pay {R}{R}. If you do, return this card from your graveyard to the
  //  battlefield tapped and attacking with a +1/+1 counter on it."
  //  (It attacks the defending player.)
  'Phoenix Chick': {
    complete: true,
    static: { cantBlock: true },
    abilities: {
      rise: {
        kind: 'trigger', zone: 'graveyard', on: 'attackWith', match: (s, ev, c) => ev.player === c.owner && ev.count >= 3,
        resolve: (fx, ctx) => {
          if (!fx.inGraveyard(ctx.sourceId) || !fx.canPay(ctx.controller, '{R}{R}')) return;
          fx.ask(ctx.controller, ['pay', 'decline'], 'onChoice', 'Pay {R}{R} to return Phoenix Chick tapped and attacking?');
        },
        onChoice: (fx, ctx, option) => {
          if (option !== 'pay' || !fx.inGraveyard(ctx.sourceId) || !fx.pay(ctx.controller, '{R}{R}')) return;
          fx.graveyardToBattlefield(ctx.sourceId, { tapped: true, attacking: 'player', counters: { '+1/+1': 1 } });
        },
      },
    },
  },

  // "Play with Fire deals 2 damage to any target. If a player is dealt damage this way,
  //  scry 1."
  'Play with Fire': {
    complete: true,
    spell: {
      targets: ['any'],
      resolve: (fx, ctx) => {
        const t = ctx.targets[0];
        const r = fx.damage(ctx.source, t, 2);
        if (t.kind === 'player' && r.dealt > 0) fx.scry(ctx.controller, 1);
      },
    },
  },

  // "Spectacle {R} / Skewer the Critics deals 3 damage to any target."
  'Skewer the Critics': {
    complete: true,
    altCosts: [{ kind: 'spectacle', cost: '{R}' }],
    spell: { targets: ['any'], resolve: (fx, ctx) => fx.damage(ctx.source, ctx.targets[0], 3) },
  },

  // "Spectacle {R} / Exile the top two cards of your library. Until the end of your next
  //  turn, you may play those cards."
  'Light Up the Stage': {
    complete: true,
    altCosts: [{ kind: 'spectacle', cost: '{R}' }],
    spell: { targets: [], resolve: (fx, ctx) => fx.exileTopPlayable(ctx.controller, 2) },
  },

  // "If you control two or more other lands, this land enters tapped. / {T}: Add {R}. /
  //  {3}{R}: Until end of turn, this land becomes a 3/2 red Goblin creature with
  //  'Whenever this creature attacks, create a 1/1 red Goblin creature token that's tapped
  //  and attacking.' It's still a land."
  'Den of the Bugbear': {
    complete: true,
    static: {
      etbTapped: (s, card, controller, h) => s.battlefield.filter(c => c.controller === controller && c.id !== card.id && h.isType(c, 'Land')).length >= 2,
    },
    abilities: {
      animate: {
        kind: 'activated', cost: '{3}{R}',
        resolve: (fx, ctx) => fx.addMod(ctx.sourceId, { types: ['Creature'], subtypes: ['Goblin'], colors: ['R'], setPT: [3, 2], grant: ['Den of the Bugbear#goblin'] }),
      },
      goblin: {
        kind: 'trigger', granted: true, on: 'attacks', match: (s, ev, c) => ev.attackerId === c.id,
        resolve: (fx, ctx) => fx.createToken(ctx.controller, GOBLIN, { tapped: true, attacking: fx.attackTargetOf(ctx.sourceId) }),
      },
    },
  },

  // ─── White Knight ───────────────────────────────────────────────────────────
  // Accorder Paladin: battle cry → engine keyword, no entry needed.

  // "Training / {2}{W}, Remove two +1/+1 counters from among creatures you control:
  //  Destroy target artifact or enchantment."
  'Hopeful Initiate': {
    complete: true,
    abilities: {
      destroy: {
        kind: 'activated', cost: '{2}{W}', removeCounters: { type: '+1/+1', n: 2 },
        targets: [{ perm: (s, c, ctrl, src, h) => h.isType(c, 'Artifact') || h.isType(c, 'Enchantment') }],
        resolve: (fx, ctx) => fx.destroy(ctx.targets[0].id),
      },
    },
  },

  // "First strike / Noncreature spells cost {1} more to cast."  (Every player's spells.)
  'Thalia, Guardian of Thraben': {
    complete: true,
    static: { spellCostDelta: (s, perm, spell) => (spell.types.includes('Creature') ? 0 : 1) },
  },

  // "At the beginning of combat on your turn, put a +1/+1 counter on target creature you control."
  'Luminarch Aspirant': {
    complete: true,
    abilities: {
      grow: {
        kind: 'trigger', on: 'beginCombat', match: (s, ev, c) => ev.player === c.controller, beneficial: true,
        targets: [{ perm: (s, c, ctrl, src, h) => c.controller === ctrl && h.isType(c, 'Creature') }],
        resolve: (fx, ctx) => fx.addCounter(ctx.targets[0].id, '+1/+1', 1),
      },
    },
  },

  // "Vigilance / Adeline's power is equal to the number of creatures you control. /
  //  Whenever you attack, for each opponent, create a 1/1 white Human creature token that's
  //  tapped and attacking that player or a planeswalker they control."  (Attacks the player.)
  'Adeline, Resplendent Cathar': {
    complete: true,
    static: { power: (s, card, h) => s.battlefield.filter(c => c.controller === card.controller && h.isType(c, 'Creature')).length },
    abilities: {
      humans: {
        kind: 'trigger', on: 'attackWith', match: (s, ev, c) => ev.player === c.controller,
        resolve: (fx, ctx) => fx.createToken(ctx.controller, HUMAN, { tapped: true, attacking: 'player' }),
      },
    },
  },

  // "When this creature enters, exile up to one target nonland, nontoken permanent you don't
  //  control with mana value 4 or less. / When this creature leaves the battlefield, the
  //  exiled card's owner creates an X/X blue Illusion creature token, where X is the mana
  //  value of the exiled card."
  'Skyclave Apparition': {
    complete: true,
    abilities: {
      exile: {
        kind: 'trigger', on: 'etb', match: (s, ev, c) => ev.cardId === c.id,
        targets: [{ upTo: true, perm: (s, c, ctrl, src, h) => !c.token && !h.isType(c, 'Land') && c.controller !== ctrl && h.mv(c) <= 4 }],
        resolve: (fx, ctx) => { if (ctx.targets[0]) fx.exileLinked(ctx.targets[0].id); },
      },
      illusion: {
        kind: 'trigger', on: 'ltb',
        resolve: (fx, ctx) => {
          for (const e of (ctx.ev.linked && ctx.ev.linked.exiled) || []) {
            fx.createToken(e.owner, { name: 'Illusion', types: ['Creature'], subtypes: ['Illusion'], power: e.mv, toughness: e.mv, colors: ['U'] });
          }
        },
      },
    },
  },

  // "Lifelink / When this creature enters, return target creature card with mana value 2 or
  //  less from your graveyard to the battlefield. That creature can't attack or block for as
  //  long as you control this creature."
  'Extraction Specialist': {
    complete: true,
    abilities: {
      reanimate: {
        kind: 'trigger', on: 'etb', match: (s, ev, c) => ev.cardId === c.id,
        targets: [{ card: (s, c, ctrl, src, h) => c.owner === ctrl && h.isCardType(c, 'Creature') && h.mv(c) <= 2 }],
        resolve: (fx, ctx) => fx.graveyardToBattlefield(ctx.targets[0].id, {
          controller: ctx.controller,
          mods: [{ until: 'whileSource', sourceOid: ctx.sourceOid, cantAttack: true, cantBlock: true }],
        }),
      },
    },
  },

  // "When this artifact enters, exile target nonland permanent an opponent controls with mana
  //  value 2 or less until this artifact leaves the battlefield."
  'Portable Hole': {
    complete: true,
    abilities: {
      exile: {
        kind: 'trigger', on: 'etb', match: (s, ev, c) => ev.cardId === c.id,
        targets: [{ perm: (s, c, ctrl, src, h) => !h.isType(c, 'Land') && c.controller !== ctrl && h.mv(c) <= 2 }],
        resolve: (fx, ctx) => fx.exileUntilLeaves(ctx.targets[0].id),
      },
    },
  },

  // "Destroy target creature or planeswalker. Its controller investigates."
  'Fateful Absence': {
    complete: true,
    spell: {
      targets: ['creatureOrPlaneswalker'],
      resolve: (fx, ctx) => {
        const t = fx.find(ctx.targets[0].id);
        const controller = t.controller;
        fx.destroy(t.id);
        fx.investigate(controller);
      },
    },
  },

  // "Flash / As long as The Wandering Emperor entered this turn, you may activate her loyalty
  //  abilities any time you could cast an instant. / +1: Put a +1/+1 counter on up to one
  //  target creature. It gains first strike until end of turn. / −1: Create a 2/2 white
  //  Samurai creature token with vigilance. / −2: Exile target tapped creature. You gain 2 life."
  'The Wandering Emperor': {
    complete: true,
    static: { loyaltyInstantSpeed: (s, card) => card.enteredTurn === s.turn },
    abilities: {
      plus: {
        kind: 'activated', loyalty: +1, beneficial: true,
        targets: [{ upTo: true, perm: (s, c, ctrl, src, h) => h.isType(c, 'Creature') }],
        resolve: (fx, ctx) => {
          const t = ctx.targets[0];
          if (!t) return;
          fx.addCounter(t.id, '+1/+1', 1);
          fx.pump(t.id, 0, 0, ['first strike']);
        },
      },
      samurai: { kind: 'activated', loyalty: -1, resolve: (fx, ctx) => fx.createToken(ctx.controller, SAMURAI) },
      exile: {
        kind: 'activated', loyalty: -2,
        targets: [{ perm: (s, c, ctrl, src, h) => h.isType(c, 'Creature') && c.tapped }],
        resolve: (fx, ctx) => { fx.exile(ctx.targets[0].id); fx.gainLife(ctx.controller, 2); },
      },
    },
  },

  // "Indestructible / As long as your devotion to white is less than five, Heliod isn't a
  //  creature. / Whenever you gain life, put a +1/+1 counter on target creature or enchantment
  //  you control. / {1}{W}: Another target creature gains lifelink until end of turn."
  'Heliod, Sun-Crowned': {
    complete: true,
    static: { types: (s, card, types, h) => (h.devotion(card.controller, 'W') < 5 ? types.filter(t => t !== 'Creature') : types) },
    abilities: {
      counter: {
        kind: 'trigger', on: 'gainLife', match: (s, ev, c) => ev.player === c.controller, beneficial: true,
        targets: [{ perm: (s, c, ctrl, src, h) => c.controller === ctrl && (h.isType(c, 'Creature') || h.isType(c, 'Enchantment')) }],
        resolve: (fx, ctx) => fx.addCounter(ctx.targets[0].id, '+1/+1', 1),
      },
      lifelink: {
        kind: 'activated', cost: '{1}{W}', beneficial: true,
        targets: [{ perm: (s, c, ctrl, src, h) => h.isType(c, 'Creature') && c.id !== src }],
        resolve: (fx, ctx) => fx.addMod(ctx.targets[0].id, { keywords: ['lifelink'] }),
      },
    },
  },

  // "{T}: Add {C}. / {1}: This land becomes a 2/2 creature with all creature types until end
  //  of turn. It's still a land."
  Mutavault: {
    complete: true,
    abilities: {
      animate: {
        kind: 'activated', cost: '{1}',
        resolve: (fx, ctx) => fx.addMod(ctx.sourceId, { types: ['Creature'], setPT: [2, 2], allCreatureTypes: true }),
      },
    },
  },

  // ─── Black Devotion ─────────────────────────────────────────────────────────
  // Gifted Aetherborn, Vampire Nighthawk: keywords only. Hero's Downfall, Vraska's
  // Contempt: M1 proof set.

  // "Tymaret's toughness is equal to your devotion to black. / {1}{B}: Exile up to two
  //  target cards from graveyards. You gain 1 life for each creature card exiled this way."
  'Tymaret, Chosen from Death': {
    complete: true,
    static: { toughness: (s, card, h) => h.devotion(card.controller, 'B') },
    abilities: {
      exile: {
        kind: 'activated', cost: '{1}{B}', targets: [GRAVEYARD_CARD, GRAVEYARD_CARD],
        resolve: (fx, ctx) => {
          let creatures = 0;
          for (const t of ctx.targets) {
            if (!t) continue;
            const c = fx.exileFromGraveyard(t.id);
            if (c && fx.isCardType(c, 'Creature')) creatures++;
          }
          fx.gainLife(ctx.controller, creatures);
        },
      },
    },
  },

  // "This creature enters tapped. / When this creature enters, target opponent loses 2
  //  life. / Undying"  (undying is an engine keyword)
  "Geralf's Messenger": {
    complete: true,
    static: { etbTapped: () => true },
    abilities: {
      drain: {
        kind: 'trigger', on: 'etb', match: (s, ev, c) => ev.cardId === c.id, targets: ['opponent'],
        resolve: (fx, ctx) => fx.loseLife(ctx.targets[0].player, 2),
      },
    },
  },

  // "Trample / Whenever a source deals damage to this creature, that source's controller
  //  sacrifices that many permanents of their choice."
  'Phyrexian Obliterator': {
    complete: true,
    abilities: {
      punish: {
        kind: 'trigger', on: 'damaged', match: (s, ev, c) => ev.targetId === c.id && ev.sourceController !== null,
        resolve: (fx, ctx) => {
          const p = ctx.ev.sourceController, n = ctx.ev.amount;
          const perms = fx.state.battlefield.filter(c => c.controller === p).map(c => c.id);
          if (perms.length <= n) { for (const id of perms) fx.sacrifice(id); return; }
          fx.chooseCards(p, perms, { min: n, max: n, cont: 'onChoose', pick: 'worst', prompt: `Sacrifice ${n} permanent(s)` });
        },
        onChoose: (fx, ctx, ids) => { for (const id of ids) fx.sacrifice(id); },
      },
    },
  },

  // "Blitz—{2}{B}{B}, Pay 2 life. / You may cast this card from your graveyard using its
  //  blitz ability."  (Blitz itself — haste, dies → draw, sacrifice at the next end step —
  //  is engine-level.)
  'Tenacious Underdog': {
    complete: true,
    altCosts: [{ kind: 'blitz', cost: '{2}{B}{B}', life: 2, zones: ['hand', 'graveyard'] }],
  },

  // "When this creature enters, each opponent loses X life, where X is your devotion to
  //  black. You gain life equal to the life lost this way."
  'Gray Merchant of Asphodel': {
    complete: true,
    abilities: {
      drain: {
        kind: 'trigger', on: 'etb', match: (s, ev, c) => ev.cardId === c.id,
        resolve: (fx, ctx) => {
          const x = fx.devotion(ctx.controller, 'B');
          if (x <= 0) return;
          fx.loseLife(fx.opponentOf(ctx.controller), x);
          fx.gainLife(ctx.controller, x);
        },
      },
    },
  },

  // "Target player reveals their hand. You choose a nonland card from it. That player
  //  discards that card. You lose 2 life."
  Thoughtseize: {
    complete: true,
    spell: {
      targets: ['player'],
      resolve: (fx, ctx) => {
        const p = ctx.targets[0].player;
        const options = fx.hand(p).filter(c => !fx.isCardType(c, 'Land')).map(c => c.id);
        if (!options.length) { fx.loseLife(ctx.controller, 2); return; }
        fx.chooseCards(ctx.controller, options, { min: 1, max: 1, cont: 'onChoose', pick: 'best', prompt: 'Choose a nonland card to discard', data: { player: p } });
      },
      onChoose: (fx, ctx, ids) => { fx.discard(ctx.data.player, ids[0]); fx.loseLife(ctx.controller, 2); },
    },
  },

  // "Destroy target creature if it has mana value 2 or less. / Revolt — Destroy that
  //  creature if it has mana value 4 or less instead if a permanent left the battlefield
  //  under your control this turn."
  'Fatal Push': {
    complete: true,
    spell: {
      targets: ['creature'],
      resolve: (fx, ctx) => {
        const t = fx.find(ctx.targets[0].id);
        const limit = fx.state.players[ctx.controller].permanentLeftThisTurn ? 4 : 2;
        if (fx.mv(t) <= limit) fx.destroy(t.id);
      },
    },
  },

  // "+1: Target player loses 2 life. / −1: Return target creature card from your graveyard
  //  to your hand. / −7: Destroy up to two target creatures. Put up to two creature cards
  //  from graveyards onto the battlefield under your control."
  'Liliana, the Necromancer': {
    complete: true,
    abilities: {
      drain: { kind: 'activated', loyalty: +1, targets: ['player'], resolve: (fx, ctx) => fx.loseLife(ctx.targets[0].player, 2) },
      raise: {
        kind: 'activated', loyalty: -1, beneficial: true,
        targets: [{ card: (s, c, ctrl, src, h) => c.owner === ctrl && h.isCardType(c, 'Creature') }],
        resolve: (fx, ctx) => fx.graveyardToHand(ctx.targets[0].id),
      },
      ultimate: {
        kind: 'activated', loyalty: -7, targets: [UP_TO_CREATURE, UP_TO_CREATURE],
        resolve: (fx, ctx) => {
          for (const t of ctx.targets) if (t) fx.destroy(t.id);
          const options = fx.graveyardCards(c => fx.isCardType(c, 'Creature')).map(c => c.id);
          if (options.length) fx.chooseCards(ctx.controller, options, { min: 0, max: 2, cont: 'onChoose', pick: 'best', prompt: 'Put up to two creature cards onto the battlefield' });
        },
        onChoose: (fx, ctx, ids) => { for (const id of ids) fx.graveyardToBattlefield(id, { controller: ctx.controller }); },
      },
    },
  },

  // "This land enters tapped unless you control a Swamp. / {T}: Add {B}. / {1}{B}{B}, {T}:
  //  Draw a card, then you lose life equal to the number of cards in your hand."
  'Castle Locthwain': {
    complete: true,
    static: {
      etbTapped: (s, card, controller, h) => !s.battlefield.some(c => c.controller === controller && c.id !== card.id
        && h.isType(c, 'Land') && h.subtypes(c).includes('Swamp')),
    },
    abilities: {
      draw: {
        kind: 'activated', cost: '{1}{B}{B}', tap: true,
        resolve: (fx, ctx) => { fx.draw(ctx.controller, 1); fx.loseLife(ctx.controller, fx.hand(ctx.controller).length); },
      },
    },
  },

  // ─── Mono-Green Nissa ───────────────────────────────────────────────────────
  // Llanowar Elves, Elvish Mystic, Forest: plain mana. Compleated (Nissa, Ascended
  // Animist) is engine-level: two fewer loyalty per {G/P} paid with life.

  // "{T}: Add {G}. / Ferocious — {T}: Add {G}{G}{G}{G}. Activate only if you control a
  //  creature with power 4 or greater. / Eternalize {2}{G}{G}"
  'Fanatic of Rhonas': {
    complete: true,
    static: {
      // Tapping it picks the bigger of its two mana abilities when ferocious is on.
      manaUnits: (s, c, h) => (s.battlefield.some(x => x.controller === c.controller && h.isType(x, 'Creature') && h.powerOf(x) >= 4)
        ? [['G'], ['G'], ['G'], ['G']] : null),
    },
    abilities: {
      // "{2}{G}{G}, Exile this card from your graveyard: Create a token that's a copy of it,
      //  except it's a 4/4 black Zombie Snake Druid with no mana cost. Eternalize only as a sorcery."
      eternalize: {
        kind: 'activated', zone: 'graveyard', cost: '{2}{G}{G}', exileSelf: true, sorcerySpeed: true,
        resolve: (fx, ctx) => fx.createToken(ctx.controller, { name: 'Fanatic of Rhonas', copyOf: 'Fanatic of Rhonas', types: ['Creature'], subtypes: ['Zombie', 'Snake', 'Druid'], power: 4, toughness: 4, colors: ['B'] }),
      },
    },
  },

  // "Trample / When Old-Growth Troll dies, if it was a creature, return it to the battlefield.
  //  It's an Aura enchantment with enchant Forest you control and 'Enchanted Forest has
  //  "{T}: Add {G}{G}" and "{1}, {T}, Sacrifice this land: Create a tapped 4/4 green Troll
  //  Warrior creature token with trample."'"
  'Old-Growth Troll': {
    complete: true,
    static: {
      // These apply while it is an Aura attached to a Forest.
      enchantedLandMana: [['G'], ['G']],
      enchantedAbilities: ['Old-Growth Troll#trollToken'],
      enchantLegal: (s, aura, host, h) => h.isType(host, 'Land') && h.subtypes(host).includes('Forest') && host.controller === aura.controller,
    },
    abilities: {
      rebirth: {
        kind: 'trigger', on: 'dies', self: true, // only fires when it died as a creature
        resolve: (fx, ctx) => {
          if (!fx.inGraveyard(ctx.sourceId)) return;
          const forests = fx.state.battlefield.filter(c => c.controller === ctx.controller && fx.isType(c, 'Land') && fx.subtypes(c).includes('Forest')).map(c => c.id);
          if (!forests.length) return; // nothing to enchant: it stays in the graveyard
          if (forests.length === 1) { returnTrollAura(fx, ctx, forests[0]); return; }
          fx.chooseCards(ctx.controller, forests, { min: 1, max: 1, cont: 'onChoose', pick: 'best', prompt: 'Choose a Forest you control to enchant' });
        },
        onChoose: (fx, ctx, ids) => returnTrollAura(fx, ctx, ids[0]),
      },
      // Granted to the enchanted Forest (its source is the land).
      trollToken: {
        kind: 'activated', granted: true, cost: '{1}', tap: true, sacrifice: true,
        resolve: (fx, ctx) => fx.createToken(ctx.controller, TROLL_WARRIOR, { tapped: true }),
      },
    },
  },

  // Front — "Reach / {6}{W/P}: Transform Polukranos Reborn. Activate only as a sorcery."
  // Back (Polukranos, Engine of Ruin 6/6 reach lifelink) — "Whenever Polukranos or another
  //  nontoken Hydra you control dies, create a 3/3 green and white Phyrexian Hydra creature
  //  token with reach and a 3/3 green and white Phyrexian Hydra creature token with lifelink."
  'Polukranos Reborn': {
    complete: true,
    abilities: {
      transform: { kind: 'activated', cost: '{6}{W/P}', sorcerySpeed: true, resolve: (fx, ctx) => fx.transform(ctx.sourceId) },
      hydraSelf: { kind: 'trigger', face: 'back', on: 'dies', self: true, resolve: (fx, ctx) => makeHydras(fx, ctx) },
      hydraOther: {
        kind: 'trigger', face: 'back', on: 'dies',
        match: (s, ev, c) => ev.cardId !== c.id && ev.controller === c.controller && !ev.token && ev.subtypes.includes('Hydra'),
        resolve: (fx, ctx) => makeHydras(fx, ctx),
      },
    },
  },

  // "Reach / When this creature enters, reveal the top five cards of your library. Put a land
  //  card from among them onto the battlefield and the rest into your graveyard. / When this
  //  creature dies, you may exile it. If you do, put another target card from your graveyard
  //  on top of your library."
  'Cavalier of Thorns': {
    complete: true,
    abilities: {
      reveal: {
        kind: 'trigger', on: 'etb', match: (s, ev, c) => ev.cardId === c.id,
        resolve: (fx, ctx) => {
          const five = fx.library(ctx.controller).slice(0, 5).map(c => c.id);
          const lands = five.filter(id => fx.isCardType(fx.card(id), 'Land'));
          if (!lands.length) { for (const id of five) fx.move(id, ['library'], 'graveyard'); return; }
          fx.chooseCards(ctx.controller, lands, { min: 1, max: 1, cont: 'onChoose', pick: 'best', prompt: 'Put a land card onto the battlefield', data: { five } });
        },
        onChoose: (fx, ctx, ids) => {
          fx.move(ids[0], ['library'], 'battlefield', { controller: ctx.controller });
          for (const id of ctx.data.five) if (id !== ids[0]) fx.move(id, ['library'], 'graveyard');
        },
      },
      recycle: {
        kind: 'trigger', on: 'dies', self: true,
        targets: [{ card: (s, c, ctrl, src) => c.owner === ctrl && c.id !== src }],
        resolve: (fx, ctx) => { if (fx.inGraveyard(ctx.sourceId)) fx.ask(ctx.controller, ['exile', 'decline'], 'onChoice', 'Exile Cavalier of Thorns to put the target card on top of your library?'); },
        onChoice: (fx, ctx, option) => {
          if (option !== 'exile' || !fx.move(ctx.sourceId, ['graveyard'], 'exile')) return;
          fx.move(ctx.targets[0].id, ['graveyard'], 'libraryTop');
        },
      },
    },
  },

  // "Trample / This creature enters with X +1/+1 counters on it. / When this creature enters,
  //  choose one — • Double the number of +1/+1 counters on this creature. • This creature
  //  fights target creature you don't control."
  'Voracious Hydra': {
    complete: true,
    static: { entersWithXCounters: true },
    abilities: {
      etb: {
        kind: 'trigger', on: 'etb', match: (s, ev, c) => ev.cardId === c.id,
        modes: [
          { label: 'Double the +1/+1 counters', targets: [], resolve: (fx, ctx) => { const c = fx.find(ctx.sourceId); if (c) fx.addCounter(c.id, '+1/+1', c.counters['+1/+1'] || 0); } },
          { label: "Fight target creature you don't control", targets: ['creatureYouDontControl'], resolve: (fx, ctx) => fx.fight(ctx.sourceId, ctx.targets[0].id) },
        ],
      },
    },
  },

  // "Whenever you tap a Forest for mana, add an additional {G}. / +1: Put three +1/+1 counters
  //  on up to one target noncreature land you control. Untap it. It becomes a 0/0 Elemental
  //  creature with vigilance and haste that's still a land. / −8: You get an emblem with
  //  'Lands you control have indestructible.' Search your library for any number of Forest
  //  cards, put them onto the battlefield tapped, then shuffle."
  'Nissa, Who Shakes the World': {
    complete: true,
    static: { forestExtraMana: true },
    abilities: {
      animate: {
        kind: 'activated', loyalty: +1, beneficial: true,
        targets: [{ upTo: true, perm: (s, c, ctrl, src, h) => c.controller === ctrl && h.isType(c, 'Land') && !h.isType(c, 'Creature') }],
        resolve: (fx, ctx) => {
          const t = ctx.targets[0];
          if (!t || !fx.find(t.id)) return;
          fx.addCounter(t.id, '+1/+1', 3);
          fx.untap(t.id);
          fx.addPermanentMod(t.id, { types: ['Creature'], subtypes: ['Elemental'], setPT: [0, 0], keywords: ['vigilance', 'haste'] });
        },
      },
      ultimate: {
        kind: 'activated', loyalty: -8,
        resolve: (fx, ctx) => {
          fx.emblem(ctx.controller, 'landsIndestructible');
          const forests = fx.library(ctx.controller).filter(c => fx.isCardType(c, 'Land') && fx.subtypes(c).includes('Forest')).map(c => c.id);
          if (!forests.length) { fx.shuffle(ctx.controller); return; }
          fx.chooseCards(ctx.controller, forests, { min: 0, max: forests.length, cont: 'onChoose', pick: 'best', prompt: 'Search for any number of Forest cards' });
        },
        onChoose: (fx, ctx, ids) => { for (const id of ids) fx.move(id, ['library'], 'battlefield', { tapped: true }); fx.shuffle(ctx.controller); },
      },
    },
  },

  // "Compleated / +1: Create an X/X green Phyrexian Horror creature token, where X is Nissa's
  //  loyalty. / −1: Destroy target artifact or enchantment. / −7: Until end of turn,
  //  creatures you control get +1/+1 for each Forest you control and gain trample."
  'Nissa, Ascended Animist': {
    complete: true,
    abilities: {
      horror: {
        kind: 'activated', loyalty: +1,
        resolve: (fx, ctx) => {
          const n = fx.find(ctx.sourceId);
          const x = n ? (n.counters.loyalty || 0) : ((ctx.ev && ctx.ev.loyalty) || 0); // last known loyalty if she's gone
          fx.createToken(ctx.controller, { name: 'Phyrexian Horror', types: ['Creature'], subtypes: ['Phyrexian', 'Horror'], power: x, toughness: x, colors: ['G'] });
        },
      },
      destroy: {
        kind: 'activated', loyalty: -1,
        targets: [{ perm: (s, c, ctrl, src, h) => h.isType(c, 'Artifact') || h.isType(c, 'Enchantment') }],
        resolve: (fx, ctx) => fx.destroy(ctx.targets[0].id),
      },
      ultimate: {
        kind: 'activated', loyalty: -7,
        resolve: (fx, ctx) => {
          const forests = fx.state.battlefield.filter(c => c.controller === ctx.controller && fx.isType(c, 'Land') && fx.subtypes(c).includes('Forest')).length;
          for (const c of fx.creatures()) if (c.controller === ctx.controller) fx.pump(c.id, forests, forests, ['trample']);
        },
      },
    },
  },

  // "+1: Create a 0/1 green Plant creature token. / −2: Put a +1/+1 counter on each creature
  //  you control. / −7: You gain X life and draw X cards, where X is the number of lands you
  //  control."
  'Nissa, Voice of Zendikar': {
    complete: true,
    abilities: {
      plant: { kind: 'activated', loyalty: +1, resolve: (fx, ctx) => fx.createToken(ctx.controller, PLANT) },
      grow: {
        kind: 'activated', loyalty: -2,
        resolve: (fx, ctx) => { for (const c of fx.creatures()) if (c.controller === ctx.controller) fx.addCounter(c.id, '+1/+1', 1); },
      },
      ultimate: {
        kind: 'activated', loyalty: -7,
        resolve: (fx, ctx) => {
          const x = fx.state.battlefield.filter(c => c.controller === ctx.controller && fx.isType(c, 'Land')).length;
          fx.gainLife(ctx.controller, x);
          fx.draw(ctx.controller, x);
        },
      },
    },
  },

  // (Golgari Nissa Control)
  // "Landfall — Whenever a land you control enters, put a loyalty counter on Nissa. / +1:
  //  Untap target land you control. You may have it become a 3/3 Elemental creature with haste
  //  and menace until end of turn. It's still a land. / −5: You may put a creature card with
  //  mana value less than or equal to the number of lands you control onto the battlefield
  //  from your hand or graveyard with two +1/+1 counters on it."
  'Nissa of Shadowed Boughs': {
    complete: true,
    abilities: {
      landfall: {
        kind: 'trigger', on: 'etb',
        match: (s, ev, c, h) => { const e = h.find(ev.cardId); return !!e && e.controller === c.controller && h.isType(e, 'Land'); },
        resolve: (fx, ctx) => fx.addCounter(ctx.sourceId, 'loyalty', 1),
      },
      untap: {
        kind: 'activated', loyalty: +1, beneficial: true,
        targets: [{ perm: (s, c, ctrl, src, h) => c.controller === ctrl && h.isType(c, 'Land') }],
        resolve: (fx, ctx) => { fx.untap(ctx.targets[0].id); fx.ask(ctx.controller, ['animate', 'decline'], 'onChoice', 'Make it a 3/3 Elemental with haste and menace until end of turn?'); },
        onChoice: (fx, ctx, option) => {
          if (option === 'animate') fx.addMod(ctx.targets[0].id, { types: ['Creature'], subtypes: ['Elemental'], setPT: [3, 3], keywords: ['haste', 'menace'] });
        },
      },
      ultimate: {
        kind: 'activated', loyalty: -5,
        resolve: (fx, ctx) => {
          const lands = fx.state.battlefield.filter(c => c.controller === ctx.controller && fx.isType(c, 'Land')).length;
          const options = [...fx.hand(ctx.controller), ...fx.state.players[ctx.controller].graveyard]
            .filter(c => fx.isCardType(c, 'Creature') && fx.mv(c) <= lands).map(c => c.id);
          if (options.length) fx.chooseCards(ctx.controller, options, { min: 0, max: 1, cont: 'onChoose', pick: 'best', prompt: 'Put a creature card onto the battlefield' });
        },
        onChoose: (fx, ctx, ids) => { for (const id of ids) fx.move(id, ['hand', 'graveyard'], 'battlefield', { controller: ctx.controller, counters: { '+1/+1': 2 } }); },
      },
    },
  },

  // "Colorless spells you cast cost {2} less to cast. / +1: Exile the top card of your library
  //  face down and look at it. Create a 2/2 colorless Spirit creature token. When that token
  //  leaves the battlefield, put the exiled card into your hand. / −3: Destroy target
  //  permanent that's one or more colors."
  'Ugin, the Ineffable': {
    complete: true,
    static: { spellCostDelta: (s, perm, spell) => (spell.player === perm.controller && spell.colors.length === 0 ? -2 : 0) },
    abilities: {
      spirit: {
        kind: 'activated', loyalty: +1,
        resolve: (fx, ctx) => {
          const exiled = fx.exileTopFaceDown(ctx.controller);
          const token = fx.createToken(ctx.controller, UGIN_SPIRIT);
          if (exiled) fx.link(token, { exiled: [{ id: exiled }] });
        },
      },
      destroy: {
        kind: 'activated', loyalty: -3,
        targets: [{ perm: (s, c, ctrl, src, h) => h.colors(c).length > 0 }],
        resolve: (fx, ctx) => fx.destroy(ctx.targets[0].id),
      },
    },
  },

  // "+2: Ugin deals 3 damage to any target. / −X: Exile each permanent with mana value X or
  //  less that's one or more colors. / −10: You gain 7 life, draw seven cards, then put up to
  //  seven permanent cards from your hand onto the battlefield."
  'Ugin, the Spirit Dragon': {
    complete: true,
    abilities: {
      bolt: { kind: 'activated', loyalty: +2, targets: ['any'], resolve: (fx, ctx) => fx.damage(ctx.source, ctx.targets[0], 3) },
      sweep: {
        kind: 'activated', loyalty: 'X',
        resolve: (fx, ctx) => { for (const c of fx.state.battlefield.slice()) if (fx.colors(c).length > 0 && fx.mv(c) <= ctx.x) fx.exile(c.id); },
      },
      ultimate: {
        kind: 'activated', loyalty: -10,
        resolve: (fx, ctx) => {
          fx.gainLife(ctx.controller, 7);
          fx.draw(ctx.controller, 7);
          const perms = fx.hand(ctx.controller).filter(c => fx.isPermanentCard(c)).map(c => c.id);
          if (perms.length) fx.chooseCards(ctx.controller, perms, { min: 0, max: 7, cont: 'onChoose', pick: 'best', prompt: 'Put up to seven permanent cards onto the battlefield' });
        },
        onChoose: (fx, ctx, ids) => { for (const id of ids) fx.move(id, ['hand'], 'battlefield', { controller: ctx.controller }); },
      },
    },
  },

  // "Search your library for up to two basic land cards, reveal those cards, put one onto the
  //  battlefield tapped and the other into your hand, then shuffle."
  Cultivate: {
    complete: true,
    spell: {
      targets: [],
      resolve: (fx, ctx) => {
        const basics = fx.library(ctx.controller).filter(c => fx.isBasicLand(c)).map(c => c.id);
        if (!basics.length) { fx.shuffle(ctx.controller); return; }
        fx.chooseCards(ctx.controller, basics, { min: 0, max: 2, cont: 'onPick', pick: 'best', prompt: 'Search for up to two basic land cards' });
      },
      onPick: (fx, ctx, ids) => {
        if (ids.length === 2) {
          fx.chooseCards(ctx.controller, ids, { min: 1, max: 1, cont: 'onSplit', pick: 'best', prompt: 'Which one goes onto the battlefield tapped?', data: { ids } });
          return;
        }
        if (ids.length === 1) fx.move(ids[0], ['library'], 'battlefield', { tapped: true });
        fx.shuffle(ctx.controller);
      },
      onSplit: (fx, ctx, ids) => {
        const other = ctx.data.ids.find(id => id !== ids[0]);
        fx.move(ids[0], ['library'], 'battlefield', { tapped: true });
        fx.move(other, ['library'], 'hand');
        fx.shuffle(ctx.controller);
      },
    },
  },

  // "{T}: Add {C}. / {2}, {T}: Choose a color. Add an amount of mana of that color equal to
  //  your devotion to that color."
  'Nykthos, Shrine to Nyx': {
    complete: true,
    abilities: {
      devotion: {
        kind: 'mana', cost: '{2}', tap: true,
        choices: (s, c, h) => ['W', 'U', 'B', 'R', 'G'].filter(col => h.devotion(c.controller, col) > 0),
        produce: (s, c, h, color) => ({ [color]: h.devotion(c.controller, color) }),
      },
    },
  },

  // ─── Green Power ────────────────────────────────────────────────────────────
  // Llanowar Elves, Elvish Mystic, Forest: plain mana. Old-Growth Troll: see Mono-Green.

  // "This creature can't be blocked by creatures with power 2 or less."
  'Steel Leaf Champion': {
    complete: true,
    static: { cantBeBlockedBy: (s, attacker, blocker, h) => h.powerOf(blocker) <= 2 },
  },

  // Creature: "This creature can't attack unless you control a 1/1 creature."
  // Heart's Desire {G} Sorcery — Adventure: "Create a 1/1 white Human creature token."
  'Lovestruck Beast': {
    complete: true,
    static: {
      cantAttack: (s, card, h) => !s.battlefield.some(c => c.controller === card.controller && h.isType(c, 'Creature')
        && h.powerOf(c) === 1 && h.toughnessOf(c) === 1),
    },
    adventure: { targets: [], resolve: (fx, ctx) => fx.createToken(ctx.controller, HUMAN) },
  },

  // "Pack tactics — Whenever this creature attacks, if you attacked with creatures with total
  //  power 6 or greater this combat, draw a card. / {3}{G}: Until end of turn, this creature has
  //  base power and toughness 5/3, gains trample, and is a Werewolf."
  //  (Total power as the attackers were declared; it's already a Werewolf.)
  'Werewolf Pack Leader': {
    complete: true,
    abilities: {
      packTactics: {
        kind: 'trigger', on: 'attacks', match: (s, ev, c) => ev.attackerId === c.id && (s.combat.attackPower || 0) >= 6,
        resolve: (fx, ctx) => fx.draw(ctx.controller, 1),
      },
      pump: {
        kind: 'activated', cost: '{3}{G}',
        resolve: (fx, ctx) => fx.addMod(ctx.sourceId, { setPT: [5, 3], keywords: ['trample'], subtypes: ['Werewolf'] }),
      },
    },
  },

  // "Deathtouch, indestructible / Rhonas can't attack or block unless you control another
  //  creature with power 4 or greater. / {2}{G}: Another target creature gets +2/+0 and gains
  //  trample until end of turn."
  'Rhonas the Indomitable': {
    complete: true,
    static: {
      cantAttack: (s, card, h) => !rhonasEnabled(s, card, h),
      cantBlock: (s, card, h) => !rhonasEnabled(s, card, h),
    },
    abilities: {
      pump: {
        kind: 'activated', cost: '{2}{G}', beneficial: true,
        targets: [{ perm: (s, c, ctrl, src, h) => h.isType(c, 'Creature') && c.id !== src }],
        resolve: (fx, ctx) => fx.pump(ctx.targets[0].id, 2, 0, ['trample']),
      },
    },
  },

  // "Target creature you control gets +X/+X until end of turn. Then it fights up to one target
  //  creature you don't control."
  'Primal Might': {
    complete: true,
    spell: {
      targets: [PRIMAL_MINE, PRIMAL_THEIRS],
      resolve: (fx, ctx) => {
        const [mine, theirs] = ctx.targets;
        if (!fx.isLegalTarget(PRIMAL_MINE, mine)) return; // no pump, and no fight without it
        fx.pump(mine.id, ctx.x, ctx.x);
        if (theirs && fx.isLegalTarget(PRIMAL_THEIRS, theirs)) fx.fight(mine.id, theirs.id);
      },
    },
  },

  // "Look at the top six cards of your library. Put up to two creature cards with mana value 3
  //  or less from among them onto the battlefield. Put the rest on the bottom of your library
  //  in any order."  (The rest keep their order.)
  'Collected Company': {
    complete: true,
    spell: {
      targets: [],
      resolve: (fx, ctx) => {
        const six = fx.library(ctx.controller).slice(0, 6).map(c => c.id);
        const options = six.filter(id => fx.isCardType(fx.card(id), 'Creature') && fx.mv(fx.card(id)) <= 3);
        if (!options.length) { for (const id of six) fx.move(id, ['library'], 'libraryBottom'); return; }
        fx.chooseCards(ctx.controller, options, { min: 0, max: 2, cont: 'onChoose', pick: 'best', prompt: 'Put up to two creature cards onto the battlefield', data: { six } });
      },
      onChoose: (fx, ctx, ids) => {
        for (const id of ids) fx.move(id, ['library'], 'battlefield', { controller: ctx.controller });
        for (const id of ctx.data.six) if (!ids.includes(id)) fx.move(id, ['library'], 'libraryBottom');
      },
    },
  },

  // "+1: Up to one target creature gets +3/+3 and gains trample until end of turn. / −2: Create
  //  a 3/3 green Beast creature token. Then if an opponent controls more creatures than you, put
  //  a loyalty counter on Garruk. / −7: You get an emblem with 'At the beginning of your end
  //  step, you may search your library for a creature card, put it onto the battlefield, then
  //  shuffle.'"
  'Garruk, Unleashed': {
    complete: true,
    abilities: {
      pump: {
        kind: 'activated', loyalty: +1, beneficial: true, targets: [UP_TO_CREATURE],
        resolve: (fx, ctx) => { if (ctx.targets[0]) fx.pump(ctx.targets[0].id, 3, 3, ['trample']); },
      },
      beast: {
        kind: 'activated', loyalty: -2,
        resolve: (fx, ctx) => {
          fx.createToken(ctx.controller, BEAST);
          const count = (p) => fx.creatures().filter(c => c.controller === p).length;
          const g = fx.sourcePermanent();
          if (g && count(fx.opponentOf(ctx.controller)) > count(ctx.controller)) fx.addCounter(g.id, 'loyalty', 1);
        },
      },
      ultimate: { kind: 'activated', loyalty: -7, resolve: (fx, ctx) => fx.emblem(ctx.controller, 'Garruk, Unleashed#emblemSearch') },
      // The emblem's ability (its source is the emblem, not Garruk — detached: Garruk doesn't have it).
      emblemSearch: {
        kind: 'trigger', detached: true, on: 'endStep', match: (s, ev, c) => ev.player === c.controller,
        resolve: (fx, ctx) => fx.ask(ctx.controller, ['search', 'decline'], 'onChoice', 'Search your library for a creature card and put it onto the battlefield?'),
        onChoice: (fx, ctx, option) => {
          if (option !== 'search') return;
          const creatures = fx.library(ctx.controller).filter(c => fx.isCardType(c, 'Creature')).map(c => c.id);
          if (!creatures.length) { fx.shuffle(ctx.controller); return; }
          fx.chooseCards(ctx.controller, creatures, { min: 0, max: 1, cont: 'onChoose', pick: 'best', prompt: 'Search for a creature card' });
        },
        onChoose: (fx, ctx, ids) => { for (const id of ids) fx.move(id, ['library'], 'battlefield', { controller: ctx.controller }); fx.shuffle(ctx.controller); },
      },
    },
  },

  // "Prevent all combat damage that would be dealt this turn. / Each attacking creature doesn't
  //  untap during its controller's next untap step."
  Tangle: {
    complete: true,
    spell: {
      targets: [],
      resolve: (fx) => { fx.preventCombatDamage(); for (const c of fx.attackers()) fx.skipNextUntap(c.id); },
    },
  },

  // "If you control two or more other lands, this land enters tapped. / {T}: Add {G}. /
  //  {X}{G}: Until end of turn, this land becomes an X/X green Hydra creature. It's still a
  //  land. X can't be 0."
  'Lair of the Hydra': {
    complete: true,
    static: {
      etbTapped: (s, card, controller, h) => s.battlefield.filter(c => c.controller === controller && c.id !== card.id && h.isType(c, 'Land')).length >= 2,
    },
    abilities: {
      animate: {
        kind: 'activated', cost: '{X}{G}', minX: 1,
        resolve: (fx, ctx) => fx.addMod(ctx.sourceId, { types: ['Creature'], subtypes: ['Hydra'], colors: ['G'], setPT: [ctx.x, ctx.x] }),
      },
    },
  },

  // ─── Blue Control ───────────────────────────────────────────────────────────
  // Island: plain mana.

  // "+1: Until your next turn, whenever a creature an opponent controls attacks, it gets −1/−0
  //  until end of turn. / −2: Reveal the top three cards of your library. An opponent separates
  //  those cards into two piles. Put one pile into your hand and the other on the bottom of your
  //  library in any order. / −8: For each player, search that player's library for a nonland
  //  card and exile it, then that player shuffles. You may cast those cards without paying their
  //  mana costs."  (Bottom pile keeps its order.)
  'Jace, Architect of Thought': {
    complete: true,
    abilities: {
      plus: { kind: 'activated', loyalty: +1, resolve: (fx) => fx.timedTrigger('Jace, Architect of Thought#shrink') },
      // The +1's effect (detached: Jace himself doesn't have this ability).
      shrink: {
        kind: 'trigger', detached: true, on: 'attacks',
        match: (s, ev, c, h) => { const a = h.find(ev.attackerId); return !!a && a.controller !== c.controller; },
        resolve: (fx, ctx) => fx.pump(ctx.ev.attackerId, -1, 0),
      },
      piles: {
        kind: 'activated', loyalty: -2,
        resolve: (fx, ctx) => {
          const three = fx.library(ctx.controller).slice(0, 3).map(c => c.id);
          if (!three.length) return;
          fx.chooseCards(fx.opponentOf(ctx.controller), three, { min: 0, max: three.length, cont: 'onSplit', pick: 'worst', prompt: 'Separate the cards into two piles: choose the first pile', data: { three } });
        },
        onSplit: (fx, ctx, pile1) => {
          const pile2 = ctx.data.three.filter(id => !pile1.includes(id));
          fx.ask(ctx.controller, [pile1, pile2], 'onPile', 'Choose the pile to put into your hand', ctx.data);
        },
        onPile: (fx, ctx, pile) => {
          for (const id of pile) fx.move(id, ['library'], 'hand');
          for (const id of ctx.data.three) if (!pile.includes(id)) fx.move(id, ['library'], 'libraryBottom');
        },
      },
      ultimate: {
        kind: 'activated', loyalty: -8,
        resolve: (fx, ctx) => {
          const own = fx.library(ctx.controller).filter(c => !fx.isCardType(c, 'Land')).map(c => c.id);
          if (!own.length) { ultimateTheirs(fx, ctx, []); return; }
          fx.chooseCards(ctx.controller, own, { min: 0, max: 1, cont: 'onOwn', pick: 'best', prompt: 'Search your library for a nonland card to exile' });
        },
        onOwn: (fx, ctx, ids) => ultimateTheirs(fx, ctx, ids),
        onTheirs: (fx, ctx, ids) => {
          const opp = fx.opponentOf(ctx.controller);
          for (const id of ids) fx.move(id, ['library'], 'exile');
          fx.shuffle(opp);
          jaceCastNext(fx, ctx, [...ctx.data.exiled, ...ids]);
        },
        onFreeCast: (fx, ctx, option) => {
          const [id, ...rest] = ctx.data.queue;
          if (option !== 'decline') fx.castFree(id, option.face, option.targets, option.modes);
          jaceCastNext(fx, ctx, rest);
        },
      },
    },
  },

  // "Surveil 1. / Draw a card."
  Consider: {
    complete: true,
    spell: {
      targets: [],
      resolve: (fx, ctx) => fx.surveil(ctx.controller, 1, 'onSurveil'),
      onSurveil: (fx, ctx) => fx.draw(ctx.controller, 1),
    },
  },

  // "Casualty 1 / Counter target spell unless its controller pays {2}."
  //  (Casualty — sacrifice as an additional cost, then copy the spell — is engine-level.)
  'Make Disappear': {
    complete: true,
    casualty: 1,
    spell: {
      targets: ['spell'],
      resolve: (fx, ctx) => { const it = fx.stackItem(ctx.targets[0].id); counterUnlessPays(fx, it.sid, it.controller, '{2}'); },
      onPayOrCounter,
    },
  },

  // "Counter target spell."
  Counterspell: {
    complete: true,
    spell: { targets: ['spell'], resolve: (fx, ctx) => fx.counter(ctx.targets[0].id) },
  },

  // "Look at the top X cards of your library, where X is the amount of mana spent to cast this
  //  spell. Put two of them into your hand and the rest on the bottom of your library in a random
  //  order. / Flashback {5}{U}{U}"
  'Memory Deluge': {
    complete: true,
    altCosts: [{ kind: 'flashback', cost: '{5}{U}{U}', zones: ['graveyard'] }],
    spell: {
      targets: [],
      resolve: (fx, ctx) => {
        const top = fx.library(ctx.controller).slice(0, ctx.manaSpent).map(c => c.id);
        if (!top.length) return;
        const k = Math.min(2, top.length);
        fx.chooseCards(ctx.controller, top, { min: k, max: k, cont: 'onPick', pick: 'best', prompt: 'Put two of them into your hand', data: { top } });
      },
      onPick: (fx, ctx, ids) => {
        for (const id of ids) fx.move(id, ['library'], 'hand');
        fx.bottomRandom(ctx.controller, ctx.data.top.filter(id => !ids.includes(id)));
      },
    },
  },

  // "Return target creature to its owner's hand. If its mana value was 3 or less, scry 1."
  'Fading Hope': {
    complete: true,
    spell: {
      targets: ['creature'],
      resolve: (fx, ctx) => {
        const mv = fx.mv(fx.find(ctx.targets[0].id));
        fx.bounce(ctx.targets[0].id);
        if (mv <= 3) fx.scry(ctx.controller, 1);
      },
    },
  },

  // "Look at the top four cards of your library. Put one of them into your hand and the rest on
  //  the bottom of your library in any order."  (The rest keep their order.)
  Impulse: {
    complete: true,
    spell: {
      targets: [],
      resolve: (fx, ctx) => {
        const four = fx.library(ctx.controller).slice(0, 4).map(c => c.id);
        if (four.length) fx.chooseCards(ctx.controller, four, { min: 1, max: 1, cont: 'onPick', pick: 'best', prompt: 'Put one into your hand', data: { four } });
      },
      onPick: (fx, ctx, ids) => {
        fx.move(ids[0], ['library'], 'hand');
        for (const id of ctx.data.four) if (id !== ids[0]) fx.move(id, ['library'], 'libraryBottom');
      },
    },
  },

  // "Whenever you cast a noncreature spell, create an X/X blue Shark creature token with flying,
  //  where X is that spell's mana value. / Cycling {X}{1}{U} / When you cycle this card, create
  //  an X/X blue Shark creature token with flying."
  'Shark Typhoon': {
    complete: true,
    abilities: {
      shark: {
        kind: 'trigger', on: 'cast', match: (s, ev, c) => ev.player === c.controller && ev.noncreature,
        resolve: (fx, ctx) => fx.createToken(ctx.controller, SHARK(ctx.ev.mv)),
      },
      cycling: {
        kind: 'activated', zone: 'hand', cost: '{X}{1}{U}', discardSelf: true, cycling: true,
        resolve: (fx, ctx) => fx.draw(ctx.controller, 1),
      },
      cycleShark: {
        kind: 'trigger', zone: 'graveyard', on: 'cycle', match: (s, ev, c) => ev.cardId === c.id,
        resolve: (fx, ctx) => fx.createToken(ctx.controller, SHARK(ctx.ev.x)),
      },
    },
  },

  // Creature: "Flash / Flying / This creature can block only creatures with flying."
  // Petty Theft {1}{U} Instant — Adventure: "Return target nonland permanent an opponent controls
  //  to its owner's hand."
  'Brazen Borrower': {
    complete: true,
    static: { blocksOnlyFlyers: true },
    adventure: {
      targets: [{ perm: (s, c, ctrl, src, h) => !h.isType(c, 'Land') && c.controller !== ctrl }],
      resolve: (fx, ctx) => fx.bounce(ctx.targets[0].id),
    },
  },

  // "Flash / This spell can't be countered. / Whenever you cast a spell, choose up to one —
  //  • Return target spell you don't control to its owner's hand. • Return target nonland
  //  permanent to its owner's hand."
  'Hullbreaker Horror': {
    complete: true,
    static: { cantBeCountered: true },
    abilities: {
      bounce: {
        kind: 'trigger', on: 'cast', match: (s, ev, c) => ev.player === c.controller,
        modes: [
          { label: 'No mode', targets: [], resolve: () => {} },
          { label: "Return target spell you don't control to its owner's hand", targets: [SPELL_YOU_DONT_CONTROL], resolve: (fx, ctx) => fx.spellToHand(ctx.targets[0].id) },
          { label: "Return target nonland permanent to its owner's hand", targets: [{ perm: (s, c, ctrl, src, h) => !h.isType(c, 'Land') }], resolve: (fx, ctx) => fx.bounce(ctx.targets[0].id) },
        ],
      },
    },
  },

  // "If you control two or more other lands, this land enters tapped. / {T}: Add {U}. / {5}{U}:
  //  Until end of turn, this land becomes a 7/7 blue Giant creature with ward {3}. It's still a
  //  land."  (Ward {3}: "Whenever it becomes the target of a spell or ability an opponent
  //  controls, counter it unless that player pays {3}.")
  'Hall of Storm Giants': {
    complete: true,
    static: {
      etbTapped: (s, card, controller, h) => s.battlefield.filter(c => c.controller === controller && c.id !== card.id && h.isType(c, 'Land')).length >= 2,
    },
    abilities: {
      animate: {
        kind: 'activated', cost: '{5}{U}',
        resolve: (fx, ctx) => fx.addMod(ctx.sourceId, { types: ['Creature'], subtypes: ['Giant'], colors: ['U'], setPT: [7, 7], grant: ['Hall of Storm Giants#ward'] }),
      },
      ward: {
        kind: 'trigger', granted: true, on: 'becomesTarget', match: (s, ev, c) => ev.targetId === c.id && ev.controller !== c.controller,
        resolve: (fx, ctx) => counterUnlessPays(fx, ctx.ev.stackId, ctx.ev.controller, '{3}'),
        onPayOrCounter,
      },
    },
  },

  // ─── Azorius Control ────────────────────────────────────────────────────────
  // The Wandering Emperor, Shark Typhoon, Memory Deluge, Island, Plains: done earlier.

  // "+1: Draw a card. At the beginning of the next end step, untap up to two lands. / −3: Put
  //  target nonland permanent into its owner's library third from the top. / −8: You get an
  //  emblem with 'Whenever you draw a card, exile target permanent an opponent controls.'"
  'Teferi, Hero of Dominaria': {
    complete: true,
    abilities: {
      plus: {
        kind: 'activated', loyalty: +1,
        resolve: (fx, ctx) => { fx.draw(ctx.controller, 1); fx.delayed('end', 'Teferi, Hero of Dominaria#untapLands'); },
      },
      // The +1's delayed trigger ("up to two lands": any lands, not targeted).
      untapLands: {
        kind: 'delayed',
        resolve: (fx, ctx) => {
          const tapped = fx.state.battlefield.filter(c => c.tapped && fx.isType(c, 'Land')).map(c => c.id);
          if (tapped.length) fx.chooseCards(ctx.controller, tapped, { min: 0, max: 2, cont: 'onUntap', pick: 'best', prompt: 'Untap up to two lands' });
        },
        onUntap: (fx, ctx, ids) => { for (const id of ids) fx.untap(id); },
      },
      tuck: {
        kind: 'activated', loyalty: -3,
        targets: [{ perm: (s, c, ctrl, src, h) => !h.isType(c, 'Land') }],
        resolve: (fx, ctx) => fx.tuck(ctx.targets[0].id, 2),
      },
      ultimate: { kind: 'activated', loyalty: -8, resolve: (fx, ctx) => fx.emblem(ctx.controller, 'Teferi, Hero of Dominaria#emblemExile') },
      // The emblem's ability (detached: Teferi himself doesn't have it).
      emblemExile: {
        kind: 'trigger', detached: true, on: 'draw', match: (s, ev, c) => ev.player === c.controller,
        targets: [{ perm: (s, c, ctrl) => c.controller !== ctrl }],
        resolve: (fx, ctx) => fx.exile(ctx.targets[0].id),
      },
    },
  },

  // "Each opponent can cast spells only any time they could cast a sorcery. / +1: Until your
  //  next turn, you may cast sorcery spells as though they had flash. / −3: Return up to one
  //  target artifact, creature, or enchantment to its owner's hand. Draw a card."
  'Teferi, Time Raveler': {
    complete: true,
    static: { opponentsSorcerySpeed: true },
    abilities: {
      plus: { kind: 'activated', loyalty: +1, resolve: (fx) => fx.timedEffect('sorceryFlash') },
      bounce: {
        kind: 'activated', loyalty: -3,
        targets: [{ upTo: true, perm: (s, c, ctrl, src, h) => ['Artifact', 'Creature', 'Enchantment'].some(t => h.isType(c, t)) }],
        resolve: (fx, ctx) => { if (ctx.targets[0]) fx.bounce(ctx.targets[0].id); fx.draw(ctx.controller, 1); },
      },
    },
  },

  // "+1: Create three 1/1 white Soldier creature tokens. / −3: Destroy all creatures with power
  //  4 or greater. / −7: You get an emblem with 'Creatures you control get +2/+2 and have flying.'"
  "Elspeth, Sun's Champion": {
    complete: true,
    abilities: {
      soldiers: { kind: 'activated', loyalty: +1, resolve: (fx, ctx) => { for (let i = 0; i < 3; i++) fx.createToken(ctx.controller, SOLDIER); } },
      wipe: {
        kind: 'activated', loyalty: -3,
        botWants: (s, p, a, h) => wipeWorthIt(s, p, s.battlefield.filter(c => h.isType(c, 'Creature') && h.powerOf(c) >= 4)),
        resolve: (fx) => { for (const c of fx.creatures().filter(x => fx.powerOf(x) >= 4)) fx.destroy(c.id); },
      },
      ultimate: { kind: 'activated', loyalty: -7, resolve: (fx, ctx) => fx.emblem(ctx.controller, 'creaturesPlus2Flying') },
    },
  },

  // "Counter target spell. You gain 3 life."
  Absorb: {
    complete: true,
    spell: { targets: ['spell'], resolve: (fx, ctx) => { fx.counter(ctx.targets[0].id); fx.gainLife(ctx.controller, 3); } },
  },

  // "This spell can't be countered. / Counter target noncreature spell."
  "Dovin's Veto": {
    complete: true,
    static: { cantBeCountered: true },
    spell: {
      targets: [{ spell: (s, it, ctrl, src, h) => it.kind === 'spell' && !h.spellTypes(it).includes('Creature') }],
      resolve: (fx, ctx) => fx.counter(ctx.targets[0].id),
    },
  },

  // "This spell can't be countered. / Destroy all creatures."
  'Supreme Verdict': {
    complete: true,
    static: { cantBeCountered: true },
    spell: {
      targets: [],
      botWants: (s, p, a, h) => wipeWorthIt(s, p, s.battlefield.filter(c => h.isType(c, 'Creature'))),
      resolve: (fx) => { for (const c of fx.creatures()) fx.destroy(c.id); },
    },
  },

  // "Choose one or more — • Exile all artifacts. • Exile all creatures. • Exile all
  //  enchantments. • Exile all graveyards."
  Farewell: {
    complete: true,
    spell: {
      targets: [],
      modes: ['Exile all artifacts', 'Exile all creatures', 'Exile all enchantments', 'Exile all graveyards'],
      // Bots: only modes that take more from the opponent than from us.
      botWants: (s, p, a, h) => a.modes.every(m => {
        if (m === 3) return s.players[1 - p].graveyard.length > s.players[p].graveyard.length;
        return wipeWorthIt(s, p, s.battlefield.filter(c => h.isType(c, FAREWELL_TYPES[m])));
      }),
      resolve: (fx, ctx) => {
        const types = FAREWELL_TYPES.filter((t, i) => ctx.modes.includes(i));
        const doomed = fx.state.battlefield.filter(c => types.some(t => fx.isType(c, t))).map(c => c.id);
        for (const id of doomed) fx.exile(id); // all at once: chosen before any leaves
        if (ctx.modes.includes(3)) for (const c of fx.graveyardCards()) fx.exileFromGraveyard(c.id);
      },
    },
  },

  // "Flash / When this enchantment enters, scry 2, then draw a card. / {2}{U}, Sacrifice this
  //  enchantment: Scry 2."
  'Omen of the Sea': {
    complete: true,
    abilities: {
      etb: {
        kind: 'trigger', on: 'etb', match: (s, ev, c) => ev.cardId === c.id,
        resolve: (fx, ctx) => fx.scry(ctx.controller, 2, 'onScry'),
        onScry: (fx, ctx) => fx.draw(ctx.controller, 1),
      },
      scry: { kind: 'activated', cost: '{2}{U}', sacrifice: true, resolve: (fx, ctx) => fx.scry(ctx.controller, 2) },
    },
  },

  // "Destroy target creature, enchantment, or planeswalker. Its controller creates two Map tokens."
  'Get Lost': {
    complete: true,
    spell: {
      targets: [{ perm: (s, c, ctrl, src, h) => ['Creature', 'Enchantment', 'Planeswalker'].some(t => h.isType(c, t)) }],
      resolve: (fx, ctx) => {
        const t = fx.find(ctx.targets[0].id);
        const controller = t.controller;
        fx.destroy(t.id);
        fx.createToken(controller, MAP);
        fx.createToken(controller, MAP);
      },
    },
  },

  // "{2}, {T}: You gain 5 life. Shuffle this artifact and your graveyard into their owner's library."
  'Elixir of Immortality': {
    complete: true,
    abilities: {
      life: {
        kind: 'activated', cost: '{2}', tap: true,
        botWants: (s, p) => s.players[p].life <= 12 || s.players[p].library.length <= 5,
        resolve: (fx, ctx) => {
          fx.gainLife(ctx.controller, 5);
          const me = fx.sourcePermanent();
          if (me) fx.tuck(me.id, 0);
          for (const c of fx.graveyardCards(c => c.owner === ctx.controller)) fx.move(c.id, ['graveyard'], 'libraryTop');
          fx.shuffle(ctx.controller);
        },
      },
    },
  },

  // "({T}: Add {W} or {U}.) / As this land enters, you may pay 2 life. If you don't, it enters tapped."
  'Hallowed Fountain': { complete: true, static: { etbPayLife: 2 } },

  // "This land enters tapped unless you control a Plains or an Island. / {T}: Add {W} or {U}."
  'Glacial Fortress': {
    complete: true,
    static: {
      etbTapped: (s, card, controller, h) => !s.battlefield.some(c => c.controller === controller && c.id !== card.id
        && h.isType(c, 'Land') && (h.subtypes(c).includes('Plains') || h.subtypes(c).includes('Island'))),
    },
  },

  // "This land enters tapped unless you control two or more other lands. / {T}: Add {W} or {U}."
  'Deserted Beach': {
    complete: true,
    static: {
      etbTapped: (s, card, controller, h) => s.battlefield.filter(c => c.controller === controller && c.id !== card.id && h.isType(c, 'Land')).length < 2,
    },
  },

  // "This land enters tapped. / {T}: Add {W} or {U}. / {3}{W}{U}: Until end of turn, this land
  //  becomes a 4/4 white and blue Elemental creature with flying and vigilance. It's still a land."
  'Celestial Colonnade': {
    complete: true,
    static: { etbTapped: () => true },
    abilities: {
      animate: {
        kind: 'activated', cost: '{3}{W}{U}',
        resolve: (fx, ctx) => fx.addMod(ctx.sourceId, { types: ['Creature'], subtypes: ['Elemental'], colors: ['W', 'U'], setPT: [4, 4], keywords: ['flying', 'vigilance'] }),
      },
    },
  },

  // "{T}: Add {C}. / {T}: Add {W} or {U}. This land deals 1 damage to you."  (The payment
  //  solver uses its {C} first; making {W}/{U} for a colored symbol deals the damage.)
  'Adarkar Wastes': { complete: true, static: { painColors: ['W', 'U'] } },

  // ─── Boros Burn ─────────────────────────────────────────────────────────────
  // Bonecrusher Giant, Skewer the Critics, Play with Fire, Light Up the Stage, Den of the
  // Bugbear: see Red Aggro. Mountain / Plains: basic lands.

  // "Haste / Whenever this creature deals combat damage to a player, that player creates a 0/1
  //  colorless Goblin Construct artifact creature token with 'This token can't block' and 'At
  //  the beginning of your upkeep, this token deals 1 damage to you.'"
  'Relic Robber': {
    complete: true,
    abilities: {
      gift: {
        kind: 'trigger', on: 'playerDamaged', match: (s, ev, c) => ev.sourceId === c.id && ev.combat,
        resolve: (fx, ctx) => fx.createToken(ctx.ev.player, GOBLIN_CONSTRUCT),
      },
    },
  },

  // "Lightning Helix deals 3 damage to any target and you gain 3 life."
  'Lightning Helix': {
    complete: true,
    spell: {
      targets: ['any'],
      resolve: (fx, ctx) => { fx.damage(ctx.source, ctx.targets[0], 3); fx.gainLife(ctx.controller, 3); },
    },
  },

  // "Choose one — • Boros Charm deals 4 damage to target player or planeswalker. • Permanents
  //  you control gain indestructible until end of turn. • Target creature gains double strike
  //  until end of turn."
  'Boros Charm': {
    complete: true,
    spell: {
      chooseOne: true,
      modes: [
        { text: '4 damage to target player or planeswalker', targets: ['playerOrPlaneswalker'] },
        { text: 'Permanents you control gain indestructible until end of turn', targets: [] },
        { text: 'Target creature gains double strike until end of turn', targets: [{ beneficial: true, ...CREATURE }] },
      ],
      // Bots: burn any time; indestructible in response to something; double strike on an attacker.
      botWants: (s, p, a) => {
        const m = a.modes[0];
        if (m === 1) return s.stack.length > 0;
        if (m === 2) return !!(s.combat && s.active === p && s.combat.attackers.some(at => at.id === a.targets[0].id));
        return true;
      },
      resolve: (fx, ctx) => {
        const m = ctx.modes[0];
        if (m === 0) fx.damage(ctx.source, ctx.targets[0], 4);
        else if (m === 1) { for (const c of fx.state.battlefield.filter(x => x.controller === ctx.controller)) fx.addMod(c.id, { keywords: ['indestructible'] }); }
        else fx.pump(ctx.targets[0].id, 0, 0, ['double strike']);
      },
    },
  },

  // "Lava Spike deals 3 damage to target player or planeswalker."
  'Lava Spike': {
    complete: true,
    spell: { targets: ['playerOrPlaneswalker'], resolve: (fx, ctx) => fx.damage(ctx.source, ctx.targets[0], 3) },
  },

  // "+1: Exile the top card of your library. You may cast that card. If you don't, Chandra deals
  //  2 damage to each opponent. / +1: Add {R}{R}. / −3: Chandra deals 4 damage to target
  //  creature. / −7: You get an emblem with 'Whenever you cast a spell, this emblem deals 5
  //  damage to any target.'"
  // The card is cast while the ability resolves, paying its costs; timing is ignored (ruling).
  'Chandra, Torch of Defiance': {
    complete: true,
    abilities: {
      exile: {
        kind: 'activated', loyalty: +1,
        resolve: (fx, ctx) => {
          const top = fx.library(ctx.controller)[0];
          if (!top) { chandraPing(fx, ctx); return; } // nothing to cast → "if you don't"
          fx.move(top.id, ['library'], 'exile');
          const opts = fx.paidCastOptions(top.id);
          if (!opts.length) { chandraPing(fx, ctx); return; }
          fx.ask(ctx.controller, [...opts, 'decline'], 'onCast', `Cast ${top.name}?`, { cardId: top.id });
        },
        onCast: (fx, ctx, option) => {
          if (option !== 'decline' && fx.castPaid(ctx.data.cardId, option)) return;
          chandraPing(fx, ctx);
        },
      },
      mana: { kind: 'activated', loyalty: +1, resolve: (fx, ctx) => fx.addMana(ctx.controller, 'R', 2) },
      bolt: { kind: 'activated', loyalty: -3, targets: ['creature'], resolve: (fx, ctx) => fx.damage(ctx.source, ctx.targets[0], 4) },
      ultimate: { kind: 'activated', loyalty: -7, resolve: (fx, ctx) => fx.emblem(ctx.controller, 'Chandra, Torch of Defiance#emblemDamage') },
      // The emblem's ability (detached: Chandra herself doesn't have it).
      emblemDamage: {
        kind: 'trigger', detached: true, on: 'cast', match: (s, ev, c) => ev.player === c.controller, targets: ['any'],
        resolve: (fx, ctx) => fx.damage(emblemSource(ctx.controller, 'Chandra emblem'), ctx.targets[0], 5),
      },
    },
  },

  // "At the beginning of each player's upkeep, this enchantment deals 1 damage to them. /
  //  Whenever a player casts a spell, if no mana was spent to cast that spell, this enchantment
  //  deals 5 damage to that player. / {R}: Your opponents can't gain life this turn."
  'Roiling Vortex': {
    complete: true,
    abilities: {
      upkeep: {
        kind: 'trigger', on: 'upkeep',
        resolve: (fx, ctx) => fx.damage(ctx.source, { kind: 'player', player: ctx.ev.player }, 1),
      },
      freeSpell: {
        kind: 'trigger', on: 'cast', match: (s, ev) => ev.manaSpent === 0,
        resolve: (fx, ctx) => fx.damage(ctx.source, { kind: 'player', player: ctx.ev.player }, 5),
      },
      noLifeGain: {
        kind: 'activated', cost: '{R}',
        botWants: (s, p) => !s.timedEffects.some(e => e.kind === 'opponentsCantGainLife' && e.controller === p),
        resolve: (fx) => fx.timedEffect('opponentsCantGainLife', { eot: true }),
      },
    },
  },

  // "({T}: Add {R} or {W}.) As this land enters, you may pay 2 life. If you don't, it enters tapped."
  'Sacred Foundry': { complete: true, static: { etbPayLife: 2 } },

  // "This land enters tapped unless you control two or fewer other lands. / {T}: Add {R} or {W}."
  'Inspiring Vantage': {
    complete: true,
    static: {
      etbTapped: (s, card, controller, h) => s.battlefield.filter(c => c.controller === controller && c.id !== card.id && h.isType(c, 'Land')).length > 2,
    },
  },

  // "{T}: Add {C}. / {T}: Add {R} or {W}. This land deals 1 damage to you."
  'Battlefield Forge': { complete: true, static: { painColors: ['R', 'W'] } },

  // ─── Simic Control ──────────────────────────────────────────────────────────
  // Impulse, Counterspell, Tangle, Cultivate, Elixir of Immortality: done earlier.
  // Forest / Island: basic lands.

  // "This spell can't be countered. / At the beginning of each upkeep, create a 3/3 blue Serpent
  //  creature token named Koma's Coil. / Sacrifice another Serpent: Choose one — • Tap target
  //  permanent. Its activated abilities can't be activated this turn. • Koma gains
  //  indestructible until end of turn."
  'Koma, Cosmos Serpent': {
    complete: true,
    static: { cantBeCountered: true },
    abilities: {
      coil: { kind: 'trigger', on: 'upkeep', resolve: (fx, ctx) => fx.createToken(ctx.controller, KOMAS_COIL) },
      serpent: {
        kind: 'activated',
        sacrificeOther: (s, c, self, h) => h.subtypes(c).includes('Serpent'),
        modes: [
          {
            label: "Tap target permanent. Its activated abilities can't be activated this turn",
            targets: [{ perm: () => true }],
            resolve: (fx, ctx) => { fx.tap(ctx.targets[0].id); fx.addMod(ctx.targets[0].id, { cantActivate: true }); },
          },
          {
            label: 'Koma gains indestructible until end of turn',
            targets: [],
            resolve: (fx) => { const k = fx.sourcePermanent(); if (k) fx.addMod(k.id, { keywords: ['indestructible'] }); },
          },
        ],
        // Bots: tap a would-be blocker before attacking; indestructible when something is coming.
        botWants: (s, p, a, h) => {
          if (a.mode === 1) return s.stack.some(i => i.controller !== p) && !h.isIndestructible(h.find(a.cardId));
          const t = h.find(a.targets[0].id);
          return !!t && !t.tapped && h.isType(t, 'Creature') && s.active === p;
        },
      },
    },
  },

  // "Reach, vigilance, trample / Whenever this creature attacks or blocks, choose one — • Create
  //  a 3/3 green Beast creature token. • You gain 3 life. • Draw a card."
  'Elder Gargaroth': {
    complete: true,
    abilities: {
      attacks: { kind: 'trigger', on: 'attacks', match: (s, ev, c) => ev.attackerId === c.id, modes: GARGAROTH_MODES },
      blocks: { kind: 'trigger', on: 'blocks', match: (s, ev, c) => ev.blockerId === c.id, modes: GARGAROTH_MODES },
    },
  },

  // "+1: Until your next turn, prevent all damage that would be dealt to and dealt by target
  //  permanent an opponent controls. / −1: Draw a card. You may play an additional land this
  //  turn. / −5: You get an emblem with 'At the beginning of your end step, create a 9/9 blue
  //  Kraken creature token.'"
  'Kiora, the Crashing Wave': {
    complete: true,
    abilities: {
      prevent: {
        kind: 'activated', loyalty: +1,
        targets: [{ perm: (s, c, ctrl) => c.controller !== ctrl }],
        resolve: (fx, ctx) => fx.preventDamageToAndBy(ctx.targets[0].id),
      },
      draw: { kind: 'activated', loyalty: -1, resolve: (fx, ctx) => { fx.draw(ctx.controller, 1); fx.extraLandDrop(ctx.controller); } },
      ultimate: { kind: 'activated', loyalty: -5, resolve: (fx, ctx) => fx.emblem(ctx.controller, 'Kiora, the Crashing Wave#emblemKraken') },
      // The emblem's ability (detached: Kiora herself doesn't have it).
      emblemKraken: {
        kind: 'trigger', detached: true, on: 'endStep', match: (s, ev, c) => ev.player === c.controller,
        resolve: (fx, ctx) => fx.createToken(ctx.controller, KRAKEN),
      },
    },
  },

  // "Draw a card. You may put a land card from your hand onto the battlefield."
  'Growth Spiral': {
    complete: true,
    spell: {
      targets: [],
      resolve: (fx, ctx) => {
        fx.draw(ctx.controller, 1);
        const lands = fx.hand(ctx.controller).filter(c => fx.isCardType(c, 'Land')).map(c => c.id);
        if (lands.length) fx.chooseCards(ctx.controller, lands, { min: 0, max: 1, cont: 'onLand', pick: 'best', prompt: 'You may put a land card from your hand onto the battlefield' });
      },
      onLand: (fx, ctx, ids) => { if (ids.length) putLandFromHand(fx, ctx, ids[0]); },
      onShock,
    },
  },

  // "Choose one — • Target creature you control fights target creature you don't control.
  //  • Counter target noncreature spell unless its controller pays {3}."
  // (If either creature is an illegal target on resolution, neither deals or is dealt damage.)
  'Decisive Denial': {
    complete: true,
    spell: {
      chooseOne: true,
      modes: [
        { text: "Target creature you control fights target creature you don't control", targets: [PRIMAL_MINE, 'creatureYouDontControl'] },
        { text: 'Counter target noncreature spell unless its controller pays {3}', targets: [NONCREATURE_SPELL] },
      ],
      // Bots: fight only when ours kills theirs.
      botWants: (s, p, a, h) => {
        if (a.modes[0] !== 0) return true;
        const mine = h.find(a.targets[0].id), theirs = h.find(a.targets[1].id);
        return h.powerOf(mine) >= h.toughnessOf(theirs) - theirs.damage;
      },
      resolve: (fx, ctx) => {
        if (ctx.modes[0] === 0) {
          const [mine, theirs] = ctx.targets;
          if (fx.isLegalTarget(PRIMAL_MINE, mine) && fx.isLegalTarget('creatureYouDontControl', theirs)) fx.fight(mine.id, theirs.id);
          return;
        }
        const it = fx.stackItem(ctx.targets[0].id);
        counterUnlessPays(fx, it.sid, it.controller, '{3}');
      },
      onPayOrCounter,
    },
  },

  // "Choose one — • Target creature gets +3/+3 until end of turn. • Permanents you control gain
  //  hexproof until end of turn. • Return target creature to its owner's hand."
  'Simic Charm': {
    complete: true,
    spell: {
      chooseOne: true,
      modes: [
        { text: 'Target creature gets +3/+3 until end of turn', targets: [{ beneficial: true, ...CREATURE }] },
        { text: 'Permanents you control gain hexproof until end of turn', targets: [] },
        { text: "Return target creature to its owner's hand", targets: ['creature'] },
      ],
      // Bots: pump in combat; hexproof in response to the opponent; bounce any time.
      botWants: (s, p, a) => {
        const m = a.modes[0];
        if (m === 0) return !!s.combat && (s.combat.attackers.some(x => x.id === a.targets[0].id) || s.combat.blocks.some(b => b.blocker === a.targets[0].id));
        if (m === 1) return s.stack.some(i => i.controller !== p);
        return true;
      },
      resolve: (fx, ctx) => {
        const m = ctx.modes[0];
        if (m === 0) fx.pump(ctx.targets[0].id, 3, 3);
        else if (m === 1) { for (const c of fx.state.battlefield.filter(x => x.controller === ctx.controller)) fx.addMod(c.id, { keywords: ['hexproof'] }); }
        else fx.bounce(ctx.targets[0].id);
      },
    },
  },

  // "Return target nonland permanent you don't control to its owner's hand. / Overload {6}{U}
  //  (You may cast this spell for its overload cost. If you do, change 'target' in its text to 'each.')"
  'Cyclonic Rift': {
    complete: true,
    altCosts: [{ kind: 'overload', cost: '{6}{U}', spell: 'overload' }],
    spell: { targets: [NONLAND_YOU_DONT_CONTROL], resolve: (fx, ctx) => fx.bounce(ctx.targets[0].id) },
    overload: {
      targets: [],
      botWants: (s, p, a, h) => s.battlefield.filter(c => c.controller !== p && !h.isType(c, 'Land')).length >= 2,
      resolve: (fx, ctx) => {
        const each = fx.state.battlefield.filter(c => c.controller !== ctx.controller && !fx.isType(c, 'Land')).map(c => c.id);
        for (const id of each) fx.bounce(id);
      },
    },
  },

  // "({T}: Add {G} or {U}.) / As this land enters, you may pay 2 life. If you don't, it enters tapped."
  'Breeding Pool': { complete: true, static: { etbPayLife: 2 } },

  // "This land enters tapped unless you control a Forest or an Island. / {T}: Add {G} or {U}."
  'Hinterland Harbor': {
    complete: true,
    static: {
      etbTapped: (s, card, controller, h) => !s.battlefield.some(c => c.controller === controller && c.id !== card.id
        && h.isType(c, 'Land') && (h.subtypes(c).includes('Forest') || h.subtypes(c).includes('Island'))),
    },
  },

  // "{T}: Add {C}. / {T}: Add {G} or {U}. This land deals 1 damage to you."
  'Yavimaya Coast': { complete: true, static: { painColors: ['G', 'U'] } },

  // ─── Selesnya Midrange ──────────────────────────────────────────────────────
  // Birds of Paradise: flying + a mana ability of any color (cardDb) — no entry needed.
  // Collected Company: see Green Power. Forest / Plains: basic lands.

  // "Whenever an opponent casts a spell during your turn and when this creature dies, create a
  //  green and white Elemental creature token with 'This token's power and toughness are each
  //  equal to the number of creatures you control.'"
  'Voice of Resurgence': {
    complete: true,
    abilities: {
      cast: {
        kind: 'trigger', on: 'cast', match: (s, ev, c) => ev.player !== c.controller && s.active === c.controller,
        resolve: (fx, ctx) => fx.createToken(ctx.controller, VOICE_ELEMENTAL),
      },
      dies: { kind: 'trigger', on: 'dies', self: true, resolve: (fx, ctx) => fx.createToken(ctx.controller, VOICE_ELEMENTAL) },
    },
  },

  // "{3}{G}{W}: Monstrosity 1. / As long as this creature is monstrous, it has hexproof and indestructible."
  'Fleecemane Lion': {
    complete: true,
    static: { selfMods: (s, c) => (c.monstrous ? [{ keywords: ['hexproof', 'indestructible'] }] : []) },
    abilities: {
      monstrosity: {
        kind: 'activated', cost: '{3}{G}{W}',
        botWants: (s, p, a, h) => !h.find(a.cardId).monstrous,
        resolve: (fx) => { const c = fx.sourcePermanent(); if (c) fx.monstrosity(c.id, 1); },
      },
    },
  },

  // "This spell can't be countered. / If a spell or ability an opponent controls causes you to
  //  discard this card, put it onto the battlefield instead of putting it into your graveyard."
  'Loxodon Smiter': { complete: true, static: { cantBeCountered: true, opponentDiscardToBattlefield: true } },

  // "Trample / Burrowguard Mentor's power and toughness are each equal to the number of creatures you control."
  'Burrowguard Mentor': { complete: true, static: { power: creaturesYouControl, toughness: creaturesYouControl } },

  // "Flying / Sacrifice this creature: Creatures you control gain indestructible until end of turn."
  'Selfless Spirit': {
    complete: true,
    abilities: {
      protect: {
        kind: 'activated', sacrifice: true,
        botWants: (s, p, a, h) => opponentActing(s, p) && s.battlefield.filter(c => c.controller === p && h.isType(c, 'Creature')).length >= 3,
        resolve: (fx, ctx) => teamGains(fx, ctx, ['indestructible'], true),
      },
    },
  },

  // "Create a 5/5 green Wurm creature token with trample."
  'Advent of the Wurm': {
    complete: true,
    spell: { targets: [], resolve: (fx, ctx) => fx.createToken(ctx.controller, WURM) },
  },

  // "Choose one — • Target creature gets +2/+2 and gains trample until end of turn. • Exile
  //  target creature with power 5 or greater. • Create a 2/2 white Knight creature token with vigilance."
  'Selesnya Charm': {
    complete: true,
    spell: {
      chooseOne: true,
      modes: [
        { text: 'Target creature gets +2/+2 and gains trample until end of turn', targets: [{ beneficial: true, ...CREATURE }] },
        { text: 'Exile target creature with power 5 or greater', targets: [{ perm: (s, c, ctrl, src, h) => h.isType(c, 'Creature') && h.powerOf(c) >= 5 }] },
        { text: 'Create a 2/2 white Knight creature token with vigilance', targets: [] },
      ],
      // Bots: pump in combat; exile only the opponent's creatures; a Knight any time.
      botWants: (s, p, a, h) => {
        const m = a.modes[0];
        if (m === 0) return !!s.combat && (s.combat.attackers.some(x => x.id === a.targets[0].id) || s.combat.blocks.some(b => b.blocker === a.targets[0].id));
        if (m === 1) return h.find(a.targets[0].id).controller !== p;
        return true;
      },
      resolve: (fx, ctx) => {
        const m = ctx.modes[0];
        if (m === 0) fx.pump(ctx.targets[0].id, 2, 2, ['trample']);
        else if (m === 1) fx.exile(ctx.targets[0].id);
        else fx.createToken(ctx.controller, KNIGHT_VIGILANCE);
      },
    },
  },

  // "Permanents you control gain hexproof and indestructible until end of turn."
  'Heroic Intervention': {
    complete: true,
    spell: {
      targets: [],
      botWants: (s, p) => opponentActing(s, p),
      resolve: (fx, ctx) => teamGains(fx, ctx, ['hexproof', 'indestructible'], false),
    },
  },

  // "Creatures you control get +1/+1."
  'Anthem of Champions': {
    complete: true,
    static: { anthem: (s, src, c) => (c.controller === src.controller ? { power: 1, toughness: 1 } : null) },
  },

  // "+1: Put a +1/+1 counter on each of up to two target creatures. / −2: Return target creature
  //  card with mana value 2 or less from your graveyard to the battlefield. / −7: You get an
  //  emblem with 'At the beginning of your end step, create three 1/1 white Cat creature tokens with lifelink.'"
  'Ajani, Adversary of Tyrants': {
    complete: true,
    abilities: {
      counters: {
        kind: 'activated', loyalty: +1, targets: [AJANI_CREATURE, AJANI_CREATURE],
        resolve: (fx, ctx) => { for (const t of ctx.targets) if (t && fx.isLegalTarget(AJANI_CREATURE, t)) fx.addCounter(t.id, '+1/+1', 1); },
      },
      raise: {
        kind: 'activated', loyalty: -2, beneficial: true,
        targets: [{ card: (s, c, ctrl, src, h) => c.owner === ctrl && h.isCardType(c, 'Creature') && h.mv(c) <= 2 }],
        resolve: (fx, ctx) => fx.graveyardToBattlefield(ctx.targets[0].id, { controller: ctx.controller }),
      },
      ultimate: { kind: 'activated', loyalty: -7, resolve: (fx, ctx) => fx.emblem(ctx.controller, 'Ajani, Adversary of Tyrants#emblemCats') },
      // The emblem's ability (detached: Ajani himself doesn't have it).
      emblemCats: {
        kind: 'trigger', detached: true, on: 'endStep', match: (s, ev, c) => ev.player === c.controller,
        resolve: (fx, ctx) => { for (let i = 0; i < 3; i++) fx.createToken(ctx.controller, CAT_LIFELINK); },
      },
    },
  },

  // "({T}: Add {G} or {W}.) / As this land enters, you may pay 2 life. If you don't, it enters tapped."
  'Temple Garden': { complete: true, static: { etbPayLife: 2 } },

  // "This land enters tapped unless you control a Forest or a Plains. / {T}: Add {G} or {W}."
  'Sunpetal Grove': {
    complete: true,
    static: {
      etbTapped: (s, card, controller, h) => !s.battlefield.some(c => c.controller === controller && c.id !== card.id
        && h.isType(c, 'Land') && (h.subtypes(c).includes('Forest') || h.subtypes(c).includes('Plains'))),
    },
  },

  // "This land enters tapped unless you control two or fewer other lands. / {T}: Add {G} or {W}."
  'Razorverge Thicket': {
    complete: true,
    static: {
      etbTapped: (s, card, controller, h) => s.battlefield.filter(c => c.controller === controller && c.id !== card.id && h.isType(c, 'Land')).length > 2,
    },
  },

  // "{T}: Add {C}. / {2}{G}{W}, {T}: Put a +1/+1 counter on each creature you control."
  'Gavony Township': {
    complete: true,
    abilities: {
      grow: {
        kind: 'activated', cost: '{2}{G}{W}', tap: true,
        botWants: (s, p, a, h) => s.battlefield.filter(c => c.controller === p && h.isType(c, 'Creature')).length >= 2,
        resolve: (fx, ctx) => { for (const c of fx.creatures().filter(x => x.controller === ctx.controller)) fx.addCounter(c.id, '+1/+1', 1); },
      },
    },
  },

  // ─── Tokens with abilities ──────────────────────────────────────────────────
  // Ugin's Spirit: "When that token leaves the battlefield, put the exiled card into your hand."
  'token:VoiceElemental': { complete: true, static: { power: creaturesYouControl, toughness: creaturesYouControl } },
  'token:UginSpirit': {
    abilities: {
      returnCard: {
        kind: 'trigger', on: 'ltb',
        resolve: (fx, ctx) => { for (const e of (ctx.ev.linked && ctx.ev.linked.exiled) || []) fx.move(e.id, ['exile'], 'hand'); },
      },
    },
  },
  // Goblin Construct (Relic Robber): "This token can't block" and "At the beginning of your
  // upkeep, this token deals 1 damage to you."
  'token:GoblinConstruct': {
    static: { cantBlock: true },
    abilities: {
      upkeep: {
        kind: 'trigger', on: 'upkeep', match: (s, ev, c) => ev.player === c.controller,
        resolve: (fx, ctx) => fx.damage(ctx.source, { kind: 'player', player: ctx.controller }, 1),
      },
    },
  },
  // Map: "{1}, {T}, Sacrifice this token: Target creature you control explores. Activate only as a sorcery."
  'token:Map': {
    abilities: {
      explore: {
        kind: 'activated', cost: '{1}', tap: true, sacrifice: true, sorcerySpeed: true, beneficial: true,
        targets: [{ perm: (s, c, ctrl, src, h) => h.isType(c, 'Creature') && c.controller === ctrl }],
        resolve: (fx, ctx) => explore(fx, ctx, ctx.targets[0].id),
        onExplore,
      },
    },
  },
  // Clue: "{2}, Sacrifice this token: Draw a card."
  'token:Clue': {
    abilities: {
      draw: { kind: 'activated', cost: '{2}', sacrifice: true, resolve: (fx, ctx) => fx.draw(ctx.controller, 1) },
    },
  },

  // ─── M1 proof set ───────────────────────────────────────────────────────────
  // "Lightning Strike deals 3 damage to any target."
  'Lightning Strike': {
    complete: true,
    spell: { targets: ['any'], resolve: (fx, ctx) => fx.damage(ctx.source, ctx.targets[0], 3) },
  },
  // "Destroy target creature. You lose 2 life."
  'Infernal Grasp': {
    complete: true,
    spell: { targets: ['creature'], resolve: (fx, ctx) => { fx.destroy(ctx.targets[0].id); fx.loseLife(ctx.controller, 2); } },
  },
  // "Destroy target creature or planeswalker."
  "Hero's Downfall": {
    complete: true,
    spell: { targets: ['creatureOrPlaneswalker'], resolve: (fx, ctx) => fx.destroy(ctx.targets[0].id) },
  },
  // "Exile target creature or planeswalker. You gain 2 life."
  "Vraska's Contempt": {
    complete: true,
    spell: { targets: ['creatureOrPlaneswalker'], resolve: (fx, ctx) => { fx.exile(ctx.targets[0].id); fx.gainLife(ctx.controller, 2); } },
  },
  // "You draw two cards and lose 2 life."
  "Night's Whisper": {
    complete: true,
    spell: { targets: [], resolve: (fx, ctx) => { fx.draw(ctx.controller, 2); fx.loseLife(ctx.controller, 2); } },
  },
  // "Destroy all creatures. They can't be regenerated."
  Damnation: {
    complete: true,
    spell: { targets: [], resolve: (fx) => { for (const c of fx.creatures()) fx.destroy(c.id); } },
  },
};
