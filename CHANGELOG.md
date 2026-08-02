# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0] - 2026-08-02

### Added

- **Self-heal for orphaned BLE connections — the "works until a restart, then silent
  forever" failure.** BlueZ runs on the host and outlives the plugin process (in Docker
  it is reached over the mounted D-Bus socket), so a process that is killed rather than
  stopped cleanly leaves BlueZ holding the fridge's single BLE connection. A connected
  device does not advertise, so every scan after that fails with a misleading
  `scan timed out` while `bluetoothctl info` shows `Connected: yes` — previously only
  curable by hand (`bluetoothctl disconnect`, noted in the 0.2.0 release notes). The
  plugin now checks with BlueZ **before every scan** whether the fridge is already
  connected on this host and releases the link automatically, whoever orphaned it.
  webbluetooth/SimpleBLE cannot see this state at all (it only surfaces advertising or
  paired devices), so the check speaks D-Bus directly via a new minimal, zero-dependency
  BlueZ client (`lib/bluez.js`, unit-tested against a scripted fake bus — no new npm
  dependencies). Safe by construction: BlueZ only knows links made through this host's
  adapter, so the self-heal can never disconnect the owner's phone.
- **The already-connected condition is named in the status and the log.** Instead of a
  bare `scan timed out`, the status now reads e.g. `Fridge was already connected on this
  computer's Bluetooth (link left by an earlier run) — released it, reconnecting`, and if
  the link cannot be released it says so and gives the manual fallback
  (`bluetoothctl disconnect <MAC>`). Sibling of the existing phone-app contention hint.

- **Data watchdog — connected-but-silent is now detected and recovered.** Every guard
  so far defended the socket (scan/connect/GATT timeouts, reconnect backoff); nothing
  watched whether status frames actually arrived, so a link that stayed nominally up
  while the fridge stopped answering left the plugin polling into the void forever —
  recovery depended entirely on the BLE stack firing `disconnected`. The plugin now
  records the arrival time of every parsed status frame; if none lands for **3× the
  poll interval** (one missed poll can be an RF blip, two can straddle a slow answer,
  three means the fridge has stopped talking) it forces a disconnect and lets the
  existing backoff loop reconnect. The grace beyond one poll interval is capped at
  5 minutes so a long poll interval cannot quietly disable the protection (a 30-minute
  poll gets a 35-minute watchdog, not a 90-minute one). The watchdog is armed per connection — the quiet
  window right after connect shares the same budget instead of tripping early — and is
  fully torn down on disconnect and plugin stop (`tests/watchdog.test.js`, fake-timer
  driven, no sleeps).
- **Plugin goes red when blind.** After 3 watchdog-forced reconnects with no data in
  between, the plugin reports an error (`setPluginError`) instead of looking healthy;
  it recovers to a normal status as soon as a reading arrives.
- **Connection-contention hint.** The fridge accepts exactly ONE BLE connection, so an
  open Alpicool phone app blocks the plugin entirely. After 3 consecutive failed
  connect cycles the status now says so in words ("close the phone app") instead of
  looping "reconnecting" silently.

### Fixed

- **`plugin.stop()` now tears the BLE link down deterministically.** webbluetooth's
  `gatt.disconnect()` is fire-and-forget (the underlying BlueZ call is neither awaited
  nor error-checked), so even a clean stop could leave the link open. Stop now also asks
  BlueZ directly and waits for the disconnect to complete, and `plugin.stop()` returns
  that promise — an ordinary plugin restart can no longer orphan the fridge's single
  connection. (A SIGKILL still can; that is exactly what the start-time self-heal covers.)

### Changed

- **The status line reports data freshness, not socket state.** `Connected — last
  reading 30s ago` / `Connected but silent for 2min — forced reconnect (1/3)` /
  `Disconnected — reconnecting (last reading 5min ago)`, refreshed every poll — a
  status that can go stale instead of claiming "Connected" after hours of silence.
- A failed poll write is now logged as an error, not at debug level — it is usually
  the first visible symptom of a dying link.
- **Default poll interval 30 s → 60 s.** Fridge temperatures move slowly, so nothing
  observable is lost, and halving the polls halves the traffic on a radio that accepts
  exactly one connection. Existing configs with an explicit value are unaffected.

## [0.3.0] - not published

A local build used to test the data watchdog on the boat before release. Its
changes ship in 0.4.0; npm goes straight from 0.2.3 to 0.4.0.

## [0.2.3] - 2026-08-01

### Fixed

- **The fridge no longer shows "APP" on every reconnect.** `BIND` (command `0x00`) was
  written unconditionally inside the `connected` handler, so every reconnect asked the
  fridge to pair again — the unit displays `APP` and waits for the owner to accept at the
  appliance. Reported by the owner of a real K25: the fridge answers `QUERY` normally with
  no bind ever accepted, so the previous assumption ("Alpicool needs a BIND handshake
  after connect before it answers queries") is wrong for at least this firmware, and the
  hardened reconnect loop in 0.2.1/0.2.2 made the nagging *more* frequent.
  Bind is now a **fallback, not a handshake**: on connect the plugin polls first and only
  sends one `BIND` if no status frame arrives within 6 s — so a unit that genuinely needs
  binding still works, and a unit that doesn't is never asked. The fallback fires at most
  once per connection and its timer is cleared on stop.

## [0.2.2] - 2026-07-31

### Fixed

- **The remaining BLE calls can no longer wedge the plugin.** `getPrimaryService()`,
  both `getCharacteristic()` calls and `startNotifications()` are now raced against a
  10 s timeout, same as `connect()` and the scan in 0.2.1. These sit after a successful
  connect, so they were never implicated in the observed failure — but they are the same
  hang class: if the fridge drops between `gatt.connect()` returning and service
  discovery completing, the underlying promise never settles, and an unsettled promise
  in `_connectLoop()` means no rejection, no backoff, no reconnect and no log line. The
  plugin reports "enabled" and publishes nothing until the Signal K server restarts.
  A timeout turns that silent wedge into a logged error that the existing retry loop
  already knows how to recover from.

### Added

- `timeout.test.js` — covers the case that matters: a promise that *never* settles must
  still reject, name the call that hung, and not leak its timer.

## [0.2.1] - 2026-07-30

### Fixed

- **Plugin no longer dies silently after a missed scan window.** `requestDevice()` is
  now raced against a timeout (`discoverMs + 5 s`) so a scan that finds no fridge always
  fails loudly and reconnects. Cause: `webbluetooth` sets its internal `found` flag for
  *any* advertising device when `acceptAllDevices` is used — before our `deviceFound`
  MAC filter is consulted (`dist/bluetooth.js`: `if (deviceInfo) { found = true; … }`).
  When the scan window expires its scanner timeout calls `cancelRequest()` but skips the
  `if (!found) reject(…)`, so the promise never settles. With any other BLE beacon in
  range — a boat always has some — one scan window that the fridge did not advertise in
  left `_connectLoop()` awaiting forever: no rejection, no backoff, no reconnect and no
  log line, so the plugin looked "installed and enabled" while publishing nothing until
  the Signal K server was restarted.

## [0.2.0] - 2026-07-27

### Changed

- **BLE transport replaced**: `node-ble` → [`webbluetooth`](https://github.com/thegecko/webbluetooth)
  (Web Bluetooth API over SimpleBLE). On Linux this still talks BlueZ over DBus, so the
  deployment model is unchanged — works inside a Dockerised Signal K server with
  `/run/dbus` + `/var/run/dbus` mounted; no raw HCI socket, `CAP_NET_RAW`, or root.
- `webbluetooth` is pinned to the `^4.x` line (`@bsd-3` release line, SimpleBLE 0.7.1,
  BSD-3-Clause). The default `3.x` line ships SimpleBLE 0.6.1 (2022), whose BlueZ
  scanner finds no devices against current BlueZ releases.

### Fixed

- **Security advisories cleared** (the reason for the transport swap): `node-ble` is
  hard-wired to the unmaintained `dbus-next` (last published 2022), whose transitive
  tree (`usocket` → old `node-gyp` → `request`/`form-data`/`tar`/…, `xml2js` <0.5)
  carried 15 npm audit findings — 3 critical, 5 high, 7 moderate — and got the plugin
  flagged by the Signal K appstore security scan. The new dependency tree audits clean
  (0 vulnerabilities).
- BLE command writes now pass an exact-sized `ArrayBuffer` to the characteristic.
  `webbluetooth` reads `value.buffer` without honouring `byteOffset`/`byteLength`, and
  pooled Node `Buffer`s share an 8 KB slab — the fridge received the whole slab as
  garbage after the first write and dropped the connection.

### Notes for upgraders

- No configuration changes; all Signal K paths, PUT handlers, and plugin options are
  unchanged.
- Prebuilt native binaries cover Linux x64/arm64 (also macOS, Windows). 32-bit OSes
  (e.g. legacy Pi OS armv7) fall back to a local cmake build — use a 64-bit OS.
- If the plugin is stuck at `scanning` after an unclean restart, a stale BlueZ GATT
  link can keep the fridge from advertising — clear it with
  `bluetoothctl disconnect <MAC>`.

## [0.1.0] - 2026-07-21

### Added

- Initial release: Signal K plugin to monitor and control an Alpicool / Brass Monkey
  (white-label K25-board) BLE compressor fridge/freezer, via BlueZ over DBus
  (`node-ble`), no pairing (the vendor GATT protocol is unauthenticated).
- Publishes as Signal K deltas (SI units, with `units` meta):
  - dual-zone temperatures + target setpoints (`environment.inside.refrigerator.*`,
    `environment.inside.freezer.*`), zones mapped by value (colder zone → freezer path);
    single-zone units publish only the refrigerator path
  - power state and run mode (`.state`, `.mode`)
  - battery voltage + state of charge (`electrical.batteries.<id>.*`)
- Optional control (off by default): PUT handlers for target temperature per zone
  (BLE 0x05/0x06) and power on/off (0x02 bulk-set built from last full status).
- Robust transport: reconnect with exponential backoff, per-attempt connect timeouts,
  retry-while-scanning for the fridge's intermittent advertising, ATT-MTU frame
  reassembly (`FE FE` resync), bind handshake after connect.
- Protocol codec (`lib/protocol.js`) with 17 unit tests (`node --test`, no BLE
  hardware needed).

[0.2.0]: https://github.com/dennismilton/signalk-alpicool/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/dennismilton/signalk-alpicool/releases/tag/v0.1.0
