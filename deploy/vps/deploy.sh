#!/usr/bin/env bash
# Deploy fplpeek.com to the VPS (replaces Netlify's deploy-on-push).
#
#   deploy/vps/deploy.sh
#
# Copies the site and functions, restarts the functions service only when something under
# netlify/ or deploy/vps/ changed, then checks the live site. Run from anywhere inside the repo
# on the Mac. It deploys the files on disk, so commit and push first if you want GitHub to match.
set -euo pipefail

VPS="root@207.148.106.109"
KEY="${FPL_VPS_KEY:-$HOME/.ssh/kagoya_fplnepal}"
SSH=(ssh -i "$KEY" -o BatchMode=yes -o ConnectTimeout=15)
URL="https://fplpeek.com"
ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

cd "$ROOT"
git fetch -q origin 2>/dev/null || true
[ -z "$(git status --porcelain)" ] || echo "Note: you have uncommitted changes. They will go live but are not on GitHub."
if [ "$(git rev-list --count HEAD..origin/main 2>/dev/null || echo 0)" != "0" ]; then
  echo "Warning: GitHub has commits you haven't pulled. Run 'git pull' first unless you mean to skip them."
  read -r -p "Deploy anyway? [y/N] " ok; [ "$ok" = "y" ] || exit 1
fi

for f in netlify/functions/*.js netlify/functions/*.mjs netlify/lib/*.js deploy/vps/server.mjs; do node --check "$f"; done

say "Copying the site to the VPS"
changes=$(rsync -ai --delete -e "${SSH[*]}" --exclude .git --exclude node_modules --exclude deploy --exclude .DS_Store ./ "$VPS:/opt/fplpeek/site/" | grep -E '^[<>ch*]' || true)
echo "${changes:-  No site files changed}" | sed 's/^/  /' | head -40

say "Copying the functions server"
server=$( { rsync -ai -e "${SSH[*]}" deploy/vps/server.mjs "$VPS:/opt/fplpeek/"; rsync -ai -e "${SSH[*]}" deploy/vps/blobs-shim/ "$VPS:/opt/fplpeek/node_modules/@netlify/blobs/"; } | grep -E '^[<>]' || true)
"${SSH[@]}" "$VPS" 'chown -R root:root /opt/fplpeek && chmod -R a+rX /opt/fplpeek'

if echo "$changes" | grep -q ' netlify/' || [ -n "$server" ]; then
  say "Functions changed: restarting fplpeek"
  "${SSH[@]}" "$VPS" 'systemctl restart fplpeek; sleep 2; systemctl is-active --quiet fplpeek || { journalctl -u fplpeek -n 30 --no-pager; exit 1; }'
else
  echo "  Functions unchanged: no restart needed"
fi

say "Checking the live site"
fail=0
check() { local code; code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 60 "$URL$1"); printf '  %s  %s\n' "$code" "$1"; [ "$code" = "200" ] || fail=1; }
check /
check /planner
check /insights/
check "/.netlify/functions/fpl?path=/bootstrap-static/"
check /.netlify/functions/insights-data
[ $fail = 0 ] && say "Deployed. If you still see the old version, refresh the page." || { say "Something failed. See above."; exit 1; }
