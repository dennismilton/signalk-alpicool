# Installing signalk-alpicool

## 1. Install the plugin

Install the **supported** way — never by hand-copying into `node_modules`.

**Appstore (recommended):** Signal K server → **Appstore → Available**, search
`alpicool`, install, restart when prompted.

**npm:** from your Signal K server's data directory:

```
npm install signalk-alpicool
```

Restart the server, then open **Server → Plugin Config → Alpicool BLE fridge/freezer**.

## 2. Bluetooth access

The plugin uses the **Web Bluetooth API** via [webbluetooth](https://github.com/thegecko/webbluetooth)
(SimpleBLE — **BlueZ over DBus** on Linux; prebuilt binaries for linux x64/arm64).
It needs to reach the host's DBus system bus and a working BLE adapter.

**Bare-metal (Pi OS / Debian):** BlueZ is already present. Ensure the adapter is up:

```
hciconfig -a          # expect hci0 … UP RUNNING
bluetoothctl list     # expect a Controller [default]
```

The user running Signal K needs DBus access to BlueZ (the `bluetooth` group / a Polkit
rule usually already allows it on Pi OS).

**Docker:** the Signal K container must see the host DBus and Bluetooth. Mount the DBus
sockets and share the host network (or the bluetooth device) — for example:

```yaml
services:
  signalk:
    volumes:
      - /run/dbus:/run/dbus
      - /var/run/dbus:/var/run/dbus
    # BlueZ runs on the host; the container talks to it over the mounted DBus socket.
```

No raw HCI socket, `CAP_NET_RAW`, or `--privileged` is required — DBus is enough.

## 3. Find the fridge MAC

```
bluetoothctl
  scan on     # look for WT-0001 / A1-* / AK1-* / AK2-* / AK3-*
  scan off
  exit
```

Copy the MAC (`AA:BB:CC:DD:EE:FF`) into the plugin config. No pairing needed.

## 4. Configure + verify

1. Set the **MAC address**.
2. Leave **Enable control** off for a first read-only check.
3. Save/enable. Watch **Plugin Config** status: `Connecting…` → `Connected to fridge …`.
4. In **Data Browser**, confirm `environment.inside.refrigerator.temperature` and
   `electrical.batteries.fridge.voltage` update every poll interval.
5. To control the fridge, turn on **Enable control** and PUT to
   `environment.inside.refrigerator.targetTemperature` (Kelvin) or `…​.state` (`on`/`off`).

## Troubleshooting

- **`webbluetooth not available` in the log** — the native BLE dependency didn't install;
  reinstall the plugin (npm) so `webbluetooth` is present. On platforms without a prebuilt
  binary (e.g. 32-bit Pi OS) npm falls back to a local cmake build — use a 64-bit OS.
- **Stuck on `Connecting…`** — the MAC is wrong or the fridge is out of range/off. Re-scan
  with `bluetoothctl`. The plugin retries with backoff; it never crashes the server.
- **`fridge not connected` on a PUT** — wait for the status to read `Connected`; control
  writes require a live BLE link.
- **Bluetooth busy** — another process (a phone app, another BLE client) may hold the
  single connection the fridge allows. Disconnect it and let the plugin reconnect.

## Development / tests

The frame codec has deterministic unit tests that need **no Bluetooth**:

```
npm test          # node --test
```
