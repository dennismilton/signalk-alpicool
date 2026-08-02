# signalk-alpicool — developer notes

Signal K plugin for Alpicool / Brass Monkey (K25-board) BLE compressor fridges.
User-facing docs: [README.md](README.md), [INSTALL.md](INSTALL.md).

## Layout

- `index.js` — plugin lifecycle, Signal K deltas/meta, PUT handlers, poll loop,
  data watchdog wiring, plugin status.
- `lib/protocol.js` — the `FE FE` frame codec (build query/set/bind, parse notify,
  checksum, `FrameReassembler`). Pure functions, no BLE.
- `lib/ble.js` — transport: webbluetooth (SimpleBLE → BlueZ/DBus on Linux), scan by
  MAC, reconnect with backoff, `withTimeout` around every GATT call, `forceReconnect()`.
- `lib/watchdog.js` — `DataWatchdog`: staleness detection over parsed status frames,
  injectable clock/timers for tests.
- `tests/` + `timeout.test.js` — `npm test` (`node --test`), no Bluetooth hardware
  needed, no real sleeps.

## Invariants — break these and the plugin fails silently on real hardware

1. **Write-without-response only.** Char `0x1235` rejects write-with-response
   ("Write not permitted"); every poll would silently drop.
2. **Exact-sized ArrayBuffer on write.** webbluetooth reads `value.buffer` ignoring
   byteOffset/byteLength; a pooled Node Buffer sends the whole 8 KB slab and the
   fridge drops the link.
3. **BIND (`0x00`) is a fallback, not a handshake.** Sent at most once per connection,
   only if no status arrives within 6 s. Unconditional BIND makes the fridge display
   `APP` and nag the owner on every reconnect.
4. **Every BLE promise gets a timeout.** The stack can leave scan/connect/GATT
   promises unsettled forever; an untimed await wedges the plugin with no log line.
5. **Defend the data, not just the socket.** The link can stay nominally connected
   while the fridge stops answering — no `disconnected` event ever fires. The
   `DataWatchdog` (armed per connection, 3× poll interval budget measured from
   connect-or-last-frame, grace beyond one interval capped at 5 min — see
   `staleThresholdMs`) forces a disconnect so the backoff loop can recover. The
   plugin status must reflect data freshness; after 3 blind reconnect cycles it must
   go to `setPluginError`, and recover on the next parsed frame.
6. **One BLE connection per fridge — hardware constraint.** The phone app holding the
   connection makes every connect fail; status must name this case, not loop silently.
7. **Never throw out of the reconnect loop** — a BLE failure must not crash the
   Signal K server.
8. **Notify frames fragment and concatenate.** Reassemble by `FE FE <len>` before
   parsing; reset the reassembler per connection.

## Testing

`npm test`. Codec tests use known reference vectors; watchdog tests drive a fake
clock (injected `now`/`setInterval`/`clearInterval`) — keep it that way so the suite
stays fast and deterministic. Anything touching timing must be testable without
real sleeps.
