# Tap & Go — hvad mangler for et brugbart spil (overdragelse)

Status pr. 2026-12-21. Skrevet så arbejdet kan fortsætte fra et andet login / en ny
Claude-session uden adgang til tidligere samtaler eller hukommelse. **Alt nødvendigt står i
repoet** — start med denne fil, derefter `docs/ENGINE.md`.

## Målet: "brugbart spil"

To spillere (eller en spiller mod en bot) kan online spille et hvilket som helst af de 12
preset-decks mod hinanden, hvor **serveren håndhæver alle regler**, uden desync, og uden at
et spil går tabt når serveren genstartes.

## Hvor vi står

| Milepæl | Indhold | Status |
|---|---|---|
| **M1** | Server-regelmotor (`server/engine/`), bots, simulator | ✅ færdig |
| **M2** | Hvert kort i de 12 decks implementeret eksplicit, én test pr. kort | 🟡 8 af 12 decks færdige |
| **M3** | Tynd klient: UI viser motorens tilstand og sender kun handlinger | ⬜ ikke startet |
| **M4** | Betalt hosting (ingen dvale) + gemt spiltilstand | ⬜ ikke startet |

Seneste commit: `e0879dd` (Simic Control). 254 tests grønne, 289/289 mutationer fanget,
20.000 simulerede spil uden fejl.

**Vigtigt:** Det spil der kører live i dag (`server/GameRoom.js` + `client/public/index.html`)
bruger **endnu ikke** den nye motor. Motoren er kun koblet til tests og simulatoren. Det
gamle spil kører videre uændret, indtil M3 erstatter det.

---

## Ejerens faste regler (skal overholdes)

1. **Lovlighed:** et kort er tilladt, medmindre det er **bandlyst i Historic**. "Not legal" i
   Historic er tilladt. Andre formater bruges ikke. (Håndhæves af `npm run build:cards` og
   `test/engine.test.js`.)
2. **Farver:** hvert kort skal kunne castes med sit eget decks mana (`uncastableCards`).
   Ingen sort kort i et mono-grønt deck osv. Accepter aldrig stille et kort i forkert farve.
3. **Level 3-decks er parkeret** (Izzet Wizards, Mono-Green Nissa, Golgari Nissa Control).
   Arbejd ikke på dem og bring dem ikke op, medmindre ejeren selv gør det.
4. **Deploy = `git push origin main`** (Render auto-deployer). Et deploy genstarter serveren
   og **dræber igangværende spil** (de ligger i hukommelsen). Deploy derfor kun når ejeren er
   aktiv i chatten — der findes intet endpoint der viser aktive spil.
5. Ejeren skriver dansk; svar på dansk. Arbejd selvstændigt, commit + deploy hver færdig del.

---

## M2 — de 4 resterende decks

Gør ét deck ad gangen, helt færdigt, før det næste. Opskrift (samme som de 8 færdige):

1. Find deckets kort i `server/engine/data/decks.json`. Tjek farvereglen.
2. Implementér hvert kort i `server/engine/cards/index.js` (ny sektion pr. deck, `complete: true`,
   hele regelteksten). Ny generel mekanik går i `server/engine/game.js`.
3. Ny testfil `test/engine.<deck>.test.js`: én scenarie-test pr. kort + en
   "deck completeness"-test (se `test/engine.simic.test.js` som skabelon).
4. Tilføj mutationer for den nye mekanik i `scripts/mutation-test.js`. Kør
   `node scripts/mutation-test.js --check` (alle mønstre skal matche), kør de nye, og kør
   derefter de gamle igen i baggrunden (`--from 1 --to N > fil`, ca. 11 s pr. mutation).
   Rediger ikke motorfiler mens en mutationskørsel kører.
5. `npm test`, derefter 10k + 10k simulationer:
   `node server/engine/sim.js --games 10000 --seed 20000` og
   `node server/engine/sim.js --games 10000 --seed 40000 --policy chaos` — 0 fejl påkrævet.
6. Opdatér tabellen og "Added for …"-afsnittet i `docs/ENGINE.md` og denne fil.
7. Commit, tjek med `git log` at committen faktisk skete, push.

Simulatoren (`npm run sim`) lister de kort der mangler, sorteret efter hvor tit de spilles
(i alt ~49). Basislande og rene keyword-/manakort (fx Llanowar Elves, Birds of Paradise)
virker allerede.

### Selesnya Midrange (Star Wars) — ~15 kort
Voice of Resurgence, Fleecemane Lion, Loxodon Smiter, Burrowguard Mentor, Selfless Spirit,
Advent of the Wurm, Selesnya Charm, Heroic Intervention, Anthem of Champions, Ajani,
Adversary of Tyrants, Temple Garden, Sunpetal Grove, Razorverge Thicket, Gavony Township.
Forventet ny mekanik: `*`/`*`-styrke (i dag tæller den som 0), monstrosity, "hvis en modstander
får dig til at kassere", sacrifice-evner der giver indestructible, fast lands, lande med
aktiverede evner.

### Dimir Rogues — ~11 kort
Thieves' Guild Enforcer, Soaring Thought-Thief, Merfolk Windrobber, Ruin Crab, Rankle,
Master of Pranks, Drown in the Loch, Into the Story, Heartless Act, Watery Grave, Drowned
Catacomb, Darkslick Shores.
Forventet: mill, landfall, Rogue-tribal, betingelser på modstanderens kirkegård (8+ kort),
"vælg et vilkårligt antal" på en combat-damage-trigger (Rankle), omkostning der falder med
modstanderens kirkegård.

### Rakdos Midrange (Pokemon) — ~14 kort
Dragon's Rage Channeler, Bloodtithe Harvester, Seasoned Pyromancer, Kroxa, Titan of Death's
Hunger, Fable of the Mirror-Breaker, Unholy Heat, Kolaghan's Command, The Meathook Massacre,
Blood Crypt, Blightstep Pathway, Haunted Ridge, Hive of the Eye Tyrant, Takenuma, Abandoned
Mire, Sokenzan, Crucible of Defiance.
Forventet (største deck): sagas, escape, delirium, Blood-tokens, "vælg to" (Kolaghan's
Command), pathway-lande (vælg side), creature-lande, channel, dobbeltsidede kort ud over
forsiden.

### Gruul Dinosaurs — ~14 kort
Otepec Huntmaster, Rampaging Ferocidon, Commune with Dinosaurs, Thunderherd Migration,
Ripjaw Raptor, Regisaur Alpha, Carnage Tyrant, Ghalta, Primal Hunger, Shifting Ceratops,
Domri, Anarch of Bolas, Stomping Ground, Rootbound Crag, Cragcrown Pathway.
Forventet: protection from a color (Shifting Ceratops), enrage, omkostningsreduktion efter
type/styrke (Otepec, Ghalta), "spillere kan ikke få liv" (findes delvist), "creature spells
can't be countered".

### Kendte forenklinger der bør løses før/under M3
Står i `docs/ENGINE.md` → "Known simplifications". Dem der mærkes i rigtigt spil:
- Spilleren vælger ikke selv rækkefølgen af egne samtidige triggers.
- `legalActions` tilbyder kun maksimal X (motoren accepterer enhver X, men UI'et skal kunne
  vælge).
- Rækkefølge for kort lagt i bunden "in any order" og rækkefølge for skadesfordeling.

---

## M3 — tynd klient (den store opgave)

I dag findes **ingen** kobling mellem motoren og serveren/klienten. Det skal bygges:

1. **Motor-baserede rum på serveren.** Et nyt rum-type ved siden af `GameRoom.js`, der holder
   motorens JSON-tilstand. Socket-event `engineAction` → `applyAction(s, action)` (ugyldig
   handling kaster og ændrer intet) → send ny visning til begge spillere. Kør det bag et
   flag, så det gamle spil kører videre indtil det nye er godt nok.
2. **Spillervisning / skjult information.** Mangler helt i dag. Funktion der laver én visning
   pr. spiller: skjul modstanderens hånd og begge biblioteker (kun antal), vis kun
   `legalActions` til den spiller der skal beslutte (`s.pending.player`).
3. **Beslutninger i UI.** Hver `pending.kind` skal have en skærm/kontrol, drevet af
   `legalActions` (klienten viser kun det motoren tillader):
   `mulligan`, `bottom`, `priority` (spil land, cast med mål/modes/X/alt-omkostning/offer,
   aktivér evne, pass), `attackers`, `blockers`, `discard`, `triggerTargets`, `choice`,
   `scry`, `surveil`, `chooseCards`.
4. **Auto-pass / stop-indstillinger** som på Arena. Uden dem skal man trykke "pass" i hvert
   trin, hvilket er uspilleligt.
5. **Spil mod bot først.** `server/engine/bot.js` findes allerede. Et "spil mod computeren"-
   rum kan testes i ét browservindue og er et brugbart produkt i sig selv. Bagefter 2-spiller.
6. **Klient-beslutning:** den gamle `client/public/index.html` (17.000 linjer) er bygget til
   at klienten selv ejer spillet. Anbefaling: lav en ny, slank spilvisning der genbruger
   udseendet (CSS, kortbilleder fra Scryfall, layout), i stedet for at ombygge den gamle
   komponent indefra. Lobby/deckvalg kan genbruges.
7. **Genforbindelse:** tilstanden er ren JSON, så en spiller der mister forbindelsen kan
   bare hente sin visning igen (join med playerId).
8. **QA:** bot-spil i én fane; 2-spiller-test med to browserfaner mod `localhost`. Deploy
   ikke for at teste.

Når M3 virker for alle 12 decks, kan det gamle klient-autoritative spil fjernes.

## M4 — drift

1. **Betalt Render-instans** (i dag "free": går i dvale efter 15 min, ~30 s opstart).
   Ændres i `render.yaml` / Render-dashboardet.
2. **Gem spiltilstand** (fil, Redis eller Postgres) efter hver handling, så et deploy eller en
   genstart ikke dræber igangværende spil. Motorens tilstand er ren JSON med seed, så det er
   ligetil.
3. Derefter kan der deployes uden at tjekke om nogen spiller.

---

## Praktisk for et nyt login

- **Kode:** GitHub `lasse2803-hub/tap-and-go`, gren `main`. Lokalt:
  `/Users/lassebrix/Documents/MTG Online/mtg-online`.
- **GitHub-adgang:** den nuværende `origin`-URL har et personligt adgangstoken indbygget. På et
  nyt login/maskine: klon med egne credentials (fx `gh auth login`), og **rotér det gamle
  token** på GitHub. Skriv aldrig tokenet ind i filer eller beskeder.
- **Render:** tjenesten `tap-and-go` auto-deployer fra `main` (tap-and-go.onrender.com).
- **Kommandoer:** `npm install`, `npm test`, `npm start` (spillet på localhost:3000),
  `npm run sim`, `npm run mutation-test`. Se `docs/ENGINE.md`.
- **Gode vaner fra tidligere:** kør `mutation-test --check` efter hver motorændring; skriv
  lange kørsler til en fil i stedet for at pipe gennem `tail`; tjek `git log` efter commit.
