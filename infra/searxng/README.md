# SearXNG WARP reserve path

This package adds an explicitly selected WARP-backed Bing engine to the existing SearXNG instance. Ordinary searches remain direct: do not set `outgoing.proxies`. The WARP engine is `disabled: true` so it is excluded from default/category searches; `/search?engines=bing-warp` selects it explicitly. SearXNG's installed parser accepts this explicit selection even when the engine is disabled by default.

## Prerequisites and network scope

- Reuse the host's already-installed and registered Cloudflare WARP client. For a new Debian/Ubuntu host, first add Cloudflare's official APT repository as documented below; `--install-warp-client` then installs `cloudflare-warp` from that configured repository. On an unregistered machine only, register with `sudo scripts/install-warp-search.sh --register-warp --accept-tos`; both flags explicitly authorize registration and Terms of Service.
- The relay's bind and allowed-client IPv4 addresses are configured per host with root-owned `/etc/saq-warp-search/relay.env` (`WARP_RELAY_LISTEN_HOST` and `WARP_RELAY_ALLOWED_CLIENT`). Values must be RFC1918 IPv4 addresses; public, loopback, wildcard, and malformed values are rejected. Choose an unused dedicated Docker bridge after checking existing networks/routes; never reuse another project's bridge.
- Keep SearXNG's API bound only to `127.0.0.1:8085` on the host. Do not use host networking or bind the relay to `0.0.0.0`. The relay accepts only the selected SearXNG container IP and forwards to the host's loopback WARP proxy; it does not change host routes or DNS.

For this Fin deployment, `172.18.0.0/16` is used by `nginx_default` and `172.30.0.0/29` by QCD. The dedicated SearXNG bridge is `172.28.0.0/29`, gateway `172.28.0.1`, container `172.28.0.2`; recheck availability before using these values on another host.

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

- `warp-relay-bounded.py` and `../systemd/warp-relay.service` implement the resource-bounded host bridge. `relay.env` is optional with the 172.18 defaults and required when selecting another dedicated bridge.
- `warp-engines.yml` contains optional `bing-warp`, `google-warp`, and `duckduckgo-warp` entries to merge into SearXNG's existing `engines:` list; it is not a replacement for settings. They use the non-default `reserve` category and are reached only when a caller explicitly requests the alias. Each has its own engine instance and only that instance uses the WARP relay; ordinary engines remain direct. The proxy URL uses the 172.18 default; on Fin, use the bridge host gateway `172.28.0.1`.

```yaml
- name: bing-warp
  engine: bing
  shortcut: bw
  timeout: 5.0
  categories: reserve
  disabled: false
  proxies:
    'all://':
      - http://172.28.0.1:40001

- name: google-warp
  engine: google
  shortcut: gw
  timeout: 5.0
  categories: reserve
  disabled: false
  proxies:
    'all://':
      - http://172.28.0.1:40001

- name: duckduckgo-warp
  engine: duckduckgo
  shortcut: dgw
  timeout: 5.0
  categories: reserve
  disabled: false
  proxies:
    'all://':
      - http://172.28.0.1:40001

- `../systemd/saq-demo-collector-warp.conf` is an optional root-owned collector drop-in setting `SEARXNG_URL=http://127.0.0.1:8085` and `SEARXNG_WARP_ENGINES=google-warp,duckduckgo-warp,bing-warp`. Keep any existing `SEARXNG_URL` unchanged if it already points to the intended local service. Normal direct calls omit the `engines` query parameter; the reserve call explicitly passes configured aliases only after direct search fails or returns no useful results.

`infra/searxng/openssl.cnf` is the OpenSSL configuration used by the SearXNG container: it limits supported groups to `prime256v1:X25519`. It does not turn off TLS certificate verification. `docker-compose-openssl.fragment.yml` mounts that file read-only and sets `OPENSSL_CONF` only inside SearXNG. The installer stages both files by default. After the checkpoint, `sudo scripts/install-warp-search.sh --activate` installs them under `/etc/saq-warp-search/`, installs the relay and collector drop-in, saves prior host files in its mode-0700 backup directory with mode-0600 copies, and reloads systemd. It does not restart SearXNG or the collector or start the relay.

For a new instance, `docker-compose.saq.yml` binds the API only to `127.0.0.1:8085`, uses the dedicated bridge, and limits the container to 512 MiB, 1 CPU, and 128 tasks. The verified official Fin image is `docker.io/searxng/searxng:2026.10.19-81371861f@sha256:5ed0323b5f5f8701264ef65e239a2bd83cb57098f2b971fa30bf79c06eeae271`. Store the image reference, network name, and container IP in root-owned mode-0600 `/etc/saq-warp-search/searxng.compose.env`:

```sh
SEARXNG_IMAGE=docker.io/searxng/searxng:2026.10.19-81371861f@sha256:5ed0323b5f5f8701264ef65e239a2bd83cb57098f2b971fa30bf79c06eeae271
SEARXNG_NETWORK=saq-search
SEARXNG_CONTAINER_IP=172.28.0.2
```

Put only `SEARXNG_SECRET` in root-owned mode-0600 `/etc/saq-warp-search/searxng.env`.

Install the reviewed Compose file as `/etc/saq-warp-search/docker-compose.saq.yml`. Its settings file at `/etc/saq-warp-search/searxng/settings.yml` should preserve defaults while enabling JSON and adding the explicitly disabled reserve engine:

```yaml
use_default_settings: true
search:
  formats:
    - html
    - json
engines:
  - name: bing-warp
    engine: bing
    shortcut: bw
    timeout: 5.0
    disabled: true
    proxies:
      'all://':
        - http://172.28.0.1:40001
```

Create root-owned mode-0700 `/etc/saq-warp-search/searxng/` and `/var/lib/saq-searxng/`; keep `SEARXNG_SECRET` out of settings and source control. Google and DuckDuckGo remain direct; do not set `outgoing.proxies`.

Create the bridge only after confirming the CIDR is unused. Example for the verified Fin network:

```sh
sudo docker network create --driver bridge --subnet 172.28.0.0/29 --gateway 172.28.0.1 saq-search
sudo docker compose --env-file /etc/saq-warp-search/searxng.compose.env -f /etc/saq-warp-search/docker-compose.saq.yml -f /etc/saq-warp-search/docker-compose-openssl.fragment.yml up -d
```

Configure `/etc/saq-warp-search/relay.env` with `WARP_RELAY_LISTEN_HOST=172.28.0.1` and `WARP_RELAY_ALLOWED_CLIENT=172.28.0.2` (root-owned, mode 0600). Start the relay only after confirming `warp-svc.service` is active. Verify actual `google` and `duckduckgo` engine queries separately; `bing-warp` success is not evidence for direct engines. Do not restart the collector until the approved release cutover.

For an existing SearXNG instance, back up its Compose file and settings before applying the loopback patch. Keep its API at `127.0.0.1:8085` and JSON enabled. Restart SearXNG only in the approved window.

## Rollback

Before changing live `settings.yml` or `docker-compose.yml`, make root-owned mode-0600 exact backups as described above. To roll back the search configuration, restore the settings backup; keep the localhost port mapping unless explicitly restoring a prior exposure. To roll back host assets, use the installer's printed backup directory and `manifest.txt`: disable/stop the relay first; for each `saved DEST -> BACKUP mode=MODE uid=UID gid=GID` entry, restore with `sudo install -o UID -g GID -m MODE BACKUP DEST`; remove destinations marked `absent`; `staged` entries were not installed and require no action. Then run `sudo systemctl daemon-reload`. Restart the collector or SearXNG only in an approved window. The installer leaves an existing WARP registration/settings unchanged; `--register-warp --accept-tos` deliberately creates a new registration and configures proxy mode/port, so never use that mode for an existing client.
