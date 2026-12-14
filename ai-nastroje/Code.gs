/**
 * AI Nástroje – databáze v Google Sheets + obousměrné API (Apps Script web app)
 * ============================================================================
 * Jeden plochý list "Data", hierarchie přes sloupec Rodič (ID nadřazené sekce).
 * Sloupečky A:R viz HEADERS níže. Tento soubor je kompletní: stačí ho vložit
 * do Rozšíření → Apps Script v kontejneru tabulky "AI Nástroje", spustit
 * funkci setupSpreadsheet(), povolit oprávnění a nasadit jako web app.
 *
 * Architektura / limity Apps Scriptu:
 *  - čtení: jeden getValues() na celý rozsah (žádné procházení buněk po jedné)
 *  - zápis: dávkový setValues() po souvislých blocích řádků
 *  - GET list: krátká CacheService cache (60 s, verze v Script Properties)
 *  - zápis: LockService (document lock), optimistický konflikt přes baseUpdated
 *  - mazání: pouze měkké (Smazáno=TRUE), řádky se nikdy fyzicky nemažou
 *
 * Token se generuje při prvním setupu do Script Properties (klíč TOKEN).
 * Nikdy token nedávejte do kódu, do listu Návod ani do Logu.
 */

const SHEET_DATA = 'Data';
const SHEET_STROM = 'Strom';
const SHEET_NAVOD = 'Návod';
const SHEET_LOG = 'Log';
const TOKEN_PROPERTY = 'TOKEN';
const CACHE_VERSION_PROPERTY = 'CACHE_VERSION';
const MAX_LOG_DATA_ROWS = 500;
const TEMPLATE_LAST_ROW = 1000; // rozsah validací / podmíněného formátování

const HEADERS = [
  'ID',         // A
  'Rodič',      // B
  'Typ',        // C  sekce / položka
  'Název',      // D
  'URL',        // E
  'Popis',      // F
  'Štítky',     // G  oddělené čárkou
  'Stav',       // H  nezkoušeno / zkouším / používám / nefunguje / zrušeno
  'Oblíbené',   // I  checkbox
  'Poznámka',   // J
  'Zdroj',      // K  např. URL YouTube videa
  'Pořadí',     // L  číslo, řazení v rámci rodiče
  'Zařadit do', // M  vstupní cesta, např. "Agents MCP > Prohlížeč > Automatizace"
  'Cesta',      // N  vzorec, jen ke čtení
  'Hloubka',    // O  vzorec, jen ke čtení
  'Vytvořeno',  // P  ISO čas, nastavuje skript
  'Upraveno',   // Q  ISO čas, nastavuje skript
  'Smazáno'     // R  TRUE/FALSE, měkké mazání
];

const COL = {
  ID: 0, PARENT: 1, TYPE: 2, NAME: 3, URL: 4, DESCRIPTION: 5, TAGS: 6,
  STATUS: 7, FAVORITE: 8, NOTE: 9, SOURCE: 10, ORDER: 11, PATH_INPUT: 12,
  PATH: 13, DEPTH: 14, CREATED: 15, UPDATED: 16, DELETED: 17
};

const TYPES = ['sekce', 'položka'];
const STATUSES = ['nezkoušeno', 'zkouším', 'používám', 'nefunguje', 'zrušeno'];
const ROOT_SECTIONS = ['Uncensored AI', 'Free Agenti CLI', 'Agenta Tools', 'Agents MCP', 'Agents Skills'];
const AUTO_WARN_PREFIXES = ['⚠ DUPLICITA:', '⚠ DUPLICITNÍ ID:', '⚠ RODIČ:', '⚠ CYKLUS:', '⚠ TYP:', '⚠ ZAŘADIT DO:'];

/* ============================================================================
 * VSTUPNÍ BODY – menu, setup, triggery
 * ========================================================================== */

function onOpen() {
  safeCall_('onOpen menu', function () {
    SpreadsheetApp.getUi()
      .createMenu('AI Nástroje')
      .addItem('Nastavit / opravit tabulku', 'setupSpreadsheet')
      .addItem('Zobrazit token (jednorázově)', 'zobrazitToken')
      .addItem('Vygenerovat nový token', 'regenerovatToken')
      .addItem('Vytvořit zálohu listu Data teď', 'vytvorZalohuTed')
      .addItem('Přestavět list Strom', 'prestavetStrom')
      .addToUi();
  });
}

/**
 * Hlavní idempotentní nastavení. Bezpečné pustit opakovaně:
 * - existující list Data před změnou struktury zálohuje do Záloha_<datum>
 * - data se nepřepisují (při změně názvů sloupců se mapují podle hlaviček)
 * - kořenové sekce a ukázky se nevytváří duplicitně
 * - triggery onEdit/onChange a týdenní zálohy se nepřeinstalují duplicitně
 */
function setupSpreadsheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('setupSpreadsheet: nenašel jsem aktivní tabulku. Spusťte funkci z editoru Apps Scriptu v kontejneru tabulky „AI Nástroje“.');

  let tokenVygenerovan = false;
  const lock = LockService.getDocumentLock();
  lock.waitLock(30000);
  try {
    backupExistingDataSheetIfNeeded_(ss);

    const dataSheet = ensureSheet_(ss, SHEET_DATA, 0);
    preserveOrWriteHeaders_(dataSheet);

    ensureSheet_(ss, SHEET_STROM, 1);
    ensureSheet_(ss, SHEET_NAVOD, 2);
    ensureSheet_(ss, SHEET_LOG, 3);
    ensureLogHeader_(ss);

    // Kořenové sekce + ukázky (idempotentně, přes společný kontext)
    const ctx = readSheetContext_(dataSheet);
    // Zachovaná stará data hned dostanou ID/výchozí hodnoty a případná varování.
    processSmartEntry_(ctx.values, new Set(), true).forEach(function (idx) { ctx.changed.add(idx); });
    const now = new Date();
    ROOT_SECTIONS.forEach(function (name) {
      ensureSection_(ctx, '', name, now);
    });
    const agentsMcpId = findSectionIdByParentAndName_(ctx, '', 'Agents MCP');
    const prohlizecId = ensureSection_(ctx, agentsMcpId, 'Prohlížeč', now, 'UKÁZKA');
    ensureItem_(ctx, prohlizecId, {
      name: 'Příklad nástroje – Playwright MCP (UKÁZKA)',
      url: 'https://example.com/ai-nastroje-ukazka',
      description: 'Ukázková položka. Po ověření principu ji smažte tak, že do sloupce Smazáno dáte TRUE – nebo řádek celý vymažte ručně, je to jen ukázka.',
      tags: 'ukázka',
      status: 'zkouším',
      note: 'UKÁZKA',
      order: 10
    }, now);
    ensureItem_(ctx, agentsMcpId, {
      name: 'Příklad přímé položky v kořeni (UKÁZKA)',
      url: 'https://example.com/ai-nastroje-ukazka-2',
      description: 'Druhá ukázka: položka může viset přímo pod kořenovou sekcí, nemusí být v podsekci.',
      tags: 'ukázka',
      status: 'nezkoušeno',
      note: 'UKÁZKA',
      order: 10
    }, now);
    writeChangedRows_(dataSheet, ctx.values, ctx.changed);
    bumpCacheVersion_();

    // Vzorec pro Cestu/Hloubku na stávajících řádcích
    applyPathFormulasToAllDataRows_(dataSheet);
    applyFormatting_(dataSheet);

    writeNavod_(ss);
    rebuildStromFromValues_(ss, ctx.values);

    installTriggers_();

    if (!getApiToken_()) {
      setApiToken_(generateApiToken_());
      tokenVygenerovan = true;
    }
    logEvent_('setup', 'setupSpreadsheet dokončen. Nový token: ' + (tokenVygenerovan ? 'ano' : 'ne (použit stávající)'));
  } finally {
    lock.releaseLock();
  }

  const msg = 'Tabulka „AI Nástroje“ je připravena.\n\n' +
    (tokenVygenerovan
      ? 'Byl vygenerován nový API token. Zobrazíte ho přes menu AI Nástroje → Zobrazit token (jednorázově), případně v Nastavení projektu → Vlastnosti skriptu (klíč TOKEN).\n\n'
      : 'Použit byl stávající token z Vlastností skriptu (klíč TOKEN).\n\n') +
    'Další krok: Nasadit → Nové nasazení → Webová aplikace (Spouštět jako: Já, Přístup: Kdokoliv – viz POSTUP_NASAZENI.md).';
  try {
    SpreadsheetApp.getUi().alert(msg);
  } catch (e) {
    Logger.log(msg);
  }
  return msg;
}

/** Jednorázové zobrazení tokenu majiteli (dialog + log spuštění). */
function zobrazitToken() {
  let token = getApiToken_();
  if (!token) {
    SpreadsheetApp.getUi().alert('Token zatím neexistuje. Nejdřív spusťte z menu „Nastavit / opravit tabulku“ (setupSpreadsheet).');
    return;
  }
  Logger.log('TOKEN: ' + token);
  SpreadsheetApp.getUi().alert('API token (zkopírujte do trezoru v aplikaci, nikam jinam ho nepište):\n\n' + token);
}

/** Vygeneruje nový token. Starý okamžitě přestane platit – aplikace musí dostat nový. */
function regenerovatToken() {
  const ui = SpreadsheetApp.getUi();
  const answer = ui.alert('Vygenerovat nový token?', 'Starý token okamžitě přestane fungovat a Android aplikace přestane synchronizovat, dokud do ní nový token nezadáte. Pokračovat?', ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return;
  const token = generateApiToken_();
  setApiToken_(token);
  bumpCacheVersion_();
  logEvent_('token', 'Token byl regenerován (hodnota se do Logu nezapisuje).');
  Logger.log('NOVÝ TOKEN: ' + token);
  ui.alert('Nový token (uložen do Vlastností skriptu, klíč TOKEN):\n\n' + token);
}

function vytvorZalohuTed() {
  const lock = LockService.getDocumentLock();
  lock.waitLock(30000);
  try {
    const name = createBackupCopy_('Záloha_');
    logEvent_('backup', 'Ruční záloha: ' + name);
    SpreadsheetApp.getUi().alert('Vytvořena záloha listu Data:\n' + name);
  } finally {
    lock.releaseLock();
  }
}

function prestavetStrom() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_DATA);
  if (!sheet) throw new Error('List Data neexistuje. Nejdřív opusťte setupSpreadsheet.');
  const values = readAllValues_(sheet);
  rebuildStromFromValues_(ss, values);
}

/** Installable triggery – registruje je setupSpreadsheet(). */
function handleEditInstallable(e) { processEditEvent_(e); }
function handleChangeInstallable(e) { processEditEvent_(e); }

/** Jednoduchý trigger (běží automaticky, pokud existuje funkce onEdit). Logika je idempotentní. */
function onEdit(e) { processEditEvent_(e); }

/** Týdenní automatická záloha (registruje setup). Uchovává posledních 8 AutoZáloha_*. */
function weeklyBackupAuto() {
  const lock = LockService.getDocumentLock();
  try {
    lock.waitLock(30000);
    const name = createBackupCopy_('AutoZáloha_');
    pruneAutoBackups_(8);
    logEvent_('backup', 'Týdenní záloha: ' + name + ' (uchováno posledních 8).');
  } catch (e) {
    logEvent_('backup', 'Týdenní záloha selhala: ' + e.message, 'ERROR');
    throw e;
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
}

/* ============================================================================
 * CHYTRÉ ZADÁVÁNÍ – zpracování úprav v listu Data (onEdit / onChange)
 * ========================================================================== */

function processEditEvent_(e) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) return;
  const sheet = ss.getSheetByName(SHEET_DATA);
  if (!sheet) return;

  let affected = null; // Set indexů řádků (0-based v poli values), do kterých uživatel sáhl
  if (e && e.range) {
    try {
      const rangeSheet = e.range.getSheet();
      if (rangeSheet && rangeSheet.getName() !== SHEET_DATA) return;
      affected = new Set();
      const start = e.range.getRow(); // 1-based věcně = index+1
      const count = e.range.getNumRows() || 1;
      for (let i = 0; i < count; i++) {
        if (start - 1 + i >= 1) affected.add(start - 1 + i); // nikdy záhlaví (řádek 1)
      }
    } catch (ignore) { affected = null; }
  }

  const lock = LockService.getDocumentLock();
  lock.waitLock(30000);
  try {
    const values = readAllValues_(sheet);
    const scanAll = !affected; // onChange bez rozsahu: projdi vše, oprav jen to, co je nedokončené
    const changed = processSmartEntry_(values, affected || new Set(), scanAll);
    if (changed.size) {
      writeChangedRows_(sheet, values, changed);
      bumpCacheVersion_();
      rebuildStromFromValues_(ss, values);
    }
  } catch (err) {
    logEvent_('edit', 'processEditEvent selhal: ' + err.message, 'ERROR');
    throw err;
  } finally {
    lock.releaseLock();
  }
}

/**
 * Jádro chytrého zadávání nad poli values (mění pole přímo, vrací množinu změněných řádků).
 * - řádku bez ID přidělí ID + Vytvořeno + Upraveno (předběžný průchod všemi neprazdnými řádky,
 *   takže hromadné vložení více řádků najednou z Gemini dostane ID všem řádkům)
 * - při přímé úpravě (affected) nebo při vlastní opravě aktualizuje Upraveno
 * - „Zařadit do“ + prázdný Rodič → najde/vytvoří sekce cesty, doplní Rodič, sloupec vymaže
 * - duplicitní URL ve stejném rodiči → VAROVÁNÍ do Poznámky (nikdy nemažeme)
 * - neexistující rodič / rodič-položka / cyklus → VAROVÁNÍ do Poznámky
 */
function processSmartEntry_(values, affected, scanAll) {
  const changed = new Set();
  const now = nowIso_();
  const existingIds = new Set();
  values.forEach(function (r, i) {
    if (i === 0) return;
    const id = String(padRow_(r)[COL.ID] || '').trim();
    if (id) existingIds.add(id);
  });

  // Předprůchod: ID všem neprázdným řádkům bez ID (hromadné vložení, nové podsekce z cesty…)
  for (let i = 1; i < values.length; i++) {
    const row = padRow_(values[i]);
    values[i] = row;
    if (rowIsEmpty_(row)) continue;
    if (!String(row[COL.ID] || '').trim()) {
      const id = generateShortId_(existingIds);
      row[COL.ID] = id;
      existingIds.add(id);
      if (!row[COL.CREATED]) row[COL.CREATED] = now;
      row[COL.UPDATED] = now;
      changed.add(i);
    }
  }

  const targets = [];
  if (scanAll) {
    for (let i = 1; i < values.length; i++) if (!rowIsEmpty_(values[i])) targets.push(i);
  } else {
    affected.forEach(function (i) { targets.push(i); });
  }
  targets.sort(function (a, b) { return a - b; });

  targets.forEach(function (idx) {
    if (idx < 1 || idx >= values.length) return;
    const row = values[idx];
    if (rowIsEmpty_(row)) return;
    let modified = false;
    const touch = function () { modified = true; };

    // Výchozí Typ podle obsahu (Gemini často vyplní jen Název + URL + Zařadit do)
    const rawType = normalizeType_(row[COL.TYPE]);
    if (!row[COL.TYPE]) { row[COL.TYPE] = String(row[COL.URL] || '').trim() ? 'položka' : 'sekce'; touch(); }
    else if (rawType && rawType !== row[COL.TYPE]) { row[COL.TYPE] = rawType; touch(); }

    if (!row[COL.STATUS]) { row[COL.STATUS] = 'nezkoušeno'; touch(); }
    if (row[COL.DELETED] === '' || row[COL.DELETED] === null || row[COL.DELETED] === undefined) { row[COL.DELETED] = false; touch(); }
    if (row[COL.FAVORITE] === '' || row[COL.FAVORITE] === undefined) { row[COL.FAVORITE] = false; touch(); }
    if (!row[COL.CREATED]) { row[COL.CREATED] = now; touch(); }

    // Chytré zařazení podle cesty
    const pathInput = String(row[COL.PATH_INPUT] || '').trim();
    if (pathInput && !String(row[COL.PARENT] || '').trim()) {
      const parentId = resolveOrCreatePath_(values, pathInput, now, changed, existingIds);
      if (parentId) {
        row[COL.PARENT] = parentId;
        row[COL.PATH_INPUT] = '';
        touch();
      }
    }

    if ((row[COL.ORDER] === '' || row[COL.ORDER] === null || row[COL.ORDER] === undefined) && String(row[COL.NAME] || '').trim()) {
      row[COL.ORDER] = nextOrderForParent_(values, String(row[COL.PARENT] || ''), idx);
      touch();
    }

    // Varování přegenerujeme od nuly (staré automatické části Poznámky odstraníme, uživatelský text zůstane)
    const warnings = collectRowWarnings_(values, idx, pathInput);
    const cleanNote = stripAutoWarnings_(String(row[COL.NOTE] || ''));
    const newNote = [cleanNote].concat(warnings).filter(function (s) { return s && String(s).trim(); }).join(' | ');
    if (newNote !== String(row[COL.NOTE] || '')) { row[COL.NOTE] = newNote; touch(); }

    const userTouched = affected && affected.has(idx);
    if (userTouched || modified) { row[COL.UPDATED] = now; touch(); }
    if (modified) changed.add(idx);
  });

  return changed;
}

function collectRowWarnings_(values, idx, pathInput) {
  const warnings = [];
  const row = padRow_(values[idx]);
  const id = String(row[COL.ID] || '').trim();
  const parentId = String(row[COL.PARENT] || '').trim();

  const dupId = id ? findDuplicateId_(values, idx) : null;
  if (dupId) warnings.push('⚠ DUPLICITNÍ ID: Stejné ID má i řádek ' + (dupId + 1) + '.');

  if (parentId && parentId === id) {
    warnings.push('⚠ RODIČ: Rodič je tento řádek sám.');
  } else if (parentId) {
    const parentIdx = findRowIndexById_(values, parentId);
    if (parentIdx === -1) {
      warnings.push('⚠ RODIČ: Neexistující ID rodiče „' + parentId + '“.');
    } else {
      const parent = padRow_(values[parentIdx]);
      if (normalizeType_(parent[COL.TYPE]) !== 'sekce') {
        warnings.push('⚠ RODIČ: Rodič „' + String(parent[COL.NAME] || parentId) + '“ není sekce – položka nemůže být rodičem.');
      }
      if (id && ancestorChainContains_(values, parentId, id)) {
        warnings.push('⚠ CYKLUS: Cyklus v hierarchii (přes ID „' + id + '“).');
      }
    }
  }
  if (normalizeType_(row[COL.TYPE]) === 'položka' && id && hasChildren_(values, id, idx)) {
    warnings.push('⚠ TYP: Tato položka je rodičem jiných řádků – položka nesmí mít podřízené.');
  }
  if (pathInput && parentId) {
    warnings.push('⚠ ZAŘADIT DO: Sloupec „Zařadit do“ nelze použít, protože Rodič už je vyplněn. Hodnotu ve „Zařadit do“ smažte, jinak bude ignorována.');
  }
  const dupUrlId = findDuplicateUrlId_(values, idx);
  if (dupUrlId) warnings.push('⚠ DUPLICITA: Stejná URL ve stejném rodiči už existuje (ID ' + dupUrlId + '). Nic se nemazalo – zkontrolujte ručně.');

  return warnings;
}

/** Najde/vytvoří sekce podle cesty "A > B > C". Nové sekce připojí na konec pole values. Vrací ID poslední sekce. */
function resolveOrCreatePath_(values, pathString, nowIsoStr, changedSet, existingIds) {
  const segments = String(pathString || '').split('>').map(function (s) { return s.trim(); }).filter(function (s) { return !!s; });
  if (!segments.length) return '';
  const ids = existingIds || collectIds_(values);
  let parentId = '';
  segments.forEach(function (seg) {
    let foundId = '';
    for (let i = 1; i < values.length; i++) {
      const r = padRow_(values[i]);
      if (normalizeBool_(r[COL.DELETED])) continue;
      if (normalizeType_(r[COL.TYPE]) !== 'sekce') continue;
      if (String(r[COL.PARENT] || '').trim() !== parentId) continue;
      if (String(r[COL.NAME] || '').trim().toLowerCase() === seg.toLowerCase()) { foundId = String(r[COL.ID] || '').trim(); break; }
    }
    if (foundId) { parentId = foundId; return; }
    const newId = generateShortId_(ids);
    ids.add(newId);
    const row = emptyRow_();
    row[COL.ID] = newId;
    row[COL.PARENT] = parentId;
    row[COL.TYPE] = 'sekce';
    row[COL.NAME] = seg;
    row[COL.STATUS] = 'nezkoušeno';
    row[COL.FAVORITE] = false;
    row[COL.ORDER] = nextOrderForParent_(values, parentId, -1);
    row[COL.CREATED] = nowIsoStr;
    row[COL.UPDATED] = nowIsoStr;
    row[COL.DELETED] = false;
    values.push(row);
    if (changedSet) changedSet.add(values.length - 1);
    parentId = newId;
  });
  return parentId;
}

/* ============================================================================
 * WEB APP API – doGet / doPost
 * ========================================================================== */

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    if (!isAuthorized_(params.token || params.apiToken)) {
      logEvent_('api', 'GET list – neplatný token odmítnut.', 'WARN');
      return jsonError_('UNAUTHORIZED', 'Neplatný nebo chybějící token.');
    }
    const action = String(params.action || 'list');
    if (action === 'ping') return jsonOutput_({ ok: true, action: 'ping', serverTime: nowIso_() });
    if (action === 'list') return handleList_(params);
    return jsonError_('UNKNOWN_ACTION', 'Neznámá akce „' + action + '“. Podporované: list, ping.');
  } catch (err) {
    logEvent_('api', 'doGet chyba: ' + err.message, 'ERROR');
    return jsonError_('INTERNAL_ERROR', 'Interní chyba: ' + err.message);
  }
}

function doPost(e) {
  let payload = {};
  try {
    payload = parsePostPayload_(e);
  } catch (err) {
    return jsonError_('INVALID_JSON', err.message);
  }
  try {
    const params = (e && e.parameter) || {};
    const tokenCandidate = payload.token || payload.apiToken || params.token || params.apiToken;
    if (!isAuthorized_(tokenCandidate)) {
      logEvent_('api', 'POST – neplatný token odmítnut.', 'WARN');
      return jsonError_('UNAUTHORIZED', 'Neplatný nebo chybějící token.');
    }
    const action = String(payload.action || params.action || '');
    if (['upsert', 'delete', 'move'].indexOf(action) === -1) {
      return jsonError_('UNKNOWN_ACTION', 'Neznámá akce „' + action + '“. Podporované: upsert, delete, move.');
    }
    let records = payload.records || payload.items || payload.data || params.records || params.data;
    if (typeof records === 'string') {
      try { records = JSON.parse(records); } catch (err) { return jsonError_('INVALID_JSON', 'Parametr records/data není platný JSON.'); }
    }
    if (records && !Array.isArray(records) && typeof records === 'object') records = [records];
    if (!Array.isArray(records)) return jsonError_('INVALID_PARAMETER', 'Chybí pole records (JSON).');

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss ? ss.getSheetByName(SHEET_DATA) : null;
    if (!sheet) return jsonError_('SETUP_REQUIRED', 'List Data neexistuje. V tabulce spusťte setupSpreadsheet.');

    const lock = LockService.getDocumentLock();
    lock.waitLock(30000);
    try {
      const ctx = readSheetContext_(sheet);
      const baseTime = new Date();
      let results;
      if (action === 'upsert') results = applyUpsertBatch_(ctx, records, baseTime);
      else if (action === 'delete') results = applyDeleteBatch_(ctx, records, baseTime);
      else results = applyMoveBatch_(ctx, records, baseTime);

      if (ctx.changed.size) {
        writeChangedRows_(sheet, ctx.values, ctx.changed);
        bumpCacheVersion_();
        rebuildStromFromValues_(ss, ctx.values);
      }
      const applied = results.filter(function (r) { return r.ok; }).length;
      logEvent_('api', 'POST ' + action + ': ' + applied + '/' + results.length + ' OK.');
      const allOk = applied === results.length;
      const out = { ok: allOk, action: action, serverTime: nowIso_(), results: results, summary: { total: results.length, applied: applied, failed: results.length - applied } };
      if (!allOk) { out.error = 'Část záznamů se nezdařila – podrobnosti jsou v results (pro konflikty obsahuje aktuální verzi řádku).'; out.code = 'PARTIAL_ERROR'; }
      return jsonOutput_(out);
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    if (String(err.message || '').indexOf('Lock') !== -1 || String(err.message || '').indexOf('lock') !== -1) {
      return jsonError_('LOCK_TIMEOUT', 'Zámek tabulky se nepodařilo získat (souběh). Zkuste požadavek za okamžik znovu.');
    }
    logEvent_('api', 'doPost chyba: ' + err.message, 'ERROR');
    return jsonError_('INTERNAL_ERROR', 'Interní chyba: ' + err.message);
  }
}

function handleList_(params) {
  const sinceRaw = String(params.since || params.od || '');
  let sinceMs = null;
  if (sinceRaw) {
    sinceMs = parseIsoMs_(sinceRaw);
    if (sinceMs === null) return jsonError_('INVALID_PARAMETER', 'Parametr since musí být platný ISO čas (např. 2026-01-01T12:00:00.000Z).');
  }
  let limit = parseInt(params.limit, 10);
  if (isNaN(limit) || limit < 0) limit = 0; // 0 = bez limitu
  if (limit > 1000) limit = 1000;
  let offset = parseInt(params.offset, 10);
  if (isNaN(offset) || offset < 0) offset = 0;

  // Krátká cache GET odpovědi (klíč obsahuje verzi – po zápisu se verze zvýší a cache se účinně zneplatní)
  const version = String(PropertiesService.getScriptProperties().getProperty(CACHE_VERSION_PROPERTY) || '1');
  const cacheKey = ('list_v' + version + '_' + encodeURIComponent(sinceRaw || 'all') + '_' + limit + '_' + offset).substring(0, 240);
  let cache = null;
  try { cache = CacheService.getScriptCache(); } catch (ignore) { cache = null; }
  if (cache) {
    const hit = cache.get(cacheKey);
    if (hit) return ContentService.createTextOutput(hit).setMimeType(ContentService.MimeType.JSON);
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss ? ss.getSheetByName(SHEET_DATA) : null;
  if (!sheet) return jsonError_('SETUP_REQUIRED', 'List Data neexistuje. V tabulce spusťte setupSpreadsheet.');

  const values = readAllValues_(sheet); // jedno volání na celý rozsah
  let records = [];
  for (let i = 1; i < values.length; i++) {
    const row = padRow_(values[i]);
    if (rowIsEmpty_(row)) continue;
    const rec = rowToRecord_(values, i);
    if (sinceMs !== null) {
      const updMs = parseIsoMs_(rec.updatedAt);
      if (updMs === null || updMs < sinceMs) continue; // >= since: hraniční řádek se může vrátit znovu, klient musí být idempotentní
    }
    records.push(rec);
  }
  if (sinceMs !== null) {
    records.sort(function (a, b) {
      const c = String(a.updatedAt).localeCompare(String(b.updatedAt));
      return c !== 0 ? c : String(a.id).localeCompare(String(b.id));
    });
  }
  const total = records.length;
  const slice = limit > 0 ? records.slice(offset, offset + limit) : records.slice(offset);
  const response = {
    ok: true, action: 'list', serverTime: nowIso_(), since: sinceRaw || null,
    total: total, offset: offset, limit: limit > 0 ? limit : null,
    returned: slice.length, hasMore: offset + slice.length < total,
    nextOffset: offset + slice.length < total ? offset + slice.length : null,
    records: slice
  };
  const text = JSON.stringify(response);
  if (cache) { try { cache.put(cacheKey, text, 60); } catch (ignore) { /* >100 KB apod. – cache je jen optimalizace */ } }
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.JSON);
}

/* ---------- API dávkové operace (pracují nad ctx.values v paměti) ---------- */

function applyUpsertBatch_(ctx, records, baseTime) {
  const results = [];
  records.forEach(function (raw, i) {
    const now = isoFromDate_(new Date(baseTime.getTime() + i));
    const fail = function (id, code, message, current) {
      const r = { id: id || '', ok: false, error: message, code: code };
      if (current) r.current = current;
      results.push(r);
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { fail('', 'VALIDATION_ERROR', 'Záznam musí být objekt.'); return; }

    const idField = pickField_(raw, ['id', 'ID']);
    let id = idField.found ? String(idField.value || '').trim() : '';
    if (id && /\s/.test(id)) { fail(id, 'VALIDATION_ERROR', 'ID nesmí obsahovat mezery.'); return; }
    const existingIdx = id ? (ctx.idIndex.has(id) ? ctx.idIndex.get(id) : -1) : -1;
    const isNew = existingIdx === -1;

    if (!isNew) {
      const conflict = checkBaseUpdated_(raw, padRow_(ctx.values[existingIdx]));
      if (conflict) { fail(id, 'CONFLICT', conflict, rowToRecord_(ctx.values, existingIdx)); return; }
    }

    const row = isNew ? emptyRow_() : padRow_(ctx.values[existingIdx]).slice();
    if (!id) { id = generateShortId_(ctx.ids); row[COL.ID] = id; }

    applyPresentField_(raw, ['parentId', 'parentID', 'parent_id', 'rodic', 'Rodič', 'Rodic', 'parent'], function (v) { row[COL.PARENT] = v === null || v === undefined ? '' : String(v).trim(); });
    applyPresentField_(raw, ['type', 'typ', 'kind'], function (v) { row[COL.TYPE] = v; });
    applyPresentField_(raw, ['name', 'nazev', 'Název', 'title'], function (v) { row[COL.NAME] = v; });
    applyPresentField_(raw, ['url', 'URL', 'odkaz'], function (v) { row[COL.URL] = v; });
    applyPresentField_(raw, ['description', 'popis', 'desc'], function (v) { row[COL.DESCRIPTION] = v; });
    applyPresentField_(raw, ['tags', 'stitky', 'Štítky', 'labels'], function (v) { row[COL.TAGS] = Array.isArray(v) ? v.join(', ') : String(v || ''); });
    applyPresentField_(raw, ['status', 'stav'], function (v) { row[COL.STATUS] = v; });
    applyPresentField_(raw, ['favorite', 'oblibene', 'Oblíbené', 'isFavorite'], function (v) { row[COL.FAVORITE] = normalizeBool_(v); });
    applyPresentField_(raw, ['note', 'poznamka', 'Poznámka'], function (v) { row[COL.NOTE] = v === null || v === undefined ? '' : String(v); });
    applyPresentField_(raw, ['source', 'zdroj'], function (v) { row[COL.SOURCE] = v; });
    applyPresentField_(raw, ['order', 'poradi', 'Pořadí'], function (v) { row[COL.ORDER] = v; });
    applyPresentField_(raw, ['deleted', 'smazano', 'Smazáno', 'isDeleted'], function (v) { row[COL.DELETED] = normalizeBool_(v); });

    // „Zařadit do“ přes API – jen když Rodič chybí/je prázdný (jinak má přednost explicitní parentId)
    const pathField = pickField_(raw, ['pathInput', 'zaraditDo', 'Zařadit do', 'path_input', 'categoryPath']);
    let pathWarning = '';
    if (pathField.found && String(pathField.value || '').trim()) {
      if (!String(row[COL.PARENT] || '').trim()) {
        const parentId = resolveOrCreatePath_(ctx.values, String(pathField.value).trim(), now, ctx.changed, ctx.ids);
        syncCtxIdIndex_(ctx); // resolveOrCreatePath_ mohl připojit nové sekce – index musí vidět i je
        if (parentId) { row[COL.PARENT] = parentId; row[COL.PATH_INPUT] = ''; }
      } else {
        row[COL.PATH_INPUT] = '';
        pathWarning = 'Pole pathInput bylo ignorováno, protože parentId už je vyplněn.';
      }
    }

    // Validace sloučeného řádku
    row[COL.NAME] = String(row[COL.NAME] || '').trim();
    if (!row[COL.NAME]) { fail(id, 'VALIDATION_ERROR', 'Chybí povinné pole name (Název).'); return; }
    if (!row[COL.TYPE]) row[COL.TYPE] = String(row[COL.URL] || '').trim() ? 'položka' : 'sekce';
    const normType = normalizeType_(row[COL.TYPE]);
    if (!normType) { fail(id, 'VALIDATION_ERROR', 'Typ musí být „sekce“ nebo „položka“ (zadáno: „' + row[COL.TYPE] + '“).'); return; }
    row[COL.TYPE] = normType;
    if (!row[COL.STATUS]) row[COL.STATUS] = 'nezkoušeno';
    const normStatus = normalizeStatus_(row[COL.STATUS]);
    if (!normStatus) { fail(id, 'VALIDATION_ERROR', 'Stav musí být jeden z: ' + STATUSES.join(', ') + '.'); return; }
    row[COL.STATUS] = normStatus;
    const urlStr = String(row[COL.URL] || '').trim();
    if (urlStr && !/^https?:\/\/[^\s]+$/i.test(urlStr)) { fail(id, 'VALIDATION_ERROR', 'URL musí začínat http:// nebo https:// a nesmí obsahovat mezery.'); return; }
    row[COL.URL] = urlStr;
    if (row[COL.ORDER] !== '' && row[COL.ORDER] !== null && row[COL.ORDER] !== undefined) {
      const ord = Number(row[COL.ORDER]);
      if (!isFinite(ord)) { fail(id, 'VALIDATION_ERROR', 'Pořadí (order) musí být číslo.'); return; }
      row[COL.ORDER] = ord;
    } else if (isNew) {
      row[COL.ORDER] = nextOrderForParent_(ctx.values, String(row[COL.PARENT] || ''), -1);
    }
    if (row[COL.FAVORITE] === '') row[COL.FAVORITE] = false;
    if (row[COL.DELETED] === '') row[COL.DELETED] = false;

    const parentId = String(row[COL.PARENT] || '').trim();
    row[COL.PARENT] = parentId;
    if (parentId) {
      if (parentId === id) { fail(id, 'VALIDATION_ERROR', 'Rodič nesmí být tento řádek sám.'); return; }
      if (!ctx.idIndex.has(parentId)) { fail(id, 'VALIDATION_ERROR', 'Rodič s ID „' + parentId + '“ neexistuje.'); return; }
      const parentRow = padRow_(ctx.values[ctx.idIndex.get(parentId)]);
      if (normalizeType_(parentRow[COL.TYPE]) !== 'sekce') { fail(id, 'VALIDATION_ERROR', 'Rodič „' + parentId + '“ není sekce – položka nemůže být rodičem.'); return; }
      if (ancestorChainContains_(ctx.values, parentId, id)) { fail(id, 'VALIDATION_ERROR', 'Změna by vytvořila cyklus v hierarchii.'); return; }
    }
    if (normType === 'položka' && hasChildren_(ctx.values, id, existingIdx)) {
      fail(id, 'VALIDATION_ERROR', 'Tento řádek má podřízené záznamy, proto nemůže být změněn na „položka“.'); return;
    }

    if (isNew) {
      row[COL.CREATED] = now;
      row[COL.ID] = id;
      ctx.values.push(row);
      ctx.idIndex.set(id, ctx.values.length - 1);
      ctx.ids.add(id);
      ctx.changed.add(ctx.values.length - 1);
    } else {
      row[COL.ID] = id;
      if (!row[COL.CREATED]) row[COL.CREATED] = now;
      ctx.values[existingIdx] = row;
      ctx.changed.add(existingIdx);
    }
    row[COL.UPDATED] = now;

    const resultIdx = isNew ? ctx.values.length - 1 : existingIdx;
    const result = { id: id, ok: true, action: isNew ? 'created' : 'updated', record: rowToRecord_(ctx.values, resultIdx) };
    const dupUrlId = findDuplicateUrlId_(ctx.values, resultIdx);
    if (dupUrlId) result.warning = 'Stejná URL ve stejném rodiči už existuje (ID ' + dupUrlId + '). Záznam byl uložen, zkontrolujte duplicitu.';
    if (pathWarning) result.warning = (result.warning ? result.warning + ' ' : '') + pathWarning;
    results.push(result);
  });
  return results;
}

function applyDeleteBatch_(ctx, records, baseTime) {
  const results = [];
  records.forEach(function (item, i) {
    const now = isoFromDate_(new Date(baseTime.getTime() + i));
    const id = (item && typeof item === 'object') ? String(pickField_(item, ['id', 'ID']).value || '').trim() : String(item || '').trim();
    if (!id) { results.push({ id: '', ok: false, error: 'Chybí id.', code: 'VALIDATION_ERROR' }); return; }
    if (!ctx.idIndex.has(id)) { results.push({ id: id, ok: false, error: 'Záznam s tímto ID neexistuje.', code: 'NOT_FOUND' }); return; }
    const idx = ctx.idIndex.get(id);
    const row = padRow_(ctx.values[idx]);
    if (item && typeof item === 'object') {
      const conflict = checkBaseUpdated_(item, row);
      if (conflict) { results.push({ id: id, ok: false, error: conflict, code: 'CONFLICT', current: rowToRecord_(ctx.values, idx) }); return; }
    }
    if (normalizeBool_(row[COL.DELETED])) {
      results.push({ id: id, ok: true, alreadyDeleted: true, record: rowToRecord_(ctx.values, idx) });
      return;
    }
    row[COL.DELETED] = true;
    row[COL.UPDATED] = now;
    ctx.values[idx] = row;
    ctx.changed.add(idx);
    const result = { id: id, ok: true, record: rowToRecord_(ctx.values, idx) };
    if (hasChildren_(ctx.values, id, idx)) result.warning = 'Záznam má podřízené záznamy – ty nebyly smazány (měkké mazání se nekaskáduje).';
    results.push(result);
  });
  return results;
}

function applyMoveBatch_(ctx, records, baseTime) {
  const results = [];
  records.forEach(function (item, i) {
    const now = isoFromDate_(new Date(baseTime.getTime() + i));
    const fail = function (id, code, msg, current) {
      const r = { id: id || '', ok: false, error: msg, code: code };
      if (current) r.current = current;
      results.push(r);
    };
    if (!item || typeof item !== 'object') { fail('', 'VALIDATION_ERROR', 'Záznam musí být objekt {id, parentId, order}.'); return; }
    const id = String(pickField_(item, ['id', 'ID']).value || '').trim();
    if (!id) { fail('', 'VALIDATION_ERROR', 'Chybí id.'); return; }
    if (!ctx.idIndex.has(id)) { fail(id, 'NOT_FOUND', 'Záznam s tímto ID neexistuje.'); return; }
    const idx = ctx.idIndex.get(id);
    const row = padRow_(ctx.values[idx]).slice();
    const conflict = checkBaseUpdated_(item, row);
    if (conflict) { fail(id, 'CONFLICT', conflict, rowToRecord_(ctx.values, idx)); return; }
    if (normalizeBool_(row[COL.DELETED])) { fail(id, 'VALIDATION_ERROR', 'Smazaný záznam nelze přesouvat.'); return; }

    const parentField = pickField_(item, ['parentId', 'newParentId', 'parent', 'Rodič']);
    const orderField = pickField_(item, ['order', 'newOrder', 'poradi', 'Pořadí']);
    if (!parentField.found && !orderField.found) { fail(id, 'VALIDATION_ERROR', 'Chybí parentId a/nebo order.'); return; }

    if (parentField.found) {
      const parentId = parentField.value === null || parentField.value === undefined ? '' : String(parentField.value).trim();
      if (parentId === id) { fail(id, 'VALIDATION_ERROR', 'Rodič nesmí být tentýž záznam.'); return; }
      if (parentId) {
        if (!ctx.idIndex.has(parentId)) { fail(id, 'VALIDATION_ERROR', 'Nový rodič s ID „' + parentId + '“ neexistuje.'); return; }
        const parentRow = padRow_(ctx.values[ctx.idIndex.get(parentId)]);
        if (normalizeType_(parentRow[COL.TYPE]) !== 'sekce') { fail(id, 'VALIDATION_ERROR', 'Nový rodič není sekce.'); return; }
        if (ancestorChainContains_(ctx.values, parentId, id)) { fail(id, 'VALIDATION_ERROR', 'Přesun by vytvořil cyklus v hierarchii.'); return; }
      }
      row[COL.PARENT] = parentId;
    }
    if (orderField.found) {
      const ord = Number(orderField.value);
      if (!isFinite(ord)) { fail(id, 'VALIDATION_ERROR', 'Pořadí (order) musí být číslo.'); return; }
      row[COL.ORDER] = ord;
    }
    row[COL.UPDATED] = now;
    ctx.values[idx] = row;
    ctx.changed.add(idx);
    results.push({ id: id, ok: true, record: rowToRecord_(ctx.values, idx) });
  });
  return results;
}

/** Optimistická kontrola: když klient poslal baseUpdated a řádek je novější/jiný → text konfliktu, jinak ''. */
function checkBaseUpdated_(raw, existingRow) {
  const f = pickField_(raw, ['baseUpdated', 'base_updated', 'baseUpdatedAt', 'zakladUpraveno']);
  if (!f.found || f.value === '' || f.value === null || f.value === undefined) return '';
  const baseMs = parseIsoMs_(String(f.value));
  const currentMs = parseIsoMs_(String(existingRow[COL.UPDATED] || ''));
  if (baseMs !== null && currentMs !== null) {
    return baseMs === currentMs ? '' : 'Konflikt: záznam byl mezitím změněn (baseUpdated neodpovídá aktuální verzi). Aktuální verze je v poli current.';
  }
  return String(f.value) === String(existingRow[COL.UPDATED] || '') ? '' : 'Konflikt: záznam byl mezitím změněn. Aktuální verze je v poli current.';
}

/* ============================================================================
 * MAPOVÁNÍ ŘÁDEK ↔ ZÁZNAM (JSON pro aplikaci)
 * ========================================================================== */

function rowToRecord_(values, idx) {
  const row = padRow_(values[idx]);
  const computed = computePathDepth_(values, idx);
  const orderNum = Number(row[COL.ORDER]);
  return {
    id: String(row[COL.ID] || '').trim(),
    parentId: String(row[COL.PARENT] || '').trim(),
    type: String(row[COL.TYPE] || '').trim(),
    name: String(row[COL.NAME] || ''),
    url: String(row[COL.URL] || ''),
    description: String(row[COL.DESCRIPTION] || ''),
    tags: String(row[COL.TAGS] || '').split(',').map(function (s) { return s.trim(); }).filter(function (s) { return !!s; }),
    status: String(row[COL.STATUS] || '').trim(),
    favorite: normalizeBool_(row[COL.FAVORITE]),
    note: String(row[COL.NOTE] || ''),
    source: String(row[COL.SOURCE] || ''),
    order: isFinite(orderNum) && String(row[COL.ORDER] || '').trim() !== '' ? orderNum : null,
    pathInput: String(row[COL.PATH_INPUT] || ''),
    path: computed.path,
    depth: computed.depth,
    createdAt: String(row[COL.CREATED] || ''),
    updatedAt: String(row[COL.UPDATED] || ''),
    deleted: normalizeBool_(row[COL.DELETED])
  };
}

/** Cesta a hloubka spočítané z rodičovského řetězce (nezávisle na vzorcích v listu). Cyklus/missing → bezpečný konec. */
function computePathDepth_(values, idx) {
  const row = padRow_(values[idx]);
  const ownName = String(row[COL.NAME] || '').trim();
  if (!String(row[COL.ID] || '').trim() && !ownName) return { path: '', depth: null };
  const names = [ownName];
  const visited = new Set();
  const ownId = String(row[COL.ID] || '').trim();
  if (ownId) visited.add(ownId);
  let parentId = String(row[COL.PARENT] || '').trim();
  let guard = 0;
  while (parentId && guard++ < 10000) {
    if (visited.has(parentId)) break; // cyklus – cesta končí, varování řeší chytré zadávání
    visited.add(parentId);
    const pIdx = findRowIndexById_(values, parentId);
    if (pIdx === -1) break;            // chybějící rodič
    const pRow = padRow_(values[pIdx]);
    names.push(String(pRow[COL.NAME] || '').trim());
    parentId = String(pRow[COL.PARENT] || '').trim();
  }
  names.reverse();
  return { path: names.join(' > '), depth: names.length - 1 };
}

/* ============================================================================
 * ČTENÍ / ZÁPIS LISTU (dávkově, jeden getValues / bloky setValues)
 * ========================================================================== */

function readAllValues_(sheet) {
  const raw = sheet.getDataRange().getValues();
  const out = [];
  for (let i = 0; i < raw.length; i++) out.push(padRow_(raw[i]));
  while (out.length && rowIsEmpty_(out[out.length - 1])) out.pop(); // odřízni prázdný konec
  if (!out.length) out.push(HEADERS.slice());
  return out;
}

function readSheetContext_(sheet) {
  const values = readAllValues_(sheet);
  const ctx = { values: values, idIndex: new Map(), ids: new Set(), changed: new Set() };
  syncCtxIdIndex_(ctx);
  return ctx;
}

function syncCtxIdIndex_(ctx) {
  for (let i = 1; i < ctx.values.length; i++) {
    const id = String(padRow_(ctx.values[i])[COL.ID] || '').trim();
    if (id) { ctx.ids.add(id); if (!ctx.idIndex.has(id)) ctx.idIndex.set(id, i); }
  }
}

/** Zapíše změněné řádky po souvislých blocích jedním setValues na blok. Sloupcům N/O vždy nastaví vzorce. */
function writeChangedRows_(sheet, values, changedSet) {
  if (!changedSet || !changedSet.size) return;
  const idxs = Array.from(changedSet).sort(function (a, b) { return a - b; });
  let blockStart = idxs[0];
  let prev = idxs[0];
  const flush = function (endIdx) {
    const rows = [];
    for (let i = blockStart; i <= endIdx; i++) {
      const row = padRow_(values[i]).slice();
      row[COL.PATH] = formulaPath_(i + 1);
      row[COL.DEPTH] = formulaDepth_(i + 1);
      rows.push(row);
    }
    sheet.getRange(blockStart + 1, 1, rows.length, 18).setValues(rows);
  };
  for (let k = 1; k < idxs.length; k++) {
    if (idxs[k] === prev + 1) { prev = idxs[k]; continue; }
    flush(prev);
    blockStart = idxs[k]; prev = idxs[k];
  }
  flush(prev);
}

function formulaPath_(rowNum) {
  return '=IF($A' + rowNum + '="","",IF($B' + rowNum + '="",' +
    '$D' + rowNum + ',IFERROR(VLOOKUP($B' + rowNum + ',$A:$N,14,FALSE)&" > "&$D' + rowNum + ',$D' + rowNum + '&" (chybí rodič)")))';
}
function formulaDepth_(rowNum) {
  return '=IF($A' + rowNum + '="","",IF($B' + rowNum + '="",0,' +
    'IFERROR(VALUE(VLOOKUP($B' + rowNum + ',$A:$O,15,FALSE))+1,"?")))';
}

function applyPathFormulasToAllDataRows_(sheet) {
  const values = readAllValues_(sheet);
  if (values.length < 2) return;
  const rows = [];
  for (let i = 1; i < values.length; i++) rows.push([formulaPath_(i + 1), formulaDepth_(i + 1)]);
  sheet.getRange(2, 14, rows.length, 2).setValues(rows);
}

/* ============================================================================
 * SETUP – listy, hlavičky, záloha existujících dat, formátování
 * ========================================================================== */

function ensureSheet_(ss, name, index) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name, index);
  return sheet;
}

function backupExistingDataSheetIfNeeded_(ss) {
  const sheet = ss.getSheetByName(SHEET_DATA);
  if (!sheet) return null;
  const values = sheet.getDataRange().getValues();
  const hasMeaningfulContent = values.some(function (r) {
    return r.some(function (c) { return String(c === null || c === undefined ? '' : c).trim() !== ''; });
  });
  if (!hasMeaningfulContent) return null;
  const headerMatches = values.length && HEADERS.every(function (h, i) { return String(values[0][i] || '').trim() === h; });
  // Zálohuj před změnou struktury. Když už hlavička přesně sedí, setup data
  // nepřepisuje (jen doplňuje chybějící sekce/vzorce), kopie není potřeba.
  if (headerMatches) return null;
  const copy = sheet.copyTo(ss);
  copy.setName('Záloha_' + timestampForName_(new Date()));
  try { copy.setTabColor('#80868b'); } catch (ignore) {}
  return copy.getName();
}

const OLD_HEADER_MAP = {
  'id': COL.ID, 'identifikator': COL.ID,
  'rodic': COL.PARENT, 'parent': COL.PARENT,
  'typ': COL.TYPE, 'type': COL.TYPE,
  'nazev': COL.NAME, 'name': COL.NAME, 'jmeno': COL.NAME,
  'url': COL.URL, 'odkaz': COL.URL,
  'popis': COL.DESCRIPTION, 'description': COL.DESCRIPTION,
  'stitky': COL.TAGS, 'tags': COL.TAGS, 'tagy': COL.TAGS,
  'stav': COL.STATUS, 'status': COL.STATUS,
  'oblibene': COL.FAVORITE, 'favorite': COL.FAVORITE,
  'poznamka': COL.NOTE, 'note': COL.NOTE,
  'zdroj': COL.SOURCE, 'source': COL.SOURCE,
  'poradi': COL.ORDER, 'order': COL.ORDER,
  'zaraditdo': COL.PATH_INPUT, 'pathinput': COL.PATH_INPUT,
  'cesta': COL.PATH, 'path': COL.PATH,
  'hloubka': COL.DEPTH, 'depth': COL.DEPTH,
  'vytvoreno': COL.CREATED, 'created': COL.CREATED, 'createdat': COL.CREATED,
  'upraveno': COL.UPDATED, 'updated': COL.UPDATED, 'updatedat': COL.UPDATED,
  'smazano': COL.DELETED, 'deleted': COL.DELETED
};

function normalizeHeaderKey_(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
}

/** Zapíše hlavičku A1:R1. Když stará data existují, zachová je (mapování podle názvů sloupců, jinak pozičně). */
function preserveOrWriteHeaders_(sheet) {
  const raw = sheet.getDataRange().getValues();
  const headerOk = raw.length && HEADERS.every(function (h, i) { return String(raw[0][i] || '').trim() === h; });
  if (headerOk) return; // data nedotčená

  let dataRows = [];
  if (raw.length) {
    const headerKeys = raw[0].map(normalizeHeaderKey_);
    const recognized = headerKeys.filter(function (k) { return k in OLD_HEADER_MAP; }).length;
    if (recognized >= 2) {
      for (let i = 1; i < raw.length; i++) {
        const oldRow = raw[i];
        if (!oldRow.some(function (c) { return String(c || '').trim() !== ''; })) continue;
        const row = emptyRow_();
        headerKeys.forEach(function (key, oldIdx) {
          if (key in OLD_HEADER_MAP) row[OLD_HEADER_MAP[key]] = oldRow[oldIdx];
        });
        dataRows.push(row);
      }
    } else {
      // Bez rozpoznatelné hlavičky ber sloupce pozičně (A:R) – nic se nezahodí.
      dataRows = raw.map(function (r) { return padRow_(r); }).filter(function (r) { return !rowIsEmpty_(r); });
    }
  }
  sheet.getRange(1, 1, 1, 18).setValues([HEADERS.slice()]);
  if (dataRows.length) sheet.getRange(2, 1, dataRows.length, 18).setValues(dataRows);
}

const COLUMN_WIDTHS = [110, 110, 90, 320, 280, 340, 180, 120, 90, 240, 200, 80, 260, 380, 90, 180, 180, 90];

function applyFormatting_(sheet) {
  safeCall_('freeze + šířky', function () {
    sheet.setFrozenRows(1);
    sheet.setFrozenColumns(4); // záhlaví + sloupce A:D (Název je D)
    COLUMN_WIDTHS.forEach(function (w, i) { sheet.setColumnWidth(i + 1, w); });
    sheet.getRange(1, 1, 1, 18).setFontWeight('bold').setBackground('#1a73e8').setFontColor('#ffffff').setWrap(true);
    try { sheet.setTabColor('#1a73e8'); } catch (ignore) {}
  });
  safeCall_('filtr', function () {
    if (!sheet.getFilter()) sheet.getRange(1, 1, TEMPLATE_LAST_ROW, 18).createFilter();
  });
  safeCall_('střídavé barvy', function () {
    const banding = sheet.getRange(2, 1, TEMPLATE_LAST_ROW - 1, 18)
      .applyBanding(SpreadsheetApp.BandingTheme.LIGHT_GREY);
    if (banding) { banding.setFirstRowColor('#ffffff'); banding.setSecondRowColor('#f1f3f4'); }
  });
  safeCall_('ověřování dat', function () {
    const dvType = SpreadsheetApp.newDataValidation()
      .requireValueInList(TYPES, true).setAllowInvalid(false)
      .setHelpText('Vyberte „sekce“ nebo „položka“.').build();
    sheet.getRange(2, COL.TYPE + 1, TEMPLATE_LAST_ROW - 1, 1).setDataValidation(dvType);
    const dvStatus = SpreadsheetApp.newDataValidation()
      .requireValueInList(STATUSES, true).setAllowInvalid(false)
      .setHelpText('nezkoušeno / zkouším / používám / nefunguje / zrušeno').build();
    sheet.getRange(2, COL.STATUS + 1, TEMPLATE_LAST_ROW - 1, 1).setDataValidation(dvStatus);
    const dvCheckFav = SpreadsheetApp.newDataValidation().requireCheckbox().setAllowInvalid(false).build();
    sheet.getRange(2, COL.FAVORITE + 1, TEMPLATE_LAST_ROW - 1, 1).setDataValidation(dvCheckFav);
    const dvCheckDel = SpreadsheetApp.newDataValidation().requireCheckbox().setAllowInvalid(false).build();
    sheet.getRange(2, COL.DELETED + 1, TEMPLATE_LAST_ROW - 1, 1).setDataValidation(dvCheckDel);
  });
  safeCall_('podmíněné formátování', function () {
    const range = sheet.getRange(2, 1, TEMPLATE_LAST_ROW - 1, 18);
    const rules = [
      cfRule_(range, '$R2=TRUE', '#9aa0a6', '#ffffff', false, true),                       // smazané šedě přeškrtnuté (první = nejvyšší priorita)
      cfRule_(range, 'AND($C2="sekce",$O2=0)', '#fde68a', '#111827', true, false),          // kořenové sekce
      cfRule_(range, 'AND($C2="sekce",$O2=1)', '#dbeafe', '#111827', true, false),
      cfRule_(range, 'AND($C2="sekce",$O2=2)', '#e0e7ff', '#111827', true, false),
      cfRule_(range, 'AND($C2="sekce",$O2>=3)', '#ede9fe', '#111827', true, false),
      cfRule_(range, '$C2="sekce"', '#fff7ed', '#111827', true, false),                    // sekce obecně tučně
      cfRule_(range, '$H2="používám"', '#d1fae5', null, false, false),
      cfRule_(range, '$H2="zkouším"', '#fef3c7', null, false, false),
      cfRule_(range, '$H2="nefunguje"', '#fee2e2', null, false, false),
      cfRule_(range, '$H2="zrušeno"', '#e5e7eb', null, false, true)
    ];
    sheet.setConditionalFormatRules(rules);
  });
  safeCall_('seskupení technických sloupců', function () {
    // Technické sloupce A:B (ID, Rodič) a O:R (Hloubka, Vytvořeno, Upraveno, Smazáno) seskup a skryj.
    sheet.groupColumns(1, 2, 1);
    sheet.hideColumns(1, 2);
    sheet.groupColumns(15, 4, 1);
    sheet.hideColumns(15, 4);
  });
}

function cfRule_(range, formula, background, fontColor, bold, strikethrough) {
  const builder = SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied(formula)
    .setRanges([range]);
  if (background) builder.setBackground(background);
  if (fontColor) builder.setFontColor(fontColor);
  if (bold) builder.setBold(true);
  if (strikethrough) builder.setStrikethrough(true);
  return builder.build();
}

/* ---------- Vytváření kořenových sekcí a ukázek (idempotentní) ---------- */

function findSectionIdByParentAndName_(ctx, parentId, name) {
  const wanted = String(name).trim().toLowerCase();
  for (let i = 1; i < ctx.values.length; i++) {
    const r = padRow_(ctx.values[i]);
    if (normalizeType_(r[COL.TYPE]) !== 'sekce') continue;
    if (String(r[COL.PARENT] || '').trim() !== parentId) continue;
    if (String(r[COL.NAME] || '').trim().toLowerCase() === wanted) return String(r[COL.ID] || '').trim();
  }
  return '';
}

function ensureSection_(ctx, parentId, name, whenDate, note) {
  const existing = findSectionIdByParentAndName_(ctx, parentId, name);
  if (existing) return existing;
  const now = isoFromDate_(whenDate);
  const id = generateShortId_(ctx.ids);
  ctx.ids.add(id);
  const row = emptyRow_();
  row[COL.ID] = id;
  row[COL.PARENT] = parentId;
  row[COL.TYPE] = 'sekce';
  row[COL.NAME] = name;
  row[COL.STATUS] = 'nezkoušeno';
  row[COL.FAVORITE] = false;
  row[COL.NOTE] = note || '';
  row[COL.ORDER] = nextOrderForParent_(ctx.values, parentId, -1);
  row[COL.CREATED] = now;
  row[COL.UPDATED] = now;
  row[COL.DELETED] = false;
  ctx.values.push(row);
  ctx.idIndex.set(id, ctx.values.length - 1);
  ctx.changed.add(ctx.values.length - 1);
  return id;
}

function ensureItem_(ctx, parentId, item, whenDate) {
  const wanted = String(item.name).trim().toLowerCase();
  for (let i = 1; i < ctx.values.length; i++) {
    const r = padRow_(ctx.values[i]);
    if (String(r[COL.PARENT] || '').trim() !== parentId) continue;
    if (String(r[COL.NAME] || '').trim().toLowerCase() === wanted) return String(r[COL.ID] || '').trim();
  }
  const now = isoFromDate_(whenDate);
  const id = generateShortId_(ctx.ids);
  ctx.ids.add(id);
  const row = emptyRow_();
  row[COL.ID] = id; row[COL.PARENT] = parentId; row[COL.TYPE] = 'položka';
  row[COL.NAME] = item.name; row[COL.URL] = item.url || ''; row[COL.DESCRIPTION] = item.description || '';
  row[COL.TAGS] = item.tags || ''; row[COL.STATUS] = item.status || 'nezkoušeno';
  row[COL.FAVORITE] = false; row[COL.NOTE] = item.note || '';
  row[COL.ORDER] = item.order || nextOrderForParent_(ctx.values, parentId, -1);
  row[COL.CREATED] = now; row[COL.UPDATED] = now; row[COL.DELETED] = false;
  ctx.values.push(row);
  ctx.idIndex.set(id, ctx.values.length - 1);
  ctx.changed.add(ctx.values.length - 1);
  return id;
}

/* ---------- List Strom (jen ke čtení, odsazení podle hloubky) ---------- */

function buildStromDataRows_(values) {
  const byId = new Map();
  const children = new Map();
  for (let i = 1; i < values.length; i++) {
    const r = padRow_(values[i]);
    const id = String(r[COL.ID] || '').trim();
    if (!String(r[COL.NAME] || '').trim() && !id) continue;
    if (normalizeBool_(r[COL.DELETED])) continue;
    byId.set(i, r);
    if (id) byId.set(id, r);
    const p = String(r[COL.PARENT] || '').trim();
    if (!children.has(p)) children.set(p, []);
    children.get(p).push(i);
  }
  const byIdKey = new Map();
  byId.forEach(function (r, k) { if (typeof k === 'string') byIdKey.set(k, r); });

  const siblingSort = function (a, b) {
    const ra = padRow_(values[a]), rb = padRow_(values[b]);
    const oa = Number(ra[COL.ORDER]), ob = Number(rb[COL.ORDER]);
    const va = isFinite(oa) && String(ra[COL.ORDER] || '').trim() !== '' ? oa : 1e9;
    const vb = isFinite(ob) && String(rb[COL.ORDER] || '').trim() !== '' ? ob : 1e9;
    if (va !== vb) return va - vb;
    return String(ra[COL.NAME] || '').localeCompare(String(rb[COL.NAME] || ''), 'cs');
  };

  const out = [];
  const visitedIds = new Set();
  const visitedIdx = new Set();
  const walk = function (parentKey, depth) {
    const kids = (children.get(parentKey) || []).slice().sort(siblingSort);
    kids.forEach(function (idx) {
      const r = padRow_(values[idx]);
      const id = String(r[COL.ID] || '').trim();
      if (id) { if (visitedIds.has(id)) return; visitedIds.add(id); }
      if (visitedIdx.has(idx)) return;
      visitedIdx.add(idx);
      const icon = normalizeType_(r[COL.TYPE]) === 'sekce' ? '📁 ' : '• ';
      out.push([
        '    '.repeat(depth) + icon + String(r[COL.NAME] || ''),
        String(r[COL.TYPE] || ''),
        String(r[COL.STATUS] || ''),
        String(r[COL.URL] || ''),
        String(r[COL.TAGS] || ''),
        normalizeBool_(r[COL.FAVORITE]) ? '★' : ''
      ]);
      if (id) walk(id, depth + 1);
    });
  };
  walk('', 0);

  // Siromci (rodič neexistuje / je smazán) a cykly – na konec, aby se neztratili z přehledu
  const leftovers = [];
  byId.forEach(function (r, k) {
    if (typeof k !== 'number') return;
    const id = String(r[COL.ID] || '').trim();
    if (id && visitedIds.has(id)) return;
    if (visitedIdx.has(k)) return;
    leftovers.push(k);
  });
  if (leftovers.length) {
    out.push(['⚠ Nelze zařadit do stromu (chybějící rodič / cyklus):', '', '', '', '', '']);
    leftovers.sort(siblingSort).forEach(function (idx) {
      const r = padRow_(values[idx]);
      out.push(['    • ' + String(r[COL.NAME] || '') + '  (ID ' + String(r[COL.ID] || '') + ', Rodič ' + String(r[COL.PARENT] || '') + ')',
        String(r[COL.TYPE] || ''), String(r[COL.STATUS] || ''), String(r[COL.URL] || ''), String(r[COL.TAGS] || ''), '']);
    });
  }
  return out;
}

function rebuildStromFromValues_(ss, values) {
  const sheet = ensureSheet_(ss, SHEET_STROM, 1);
  const rows = buildStromDataRows_(values);
  safeCall_('strom zápis', function () {
    sheet.getRange(1, 1, 1, 6).setValues([['Název (strom)', 'Typ', 'Stav', 'URL', 'Štítky', 'Oblíbené']]);
    sheet.getRange(1, 1, 1, 6).setFontWeight('bold');
    const last = sheet.getLastRow ? sheet.getLastRow() : 1;
    if (last > 1) sheet.getRange(2, 1, last - 1, 6).clearContent();
    if (rows.length) sheet.getRange(2, 1, rows.length, 6).setValues(rows);
    sheet.setColumnWidth(1, 420); sheet.setColumnWidth(2, 90); sheet.setColumnWidth(3, 120);
    sheet.setColumnWidth(4, 320); sheet.setColumnWidth(5, 180); sheet.setColumnWidth(6, 90);
    try { sheet.setTabColor('#34a853'); } catch (ignore) {}
  });
}

/* ---------- List Návod ---------- */

function navodLines_() {
  return [
    'AI Nástroje – návod (list Data je databáze, list Strom je jen přehled ke čtení)',
    '',
    '1) JAK PŘIDAT POLOŽKU / SEKCI (nejrychlejší způsob – bez znalosti ID)',
    'Vyplňte jen: Název, URL (u položek), Zařadit do. Typ se doplní sám (s URL = položka, bez URL = sekce), ID/Vytvořeno/Upraveno doplní skript.',
    'Příklad řádku: Název = Můj nástroj | URL = https://example.com/muj-nastroj | Zařadit do = Agents MCP > Prohlížeč > Automatizace',
    'Po uložení buňky se „Zařadit do“ vymaže a Rodič se vyplní. Neexistující podsekce (Prohlížeč, Automatizace) skript VYTVOŘÍ sám.',
    'Cestu pište se znakem > mezi jednotlivými sekcemi. První část musí být existující kořenová sekce (nebo ji vytvoří jako kořenovou).',
    'Můžete vložit více řádků najednou (např. zkopírovat z Gemini) – označit celý blok a vložit; skript projde všechny řádky.',
    '',
    '2) SLOUPCE',
    'ID, Rodič, Hloubka, Vytvořeno, Upraveno, Smazáno jsou technické – jsou seskupené a skryté (rozbalíte tlačítkem + nad sloupci). Neměňte je ručně.',
    'Typ: sekce může obsahovat podsekce i položky. Položka NIKDY nesmí být rodičem.',
    'Stav: nezkoušeno / zkouším / používám / nefunguje / zrušeno. Oblíbené = checkbox.',
    'Pořadí: číslo pro řazení v rámci stejného rodiče (menší = první). Když ho nevyplníte, skript dá další volné číslo.',
    'Cesta a Hloubka jsou vzorce – jen ke čtení, nepřepisujte je.',
    'Štítky oddělujte čárkou. Zdroj = např. URL YouTube videa, odkud nástroj znáte.',
    '',
    '3) CO NIKDY NEMAŽTE / JAK MAZAT',
    'Řádky nikdy fyzicky nemažte (ani list Data) – aplikace si podle Upraveno/Smazáno udržuje kopii.',
    'Smazání = do sloupce Smazáno (R) dejte TRUE. Skript nastaví čas Upraveno a aplikace záznam při synchronizaci odstraní.',
    'Když chcete položku opravdu pryč i z tabulky, nejdřív ji označte TRUE a teprve druhý den (až se aplikace synchronizuje) můžete řádek smazat.',
    'Varování ⚠ v Poznámce (DUPLICITA / RODIČ / CYKLUS) neblokují uložení – zkontrolujte je ručně. Automatická varování skript při každé úpravě obnovuje.',
    '',
    '4) HIERARCHIE – PRAVIDLA',
    'Rodič je ID sekce. Prázdný Rodič = kořenová sekce. Hloubka není omezená.',
    'Kořenové sekce: Uncensored AI, Free Agenti CLI, Agenta Tools, Agents MCP, Agents Skills.',
    'Řádky označené v Poznámce UKÁZKA jsou ukázky k smazání (sekce Prohlížeč + 2 položky).',
    'List Strom se přestavuje sám po každé úpravě – je jen ke čtení, NÁZVY TU NEOPRAVUJTE (změna by se přepsala).',
    '',
    '5) API PRO ANDROID APLIKACI (web app, token jen z Vlastností skriptu – sem ho nepište)',
    'Base URL: adresa nasazené web app (…/macros/s/…/exec). Každý požadavek MUSÍ obsahovat token (parametr token, nebo v POST JSON poli token). Bez správného tokenu: {ok:false,error,code:UNAUTHORIZED}.',
    'GET  ?action=list&token=…                          → všechny záznamy (i smazané, aby aplikace věděla, co odstranit)',
    'GET  ?action=list&token=…&since=2026-01-01T00:00:00.000Z → jen záznamy s Upraveno >= since (uložte si serverTime z odpovědi jako další since).',
    'GET  …&limit=100&offset=0                          → stránkování (max limit 1000); odpověď obsahuje total, returned, hasMore, nextOffset.',
    'Odpověď list: {ok:true, action:list, serverTime, since, total, offset, limit, returned, hasMore, nextOffset, records:[…]}',
    'Záznam: {id,parentId,type,name,url,description,tags:[…],status,favorite,note,source,order,pathInput,path,depth,createdAt,updatedAt,deleted}',
    'POST JSON {token, action:upsert, records:[{…}]} → vloží (bez id vygeneruje) nebo změní podle id. Pole: id,parentId,type,name,url,description,tags,status,favorite,note,source,order,deleted; místo parentId lze poslat pathInput (cesta sekcí, chybějící se vytvoří).',
    'POST JSON {token, action:delete, records:[{id}]}  → měkké smazání (Smazáno=TRUE). Nekaskáduje na podřízené.',
    'POST JSON {token, action:move,   records:[{id,parentId,order}]} → přesun (parentId prázdný = kořen).',
    'Konflikty: u existujícího záznamu pošlete baseUpdated = poslední známé updatedAt ze serveru. Když se řádek mezitím změnil, vrátí se {ok:false,code:CONFLICT,current:{…aktuální záznam…}} a nic se nepřepíše.',
    'Odpověď POST: {ok,action,serverTime,results:[{id,ok,action/record|error,code,warning?,current?}],summary:{total,applied,failed}}. Chyby: UNAUTHORIZED, VALIDATION_ERROR, NOT_FOUND, CONFLICT, INVALID_PARAMETER, INVALID_JSON, SETUP_REQUIRED, LOCK_TIMEOUT, INTERNAL_ERROR.',
    'Pozn.: Cestu a hloubku si aplikace může spočítat sama z parentId (server je vrací v path/depth pro pohodlí). Mobile klient musí být idempotentní (since je >=, hraniční záznam se může poslat znovu).',
    '',
    '6) ZÁLOHY A LOG',
    'Každý setup zálohuje původní Data do listu Záloha_<datum>. Automaticky se každý týden (pondělí 03:00) ukládá AutoZáloha_<datum>, uchovává se posledních 8.',
    'List Log obsahuje poslední akce/chyby (max 500 řádků). Token se do Logu nikdy nezapisuje.',
    'Ruční zálohu / přestavění Stromu / nový token najdete v menu „AI Nástroje“ nahoře v tabulce.'
  ];
}

function writeNavod_(ss) {
  const sheet = ensureSheet_(ss, SHEET_NAVOD, 2);
  safeCall_('návod zápis', function () {
    const lines = navodLines_().map(function (l) { return [l]; });
    sheet.getRange(1, 1, lines.length, 1).setValues(lines);
    sheet.setColumnWidth(1, 1250);
    sheet.getRange(1, 1, lines.length, 1).setWrap(true);
    sheet.getRange(1, 1, 1, 1).setFontWeight('bold').setFontSize(13);
    try { sheet.setTabColor('#f9ab00'); } catch (ignore) {}
  });
}

/* ---------- Triggery, zálohy, log, token ---------- */

function installTriggers_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const handlers = ['handleEditInstallable', 'handleChangeInstallable', 'weeklyBackupAuto'];
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (handlers.indexOf(t.getHandlerFunction()) !== -1) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('handleEditInstallable').forSpreadsheet(ss).onEdit().create();
  ScriptApp.newTrigger('handleChangeInstallable').forSpreadsheet(ss).onChange().create();
  ScriptApp.newTrigger('weeklyBackupAuto').timeBased().everyWeeks(1)
    .onWeekDay(ScriptApp.WeekDay.MONDAY).atTime(3).create();
}

function ensureLogHeader_(ss) {
  const sheet = ensureSheet_(ss, SHEET_LOG, 3);
  safeCall_('log hlavička', function () {
    const values = sheet.getDataRange().getValues();
    if (!values.length || String(values[0][0] || '') !== 'Čas') {
      sheet.getRange(1, 1, 1, 4).setValues([['Čas', 'Úroveň', 'Akce', 'Detail']]).setFontWeight('bold');
    }
    sheet.setColumnWidth(1, 180); sheet.setColumnWidth(2, 90); sheet.setColumnWidth(3, 140); sheet.setColumnWidth(4, 700);
    try { sheet.setTabColor('#80868b'); } catch (ignore) {}
  });
}

function logEvent_(action, detail, level) {
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) return;
    let sheet = ss.getSheetByName(SHEET_LOG);
    if (!sheet) sheet = ensureSheet_(ss, SHEET_LOG, 3);
    ensureLogHeader_(ss);
    sheet.appendRow([nowIso_(), level || 'INFO', String(action || ''), String(detail || '').substring(0, 500)]);
    const values = sheet.getDataRange().getValues();
    const excess = values.length - (MAX_LOG_DATA_ROWS + 1);
    if (excess > 0) sheet.deleteRows(2, excess); // drž maximálně ~500 datových řádků
  } catch (ignore) { /* logování nikdy nesmí rozbít API /setup */ }
}

function createBackupCopy_(prefix) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_DATA);
  if (!sheet) throw new Error('List Data neexistuje.');
  const copy = sheet.copyTo(ss);
  copy.setName(prefix + timestampForName_(new Date()));
  try { copy.setTabColor('#80868b'); } catch (ignore) {}
  return copy.getName();
}

function pruneAutoBackups_(keep) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const autos = ss.getSheets().filter(function (s) { return s.getName().indexOf('AutoZáloha_') === 0; })
    .sort(function (a, b) { return String(b.getName()).localeCompare(String(a.getName())); });
  autos.slice(keep).forEach(function (s) { ss.deleteSheet(s); });
}

function getApiToken_() {
  return PropertiesService.getScriptProperties().getProperty(TOKEN_PROPERTY) || '';
}
function setApiToken_(token) {
  PropertiesService.getScriptProperties().setProperty(TOKEN_PROPERTY, token);
}
function generateApiToken_() {
  // 3× UUID bez pomlček = 96 hex znaků. Token žije jen ve Script Properties.
  let token = '';
  for (let i = 0; i < 3; i++) token += Utilities.getUuid().replace(/-/g, '');
  return token;
}
function isAuthorized_(candidate) {
  const expected = getApiToken_();
  if (!expected || !candidate) return false;
  const a = String(candidate), b = String(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i); // porovnání v konstantním čase
  return diff === 0;
}
function bumpCacheVersion_() {
  try {
    const props = PropertiesService.getScriptProperties();
    const current = parseInt(props.getProperty(CACHE_VERSION_PROPERTY) || '1', 10);
    props.setProperty(CACHE_VERSION_PROPERTY, String((isFinite(current) ? current : 1) + 1));
  } catch (ignore) {}
}

/* ============================================================================
 * POMOCNÉ FUNKCE
 * ========================================================================== */

function jsonOutput_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function jsonError_(code, message) {
  return jsonOutput_({ ok: false, error: message, code: code });
}

function parsePostPayload_(e) {
  if (e && e.postData && e.postData.contents) {
    const text = String(e.postData.contents).trim();
    if (!text) return {};
    try { return JSON.parse(text); } catch (err) { throw new Error('Tělo požadavku není platný JSON.'); }
  }
  const params = (e && e.parameter) || {};
  if (params.data) {
    try { return JSON.parse(params.data); } catch (err) { throw new Error('Parametr data není platný JSON.'); }
  }
  return {};
}

function pickField_(obj, keys) {
  for (let i = 0; i < keys.length; i++) {
    if (obj && Object.prototype.hasOwnProperty.call(obj, keys[i])) return { found: true, value: obj[keys[i]] };
  }
  return { found: false, value: undefined };
}
function applyPresentField_(obj, keys, setter) {
  const f = pickField_(obj, keys);
  if (f.found) setter(f.value);
}

function emptyRow_() {
  const r = [];
  for (let i = 0; i < 18; i++) r.push('');
  r[COL.FAVORITE] = false;
  r[COL.DELETED] = false;
  return r;
}
function padRow_(row) {
  const src = row || [];
  const out = [];
  for (let i = 0; i < 18; i++) out.push(i < src.length ? src[i] : '');
  return out;
}
function rowIsEmpty_(row) {
  if (!row) return true;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    if (v !== '' && v !== null && v !== undefined && v !== false) return false;
    // false v checkboxu samo o sobě „řádek“ nedělá; když je vše ostatní prázdné, je řádek prázdný.
    if (v === false && i !== COL.FAVORITE && i !== COL.DELETED) return false;
  }
  return true;
}

function normalizeBool_(v) {
  if (v === true || v === 1) return true;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return s === 'true' || s === '1' || s === 'ano' || s === 'yes';
  }
  return false;
}
function normalizeType_(v) {
  const s = String(v || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (s === 'sekce' || s === 'section') return 'sekce';
  if (s === 'polozka' || s === 'item' || s === 'polozka') return 'položka';
  return '';
}
function normalizeStatus_(v) {
  const s = String(v || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const map = {
    'nezkouseno': 'nezkoušeno', 'unchecked': 'nezkoušeno', 'new': 'nezkoušeno',
    'zkousim': 'zkouším', 'trying': 'zkouším',
    'pouzivam': 'používám', 'using': 'používám', 'active': 'používám',
    'nefunguje': 'nefunguje', 'broken': 'nefunguje',
    'zruseno': 'zrušeno', 'cancelled': 'zrušeno', 'canceled': 'zrušeno', 'archived': 'zrušeno'
  };
  return map[s] || '';
}

function stripAutoWarnings_(note) {
  return String(note || '').split(' | ').filter(function (part) {
    const t = part.trim();
    return !AUTO_WARN_PREFIXES.some(function (p) { return t.indexOf(p) === 0; });
  }).join(' | ').trim();
}

function collectIds_(values) {
  const set = new Set();
  for (let i = 1; i < values.length; i++) {
    const id = String(padRow_(values[i])[COL.ID] || '').trim();
    if (id) set.add(id);
  }
  return set;
}
function generateShortId_(existingIds) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  for (let attempt = 0; attempt < 200; attempt++) {
    let id = '';
    for (let i = 0; i < 8; i++) id += alphabet.charAt(Math.floor(Math.random() * alphabet.length));
    if (!existingIds || !existingIds.has(id)) return id;
  }
  return 'ID' + Utilities.getUuid().replace(/-/g, '').substring(0, 10);
}

function findRowIndexById_(values, id) {
  const wanted = String(id || '').trim();
  if (!wanted) return -1;
  for (let i = 1; i < values.length; i++) {
    if (String(padRow_(values[i])[COL.ID] || '').trim() === wanted) return i;
  }
  return -1;
}
function findDuplicateId_(values, idx) {
  const id = String(padRow_(values[idx])[COL.ID] || '').trim();
  if (!id) return null;
  for (let i = 1; i < values.length; i++) {
    if (i === idx) continue;
    if (String(padRow_(values[i])[COL.ID] || '').trim() === id) return i;
  }
  return null;
}
function findDuplicateUrlId_(values, idx) {
  const row = padRow_(values[idx]);
  const url = String(row[COL.URL] || '').trim().toLowerCase().replace(/\/+$/, '');
  if (!url) return null;
  if (normalizeBool_(row[COL.DELETED])) return null;
  const parent = String(row[COL.PARENT] || '').trim();
  for (let i = 1; i < values.length; i++) {
    if (i === idx) continue;
    const r = padRow_(values[i]);
    if (normalizeBool_(r[COL.DELETED])) continue;
    if (String(r[COL.PARENT] || '').trim() !== parent) continue;
    if (String(r[COL.URL] || '').trim().toLowerCase().replace(/\/+$/, '') === url) return String(r[COL.ID] || '').trim() || String(i + 1);
  }
  return null;
}
function hasChildren_(values, id, excludeIdx) {
  for (let i = 1; i < values.length; i++) {
    if (i === excludeIdx) continue;
    if (String(padRow_(values[i])[COL.PARENT] || '').trim() === id) return true;
  }
  return false;
}
function ancestorChainContains_(values, startParentId, wantedId) {
  const visited = new Set();
  let current = String(startParentId || '').trim();
  let guard = 0;
  while (current && guard++ < 10000) {
    if (current === wantedId) return true;
    if (visited.has(current)) return true; // už tak je v řetězci cyklus
    visited.add(current);
    const idx = findRowIndexById_(values, current);
    if (idx === -1) return false;
    current = String(padRow_(values[idx])[COL.PARENT] || '').trim();
  }
  return false;
}
function nextOrderForParent_(values, parentId, excludeIdx) {
  let max = 0;
  for (let i = 1; i < values.length; i++) {
    if (i === excludeIdx) continue;
    const r = padRow_(values[i]);
    if (String(r[COL.PARENT] || '').trim() !== String(parentId || '')) continue;
    const n = Number(r[COL.ORDER]);
    if (isFinite(n) && n > max) max = n;
  }
  return max + 10;
}

function nowIso_() { return isoFromDate_(new Date()); }
function isoFromDate_(d) { return d.toISOString(); }
function parseIsoMs_(s) {
  if (!s) return null;
  const t = Date.parse(String(s));
  return isNaN(t) ? null : t;
}
function timestampForName_(d) {
  const p = function (n) { return (n < 10 ? '0' : '') + n; };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function safeCall_(label, fn) {
  try { fn(); } catch (e) { Logger.log('[' + label + '] přeskočeno: ' + e.message); }
}
