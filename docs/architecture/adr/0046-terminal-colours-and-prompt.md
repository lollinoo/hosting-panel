# ADR 0046 — Colori e Prompt del Terminale

- **Stato:** `PROPOSTO` — la scelta di cambiare anche la shell, e non solo la pagina, è del proprietario (2026-12-06, ridisegno del pannello, passo 5); i dettagli (§2) sono dell'agente; in attesa di approvazione
- **Data:** 2026-12-07
- **Riferimento:** `ADR-0027` §2.4 (il terminale dei siti), `ADR-0041` T4 (il terminale di un componente), `docs/superpowers/specs/2026-12-06-panel-redesign-design.md` («Il terminale»), `DESIGN.md` («The terminal palette»); issue #499 (FEAT-41), PR #501
- **Migrazioni:** nessuna

Questo ADR cambia che cosa stampa la shell del terminale e che cosa ne mostra la pagina: un prompt `utente@nome:percorso$` colorato, e i colori di base nell'output dei programmi. **Emenda** `ADR-0027` §2.4 e `ADR-0041` T4, che dicono «solo testo, `TERM=dumb`», e li sostituisce con le regole qui sotto. Non cambia chi può aprire un terminale, dove gira, con quali poteri, né che cosa è registrato.

## 1. Contesto

Il terminale di oggi è di solo testo: l'esecutore lancia `/bin/sh` con `TERM=dumb` e `PS1=$PWD $ `, e la pagina toglie ogni sequenza di escape, colori compresi. Il proprietario ha chiesto un terminale che sembri un terminale: un prompt che dica chi e dove si è, e un output a colori per i programmi che lo sanno fare.

Un tipo di terminale diverso da `dumb` cambia anche ciò che le shell e i programmi mandano: sequenze di cursore e di schermo che la pagina non disegna. Per questo la scelta è stata provata sulle immagini che il pannello esegue (§2, C4), non dedotta.

I vincoli sono quelli di `HARNESS.md`: solo `hp-docker-executor` parla con Docker; nessuna dipendenza npm, programma dell'host o variabile d'ambiente nuova; nulla è copiato da altri pannelli.

## 2. Decisioni

### C1 — Il tipo di terminale: `xterm`

L'esecutore lancia la shell con `TERM=xterm`, al posto di `TERM=dumb`. Le immagini Debian hanno il suo terminfo; BusyBox non ne ha e non ne ha bisogno. Con `xterm`, `ls --color` e `grep --color` colorano il loro output.

La shell non ha nessun file di avvio, quindi **nulla è un alias**: `ls` e `grep` colorano solo quando l'amministratore scrive `--color`. Il pannello non aggiunge nessun file ai container dei clienti.

### C2 — Il prompt

Il prompt è `utente@nome:percorso$ `: utente e nome in verde, il percorso in blu, il resto senza colore. L'esecutore lo costruisce prima di avviare la shell e lo passa come `PS1`; il percorso è `$PWD`, che la shell espande a ogni prompt.

BusyBox conta come visibili i byte dei colori che non sono racchiusi tra `\[` e `\]`, e spezza una riga lunga nel punto sbagliato; `dash` quelle parentesi le stamperebbe. Perciò il prompt le mette solo sotto BusyBox, con `${BB_ASH_VERSION:+\[}` e `${BB_ASH_VERSION:+\]}`, che nelle altre shell valgono niente.

Un componente non ha un utente che la shell sappia dire (`ADR-0041` T4): il suo prompt comincia da `nome`.

### C3 — Il nome nel prompt

- **Un sito:** il suo indirizzo principale, in forma ASCII (le lettere non ASCII in forma `xn--`). Un sito che non ne ha uno, o con un indirizzo fuori dalla forma ammessa, prende il suo nome ridotto a lettere minuscole, cifre, punti e trattini, e in ultimo la parola `site`.
- **Un componente:** `<chiave del componente>.<nome dell'applicazione ridotto come sopra>`; la sola chiave se il nome ridotto è vuoto.
- **Chi lo ricava:** l'API. Lo manda all'esecutore nella richiesta di apertura (`promptName`, obbligatorio, schema `strict`). **Non è mai il nome del container**, che Docker fa derivare da parte dell'id del container.
- **Chi lo accetta:** l'esecutore, solo se rispetta `^[A-Za-z0-9.-]{1,253}$`, e lo ricontrolla quando costruisce il prompt. È la regola che conta: la shell **espande** `PS1`, quindi un `$`, un apice rovescio, una virgoletta o un `\` nel nome sarebbero codice eseguito a ogni prompt, come l'utente della shell. Per lo stesso motivo il nome dell'utente deve rispettare `^[a-z_][a-z0-9_-]{0,31}$`. Fuori da queste forme l'esecutore risponde `VALIDATION_ERROR` e non avvia nessuna shell.
- **L'utente dei siti:** `www-data`, che è sempre l'utente del sito (`ADR-0027` §2.4). Il tipo di sito dichiara il suo nome nel prompt; il proprietario dei file (`33:33`) è un numero e non lo è. Un tipo che non lo dichiara ha un prompt che comincia da `nome`.
- **Il percorso** è il valore di `$PWD`: la shell non lo espande una seconda volta, e le sequenze di escape che un nome di cartella contenesse sono, per la pagina, output come ogni altro.

### C4 — La prova

Provato in container usa e getta, con un terminale di 24×80, scrivendo una riga alla volta come fa il pannello, su due famiglie di immagini: le Debian con `dash` (quella di WordPress) e le Alpine con `ash` di BusyBox.

- **`dash` su Debian.** `TERM=xterm` ha il terminfo. `ls --color` e `grep --color` colorano; `grep` manda `ESC[K` dopo ogni parte evidenziata. `clear` manda `ESC[H ESC[2J ESC[3J`; `tput` manda `ESC(B ESC[m`. I codici a 256 colori, di sfondo e a 24 bit arrivano com'erano scritti.
- **`ash` su BusyBox.** Nessun terminfo, e `clear` manda `ESC[H ESC[J`. Manda `ESC[6n` dopo ogni prompt, con qualunque tipo di terminale. Riscrive una riga più lunga dello schermo con `\r\r\n` all'a capo. Conta come visibili i byte dei colori non racchiusi tra parentesi, e le parentesi dentro `dash` si vedono: da qui la forma del prompt in C2, che va a capo giusto su entrambe.
- **La pagina** tiene i colori di base e toglie tutto il resto (C5): le sequenze di cursore e di schermo qui sopra non lasciano nessun testo.

I byte veri di queste prove sono i dati dei test della pagina.

### C5 — Che cosa mostra la pagina

L'output tiene le sequenze di colore (`ESC[…m`) che usano solo: azzeramento, grassetto, attenuato (`dim`) e gli otto colori di primo piano normali e gli otto chiari. Sono disegnati nella tavolozza del terminale (`DESIGN.md`), che è una sola in entrambi i temi. I codici di sfondo, a 256 colori e a 24 bit sono ignorati, e il testo a cui si applicano resta. Ogni altra sequenza (cursore, schermo, titolo, richieste di posizione) è tolta come prima, con lo stesso limite di lunghezza. Restano i limiti di 1000 caratteri per riga e di 2000 righe, che contano i caratteri mostrati e mai i byte di escape; restano il filtro dei caratteri che cambiano la direzione del testo e l'avviso di output scartato. Una sequenza di colore non fa mai passare del testo oltre questi limiti.

### C6 — Che cosa non cambia

L'utente della shell e la sua cartella, la dimensione 24×80, la scrittura riga per riga, il limite di tempo (60 secondi senza letture, 30 minuti), il codice dell'app di autenticazione, le righe di audit, **solo gli amministratori del server**, e che i programmi a schermo intero (editor, pager, `top`) non funzionano. Ciò che viene digitato e stampato non è mai salvato.

## 3. Alternative scartate

- **Restare con `TERM=dumb` e colorare solo il prompt.** Funzionerebbe, ma nessun programma colorerebbe il suo output, e il proprietario ha chiesto anche quello.
- **Un emulatore di terminale nel browser** (come xterm.js). Nuova dipendenza e nuovo canale da proteggere (`ADR-0027` §3): la pagina interpreta già le poche sequenze che servono.
- **Un file di avvio nel container** con gli alias di `ls` e `grep`. Il pannello non scrive nei container dei clienti per questo.
- **Il nome del container, o `\h`, nel prompt.** Docker lo deriva dall'id del container: non dice niente a chi legge.

## 4. Compatibilità e ritorno indietro

Nessuna migrazione. `promptName` è un campo nuovo della richiesta di apertura tra API ed esecutore: i due escono nella stessa release, e un esecutore più vecchio rifiuterebbe il campo (schema `strict`). Con la release precedente il terminale torna di solo testo, senza altro da fare: nessuna sessione, nessuna riga e nessun dato dipende dal prompt o dai colori.

## 5. Che cosa non è provato

Altre shell o immagini (per esempio `bash`, `zsh`, o BusyBox compilato senza `BB_ASH_VERSION`) non sono state provate: un'immagine così può mostrare le parentesi del prompt o spezzare una riga lunga nel punto sbagliato, senza altri effetti. Un programma che manda un tipo di sequenza che qui non è elencato è tolto dalla pagina come ogni altra sequenza non ammessa.
