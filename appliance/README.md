# Appliance

celld-sites and Hamstr in **one container**, for hosts that run single
containers: a Home Assistant add-on, a NAS app store, a Raspberry Pi, a small
VPS. Images for `linux/amd64` and `linux/arm64`
(`ghcr.io/poesterlin/celld-sites-appliance`).

```
            :8443 HTTPS / :8000 HTTP
                     │
                   Caddy ─── shell, crumb-* ──▶ Hamstr :3000 ──┐
                     └────── any other name ──▶ celld  :8080 ◀─┘
                                                  │
                                       VersityGW :7070 (S3) ── /data/s3
names agent + lego ── DNS-01 ──▶ /data/tls (wildcard certificate)
```

Everything but Caddy listens on loopback. `start.sh` starts the processes in
order and stops them in reverse; if one exits, the container exits and the
restart policy (Docker, Home Assistant's watchdog) starts it again as a whole.
The compose stack in the project root is still the way to run this on a
homelab or a VPS with Traefik; the appliance is the same code, packaged for
places without one.

## Run

```sh
docker build -f appliance/Dockerfile -t celld-appliance .   # from the project root
docker run -d --name hamstr --init --restart unless-stopped --stop-timeout 60 \
  -p 443:8443 -p 80:8000 -v hamstr-data:/data \
  -e TLS_MODE=domain -e DOMAIN=hamstr.example.com \
  -e DNS_PROVIDER=cloudflare -e CF_DNS_API_TOKEN=... \
  -e OIDC_NAME=Tailscale -e OIDC_ISSUER=https://idp.tail1234.ts.net \
  -e OIDC_CLIENT_ID=... -e OIDC_CLIENT_SECRET=... \
  celld-appliance
```

Give `docker stop` 60 s (`--stop-timeout 60`): celld drains for about 15 s.

The container starts as root, and only its supervisor stays root: each service
runs as a user of its own ([below](#users)).

### Home Assistant

`ha-addon/` and `repository.yaml` make this repo an add-on repository. The
add-on's options (`/data/options.json`) become the variables below
(`ha-options.mjs`); `env` takes extra `NAME=value` entries, such as the DNS
provider's token. Setup for users:
[docs.appcrumb.store](https://docs.appcrumb.store/install/home-assistant.html)
([ha-addon/DOCS.md](../ha-addon/DOCS.md) in this repo).
Release: tag `vX.Y.Z`, then set `version` in `ha-addon/config.yaml` to it.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `HAMSTR_AUTH` | `required` | `none`: home mode (below) |
| `HAMSTR_CRUMB_PORTS` | `20000-20999` | Home mode: the ports crumbs get |
| `HAMSTR_HOME_NAMES`, `HAMSTR_HOME_ADDRESS` | `off` | Home mode: `sslip.io` or `nip.io` gives each crumb a name instead of a port ([below](#home-mode)). The address is the box's IPv4, for when you open Hamstr by a name |
| `HTTP_PORT`, `HTTPS_PORT` | `8000`, `8443` | The ports for browsers. Everything else is on loopback, ports 47101-47281, except the panel below |
| `CELLD_LOG` | `warn` | celld's log level (`RUST_LOG`); `info` adds its routine lines, several a second |
| `TLS_MODE` | `off` | `off`: HTTP on :8000, for a proxy in front that terminates TLS. `names`: a name from a Hamstr names service (`NAME_SERVICE_URL`). `domain`: your own domain at a DNS provider |
| `NAME_SERVICE_URL` | — | `names` mode: the names service ([names/README.md](../names/README.md)); a public one you trust, or one you host yourself |
| `DOMAIN`, `DNS_PROVIDER` + the provider's variables | — | `domain` mode: lego's DNS-01 provider (`lego dnshelp`), and a `*.DOMAIN` record pointing at this host |
| `ADDRESS_IPV4`, `ADDRESS_IPV6` | the host's Tailscale address | `names` mode: what the name points at. Found automatically when the container shares the host network and the host runs Tailscale |
| `ACME_SERVER`, `ACME_EMAIL` | Let's Encrypt | Certificate authority |
| `HAMSTR_HOST`, `HAMSTR_CRUMB_DOMAIN` | the TLS hostname | The shell, and the domain crumbs live under (`crumb-<id>.<domain>`). Required with `TLS_MODE=off` |
| `HAMSTR_SCHEME` | `https` | `http` only for tests |
| `OIDC_NAME`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | — | The first sign-in provider (afterwards: Settings → Sign-in). The issuer must be HTTPS. Redirect URI: `https://<HAMSTR_HOST>/auth/callback/<name in lowercase>` |
| `HAMSTR_STORE`, `HAMSTR_STORE_PUBLIC` | `https://appcrumb.store` | Seeds the first AppCrumb URL; Settings → Stores manages the list after that |
| `HAMSTR_ISOLATED_APPS` | `on` | `off`: no second store and node for apps in Extra secure mode ([below](#extra-secure-apps)) |
| `HAMSTR_SINGLE_USER` | `0` | `1`: every service runs as uid 10001, without separation ([below](#users)) |
| `SITE_*`, `CELLD_V8_HEAP_LIMIT_MB`, `CELLD_LTX_RETENTION_SECS`, `S3_FSYNC` | as in the compose stack | See `.env.example` in the project root |

With TLS, the install's name is the shell (`https://k3x9.hamstr.app`), crumbs
are `crumb-<id>.k3x9.hamstr.app`, and any other name below it is a celld site.
A renewal reloads Caddy; a new name (after the names service released the old
one) restarts the container, since Hamstr was started for the old one.

### Home mode

`HAMSTR_AUTH=none` needs no settings at all:

- No sign-in: every visitor is the owner. Use it on a network you trust.
- Plain HTTP on `HTTP_PORT`, on any hostname (an IP, `homeassistant.local`).
  `TLS_MODE` is ignored.
- Each crumb gets a port of its own (`HAMSTR_CRUMB_PORTS`), opened when the
  crumb is first opened. A separate port is a separate origin, so crumbs stay
  isolated from each other and from the shell without hostnames. They are not
  isolated in cookies, which browsers share across ports; apps get their
  identity from Hamstr, not from cookies.
- Optionally, names instead of ports, chosen in Settings → Addresses (with a Test
  button; the choice is stored and beats the environment): `HAMSTR_HOME_NAMES=sslip.io` (or `nip.io`)
  opens a crumb at `http://crumb-<id>.192-168-1-5.sslip.io:8000`, on the shell's
  own port, when you reached Hamstr by its IP address (or set
  `HAMSTR_HOME_ADDRESS`). The service's public DNS answers `192.168.1.5`, so
  nothing to set up, and each crumb is still its own origin. It needs internet
  DNS, a third party's name service, and a router that lets public names
  resolve to private addresses (some block that as DNS rebinding protection).
  Off by default; with it on, no crumb ports are used.
- Publish the crumb ports, or use the host's network (`--network host`, which
  the Home Assistant add-on does).
- Optionally, Tailscale (Settings → Addresses → Tailscale): paste an OAuth
  client (Auth Keys and Services, write) and Hamstr joins your tailnet as its
  own machine through the bundled `tailscaled` (userspace networking, state in
  `/data/tailscale`, idle and logged out until then). The shell gets
  `https://hamstr.<tailnet>.ts.net` and each crumb a Tailscale Service,
  `https://crumb-<id>.<tailnet>.ts.net`, both with Tailscale's certificates.
  Browsers that reach Hamstr over the tailnet get those links; LAN visitors keep
  ports or names. Turning it off removes the services and the machine.
  `HAMSTR_TAILSCALE=off` does not start `tailscaled`; `HAMSTR_TAILNET_HOSTNAME`
  picks the machine name (default `hamstr`). See `hamstr/docs/tailnet-services.md`.

### The Home Assistant panel

Port 8099 serves a small page for Home Assistant's sidebar (ingress)
(`panel.mjs`). It tries to frame Hamstr when the schemes match, and otherwise
offers links to the box's own addresses (`homeassistant.local`, its IPs, or the
TLS hostname). Only Home Assistant's ingress proxy (`172.30.32.2`) and loopback
get it. An HTTPS Home Assistant page cannot frame plain-HTTP Hamstr (mixed
content); then the open-in-a-new-tab links are the path.

### Tailscale

Tailscale's own certificates (`tailscale cert`) cover one machine name, not
the wildcard crumbs need, so TLS comes from DNS-01 instead and Tailscale only
carries the traffic: the name points at the Tailscale address, which only your
tailnet reaches. Nothing is published to the internet. tsidp gives "Sign in
with Tailscale" as the OIDC provider.

## Data

All of it is in `/data`: `s3/` (the bucket: every site's code and Durable
Object data), `celld/` (celld's local working copy), `hamstr/` (accounts,
crumbs), `tls/` and `names/` (certificate and registration), and
`secrets.env`, generated from `/dev/urandom` on first start. Back up the whole
volume; `secrets.env` belongs with the data, since the bucket only opens with
its keys.

Deploy a plain celld site the way `tools/deploy.sh` does, with the secrets
from the volume:

```sh
node tools/pack.ts sites/example /tmp/bundle
tar -C /tmp/bundle -cf - . | docker exec -i hamstr /app/with-env /app/push.sh blog.k3x9.hamstr.app
```

## Users

| User (uid) | Runs | Owns |
| --- | --- | --- |
| root | the supervisor (`start.sh`) | `/data`, `secrets.env`, `options.json` |
| `celld` (10001) | celld, so the apps' code | `celld/` |
| `s3` (10002) | VersityGW | `s3/` |
| `hamstr` (10003) | Hamstr, tailscaled | `hamstr/`, `tailscale/` |
| `names` (10004) | the names agent, lego | `names/`, `tls/` (Caddy may read it) |
| `caddy` (10005) | Caddy | `caddy/` |
| `s3_isolated` (10006) | the extra secure apps' VersityGW | `s3-isolated/` |
| `celld_isolated` (10007) | the extra secure apps' celld | `celld-isolated/` |

Each service gets only the environment it needs (`keep_env` in `users.sh`), so
code that breaks out of celld cannot read Hamstr's accounts and secret, the
sign-in and DNS provider's credentials, Tailscale's state, or the certificate's
key. What it still reaches:

- the code and data of every app on the same celld, which holds its bucket's keys;
- ports 443 and 53 of anything the container reaches, plus its own store and
  operator API. `connect-only.pl` closes every other port with Landlock, and the
  ways around that (MPTCP, TCP Fast Open, io_uring) with a seccomp filter.
  Landlock's network rules need Linux 6.7; without them (Home Assistant OS has no
  Landlock) the log says so, and such code reaches the other services' loopback
  ports. celld's operator API has no login, and in home mode anyone who reaches
  Hamstr is the owner;
- the shared kernel, memory and disk.

The first start after an update from an image with one user hands the files over
(once; it can be interrupted). An older image takes them back, so going back a
version works. Everything runs as uid 10001, as before the split, with
`--user 10001`, with `HAMSTR_SINGLE_USER=1`, when a capability is missing
(`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `KILL`, `SETGID`, `SETUID`; all are in
Docker's and Home Assistant's defaults), or when `/data` does not accept file
owners (some network storage). The log then says "no separation between them".

## Extra secure apps

The second VersityGW and celld run the apps an admin sets to "Extra secure"
([hamstr/README.md](../hamstr/README.md#normal-and-extra-secure-apps)); the default is "Normal".
They have users, keys and tokens of their own (`ISOLATED_*` in `secrets.env`,
added to older installs on their first start) and no sign-in key, since they serve
nothing but crumbs. They take about 30 MB when idle (measured 120 MB with, 91 MB
without, for the whole container). `HAMSTR_ISOLATED_APPS=off` leaves them out; their
data stays, and those apps answer 503 until it is on again.

## Compared with the compose stack

- No dashboard: Hamstr is the UI.
- The services share one container: one memory limit, one network. In the compose
  stack each has its own. Hamstr holds `ADMIN_TOKEN` in both.
- If one process fails, everything restarts (about 20 s, most of it celld's
  drain).

## Tests

```sh
docker build -f appliance/Dockerfile -t celld-appliance .
node appliance/test/e2e.ts      # sign-in, app install, crumb, site deploy, restarts (TLS_MODE=off)
appliance/test/tls.sh           # HTTPS with the names agent and Pebble, configured like Home Assistant
appliance/test/users.sh         # who can read what; updating from one user and going back
```

They can run at the same time. All run in CI (`.github/workflows/test.yml`, job `appliance`), and clean up
after themselves.
