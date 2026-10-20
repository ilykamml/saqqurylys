#!/bin/sh
set -eu

usage() {
    cat <<'EOF'
Usage: install-warp-search.sh [--activate] [--start-relay] [--install-warp-client]
       install-warp-search.sh --register-warp --accept-tos

Default: stage relay, TLS configuration and Compose fragment, SearXNG engine
fragment, systemd unit and collector service drop-in under
/var/lib/saq-warp-search/staged without touching live configuration or restarting services.

--activate             install relay/unit, TLS config and Compose fragment,
                       and collector drop-in; save secure pre-change copies
                       under /var/backups/saq-warp-search and reload systemd.
--start-relay          imply --activate and enable/start only warp-relay.service;
                       the host WARP service must already be active.
--install-warp-client  imply --activate; install cloudflare-warp via apt using
                       the host's configured APT sources if the CLI is missing.
--register-warp        explicitly register a new client and configure its
                       headless proxy mode on port 40000.
--accept-tos           required with --register-warp; explicitly accepts
                       Cloudflare's current Terms of Service.

The script never registers or accepts Terms of Service unless both
--register-warp and --accept-tos are supplied. It never edits SearXNG settings
or restarts SearXNG/collector. Follow infra/searxng/README.md for the official
APT repository setup, engine merge, Compose fragment, and maintenance window.
EOF
}

activate=0
start_relay=0
install_warp_client=0
register_warp=0
accept_tos=0
while [ "$#" -gt 0 ]; do
    case "$1" in
        --activate) activate=1 ;;
        --start-relay) activate=1; start_relay=1 ;;
        --install-warp-client) activate=1; install_warp_client=1 ;;
        --register-warp) activate=1; install_warp_client=1; register_warp=1 ;;
        --accept-tos) accept_tos=1 ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
    esac
    shift
done

if [ "$register_warp" -ne "$accept_tos" ]; then
    echo "A new registration requires both --register-warp and --accept-tos; --accept-tos alone is not accepted." >&2
    exit 2
fi
if [ "$install_warp_client" -eq 1 ] && [ "$start_relay" -eq 1 ] && [ "$register_warp" -eq 0 ]; then
    echo "Install the package and configure/connect the registered headless client before running --start-relay." >&2
    exit 2
fi
if [ "$start_relay" -eq 1 ] && [ "$register_warp" -eq 0 ] && ! systemctl is-active --quiet warp-svc.service; then
    echo "The existing registered headless WARP service must be active before starting the relay." >&2
    exit 1
fi
if [ "$(id -u)" -ne 0 ]; then
    echo "Run as root (for example: sudo $0)." >&2
    exit 1
fi

repo_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
stamp=$(date -u +%Y%m%dT%H%M%SZ)
stage_dir=/var/lib/saq-warp-search/staged

if [ "$activate" -eq 0 ]; then
    install -d -o root -g root -m 0700 "$stage_dir"
    install -o root -g root -m 0755 "$repo_dir/infra/searxng/warp-relay-bounded.py" "$stage_dir/warp-relay-bounded.py"
    install -o root -g root -m 0644 "$repo_dir/infra/searxng/warp-engines.yml" "$stage_dir/warp-engines.yml"
    install -o root -g root -m 0644 "$repo_dir/infra/searxng/docker-compose-loopback.patch" "$stage_dir/docker-compose-loopback.patch"
    install -o root -g root -m 0644 "$repo_dir/infra/searxng/openssl.cnf" "$stage_dir/openssl.cnf"
    install -o root -g root -m 0644 "$repo_dir/infra/searxng/docker-compose-openssl.fragment.yml" "$stage_dir/docker-compose-openssl.fragment.yml"
    install -o root -g root -m 0644 "$repo_dir/infra/systemd/warp-relay.service" "$stage_dir/warp-relay.service"
    install -o root -g root -m 0644 "$repo_dir/infra/systemd/saq-demo-collector-warp.conf" "$stage_dir/saq-demo-collector-warp.conf"
    echo "Staged files in $stage_dir; no live service or configuration changed."
    exit 0
fi

install -d -o root -g root -m 0700 /var/backups/saq-warp-search
backup_dir=$(mktemp -d "/var/backups/saq-warp-search/$stamp.XXXXXX")
manifest="$backup_dir/manifest.txt"
: > "$manifest"
chmod 0600 "$manifest"

backup_one() {
    src=$1
    dest=$2
    name=$3
    mode=$4
    if [ -e "$dest" ]; then
        backup_file="$backup_dir/$name/$(basename "$dest")"
        old_mode=$(stat -c '%a' "$dest")
        old_uid=$(stat -c '%u' "$dest")
        old_gid=$(stat -c '%g' "$dest")
        install -d -o root -g root -m 0700 "$backup_dir/$name"
        cp -a "$dest" "$backup_file"
        chmod 0600 "$backup_file"
        printf 'saved %s -> %s mode=%s uid=%s gid=%s\n' \
            "$dest" "$backup_file" "$old_mode" "$old_uid" "$old_gid" >> "$manifest"
    else
        printf 'absent %s\n' "$dest" >> "$manifest"
    fi
    install -D -o root -g root -m "$mode" "$src" "$dest"
}

backup_one "$repo_dir/infra/searxng/warp-relay-bounded.py" \
    /usr/local/libexec/warp-relay-bounded.py relay 0755
backup_one "$repo_dir/infra/systemd/warp-relay.service" \
    /etc/systemd/system/warp-relay.service relay-unit 0644
backup_one "$repo_dir/infra/searxng/openssl.cnf" \
    /etc/saq-warp-search/openssl.cnf openssl-config 0644
backup_one "$repo_dir/infra/searxng/docker-compose-openssl.fragment.yml" \
    /etc/saq-warp-search/docker-compose-openssl.fragment.yml compose-tls-fragment 0644
backup_one "$repo_dir/infra/systemd/saq-demo-collector-warp.conf" \
    /etc/systemd/system/saq-demo-collector.service.d/warp.conf collector-dropin 0644

install -d -o root -g root -m 0700 "$stage_dir"
install -D -o root -g root -m 0644 "$repo_dir/infra/searxng/warp-engines.yml" \
    "$stage_dir/warp-engines.yml"
install -D -o root -g root -m 0644 "$repo_dir/infra/searxng/docker-compose-loopback.patch" \
    "$stage_dir/docker-compose-loopback.patch"
install -D -o root -g root -m 0644 "$repo_dir/infra/searxng/openssl.cnf" \
    "$stage_dir/openssl.cnf"
install -D -o root -g root -m 0644 "$repo_dir/infra/searxng/docker-compose-openssl.fragment.yml" \
    "$stage_dir/docker-compose-openssl.fragment.yml"
printf 'staged %s\n' "$stage_dir/warp-engines.yml" >> "$manifest"
printf 'staged %s\n' "$stage_dir/docker-compose-loopback.patch" >> "$manifest"
printf 'staged %s\n' "$stage_dir/openssl.cnf" >> "$manifest"
printf 'staged %s\n' "$stage_dir/docker-compose-openssl.fragment.yml" >> "$manifest"

if [ "$install_warp_client" -eq 1 ] && ! command -v warp-cli >/dev/null 2>&1; then
    if ! command -v apt-get >/dev/null 2>&1; then
        echo "warp-cli is missing and apt-get is unavailable; install cloudflare-warp through the host's package mechanism." >&2
        exit 1
    fi
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y cloudflare-warp
fi

if [ "$register_warp" -eq 1 ]; then
    old_warp_enabled=$(systemctl is-enabled warp-svc.service 2>/dev/null || printf 'unknown')
    old_warp_active=$(systemctl is-active warp-svc.service 2>/dev/null || printf 'inactive')
    printf 'warp-svc enabled=%s active=%s\n' "$old_warp_enabled" "$old_warp_active" \
        > "$backup_dir/warp-service-state.before.txt"
    chmod 0600 "$backup_dir/warp-service-state.before.txt"
    systemctl enable --now warp-svc.service
    warp-cli --accept-tos settings list > "$backup_dir/warp-settings.before.txt" 2>&1
    chmod 0600 "$backup_dir/warp-settings.before.txt"
    printf 'saved WARP client settings and warp-svc state before new registration\n' >> "$manifest"
    warp-cli --accept-tos registration new
    warp-cli --accept-tos mode proxy
    warp-cli --accept-tos proxy port 40000
    warp-cli --accept-tos connect
fi

systemctl daemon-reload
echo "Installed relay, TLS config/Compose fragment, and collector drop-in; SearXNG settings were not changed."
if [ "$register_warp" -eq 1 ]; then
    echo "A new WARP registration was created with explicit consent; prior client settings/service state are backed up in $backup_dir."
fi
echo "Pre-change copies/manifest: $backup_dir (directory mode 0700; backup files mode 0600)."
echo "SearXNG and collector were not restarted. Review the README and complete the approved checkpoint before applying settings or restarting services."

if [ "$start_relay" -eq 1 ]; then
    if ! command -v warp-cli >/dev/null 2>&1 || ! systemctl is-active --quiet warp-svc.service; then
        echo "The headless WARP client must be installed and active before starting the relay." >&2
        exit 1
    fi
    systemctl enable --now warp-relay.service
fi
