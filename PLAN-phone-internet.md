# Plan: Lightcode on the phone over the internet

Status: phases 1 and 2 done (2026-12-21): a message from the phone on mobile data reached a lightcode session. carlOS commits 49d34d0d, 6944746c, 013af769, 4ea264fe, dab26507. Phase 3 (IPv6, push, a Cloudflare Tunnel option) is later work.
and carries Tasks and Links with it. The code is in carlOS (lightos); lightcode does not change.

## The goal

The carlOS phone reaches each paired computer's AI host from anywhere, on mobile data or another
Wi-Fi, as it does at home: the Lightcode app (sessions, send, answer, start, approval), Tasks and
Links. At home it keeps talking to the computer directly.

## Decided

- **Direct to the computers, no VPS, no relay.** The owner's home connection has a public IPv4
  (177.132.83.15 on 2026-12-21, so no CGNAT seen) and a public IPv6; the router (Vivo, 192.168.15.1)
  does not answer UPnP, so its port forwards are set once in its admin page.
- **Names under trycarlos.dev**, whose DNS is on Cloudflare: each computer's AI host picks a random
  name once (eight lowercase letters and digits, such as `k7q2xh9m.trycarlos.dev`) and keeps it in its
  config, a DNS-only record (not proxied, so no certificate and no certificate-transparency entry
  names it), kept pointing at the home's public address through Cloudflare's API. A guessed name
  would give no more than a scan of the address already does.
- **New devices pair only at home.** Pairing already needs the owner at the computer (a window
  opened with `--pair`, the phone's code typed on the computer or the QR's one-time secret); with the
  port open to the internet, the pairing paths also refuse any request that does not come from a
  private address. A paired phone uses the computer from anywhere.
- **IPv4 first.** The router forwards TCP 8765 to this PC (192.168.15.57:8765) and TCP 8766 to the
  Mac (192.168.15.51:8765). Each computer's internet address is `http://<its name>.trycarlos.dev:<port>`.
  IPv6 (no forward, one address per computer) comes later, with its port and firewall question.
- **Home first.** The phone keeps each computer's home address and learns its internet address; it
  tries home with a short probe, falls back to the internet address, and remembers per computer.
- **Notifications stay polled** (30 s screen on, 120 s off). A push path is later work.
- **Cloudflare Tunnel stays the fallback** if the home connection changes (CGNAT, a new router): the
  phone only needs an address, so a tunnel URL replaces the direct one with no other change.

## Why it is safe to open the port

What answers on the AI host's port to the internet is the same `/v2/*` surface the home network has
today: every body is a Noise message, every session is Noise KK against a paired phone's static key
(`system/ai/host/secure.ts`), and pairing paths answer only inside the five-minute window opened
with `--pair`, and only to the home network. `/v1/*` refuses anything but loopback even with its token (`server.ts:199-209`). The
lightcode hub stays on 127.0.0.1, reached only by the AI host. Nothing in the sealed protocol is tied
to an address, so a session moves between the home and the internet path freely. What an observer
on the path sees: that the phone talks to the computer, when, and the sizes; not the content.

## The design

### The AI host (system/ai/host)
- A config file `~/.config/carlos-ai-host/internet.json` (0600): `{ "zone": "trycarlos.dev", "port":
  8765 }`, the external port the router forwards; the host adds its random `name` the first time; and the Cloudflare
  API token in its own file (`cloudflare-token`, 0600), never logged, never sent to a phone.
- A DNS updater: at start and every 5 minutes, read the home's public IPv4 (a plain HTTPS echo, two
  providers for redundancy), and when it differs from the record, update the `A` record of `name`
  (DNS-only) through Cloudflare's API with the token. Logged as one line per change.
- The internet address `http://<name>:<port>` is given to paired phones inside the sealed channel: in
  the pairing completion for new pairings, and through a sealed `endpoints` op for phones paired
  before (they learn it on their next request at home).
- It already listens on 0.0.0.0 with `--lan`. The pairing paths (`/v2/pair*`) refuse a request whose
  source is not a private or loopback address (as `/v1/*` already refuses anything but loopback).

### The phone's backend (system/backend/src/ai-relay.ts)
- Today it refuses any target that is not `http:` to a private address. It gains one more allowed
  kind: an address a pairing learned through the sealed channel, which the shell passes as the
  pairing's internet endpoint and the backend checks against the list the shell registered for that
  pairing (never an arbitrary public URL from an app). Path, size and redirect rules stay.

### The shell (system/shell)
- The pairing record (`lib/carlos-keys.js`) gains `endpoints`: the home URL it has, plus the internet
  URL learned, each with its last success time.
- A per-computer route chooser used by Lightcode's controller, Tasks and Links: try home with a 1 s
  connect probe when the phone's network may be the home one (last success there, or the same Wi-Fi),
  else the internet address; remember the last working route and probe home again on a network
  change or when the app comes back. A request is never resent on another route once its bytes may
  have reached the host (a Noise counter replays and the op could run twice): only a failure to
  connect moves to the other route.
- Settings › AI shows each computer's routes and which one answers.

### Lightcode and the hub
- No change.

## Setting it up (once, by the owner or the agent with the owner's credentials)
1. Router (192.168.15.1, the admin password from its sticker): forward TCP 8765 to 192.168.15.57 and
   TCP 8766 to 192.168.15.51; give both computers fixed addresses on the router (DHCP reservation) so
   the forwards keep pointing at them.
2. Cloudflare: an API token limited to Zone > DNS > Edit for trycarlos.dev, saved on each computer in
   `~/.config/carlos-ai-host/cloudflare-token`.
3. Each AI host's `internet.json`, then a restart; the records appear within a minute.
4. Checked from outside: the phone on mobile data opens Lightcode and lists both computers.

## Phases
1. **The path:** the AI host's DNS updater and `endpoints` op, the backend's learned-endpoint rule,
   the shell's endpoints and route chooser for Lightcode, Tasks and Links, tests on fakes (a fake
   Cloudflare API, a fake echo, a host reachable only at its internet address).
2. **Setup and live check:** the router forwards, the token, both computers' configs; the phone on
   mobile data: list, follow a working session, send, answer, start, approval, Tasks and Links.
3. **Later:** IPv6 (one address per computer, no forward; the router's IPv6 firewall), a push path
   for faster notifications, Cloudflare Tunnel as an option in Settings, HTTPS on the direct path if
   a carrier ever interferes with plain HTTP.

## Risks
- **The home IP changes:** the updater follows within 5 minutes; a request in that window fails over
  to "out of reach" and recovers.
- **The ISP moves the home to CGNAT** or blocks inbound ports: the direct path stops; the fix is the
  Cloudflare Tunnel fallback.
- **A computer's home address changes** and the forward points nowhere: the DHCP reservations in
  setup step 1.
- **An open port draws scanners:** they reach only sealed routes that refuse without a paired key;
  the host's body size cap and timeouts bound what they cost.
