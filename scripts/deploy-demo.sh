#!/bin/bash
# Installed root-owned at /usr/local/sbin/saq-demo-deploy; application builds run unprivileged.
set -Eeuo pipefail
export PATH=/opt/node-v24.21.0-linux-x64/bin:/usr/sbin:/usr/bin:/bin
ROOT=/opt/saq-demo
STATE=$ROOT/state
HOME_DIR=/var/lib/saq-demo-deploy
REPO=$HOME_DIR/repository.git
REMOTE=git@github.com:ilykamml/saqqurylys.git
export GIT_SSH_COMMAND="/usr/bin/ssh -i $HOME_DIR/id_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$HOME_DIR/known_hosts"
NODE=/opt/node-v24.21.0-linux-x64/bin/node
SMOKE=/usr/local/lib/saq-demo/deploy-demo-smoke.mjs
[[ $EUID == 0 ]] || { echo 'Run as root' >&2; exit 1; }
install -d -m 755 "$STATE"
exec 9>"$STATE/update.lock"
flock -n 9 || { echo 'Another demo update holds the lock'; exit 0; }
command=${1:-update}
sha=
old=
switched=false
candidate=false
revision() { if [[ -f $1/REVISION ]]; then cat "$1/REVISION"; else echo archive; fi; }
link_release() { ln -sfn "$1" "$ROOT/$2.new"; mv -Tf "$ROOT/$2.new" "$ROOT/$2"; }
smoke() { runuser -u saq-demo -- "$NODE" "$SMOKE" "$1" "$2"; }
ready() {
  local port=$1
  for ((i=0; i<30; i++)); do
    if curl --silent --fail --max-time 2 -H 'Host: saqurylys.help' "http://127.0.0.1:$port/" -o /dev/null; then return 0; fi
    sleep 1
  done
  return 1
}
cleanup() { if $candidate; then systemctl stop saq-demo-candidate.service || true; fi; }
failed() {
  local result=$?
  trap - ERR INT TERM
  cleanup
  if $switched; then
    echo "Restoring previous release: $old" >&2
    link_release "$old" current
    systemctl restart saq-demo.service
    ready 18080 || echo 'CRITICAL: previous release did not recover' >&2
  fi
  if [[ -n $sha ]]; then printf '%s\n' "$sha" > "$STATE/failed-sha"; fi
  echo "Demo deployment failed (status $result); active=$(readlink -f "$ROOT/current")" >&2
  exit 1
}
trap cleanup EXIT
trap failed ERR INT TERM
case "$command" in
  status)
    echo "active=$(readlink -f "$ROOT/current")"
    echo "sha=$(revision "$ROOT/current")"
    echo "build=$(cat "$ROOT/current/apps/web/.next/BUILD_ID")"
    echo "previous=$(readlink -f "$ROOT/previous" || true)"
    echo "failed_sha=$(cat "$STATE/failed-sha" 2>/dev/null || true)"
    systemctl --no-pager status saq-demo.service saq-demo-update.timer
    exit 0 ;;
  rollback)
    old=$(readlink -f "$ROOT/current")
    target=$(readlink -f "$ROOT/previous")
    [[ -d $target && $target != "$old" && -f $target/apps/web/.next/BUILD_ID ]]
    sha=$(revision "$old")
    link_release "$target" current
    switched=true
    systemctl restart saq-demo.service
    ready 18080
    smoke "$target" 18080
    link_release "$old" previous
    printf '%s\n' "$sha" > "$STATE/failed-sha"
    switched=false
    echo "Rolled back to $target; rejected SHA will not auto-redeploy"
    exit 0 ;;
  update|retry) ;;
  *) echo 'Usage: saq-demo-deploy [update|retry|status|rollback]' >&2; exit 2 ;;
esac
# Root-controlled isolation is also forced in the runtime unit; never import a development .env.
set -a
source /etc/saq-demo.env
set +a
[[ ${DEMO_MODE:-} == true && -z ${DATABASE_URL:-} && -z ${REDIS_URL:-} ]]
[[ $APP_ORIGIN == https://saqurylys.help && $ADMIN_ORIGIN == https://ozek.saqurylys.help ]]
[[ $STORAGE_DIR == /var/lib/saq-demo/* && -d $STORAGE_DIR ]]
[[ -L $ROOT/current ]]
install -d -o saq-demo -g saq-demo -m 750 "$HOME_DIR"
if [[ ! -d $REPO ]]; then
  runuser -u saq-demo -- git init --bare "$REPO"
  runuser -u saq-demo -- git --git-dir="$REPO" remote add origin "$REMOTE"
fi
[[ $(runuser -u saq-demo -- git --git-dir="$REPO" remote get-url origin) == "$REMOTE" ]]
timeout 120 runuser -u saq-demo -- env GIT_TERMINAL_PROMPT=0 git --git-dir="$REPO" fetch --depth=1 origin +refs/heads/main:refs/heads/main
sha=$(runuser -u saq-demo -- git --git-dir="$REPO" rev-parse refs/heads/main)
[[ $sha =~ ^[0-9a-f]{40}$ ]]
old=$(readlink -f "$ROOT/current")
if [[ $(revision "$old") == "$sha" ]]; then echo "Unchanged main $sha; no build or restart"; exit 0; fi
if [[ $command != retry && -f $STATE/failed-sha && $(cat "$STATE/failed-sha") == "$sha" ]]; then
  echo "Skipping failed main $sha; inspect journal, then use retry explicitly"
  exit 0
fi
# Bound disk usage before allocating dependencies.
available=$(df --output=avail -k "$ROOT")
available=${available##*$'\n'}
(( available >= 3 * 1024 * 1024 )) || { echo 'Less than 3 GiB free: refusing build' >&2; false; }
release=$ROOT/releases/git-$sha-$(date -u +%Y%m%dT%H%M%SZ)
install -d -o saq-demo -g saq-demo -m 755 "$release"
runuser -u saq-demo -- git --git-dir="$REPO" archive "$sha" | runuser -u saq-demo -- tar -x -C "$release"
[[ ! -e $release/.env ]]
printf '%s\n' "$sha" > "$release/REVISION"
smoke "$release" files
# Transient build service provides a deadline and resource ceiling, without stopping the public service.
systemd-run --quiet --wait --collect --unit=saq-demo-build --uid=saq-demo --gid=saq-demo \
  --property="WorkingDirectory=$release" --property=MemoryMax=1400M --property=MemorySwapMax=0 \
  --property=OOMPolicy=kill --property=CPUQuota=120% --property=Nice=10 \
  --property=IOWeight=10 --property=RuntimeMaxSec=1200 \
  /usr/bin/env -i HOME="$HOME_DIR" PATH="$PATH" NODE_ENV=production DEMO_MODE=true \
  NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=768 CIRCLE_NODE_TOTAL=2 \
  APP_ORIGIN="$APP_ORIGIN" ADMIN_ORIGIN="$ADMIN_ORIGIN" STORAGE_DIR="$STORAGE_DIR" \
  /bin/bash -ec 'npm ci --include=dev --no-audit --no-fund && npm run build -- --experimental-next-config-strip-types'
[[ -s $release/apps/web/.next/BUILD_ID ]]
# Do not take over another process or reuse an occupied preview port.
[[ -z $(ss -H -ltn 'sport = :18081') ]]
candidate=true
systemd-run --quiet --collect --unit=saq-demo-candidate --uid=saq-demo --gid=saq-demo \
  --property="WorkingDirectory=$release" --property=EnvironmentFile=/etc/saq-demo.env \
  --property=MemoryMax=768M --property=RuntimeMaxSec=180 --property=NoNewPrivileges=true \
  /usr/bin/env DEMO_MODE=true DATABASE_URL= REDIS_URL= \
  "$NODE" "$release/scripts/web.mjs" start --port 18081 --experimental-next-config-strip-types
ready 18081
smoke "$release" 18081
systemctl stop saq-demo-candidate.service
candidate=false
switched=true
link_release "$release" current
systemctl restart saq-demo.service
ready 18080
smoke "$release" 18080
link_release "$old" previous
rm -f "$STATE/failed-sha"
switched=false
# Remove only this updater's obsolete Git releases, never legacy archives or either rollback link.
for obsolete in "$ROOT"/releases/git-*; do
  [[ -d $obsolete && ! -L $obsolete ]] || continue
  [[ ${obsolete##*/} =~ ^git-[0-9a-f]{40}-[0-9]{8}T[0-9]{6}Z$ ]] || continue
  [[ $obsolete != "$(readlink -f "$ROOT/current")" && $obsolete != "$(readlink -f "$ROOT/previous")" ]] || continue
  rm -rf --one-file-system -- "$obsolete"
done
echo "Deployed main $sha build=$(cat "$release/apps/web/.next/BUILD_ID") previous=$old"
