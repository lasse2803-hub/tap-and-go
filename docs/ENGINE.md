# Tap & Go rules engine

The server-side rules engine that will become the **single authority** over every game
(see the roadmap below). It lives in `server/engine/` and is independent of the current
live game (`server/GameRoom.js` + `client/public/index.html`), which keeps running
unchanged until the new engine replaces it.

## Why

The live game splits game truth between two clients that broadcast their state and a
server that merges it (version gates, tombstones, keepalives). Every card that touches
the other player needs its own guard, and card rules are guessed from oracle text with
regex inside a 17k-line React component, so nothing can be tested without two
browsers. The engine removes all three problems: one authority, rules as explicit
code, and whole games playable — and testable — without a browser.

## Layout

| File | Role |
|---|---|
| `game.js` | State machine: turn steps, priority & stack, casting, mana payment, combat, state-based actions, win/loss. Public API: `createGame`, `legalActions`, `applyAction`. |
| `cards/index.js` | Explicit card implementations — the only place rules text becomes behavior. |
| `cardDb.js` | Card characteristics from Scryfall's structured fields; explicit mana-source rules. |
| `mana.js` | Cost parsing and an exact payment solver. |
| `invariants.js` | Checks run after every action (card conservation, zones, state machine, SBA applied, combat consistency, no deadlock). |
| `bot.js` | `sensible` and `chaos` bots — pick only from legal actions. |
| `sim.js` | Plays N games across all deck pairings, checks invariants, reports failures and the unimplemented-card backlog. |
| `testkit.js` | Builds exact board states for rules scenario tests. |
| `rng.js` | Seeded PRNG stored in the game state → every game replays exactly from its seed. |
| `data/` | `cards.json` + `decks.json` (generated), `level3-decks.js` (parked Level 3 decks — card data only). |

## Deck pool

The game's decks are the 12 client presets (`PRESET_DECKS` in `client/public/index.html`).
**The Level 3 decks (Izzet Wizards, Mono-Green Nissa, Golgari Nissa Control) are parked**
(owner's decision 2026-11-30): not playable, not in `decks.json`, not simulated. Their
lists stay in `data/level3-decks.js` and their cards in `cards.json`, so cards already
implemented for them (Mono-Green Nissa) and their tests are kept.

## Card legality rule

**A card is allowed unless it is banned in the Historic format.** This is the owner's
decision (2026-11-11) and the only legality criterion:

- "Banned in Historic" → not allowed. Enforced by `npm run build:cards` (fails) and by
  `test/engine.test.js`.
- "Not legal in Historic" (the card was never released on MTG Arena) → **allowed**.
- Other formats (Modern, Pioneer, …) are not consulted.

Source: Scryfall's `legalities` per card, which tracks Wizards' official banned lists.
Rebuild the card data after a Historic banned-list update to pick up changes.

**Every card must be castable with its own deck's mana** (owner rule, 2026-11-27): no card
may need a color the deck's lands and mana creatures can't make — e.g. no {B} card in a
mono-green deck. Phyrexian symbols are fine (payable with life). Enforced by
`npm run build:cards` (fails) and `test/engine.test.js` via `uncastableCards(deck)`.

## Model

- **State** is plain JSON. `s.pending = { player, kind }` is the one decision the game
  is waiting for: `mulligan`, `bottom`, `priority`, `attackers`, `blockers`, `discard`.
- `legalActions(s)` lists what that player may do. Multi-select decisions return one
  template (`template: true`) that the caller fills in.
- `applyAction(s, action)` validates completely (an illegal action throws and leaves the
  state untouched) and advances to the next decision. Clients will only ever send
  actions — they never write state.

## Commands

```bash
npm test                                    # all tests, incl. test/engine.test.js
npm run sim -- --games 1000                 # simulate games
npm run sim -- --replay 137 --decks "Red Aggro|Blue Control" --policy chaos --verbose
npm run build:cards                         # refetch card data from Scryfall (+ legality check)
npm run mutation-test                       # inject rules bugs; every one must make a test fail
npm run mutation-test -- --from 1 --to 40   # run a slice (each slice fits in one sitting)
npm run mutation-test -- --check            # list mutation patterns that no longer match the code
```

A simulator failure prints seed, decks and bot policies; `--replay` reproduces it
action for action. Run `npm run mutation-test` after changing the engine: a test suite
that stays green when the rules are broken is worthless. The mutation test backs up the
files it mutates (`.mutation-backup/`); if a run is killed, the next run restores them.

## M1 scope (done)

Turn structure with real priority (both players pass to move on; LIFO stack), London
mulligan, land drops, casting with timing rules (sorcery speed, instants, flash), exact
mana payment incl. X and Phyrexian, targeting with hexproof and fizzling, combat
(attacking players and planeswalkers, flying/reach, menace, vigilance, haste,
summoning sickness, first/double strike, trample, deathtouch, lifelink, indestructible),
state-based actions (life, poison, empty library, lethal damage, deathtouch, 0
loyalty, legend rule), cleanup discard. Six cards fully implemented as proof of the
card mechanism: Lightning Strike, Infernal Grasp, Hero's Downfall, Vraska's Contempt,
Night's Whisper, Damnation.

## M2 progress — card pool, one deck at a time

Each deck is finished completely (every card's whole rules text, one test per card)
before the next. Card implementations live in `cards/index.js`; the header documents
the entry shape.

| Deck | Status |
|---|---|
| Red Aggro | ✅ 12/12 cards — `test/engine.redaggro.test.js` |
| White Knight | ✅ 13/13 cards — `test/engine.whiteknight.test.js` |
| Black Devotion | ✅ 14/14 cards — `test/engine.blackdevotion.test.js` |
| Mono-Green Nissa (Level 3, parked) | ✅ 15/15 cards — `test/engine.monogreen.test.js` (Nissa of Shadowed Boughs replaced by Nissa, Voice of Zendikar: color rule) |
| Green Power | ✅ 13/13 cards — `test/engine.greenpower.test.js` |
| Blue Control | ✅ 12/12 cards — `test/engine.bluecontrol.test.js` |
| Azorius Control | ✅ 20/20 cards — `test/engine.azorius.test.js` |
| Boros Burn | ✅ 16/16 cards — `test/engine.boros.test.js` |
| Simic Control (Pokemon) | ✅ 17/17 cards — `test/engine.simic.test.js` |
| Selesnya Midrange (Star Wars) | ✅ 18/18 cards — `test/engine.selesnya.test.js` |
| other 3 preset decks | backlog (see `npm run sim`) |

Engine machinery added for Red Aggro (reused by every later deck):
triggered abilities on the stack (APNAP order, targets chosen when put on the stack,
removed if no legal target), events (`cast`, `etb`, `attacks`, `attackWith`,
`becomesTarget`), graveyard triggers, delayed triggers ("at end of combat"),
activated abilities, tokens (incl. entering tapped and attacking), continuous effects
until end of turn (P/T, keywords, "becomes a creature"), prowess, damage replacement
effects, enters-tapped conditions, "can't block", alternative costs (spectacle) with
"lost life this turn" tracking, adventure (cast the adventure, then the creature from
exile), "exile and you may play" until the end of your next turn, and decisions
during resolution (scry, "you may pay").

Added for White Knight: planeswalker loyalty abilities (once per turn, sorcery speed,
with per-card exceptions), devotion, state-dependent characteristics (types and P/T
that depend on the game — `isType(c, t, s)` / `powerOf(s, c)` throw if the state is
missing for such a card), spell cost increases, life-gain triggers (simultaneous
lifelink is one event), leaves-the-battlefield triggers with linked information,
"exile until this leaves the battlefield", targets in graveyards, "up to one" targets,
sacrifice and remove-counters costs, Clue tokens (token abilities), "for as long as"
restrictions (can't attack/block), training, battle cry, "at the beginning of combat",
and object identity (a permanent that leaves and returns is a new object).

Added for Black Devotion: "dies" triggers using last known information (incl. abilities
granted by effects), undying, damage triggers ("whenever a source deals damage to this
creature"), blitz (alternative cost with a life payment, castable from the graveyard;
haste, dies → draw, sacrificed at the beginning of the next end step), delayed triggers
at the next end step, revolt ("a permanent left the battlefield under your control this
turn"), choosing cards during resolution (`chooseCards`, min..max — Thoughtseize,
sacrifice choices, reanimation), "up to two" targets enumerated as unordered sets,
player and opponent targets, and {T}-cost abilities whose source can't also pay mana
for them.

Added for Mono-Green Nissa:
- **Mana pool.** Each player has a pool that empties at the end of every step. A mana
  source taps for a list of units (`manaUnits`), so effects can add mana: Nissa, Who
  Shakes the World (a Forest makes {G}{G}), Old-Growth Troll's Aura ({G}{G}), ferocious
  Fanatic of Rhonas ({G}{G}{G}{G}). Payment spends floating mana first; whatever a tapped
  source makes beyond the cost floats in the pool for the next spell in the same step.
  The solver stays exact and groups identical sources so many Forests stay fast.
- **Explicit mana abilities** (`activateMana`, no stack) for abilities with a cost or a
  choice — Nykthos: {2},{T}: devotion mana of a chosen color.
- **Auras**: attached permanents (`attachedTo`), "enchant …" legality as a state-based
  action, and Auras that give the enchanted permanent mana or activated abilities.
- **Transforming cards**: the back face's characteristics and face-specific abilities;
  each face only keeps the keywords in its own text.
- Modal ("choose one") triggers, fight, "enters with X +1/+1 counters", compleated,
  loyalty −X, emblems, library search + shuffle, abilities activated from the graveyard
  (eternalize) with token copies, effects that replace a permanent's types, colors, and
  cost reductions (Ugin, the Ineffable).

Added for Green Power:
- **Combat restrictions**: "can't attack / can't block unless …" as conditions (Lovestruck
  Beast, Rhonas), and "can't be blocked by creatures with power 2 or less" (Steel Leaf
  Champion; power as it is when blockers are declared).
- **Pack tactics**: total power of the creatures as they were declared as attackers.
- **Combat damage prevention** for the turn (Tangle) — beaten by "damage can't be
  prevented" (Stomp) — and "doesn't untap during its controller's next untap step".
- **{X} in activated abilities** (Lair of the Hydra, with "X can't be 0").
- **Emblems with a triggered ability** (Garruk, Unleashed −7: at the beginning of your end
  step) — an emblem is stored as its ability key.
- **Targets remember the object** (rule 400.7): a permanent that leaves and returns before
  a spell resolves (e.g. undying) is no longer that spell's target. Spells with several
  targets re-check each one (`fx.isLegalTarget`) — Primal Might doesn't pump or fight if
  your creature is gone.
- Look at the top N, put some onto the battlefield, the rest on the bottom (Collected
  Company).

Added for Blue Control:
- **Stack objects have ids** (`sid`): spells and abilities can be targeted (`'spell'` target
  kind), countered (`fx.counter`, respecting "can't be countered") or returned to hand. The
  item that is resolving is tracked by id, so spells cast during a resolution (Jace −8)
  wait above it correctly.
- **"Counter unless that player pays {N}"**: the spell's controller decides (Make
  Disappear, ward).
- **Casualty N**: sacrifice a creature with power N+ as an additional cost; a reflexive
  trigger copies the spell and its controller may choose new targets for the copy. Copies
  are not cards and cease to exist when they leave the stack.
- **Flashback** (exiled whenever it leaves the stack) and **mana spent to cast**
  (Memory Deluge: 4, 7 with flashback, more with Thalia).
- **Surveil**, **cycling** (activated from the hand, "when you cycle" triggers from the
  graveyard), cast triggers that know the spell's mana value incl. X (Shark Typhoon).
- **Ward {N}** on an animated land, "becomes the target" now also for abilities.
- **"Until your next turn, whenever …"** effects (Jace +1), "can block only creatures
  with flying", and abilities that belong to an emblem or effect rather than the card
  (`detached` — fixes Garruk, Unleashed's emblem ability firing from Garruk himself).
- **Casting without paying its mana cost during a resolution** (Jace −8), either face.

Added for Azorius Control:
- **Casting-timing restrictions**: "each opponent can cast spells only any time they could
  cast a sorcery" (Teferi, Time Raveler — also stops free casts during a resolution) and
  "until your next turn, you may cast sorcery spells as though they had flash" (a timed
  effect, `fx.timedEffect`, that ends at its controller's next turn).
- **"Choose one or more" spells** (Farewell): a cast action carries `modes` (ascending
  indexes, at least one); every non-empty mode set is offered; free casts too.
- **`draw` events** for each card drawn after the game starts (Teferi, Hero of Dominaria's
  emblem), a delayed "untap up to two lands" (not targeted: any lands), and putting a
  permanent into its owner's library N-th from the top (`fx.tuck`).
- **Emblems with a static ability** (Elspeth −7: +2/+2 and flying) as derived modifiers,
  refreshed when a permanent enters and before every state-based-action check.
- **Map tokens and explore** (Get Lost), noncreature spell targets ("counter target
  noncreature spell"), shuffle a permanent and a graveyard into the library (Elixir).
- **Lands**: shock lands (`playLand` with `payLife: true` — pay 2 life or it enters tapped),
  check lands, slow lands, a creature land with flying and vigilance, and **pain lands** in
  the payment solver: it uses their {C} for generic mana and prefers painless sources;
  making {W}/{U} for a colored symbol deals 1 damage to you.

Added for Boros Burn:
- **Upkeep triggers** (`upkeep` event: "at the beginning of your upkeep" and "each player's
  upkeep") and **"deals combat damage to a player" triggers** (`playerDamaged` event, with
  `combat`). Relic Robber gives the damaged player a Goblin Construct that can't block.
- **"Choose one" spells with per-mode targets** (Boros Charm): `chooseOne: true` and
  `modes: [{ targets }]`; the cast's targets are the chosen mode's. A copy of a modal
  spell keeps the chosen modes (707.10).
- **Casting a card while an ability resolves, paying for it** (Chandra +1:
  `fx.paidCastOptions` / `fx.castPaid`) — timing is ignored, alternative costs allowed,
  lands can't be cast.
- **Loyalty abilities that add mana** (on the stack — a loyalty ability is not a mana
  ability; `fx.addMana`), emblems that deal damage, `cast` events carry `manaSpent`
  (Roiling Vortex: "if no mana was spent"), and "your opponents can't gain life this turn"
  (a timed effect with `eot`, ended at cleanup).
- **Last known information for tokens**: a token's ability still resolves after the token
  has ceased to exist, using what the token was.

Added for Simic Control:
- **"Sacrifice another <kind>" costs** (`sacrificeOther`; the action names the permanent in
  `sacrifice`) and **"choose one" activated abilities** (`modes`; the action carries `mode`)
  — Koma, Cosmos Serpent.
- **"Its activated abilities can't be activated this turn"** (a `cantActivate` modifier until
  end of turn): stops activated, loyalty and mana abilities, also if the permanent untaps.
- **`blocks` events** ("whenever this creature attacks or blocks" — Elder Gargaroth).
- **"Until your next turn, prevent all damage that would be dealt to and dealt by" a
  permanent** (Kiora +1): bound to that object (400.7), beaten by "can't be prevented".
- **An additional land drop this turn** (Kiora −1). Lands played and extra land drops reset
  for both players at the start of every turn.
- **Overload** (Cyclonic Rift): an alternative cost that casts the card's `overload` version
  of the spell (no targets, "each" instead of "target").
- **Putting a land onto the battlefield from an effect** (Growth Spiral) still asks a shock
  land's "pay 2 life or it enters tapped"; it isn't a land play.

Added for Selesnya Midrange:
- **Anthems** (`static.anthem(s, source, creature, h)` → a modifier or null): "creatures you
  control get +1/+1" (Anthem of Champions) — also for creatures that enter later, gone when
  the source leaves. Kept as derived modifiers like emblem statics.
- **Effects a permanent has on itself while a condition holds** (`static.selfMods`), and
  **monstrosity** (`fx.monstrosity`; "monstrous" is part of the object and ends when it leaves
  the battlefield) — Fleecemane Lion: hexproof and indestructible while monstrous.
- **Power/toughness equal to the number of creatures you control** (Burrowguard Mentor and
  Voice of Resurgence's Elemental token) as characteristic-defining abilities.
- **"If a spell or ability an opponent controls causes you to discard this card, put it onto
  the battlefield instead"** (Loxodon Smiter, `static.opponentDiscardToBattlefield`); your own
  discard effects and discarding to hand size still go to the graveyard.
- "Whenever an opponent casts a spell during your turn" (Voice of Resurgence), "sacrifice this:
  creatures you control gain indestructible", a land with a mana ability and a {T} ability
  that can't pay for itself (Gavony Township), fast lands.

### Known simplifications

- Cards outside finished decks: only their keywords and P/T work. The simulator lists
  them by how often they were played.
- A shock land put onto the battlefield other than by playing it enters tapped (no life
  payment offered). Lands outside finished decks: enters-tapped conditions, pain-land damage, pathway face
  choice (treated as either color), creature lands, utility abilities. Nykthos taps for
  {C} only.
- `*` power/toughness is defined per card (Adeline, Tymaret, Burrowguard Mentor, Voice's token); a
  `*` card without an implementation counts as 0.
- Double-faced cards use their front face.
- Simultaneous triggers of one player go on the stack in event order (the player does
  not choose the order yet). Creatures put onto the battlefield attacking attack the
  same target as their source (Ragavan, Goblin tokens) or the defending player
  (Phoenix Chick).
- X is chosen as the maximum affordable when listed by `legalActions` (any X is
  accepted by `applyAction`). Cards put on the bottom "in any order" (Collected Company,
  Impulse, Jace −2) keep their library order. Damage-assignment order follows the block order.

## Roadmap

- **M1** — engine core + bots + simulator. ✅
- **M2** — implement the curated card pool explicitly, one test per card, driven by the
  simulator backlog.
- **M3** — thin client: the existing UI renders engine state and sends actions.
- **M4** — paid hosting (no idle spin-down) + persisted game state.
