# Fonts

The panel serves its own fonts: `src/app/fonts.ts` loads these files with `next/font/local`, so the browser makes no request to Google Fonts or any other host. Both files are unmodified upstream files, renamed only. `apps/web/test/fonts.test.ts` checks their SHA-256 against this page.

Neither licence names a Reserved Font Name, so renaming a file is allowed. Each family folder keeps its upstream `OFL.txt` unchanged.

## Instrument Sans

- Upstream repository: https://github.com/Instrument/instrument-sans
- Commit: `7fa22308a3d0c94ee2b3cd537a1196b65db34a3e`
- Path: `fonts/webfonts/InstrumentSans[wdth,wght].woff2`
- URL: https://raw.githubusercontent.com/Instrument/instrument-sans/7fa22308a3d0c94ee2b3cd537a1196b65db34a3e/fonts/webfonts/InstrumentSans%5Bwdth%2Cwght%5D.woff2
- Here: `instrument-sans/InstrumentSans-Variable.woff2`, 88 784 bytes
- SHA-256 of the font: `aa72922aafcc0dc18f36ec1d805b0212057dabe8b9d5b8b57f67035aea1b826d`
- Licence file: `/OFL.txt` at the same commit, kept here as `instrument-sans/OFL.txt`
- SHA-256 of the licence: `9e27a72ed30eb49a08678f6a5d6ed98ec7ba5368f541637ee0683ec9134ef966`
- Axes: wght 400 to 700, wdth 75 to 100 (the panel uses the weight axis)
- Modification: unmodified, renamed only
- Licence: SIL Open Font License, Version 1.1

## JetBrains Mono

- Upstream repository: https://github.com/JetBrains/JetBrainsMono
- Commit: `19371302b95d218af43299bce79ddbddd0bc364d`
- Path: `fonts/webfonts/JetBrainsMono[wght].woff2`
- URL: https://raw.githubusercontent.com/JetBrains/JetBrainsMono/19371302b95d218af43299bce79ddbddd0bc364d/fonts/webfonts/JetBrainsMono%5Bwght%5D.woff2
- Here: `jetbrains-mono/JetBrainsMono-Variable.woff2`, 113 672 bytes
- SHA-256 of the font: `31ec365b93e4bad6f202ce23352a56d01ca4462b2afc782ed2cf6fa42ca9ac0e`
- Licence file: `/OFL.txt` at the same commit, kept here as `jetbrains-mono/OFL.txt`
- SHA-256 of the licence: `a76abf002c49097d146e86740a3105a5d00450b1592e820a1109a8c5680cd697`
- Axes: wght 100 to 800
- Modification: unmodified, renamed only
- Licence: SIL Open Font License, Version 1.1
