# AI Nástroje – Apps Script balíček

Databáze v Google Sheets (list `Data`, hierarchie přes `Rodič`) + obousměrné
API přes Apps Script web app pro Android aplikaci.

| Soubor | Účel |
| --- | --- |
| `Code.gs` | **Kompletní skript** – vložte do Rozšíření → Apps Script v tabulce „AI Nástroje“, pak spusťte `setupSpreadsheet()` |
| `POSTUP_NASAZENI.md` | Přesný postup krok za krokem (setup, token, nasazení web app, testy) |
| `API.md` | Krátký popis API pro vývojáře aplikace (endpointy, formáty, ukázky odpovědí) |
| `test-api.sh` | Automatický curl test nasazené web app (list/upsert/move/delete/delta/konflikt) |
| `appsscript.json` | Manifest pro clasp (web app: spouštět jako já, přístup kdokoliv, token řeší autorizaci) |
| `testy/local-mock-test.mjs` | Lokální test logiky bez Googlu (`node ai-nastroje/testy/local-mock-test.mjs`, 76 asercí) |

Rychlý start: otevřít → `POSTUP_NASAZENI.md`, kroky 1–4. Po setupu se v tabulce
vytvoří listy `Data`, `Strom`, `Návod`, `Log`, kořenové sekce a token
(token se generuje při setupu do Vlastností skriptu – není v tomto balíčku).
