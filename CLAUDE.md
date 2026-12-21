# Tap & Go — instrukser til Claude

Læs først `docs/ROADMAP.md` (hvad mangler, ejerens faste regler, arbejdsopskrift) og
derefter `docs/ENGINE.md` (regelmotoren).

- Ejeren skriver dansk; svar på dansk.
- Deploy = `git push origin main` (Render). Det genstarter serveren og dræber igangværende
  spil — deploy kun når ejeren er aktiv i chatten.
- Level 3-decks er parkeret; arbejd ikke på dem.
- Kun kort bandlyst i Historic er udelukket. Hvert kort skal kunne castes med deckets egen mana.
- Efter ændringer i motoren: `npm test`, `node scripts/mutation-test.js --check`, simulationer.
