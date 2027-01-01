# Deployment: relay server and web console

[← Back to README](../README.md)

## Relay server

The server listens on **UDP 7383**. On first start it generates a self-signed certificate in the `data/` directory next to `docker-compose.yml`. **Keep that directory**: clients recognise the server by the certificate's fingerprint, and it holds the SQLite database with the hosts' fixed control codes (`rete.db`, plus its `-wal` / `-shm` files while the server runs). Every host that keeps its code (the desktop client with its `config.toml`, Android) gets the same code back from it, however long it has been offline.

The server uses the single `rete.db` filename in `data/` (with its `-wal` / `-shm` sidecars while running). `RETE_DB` overrides the path; there is no legacy filename alias or fallback. Back up `data/` before upgrading; see [Migration helper](../server/DB_MIGRATION.md) for explicit path migration, conflict remediation and rollback.

Upgrade the clients, web console service and relay together. All use signaling v10 and send video on one QUIC stream per frame. [Frame streams and reference invalidation](architecture.md#frame-streams-and-reference-invalidation)

**Dual-stack candidates**: the relay now listens on both IPv4 and IPv6 by default. Check firewall rules for both, or set `RETE_LISTEN=0.0.0.0:7383` for IPv4 only. To discover both public mappings, configure clients with a relay hostname that has A and AAAA records. UDP on both families must reach the same relay with the same certificate. Check that Docker networking or UDP proxies preserve source IPs and ports; publishing a port alone may not preserve IPv6 sources. With an IP literal, a single-stack network or an unreachable second family, clients keep the original mapping and local interface candidates. No third-party STUN service is contacted.

### 제한망 연결 진단

- 관리 콘솔 HTTPS와 Rete 중계 UDP는 별도 연결입니다. 콘솔 접속에 성공해도 클라이언트가 중계에 연결되는지는 별도로 확인해야 합니다.
- DNS 조회 실패 시 설정한 중계 주소와 포트, 클라이언트가 사용하는 DNS의 A/AAAA 레코드를 확인하세요.
- UDP/QUIC 연결 시간 초과는 연결 기한이 지났다는 의미입니다. 방화벽 차단 여부를 판단하려면 중계 가동 상태, 클라이언트의 UDP 송신 정책, 서버의 UDP 수신 방화벽, NAT 및 컨테이너 포트 매핑을 확인하세요. 기타 연결 오류는 표시된 오류 세부 정보와 중계 주소를 확인하세요.
- 인증서 지문 불일치 또는 QUIC/TLS 오류가 발생하면 중계 관리자에게 신뢰할 수 있는 경로로 인증서 변경 여부와 지문을 확인하세요. TLS 오류가 지속되면 양쪽 Rete 버전도 확인하세요.
- QUIC 연결 후 Rete 응답 시간 초과가 나면 중계 프로세스 상태와 Rete 버전을 확인하세요. 세션이 중계를 통해 동작하면서 직접 경로만 실패하면 양 끝의 방화벽·NAT 정책을 확인하세요.
- 기본 중계 전송은 기존과 동일한 UDP/QUIC입니다. 서버는 `RETE_RELAY_TRANSPORT`를 생략하거나 `udp`로 설정하면 기존처럼 시작하며, `udp`와 `tcp443` 외의 값은 시작을 거부합니다. 기본 중계 주소는 계속 `호스트:포트`(예: `relay.example.com:7383`) 형식의 UDP 포트입니다.
- TCP 443 전송은 명시적으로 선택하는 경우에만 사용합니다. 서버에 `RETE_RELAY_TRANSPORT=tcp443`과 명시적 `RETE_LISTEN`을 함께 설정하세요. 예: `RETE_LISTEN=127.0.0.1:443` (루프백 대신 조직이 승인한 인터페이스 주소로 바꿔 설정). 이 모드에서 서버는 QUIC/TLS 패킷을 전용 TCP 연결 위에 프레이밍해 전송합니다.
- TCP 443 모드에서는 컨트롤러와 호스트 모두 중계 주소를 `tcp443://relay.example.com:443` 형식으로 설정해야 하며, 각 클라이언트에 `RETE_SERVER_FP`로 신뢰할 수 있는 경로에서 미리 검증한 인증서 지문을 명시적으로 지정해야 합니다. 지문이 없거나 일치하지 않으면 연결하지 않습니다. 자동 UDP 폴백이나 직접 연결 경로는 없으며, HTTPS 프록시를 통과한다는 보장도 없습니다.
- TCP 443 모드는 서버·컨트롤러·호스트 세 구성 요소 모두 같은 버전을 명시적으로 맞춰 사용해야 합니다. 현재는 로컬 합성 테스트 범위에서만 검증되었으므로 정식 출시 전 별도 승인이 필요합니다.

### Tailscale 기기로 중계 주소 입력

데스크톱 KLIC 콘솔의 서버 추가·편집에서 **Tailscale 기기 찾기**를 누르면, 앱이 고정된 신뢰 경로에 설치된 Tailscale 실행 파일에 셸 없이 `status --json`을 요청합니다. 콘솔에는 주소 후보만 잠시 표시됩니다. MagicDNS 전체 이름, Tailscale IPv4 또는 IPv6를 고르고 **주소 사용**을 눌러 편집칸을 채우세요. 기존 포트를 유지하며 입력된 포트가 없으면 UDP 7383을 제안합니다. 다른 주소를 적용하면 이전 인증서 지문과 검토 확인이 지워집니다. 접속과 등록에는 기존 검토·저장 절차를 사용합니다.

Tailscale Serve의 사설 HTTPS는 웹 관리 콘솔 경로입니다. Rete 중계의 UDP 포트와 실제 미디어 경로는 각각 별도로 확인하세요. 웹 콘솔에는 로컬 Tailscale 기기 조회 기능이 없으며, 기존 웹 접근 범위와 인증 정책이 적용됩니다.

지원 범위: macOS 데스크톱은 기기 찾기와 계정 관리(목록·추가·전환·로그인)를 지원합니다. Windows와 Linux 데스크톱은 기기 찾기와 상태 표시만 지원하며, 계정 로그인·변경은 Tailscale 앱이나 클라이언트에서 한 뒤 다시 조회하세요. 웹 콘솔은 수동 중계 주소 입력만 지원합니다.

Platform scope: macOS desktop supports device discovery and account management (list/add/switch/sign-in). Windows and Linux desktop support device discovery and status only; sign in or change accounts in the Tailscale app or client, then refresh. The web console supports manual relay address entry only.

On its first start a newer server upgrades the database to a new format when needed (a table of retired control codes was added in schema v3); older servers then refuse to open the upgraded schema. Back up the `data/` directory before upgrading, and restore the backup if you need to go back (and pin the old version with `RETE_VERSION`, see [Images and upgrades](#images-and-upgrades)). All server versions and tools use the `rete.db` filename; see [Migration helper](../server/DB_MIGRATION.md#rollback) for rollback.

Environment variables (see `docker-compose.yml`): all settings use the `RETE_*` names; there are no legacy aliases or fallbacks.

| Variable | Default | Description |
|---|---|---|
| `RETE_LISTEN` | `[::]:7383` | Dual-stack UDP. If unset and dual stack is unavailable, falls back to `0.0.0.0:7383` |
| `RETE_CERT` / `RETE_KEY` | `data/cert.pem` / `data/key.pem` next to the server binary (`/data/cert.pem` / `/data/key.pem` in the Docker image) | Certificate paths; generated automatically if missing; the `data/` folder is created if it doesn't exist |
| `RETE_CERT_NAMES` | `rete,localhost` | SANs written into an auto-generated certificate |
| `RETE_DB` | `rete.db` next to the certificate (by default `data/rete.db` next to the server binary) | SQLite database with the fixed control codes (code, hash of the host's secret, last seen), the server signing key, and the retired ones (codes their hosts changed: code, when it was retired). Explicit paths are used verbatim. Without it, codes of hosts that are offline could go to other hosts (a host still gets its code back if nobody took it), and changed codes could be taken back. If it can't be opened, or was written by a newer server, the server doesn't start and logs an error (rather than handing codes out again from an empty table) |
| `RETE_DB_MIGRATE_FROM` | unset | Optional explicit one-time migration source path (before opening the database); fails closed if missing unless the target already exists or empty startup is allowed; see [Migration helper](../server/DB_MIGRATION.md#startup-environment-hook) |
| `RETE_DB_MIGRATE_ALLOW_EMPTY` | unset | Set to `1` to let `RETE_DB_MIGRATE_FROM` start with a fresh database when both source and target are missing |
| `RETE_MAX_SESSIONS` | `4` | Max simultaneous controllers per host |
| `RETE_MAX_CONNS_PER_IP` | `128` | Max simultaneous connections per IPv4 address / IPv6 /64 (a web console uses one per browser tab; raise it if many hosts share one public IP) |
| `RETE_NEW_CODES_PER_IP` | `30` | Max fresh control codes per IPv4 address / IPv6 /48 per 10 minutes (getting an existing code back doesn't count) |
| `RETE_CONNECTS_PER_MINUTE` | `6` | Max connections per minute from one IPv4 address / IPv6 /64 to the same host (never lower than `RETE_MAX_SESSIONS`; raise it if many controllers behind one public IP connect to the same host) |
| `RETE_MAX_FILE_SIZE` | `50MiB` | Clipboard file transfer: the most one paste may send through the relay (`512KiB`, `2GiB` or a byte count; `0`: the relay carries no files; `unlimited`: no limit). Doesn't apply while the two ends have a direct path. The server only sees ciphertext and enforces it per stream: it's a resource limit, not a security boundary |
| `RUST_LOG` | `info` | Log level |

The image (`ghcr.io/sqlpxc/rete-server`, see [Images and upgrades](#images-and-upgrades)) is based on distroless and is about 28 MB. It runs as root inside the container, so the bind-mounted `data/` is writable whoever owns it (Docker creates it as root if it doesn't exist). On a Linux host with rootful Docker, the files the server creates there belong to root: use `sudo` to read, back up or delete them.

**UDP buffers**: the server sets its socket's send and receive buffers to 8 MiB (the system default is only about 208 KB, which a burst of video at a few tens of Mbps fills up, dropping whole batches of packets: stutter and latency spikes). The Linux kernel silently caps anything above `net.core.rmem_max` / `wmem_max` (this can't be changed from inside the container; set it on the host), and the server logs a warning at startup when that happens:

```bash
sudo sysctl -w net.core.rmem_max=8388608 net.core.wmem_max=8388608
# to keep it after a reboot:
echo -e 'net.core.rmem_max=8388608\nnet.core.wmem_max=8388608' | sudo tee /etc/sysctl.d/90-rete.conf
```

## Migrate the relay port

The default relay endpoint is now UDP 7383. Before switching, back up `data/` and allow inbound UDP 7383 through the host firewall, cloud firewall and any NAT or port forwarding on the relay path. Apply the rules for both IPv4 and IPv6 if you use both. With Docker, publish `7383:7383/udp`. Leave the web console's HTTP(S) port as configured.

Update the relay address in desktop and mobile settings, the web console's `RETE_SERVER`, and any build or release configuration that sets `RETE_SERVER`. Saved relay addresses and explicit overrides keep their configured ports. Saved devices and remembered trust are scoped to the relay address. If the port changes, verify the same certificate fingerprint at the new address and reconnect or pair again as needed. Keep the relay certificate, key and database. Verify that hosts and controllers reconnect before closing UDP 4433.

To keep the public endpoint on UDP 4433 with the new container, publish `4433:7383/udp` and keep clients on `host:4433`. For a native relay, set `RETE_LISTEN=[::]:4433` (or `0.0.0.0:4433` for IPv4 only). Other explicit ports work the same way. For rollback, reopen the previous UDP port, restore the corresponding mapping and endpoint settings, and verify connectivity. If rolling back to an older image that listens on 4433, restore `4433:4433/udp` and follow the database rollback guidance above if needed.

## Web console (Docker)

The controller can also run in a container: start it with Docker Compose and open one port in a browser to get the console, with nothing to install or build on the computer you control from. It's the same console as the desktop one (several sessions, multi-screen overview, quality, sound, clipboard…); the computers being controlled still run the Rete client.

On `main`, the product has two apps and four portals. This Docker image is the user portal at `/`. The support portal (`/support/`), customer client (`/customer/`), and organization management console are separate product surfaces served and built as described in [Product surfaces](product-surfaces.md); the management console is at the management server's `/`, not `/management/`.

```bash
cd web
RETE_SERVER=relay.example.com:7383 RETE_SERVER_FP=<relay certificate fingerprint> docker compose up -d
# or: cp .env.example .env, edit it, then just docker compose up -d
```

Then open it in a browser:

- On the computer running the container: `http://localhost:8080`
- From other computers: `https://<this computer's address>:8080`

The same port speaks both HTTP and HTTPS. Browsers only offer WebCodecs video decoding on secure pages (HTTPS or localhost), so use https:// from other computers (opened over http://, the page links you to the https address). The certificate is a self-signed one generated on first start and kept in `web/data/` (a bind mount; keep that directory so the browser doesn't warn again); the first time, the browser warns about it, and you continue to the site. Needs Chrome / Edge, Safari 16.4+ or Firefox 130+.

Environment variables (see `web/docker-compose.yml` and `web/.env.example`): all settings use the `RETE_*` names.

| Variable | Default | Description |
|---|---|---|
| `RETE_SERVER` | (required) | Relay server address `host:port` |
| `RETE_SERVER_FP` | empty | Relay certificate fingerprint. Empty means the relay's certificate is remembered on the first connection (`data/server-trust.txt`) and a different one is refused later; delete that file if the relay really gets a new certificate |
| `RETE_NAME` | `Rete Web` | The name shown in the host's tray under who is controlling it |
| `RETE_WEB_IDENTITY` | `controller-key.txt` next to `RETE_WEB_CERT` (`/data/controller-key.txt` in the image) | The web console's end-to-end identity (one private key shared by all tabs, file mode 600). Computers paired with the web console recognize it by this key; without a place to keep it the key lives in memory and every restart needs pairing again. End-to-end encryption ends at the web console, so the machine running it can see the picture (see [Security](security.md#end-to-end-encryption)) |
| `RETE_WEB_PASSWORD` | empty | Access password: the browser shows a login prompt, any user name works. Empty means anyone who can reach the port can use the console (connecting to a computer still needs its control code) |
| `RETE_WEB_PORT` | `8080` | Port published on the Docker host |
| `RETE_VERSION` | `latest` | Image version to run (see [Images and upgrades](#images-and-upgrades)) |
| `RETE_WEB_CERT_NAMES` | `localhost` | Names / IPs written into the generated HTTPS certificate (comma-separated). List the address you actually use if you want the OS to trust the certificate |
| `RETE_WEB_CERT` / `RETE_WEB_KEY` | `/data/cert.pem` / `/data/key.pem` | HTTPS certificate paths; to use your own certificate, put it in `web/data/` (or change these paths) |
| `RUST_LOG` | `info` | Log level |

- Each browser tab is a separate console with its own connection to the relay; closing or reloading the tab disconnects its sessions (the browser asks first while there are sessions). If the connection to the web service drops, the page reconnects and the sessions resume on their own
- Frames are acknowledged only once the browser has them, so the host's in-flight control covers the service-to-browser link too, and a slow link there doesn't make frames pile up. The latency in the toolbar is the service-host round trip plus the browser-service round trip, so run the service close to the browser (on the same LAN, for example)
- The clipboard is the browser's: text copied on the remote computer is written to this computer's clipboard (while the page is in front); text copied here is sent when you come back to the page, which needs the browser's permission to read the clipboard (Chrome / Edge ask the first time). Firefox doesn't let pages read the clipboard on their own, so there it only syncs from the remote side
- Outside fullscreen the browser keeps some shortcuts (Ctrl+W, Ctrl+T…) for itself; in fullscreen Chrome / Edge lock the keyboard, so the Win key, Alt+Tab and the like go to the remote computer
- Behind a reverse proxy (for your own domain and certificate): proxy to the container's `http://…:8080`, forward WebSockets (`/ws`) and keep the `Host` header (or set `X-Forwarded-Host`), otherwise the WebSocket is rejected as cross-site. A sub-path works too
- The image (`ghcr.io/sqlpxc/rete-web`) is based on distroless, runs as root inside the container (like the relay's, so the bind-mounted `web/data/` is writable whoever owns it; with rootful Docker the files in it belong to root on the host), and is about 30 MB. It only needs outbound UDP (to the relay) and this one inbound TCP port

## Images and upgrades

Every release also publishes the Docker images of the relay server and the web console to the GitHub Container Registry, for linux/amd64 and linux/arm64:

| Image | For |
|---|---|
| `ghcr.io/sqlpxc/rete-server` | Relay server (`docker-compose.yml`) |
| `ghcr.io/sqlpxc/rete-web` | Web console (`web/docker-compose.yml`) |

Every release is tagged with its version (`0.4.2`; pre-releases `0.4.2-rc.1`); stable releases also move the minor-version tag (such as `0.4`) and `latest`.

Both Compose files use `latest`, the newest stable release, by default. `docker compose up -d` pulls the image if it isn't on the machine yet, and builds it from source only if the pull fails (for example, when there's no published image for this platform); an image already on the machine is used as is and never updated on its own.

- **Upgrade**:

  ```bash
  docker compose pull     # fetch the newest image
  docker compose up -d    # recreate the container from it; the certificates and database in data/ are kept
  ```

  Back up the relay's `data/` first (a newer server may migrate `rete.db` to `rete.db` or upgrade the database format, see [Relay server](#relay-server)). Upgrade the clients, web console and relay together
- **Pin a version**: put `RETE_VERSION=0.4.2` in a `.env` file next to the Compose file (the repository root for the relay, `web/.env` for the web console). All `docker compose` commands then use that version, and `docker compose pull` doesn't move past it. To upgrade, change the version and run the two commands above; to go back, change it back to the old version (and, for the relay, restore the `data/` backup from before the upgrade)
- **Build from source** (you changed the code, or want changes that aren't released yet): `docker compose up -d --build`. The built image gets the same name as above, so a later `docker compose pull` replaces it with the published one
- Without Compose, run the image directly, e.g. the relay (pass environment variables with `-e`):

  ```bash
  docker run -d --name rete-server --restart unless-stopped \
    -p 7383:7383/udp -v "$PWD/data:/data" ghcr.io/sqlpxc/rete-server:latest
  ```
