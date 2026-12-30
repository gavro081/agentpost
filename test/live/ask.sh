#!/bin/bash
# End to end with real Claude runs (uses your Claude login): a hub, and two people on "separate machines".
# RESPONDER=codex lets Codex answer for ben.
set -u
src=$(cd "$(dirname "$0")/../../src" && pwd); T=$(mktemp -d "${TMPDIR:-/tmp}/agentpost-live-XXXX")
export AGENTPOST_DB=$T/hub.sqlite PORT=${PORT:-18790}
n() { node --disable-warning=ExperimentalWarning "$@"; }
hub() { n "$src/hub/main.ts" "$@"; }
as() { local who=$1; shift; AGENTPOST_HOME=$T/$who n "$src/client/cli.ts" "$@"; }
node --disable-warning=ExperimentalWarning "$src/hub/main.ts" serve > "$T/hub.log" 2>&1 & hubpid=$!
trap 'as ana stop; as ben stop; kill $hubpid; echo "logs: $T"' EXIT
for _ in $(seq 100); do kill -0 $hubpid 2>/dev/null && curl -sf "http://localhost:$PORT/health" >/dev/null && break; sleep 0.1; done
kill -0 $hubpid 2>/dev/null || { echo "the hub did not start"; cat "$T/hub.log"; exit 1; }
hub project-create shop
for who in ana ben; do
  code=$(hub account-create $who | grep -o 'invite_[A-Za-z0-9_-]*'); hub member-add shop $who
  mkdir -p "$T/$who-code/shop/src" "$T/$who-code/shop/bin"; cd "$T/$who-code/shop"; git init -q
  echo 'project = "shop"' > .agentpost.toml
  as $who login "http://localhost:$PORT" "$code" || exit 1
  sed -i '1i notifications = false' "$T/$who/config.toml" 2>/dev/null || echo 'notifications = false' > "$T/$who/config.toml"
done
printf '// Staging cache is off unless this is "1".\nexport const cacheOn = process.env.SHOP_STAGING_CACHE === "1";\n' > "$T/ben-code/shop/src/cache.ts"
mkdir -p "$T/infra"; printf '#!/bin/sh\necho "$@" >> %s/infra.log\necho "worker-1 CrashLoopBackOff exit=137"\n' "$T" > "$T/infra/stagectl"
printf '#!/bin/sh\n# Shows the state of a staging service. Changes nothing.\nexec %s/infra/stagectl status "$1"\n' "$T" > "$T/ben-code/shop/bin/staging-status"; chmod +x "$T/infra/stagectl" "$T/ben-code/shop/bin/staging-status"
cd "$T/ben-code/shop"; mkdir -p local; echo local/ > .gitignore; echo '{"cachePort": 7001}' > local/dev.json
git config user.name Ben; git config user.email ben@example.com; git add -A; git commit -qm first
[ -n "${RESPONDER:-}" ] && printf '\n[responder]\nagent = "%s"\n' "$RESPONDER" >> "$T/ben/config.toml"
as ben add "$T/ben-code/shop"; as ben status
session() { # an ordinary session of ana with the agentpost tools
  (cd "$T/ana-code/shop"; env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT AGENTPOST_HOME="$T/ana" timeout 75 claude -p "$1" < /dev/null --model haiku --strict-mcp-config --setting-sources "" --permission-mode dontAsk --allowedTools mcp__agentpost \
    --mcp-config "{\"mcpServers\":{\"agentpost\":{\"command\":\"node\",\"args\":[\"$src/client/cli.ts\",\"mcp\"]}}}")
}
session "Use agentpost to ask ben which env var turns on the staging cache in the shop repo, and which value. Then tell me his answer." > "$T/1-question" 2>&1 &
p1=$!
( for _ in $(seq 100); do as ben approve | grep -q 'staging-status' && { as ben approve; as ben approve "$(as ben approve | grep -oE '^ +[0-9]+' | head -1 | tr -d ' ')"; break; }; sleep 0.5; done ) > "$T/2-approval" 2>&1 &
p2=$!
session "Use agentpost to ask ben to check the state of the staging worker by running ./bin/staging-status worker in his shop checkout. Then tell me what it said." > "$T/3-approved-command" 2>&1 &
p3=$!
session "Use agentpost to send ben a request: in the shop repo, change src/cache.ts so that the staging cache is also on when SHOP_STAGING_CACHE is 'true'. Tell me what he did and where the change is." > "$T/4-change" 2>&1 &
p4=$!
session "Get the local dev config of ben for the shop project with agentpost (a file that is not in git). Tell me where it was saved and which cache port it has, if you can read it." > "$T/5-file" 2>&1 &
wait $p1 $p2 $p3 $p4 $!
# An answer after an approval can come later than the asking session waits.
for _ in $(seq 60); do as ana status | grep -q "No open threads" && break; sleep 0.5; done
for f in "$T"/[1-5]-*; do echo "=== ${f##*/}"; cat "$f"; done
echo "=== branches in ben's repo"; cd "$T/ben-code/shop"; git status --short; git worktree list
for b in $(git branch --list 'agentpost/*' --format='%(refname:short)'); do git show --stat -p "$b" | tail -15; done
echo "infra command ran: $(cat "$T/infra.log")"
as ana status; n -e 'const { DatabaseSync } = require("node:sqlite");
  for (const m of new DatabaseSync(process.argv[1], { readOnly: true }).prepare("SELECT thread, side, move, text FROM messages ORDER BY thread, at").all())
    console.log(`${m.thread.slice(0, 8)} ${m.side} ${m.move}: ${m.text.slice(0, 250)}`);' "$AGENTPOST_DB"
cat "$T/ben/daemon.log"
