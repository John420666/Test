# AI Nástroje – přesný postup nasazení (ručně, bez clasp)

> Proč ručně: v tomto cloudovém prostředí není k dispozici přihlášení ke
> Google účtu ani `clasp` (`~/.clasprc.json` neexistuje), takže tabulku
> „AI Nástroje“ nelze otevřít odsud. Vše je proto připravené lokálně.
> Nasazení níže trvá pár minut a je bezpečné – nic se nemaže, původní
> data se před změnou struktury zálohují do listu `Záloha_<datum>`.

## Obsah balíčku

| Soubor | K čemu je |
| --- | --- |
| `Code.gs` | **Celý** Apps Script – jediný soubor, který vkládáte do editoru |
| `appsscript.json` | Manifest (jen pro clasp / pokročilé; v ručním postupu níže není potřeba) |
| `API.md` | Krátký popis API pro vývojáře Android aplikace (totéž je i v listu `Návod`) |
| `test-api.sh` | Curl testy po nasazení (list, upsert, move, delete, delta, konflikt) |
| `testy/local-mock-test.mjs` | Lokální test logiky bez Googlu (mock SpreadsheetApp) – důkaz, že logika funguje |

## Krok 1 – otevřete Apps Script v kontejneru tabulky

1. Otevřete Google tabulku **„AI Nástroje“**.
2. V horním menu klikněte **Rozšíření → Apps Script**.
   (Otevře se editor projektu, který je navázaný na tuto tabulku – důležité:
   skript musí být *container-bound*, jinak `getActiveSpreadsheet()` nenajde tabulku.)
3. Smažte předvyplněný obsah souboru `Code.gs` (v novém projektu je tam ukázkový
   `myFunction`) a **vložte celý obsah přiloženého `Code.gs`**.
4. Uložte (Ctrl+S). Žádné další soubory v editoru nejsou potřeba.

## Krok 2 – první spuštění (setup)

1. V horní liště editoru vyberte funkci **`setupSpreadsheet`** a klikněte **Spustit**.
2. Google vás požádá o autorizaci – povolte oprávnění pro váš účet
   (skript běží jako vy; `USER_DEPLOYING`).
   - Pokud se objeví varování „Aplikace není ověřená“ → **Upřesnit → Přesto přejít** (je to váš vlastní skript).
3. Setup provede (idempotentně, můžete pustit opakovaně):
   - je-li v listu `Data` něco, co ještě není v novém formátu, uloží kopii do **`Záloha_<datum>`** dřív, než sáhne na hlavičku (data se mapují podle názvů sloupců, nic se nemaže);
   - vytvoří/quaranti hlavičku `A1:R18`, listy **`Strom`**, **`Návod`**, **`Log`**;
   - založí kořenové sekce: `Uncensored AI`, `Free Agenti CLI`, `Agenta Tools`, `Agents MCP`, `Agents Skills`;
   - přidá ukázky s `Poznámka = UKÁZKA` (podsekci *Prohlížeč* pod *Agents MCP* + 2 ukázkové položky) – můžete je smazat;
   - nastaví vzorce `Cesta`/`Hloubka`, filtr, zmrazení hlavičky a sloupce Název,
     střídavé barvy, roletky (Typ/Stav), checkboxy, podmíněné formátování a seskupí+skryje technické sloupce (A:B a O:R);
   - nainstaluje triggery (installable `onEdit` + `onChange`, týdenní záloha pondělí 03:00);
   - **vygeneruje dlouhý náhodný token** a uloží ho do **Vlastností skriptu** (`TOKEN`). Token **není** v kódu ani v žádné buňce tabulky.
4. Po dokončení se zobrazí dialog. Token si opsáte v kroku 4.

Kontrola v tabulce: listy `Data`, `Strom`, `Návod`, `Log`; v `Data` je 5 kořenových
sekcí + ukázky; po přechodu do listu `Strom` vidíte strom s odsazením.

> Pozn.: mezi sloupci A:B a O:R uvidíte tlačítko `+` – tím skupiny rozbalíte.
> Skript běží i se skrytými sloupci normálně.

## Krok 3 – nasazení web app

1. V editoru: **Nasazení → Nové nasazení**.
2. ⚙️ (Typ) → **Webová aplikace**.
3. Nastavte přesně:
   - **Popis:** např. `AI Nástroje API v1`
   - **Spouštět jako:** **Já** (`USER_DEPLOYING`)
   - **Přístup:** **Kdokoliv** – v novém rozhraní volba odpovídající
     „Anyone“ / „Kdokoliv s odkazem“ (v manifestu `ANYONE_ANONYMOUS`;
     Android aplikace se nepřihlašuje ke Google účtu, autorizaci přes
     Apps Script řeší **náš token**, ne Google login).
4. **Nasadit** → povolte oprávnění, pokud je to potřeba.
5. Zkopírujte **URL webové aplikace** (`https://script.google.com/macros/s/…/exec`).
   Pozor: URL patří vždy k *tomuto nasazení*. Při úpravách kódu používejte
   **Upravit nasazení** (stejná URL zůstane), ne „Nové nasazení“.

## Krok 4 – zkopírování URL a TOKENU do trezoru v aplikaci

Na konci odpovědi / v tomto balíčku jsou vyhrazená místa. Token získáte jedním
ze způsobů (obojí ukazuje **stejnou hodnotu z Vlastností skriptu**):

- tabulka → menu **AI Nástroje → Zobrazit token (jednorázově)**, nebo
- editor Apps Scriptu → ⚙️ **Nastavení projektu → Vlastnosti skriptu** → klíč **`TOKEN`**.

```
URL web app:  <sem vložte URL z kroku 3>
TOKEN:        <sem vložte hodnotu z Vlastností skriptu>
```

Token nikdy neposílejte e-mailem, nepište do tabulky (ani do listu Návod/Log –
skript ho tam nikdy nepíše) a nesdílejte ho v repu/kódu aplikace jako veřejný.
V Android aplikaci patří do trezoru (EncryptedSharedPreferences/Keystore).

## Krok 5 – otestování (curl)

V adresáři s `test-api.sh`:

```bash
export WEBAPP_URL="https://script.google.com/macros/s/…/exec"
export API_TOKEN="…"          # token z kroku 4
./test-api.sh
```

Script (vyžaduje `curl` + `python3`) prověří: zamítnutí špatného tokenu,
`list`, `upsert` přes „Zařadit do“ s vytvořením chybějících podsekcí,
konflikt (`baseUpdated`), `move` do kořene, měkké `delete` a nakonec
`list?since=<čas před testem>` (delta musí obsahovat TEST záznamy
v posledním stavu `deleted:true`). Testovací záznamy na konci měkké smaže;
v listu `Data` zůstanou jako řádky se `Smazáno = TRUE` (to je záměr –
řádky se nikdy fyzicky nemažou) a v listu `Strom` zmizí.

> První volání web app může trvat déle (cold start) a curl může dostat
> přesměrování na `script.googleusercontent.com` – skript používá `curl -L`.
> Apps Script má denní kvóty (URL fetch, runtime); cache GET odpovědi je 60 s.

## Krok 6 – co zkontrolovat v tabulce

- [ ] Nový řádek: zadejte do sloupců Název, URL, Zařadit do → po uložení buňky
      skript doplní ID/Typ/Rodič/Stav/Pořadí/časy a „Zařadit do“ vymaže; chybějící
      podsekce se vytvoří.
- [ ] Duplicitní URL ve stejné sekci → v Poznámce přibude `⚠ DUPLICITA: …`.
- [ ] List `Strom` obsahuje všechny nesmazané záznamy s odsazením.
- [ ] List `Log` obsahuje záznam `setup`.

## Volitelně: nasazení přes clasp (máte-li účet přihlášený lokálně)

```bash
npm i -g @google/clasp
clasp login
# v adresáři s Code.gs + appsscript.json, v kontejneru tabulky:
clasp create --type webapp --title "AI Nástroje"   # NEBO připojte k existujícímu projektu přes .clasp.json scriptId
clasp push
clasp deploy -d "AI Nástroje API v1"
```

Ruční postup výše je stejný výsledek bez clasp; `appsscript.json` v balíčku
obsahuje stejné nastavení web app (`USER_DEPLOYING` + `ANYONE_ANONYMOUS`).

## Bezpečnost / provoz

- Token lze kdykoliv vyměnit: tabulka → menu **AI Nástroje → Vygenerovat nový token**
  (starý okamžitě přestane platit – nezapomeňte aktualizovat aplikaci).
- Log nikdy neobsahuje token ani celé záznamy; omezuje se na ~500 řádků.
- Automatické zálohy: pondělí 03:00 → `AutoZáloha_<datum>`, uchovává se posledních 8.
  Ruční záloha je v menu **AI Nástroje → Vytvořit zálohu listu Data teď**.
- Kvóty Apps Scriptu (typicky): 6 min na spuštění, denní limity URL fetch /
  emailů ap. Skript čte celý list jedním `getValues`, zapisuje dávkově
  `setValues` a GET odpovědi cachuje 60 s, takže se do limitů běžná
  databáze nástrojů pohodlně vejde. Pro velké objemy používejte
  `limit`/`offset` u `list`.
