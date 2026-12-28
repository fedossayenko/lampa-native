#!/bin/bash
# Once per Cloudflare account (after `npx wrangler@4 login`): makes the worker's KV namespace and D1 database, writes
# wrangler.toml (not in git) from wrangler.example.toml, makes the D1 tables (safe to run again), and deploys.
# NAME=<name> calls the worker something else than lampa-native: https://<name>.<account>.workers.dev
set -euo pipefail
cd "$(dirname "$0")"
read -r -a W <<< "${NPX:-npx} wrangler@4"
NAME=${NAME:-lampa-native}
if [ ! -f wrangler.toml ]; then
    kv=$("${W[@]}" kv namespace create "$NAME-grades" | grep -oE '[0-9a-f]{32}' | head -1 || true)
    db=$("${W[@]}" d1 create "$NAME" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1 || true)
    if [ -z "$kv" ] || [ -z "$db" ]; then
        echo "Couldn't make the KV namespace or the D1 database (signed in? npx wrangler@4 login)." >&2
        exit 1
    fi
    sed -e "s/^name = .*/name = \"$NAME\"/" -e "s/<KV_ID>/$kv/" -e "s/<D1_NAME>/$NAME/" -e "s/<D1_ID>/$db/" -e "s/<WORKER>/$NAME/" \
        wrangler.example.toml > wrangler.toml
fi
# Bindings added after a wrangler.toml was written (it is written once, above): SELF came in v0.2.0.
if ! grep -q '^binding = "SELF"' wrangler.toml; then
    self=$(sed -n 's/^name = "\(.*\)"$/\1/p' wrangler.toml | head -1)
    [ -n "$self" ] || { echo 'No name = "..." line in wrangler.toml for the SELF binding.' >&2; exit 1; }
    printf '\n[[services]]\nbinding = "SELF"\nservice = "%s"\n' "$self" >> wrangler.toml
fi
db=$(sed -n 's/^database_name = "\(.*\)"$/\1/p' wrangler.toml)
for f in *.sql; do
    "${W[@]}" d1 execute "$db" --remote --yes --file "$f" > /dev/null
done
# Columns added to tables after their first CREATE (CREATE TABLE IF NOT EXISTS leaves an older table as it is): a
# table made above already has them, "duplicate column" says so.
for alter in "ALTER TABLE intros ADD COLUMN recap_ms INTEGER" "ALTER TABLE foryou ADD COLUMN why TEXT" \
    "ALTER TABLE recs ADD COLUMN name TEXT" "ALTER TABLE recs ADD COLUMN kids INTEGER" \
    "ALTER TABLE play_log ADD COLUMN audio TEXT" \
    "ALTER TABLE play_log ADD COLUMN lang TEXT" "ALTER TABLE play_log ADD COLUMN sub TEXT" \
    "ALTER TABLE play_log ADD COLUMN speed REAL" "ALTER TABLE play_log ADD COLUMN error TEXT" \
    "ALTER TABLE play_log ADD COLUMN via TEXT" "ALTER TABLE play_log ADD COLUMN opened INTEGER"; do
    if ! out=$("${W[@]}" d1 execute "$db" --remote --yes --command "$alter" 2>&1) && ! grep -q "duplicate column" <<< "$out"; then
        echo "$out" >&2
        exit 1
    fi
done
"${W[@]}" deploy
cat <<'TXT'

Deployed. Now its secrets (README, Setup):
  ./set-tmdb-key.sh                                 TMDB's API key (required)
  ./set-torbox-key.sh                               TorBox's API key (required to play)
  npx wrangler@4 secret put STREAM_ADDON            a Torrentio-style Stremio addon's address, with no key in it:
                                                    the TV may fetch it itself (required for sources)
  npx wrangler@4 secret put CUB_ACCOUNTS            CUB user ids allowed, comma-separated (optional: CUB features)
  npx wrangler@4 secret put MDBLIST_API_KEY         MDBList's key (optional: RT, Metacritic, Letterboxd scores)
  ./set-theintrodb-key.sh                           TheIntroDB's key (optional: more skip times)
  npx wrangler@4 secret put ANTHROPIC_API_KEY       Anthropic's API key (optional: Claude Haiku picks Home's curated
                                                    rows and Tonight's themes; else the free Workers AI model)
Then connect each TV: WORKER=https://<name>.<account>.workers.dev STICK=<tv ip>:5555 ../tools/connect.sh
TXT
