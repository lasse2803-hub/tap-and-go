#!/usr/bin/env node
/**
 * Mutation test for the rules engine: injects deliberate rules bugs one at a time and
 * checks that the engine test suite FAILS for each. A test suite that stays green when
 * the rules are broken is worthless — this proves ours isn't.
 *
 *   npm run mutation-test
 *
 * Every mutated file is restored afterwards (also on crash). When engine code changes
 * and a pattern no longer matches, the script reports it ("pattern not found") — update
 * the pattern rather than dropping the mutation.
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const GAME = path.join(ROOT, 'server/engine/game.js');
const CARDS = path.join(ROOT, 'server/engine/cards/index.js');
const MANA = path.join(ROOT, 'server/engine/mana.js');
const CARDDB = path.join(ROOT, 'server/engine/cardDb.js');
const TESTS = 'node --test test/engine.test.js test/engine.redaggro.test.js test/engine.whiteknight.test.js test/engine.blackdevotion.test.js test/engine.monogreen.test.js test/engine.greenpower.test.js test/engine.bluecontrol.test.js test/engine.azorius.test.js test/engine.boros.test.js test/engine.simic.test.js test/engine.selesnya.test.js';

const MUTATIONS = [
  // ── Core rules (M1) ──
  [GAME, 'trample excess not dealt', 'if (rem > 0 && trample && defTarget) dmg.push({ source: A, target: defTarget, n: rem });', ''],
  [GAME, 'first strike ignored', 'if (firstStrikeStep) return fs || ds;', 'if (firstStrikeStep) return false;'],
  [GAME, "summoning sickness ignored", "&& (!c.sick || hasKw(c, 'haste')) && !hasKw(c, 'defender') && !restricted(s, c, 'cantAttack')", "&& !hasKw(c, 'defender') && !restricted(s, c, 'cantAttack')"],
  [GAME, 'resolved spell vanishes', 'else s.players[card.owner][zone].push(card);', 'else {}'],
  [GAME, 'deathtouch not lethal', '(c.deathtouched && c.damage > 0)', 'false'],
  [GAME, 'flying evasion removed', "if (hasKw(attacker, 'flying') && !hasKw(blocker, 'flying') && !hasKw(blocker, 'reach')) return false;", ''],
  [GAME, 'two lands per turn allowed', 's.players[p].landsPlayed < 1 + s.players[p].extraLands;', 's.players[p].landsPlayed < 2 + s.players[p].extraLands;'],
  [GAME, 'legend rule off', 'if (!baseChar(c).isLegendary) continue;', 'continue;'],
  [GAME, "lifelink off", "if (source && hasKw(source, 'lifelink')) {", "if (false) {"],
  [GAME, 'stack resolves bottom first', 'const item = s.stack[s.stack.length - 1];', 'const item = s.stack[0];'],
  // ── M2 machinery ──
  [GAME, 'prowess triggers on creature spells', 'match: (s, ev, c) => ev.player === c.controller && ev.noncreature,', 'match: (s, ev, c) => ev.player === c.controller,'],
  [GAME, "until-end-of-turn effects never end", "c.mods = modsOf(c).filter(m => m.until !== 'eot' && modActive(s, c, m));", "c.mods = modsOf(c).filter(m => modActive(s, c, m));"],
  [GAME, 'delayed end-of-combat triggers never fire', 'for (const d of due) s.triggerQueue.push(', 'for (const d of []) s.triggerQueue.push('],
  [GAME, 'adventure goes to graveyard', "if (item.face === 'adventure' && resolved && !item.copy && item.alt !== 'flashback') {", 'if (false) {'],
  [GAME, 'spectacle always available', 'spectacle: (s, p) => s.players[1 - p].lostLifeThisTurn,', 'spectacle: () => true,'],
  [GAME, 'impulse draw expires a turn early', 'const untilTurn = s.active === p ? s.turn + 2 : s.turn + 1;', 'const untilTurn = s.turn + 1;'],
  [GAME, "enters-tapped ignored", "if (st.etbTapped && st.etbTapped(s, card, controller, helpers(s))) card.tapped = true;", ""],
  [GAME, "can't block ignored", "&& !staticSays(s, c, 'cantBlock') && !restricted(s, c, 'cantBlock'));", "&& !restricted(s, c, 'cantBlock'));"],
  [GAME, "becomes-target event never emitted", "  for (const t of item.targets || []) {", "  for (const t of []) {"],
  [GAME, 'scry bottom puts cards on top', 'lib.push(...bottom.map(byId));', 'lib.unshift(...bottom.map(byId));'],
  [GAME, '"this turn" life loss never resets', 'P.lostLifeThisTurn = false; P.permanentLeftThisTurn = false; P.landsPlayed = 0;', 'P.permanentLeftThisTurn = false; P.landsPlayed = 0;'],
  [GAME, "trigger targets auto-picked, never asked", "if (choices.length > 1) {", "if (false) {"],
  // ── M2 machinery for White Knight ──
  [GAME, 'Thalia tax ignored', 'if (st.spellCostDelta) n += st.spellCostDelta(', 'if (false) n += st.spellCostDelta('],
  [GAME, 'simultaneous lifelink = separate events', 'if (opts.gains) opts.gains[source.controller] += ev.n; else gainLife(s, source.controller, ev.n);', 'gainLife(s, source.controller, ev.n);'],
  [GAME, 'loyalty usable twice per turn', 'if (c.loyaltyUsedTurn === s.turn) return false;', ''],
  [GAME, 'Emperor instant-speed loyalty ignored', 'const instant = st.loyaltyInstantSpeed && st.loyaltyInstantSpeed(s, c);', 'const instant = false;'],
  [GAME, '"until it leaves" exile never returns', 'for (const rid of returning) {', 'for (const rid of []) {'],
  [GAME, 'leaves-the-battlefield triggers never fire', "(a.on === 'ltb' || (died && a.on === 'dies' && a.self))", "((died && a.on === 'dies' && a.self))"],
  [GAME, '"up to one" cannot choose nothing', 'const opts = normSpec(e).upTo ? [null, ...ts] : ts;', 'const opts = ts;'],
  [GAME, "can't-attack restrictions ignored", 'const restricted = (s, c, flag) => modsOf(c).some(m => m[flag] && modActive(s, c, m));', 'const restricted = () => false;'],
  [GAME, '"for as long as" never ends', 'return !!src && src.controller === c.controller;', 'return true;'],
  [GAME, 'training ignores power', 'return a.id !== c.id && o && powerOf(s, o) > powerOf(s, c);', 'return a.id !== c.id && o;'],
  [GAME, 'battle cry pumps itself', 'if (a.id !== ctx.sourceId) fx.pump(a.id, 1, 0);', 'fx.pump(a.id, 1, 0);'],
  [GAME, 'counter-removal cost not paid', 'if (a.removeCounters) for (const id of action.removeFrom) find(s, id).counters[a.removeCounters.type] -= 1;', ''],
  [GAME, 'sacrifice cost not paid', "if (a.sacrifice) leaveBattlefield(s, c.id, 'graveyard');", ''],
  // ── M2 machinery for Black Devotion ──
  [GAME, 'undying ignores +1/+1 counters', "if (hasKw(card, 'undying') && !(card.counters['+1/+1'] > 0)) selfKeys.push('#undying');", "if (hasKw(card, 'undying')) selfKeys.push('#undying');"],
  [GAME, 'granted dies triggers never fire', "for (const m of modsOf(card)) for (const g of m.grant || []) if (lookup(g).on === 'dies' && lookup(g).self) selfKeys.push(g);", ''],
  [GAME, 'revolt never set', 's.players[card.controller].permanentLeftThisTurn = true; // revolt', ''],
  [GAME, 'revolt never resets', 'P.lostLifeThisTurn = false; P.permanentLeftThisTurn = false; P.landsPlayed = 0;', 'P.lostLifeThisTurn = false; P.landsPlayed = 0;'],
  [GAME, 'damage triggers never fire', "emit(s, { type: 'damaged',", "if (false) emit(s, { type: 'damaged',"],
  [GAME, 'blitz sacrifice never scheduled', "addDelayed(s, 'end', '#blitzSacrifice',", "if (false) addDelayed(s, 'end', '#blitzSacrifice',"],
  [GAME, "blitz gives no haste", "opts.mods = [{ keywords: ['haste'], grant: ['#blitzDraw'] }];", "opts.mods = [{ grant: ['#blitzDraw'] }];"],
  [GAME, "\"pay N life\" costs not paid", "loseLife(s, p, f.life); // \"pay N life\" in an alternative cost (blitz)", ""],
  [GAME, 'graveyard cards castable normally', 'const alts = src.altOnly ? [] : [null];', 'const alts = [null];'],
  [GAME, "{T}-cost source pays mana for itself", "if (strict) return solvePayment(cost, manaSources(s, p, avoidId), P.life, P.pool);", ""],
  [GAME, '"up to two" counted as ordered pairs', 'if (group && last && t && pos(t) < pos(last)) return false;', ''],
  [GAME, 'choose-cards minimum not enforced', 'if (ids.length < pend.min || ids.length > pend.max) fail(', 'if (ids.length > pend.max) fail('],
  [GAME, '"target opponent" allows yourself', 'opponent: { players: (p, controller) => p !== controller },', 'opponent: { players: true },'],
  // ── Card implementations ──
  [CARDS, 'Gray Merchant: no life gain', 'fx.loseLife(fx.opponentOf(ctx.controller), x);\n          fx.gainLife(ctx.controller, x);', 'fx.loseLife(fx.opponentOf(ctx.controller), x);'],
  [CARDS, 'Thoughtseize may take lands', ".filter(c => !fx.isCardType(c, 'Land')).map(c => c.id);", '.map(c => c.id);'],
  [CARDS, 'Fatal Push revolt does nothing', 'permanentLeftThisTurn ? 4 : 2;', 'permanentLeftThisTurn ? 2 : 2;'],
  [CARDS, 'Tymaret gains life for any card', "if (c && fx.isCardType(c, 'Creature')) creatures++;", 'if (c) creatures++;'],
  [CARDS, 'Obliterator punishes the wrong player', 'const p = ctx.ev.sourceController, n = ctx.ev.amount;', 'const p = ctx.controller, n = ctx.ev.amount;'],
  [CARDS, 'Liliana −7 only your graveyard', "fx.graveyardCards(c => fx.isCardType(c, 'Creature')).map(c => c.id);", "fx.graveyardCards(c => fx.isCardType(c, 'Creature') && c.owner === ctx.controller).map(c => c.id);"],
  [CARDS, 'Castle: life loss before the draw', 'resolve: (fx, ctx) => { fx.draw(ctx.controller, 1); fx.loseLife(ctx.controller, fx.hand(ctx.controller).length); },', 'resolve: (fx, ctx) => { fx.loseLife(ctx.controller, fx.hand(ctx.controller).length); fx.draw(ctx.controller, 1); },'],
  // ── M2 machinery + cards for Mono-Green Nissa ──
  [MANA, "floating mana ignored", "const poolLeft = { ...emptyPool(), ...(pool || {}) };", "const poolLeft = emptyPool();"],
  [MANA, "excess mana lost", "for (const [id, used] of tapped) byId.get(id).units.forEach((u, i) => { if (!used[i]) excess[u[0]]++; });", ""],
  [GAME, "mana pools never empty", "emptyPools(s); // mana empties at the end of each step and phase", ""],
  [GAME, "Nissa's extra {G} missing", "for (const n of s.battlefield) if (n.controller === c.controller && staticOf(n).forestExtraMana) units.push(['G']);", ""],
  [GAME, "Aura mana bonus ignored", "if (u && (!units || u.length > units.length)) units = u.map(x => x.slice());", ""],
  [GAME, "Auras never fall off", "if (!host || (legal && !legal(s, c, host, helpers(s)))) { leaveBattlefield(s, c.id, 'graveyard'); changed = true; }", ""],
  [GAME, "Aura-granted abilities missing", ", ...auraOf(s, c).flatMap(x => staticOf(x).enchantedAbilities || [])]", "]"],
  [GAME, "\"becomes an Aura\" keeps creature type", "for (const m of modsOf(c)) if (m.setTypes) base = m.setTypes;", ""],
  [GAME, "transformed face ignored", "return c.transformed && ch.back ? ch.back : ch;", "return ch;"],
  [GAME, "face-specific abilities on both faces", "const abilityActive = (c, a) => (a.face === 'back') === !!(c && c.transformed);", "const abilityActive = () => true;"],
  [GAME, "modal trigger ignores chosen mode", "const ab = item.mode !== undefined ? ab0.modes[item.mode] : ab0;", "const ab = ab0.modes ? ab0.modes[0] : ab0;"],
  [GAME, "fight is one-sided", "applyDamage(s, B, { kind: 'perm', id: A.id }, pb);", ""],
  [GAME, "X +1/+1 counters missing", "if (staticOf(card).entersWithXCounters && item.x) opts.counters = { '+1/+1': item.x };", ""],
  [GAME, "compleated ignored", "if (hasKw(card, 'compleated') && item.phyrexianLife) opts.loyaltyDelta = -2 * item.phyrexianLife;", ""],
  [GAME, "land emblem ignored", "|| (isType(c, 'Land', s) && s.players[c.controller].emblems.includes('landsIndestructible'));", "|| false;"],
  [GAME, "cost reductions ignored", "cost.generic = Math.max(0, cost.generic + extra);", "cost.generic = cost.generic + Math.max(0, extra);"],
  [GAME, "graveyard abilities missing", "for (const c of s.players[p].graveyard) consider(c, 'graveyard'); // e.g. eternalize", ""],
  [GAME, "eternalize: card not exiled", "if (a.exileSelf) { P.graveyard.splice(P.graveyard.indexOf(c), 1); P.exile.push(c); } // e.g. eternalize", ""],
  [GAME, "mana abilities produce nothing", "for (const [col, n] of Object.entries(a.produce(s, c, helpers(s), choice))) P.pool[col] += n;", ""],
  [GAME, "loyalty −X costs nothing", "c.counters.loyalty = (c.counters.loyalty || 0) + (a.loyalty === 'X' ? -x : a.loyalty);", "c.counters.loyalty = (c.counters.loyalty || 0) + (a.loyalty === 'X' ? 0 : a.loyalty);"],
  [CARDDB, "DFC faces share all keywords", "ch.keywords = faceKeywords(ch.keywords, ch.oracle);", ""],
  [CARDS, "Troll returns as a creature", "mods: [{ setTypes: ['Enchantment'], subtypes: ['Aura'] }]", "mods: []"],
  [CARDS, "Fanatic ferocious at power 5", "h.powerOf(x) >= 4)", "h.powerOf(x) >= 5)"],
  [CARDS, "Cavalier keeps the rest in library", "for (const id of ctx.data.five) if (id !== ids[0]) fx.move(id, ['library'], 'graveyard');", ""],
  [CARDS, "Voracious Hydra adds just one", "fx.addCounter(c.id, '+1/+1', c.counters['+1/+1'] || 0);", "fx.addCounter(c.id, '+1/+1', 1);"],
  [CARDS, "Nissa Horror X fixed at 3", "const x = n ? (n.counters.loyalty || 0) : ((ctx.ev && ctx.ev.loyalty) || 0);", "const x = 3;"],
  [CARDS, "Ugin −X ignores colors", "if (fx.colors(c).length > 0 && fx.mv(c) <= ctx.x) fx.exile(c.id);", "if (fx.mv(c) <= ctx.x) fx.exile(c.id);"],
  [CARDS, "Cultivate: both lands to battlefield", "fx.move(other, ['library'], 'hand');", "fx.move(other, ['library'], 'battlefield', { tapped: true });"],
  [CARDS, "Nykthos makes devotion + 1", "produce: (s, c, h, color) => ({ [color]: h.devotion(c.controller, color) }),", "produce: (s, c, h, color) => ({ [color]: h.devotion(c.controller, color) + 1 }),"],
  [CARDS, "Polukranos counts token Hydras", "&& !ev.token && ev.subtypes", "&& ev.subtypes"],
  [CARDS, "Ugin reduces every spell", "spell.player === perm.controller && spell.colors.length === 0 ? -2 : 0", "spell.player === perm.controller ? -2 : 0"],
  [CARDDB, 'off-color check disabled', "if (colors.length && !colors.some(x => produce.has(x))) { out.push(", "if (false) { out.push("],
  [CARDS, 'Voice −2 grows every creature', "for (const c of fx.creatures()) if (c.controller === ctx.controller) fx.addCounter(c.id, '+1/+1', 1);", "for (const c of fx.creatures()) fx.addCounter(c.id, '+1/+1', 1);"],
  [CARDS, "Voice −7 counts everyone's lands", "const x = fx.state.battlefield.filter(c => c.controller === ctx.controller && fx.isType(c, 'Land')).length;", "const x = fx.state.battlefield.filter(c => fx.isType(c, 'Land')).length;"],
  // ── Card implementations (earlier decks) ──
  [CARDS, 'Phoenix Chick returns on 2 attackers', 'ev.player === c.owner && ev.count >= 3', 'ev.player === c.owner && ev.count >= 2'],
  [CARDS, 'Soul-Scar also replaces combat damage', 'if (ev.combat || ev.asCounters ||', 'if (ev.asCounters ||'],
  [CARDS, 'Heliod creature at devotion 4', "h.devotion(card.controller, 'W') < 5", "h.devotion(card.controller, 'W') < 4"],
  [CARDS, "Luminarch triggers on opponent's turn", "on: 'beginCombat', match: (s, ev, c) => ev.player === c.controller,", "on: 'beginCombat', match: () => true,"],
  [CARDS, 'Fateful Absence: caster investigates', 'fx.investigate(controller);', 'fx.investigate(ctx.controller);'],
  [CARDS, 'Adeline does not count tokens', "c.controller === card.controller && h.isType(c, 'Creature')).length", "c.controller === card.controller && !c.token && h.isType(c, 'Creature')).length"],
  [CARDS, 'Extraction Specialist reaches MV 3', "h.isCardType(c, 'Creature') && h.mv(c) <= 2", "h.isCardType(c, 'Creature') && h.mv(c) <= 3"],
  // ── Green Power ──
  [GAME, 'combat damage prevention ignored', 'if (opts.combat && s.preventCombatDamage && !s.noPrevention) return { dealt: 0 };', ''],
  [GAME, "prevention beats \"can't be prevented\"", 'if (opts.combat && s.preventCombatDamage && !s.noPrevention)', 'if (opts.combat && s.preventCombatDamage)'],
  [GAME, 'skip-untap ignored', 'if (c.skipNextUntap) { delete c.skipNextUntap; continue; }', ''],
  [GAME, 'skip-untap lasts forever', 'if (c.skipNextUntap) { delete c.skipNextUntap; continue; }', 'if (c.skipNextUntap) { continue; }'],
  [GAME, 'combat prevention never ends', '        s.preventCombatDamage = false;\n', ''],
  [GAME, 'static cantAttack ignored', "&& !restricted(s, c, 'cantAttack') && !staticSays(s, c, 'cantAttack'));", "&& !restricted(s, c, 'cantAttack'));"],
  [GAME, 'static cantBlock condition ignored', "const staticSays = (s, c, flag) => { const v = staticOf(c)[flag]; return typeof v === 'function' ? !!v(s, c, helpers(s)) : !!v; };", "const staticSays = (s, c, flag) => { const v = staticOf(c)[flag]; return v === true; };"],
  [GAME, "can't-be-blocked-by ignored", 'if (st.cantBeBlockedBy(s, attacker, blocker, helpers(s))) return false; }', '}'],
  [GAME, 'pack tactics counts after-declaration power', 'const attackPower = list.reduce((n, a) => n + Math.max(0, powerOf(s, find(s, a.id))), 0);', 'const attackPower = 99;'],
  [GAME, 'emblem triggers ignored', "      if (!key.includes('#')) continue;", "      continue;"],
  [GAME, 'emblem triggers on every end step', "emit(s, { type: 'endStep', player: a });", "emit(s, { type: 'endStep', player: s.players[a].emblems.length ? a : 1 - a });"],
  [GAME, 'activated X may be 0', "if (!Number.isInteger(x) || x < (a.minX || 0)) fail('invalid X');", "if (!Number.isInteger(x) || x < 0) fail('invalid X');"],
  [GAME, 'activated X not paid', "payCost(s, p, a.cost, hasManaX(a) ? x : 0,", "payCost(s, p, a.cost, 0,"],
  [GAME, 'library bottom goes on top', "else if (to === 'libraryBottom') s.players[f.card.owner].library.push(f.card);", "else if (to === 'libraryBottom') s.players[f.card.owner].library.unshift(f.card);"],
  [CARDS, 'Steel Leaf: power 3 blockers excluded', 'h.powerOf(blocker) <= 2', 'h.powerOf(blocker) <= 3'],
  [CARDS, 'Lovestruck: any 1-power creature', '&& h.powerOf(c) === 1 && h.toughnessOf(c) === 1),', '&& h.powerOf(c) === 1),'],
  [CARDS, "Lovestruck: opponent's 1/1 counts", "!s.battlefield.some(c => c.controller === card.controller && h.isType(c, 'Creature')\n        && h.powerOf(c) === 1", "!s.battlefield.some(c => h.isType(c, 'Creature')\n        && h.powerOf(c) === 1"],
  [CARDS, 'Pack tactics at 5 power', '(s.combat.attackPower || 0) >= 6', '(s.combat.attackPower || 0) >= 5'],
  [CARDS, 'Pack Leader pump never ends', 'fx.addMod(ctx.sourceId, { setPT: [5, 3]', 'fx.addPermanentMod(ctx.sourceId, { setPT: [5, 3]'],
  [GAME, 'targets ignore object identity', 'if (t.oid !== undefined && c.oid !== t.oid) return false;', ''],
  [CARDS, 'Rhonas counts itself', 'some(c => c.id !== card.id && c.controller === card.controller', 'some(c => c.controller === card.controller'],
  [CARDS, 'Rhonas may target itself', "h.isType(c, 'Creature') && c.id !== src }],\n        resolve: (fx, ctx) => fx.pump(ctx.targets[0].id, 2, 0", "h.isType(c, 'Creature') }],\n        resolve: (fx, ctx) => fx.pump(ctx.targets[0].id, 2, 0"],
  [CARDS, 'Primal Might fights without its creature', 'if (!fx.isLegalTarget(PRIMAL_MINE, mine)) return;', ''],
  [CARDS, 'Primal Might pumps toughness by 0', 'fx.pump(mine.id, ctx.x, ctx.x);', 'fx.pump(mine.id, ctx.x, 0);'],
  [CARDS, 'CoCo allows MV 4', "&& fx.mv(fx.card(id)) <= 3);", "&& fx.mv(fx.card(id)) <= 4);"],
  [CARDS, 'CoCo rest to graveyard', "if (!ids.includes(id)) fx.move(id, ['library'], 'libraryBottom');", "if (!ids.includes(id)) fx.move(id, ['library'], 'graveyard');"],
  [CARDS, 'Garruk −2 always +1 loyalty', '&& count(fx.opponentOf(ctx.controller)) > count(ctx.controller)) fx.addCounter', ') fx.addCounter'],
  [CARDS, 'Garruk +1 no trample', "fx.pump(ctx.targets[0].id, 3, 3, ['trample'])", 'fx.pump(ctx.targets[0].id, 3, 3)'],
  [CARDS, 'Garruk emblem search is mandatory', "if (option !== 'search') return;\n          const creatures", "const creatures"],
  [CARDS, 'Tangle: no untap restriction', 'for (const c of fx.attackers()) fx.skipNextUntap(c.id);', ''],
  [CARDS, "Lair enters untapped", "  'Lair of the Hydra': {\n    complete: true,\n    static: {\n      etbTapped:", "  'Lair of the Hydra': {\n    complete: true,\n    static: {\n      etbTappedOff:"],
  [CARDS, 'Lair becomes X/1', 'setPT: [ctx.x, ctx.x]', 'setPT: [ctx.x, 1]'],
  // ── Blue Control ──
  [GAME, 'emblem ability also on the permanent', "&& !a.granted && !a.detached && (a.zone || 'battlefield') === 'battlefield'", "&& !a.granted && (a.zone || 'battlefield') === 'battlefield'"],
  [GAME, 'cleanup discard skipped', "if (excess > 0) { s.pending = { player: a, kind: 'discard', count: excess }; return; }", ''],
  [GAME, "can't be countered ignored", "if (!it || (it.kind === 'spell' && staticOf(it.card).cantBeCountered)) return false;", 'if (!it) return false;'],
  [GAME, 'flashback card not exiled', "if (item.alt === 'flashback') s.players[card.owner].exile.push(card);", "if (false) s.players[card.owner].exile.push(card);"],
  [GAME, 'copies go to the graveyard', "if (item.kind !== 'spell' || item.copy) return;", "if (item.kind !== 'spell') return;"],
  [GAME, 'mana spent ignores cost changes', 'spent.generic = Math.max(0, spent.generic + delta);', ''],
  [GAME, 'casualty never copies', "s.triggerQueue.push({ key: '#casualty',", "if (false) s.triggerQueue.push({ key: '#casualty',"],
  [GAME, 'casualty power 0 allowed', 'isType(c, \'Creature\', s) && powerOf(s, c) >= n).map(c => c.id);', 'isType(c, \'Creature\', s)).map(c => c.id);'],
  [GAME, 'cast mana value ignores X', 'return ch.cmc + x * ((ch.manaCost || \'\').match(/\\{X\\}/g) || []).length;', 'return ch.cmc;'],
  [GAME, 'surveil puts cards on the bottom', 'P.graveyard.push(...gy.map(byId));', 'P.library.push(...gy.map(byId));'],
  [GAME, 'blocks-only-flyers ignored', "if (staticOf(blocker).blocksOnlyFlyers && !hasKw(attacker, 'flying')) return false;", ''],
  [GAME, 'timed triggers never expire', 's.timedTriggers = s.timedTriggers.filter(e => !(e.controller === a && e.createdTurn < s.turn));', ''],
  [GAME, 'resolving item found by position', 'const item = stackItem(s, sus.sid);', 'const item = s.stack[s.stack.length - 1];'],
  [GAME, 'ability targets never trigger ward', "    if (t && t.kind === 'perm') emit(s, { type: 'becomesTarget',", "    if (t && t.kind === 'perm' && item.kind === 'spell' && false) emit(s, { type: 'becomesTarget',"],
  [CARDS, 'Jace shrink hits your own attackers', "return !!a && a.controller !== c.controller; },", "return !!a; },"],
  [CARDS, 'Jace −2: you split the piles', "fx.chooseCards(fx.opponentOf(ctx.controller), three,", "fx.chooseCards(ctx.controller, three,"],
  [CARDS, 'Jace −8 skips the opponent', "const theirs = fx.library(opp).filter(c => !fx.isCardType(c, 'Land')).map(c => c.id);", "const theirs = [];"],
  [CARDS, 'Make Disappear always counters', "if (!fx.canPay(player, cost)) { fx.counter(sid); return; }", "{ fx.counter(sid); return; }"],
  [CARDS, 'paying does not stop the counter', "if (option === 'pay' && fx.pay(ctx.data.player, ctx.data.cost)) return;", "if (option === 'pay') fx.pay(ctx.data.player, ctx.data.cost);"],
  [CARDS, 'Consider does not draw', 'onSurveil: (fx, ctx) => fx.draw(ctx.controller, 1),', 'onSurveil: () => {},'],
  [CARDS, 'Memory Deluge looks at 4 always', 'slice(0, ctx.manaSpent).map(c => c.id);', 'slice(0, 4).map(c => c.id);'],
  [CARDS, 'Fading Hope always scries', 'if (mv <= 3) fx.scry(ctx.controller, 1);', 'fx.scry(ctx.controller, 1);'],
  [CARDS, 'Impulse rest to graveyard', "if (id !== ids[0]) fx.move(id, ['library'], 'libraryBottom');", "if (id !== ids[0]) fx.move(id, ['library'], 'graveyard');"],
  [CARDS, 'Shark on creature spells', "match: (s, ev, c) => ev.player === c.controller && ev.noncreature,\n        resolve: (fx, ctx) => fx.createToken(ctx.controller, SHARK", "match: (s, ev, c) => ev.player === c.controller,\n        resolve: (fx, ctx) => fx.createToken(ctx.controller, SHARK"],
  [CARDS, 'cycling Shark is 1/1', 'SHARK(ctx.ev.x)', 'SHARK(1)'],
  [CARDS, 'Petty Theft hits your own', "!h.isType(c, 'Land') && c.controller !== ctrl }],\n      resolve: (fx, ctx) => fx.bounce", "!h.isType(c, 'Land') }],\n      resolve: (fx, ctx) => fx.bounce"],
  [CARDS, 'Hullbreaker may bounce your spells', 'spell: (s, it, ctrl) => it.kind === \'spell\' && it.controller !== ctrl', 'spell: (s, it) => it.kind === \'spell\''],
  [CARDS, 'ward from your own spells', "ev.targetId === c.id && ev.controller !== c.controller,", "ev.targetId === c.id,"],
  [CARDS, 'ward costs {2}', "counterUnlessPays(fx, ctx.ev.stackId, ctx.ev.controller, '{3}')", "counterUnlessPays(fx, ctx.ev.stackId, ctx.ev.controller, '{2}')"],
  // ── Azorius Control ──
  [GAME, 'no draw events', "    if (s.turn > 0) emit(s, { type: 'draw', player: p });\n", ''],
  [GAME, 'emblem statics not applied', 'for (const e of s.players[c.controller].emblems) if (EMBLEM_STATICS[e])', 'for (const e of []) if (EMBLEM_STATICS[e])'],
  // (Refreshing on entering is not separately observable yet: the SBA refresh follows.)
  [GAME, 'emblem statics not refreshed at SBA', 'for (let guard = 0; guard < 100; guard++) {\n    refreshDerived(s);', 'for (let guard = 0; guard < 100; guard++) {'],
  [GAME, "Time Raveler lock ignored", 'if (opponentLock) return sorceryTiming(s, p);', ''],
  [GAME, 'Time Raveler locks its controller', 's.battlefield.some(c => c.controller !== p && staticOf(c).opponentsSorcerySpeed); // Teferi', 's.battlefield.some(c => staticOf(c).opponentsSorcerySpeed); // Teferi'],
  [GAME, 'sorcery flash ignored', "const sorceryFlash = f.types.includes('Sorcery') && s.timedEffects.some(", "const sorceryFlash = false && s.timedEffects.some("],
  [GAME, 'timed effects never expire', '        s.timedEffects = s.timedEffects.filter(e => !(e.controller === a && e.createdTurn < s.turn));\n', ''],
  [GAME, 'shock land always untapped', 'if (opts.payLife) loseLife(s, controller, st.etbPayLife); else card.tapped = true;', 'if (opts.payLife) loseLife(s, controller, st.etbPayLife);'],
  [GAME, 'shock land payment free', 'if (opts.payLife) loseLife(s, controller, st.etbPayLife); else', 'if (opts.payLife) {} else'],
  [GAME, 'shock land pay offered at any life', "if (pl && P.life >= pl) acts.push({ type: 'playLand', player: p, cardId: src.card.id, payLife: true });", "if (pl) acts.push({ type: 'playLand', player: p, cardId: src.card.id, payLife: true });"],
  [GAME, 'tuck puts it on top', 'lib.splice(Math.min(fromTop, lib.length), 0, card);', 'lib.unshift(card);'],
  [GAME, 'modes may be empty', 'const valid = Array.isArray(modes) && modes.length > 0 &&', 'const valid = Array.isArray(modes) &&'],
  [GAME, 'modes may repeat', '&& (i === 0 || m > modes[i - 1]));', ');'],
  [GAME, 'pain lands never hurt', "for (const id of pay.pain || []) applyDamage(s, find(s, id), { kind: 'player', player: p }, 1); // pain lands", ''],
  [MANA, 'pain lands hurt for generic too', "const hurts = (src, color) => !!src.pain && src.pain.includes(color);", "const hurts = (src) => !!src.pain;"],
  [MANA, 'pain lands preferred', '(!!a.pain - !!b.pain) || ', '(!!b.pain - !!a.pain) || '],
  [CARDS, 'Teferi +1 untaps now', "fx.delayed('end', 'Teferi, Hero of Dominaria#untapLands'); },", "fx.delayed('endCombat', 'Teferi, Hero of Dominaria#untapLands'); },"],
  [CARDS, 'Teferi untaps up to three', "{ min: 0, max: 2, cont: 'onUntap'", "{ min: 0, max: 3, cont: 'onUntap'"],
  [CARDS, 'Teferi −3 second from the top', 'fx.tuck(ctx.targets[0].id, 2)', 'fx.tuck(ctx.targets[0].id, 1)'],
  [CARDS, 'Teferi −3 hits lands', "targets: [{ perm: (s, c, ctrl, src, h) => !h.isType(c, 'Land') }],\n        resolve: (fx, ctx) => fx.tuck", "targets: [{ perm: () => true }],\n        resolve: (fx, ctx) => fx.tuck"],
  [CARDS, 'Teferi emblem on any draw', "on: 'draw', match: (s, ev, c) => ev.player === c.controller,", "on: 'draw', match: () => true,"],
  [CARDS, 'Teferi emblem may exile your own', "targets: [{ perm: (s, c, ctrl) => c.controller !== ctrl }],\n        resolve: (fx, ctx) => fx.exile", "targets: [{ perm: () => true }],\n        resolve: (fx, ctx) => fx.exile"],
  [CARDS, 'Time Raveler −3 no draw', 'if (ctx.targets[0]) fx.bounce(ctx.targets[0].id); fx.draw(ctx.controller, 1);', 'if (ctx.targets[0]) fx.bounce(ctx.targets[0].id);'],
  [CARDS, 'Time Raveler −3 hits lands', "targets: [{ upTo: true, perm: (s, c, ctrl, src, h) => ['Artifact', 'Creature', 'Enchantment'].some(t => h.isType(c, t)) }],", "targets: [{ upTo: true, perm: () => true }],"],
  [CARDS, 'Elspeth makes two Soldiers', 'for (let i = 0; i < 3; i++) fx.createToken(ctx.controller, SOLDIER);', 'for (let i = 0; i < 2; i++) fx.createToken(ctx.controller, SOLDIER);'],
  [CARDS, 'Elspeth −3 power 5+', 'fx.creatures().filter(x => fx.powerOf(x) >= 4)', 'fx.creatures().filter(x => fx.powerOf(x) >= 5)'],
  [GAME, 'Elspeth emblem no flying', "creaturesPlus2Flying: { power: 2, toughness: 2, keywords: ['flying'] },", "creaturesPlus2Flying: { power: 2, toughness: 2, keywords: [] },"],
  [CARDS, 'Absorb gains no life', 'fx.counter(ctx.targets[0].id); fx.gainLife(ctx.controller, 3);', 'fx.counter(ctx.targets[0].id);'],
  [CARDS, "Dovin's Veto counters creature spells", "it.kind === 'spell' && !h.spellTypes(it).includes('Creature') }],", "it.kind === 'spell' }],"],
  [CARDS, "Dovin's Veto can be countered", "  \"Dovin's Veto\": {\n    complete: true,\n    static: { cantBeCountered: true },", "  \"Dovin's Veto\": {\n    complete: true,\n    static: {},"],
  [CARDS, 'Supreme Verdict can be countered', "  'Supreme Verdict': {\n    complete: true,\n    static: { cantBeCountered: true },", "  'Supreme Verdict': {\n    complete: true,\n    static: {},"],
  [CARDS, 'Farewell ignores modes', 'const types = FAREWELL_TYPES.filter((t, i) => ctx.modes.includes(i));', 'const types = FAREWELL_TYPES;'],
  [CARDS, 'Farewell graveyards only yours', 'for (const c of fx.graveyardCards()) fx.exileFromGraveyard(c.id);', 'for (const c of fx.graveyardCards(x => x.owner === ctx.controller)) fx.exileFromGraveyard(c.id);'],
  [CARDS, 'Omen does not draw', "onScry: (fx, ctx) => fx.draw(ctx.controller, 1),\n      },\n      scry:", "onScry: () => {},\n      },\n      scry:"],
  [CARDS, 'Get Lost Maps to you', 'const controller = t.controller;\n        fx.destroy(t.id);\n        fx.createToken(controller, MAP);', 'const controller = ctx.controller;\n        fx.destroy(t.id);\n        fx.createToken(controller, MAP);'],
  [CARDS, 'explore: land gets a counter', "if (top && fx.isCardType(top, 'Land')) { fx.move(top.id, ['library'], 'hand'); return; }", "if (top && fx.isCardType(top, 'Land')) { fx.addCounter(creatureId, '+1/+1', 1); return; }"],
  [CARDS, 'Map at instant speed', "kind: 'activated', cost: '{1}', tap: true, sacrifice: true, sorcerySpeed: true,", "kind: 'activated', cost: '{1}', tap: true, sacrifice: true,"],
  [CARDS, 'Elixir leaves graveyard behind', "for (const c of fx.graveyardCards(c => c.owner === ctx.controller)) fx.move(c.id, ['graveyard'], 'libraryTop');", ''],
  [CARDS, 'Elixir stays on battlefield', 'if (me) fx.tuck(me.id, 0);', ''],
  [CARDS, 'Glacial Fortress counts any land', "&& h.isType(c, 'Land') && (h.subtypes(c).includes('Plains') || h.subtypes(c).includes('Island'))),", "&& h.isType(c, 'Land')),"],
  [CARDS, 'Deserted Beach needs three', ".length < 2,\n    },\n  },\n\n  // \"This land enters tapped.", ".length < 3,\n    },\n  },\n\n  // \"This land enters tapped."],
  [CARDS, 'Colonnade no vigilance', "setPT: [4, 4], keywords: ['flying', 'vigilance'] }", "setPT: [4, 4], keywords: ['flying'] }"],
  [CARDS, 'Colonnade enters untapped', "  'Celestial Colonnade': {\n    complete: true,\n    static: { etbTapped: () => true },", "  'Celestial Colonnade': {\n    complete: true,\n    static: {},"],
  // Boros Burn
  [GAME, 'no upkeep event', "        emit(s, { type: 'upkeep', player: a }); // \"at the beginning of your upkeep\" / \"each player's upkeep\"\n", ''],
  [GAME, 'no player-damage event', "    emit(s, { type: 'playerDamaged', player: ev.target.player, sourceId: source ? source.id : null, sourceController: ev.sourceController, amount: ev.n, combat: ev.combat });\n", ''],
  [GAME, 'player damage never combat', "sourceController: ev.sourceController, amount: ev.n, combat: ev.combat });\n  } else {", "sourceController: ev.sourceController, amount: ev.n, combat: false });\n  } else {"],
  [GAME, 'life gain lock ignored', "  if (s.timedEffects.some(e => e.kind === 'opponentsCantGainLife' && e.controller !== p)) return; // Roiling Vortex\n", ''],
  [GAME, 'life gain lock hits its controller', "e.kind === 'opponentsCantGainLife' && e.controller !== p)", "e.kind === 'opponentsCantGainLife')"],
  [GAME, '"this turn" effects never end', '        s.timedEffects = s.timedEffects.filter(e => !e.eot); // "this turn" effects end\n', ''],
  [GAME, 'cast event without mana spent', 'stackId: item.sid, manaSpent });', 'stackId: item.sid });'],
  [GAME, 'choose one offers every subset', 'return impl.chooseOne ? impl.modes.map((m, i) => [i]) : modeSubsets(impl.modes.length);', 'return modeSubsets(impl.modes.length);'],
  [GAME, 'choose one accepts two modes', "          if (f.impl.chooseOne && modes.length !== 1) fail('choose exactly one mode');\n", ''],
  [GAME, 'per-mode targets ignored', 'if (modes && impl.modes && impl.modes.some(m => m && m.targets)) return modes.flatMap(i => impl.modes[i].targets || []);', ''],
  [GAME, 'copy forgets modes', '  if (data.modes) item.modes = data.modes.slice(); // a copy copies the chosen modes (707.10)\n', ''],
  [GAME, 'paid cast is free', '      applyPayment(s, p, pay);\n      loseLife(s, p, f.life || 0);\n      const spent', '      loseLife(s, p, f.life || 0);\n      const spent'],
  [GAME, 'paid cast offers lands', "      if (baseChar(card).is('Land')) return out;\n      if (s.battlefield.some(c => c.controller !== p && staticOf(c).opponentsSorcerySpeed)) return out;\n      for (const face of ['main', ...(baseChar(card).adventure ? ['adventure'] : [])]) {\n        for (const alt", "      if (s.battlefield.some(c => c.controller !== p && staticOf(c).opponentsSorcerySpeed)) return out;\n      for (const face of ['main', ...(baseChar(card).adventure ? ['adventure'] : [])]) {\n        for (const alt"],
  [GAME, 'paid cast ignores cost', "          if (x < 0 || !payCost(s, p, f.cost, x, undefined, extra)) continue;\n          for (const modes of spellModeSets(f.impl)) {\n            for (const targets of targetCombos(s, p, spellSpec(f.impl, modes), card.id)) {\n              const o", "          for (const modes of spellModeSets(f.impl)) {\n            for (const targets of targetCombos(s, p, spellSpec(f.impl, modes), card.id)) {\n              const o"],
  [GAME, 'token LKI forgotten', '  if (gone) return { id: ctx.sourceId, ...gone }; // a token that has ceased to exist (last known info)\n', ''],
  [CARDS, 'Relic Robber gift on any damage', 'match: (s, ev, c) => ev.sourceId === c.id && ev.combat,', 'match: (s, ev, c) => ev.combat,'],
  [CARDS, 'Relic Robber token to you', 'resolve: (fx, ctx) => fx.createToken(ctx.ev.player, GOBLIN_CONSTRUCT),', 'resolve: (fx, ctx) => fx.createToken(ctx.controller, GOBLIN_CONSTRUCT),'],
  [CARDS, 'Goblin Construct can block', "  'token:GoblinConstruct': {\n    static: { cantBlock: true },", "  'token:GoblinConstruct': {\n    static: {},"],
  [CARDS, "Goblin Construct pings in every upkeep", "kind: 'trigger', on: 'upkeep', match: (s, ev, c) => ev.player === c.controller,\n        resolve: (fx, ctx) => fx.damage(ctx.source, { kind: 'player', player: ctx.controller }, 1),", "kind: 'trigger', on: 'upkeep',\n        resolve: (fx, ctx) => fx.damage(ctx.source, { kind: 'player', player: ctx.controller }, 1),"],
  [CARDS, 'Lightning Helix gains no life', 'fx.damage(ctx.source, ctx.targets[0], 3); fx.gainLife(ctx.controller, 3);', 'fx.damage(ctx.source, ctx.targets[0], 3);'],
  [CARDS, 'Boros Charm deals 3', 'if (m === 0) fx.damage(ctx.source, ctx.targets[0], 4);', 'if (m === 0) fx.damage(ctx.source, ctx.targets[0], 3);'],
  [CARDS, 'Boros Charm indestructible for all', 'for (const c of fx.state.battlefield.filter(x => x.controller === ctx.controller)) fx.addMod', 'for (const c of fx.state.battlefield) fx.addMod'],
  [CARDS, 'Boros Charm first strike', "else fx.pump(ctx.targets[0].id, 0, 0, ['double strike']);", "else fx.pump(ctx.targets[0].id, 0, 0, ['first strike']);"],
  [CARDS, 'Boros Charm burn hits creatures', "{ text: '4 damage to target player or planeswalker', targets: ['playerOrPlaneswalker'] },", "{ text: '4 damage to target player or planeswalker', targets: ['any'] },"],
  [CARDS, 'Lava Spike any target', "spell: { targets: ['playerOrPlaneswalker'], resolve: (fx, ctx) => fx.damage(ctx.source, ctx.targets[0], 3) },", "spell: { targets: ['any'], resolve: (fx, ctx) => fx.damage(ctx.source, ctx.targets[0], 3) },"],
  [CARDS, 'Chandra cast also pings', "if (option !== 'decline' && fx.castPaid(ctx.data.cardId, option)) return;\n          chandraPing(fx, ctx);", "if (option !== 'decline') fx.castPaid(ctx.data.cardId, option);\n          chandraPing(fx, ctx);"],
  [CARDS, 'Chandra +1 no ping without a castable card', "          if (!opts.length) { chandraPing(fx, ctx); return; }\n", "          if (!opts.length) return;\n"],
  [CARDS, 'Chandra +1 empty library no ping', "if (!top) { chandraPing(fx, ctx); return; } // nothing to cast", "if (!top) return; // nothing to cast"],
  [CARDS, 'Chandra ping 1', "fx.damage(ctx.source, { kind: 'player', player: fx.opponentOf(ctx.controller) }, 2);", "fx.damage(ctx.source, { kind: 'player', player: fx.opponentOf(ctx.controller) }, 1);"],
  [CARDS, 'Chandra mana {R}', "resolve: (fx, ctx) => fx.addMana(ctx.controller, 'R', 2) },", "resolve: (fx, ctx) => fx.addMana(ctx.controller, 'R', 1) },"],
  [CARDS, 'Chandra −3 hits players', "kind: 'activated', loyalty: -3, targets: ['creature'], resolve: (fx, ctx) => fx.damage(ctx.source, ctx.targets[0], 4) },", "kind: 'activated', loyalty: -3, targets: ['any'], resolve: (fx, ctx) => fx.damage(ctx.source, ctx.targets[0], 4) },"],
  [CARDS, 'Chandra emblem on any cast', "kind: 'trigger', detached: true, on: 'cast', match: (s, ev, c) => ev.player === c.controller, targets: ['any'],", "kind: 'trigger', detached: true, on: 'cast', targets: ['any'],"],
  [CARDS, 'Chandra emblem 4', "fx.damage(emblemSource(ctx.controller, 'Chandra emblem'), ctx.targets[0], 5),", "fx.damage(emblemSource(ctx.controller, 'Chandra emblem'), ctx.targets[0], 4),"],
  [CARDS, 'Vortex upkeep hits its controller only', "        kind: 'trigger', on: 'upkeep',\n        resolve: (fx, ctx) => fx.damage(ctx.source, { kind: 'player', player: ctx.ev.player }, 1),", "        kind: 'trigger', on: 'upkeep',\n        resolve: (fx, ctx) => fx.damage(ctx.source, { kind: 'player', player: ctx.controller }, 1),"],
  [CARDS, 'Vortex free spell on any cast', "kind: 'trigger', on: 'cast', match: (s, ev) => ev.manaSpent === 0,", "kind: 'trigger', on: 'cast',"],
  [CARDS, 'Vortex free spell hits the opponent', "resolve: (fx, ctx) => fx.damage(ctx.source, { kind: 'player', player: ctx.ev.player }, 5),", "resolve: (fx, ctx) => fx.damage(ctx.source, { kind: 'player', player: fx.opponentOf(ctx.controller) }, 5),"],
  [CARDS, 'Vortex lock lasts until your next turn', "resolve: (fx) => fx.timedEffect('opponentsCantGainLife', { eot: true }),", "resolve: (fx) => fx.timedEffect('opponentsCantGainLife'),"],
  [CARDS, 'Sacred Foundry free', "'Sacred Foundry': { complete: true, static: { etbPayLife: 2 } },", "'Sacred Foundry': { complete: true, static: {} },"],
  [CARDS, 'Inspiring Vantage two or more', ".length > 2,\n    },\n  },\n\n  // \"{T}: Add {C}. / {T}: Add {R} or {W}.", ".length > 1,\n    },\n  },\n\n  // \"{T}: Add {C}. / {T}: Add {R} or {W}."],
  [CARDS, 'Battlefield Forge painless', "'Battlefield Forge': { complete: true, static: { painColors: ['R', 'W'] } },", "'Battlefield Forge': { complete: true, static: {} },"],
  // Simic Control
  [GAME, 'no blocks event', "      for (const b of s.combat.blocks) emit(s, { type: 'blocks', blockerId: b.blocker, attackerId: b.attacker }); // \"whenever this creature blocks\"\n", ''],
  [GAME, 'Kiora prevention ignored', "  if (!s.noPrevention && damagePreventedFor(s, source, target)) return { dealt: 0 };\n", ''],
  [GAME, 'prevention misses damage dealt by it', "  if (source && find(s, source.id) === source && shielded(source.id, source.oid)) return true; // a source on the battlefield\n", ''],
  [GAME, 'prevention misses damage dealt to it', "  if (target.kind === 'perm') { const t = find(s, target.id); if (t && shielded(t.id, t.oid)) return true; }\n", ''],
  [GAME, 'prevention follows a new object', "e.kind === 'preventDamage' && e.id === id && e.oid === oid", "e.kind === 'preventDamage' && e.id === id"],
  [GAME, 'prevention never ends', "createdTurn: s.turn, id: c.id, oid: c.oid", "createdTurn: s.turn + 100, id: c.id, oid: c.oid"],
  [GAME, 'no extra land drop', 'extraLandDrop: (p) => { s.players[p].extraLands += 1; },', 'extraLandDrop: () => {},'],
  [GAME, 'land plays never reset', 'P.permanentLeftThisTurn = false; P.landsPlayed = 0; P.extraLands = 0; }', 'P.permanentLeftThisTurn = false; P.extraLands = 0; }'],
  [GAME, 'extra land drop never resets', 'P.landsPlayed = 0; P.extraLands = 0; }', 'P.landsPlayed = 0; }'],
  [GAME, 'extra land drops ignored', 's.players[p].landsPlayed < 1 + s.players[p].extraLands;', 's.players[p].landsPlayed < 1;'],
  [GAME, "can't-activate ignored for abilities", "  if (zone === 'battlefield' && restricted(s, c, 'cantActivate')) return false; // Koma\n", ''],
  [GAME, "can't-activate ignored for mana", "    if (restricted(s, c, 'cantActivate')) continue; // Koma: \"its activated abilities can't be activated\"\n", ''],
  [GAME, 'sacrifice cost not paid', "        if (a.sacrificeOther) leaveBattlefield(s, action.sacrifice, 'graveyard');\n", ''],
  [GAME, 'sacrifice itself as "another"', 'x.controller === p && x.id !== c.id && a.sacrificeOther', 'x.controller === p && a.sacrificeOther'],
  [GAME, 'any sacrifice accepted', "if (!sacrificeOptions(s, p, c, a).includes(action.sacrifice)) fail('invalid permanent to sacrifice');", ''],
  [GAME, 'ability mode not recorded', '        if (mode !== undefined) item.mode = mode;\n', ''],
  [GAME, 'overload ignored on resolution', 'const f = faceInfo(card, item.face, item.alt);\n  if (f.permanent', 'const f = faceInfo(card, item.face, null);\n  if (f.permanent'],
  [GAME, 'overload never offered', "  overload: () => true,", "  overload: () => false,"],
  [GAME, 'overload keeps the target', '    if (a.spell) part = a.spell; // overload', '    // overload'],
  [GAME, 'shock land helper says free', 'etbPayLife: (c) => staticOf(c).etbPayLife || 0,', 'etbPayLife: () => 0,'],
  [CARDS, 'Koma can be countered', "  'Koma, Cosmos Serpent': {\n    complete: true,\n    static: { cantBeCountered: true },", "  'Koma, Cosmos Serpent': {\n    complete: true,"],
  [CARDS, 'Koma coil only in your upkeep', "coil: { kind: 'trigger', on: 'upkeep', resolve:", "coil: { kind: 'trigger', on: 'upkeep', match: (s, ev, c) => ev.player === c.controller, resolve:"],
  [CARDS, 'Koma coil for the opponent', 'fx.createToken(ctx.controller, KOMAS_COIL)', 'fx.createToken(fx.opponentOf(ctx.controller), KOMAS_COIL)'],
  [CARDS, 'Koma sacrifices any creature', "sacrificeOther: (s, c, self, h) => h.subtypes(c).includes('Serpent'),", "sacrificeOther: (s, c, self, h) => h.isType(c, 'Creature'),"],
  [CARDS, 'Koma tap leaves abilities on', ' fx.addMod(ctx.targets[0].id, { cantActivate: true });', ''],
  [CARDS, "Koma doesn't tap", 'fx.tap(ctx.targets[0].id); ', ''],
  [CARDS, 'Koma indestructible forever', "if (k) fx.addMod(k.id, { keywords: ['indestructible'] });", "if (k) fx.addPermanentMod(k.id, { keywords: ['indestructible'] });"],
  [CARDS, 'Gargaroth ignores blocks', "      blocks: { kind: 'trigger', on: 'blocks', match: (s, ev, c) => ev.blockerId === c.id, modes: GARGAROTH_MODES },\n", ''],
  [CARDS, 'Gargaroth triggers on any attacker', "on: 'attacks', match: (s, ev, c) => ev.attackerId === c.id, modes: GARGAROTH_MODES", "on: 'attacks', modes: GARGAROTH_MODES"],
  [CARDS, 'Gargaroth gains 2 life', "resolve: (fx, ctx) => fx.gainLife(ctx.controller, 3) },\n  { label: 'Draw a card'", "resolve: (fx, ctx) => fx.gainLife(ctx.controller, 2) },\n  { label: 'Draw a card'"],
  [CARDS, 'Gargaroth draws nothing', "{ label: 'Draw a card', targets: [], resolve: (fx, ctx) => fx.draw(ctx.controller, 1) },", "{ label: 'Draw a card', targets: [], resolve: () => {} },"],
  [CARDS, 'Kiora +1 targets your own', "targets: [{ perm: (s, c, ctrl) => c.controller !== ctrl }],\n        resolve: (fx, ctx) => fx.preventDamageToAndBy", "targets: [{ perm: () => true }],\n        resolve: (fx, ctx) => fx.preventDamageToAndBy"],
  [CARDS, 'Kiora −1 draws nothing', 'resolve: (fx, ctx) => { fx.draw(ctx.controller, 1); fx.extraLandDrop(ctx.controller); } },', 'resolve: (fx, ctx) => { fx.extraLandDrop(ctx.controller); } },'],
  [CARDS, 'Kraken at every end step', "kind: 'trigger', detached: true, on: 'endStep', match: (s, ev, c) => ev.player === c.controller,\n        resolve: (fx, ctx) => fx.createToken(ctx.controller, KRAKEN),", "kind: 'trigger', detached: true, on: 'endStep',\n        resolve: (fx, ctx) => fx.createToken(ctx.controller, KRAKEN),"],
  [CARDS, 'Growth Spiral draws nothing', "      resolve: (fx, ctx) => {\n        fx.draw(ctx.controller, 1);\n        const lands = fx.hand", "      resolve: (fx, ctx) => {\n        const lands = fx.hand"],
  [CARDS, 'Growth Spiral land enters tapped', "  fx.move(id, ['hand'], 'battlefield', { controller: ctx.controller });\n}", "  fx.move(id, ['hand'], 'battlefield', { controller: ctx.controller, tapped: true });\n}"],
  [CARDS, 'Growth Spiral shock land always paid', "payLife: option === 'pay' });", 'payLife: true });'],
  [CARDS, 'Decisive Denial fights with an illegal target', "if (fx.isLegalTarget(PRIMAL_MINE, mine) && fx.isLegalTarget('creatureYouDontControl', theirs)) fx.fight(mine.id, theirs.id);", 'fx.fight(mine.id, theirs.id);'],
  [CARDS, 'Decisive Denial asks {2}', "counterUnlessPays(fx, it.sid, it.controller, '{3}');\n      },\n      onPayOrCounter,\n    },\n  },\n\n  // \"Choose one — • Target creature gets +3/+3", "counterUnlessPays(fx, it.sid, it.controller, '{2}');\n      },\n      onPayOrCounter,\n    },\n  },\n\n  // \"Choose one — • Target creature gets +3/+3"],
  [CARDS, 'Decisive Denial counters creature spells', "{ text: 'Counter target noncreature spell unless its controller pays {3}', targets: [NONCREATURE_SPELL] },", "{ text: 'Counter target noncreature spell unless its controller pays {3}', targets: ['spell'] },"],
  [CARDS, 'Simic Charm +2/+2', 'if (m === 0) fx.pump(ctx.targets[0].id, 3, 3);', 'if (m === 0) fx.pump(ctx.targets[0].id, 2, 2);'],
  [CARDS, 'Simic Charm hexproof for all', "for (const c of fx.state.battlefield.filter(x => x.controller === ctx.controller)) fx.addMod(c.id, { keywords: ['hexproof'] });", "for (const c of fx.state.battlefield) fx.addMod(c.id, { keywords: ['hexproof'] });"],
  [CARDS, 'Simic Charm bounce does nothing', "        else fx.bounce(ctx.targets[0].id);\n      },\n    },\n  },\n\n  // \"Return target nonland permanent you don't control", "      },\n    },\n  },\n\n  // \"Return target nonland permanent you don't control"],
  [CARDS, 'Cyclonic Rift targets your own', "const NONLAND_YOU_DONT_CONTROL = { perm: (s, c, ctrl, src, h) => !h.isType(c, 'Land') && c.controller !== ctrl };", "const NONLAND_YOU_DONT_CONTROL = { perm: (s, c, ctrl, src, h) => !h.isType(c, 'Land') };"],
  [CARDS, 'Cyclonic Rift overload hits yours', "const each = fx.state.battlefield.filter(c => c.controller !== ctx.controller && !fx.isType(c, 'Land'))", "const each = fx.state.battlefield.filter(c => !fx.isType(c, 'Land'))"],
  [CARDS, 'Cyclonic Rift overload hits lands', "const each = fx.state.battlefield.filter(c => c.controller !== ctx.controller && !fx.isType(c, 'Land'))", "const each = fx.state.battlefield.filter(c => c.controller !== ctx.controller)"],
  [CARDS, 'Breeding Pool free', "'Breeding Pool': { complete: true, static: { etbPayLife: 2 } },", "'Breeding Pool': { complete: true, static: {} },"],
  [CARDS, 'Hinterland Harbor counts any land', "&& h.isType(c, 'Land') && (h.subtypes(c).includes('Forest') || h.subtypes(c).includes('Island'))),", "&& h.isType(c, 'Land')),"],
  [CARDS, 'Yavimaya Coast painless', "'Yavimaya Coast': { complete: true, static: { painColors: ['G', 'U'] } },", "'Yavimaya Coast': { complete: true, static: {} },"],
  // Selesnya Midrange
  [GAME, "anthems ignored", "      if (m) c.mods.push({ derived: true, ...m });", "      void m;"],
  [GAME, "selfMods ignored", "if (st.selfMods) for (const m of st.selfMods(s, c, helpers(s))) c.mods.push({ derived: true, ...m });", "void st;"],
  [GAME, "monstrous survives zone change", "delete c.skipNextUntap; delete c.monstrous;", "delete c.skipNextUntap;"],
  [GAME, "monstrosity repeatable", "if (!c || c.monstrous) return;", "if (!c) return;"],
  [GAME, "discard replacement ignores who discards", "if (ctx.controller !== p && staticOf(c).opponentDiscardToBattlefield)", "if (staticOf(c).opponentDiscardToBattlefield)"],
  [GAME, "discard replacement off", "if (ctx.controller !== p && staticOf(c).opponentDiscardToBattlefield)", "if (false)"],
  [GAME, "discarded Smiter under caster control", "staticOf(c).opponentDiscardToBattlefield) enterBattlefield(s, c, p);", "staticOf(c).opponentDiscardToBattlefield) enterBattlefield(s, c, ctx.controller);"],
  [CARDS, "Voice triggers on any turn", "match: (s, ev, c) => ev.player !== c.controller && s.active === c.controller,", "match: (s, ev, c) => ev.player !== c.controller,"],
  [CARDS, "Voice triggers on own spells", "match: (s, ev, c) => ev.player !== c.controller && s.active === c.controller,", "match: (s, ev, c) => s.active === c.controller,"],
  [CARDS, "Voice no dies trigger", "      dies: { kind: 'trigger', on: 'dies', self: true, resolve: (fx, ctx) => fx.createToken(ctx.controller, VOICE_ELEMENTAL) },\n", ""],
  [CARDS, "creature count includes opponent", "const creaturesYouControl = (s, card, h) => s.battlefield.filter(c => c.controller === card.controller && h.isType(c, 'Creature')).length;", "const creaturesYouControl = (s, card, h) => s.battlefield.filter(c => h.isType(c, 'Creature')).length;"],
  [CARDS, "creature count includes lands", "const creaturesYouControl = (s, card, h) => s.battlefield.filter(c => c.controller === card.controller && h.isType(c, 'Creature')).length;", "const creaturesYouControl = (s, card, h) => s.battlefield.filter(c => c.controller === card.controller).length;"],
  [CARDS, "Voice token mono-green", "colors: ['G', 'W'], impl: 'token:VoiceElemental' };", "colors: ['G'], impl: 'token:VoiceElemental' };"],
  [CARDS, "Voice token 0/0", "'token:VoiceElemental': { complete: true, static: { power: creaturesYouControl, toughness: creaturesYouControl } },", "'token:VoiceElemental': { complete: true },"],
  [CARDS, "Lion monstrous: hexproof only", "(c.monstrous ? [{ keywords: ['hexproof', 'indestructible'] }] : [])", "(c.monstrous ? [{ keywords: ['hexproof'] }] : [])"],
  [CARDS, "Lion always hexproof", "(c.monstrous ? [{ keywords: ['hexproof', 'indestructible'] }] : [])", "[{ keywords: ['hexproof', 'indestructible'] }]"],
  [CARDS, "Lion monstrosity 2", "if (c) fx.monstrosity(c.id, 1);", "if (c) fx.monstrosity(c.id, 2);"],
  [CARDS, "Smiter counterable", "'Loxodon Smiter': { complete: true, static: { cantBeCountered: true, opponentDiscardToBattlefield: true } },", "'Loxodon Smiter': { complete: true, static: { opponentDiscardToBattlefield: true } },"],
  [CARDS, "Burrowguard toughness printed", "'Burrowguard Mentor': { complete: true, static: { power: creaturesYouControl, toughness: creaturesYouControl } },", "'Burrowguard Mentor': { complete: true, static: { power: creaturesYouControl } },"],
  [CARDS, "team effects hit opponent too", "fx.state.battlefield.filter(x => x.controller === ctx.controller && (!creaturesOnly || fx.isType(x, 'Creature')))", "fx.state.battlefield.filter(x => !creaturesOnly || fx.isType(x, 'Creature'))"],
  [CARDS, "Selfless Spirit: all permanents", "teamGains(fx, ctx, ['indestructible'], true)", "teamGains(fx, ctx, ['indestructible'], false)"],
  [CARDS, "Selfless Spirit not sacrificed", "kind: 'activated', sacrifice: true,\n        botWants: (s, p, a, h) => opponentActing(s, p)", "kind: 'activated',\n        botWants: (s, p, a, h) => opponentActing(s, p)"],
  [CARDS, "Wurm without trample", "power: 5, toughness: 5, keywords: ['Trample'], colors: ['G'] };", "power: 5, toughness: 5, colors: ['G'] };"],
  [CARDS, "Selesnya Charm pump no trample", "if (m === 0) fx.pump(ctx.targets[0].id, 2, 2, ['trample']);", "if (m === 0) fx.pump(ctx.targets[0].id, 2, 2);"],
  [CARDS, "Selesnya Charm exiles any creature", "h.isType(c, 'Creature') && h.powerOf(c) >= 5 }", "h.isType(c, 'Creature') }"],
  [CARDS, "Selesnya Charm power 4+", "h.isType(c, 'Creature') && h.powerOf(c) >= 5 }", "h.isType(c, 'Creature') && h.powerOf(c) >= 4 }"],
  [CARDS, "Selesnya Charm destroys", "else if (m === 1) fx.exile(ctx.targets[0].id);", "else if (m === 1) fx.destroy(ctx.targets[0].id);"],
  [CARDS, "Knight without vigilance", "power: 2, toughness: 2, keywords: ['Vigilance'], colors: ['W'] };\nconst CAT_LIFELINK", "power: 2, toughness: 2, colors: ['W'] };\nconst CAT_LIFELINK"],
  [CARDS, "Heroic Intervention no hexproof", "teamGains(fx, ctx, ['hexproof', 'indestructible'], false)", "teamGains(fx, ctx, ['indestructible'], false)"],
  [CARDS, "Heroic Intervention creatures only", "teamGains(fx, ctx, ['hexproof', 'indestructible'], false)", "teamGains(fx, ctx, ['hexproof', 'indestructible'], true)"],
  [CARDS, "Anthem pumps opponent's creatures", "anthem: (s, src, c) => (c.controller === src.controller ? { power: 1, toughness: 1 } : null)", "anthem: (s, src, c) => ({ power: 1, toughness: 1 })"],
  [CARDS, "Anthem +1/+0", "anthem: (s, src, c) => (c.controller === src.controller ? { power: 1, toughness: 1 } : null)", "anthem: (s, src, c) => (c.controller === src.controller ? { power: 1 } : null)"],
  [CARDS, "Ajani +1 one target", "kind: 'activated', loyalty: +1, targets: [AJANI_CREATURE, AJANI_CREATURE],", "kind: 'activated', loyalty: +1, targets: [AJANI_CREATURE],"],
  [CARDS, "Ajani -2 mana value 3", "loyalty: -2, beneficial: true,\n        targets: [{ card: (s, c, ctrl, src, h) => c.owner === ctrl && h.isCardType(c, 'Creature') && h.mv(c) <= 2 }]", "loyalty: -2, beneficial: true,\n        targets: [{ card: (s, c, ctrl, src, h) => c.owner === ctrl && h.isCardType(c, 'Creature') && h.mv(c) <= 3 }]"],
  [CARDS, "Ajani -2 any graveyard", "loyalty: -2, beneficial: true,\n        targets: [{ card: (s, c, ctrl, src, h) => c.owner === ctrl && h.isCardType(c, 'Creature') && h.mv(c) <= 2 }]", "loyalty: -2, beneficial: true,\n        targets: [{ card: (s, c, ctrl, src, h) => h.isCardType(c, 'Creature') && h.mv(c) <= 2 }]"],
  [CARDS, "Ajani -2 to hand", "resolve: (fx, ctx) => fx.graveyardToBattlefield(ctx.targets[0].id, { controller: ctx.controller }),", "resolve: (fx, ctx) => fx.graveyardToHand(ctx.targets[0].id),"],
  [CARDS, "Ajani cats on every end step", "on: 'endStep', match: (s, ev, c) => ev.player === c.controller,\n        resolve: (fx, ctx) => { for (let i = 0; i < 3; i++) fx.createToken(ctx.controller, CAT_LIFELINK); },", "on: 'endStep',\n        resolve: (fx, ctx) => { for (let i = 0; i < 3; i++) fx.createToken(ctx.controller, CAT_LIFELINK); },"],
  [CARDS, "Ajani two cats", "i < 3; i++) fx.createToken(ctx.controller, CAT_LIFELINK)", "i < 2; i++) fx.createToken(ctx.controller, CAT_LIFELINK)"],
  [CARDS, "Cats without lifelink", "power: 1, toughness: 1, keywords: ['Lifelink'], colors: ['W'] };", "power: 1, toughness: 1, colors: ['W'] };"],
  [CARDS, "Temple Garden free", "'Temple Garden': { complete: true, static: { etbPayLife: 2 } },", "'Temple Garden': { complete: true, static: {} },"],
  [CARDS, "Sunpetal Grove counts any land", "&& h.isType(c, 'Land') && (h.subtypes(c).includes('Forest') || h.subtypes(c).includes('Plains'))),", "&& h.isType(c, 'Land')),"],
  [CARDS, "Razorverge Thicket three or fewer", "  'Razorverge Thicket': {\n    complete: true,\n    static: {\n      etbTapped: (s, card, controller, h) => s.battlefield.filter(c => c.controller === controller && c.id !== card.id && h.isType(c, 'Land')).length > 2,", "  'Razorverge Thicket': {\n    complete: true,\n    static: {\n      etbTapped: (s, card, controller, h) => s.battlefield.filter(c => c.controller === controller && c.id !== card.id && h.isType(c, 'Land')).length > 3,"],
  [CARDS, "Razorverge Thicket counts all lands", "  'Razorverge Thicket': {\n    complete: true,\n    static: {\n      etbTapped: (s, card, controller, h) => s.battlefield.filter(c => c.controller === controller && c.id !== card.id && h.isType(c, 'Land')).length > 2,", "  'Razorverge Thicket': {\n    complete: true,\n    static: {\n      etbTapped: (s, card, controller, h) => s.battlefield.filter(c => c.id !== card.id && h.isType(c, 'Land')).length > 2,"],
  [CARDS, "Gavony counters on all creatures", "for (const c of fx.creatures().filter(x => x.controller === ctx.controller)) fx.addCounter(c.id, '+1/+1', 1); },", "for (const c of fx.creatures()) fx.addCounter(c.id, '+1/+1', 1); },"],
  [CARDS, "Gavony without {T}", "kind: 'activated', cost: '{2}{G}{W}', tap: true,", "kind: 'activated', cost: '{2}{G}{W}',"],
];

// Crash safety: originals are backed up to disk before anything is mutated. If a previous
// run was killed hard (closed session, SIGKILL) a file may still hold a mutation — the
// backup is found here and restored before doing anything else.
const BACKUP = path.join(ROOT, '.mutation-backup');
const FILES = [GAME, CARDS, MANA, CARDDB];
const backupOf = (f) => path.join(BACKUP, path.relative(ROOT, f).replace(/[\\/]/g, '__'));
if (fs.existsSync(BACKUP)) {
  for (const f of FILES) if (fs.existsSync(backupOf(f))) fs.writeFileSync(f, fs.readFileSync(backupOf(f), 'utf8'));
  fs.rmSync(BACKUP, { recursive: true, force: true });
  console.log('⚠ Restored engine files from an interrupted mutation run.');
}
const originals = new Map(FILES.map(f => [f, fs.readFileSync(f, 'utf8')]));

// --check: only report mutations whose pattern no longer matches the code (fast).
if (process.argv.includes('--check')) {
  const stale = MUTATIONS.filter(([file, , from]) => !originals.get(file).includes(from)).map(m => m[1]);
  console.log(stale.length ? `Stale patterns:\n  ${stale.join('\n  ')}` : `All ${MUTATIONS.length} patterns match.`);
  process.exit(stale.length ? 1 : 0);
}
fs.mkdirSync(BACKUP, { recursive: true });
for (const [f, src] of originals) fs.writeFileSync(backupOf(f), src);
const restore = () => {
  for (const [f, src] of originals) fs.writeFileSync(f, src);
  fs.rmSync(BACKUP, { recursive: true, force: true });
};
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { restore(); process.exit(130); });

const argVal = (flag, dflt) => { const i = process.argv.indexOf(flag); return i === -1 ? dflt : parseInt(process.argv[i + 1], 10); };
const FROM = argVal('--from', 1), TO = argVal('--to', MUTATIONS.length);
let caught = 0, missing = 0, ran = 0;
try {
  for (const [idx, [file, label, from, to]] of MUTATIONS.entries()) {
    if (idx + 1 < FROM || idx + 1 > TO) continue;
    ran++;
    const src = originals.get(file);
    if (!src.includes(from)) { missing++; console.log(`??       ${label.padEnd(44)} pattern not found — update it`); continue; }
    fs.writeFileSync(file, src.replace(from, to));
    let out = '';
    try { out = execSync(TESTS, { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' }); } catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    fs.writeFileSync(file, src);
    const fail = +((out.match(/ℹ fail (\d+)/) || [0, 0])[1]);
    if (fail > 0) caught++;
    console.log(`${fail > 0 ? 'CAUGHT ' : 'MISSED!'}  ${label.padEnd(44)} → ${fail} failing test(s)`);
  }
} finally { restore(); }

const total = ran;
const range = FROM === 1 && TO >= MUTATIONS.length ? '' : ` (mutations ${FROM}–${Math.min(TO, MUTATIONS.length)} of ${MUTATIONS.length})`;
console.log(`\n${caught}/${total} injected bugs caught${range}${missing ? `, ${missing} pattern(s) missing` : ''}. Files restored.`);
process.exitCode = caught === total ? 0 : 1;
