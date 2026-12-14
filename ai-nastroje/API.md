# AI Nástroje – API pro Android aplikaci (web app)

Krátký kontrakt pro vývojáře aplikace. Stejný text se po setupu zapíše i do
listu **Návod** v tabulce (sekce 5).

## Základ

- **Base URL:** URL nasazené web app `https://script.google.com/macros/s/…/exec`
  (Apps Script přesměruje na `script.googleusercontent.com` – HTTP klient musí
  následovat redirecty, např. OkHttp/Retrofit to dělá standardně).
- **Autentizace:** každý požadavek musí nést **token** – u GET parametr
  `token`, u POST pole `token` v JSON těle (nebo opět parametr v URL).
  Token je dlouhodobý sdílený sekret (Script Properties `TOKEN`, v aplikaci
  v trezoru). Bez správného tokenu vrací API vždy
  `{"ok":false, "error":"Neplatný nebo chybějící token.", "code":"UNAUTHORIZED"}`.
- **Formát:** JSON všude. Časy jsou ISO 8601 UTC (`2026-01-01T12:00:00.000Z`).
- **Chyby (jednotný tvar):** `{"ok":false, "error":"…", "code":"…"}`.
  Kódy: `UNAUTHORIZED`, `VALIDATION_ERROR`, `NOT_FOUND`, `CONFLICT`,
  `INVALID_PARAMETER`, `INVALID_JSON`, `UNKNOWN_ACTION`, `SETUP_REQUIRED`,
  `LOCK_TIMEOUT`, `PARTIAL_ERROR`, `INTERNAL_ERROR`.

## Záznam (record)

```json
{
  "id": "aB3xK9pQ",
  "parentId": "xY7mN2wR",
  "type": "položka",
  "name": "Playwright MCP",
  "url": "https://example.com/playwright-mcp",
  "description": "…",
  "tags": ["automatizace", "prohlížeč"],
  "status": "používám",
  "favorite": true,
  "note": "",
  "source": "https://youtube.com/watch?v=…",
  "order": 10,
  "pathInput": "",
  "path": "Agents MCP > Prohlížeč > Automatizace > Playwright MCP",
  "depth": 3,
  "createdAt": "2026-01-01T12:00:00.000Z",
  "updatedAt": "2026-01-02T08:30:00.000Z",
  "deleted": false
}
```

- `parentId: ""` = kořenová sekce. `type` = `sekce|položka`.
  Položka nikdy není rodičem. `status` ∈
  `nezkoušeno|zkouším|používám|nefunguje|zrušeno`.
- `path`/`depth` server počítá z rodičovského řetězce; klient si je může
  přepočítat sám a musí být na `since` delta idempotentní (viz níže).
- `deleted:true` záznamy chodí v odpovědích schválně – aplikace podle nich
  maže lokální kopii. Nikdy se fyzicky nemažou řádky v tabulce.

## GET – seznam / delta synchronizace

```
GET {base}?action=list&token=…                          → vše
GET {base}?action=list&token=…&since=<ISO>              → jen změněné od since
GET {base}?action=list&token=…&limit=100&offset=200     → stránka
GET {base}?action=ping&token=…                          → {ok:true, serverTime}
```

- `since`: vracejí se záznamy s `updatedAt >= since` **včetně smazaných**.
  Jako další `since` pošlete **`serverTime` z předchozí odpovědi**
  (hraniční záznam se může vrátit znovu – upsert podle `id` to vyřeší).
- Bez `since` se řadí v pořadí tabulky; se `since` podle `updatedAt,id`
  (stabilní pro stránkování). `limit` max 1000, výchozí bez limitu.
- Odpověď:

```json
{
  "ok": true, "action": "list",
  "serverTime": "2026-01-02T08:30:00.000Z",
  "since": "2026-01-01T00:00:00.000Z",
  "total": 42, "offset": 0, "limit": null, "returned": 3,
  "hasMore": false, "nextOffset": null,
  "records": [ … viz záznam výše … ]
}
```

Příklad delta odpovědi (1 nový + 1 smazaný):

```json
{ "ok": true, "action": "list", "serverTime": "2026-01-02T09:00:00.000Z",
  "since": "2026-01-02T08:30:00.000Z", "total": 2, "offset": 0, "limit": null,
  "returned": 2, "hasMore": false, "nextOffset": null,
  "records": [
    { "id": "nEw12345", "parentId": "xY7mN2wR", "type": "položka", "name": "Nový nástroj",
      "url": "https://example.com/novy", "description": "", "tags": [], "status": "nezkoušeno",
      "favorite": false, "note": "", "source": "", "order": 20, "pathInput": "",
      "path": "Agents MCP > Nový nástroj", "depth": 1,
      "createdAt": "2026-01-02T08:45:00.000Z", "updatedAt": "2026-01-02T08:45:00.000Z", "deleted": false },
    { "id": "old98765", "parentId": "", "type": "sekce", "name": "Stará sekce",
      "url": "", "description": "", "tags": [], "status": "zrušeno",
      "favorite": false, "note": "", "source": "", "order": 10, "pathInput": "",
      "path": "Stará sekce", "depth": 0,
      "createdAt": "2025-12-01T00:00:00.000Z", "updatedAt": "2026-01-02T08:50:00.000Z", "deleted": true }
  ] }
```

## POST – zápis (dávkově)

Tělo je JSON. `records` je vždy pole (i pro jeden záznam). Server drží při
zápisu zámek, takže souběh aplikace + ruční úpravy v tabulce je bezpečný.

### upsert – vytvořit / změnit podle `id`

```json
{ "token": "…", "action": "upsert", "records": [
  { "name": "Playwright MCP", "type": "položka",
    "url": "https://example.com/playwright-mcp",
    "pathInput": "Agents MCP > Prohlížeč > Automatizace",
    "tags": ["prohlížeč"], "status": "zkouším", "order": 10 }
] }
```

- Bez `id` server vygeneruje krátké ID a nastaví `createdAt`/`updatedAt`.
- S `id` jde o **patch**: mění se jen pole, která požadavek obsahuje
  (prázdný řetězec pole vyčistí). Klient může poslat celý záznam.
- Místo `parentId` lze poslat **`pathInput`** – cestu kořen → sekce
  oddělenou ` > `. Chybějící sekce se vytvoří; explicitní `parentId` má
  přednost a `pathInput` se pak ignoruje (vrátí se `warning`).
- Validace: `name` povinné, `type` ∈ {sekce, položka}, `status` z výčtu,
  `url` musí začínat `http(s)://`, rodič musí existovat a být sekce,
  nesmí vzniknout cyklus, položka nesmí mít podřízené.

### delete – měkké smazání

```json
{ "token": "…", "action": "delete", "records": [ { "id": "aB3xK9pQ" } ] }
```

Nastaví `deleted:true` + nové `updatedAt`. Podřízené se **nemažou** –
aplikace je pak vidí jako sirotky a měla by je uživateli nabídnout k přesunu.

### move – přesun / přeřazení

```json
{ "token": "…", "action": "move", "records": [
  { "id": "aB3xK9pQ", "parentId": "xY7mN2wR", "order": 30 }
] }
```

`parentId: ""` přesune do kořene. Lze poslat jen `order` (přeřazení v sekci).

### Optimistické konflikty

U existujícího záznamu pošlete **`baseUpdated`** = poslední `updatedAt`
známé ze serveru. Když se řádek mezitím změnil (jiný klient / ruční úprava),
záznam se **nepřepíše** a výsledek obsahuje aktuální verzi:

```json
{ "id": "aB3xK9pQ", "ok": false, "code": "CONFLICT",
  "error": "Konflikt: záznam byl mezitím změněn…",
  "current": { "id": "aB3xK9pQ", "updatedAt": "2026-01-02T09:10:00.000Z", "name": "…", … } }
```

### Odpověď POST

```json
{
  "ok": true, "action": "upsert", "serverTime": "2026-01-02T09:00:00.000Z",
  "results": [
    { "id": "aB3xK9pQ", "ok": true, "action": "created",
      "record": { …uložený záznam včetně vygenerovaného id… } }
  ],
  "summary": { "total": 1, "applied": 1, "failed": 0 }
}
```

Jednotlivé výsledky mohou mít navíc `warning` (např. duplicitní URL ve
stejné sekci – záznam se uloží, ale klient by měl duplicitu ukázat).
Když část dávky selže, je celkové `ok:false` a `code:"PARTIAL_ERROR"`,
úspěšné záznamy jsou přesto uložené (podrobnosti v `results[]`).

## Doporučený synchronizační algoritmus v aplikaci

1. První spuštění: `list` bez `since` (příp. stránkovat `limit/offset`),
   uložit všechny záznamy včetně `serverTime`.
2. Každá další synchronizace: `list&since=<poslední serverTime>` →
   upsert podle `id`, u `deleted:true` lokální záznam odstranit.
3. Vlastní změny posílejte dávkově (`upsert`/`delete`/`move`) s
   `baseUpdated` z poslední známé verze; na `CONFLICT` zahoďte lokální
   změnu a nahraďte ji hodnotou z `current` (nebo nabídněte uživateli merge).
4. Strom si stavte lokálně z `parentId` + `order` (serverové `path/depth`
   je jen pohodlný přepočet). Siromci/cykly po smazání rodiče zobrazte
   v kořeni s varováním – server je nikdy tiše nezahazuje.

## curl příklady

```bash
# seznam
curl -sL "$WEBAPP_URL?action=list&token=$API_TOKEN&limit=5"

# delta od posledního serverTime
curl -sL "$WEBAPP_URL?action=list&token=$API_TOKEN&since=2026-01-01T00:00:00.000Z"

# nový záznam přes cestu (sekce se dotvoří)
curl -sL -X POST "$WEBAPP_URL" -H 'Content-Type: application/json' -d '{
  "token":"'"$API_TOKEN"'", "action":"upsert", "records":[
    {"name":"TEST nástroj","type":"položka","url":"https://example.com/test",
     "pathInput":"Agents MCP > Prohlížeč > Automatizace","status":"nezkoušeno"}]}'
```
