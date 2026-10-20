# SearXNG WARP reserve path

This package adds an explicitly selected WARP-backed Bing engine to the existing SearXNG instance. Ordinary searches remain direct: do not set `outgoing.proxies`. The WARP engine is `disabled: true` so it is excluded from default/category searches; `/search?engines=bing-warp` selects it explicitly. SearXNG's installed parser accepts this explicit selection even when the engine is disabled by default.

## Prerequisites and network scope

- Reuse the host's already-installed and registered Cloudflare WARP client. For a new Debian/Ubuntu host, first add Cloudflare's official APT repository as documented below; `--install-warp-client` then installs `cloudflare-warp` from that configured repository. On a new machine only, register with `sudo scripts/install-warp-search.sh --register-warp --accept-tos`; both flags explicitly authorize the new registration and Terms of Service.
- The existing SearXNG container must use `172.18.0.2` on the `172.18.0.0/16` Docker bridge, whose host gateway is `172.18.0.1`. The relay binds only `172.18.0.1:40001`, accepts only `172.18.0.2`, and forwards to the host's loopback WARP proxy. It is not a LAN/public proxy and does not change host routes or DNS.
- Keep SearXNG's API bound to its existing local address/port (`127.0.0.1:8085` on the host). Do not use host networking or bind this relay to `0.0.0.0`.

### New Debian/Ubuntu host: Cloudflare's official APT repository

These are Cloudflare's package-repository instructions, not a downloaded installer script. Use only a Debian/Ubuntu codename listed as supported on [Cloudflare's WARP package page](https://pkg.cloudflareclient.com/). The current signing key must be refreshed if it was installed before 2025-09-12.

```sh
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg
sudo install -d -m 0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg \
  | sudo gpg --dearmor --yes --output /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
. /etc/os-release
printf 'deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ %s main\n' "$VERSION_CODENAME" \
  | sudo tee /etc/apt/sources.list.d/cloudflare-client.list
sudo apt-get update
sudo apt-get install -y cloudflare-warp
```

For an unregistered host, explicitly register and configure the headless proxy only after installing the repository package: `sudo scripts/install-warp-search.sh --register-warp --accept-tos`. Do not run this on an existing registration.

Headless client commands (for an already registered client; pass `--accept-tos` explicitly if the installed CLI requests it):

Before changing an existing client's mode or proxy port, save `warp-cli --accept-tos settings list` and its prior systemd active/enabled state in a root-owned mode-0600 backup; restore those previous settings manually if rolling back. The `--register-warp --accept-tos` path stores this pre-change snapshot with its installer backup.


```sh
sudo systemctl enable --now warp-svc.service
sudo warp-cli --accept-tos mode proxy
sudo warp-cli --accept-tos proxy port 40000
sudo warp-cli --accept-tos connect
```

Do not use the registration command for an existing registration. The installer's `--register-warp --accept-tos` mode is only for an unregistered new machine; for an existing client, use the headless commands above.

## Package files and installation

- `warp-relay-bounded.py` and `../systemd/warp-relay.service` implement the resource-bounded host bridge.
- `warp-engines.yml` is a single engine-entry fragment to merge into the existing `engines:` list in the SearXNG `settings.yml`; it is not a replacement for the instance's settings file. Preserve existing engine entries and secrets. The exact entry is:

```yaml
- name: bing-warp
  engine: bing
  shortcut: bw
  timeout: 5.0
  disabled: true
  proxies:
    'all://':
      - http://172.18.0.1:40001
```

- `../systemd/saq-demo-collector-warp.conf` is an optional collector service drop-in that sets `SEARXNG_WARP_ENGINES=bing-warp`. If multiple aliases are intentionally configured, the variable is a comma-separated list of their exact SearXNG engine names. Keep the existing `SEARXNG_URL` unchanged. Normal direct calls omit the `engines` query parameter; the reserve call passes `engines=bing-warp`.

`infra/searxng/openssl.cnf` is the OpenSSL configuration used by the working SearXNG container: it limits supported groups to `prime256v1:X25519`. It does not turn off TLS certificate verification. `docker-compose-openssl.fragment.yml` mounts that file read-only and sets `OPENSSL_CONF` only in the SearXNG container; it does not alter host OpenSSL settings. The installer stages both files by default. After the checkpoint, `sudo scripts/install-warp-search.sh --activate` installs them under `/etc/saq-warp-search/`, installs the relay and collector drop-in, saves prior host files in its mode-0700 backup directory with mode-0600 copies, and reloads systemd. It does not restart SearXNG or the collector or start the relay.

After the collection checkpoint, back up the host Compose file and apply the loopback patch. The example below uses this host's `/home/ilya/searxng`; set `COMPOSE_DIR` to the directory containing `docker-compose.yml` on another host. Run it from the repository root:

```sh
COMPOSE_DIR=/home/ilya/searxng
COMPOSE_FILE="$COMPOSE_DIR/docker-compose.yml"
backup_dir="/var/backups/saq-warp-search/manual/$(date -u +%Y%m%dT%H%M%SZ)"
sudo install -d -o root -g root -m 0700 "$backup_dir"
sudo install -o root -g root -m 0600 "$COMPOSE_FILE" "$backup_dir/docker-compose.yml"
sudo patch --dry-run -p0 -d "$COMPOSE_DIR" < infra/searxng/docker-compose-loopback.patch
sudo patch -p0 -d "$COMPOSE_DIR" < infra/searxng/docker-compose-loopback.patch
```

The patch changes `"8085:8080"` to `"127.0.0.1:8085:8080"` and leaves container IP `172.18.0.2` unchanged. After the approved restart window, use the existing Compose file plus the installed TLS fragment: `docker compose -f /home/ilya/searxng/docker-compose.yml -f /etc/saq-warp-search/docker-compose-openssl.fragment.yml up -d` (replace the Compose path on another host). Start the relay only after confirming the registered WARP service is active, with `sudo systemctl enable --now warp-relay.service`. Restart the collector only after its environment drop-in is installed and the checkpoint has cleared. Keep SearXNG JSON format enabled.

## Rollback

Before changing live `settings.yml` or `docker-compose.yml`, make root-owned mode-0600 exact backups as described above. To roll back the search configuration, restore the settings backup; keep the localhost port mapping unless explicitly restoring a prior exposure. To roll back host assets, use the installer's printed backup directory and `manifest.txt`: disable/stop the relay first; for each `saved DEST -> BACKUP mode=MODE uid=UID gid=GID` entry, restore with `sudo install -o UID -g GID -m MODE BACKUP DEST`; remove destinations marked `absent`; `staged` entries were not installed and require no action. Then run `sudo systemctl daemon-reload`. Restart the collector or SearXNG only in an approved window. The installer leaves an existing WARP registration/settings unchanged; `--register-warp --accept-tos` deliberately creates a new registration and configures proxy mode/port, so never use that mode for an existing client.
