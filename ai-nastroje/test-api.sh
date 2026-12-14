#!/usr/bin/env bash
# Plně automatický test nasazené web app:
#   špatný token, list, upsert přes "Zařadit do" (vytvoří podsekce),
#   konflikt (baseUpdated), move, delete (měkké) a delta (since vč. deleted).
# Požadavky: curl, python3.
# Použití:
#   export WEBAPP_URL="https://script.google.com/macros/s/…/exec"
#   export API_TOKEN="…"        # hodnota z Vlastností skriptu (TOKEN)
#   ./test-api.sh
# Testovací záznamy mají v názvu TEST; na konci se měkké smažou (v tabulce
# zůstávají jako řádky se Smazáno=TRUE – fyzicky se nikdy nemažou).
set -u
command -v python3 >/dev/null || { echo "Chybí python3 – nainstalujte ho, nebo použijte příklady z API.md."; exit 1; }
: "${WEBAPP_URL:?Nastavte WEBAPP_URL na URL nasazené web app}"
: "${API_TOKEN:?Nastavte API_TOKEN na token z Vlastností skriptu}"

get_field () { # $1=json na stdin, $2=python výraz nad d (dict) → tiskne hodnotu
  python3 -c "import sys,json; d=json.load(sys.stdin); print($2)"
}

echo "== 1) špatný token musí být odmítnut (UNAUTHORIZED) =="
curl -sL "$WEBAPP_URL?action=list&token=spatny-token"; echo; echo

echo "== 2) list – uložíme serverTime jako výchozí bod pro deltu =="
LIST_OUT="$(curl -sL "$WEBAPP_URL?action=list&token=$API_TOKEN&limit=5")"
echo "$LIST_OUT" | python3 -m json.tool | head -40
T0="$(printf '%s' "$LIST_OUT" | get_field 'd["serverTime"]')"
echo "T0 (delta od) = $T0"; echo

echo "== 3) upsert přes Zařadit do – chybějící podsekce se mají vytvořit =="
curl -sL -X POST "$WEBAPP_URL" -H 'Content-Type: application/json' -d '{
  "token":"'"$API_TOKEN"'", "action":"upsert", "records":[
    {"name":"TEST nástroj","type":"položka","url":"https://example.com/ai-test-nastroj",
     "description":"Záznam vytvořený testem test-api.sh.",
     "pathInput":"Agents MCP > TEST sekce > TEST podsekce",
     "status":"zkouším","tags":["test"],"order":10}]}'
echo; echo

echo "== 4) dohledání TEST záznamu (id / updatedAt / path) =="
ALL="$(curl -sL "$WEBAPP_URL?action=list&token=$API_TOKEN&limit=1000")"
printf '%s' "$ALL" | python3 -c 'import sys,json; d=json.load(sys.stdin); [print(r["id"],"|",r["type"],"|",r["path"],"|",r["updatedAt"]) for r in d.get("records",[]) if "TEST" in r.get("name","")]'
TEST_ID="$(printf '%s' "$ALL" | get_field '[r["id"] for r in d["records"] if r["name"]=="TEST nástroj"][0]')"
TEST_UPDATED="$(printf '%s' "$ALL" | get_field '[r["updatedAt"] for r in d["records"] if r["name"]=="TEST nástroj"][0]')"
echo "TEST_ID=$TEST_ID TEST_UPDATED=$TEST_UPDATED"; echo
[ -n "$TEST_ID" ] || { echo "CHYBA: TEST nástroj nebyl nalezen, dál netestuji."; exit 1; }

echo "== 5) konflikt: staré baseUpdated nesmí přepsat záznam (CONFLICT + current) =="
curl -sL -X POST "$WEBAPP_URL" -H 'Content-Type: application/json' -d '{
  "token":"'"$API_TOKEN"'", "action":"upsert", "records":[
    {"id":"'"$TEST_ID"'","name":"TEST nástroj PŘEPSANÝ","baseUpdated":"2000-01-01T00:00:00.000Z"}]}'
echo; echo

echo "== 6) move: přesun TEST nástroje do kořene (parentId=\\\"\\\") s novým pořadím =="
curl -sL -X POST "$WEBAPP_URL" -H 'Content-Type: application/json' -d '{
  "token":"'"$API_TOKEN"'", "action":"move", "records":[
    {"id":"'"$TEST_ID"'","parentId":"","order":99,"baseUpdated":"'"$TEST_UPDATED"'"}]}'
echo; echo

echo "== 7) delete: měkké smazání TEST nástroje =="
curl -sL -X POST "$WEBAPP_URL" -H 'Content-Type: application/json' -d '{
  "token":"'"$API_TOKEN"'", "action":"delete", "records":[{"id":"'"$TEST_ID"'"}]}'
echo; echo

echo "== 8) delta od T0 – musí obsahovat TEST záznamy (poslední stav: deleted:true) =="
curl -sL "$WEBAPP_URL?action=list&token=$API_TOKEN&since=$T0" \
  | python3 -c 'import sys,json; d=json.load(sys.stdin); print("total:",d.get("total")); [print(r["id"],"|",r["type"],"|",r["path"],"| deleted=",r["deleted"]) for r in d.get("records",[])]'
echo

echo "== 9) úklid: měkké smazání TEST podsekcí (TEST podsekce, pak TEST sekce) =="
for NAME in "TEST podsekce" "TEST sekce"; do
  SID="$(curl -sL "$WEBAPP_URL?action=list&token=$API_TOKEN&limit=1000" \
    | python3 -c 'import sys,json; d=json.load(sys.stdin); m=[r["id"] for r in d["records"] if r["name"]==sys.argv[1] and not r["deleted"]]; print(m[0] if m else "")' "$NAME")"
  if [ -n "$SID" ]; then
    curl -sL -X POST "$WEBAPP_URL" -H 'Content-Type: application/json' -d \
      '{"token":"'"$API_TOKEN"'","action":"delete","records":[{"id":"'"$SID"'"}]}'; echo
  fi
done
echo "Hotovo. V tabulce zkontrolujte list Data (řádky TEST se Smazáno=TRUE) a list Strom (TEST záznamy tam nejsou)."
