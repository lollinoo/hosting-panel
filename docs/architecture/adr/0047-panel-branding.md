# ADR 0047 — Nome e Colore d'Accento del Pannello, Scelti dall'Amministratore del Server

- **Stato:** `PROPOSTO` — le scelte B1–B7 sono del proprietario (una riga sola, le regole del nome, le route e chi le usa, la riga di audit, il ripiego a pannello irraggiungibile, la pagina, che cosa resta fuori); i dettagli di costruzione (§4) sono dell'agente; in attesa di approvazione
- **Data:** 2026-12-07
- **Riferimento:** il disegno del rifacimento del pannello (`docs/superpowers/specs/2026-12-06-panel-redesign-design.md`, sezione «Branding»), `DESIGN.md` («Accent», «Branding»), `ADR-0018` (il relay della posta in uscita, di cui questo ADR copia la forma delle impostazioni), `ADR-0041` T1 e `ADR-0045` F1 (la guardia dell'amministratore del server); issue #500 (FEAT-42)
- **Migrazioni:** `0045_panel_branding.sql` (additiva)

Questo ADR dà all'amministratore del server due scelte che oggi sono fisse nel codice: il **nome** del pannello («Hosting Panel») e il suo **colore d'accento** (blu). Il nome compare nella barra laterale, nella scheda del browser e nelle pagine di accesso; l'accento colora ogni pagina, nei due temi. Non porta niente di nuovo al cliente oltre ciò che vede.

---

## 1. Contesto

Il passo 1 del rifacimento ha costruito le quattro coppie d'accento (`blue`, `teal`, `violet`, `rose`, ciascuna con un valore chiaro e uno scuro, provate dal test di contrasto) e le regole CSS `[data-accent=…]`. Ma nulla scrive `data-accent`, quindi ogni pannello è blu; e il nome sta in `layout.tsx` (titolo della scheda) e nei file dei messaggi (`shell.productName`). Non c'è un'impostazione salvata, una route né una pagina.

Che cosa c'è già e questo ADR riusa:

- **La forma delle impostazioni del relay della posta** (`ADR-0018`): `GET` e `PATCH` sotto `/v1/admin/…`, dietro `requireServerAdmin`, una sola riga in una tabella, una riga di audit per ogni modifica scritta nella stessa transazione del salvataggio.
- **Le route aperte**: nessun guardiano globale le tiene chiuse o aperte. Una route è aperta se il suo controller non chiama l'autorizzazione (l'accesso, le due route del ripristino della password, le sonde di salute); un test le elenca una per una (`OPEN_ROUTES`) e fallisce se ne compare una che non è nell'elenco.
- **Il server del pannello web** (Next.js), che legge l'API con l'aiuto del server (`server-api`) e scrive il tema su `<html>` prima di inviare la pagina.

I vincoli sono quelli di `HARNESS.md`: nessuna dipendenza npm, programma dell'host o variabile d'ambiente nuova; nessun segreto in una riga di audit.

## 2. Decisioni

### B1 — Che cosa si salva

Una **sola riga**, nella tabella `panel_branding`:

- `id` `SMALLINT`, chiave primaria, valore 1 e nessun altro (`CHECK (id = 1)`): una seconda riga è impossibile;
- `name` `TEXT`, predefinito `Hosting Panel`;
- `accent` `TEXT`, uno fra `blue`, `teal`, `violet`, `rose` (`CHECK`), predefinito `blue`;
- `updated_at` e `updated_by_user_id` (nullo; `ON DELETE SET NULL`, come la tabella del relay).

**Senza riga valgono i predefiniti**: nome «Hosting Panel» e accento blu. Nessuna riga è inserita dalla migrazione, e il salvataggio è un `INSERT … ON CONFLICT (id) DO UPDATE`. Così un pannello che non ha mai usato la pagina si comporta come oggi, e la migrazione non ha niente da riempire.

### B2 — Le regole del nome

- Il nome è **tagliato ai bordi** (spazi iniziali e finali tolti) e poi deve avere da **1 a 40 caratteri**. Si contano le unità di `String.prototype.length`, la stessa del `maxLength` del campo, così il campo e l'API rifiutano lo stesso testo.
- Sono rifiutati i **caratteri di controllo** (`\p{Cc}`), le **sostituzioni di direzione** U+202A–U+202E e gli **isolati** U+2066–U+2069: un nome non deve poter riordinare il testo accanto, nella scheda del browser o nella barra laterale. Lettere accentate ed emoji sono ammesse.
- L'accento è una delle quattro chiavi. Qualunque altro valore, e qualunque altro campo nel corpo, è rifiutato (`400`, `VALIDATION_ERROR`).
- Il **monogramma** della barra laterale (la «marca») non è salvato: è calcolato dal nome, con la prima lettera (un punto di codice intero, maiuscolo) di ciascuna delle prime due parole.

### B3 — Le route e chi le usa

| Route | Chi | Che cosa |
|---|---|---|
| `GET /v1/admin/branding` | amministratori del server | nome e accento salvati, o i predefiniti |
| `PATCH /v1/admin/branding` | amministratori del server | salva nome e accento, scrive l'audit |
| `GET /v1/branding` | **chiunque, senza sessione** | solo `{ data: { name, accent } }` |

- Le due route dell'amministratore sono dietro `requireServerAdmin(…, null, "branding")` prima di ogni altro controllo, come il relay della posta. Un cliente, il titolare di un'organizzazione, una chiave API o una visita di assistenza ottengono `403` e una riga di audit di rifiuto; chi non ha una sessione ottiene `401`. Un corpo malformato è rifiutato (`400`) solo dopo l'autorizzazione.
- **La route pubblica esiste perché le pagine di accesso, di ripristino e di cambio password devono mostrare il nome prima che qualcuno abbia una sessione.** Restituisce **solo** il nome e la chiave dell'accento: non l'ora della modifica, non chi l'ha fatta, non altro. Sono due scelte di aspetto, già visibili a chiunque apra la pagina di accesso; l'amministratore non ci metta niente di riservato.
- È una lettura di una riga e non cambia niente. Funziona senza cookie e con il cookie di una sessione scaduta, perché non guarda la sessione.

### B4 — La riga di audit

Ogni `PATCH` scrive, **nella stessa transazione del salvataggio**, la riga `admin.branding.update` con l'amministratore come autore, tipo di destinazione `panel_branding` e nessun id. I dettagli portano il nome e l'accento **nuovi** e quelli **di prima** (i predefiniti, se non c'era una riga). Il nome non è un segreto, quindi si scrive in chiaro. Un salvataggio che non cambia niente scrive comunque la riga: dice chi l'ha premuto e quando.

### B5 — Quando l'API non si raggiunge

Il server web legge `GET /v1/branding` una volta per richiesta, senza inoltrare la sessione, senza cache e con un limite di **1500 ms**, e ne controlla la forma. In **qualunque** fallimento (rete, ritardo, stato diverso da 200, corpo non valido) usa i predefiniti: nome «Hosting Panel» e accento blu. Nessuna pagina si rompe e nessuna attende più di 1,5 secondi per un colore.

### B6 — La pagina

Una pagina **Marchio** (`Branding`), la seconda del gruppo Panel della barra laterale dell'amministratore (dopo Aggiornamenti) e raggiungibile da Ctrl K: un campo per il nome, quattro campioni etichettati per l'accento e un'anteprima in tutti e due i temi. Dopo il salvataggio la pagina si aggiorna da sé, così la cornice prende il nome e l'accento nuovi. L'accento è scritto come `data-accent` su `<html>` dal server, prima che la pagina parta: nessun lampo del vecchio colore.

### B7 — Che cosa non è incluso

- **Il caricamento di un logo.** La marca è sempre il monogramma del nome.
- **Il marchio nelle e-mail.** I testi e il mittente delle e-mail del pannello restano come sono.
- Un colore libero (solo le quattro coppie provate dal contrasto), un nome per cliente e un'icona della scheda propria.

## 3. Conseguenze

- Una migrazione additiva: una tabella nuova che nessuna release precedente nomina. Dopo un ripristino automatico la release precedente mostra il nome e l'accento fissi, come prima. Nessun cancello del downgrade.
- Una route pubblica in più. L'elenco delle route aperte dei test la nomina; il resto delle route sotto `/v1/admin/` resta chiuso a chi non è amministratore.
- Ogni pagina del pannello legge il marchio all'arrivo di una richiesta. La lettura è una riga e ha un limite di tempo; il costo peggiore è 1,5 secondi, e solo se l'API non risponde.

## 4. Come è stato costruito

- **Database** (`packages/database`): `migrations/0045_panel_branding.sql`, la tabella `panelBranding` in `schema.ts`, `panel-branding-repository.ts` con `getBranding` e `saveBranding`.
- **Contratti** (`packages/contracts/src/branding.ts`): `BRANDING_ACCENT_KEYS`, `BrandingAccentSchema`, `BRANDING_NAME_MAX`, `BrandingNameSchema`, `BrandingInputSchema` (rifiuta i campi in più), `BrandingDto` e `DEFAULT_BRANDING`.
- **API** (`apps/api/src/branding/branding.service.ts`, `controllers/admin-branding.controller.ts`, `controllers/branding.controller.ts`): le tre route, il salvataggio con l'audit in una transazione che prende prima un lock consultivo (`pg_advisory_xact_lock`), così due salvataggi che si sovrappongono non scrivono lo stesso valore «di prima» nell'audit, `docs/api/openapi.yaml`.
- **Web**: `lib/branding.ts` (la lettura, con ripiego campo per campo: un nome non mostrabile torna a «Hosting Panel» e tiene l'accento, e viceversa), il layout radice (`data-accent`, il titolo della scheda col solo nome e senza modello, il contesto `BrandingProvider`), `lib/page-title.ts` (`pageTitle`, che scrive «pagina - nome» per intero perché Next riempie ogni `%s` di un modello di titolo), `lib/initials.ts` (`brandMark`), la testata comune delle pagine di accesso, la pagina `/admin/branding` e il suo modulo, le regole CSS dei temi (la luce anche su un elemento figlio, per l'anteprima).

## 5. Che cosa è provato

- `packages/contracts/test/branding.test.ts`: i bordi di 40 e 41 caratteri, il nome fatto di soli spazi, il nome tagliato, i caratteri rifiutati (`\u0007`, `‮`, `⁧`), una lettera accentata e un'emoji accettate, i campi in più rifiutati.
- `packages/database/test/panel-branding-database.test.ts`: la migrazione si ripete, nessuna riga all'inizio, il salvataggio inserisce e poi sostituisce, una seconda riga e un accento sconosciuto sono impossibili, i predefiniti delle colonne, l'utente cancellato svuota il riferimento.
- `apps/api/test/branding.integration.test.ts`: l'amministratore legge i predefiniti, salva e rilegge; un cliente e un chiamante anonimo sono rifiutati; la route pubblica restituisce esattamente due chiavi, con e senza sessione; la riga di audit; l'ordine del lock consultivo prima della lettura del valore di prima; l'input errato dà `400`.
- `apps/api/test/admin-route-guard.integration.test.ts`, `password-change-guard.qa.test.ts`, `support-access-tenancy.integration.test.ts`, `openapi-routes.test.ts`: le route nuove negli elenchi che le fissano.
- `apps/web/test/branding-read.test.ts`: la lettura con ripiego (rete, ritardo, stato, corpo non valido).
- `apps/web/test/branding-sign-in.test.ts`: la testata comune e il titolo delle quattro pagine di accesso.
- `apps/web/test/branding-page.test.ts`: la pagina, il modulo (campo del nome, campioni dell'accento con la tastiera, salvataggio, esiti) e l'anteprima nei due temi.
- `apps/web/test/branding-bff.test.ts`: la route che inoltra il salvataggio e rifiuta prima dell'API ciò che l'API rifiuterebbe.
- `apps/web/test/root-layout.test.ts`, `shell-frame.test.ts`, `shell-customer-nav.test.ts`, `theme-choice.test.ts`: `data-accent` sulla radice, il titolo `%s - <nome>`, il monogramma e il nome nelle barre laterali, il menu del tema che non toglie l'accento.
- `apps/web/test/shell-admin-nav.test.ts`, `shell-search.test.ts`: la voce nella barra laterale e in Ctrl K.
- `apps/web/test/theme-tokens.test.ts`, `m6-web-qa-guards.test.ts`: le regole CSS (una coppia tema e accento su un elemento, qualunque sia la pagina) e la route nuova tra quelle che controllano il corpo.

## 6. Non provato

- **Un browser vero.** L'assenza di lampo del vecchio accento e l'anteprima nei due temi sono provate sul markup e sulle regole CSS, non su uno schermo.
- **Un server con l'API ferma.** Il ripiego è provato con una lettura che fallisce o scade, non spegnendo il servizio.
