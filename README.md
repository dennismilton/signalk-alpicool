# signalk-alpicool

A [Signal K](https://signalk.org/) node-server plugin that **monitors and controls an
Alpicool Bluetooth compressor fridge/freezer** (and its rebrands — Brass Monkey and
other white-label coolers built on the same "K25" board) directly from the server's
own Bluetooth adapter.

It reads temperature, target setpoint, battery voltage and power/Eco-Max state off the
fridge and publishes them as Signal K deltas, and it lets any Signal K client **set the
target temperature and turn the fridge on/off over BLE**.

- No extra hardware — talks to the fridge from the Pi/host BLE adapter.
- No pairing and no PIN — the Alpicool BLE protocol is unauthenticated.
- Uses the **Web Bluetooth API** ([webbluetooth](https://github.com/thegecko/webbluetooth)/
  SimpleBLE — BlueZ over **DBus** on Linux), so it works inside a Dockerised Signal K
  server that mounts `/run/dbus` + `/var/run/dbus`
  (no raw HCI socket / `CAP_NET_RAW` / root needed).

## What it publishes

SI units, emitted as deltas (with `units` meta). Paths use configurable prefixes
(refrigerator default `environment.inside.refrigerator`, freezer default
`environment.inside.freezer`) and a battery id (default `fridge`):

| Signal K path | Units | Meaning |
|---|---|---|
| `environment.inside.refrigerator.temperature` | K | Measured temperature — **warmer** zone |
| `environment.inside.refrigerator.targetTemperature` | K | Setpoint, warmer zone (**settable** — see Control) |
| `environment.inside.freezer.temperature` | K | Measured temperature — **colder** zone (dual-zone units) |
| `environment.inside.freezer.targetTemperature` | K | Setpoint, colder zone (**settable**) |
| `environment.inside.refrigerator.state` | — | `on` / `off` (soft power state; **settable**) |
| `environment.inside.refrigerator.mode` | — | `eco` / `max` (run mode) |
| `electrical.batteries.fridge.voltage` | V | Input/battery voltage the fridge senses |
| `electrical.batteries.fridge.capacity.stateOfCharge` | ratio | Battery charge (0–1) as reported by the fridge |

**Dual-zone units** publish both zones. Zones are labelled **by value, not by physical
side**: the lower-setpoint zone is the *freezer*, the higher the *refrigerator* — so the
paths stay meaningful whichever way round the unit numbers its compartments. **Single-zone**
units publish only the refrigerator paths.

The fridge reports whole degrees in its own display unit (°C or °F); the plugin converts
to Kelvin for Signal K. The unit is read from the fridge's status; a fallback is set in
config until the first status arrives.

## Control (PUT)

When **Enable control** is on, the plugin registers PUT handlers so a Signal K client can
write the fridge over BLE:

- **`refrigerator.targetTemperature`** / **`freezer.targetTemperature`** — PUT a value in
  Kelvin → the plugin converts to the fridge's unit and sends a Set-Target frame. Each label
  is mapped back to the **correct physical zone** (BLE command `0x05` / `0x06`) from the
  current status, so setting "freezer" always hits the colder compartment.
- **`…​.state`** — PUT `on`/`off` (or `true`/`false`) → the plugin sends a bulk Set frame
  (BLE command `0x02`) that flips soft power without disturbing other settings.

Example (Signal K PUT over HTTP):

```
PUT /signalk/v1/api/vessels/self/environment/inside/refrigerator/targetTemperature
{ "value": 277.15 }      # 4 °C
```

With control disabled the plugin is strictly read-only.

## Finding the fridge's BLE MAC address

The fridge advertises a BLE name of **`WT-0001`**, or one starting with **`A1-` / `AK1-` /
`AK2-` / `AK3-`**. On the Signal K host (e.g. a Raspberry Pi):

```
bluetoothctl
  scan on          # watch for WT-0001 / A1-* / AK*  and note its MAC
  scan off
  exit
```

Put that MAC (e.g. `E4:5F:01:AA:BB:CC`) into the plugin config. You do **not** need to
pair or trust the device — the plugin connects directly.

## Install

Install the supported way — via the Signal K **Appstore** (search "alpicool"), or with npm
into your Signal K server:

```
npm install signalk-alpicool
```

Then enable and configure it in **Server → Plugin Config**. Do **not** hand-copy the plugin
into `node_modules`. See [INSTALL.md](INSTALL.md) for Docker/DBus specifics and troubleshooting.

## Configuration

| Setting | Default | Notes |
|---|---|---|
| Fridge BLE MAC address | — | Required. `AA:BB:CC:DD:EE:FF`. |
| Poll interval (seconds) | 30 | How often to query status (BLE `0x01`). Min 5. |
| Signal K path prefix — refrigerator (warmer zone) | `environment.inside.refrigerator` | Base for the warmer zone + state/mode. |
| Signal K path prefix — freezer (colder zone) | `environment.inside.freezer` | Dual-zone units only; base for the colder zone. |
| Battery id | `fridge` | `electrical.batteries.<id>` for voltage + state of charge. |
| Fridge temperature unit (fallback) | C | Used until the first status reveals the real unit. |
| Enable control (PUT → BLE) | off | Turn on to allow setting target/power over BLE. |

## Protocol

The Alpicool/Brass Monkey GATT protocol is a BLE-to-serial bridge: service `0x1234`, write
characteristic `0x1235`, notify characteristic `0x1236`; `FE FE`-framed binary commands with
a 16-bit sum checksum. The codec in [`lib/protocol.js`](lib/protocol.js) is ported from
[klightspeed/BrassMonkeyFridgeMonitor](https://github.com/klightspeed/BrassMonkeyFridgeMonitor)
(Python) and cross-checked against [johnelliott/alpicoold](https://github.com/johnelliott/alpicoold)
(Go). The codec has deterministic unit tests (`npm test`, no Bluetooth required).

## Status

**Verified live** on a dual-zone Alpicool: reads both zones + battery, and control (set
target on either zone, power on/off) works end-to-end over BLE. Codec has deterministic
unit tests (`npm test`, no Bluetooth). See the protocol gotchas below.

## License

MIT — see [LICENSE](LICENSE).

## Protocol gotchas (verified on real hardware, 2026-07-20)

Two things are essential and easy to miss (both cost real debugging time):

1. **BIND handshake.** After connecting you MUST send a BIND (`0x00`) frame before
   the fridge answers a QUERY. On some units the display shows `APP` and you press
   the pairing button once the first time. (Ref: Gruni22/alpicool_ha_ble.)
2. **Write-without-response.** The write characteristic `0x1235` only permits
   *write-without-response* (`command`). Using write-with-response (`request`) fails
   with `Write not permitted` and every poll silently drops.
3. **Fragmented + concatenated notifications.** A status arrives split across BLE
   notifications at the ATT MTU, and a single notification can concatenate an echo +
   a status. Reassemble by the `FE FE <len>` frame length (this plugin does).

Verified live on a dual-zone Alpicool (BLE name `A1-…`): temp/target/battery/state all
decode and publish to Signal K.
