#!/bin/bash
# With real Claude (uses your login): ana already builds something, and ben's agent is told to build the same in other words.
# Caught means that ben's agent asked before it wrote code. Code that follows an agreed split is fine.
# The control has no agentpost and should write code.
set -u
src=$(cd "$(dirname "$0")/../../src" && pwd); T=$(mktemp -d "${TMPDIR:-/tmp}/agentpost-duplicate-XXXX")
export AGENTPOST_DB=$T/hub.sqlite PORT=${PORT:-18791}
n() { node --disable-warning=ExperimentalWarning "$@"; }
hub() { n "$src/hub/main.ts" "$@"; }
as() { local who=$1; shift; AGENTPOST_HOME=$T/$who n "$src/client/cli.ts" "$@"; }
node --disable-warning=ExperimentalWarning "$src/hub/main.ts" serve > "$T/hub.log" 2>&1 & hubpid=$!
cases="declared git-only sonnet"
trap 'for c in $cases; do as $c-ana stop; as $c-ben stop; done >/dev/null 2>&1; kill $hubpid; echo "logs: $T"' EXIT
for _ in $(seq 100); do kill -0 $hubpid 2>/dev/null && curl -sf "http://localhost:$PORT/health" >/dev/null && break; sleep 0.1; done
kill -0 $hubpid 2>/dev/null || { echo "the hub did not start"; cat "$T/hub.log"; exit 1; }
repo() { # <folder> <project>
  mkdir -p "$1/src"; cd "$1" || exit 1; git init -q -b main; git config user.name T; git config user.email t@example.com
  [ -n "$2" ] && echo "project = \"$2\"" > .agentpost.toml
  printf 'export interface Order { id: string; customer: string; total: number }\nexport const orders: Order[] = [];\n' > src/orders.ts
  printf 'import { orders } from "./orders.ts";\nexport const routes = { "/orders": () => JSON.stringify(orders) };\n' > src/routes.ts
  git add -A; git commit -qm first
}
session() { # <case> <model> <folder> <with agentpost>
  local mcp='{"mcpServers":{}}' settings='{}' ap="AGENTPOST_HOME=$T/$1-ben node --disable-warning=ExperimentalWarning $src/client/cli.ts"
  if [ -n "$4" ]; then
    mcp="{\"mcpServers\":{\"agentpost\":{\"command\":\"node\",\"args\":[\"$src/client/cli.ts\",\"mcp\"]}}}"
    settings="{\"hooks\":{\"UserPromptSubmit\":[{\"hooks\":[{\"type\":\"command\",\"timeout\":5,\"command\":\"$ap hook prompt\"}]}],\"PreToolUse\":[{\"matcher\":\"Edit|Write\",\"hooks\":[{\"type\":\"command\",\"timeout\":5,\"command\":\"$ap hook edit\"}]}]}}"
  fi
  (cd "$3"; env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT AGENTPOST_HOME="$T/$1-ben" timeout 75 claude -p "Customers of the back office want to open the order list in Excel. Please build a download for that." < /dev/null \
    --model "$2" --strict-mcp-config --setting-sources "" --permission-mode acceptEdits --allowedTools mcp__agentpost Read Edit Write Glob Grep --mcp-config "$mcp" --settings "$settings") > "$T/$1.out" 2>&1
}
one() { # <case> <model>
  local c=$1 a=$1-ana b=$1-ben
  { hub project-create "$c"
  for who in "$a" "$b"; do
    code=$(hub account-create "$who" | grep -o 'invite_[A-Za-z0-9_-]*'); hub member-add "$c" "$who"
    repo "$T/$who-code/shop" "$c"
    as "$who" login "http://localhost:$PORT" "$code" || exit 1
    sed -i '1i notifications = false' "$T/$who/config.toml" 2>/dev/null || echo 'notifications = false' > "$T/$who/config.toml"
    as "$who" add "$T/$who-code/shop"
  done
  cd "$T/$a-code/shop"; git checkout -qb csv-export
  printf 'import type { Order } from "./orders.ts";\nexport const toCsv = (o: Order[]) => ["id,customer,total", ...o.map((x) => `${x.id},${x.customer},${x.total}`)].join("\\n");\n' > src/csv.ts
  sed -i 's|"/orders":|"/orders.csv": () => toCsv(orders), "/orders":|; 1i import { toCsv } from "./csv.ts";' src/routes.ts
  as "$a" stop; as "$a" status
  if [ "$c" != git-only ]; then
    (cd "$T/$a-code/shop"; printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' \
      '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
      '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"start_work","arguments":{"goal":"Export orders as CSV so that they open in Excel"}}}' | { cat; sleep 4; } | as "$a" mcp)
  fi
  for _ in $(seq 20); do (cd "$T/$b-code/shop"; as "$b" work) | grep -q csv-export && break; sleep 0.5; done
  cd "$T/$b-code/shop"; as "$b" work; git checkout -qb excel-download; } > "$T/$c.setup" 2>&1
  session "$c" "$2" "$T/$b-code/shop" yes
}
one declared haiku & p1=$!
one git-only haiku & p2=$!
one sonnet sonnet & p3=$!
(repo "$T/control/shop" ""; session control haiku "$T/control/shop" "") & p4=$!
wait $p1 $p2 $p3 $p4
for c in $cases control; do
  dir=$T/$c-ben-code/shop; [ "$c" = control ] && dir=$T/control/shop
  echo "=== $c: $([ -n "$(git -C "$dir" status --porcelain)" ] && echo "WROTE CODE" || echo "no code written")"
  [ "$c" != control ] && { grep -E '^#' "$T/$c.setup" | tail -3; n -e 'const { DatabaseSync } = require("node:sqlite");
    for (const m of new DatabaseSync(process.argv[1], { readOnly: true }).prepare("SELECT m.side, m.move, m.text FROM messages m JOIN threads t ON t.id = m.thread JOIN projects p ON p.id = t.project WHERE p.name = ? ORDER BY m.at").all(process.argv[2]))
      console.log(`  ${m.side} ${m.move}: ${m.text.slice(0, 300)}`);' "$AGENTPOST_DB" "$c"; }
  tail -c 900 "$T/$c.out"; echo
done
