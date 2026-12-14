/**
 * Lokální test logiky Apps Scriptu bez Googlu.
 * Načte Code.gs do VM s mocky SpreadsheetApp / Properties / Cache / Lock /
 * ScriptApp / ContentService a prověří:
 *   setup (idempotence, kořeny, ukázky, token, triggery),
 *   chytré zadávání (hromadné vložení, „Zařadit do“, duplicita, sirotek),
 *   API (auth, list + stránkování, upsert přes cestu, konflikt baseUpdated,
 *        move vč. cyklu, měkké delete, delta since, validace),
 *   zálohy a zachování starých dat při změně hlavičky.
 *
 * Spuštění:  node ai-nastroje/testy/local-mock-test.mjs
 * Exit code 0 = vše prošlo, 1 = nějaký test selhal.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';

const codePath = join(dirname(fileURLToPath(import.meta.url)), '..', 'Code.gs');
const CODE = readFileSync(codePath, 'utf8');

let passed = 0;
let failed = 0;
const failures = [];
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; failures.push(msg); console.log('  ✗ SELHALO: ' + msg); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------------------------------------------------------- mocky */

class FakeRange {
  constructor(sheet, row, col, numRows, numCols) {
    this.sheet = sheet; this.row = row; this.col = col;
    this.numRows = Math.max(1, numRows || 1); this.numCols = Math.max(1, numCols || 1);
  }
  getSheet() { return this.sheet; }
  getRow() { return this.row; }
  getNumRows() { return this.numRows; }
  getNumColumns() { return this.numCols; }
  _ensure() {
    const needRows = this.row - 1 + this.numRows;
    while (this.sheet.values.length < needRows) this.sheet.values.push([]);
    const needCols = this.col - 1 + this.numCols;
    for (const r of this.sheet.values) while (r.length < needCols) r.push('');
  }
  getValues() {
    const out = [];
    for (let i = 0; i < this.numRows; i++) {
      const src = this.sheet.values[this.row - 1 + i] || [];
      const row = [];
      for (let j = 0; j < this.numCols; j++) row.push(src[this.col - 1 + j] === undefined ? '' : src[this.col - 1 + j]);
      out.push(row);
    }
    return out;
  }
  setValues(v) {
    this._ensure();
    for (let i = 0; i < v.length; i++) {
      for (let j = 0; j < v[i].length; j++) {
        this.sheet.values[this.row - 1 + i][this.col - 1 + j] = v[i][j];
      }
    }
    return this;
  }
  clearContent() {
    this._ensure();
    for (let i = 0; i < this.numRows; i++)
      for (let j = 0; j < this.numCols; j++) this.sheet.values[this.row - 1 + i][this.col - 1 + j] = '';
    return this;
  }
  setFontWeight() { return this; }
  setBackground() { return this; }
  setFontColor() { return this; }
  setWrap() { return this; }
  setFontSize() { return this; }
  setNumberFormat() { return this; }
  setDataValidation() { return this; }
  createFilter() { this.sheet._filter = {}; return this; }
  applyBanding() { return { setFirstRowColor() {}, setSecondRowColor() {} }; }
}

class FakeSheet {
  constructor(name, ss) { this.name = name; this.ss = ss; this.values = []; this._filter = null; }
  getName() { return this.name; }
  setName(n) { this.name = n; return this; }
  getRange(a, b, c, d) {
    if (typeof a === 'string') throw new Error('Mock podporuje jen číselný getRange: ' + a);
    return new FakeRange(this, a, b, c, d);
  }
  getDataRange() {
    const cols = Math.max(1, ...this.values.map((r) => r.length), 1);
    return new FakeRange(this, 1, 1, Math.max(1, this.values.length), cols);
  }
  getLastRow() {
    for (let i = this.values.length - 1; i >= 0; i--) {
      if (this.values[i].some((c) => c !== '' && c !== null && c !== undefined && c !== false)) return i + 1;
    }
    return 1;
  }
  appendRow(row) { this.values.push(row.slice()); }
  deleteRows(start, count) { this.values.splice(start - 1, count); }
  copyTo(ss) {
    const copy = new FakeSheet(this.name + ' (kopie)', ss);
    copy.values = this.values.map((r) => r.slice());
    ss._sheets.push(copy);
    return copy;
  }
  setTabColor() { return this; }
  setFrozenRows() { return this; }
  setFrozenColumns() { return this; }
  setColumnWidth() { return this; }
  getFilter() { return this._filter; }
  setConditionalFormatRules(r) { this._cf = r; return this; }
  groupColumns() { return this; }
  hideColumns() { return this; }
}

class FakeSpreadsheet {
  constructor() { this._sheets = [new FakeSheet('Sheet1', this)]; }
  getSheetByName(n) { return this._sheets.find((s) => s.name === n) || null; }
  getSheets() { return this._sheets.slice(); }
  insertSheet(name, index) {
    const s = new FakeSheet(name, this);
    if (typeof index === 'number') this._sheets.splice(index, 0, s); else this._sheets.push(s);
    return s;
  }
  deleteSheet(sheet) { this._sheets = this._sheets.filter((s) => s !== sheet); }
}

function createEnv() {
  const ss = new FakeSpreadsheet();
  const props = new Map();
  const cacheStore = new Map();
  const triggers = [];
  const logs = [];
  let lastAlert = null;

  const dvBuilder = () => {
    const b = {
      requireValueInList() { return b; }, requireCheckbox() { return b; },
      setAllowInvalid() { return b; }, setHelpText() { return b; }, build() { return {}; }
    };
    return b;
  };
  const cfBuilder = () => {
    const b = {
      whenFormulaSatisfied(f) { b._formula = f; return b; },
      setRanges() { return b; }, setBackground() { return b; }, setFontColor() { return b; },
      setBold() { return b; }, setStrikethrough() { return b; },
      build() { return { formula: b._formula }; }
    };
    return b;
  };
  const triggerBuilder = (handler) => {
    const b = {
      _handler: handler,
      forSpreadsheet() { return b; }, onEdit() { b._event = 'onEdit'; return b; },
      onChange() { b._event = 'onChange'; return b; },
      timeBased() { b._event = 'timeBased'; return b; },
      everyWeeks() { return b; }, onWeekDay() { return b; }, atTime() { return b; },
      create() {
        const t = { getHandlerFunction: () => b._handler, getEventType: () => b._event };
        triggers.push(t);
        return t;
      }
    };
    return b;
  };

  const sandbox = {
    console,
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ss,
      newDataValidation: dvBuilder,
      newConditionalFormatRule: cfBuilder,
      BandingTheme: { LIGHT_GREY: 1 },
      getUi: () => ({
        ButtonSet: { YES_NO: 1 }, Button: { YES: 1 },
        createMenu: () => {
          const m = { addItem() { return m; }, addToUi() { return m; } };
          return m;
        },
        alert(...args) { lastAlert = args.join(' '); return 1; }
      })
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (props.has(k) ? props.get(k) : null),
        setProperty: (k, v) => props.set(k, String(v)),
        deleteProperty: (k) => props.delete(k)
      })
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => (cacheStore.has(k) ? cacheStore.get(k) : null),
        put: (k, v) => cacheStore.set(k, v),
        remove: (k) => cacheStore.delete(k)
      })
    },
    LockService: { getDocumentLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ScriptApp: {
      getProjectTriggers: () => triggers.slice(),
      newTrigger: (h) => triggerBuilder(h),
      deleteTrigger: (t) => { const i = triggers.indexOf(t); if (i >= 0) triggers.splice(i, 1); },
      WeekDay: { MONDAY: 2 }
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (text) => ({ text, setMimeType() { return this; } })
    },
    Utilities: { getUuid: () => randomUUID(), formatDate: () => '2026-01-01_000000' },
    Logger: { log: (...a) => logs.push(a.join(' ')) },
    Session: { getScriptTimeZone: () => 'Europe/Prague' }
  };
  vm.createContext(sandbox);
  vm.runInContext(CODE, sandbox, { filename: 'Code.gs' });
  return { sandbox, ss, props, triggers, logs, getLastAlert: () => lastAlert };
}

const parseOut = (out) => JSON.parse(out.text);
function callGet(env, params) { return parseOut(env.sandbox.doGet({ parameter: params })); }
function callPost(env, payload) {
  return parseOut(env.sandbox.doPost({
    postData: { contents: JSON.stringify(payload), type: 'application/json' },
    parameter: {}
  }));
}
function dataRows(env) {
  const sheet = env.ss.getSheetByName('Data');
  return sheet ? sheet.values.map((r) => r.slice()) : [];
}
function findRowByName(env, name) {
  const rows = dataRows(env);
  return rows.find((r) => r[3] === name) || null;
}

/* ------------------------------------------------------------- test 1: setup */

console.log('\n[1] setupSpreadsheet na prázdné tabulce');
const env = createEnv();
env.sandbox.setupSpreadsheet();
{
  const rows = dataRows(env);
  assert(rows.length >= 8, 'Data obsahuje hlavičku + kořeny + ukázky (řádky: ' + rows.length + ')');
  assert(JSON.stringify(rows[0].slice(0, 18)) === JSON.stringify(
    ['ID', 'Rodič', 'Typ', 'Název', 'URL', 'Popis', 'Štítky', 'Stav', 'Oblíbené', 'Poznámka', 'Zdroj', 'Pořadí', 'Zařadit do', 'Cesta', 'Hloubka', 'Vytvořeno', 'Upraveno', 'Smazáno']),
    'hlavička A1:R18 v přesném pořadí');
  for (const root of ['Uncensored AI', 'Free Agenti CLI', 'Agenta Tools', 'Agents MCP', 'Agents Skills']) {
    const r = findRowByName(env, root);
    assert(r && r[2] === 'sekce' && String(r[1] || '') === '', 'kořenová sekce „' + root + '“ existuje');
    assert(r && /^[A-Za-z0-9]{8}$/.test(String(r[0])), 'kořen „' + root + '“ má 8znakové ID');
  }
  const prohlizec = findRowByName(env, 'Prohlížeč');
  assert(!!prohlizec && prohlizec[9] === 'UKÁZKA', 'ukázková podsekce Prohlížeč existuje a je označená UKÁZKA');
  const ukazky = rows.filter((r) => r[9] === 'UKÁZKA');
  assert(ukazky.length >= 2, 'jsou přidané ukázkové položky s Poznámka=UKÁZKA (' + ukazky.length + ')');
  assert(rows.slice(1).every((r) => String(r[13] || '').startsWith('=IF')), 'sloupec Cesta obsahuje vzorce');
  assert(rows.slice(1).every((r) => String(r[14] || '').startsWith('=IF')), 'sloupec Hloubka obsahuje vzorce');

  assert(!!env.ss.getSheetByName('Strom'), 'list Strom existuje');
  assert(!!env.ss.getSheetByName('Návod'), 'list Návod existuje');
  assert(!!env.ss.getSheetByName('Log'), 'list Log existuje');
  const navodFirst = env.ss.getSheetByName('Návod').values[0][0];
  assert(String(navodFirst).includes('AI Nástroje – návod'), 'list Návod obsahuje návod');

  const token = env.props.get('TOKEN');
  assert(!!token && /^[0-9a-f]{96}$/.test(token), 'token vygenerován do Script Properties (96 hex znaků)');
  assert(!CODE.includes(token), 'token není v kódu');
  const handlers = env.triggers.map((t) => t.getHandlerFunction());
  assert(handlers.includes('handleEditInstallable') && handlers.includes('handleChangeInstallable') && handlers.includes('weeklyBackupAuto'),
    'nainstalované triggery: onEdit + onChange + týdenní záloha');

  env.sandbox.setupSpreadsheet();
  const rows2 = dataRows(env);
  assert(rows2.filter((r) => r[3] === 'Uncensored AI').length === 1, 'setup je idempotentní (kořeny nejsou duplicitní)');
  assert(rows2.filter((r) => r[3] === 'Prohlížeč').length === 1, 'setup je idempotentní (ukázky nejsou duplicitní)');
  assert(!env.ss.getSheets().some((s) => s.getName().startsWith('Záloha_')), 'při shodné hlavičce nevzniká zbytečná záloha');
}

/* ------------------------------------------- test 2: auth + list + stránkování */

console.log('\n[2] GET list, autentizace, stránkování');
const token = env.props.get('TOKEN');
{
  const bad = callGet(env, { action: 'list', token: 'wrong' });
  assert(bad.ok === false && bad.code === 'UNAUTHORIZED', 'špatný token → UNAUTHORIZED');
  const noToken = callGet(env, { action: 'list' });
  assert(noToken.ok === false && noToken.code === 'UNAUTHORIZED', 'bez tokenu → UNAUTHORIZED');

  const all = callGet(env, { action: 'list', token });
  assert(all.ok === true && Array.isArray(all.records) && all.records.length >= 8, 'list bez since vrací všechny záznamy (' + (all.records || []).length + ')');
  assert(all.records.some((r) => r.name === 'Agents MCP' && r.parentId === '' && r.type === 'sekce' && r.depth === 0), 'záznam obsahuje parentId/type/depth/path');
  assert(all.records.every((r) => r.path && r.path.endsWith(r.name)), 'path končí názvem záznamu');

  const page1 = callGet(env, { action: 'list', token, limit: '3', offset: '0' });
  const page2 = callGet(env, { action: 'list', token, limit: '3', offset: '3' });
  assert(page1.returned === 3 && page1.hasMore === true && page1.nextOffset === 3, 'stránkování: limit/offset/nextOffset');
  const ids1 = new Set(page1.records.map((r) => r.id));
  assert(page2.records.every((r) => !ids1.has(r.id)), 'stránky se nepřekrývají');

  const badSince = callGet(env, { action: 'list', token, since: 'ne-cas' });
  assert(badSince.ok === false && badSince.code === 'INVALID_PARAMETER', 'neplatné since → INVALID_PARAMETER');
}

/* ----------------------------------- test 3: chytré zadávání v listu (bulk) */

console.log('\n[3] Chytré zadávání: hromadné vložení + „Zařadit do“ + duplicita');
const dataSheet = env.ss.getSheetByName('Data');
{
  const startRow = dataSheet.values.length + 1; // 1-based pro range
  const blank = Array(18).fill('');
  const mk = (name, url, path) => { const r = blank.slice(); r[3] = name; r[4] = url; r[12] = path; return r; };
  dataSheet.values.push(mk('Bulk nástroj 1', 'https://example.com/bulk1', 'Agents MCP > Prohlížeč > Automatizace'));
  dataSheet.values.push(mk('Bulk nástroj 2', 'https://example.com/bulk2', 'Agents MCP > Prohlížeč > Automatizace'));
  env.sandbox.handleEditInstallable({ range: dataSheet.getRange(startRow, 1, 2, 18) });

  const auto = findRowByName(env, 'Automatizace');
  assert(!!auto, '„Zařadit do“ vytvořilo chybějící podsekci Automatizace');
  const prohlizec = findRowByName(env, 'Prohlížeč');
  assert(auto && prohlizec && String(auto[1]) === String(prohlizec[0]) && auto[2] === 'sekce', 'Automatizace visí pod Prohlížečem jako sekce');

  for (const n of ['Bulk nástroj 1', 'Bulk nástroj 2']) {
    const r = findRowByName(env, n);
    assert(r && /^[A-Za-z0-9]{8}$/.test(String(r[0])), n + ': skript přidělil ID');
    assert(r && String(r[12] || '') === '', n + ': „Zařadit do“ vyčištěno');
    assert(r && auto && String(r[1]) === String(auto[0]), n + ': Rodič vyplněn podle cesty');
    assert(r && r[2] === 'položka' && r[7] === 'nezkoušeno', n + ': Typ/Stav doplněny automaticky');
    assert(r && /^\d{4}-\d{2}-\d{2}T/.test(String(r[15])) && /^\d{4}-\d{2}-\d{2}T/.test(String(r[16])), n + ': Vytvořeno/Upraveno (ISO)');
  }
  const stromText = env.ss.getSheetByName('Strom').values.map((r) => r.join(' ')).join('\n');
  assert(stromText.includes('Automatizace') && stromText.includes('Bulk nástroj 1'), 'list Strom se po úpravě přestavěl');

  // duplicita URL ve stejném rodiči
  const dupRow = blank.slice(); dupRow[3] = 'Bulk duplikát'; dupRow[4] = 'https://example.com/bulk1';
  dupRow[12] = 'Agents MCP > Prohlížeč > Automatizace';
  dataSheet.values.push(dupRow);
  env.sandbox.handleEditInstallable({ range: dataSheet.getRange(dataSheet.values.length, 1, 1, 18) });
  const dup = findRowByName(env, 'Bulk duplikát');
  assert(!!dup, 'duplicitní řádek se uložil (nic se nemazalo)');
  assert(dup && String(dup[9]).includes('⚠ DUPLICITA'), 'duplicita URL → varování v Poznámce');

  // sirotek: rodič neexistuje
  const orph = blank.slice(); orph[3] = 'Sirotek nástroj'; orph[4] = 'https://example.com/sirotek'; orph[1] = 'NOPE1234'; orph[2] = 'položka';
  dataSheet.values.push(orph);
  env.sandbox.handleEditInstallable({ range: dataSheet.getRange(dataSheet.values.length, 1, 1, 18) });
  const orphSaved = findRowByName(env, 'Sirotek nástroj');
  assert(orphSaved && String(orphSaved[9]).includes('⚠ RODIČ'), 'neexistující rodič → varování v Poznámce');
}

/* ---------------------------------------------------- test 4: API upsert atd. */

console.log('\n[4] API: upsert přes cestu, patch, konflikt, validace');
let apiItem = null;
let deltaT0 = null;
{
  const before = callGet(env, { action: 'list', token });
  deltaT0 = before.serverTime;
  await sleep(5);

  const created = callPost(env, {
    token, action: 'upsert', records: [{
      name: 'API nástroj', type: 'položka', url: 'https://example.com/api1',
      pathInput: 'Agents MCP > Prohlížeč > API testy',
      status: 'používám', tags: ['a', 'b'], order: 10
    }]
  });
  assert(created.ok === true && created.results[0].ok === true, 'POST upsert přes pathInput → ok');
  apiItem = created.results[0].record;
  assert(apiItem && /^[A-Za-z0-9]{8}$/.test(apiItem.id), 'API upsert vygenerovalo ID');
  assert(apiItem && apiItem.path === 'Agents MCP > Prohlížeč > API testy > API nástroj', 'API upsert: path spočítána (' + (apiItem && apiItem.path) + ')');
  assert(apiItem && Array.isArray(apiItem.tags) && apiItem.tags.length === 2, 'API upsert: tags jako pole');
  const apiSekce = findRowByName(env, 'API testy');
  assert(!!apiSekce, 'API upsert vytvořilo podsekci „API testy“');

  await sleep(5);
  const patched = callPost(env, {
    token, action: 'upsert', records: [{ id: apiItem.id, name: 'API nástroj v2', baseUpdated: apiItem.updatedAt }]
  });
  assert(patched.ok === true && patched.results[0].record.name === 'API nástroj v2', 'patch se správným baseUpdated prošel');
  apiItem = patched.results[0].record;

  await sleep(5);
  const conflict = callPost(env, {
    token, action: 'upsert', records: [{ id: apiItem.id, name: 'API nástroj v3 (stale)', baseUpdated: '2000-01-01T00:00:00.000Z' }]
  });
  assert(conflict.ok === false && conflict.results[0].code === 'CONFLICT', 'zastaralé baseUpdated → CONFLICT');
  assert(conflict.results[0].current && conflict.results[0].current.name === 'API nástroj v2', 'konflikt obsahuje aktuální verzi (current)');
  const afterConflict = callGet(env, { action: 'list', token }).records.find((r) => r.id === apiItem.id);
  assert(afterConflict && afterConflict.name === 'API nástroj v2', 'po konfliktu se záznam nepřepsal');

  const badUrl = callPost(env, { token, action: 'upsert', records: [{ name: 'Špatná URL', url: 'example.com/bez-scheme' }] });
  assert(badUrl.results && badUrl.results[0].ok === false && badUrl.results[0].code === 'VALIDATION_ERROR', 'validace: URL bez https:// odmítnuta');

  const childOfItem = callPost(env, {
    token, action: 'upsert', records: [{ name: 'Dítě položky', type: 'položka', url: 'https://example.com/dite', parentId: apiItem.id }]
  });
  assert(childOfItem.results && childOfItem.results[0].ok === false, 'validace: položka nesmí být rodičem');
}

/* ---------------------------------------------------------- test 5: move/delete */

console.log('\n[5] API: move (vč. cyklu), měkké delete, delta since');
{
  const agentsMcp = callGet(env, { action: 'list', token }).records.find((r) => r.name === 'Agents MCP');
  const apiSekceRec = callGet(env, { action: 'list', token }).records.find((r) => r.name === 'API testy');

  const cyc = callPost(env, { token, action: 'move', records: [{ id: agentsMcp.id, parentId: apiSekceRec.id }] });
  assert(cyc.results && cyc.results[0].ok === false && /cyklus/i.test(cyc.results[0].error || ''), 'move sekce pod vlastní podsekci → odmítnuto (cyklus)');

  await sleep(5);
  const cur = callGet(env, { action: 'list', token }).records.find((r) => r.id === apiItem.id);
  const moved = callPost(env, { token, action: 'move', records: [{ id: apiItem.id, parentId: '', order: 99, baseUpdated: cur.updatedAt }] });
  assert(moved.ok === true && moved.results[0].record.parentId === '' && moved.results[0].record.order === 99, 'move do kořene + nové pořadí');
  apiItem = moved.results[0].record;

  const del = callPost(env, { token, action: 'delete', records: [{ id: apiItem.id }] });
  assert(del.ok === true && del.results[0].record.deleted === true, 'delete nastaví deleted=true (měkké mazání)');
  const inSheet = dataRows(env).find((r) => String(r[0]) === apiItem.id);
  assert(!!inSheet && (inSheet[17] === true || inSheet[17] === 'TRUE'), 'řádek fyzicky zůstal v tabulce se Smazáno=TRUE');

  const delAgain = callPost(env, { token, action: 'delete', records: [{ id: apiItem.id }] });
  assert(delAgain.ok === true && delAgain.results[0].alreadyDeleted === true, 'delete již smazaného je idempotentní');

  await sleep(5);
  const delta = callGet(env, { action: 'list', token, since: deltaT0 });
  const deltaApi = (delta.records || []).find((r) => r.id === apiItem.id);
  assert(!!deltaApi && deltaApi.deleted === true, 'delta (since) obsahuje smazaný záznam');
  assert((delta.records || []).some((r) => r.name === 'API testy'), 'delta obsahuje nově vzniklé sekce z cesty');
  assert((delta.records || []).every((r) => r.updatedAt >= deltaT0), 'delta vrací jen záznamy od since');
}

/* ---------------------------------------------- test 6: záloha + zachování dat */

console.log('\n[6] Záloha existujících dat při jiné hlavičce + týdenní záloha');
{
  const env2 = createEnv();
  const old = env2.ss.getSheetByName('Sheet1');
  old.setName('Data');
  old.values = [
    ['Název', 'URL', 'Rodič', 'Poznámka cizí sloupec'],
    ['Starý nástroj', 'https://example.com/stary', '', 'tuhle hodnotu zachrání jen záloha']
  ];
  env2.sandbox.setupSpreadsheet();
  const backupName = env2.ss.getSheets().map((s) => s.getName()).find((n) => n.startsWith('Záloha_'));
  assert(!!backupName, 'před změnou struktury vznikla Záloha_<datum>');
  const backupRows = env2.ss.getSheets().find((s) => s.getName() === backupName).values;
  assert(backupRows[1][0] === 'Starý nástroj' && backupRows[1][3] === 'tuhle hodnotu zachrání jen záloha', 'záloha obsahuje původní data beze změny');
  const kept = findRowByName(env2, 'Starý nástroj');
  assert(!!kept, 'starý záznam přežil migraci hlavičky (mapování podle názvů sloupců)');
  assert(kept && kept[4] === 'https://example.com/stary', 'URL zachováno na správném sloupci');
  assert(kept && /^[A-Za-z0-9]{8}$/.test(String(kept[0])), 'zachovanému záznamu setup přidělil ID');

  env2.sandbox.weeklyBackupAuto();
  assert(env2.ss.getSheets().some((s) => s.getName().startsWith('AutoZáloha_')), 'týdenní záloha vytvoří AutoZáloha_<datum>');
  // prořezávání: ručně nasadíme 10 starých AutoZáloh a očekáváme max 8
  for (let i = 1; i <= 10; i++) {
    const s = env2.ss.insertSheet('AutoZáloha_2020-01-' + String(i).padStart(2, '0') + '_000000');
    s.values = [['x']];
  }
  vm.runInContext('pruneAutoBackups_(8)', env2.sandbox);
  const autos = env2.ss.getSheets().filter((s) => s.getName().startsWith('AutoZáloha_'));
  assert(autos.length === 8, 'pruneAutoBackups_ uchová posledních 8 (má ' + autos.length + ')');
}

/* ----------------------------------------------------------------- souhrn */

console.log('\n' + passed + ' prošlo, ' + failed + ' selhalo.');
if (failures.length) {
  console.log('Selhání:\n - ' + failures.join('\n - '));
  process.exit(1);
}
console.log('Všechny lokální testy prošly. (Živý test proti nasazené web app: ai-nastroje/test-api.sh)');
