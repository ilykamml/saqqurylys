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
command=${1:-update}
if [[ $command != status ]]; then
  install -d -m 755 "$STATE"
  exec 9>"$STATE/update.lock"
  flock -n 9 || { echo 'Another demo update holds the lock' >&2; exit 75; }
fi
sha=
old=
switched=false
candidate=false
revision() { if [[ -f $1/REVISION ]]; then cat "$1/REVISION"; else echo archive; fi; }
link_release() { ln -sfn "$1" "$ROOT/$2.new"; mv -Tf "$ROOT/$2.new" "$ROOT/$2"; }
smoke() { runuser -u saq-demo -- /usr/bin/env "PLAYWRIGHT_BROWSERS_PATH=$1/.eve/browsers" "$NODE" "$SMOKE" "$1" "$2"; }
runtime_units=(saq-demo.service saq-demo-collector.service saq-demo-analysis.service saq-demo-analysis-eve.service)
stack_preflight() {
  local release=$1
  smoke "$release" auth
  systemd-run --quiet --wait --collect --unit=saq-demo-extractor-check --uid=saq-demo --gid=saq-demo \
    --property="WorkingDirectory=$release" --property=EnvironmentFile=/etc/saq-demo.env \
    --property=RuntimeMaxSec=30 --property=NoNewPrivileges=true \
    /usr/bin/env DEMO_MODE=true "$NODE" "$SMOKE" "$release" extractor
  for executable in /usr/bin/pdfinfo /usr/bin/pdftoppm /usr/bin/tesseract; do
    [[ -x $executable ]] || { echo "Install required document/OCR dependency $executable before deployment" >&2; return 1; }
  done
  systemd-run --quiet --wait --collect --unit=saq-demo-stack-check --uid=saq-demo --gid=saq-demo \
    --property="WorkingDirectory=$release" --property=EnvironmentFile=/etc/saq-demo.env \
    --property=RuntimeMaxSec=60 --property=NoNewPrivileges=true \
    /usr/bin/env DEMO_MODE=true SAQ_WAIT_FOR=database,redis "$NODE" --import tsx \
    scripts/wait-for-services.ts --check
  systemd-run --quiet --wait --collect --expand-environment=no --unit=saq-demo-model-config-check --uid=saq-demo --gid=saq-demo \
    --property="WorkingDirectory=$release" --property=EnvironmentFile=/etc/saq-demo.env \
    --property=RuntimeMaxSec=60 --property=NoNewPrivileges=true \
    /usr/bin/env DEMO_MODE=true "$NODE" --import tsx --input-type=module -e \
    'const {getAnalysisConfiguration}=await import("./apps/analysis/src/config.ts"); const config=await getAnalysisConfiguration(); if(config.missing.length)throw new Error(`Model configuration missing: ${config.missing.join("; ")}`); let response; try { response=await fetch(`${config.baseUrl.replace(/\/$/, "")}/models`,{headers:{authorization:`Bearer ${config.apiKey}`},signal:AbortSignal.timeout(8000),redirect:"error"}); } catch { throw new Error("Model endpoint unreachable from candidate: check server ANALYSIS_BASE_URL and provider service"); } if([401,403].includes(response.status))throw new Error("Model authorization required: configure a valid server API key and authorized provider account"); if(!response.ok)throw new Error(`Model catalogue returned HTTP ${response.status}`); const body=await response.json(); if(!Array.isArray(body.data)||!body.data.some(entry=>entry.id===config.model))throw new Error(`Provider account does not publish required model ${config.model}; no fallback is allowed`);'
}
start_runtime() {
  systemctl restart saq-demo-analysis-eve.service
  systemctl restart saq-demo-analysis.service saq-demo-collector.service saq-demo.service
  systemctl is-active --quiet "${runtime_units[@]}"
  systemd-run --quiet --wait --collect --unit=saq-demo-runtime-check --uid=saq-demo --gid=saq-demo \
    --property="WorkingDirectory=$ROOT/current" --property=EnvironmentFile=/etc/saq-demo.env \
    --property=RuntimeMaxSec=150 --property=NoNewPrivileges=true \
    /usr/bin/env DEMO_MODE=true SAQ_WAIT_FOR=database,redis,analysis "$NODE" --import tsx scripts/wait-for-services.ts
}
ready() {
  local port=$1
  for ((i=0; i<30; i++)); do
    if curl --silent --fail --max-time 2 -H 'Host: ozek.saqurylys.help' "http://127.0.0.1:$port/login" -o /dev/null; then return 0; fi
    sleep 1
  done
  return 1
}
check_candidate() {
  local release=$1
  [[ -s $release/apps/web/.next/BUILD_ID && ! -e $release/.env ]]
  # Do not take over another process or reuse an occupied preview port.
  [[ -z $(ss -H -ltn 'sport = :18081') ]]
  stack_preflight "$release"
  candidate=true
  systemd-run --quiet --collect --unit=saq-demo-candidate --uid=saq-demo --gid=saq-demo \
    --property="WorkingDirectory=$release" --property=EnvironmentFile=/etc/saq-demo.env \
    --property="Environment=PLAYWRIGHT_BROWSERS_PATH=$release/.eve/browsers" \
    --property=MemoryMax=768M --property=RuntimeMaxSec=180 --property=NoNewPrivileges=true \
    /usr/bin/env DEMO_MODE=true \
    "$NODE" "$release/scripts/web.mjs" start --port 18081 --experimental-next-config-strip-types
  ready 18081
  smoke "$release" 18081
  systemctl stop saq-demo-candidate.service
  candidate=false
}
install_runtime_integration() {
  local release=$1 dropin=/etc/systemd/system/saq-demo.service.d
  local sudoers_stage
  install -d -o root -g root -m 0755 /usr/local/lib/saq-demo "$dropin" /etc/sudoers.d
  install -o root -g root -m 0755 "$release/scripts/deploy-demo.sh" /usr/local/sbin/saq-demo-deploy.new
  bash -n /usr/local/sbin/saq-demo-deploy.new
  install -o root -g root -m 0644 "$release/scripts/deploy-demo-smoke.mjs" /usr/local/lib/saq-demo/deploy-demo-smoke.mjs.new
  install -o root -g root -m 0644 "$release/infra/systemd/saq-demo-git.conf" "$dropin/git.conf.new"
  sudoers_stage=$(mktemp /run/saq-demo-web-update.XXXXXX)
  install -o root -g root -m 0440 "$release/infra/sudoers/saq-demo-web-update" "$sudoers_stage"
  visudo -cf "$sudoers_stage"
  install -o root -g root -m 0440 "$sudoers_stage" /etc/sudoers.d/saq-demo-web-update
  visudo -c
  mv -f /usr/local/sbin/saq-demo-deploy.new /usr/local/sbin/saq-demo-deploy
  mv -f /usr/local/lib/saq-demo/deploy-demo-smoke.mjs.new /usr/local/lib/saq-demo/deploy-demo-smoke.mjs
  mv -f "$dropin/git.conf.new" "$dropin/git.conf"
  rm -f "$sudoers_stage"
  systemctl daemon-reload
}
ensure_pdf_signing_identity() {
  local release=$1 signing_key=$STORAGE_DIR/private/pdf-signing/service-key.pem
  local certificate=$STORAGE_DIR/private/pdf-signing/service-cert.pem stamp_key=$STORAGE_DIR/private/report-stamp-hmac.key
  if [[ -e $signing_key || -e $certificate || -e $stamp_key ]]; then
    [[ -f $signing_key && ! -L $signing_key && -s $signing_key &&
       -f $certificate && ! -L $certificate && -s $certificate &&
       -f $stamp_key && ! -L $stamp_key && -s $stamp_key ]] || {
      echo 'Persistent PDF signing identity is incomplete; refusing to rotate or replace existing files' >&2
      return 1
    }
  else
    runuser -u saq-demo -- /usr/bin/env "STORAGE_DIR=$STORAGE_DIR" /bin/sh "$release/scripts/setup-pdf-signing-certificate.sh"
  fi
}
cleanup() { if $candidate; then systemctl stop saq-demo-candidate.service || true; fi; }
failed() {
  local result=$?
  trap - ERR INT TERM
  cleanup
  if $switched; then
    echo 'Activation failed; stopping demo instead of restoring an unverified, possibly public release' >&2
    systemctl stop "${runtime_units[@]}" || echo 'CRITICAL: could not stop the failed demo runtime' >&2
  fi
  if [[ -n $sha ]]; then printf '%s\n' "$sha" > "$STATE/failed-sha"; fi
  echo "Demo deployment failed (status $result); main=${sha:-unknown}; active=$(readlink -f "$ROOT/current")" >&2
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
    systemctl show saq-demo-update.service --property=ActiveState --property=SubState --property=Result --property=ExecMainStatus --property=ExecMainStartTimestamp --property=ExecMainExitTimestamp --no-pager
    exit 0 ;;
  update|retry|rollback|activate-built|check) ;;
  *) echo 'Usage: saq-demo-deploy [update|retry|status|check|rollback|activate-built RELEASE]' >&2; exit 2 ;;
esac
# Root-controlled live-demo isolation: dedicated SQL/Redis and external storage, never a development .env.
set -a
source /etc/saq-demo.env
set +a
[[ ${DEMO_MODE:-} == true && -n ${DATABASE_URL:-} && -n ${REDIS_URL:-} ]] || {
  echo 'Configure DEMO_MODE=true, dedicated demo DATABASE_URL and REDIS_URL in /etc/saq-demo.env; offline JSON mode is not supported' >&2
  false
}
if [[ $command == check ]]; then
  trap - ERR INT TERM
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
  installed=$(revision "$old")
  printf 'installed_sha=%s\nmain_sha=%s\nchanged=%s\n' "$installed" "$sha" "$([[ $installed == "$sha" ]] && echo false || echo true)"
  exit 0
fi
if [[ -z ${ANALYSIS_API_KEY:-} ]]; then
  [[ ${ANALYSIS_API_KEY_FILE:-} == /* && -s ${ANALYSIS_API_KEY_FILE:-} ]] || {
    echo 'Model prerequisite: configure an existing absolute ANALYSIS_API_KEY_FILE outside releases in /etc/saq-demo.env (or a server ANALYSIS_API_KEY); never copy a local key into a release' >&2
    false
  }
  model_key=$(realpath -e "$ANALYSIS_API_KEY_FILE")
  [[ $model_key != "$ROOT"/releases/* ]] || {
    echo 'Model prerequisite: ANALYSIS_API_KEY_FILE must persist outside replaceable releases' >&2
    false
  }
  runuser -u saq-demo -- test -r "$model_key" || {
    echo 'Model prerequisite: existing server model client key must be readable by saq-demo' >&2
    false
  }
fi
for unit in "${runtime_units[@]}"; do
  [[ $(systemctl show --property=LoadState --value "$unit") == loaded ]] || {
    echo "Install the normal demo runtime unit $unit before deployment (infra/systemd templates)" >&2
    false
  }
done
[[ $APP_ORIGIN == https://saqurylys.help && $ADMIN_ORIGIN == https://ozek.saqurylys.help ]]
[[ $STORAGE_DIR == /var/lib/saq-demo/* && -d $STORAGE_DIR ]]
runuser -u saq-demo -- test -w "$STORAGE_DIR" || {
  echo 'Dedicated demo STORAGE_DIR must already be writable by saq-demo; deployment does not provision storage' >&2
  false
}
[[ -L $ROOT/current ]]
# Stat-only preflight: deployment never initializes a store or manufactures an account.
[[ ${INTERNAL_DB_PATH:-} == /var/lib/saq-demo/* && -s ${INTERNAL_DB_PATH:-} && ! -L ${INTERNAL_DB_PATH:-} ]] || {
  echo 'Initialize the persistent internal auth store explicitly before deployment; see README' >&2
  false
}
auth_db=$(realpath -e "$INTERNAL_DB_PATH")
[[ $auth_db == /var/lib/saq-demo/* ]]
[[ $(stat -c '%U:%a' "$auth_db") == saq-demo:600 && -f $auth_db ]]
[[ $(stat -c '%U:%a' "$(dirname "$auth_db")") == saq-demo:700 ]]
if [[ $command == rollback ]]; then
  old=$(readlink -f "$ROOT/current")
  target=$(readlink -f "$ROOT/previous")
  [[ -d $target && $target != "$old" ]]
  smoke "$target" files
  check_candidate "$target"
  sha=$(revision "$old")
  switched=true
  systemctl stop "${runtime_units[@]}"
  link_release "$target" current
  start_runtime
  ready 18080
  smoke "$target" 18080
  link_release "$old" previous
  printf '%s\n' "$sha" > "$STATE/failed-sha"
  switched=false
  echo "Rolled back to private-smoke-proven $target; rejected SHA will not auto-redeploy"
  exit 0
fi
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
if [[ $command == activate-built ]]; then
  release=$(realpath -e "${2:?activate-built requires an existing Git release}")
  [[ -d $release && ${release%/*} == "$ROOT/releases" && $release == "$ROOT/releases/git-$sha-"* ]]
  [[ $(revision "$release") == "$sha" && $release != "$old" ]]
else
  if [[ $command != retry && $(revision "$old") == "$sha" ]]; then echo "Unchanged main $sha; no build or restart"; exit 0; fi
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
  smoke "$release" auth
  # Transient build service provides a deadline and resource ceiling, without stopping the public service.
  # Use the required host Node 24; skip only the duplicate npm-packaged Node bootstrap.
  systemd-run --quiet --wait --collect --unit=saq-demo-build --uid=saq-demo --gid=saq-demo \
    --property="WorkingDirectory=$release" --property=MemoryMax=1900M --property=MemorySwapMax=0 \
    --property=OOMPolicy=kill --property=CPUQuota=120% --property=Nice=10 \
    --property=IOWeight=10 --property=RuntimeMaxSec=1200 \
    /usr/bin/env -i HOME="$HOME_DIR" PATH="$PATH" NODE_ENV=production DEMO_MODE=true \
    NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=1024 CIRCLE_NODE_TOTAL=2 \
    APP_ORIGIN="$APP_ORIGIN" ADMIN_ORIGIN="$ADMIN_ORIGIN" STORAGE_DIR="$STORAGE_DIR" \
    DATABASE_URL="$DATABASE_URL" REDIS_URL="$REDIS_URL" \
    INTERNAL_DB_PATH="$INTERNAL_DB_PATH" \
    /bin/bash -ec '[[ $(node --version) == v24.* ]] || { echo "Deployment requires existing Node 24" >&2; exit 1; }; python3 -m venv .eve/html-venv && .eve/html-venv/bin/python -m pip install --no-cache-dir -r packages/connectors/requirements.txt && .eve/html-venv/bin/python -m pip check && python3 -m venv .eve/images-venv && .eve/images-venv/bin/python -m pip install --no-cache-dir -r packages/images/requirements.txt && .eve/images-venv/bin/python -m pip check && python3 -m venv .eve/pdf-signature-venv && .eve/pdf-signature-venv/bin/python -m pip install --no-cache-dir -r packages/pdf-signature/requirements.txt && .eve/pdf-signature-venv/bin/python -m pip check && npm pkg set allowScripts.node=false --json && npm ci --include=dev --no-audit --no-fund && PLAYWRIGHT_BROWSERS_PATH="$PWD/.eve/browsers" npm exec -- playwright install chromium && npm run analysis:eve -- build && npm run build -- --experimental-next-config-strip-types'
fi
systemd-run --quiet --wait --collect --unit=saq-demo-playwright-deps \
  --property="WorkingDirectory=$release" --property=RuntimeMaxSec=600 \
  "$NODE" "$release/node_modules/playwright/cli.js" install-deps chromium
ensure_pdf_signing_identity "$release"
check_candidate "$release"
install_runtime_integration "$release"
switched=true
systemctl stop "${runtime_units[@]}"
link_release "$release" current
start_runtime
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
