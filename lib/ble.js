'use strict';

// BLE transport for the Alpicool fridge, using the Web Bluetooth API via the
// `webbluetooth` module (SimpleBLE). On Linux SimpleBLE talks to BlueZ over
// DBus, so — like the previous node-ble transport — this works inside the
// Signal K container that mounts /run/dbus + /var/run/dbus, with no raw HCI
// socket / CAP_NET_RAW / root. (node-ble was dropped because it hard-depends on
// the unmaintained dbus-next, whose dependency tree carries npm security
// advisories that flagged this plugin in the Signal K appstore.)
//
// Responsibilities: connect to the fridge by MAC, subscribe to notify char
// 0x1236, expose write() to write char 0x1235, and reconnect with backoff on
// drop. Emits: 'notify' (raw Buffer frame), 'connected', 'disconnected',
// 'error'. Never throws out of the reconnect loop — a BLE failure must not crash
// the Signal K server.

const EventEmitter = require('events');

const SERVICE_UUID = '00001234-0000-1000-8000-00805f9b34fb';
const WRITE_UUID = '00001235-0000-1000-8000-00805f9b34fb';
const NOTIFY_UUID = '00001236-0000-1000-8000-00805f9b34fb';

// Reject a promise if it doesn't settle within `ms` (a wedged connect attempt
// must not starve the reconnect loop).
function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(`${label} timed out (${ms}ms)`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

// Device ids differ per platform (MAC on Linux, UUID elsewhere) — compare on
// hex digits only so 'E4:5F:01:AA:BB:CC' matches 'e45f01aabbcc'.
function normalizeId(id) {
  return String(id || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
}

class FridgeBLE extends EventEmitter {
  // opts: { mac, log, err, minBackoffMs, maxBackoffMs, discoverMs,
  //         bluez, webbluetooth — injectable for tests }
  constructor(opts) {
    super();
    this.mac = String(opts.mac || '').toUpperCase();
    this.log = opts.log || (() => {});
    this.err = opts.err || (() => {});
    this.minBackoffMs = opts.minBackoffMs || 3000;
    this.maxBackoffMs = opts.maxBackoffMs || 60000;
    this.discoverMs = opts.discoverMs || 20000;
    this._bluez = opts.bluez || require('./bluez');
    this._wbModule = opts.webbluetooth || null;
    // Result of the last pre-scan BlueZ check — lets the connect-failure path
    // name "already connected" instead of a misleading bare "scan timed out".
    this.staleLink = null;

    this._bluetooth = null;
    this._device = null;
    this._writeChar = null;
    this._notifyChar = null;
    this._onValueChanged = null;
    this._onGattDisconnected = null;
    this._backoff = this.minBackoffMs;
    this._stopped = false;
    this._reconnectTimer = null;
    this._connectFails = 0;   // consecutive failed connect cycles
    this.connected = false;
  }

  start() {
    this._stopped = false;
    this._connectLoop();
  }

  async stop() {
    this._stopped = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    await this._teardown();
    // gatt.disconnect() inside _teardown is fire-and-forget in webbluetooth:
    // the underlying BlueZ Disconnect is neither awaited nor error-checked, so
    // "stopped cleanly" does not guarantee the link is down. Ask BlueZ
    // directly and WAIT, so an ordinary stop/restart can never orphan the
    // fridge's single BLE connection. (A SIGKILL still can — that is what the
    // pre-scan self-heal in _connectLoop covers on the next start.)
    try {
      const res = await this._bluez.releaseIfConnected(this.mac);
      if (res.wasConnected && res.released) this.log(`released BLE link to ${this.mac} on stop`);
    } catch (e) { /* best effort — the next start self-heals */ }
  }

  // Tear the link down and re-enter the reconnect loop. Used by the data
  // watchdog when the socket is nominally up but no status frames arrive —
  // the one failure the 'gattserverdisconnected' event can never report.
  async forceReconnect() {
    if (this._stopped) return;
    await this._teardown();
    this._scheduleReconnect();
  }

  // Write a command frame to the fridge. The write char 0x1235 only permits
  // WRITE-WITHOUT-RESPONSE; a write-with-response fails with "Write not permitted".
  async write(buffer) {
    if (!this._writeChar) throw new Error('fridge not connected');
    // Pass an exact-sized ArrayBuffer, never a Node Buffer: webbluetooth uses
    // `value.buffer` ignoring byteOffset/byteLength, and pooled Buffers share an
    // 8KB slab — the fridge would receive the whole slab and drop the link.
    await this._writeChar.writeValueWithoutResponse(Uint8Array.from(buffer).buffer);
  }

  async _teardown() {
    try {
      // Abort a requestDevice() scan that may still be in flight.
      if (this._bluetooth) this._bluetooth.cancelRequest();
    } catch (e) { /* ignore */ }
    try {
      if (this._notifyChar) {
        if (this._onValueChanged) {
          this._notifyChar.removeEventListener('characteristicvaluechanged', this._onValueChanged);
        }
        await this._notifyChar.stopNotifications().catch(() => {});
      }
    } catch (e) { /* ignore */ }
    try {
      if (this._device) {
        if (this._onGattDisconnected) {
          this._device.removeEventListener('gattserverdisconnected', this._onGattDisconnected);
        }
        if (this._device.gatt && this._device.gatt.connected) this._device.gatt.disconnect();
      }
    } catch (e) { /* ignore */ }
    this._notifyChar = null;
    this._writeChar = null;
    this._device = null;
    this._onValueChanged = null;
    this._onGattDisconnected = null;
    if (this.connected) {
      this.connected = false;
      this.emit('disconnected');
    }
  }

  _scheduleReconnect() {
    if (this._stopped) return;
    const delay = this._backoff;
    this._backoff = Math.min(this._backoff * 2, this.maxBackoffMs);
    this.log(`BLE reconnect in ${Math.round(delay / 1000)}s`);
    this._reconnectTimer = setTimeout(() => this._connectLoop(), delay);
  }

  // SELF-HEAL: if BlueZ (a host daemon that outlives this process) still holds
  // a connection to the fridge — orphaned by a previous process that was
  // killed rather than stopped — no scan will ever see it, because a connected
  // device does not advertise. Ask BlueZ directly and release the link before
  // scanning. Defends against the state we FIND, not the state we hoped for —
  // same philosophy as the data watchdog. Safe by construction: BlueZ only
  // knows links made through THIS host's adapter, so this can never kick the
  // owner's phone (that link lives on the phone, not here).
  async _releaseStaleLink() {
    this.staleLink = null;
    try {
      const res = await withTimeout(
        this._bluez.releaseIfConnected(this.mac), 30000, 'stale-link check');
      this.staleLink = res;
      if (res.wasConnected) {
        if (res.released) {
          this.err(`fridge ${this.mac} was already connected on this host's Bluetooth `
            + '(a link orphaned by an earlier run) — released it, connecting fresh');
        } else {
          this.err(`fridge ${this.mac} is already connected on this host's Bluetooth and the `
            + `link could not be released (${res.detail}) — scans cannot see it until it is cleared`);
        }
        this.emit('staleLink', res);
      } else if (!res.checked && res.detail) {
        this.log(`stale-link check skipped: ${res.detail}`);
      }
    } catch (e) {
      this.log(`stale-link check failed: ${e.message}`);
    }
  }

  async _connectLoop() {
    if (this._stopped) return;
    // Lazy-require so `node --test` on the codec never needs the native BLE dep.
    let Bluetooth;
    if (this._wbModule) {
      ({ Bluetooth } = this._wbModule);
    } else {
      try {
        ({ Bluetooth } = require('webbluetooth'));
      } catch (e) {
        this.err(`webbluetooth not available: ${e.message}`);
        return this._scheduleReconnect();
      }
    }

    await this._releaseStaleLink();
    if (this._stopped) return;

    try {
      if (!this._bluetooth) {
        const wantedId = normalizeId(this.mac);
        this._bluetooth = new Bluetooth({
          scanTime: this.discoverMs / 1000,
          // Select our fridge by MAC instead of by advertised name/service.
          deviceFound: (device) => normalizeId(device.id) === wantedId,
        });
      }

      this.log(`scanning for fridge ${this.mac} …`);
      // requestDevice() must be raced against our own timeout: with
      // `acceptAllDevices` webbluetooth sets its internal `found` flag for ANY
      // advertising device — before our `deviceFound` MAC filter has a say
      // (dist/bluetooth.js: `if (deviceInfo) { found = true; … }`). So when the
      // scan window ends its scanner timeout calls cancelRequest() but skips the
      // `if (!found) reject(…)`, and the promise settles NEVER. On a boat there
      // is always some other beacon in range, so a single scan window that the
      // fridge misses would wedge this await forever: no reject, no reconnect,
      // no log — the plugin goes silently dead until Signal K restarts.
      this._device = await withTimeout(
        this._bluetooth.requestDevice({
          acceptAllDevices: true,
          optionalServices: [SERVICE_UUID],
        }),
        this.discoverMs + 5000,
        'scan',
      );

      // The fridge advertises intermittently. Do what the phone does: retry the
      // connect until an attempt coincides with an advert window.
      let connected = false;
      for (let attempt = 1; attempt <= 25 && !connected; attempt++) {
        try {
          await withTimeout(this._device.gatt.connect(), 12000, 'connect');
          connected = true;
        } catch (e) {
          if (attempt === 25) throw e;
          this.log(`connect retry ${attempt}/25 (${e.message})`);
          try {
            this._device.gatt.disconnect();   // clear the half-open attempt
          } catch (e2) { /* ignore */ }
          await new Promise((r) => setTimeout(r, 1000));
        }
      }

      // Same hang class as the scan bug fixed in 0.2.1: every one of these
      // awaits a promise the BLE stack may simply never settle (a device that
      // drops mid-GATT leaves discovery hanging with no error), and an unsettled
      // promise here wedges the plugin dead until the server restarts — no
      // backoff, no reconnect, no log line. Left untimed in 0.2.1 only because
      // it had not been OBSERVED failing; closing it now rather than waiting for
      // a silent night on the boat.
      const service = await withTimeout(
        this._device.gatt.getPrimaryService(SERVICE_UUID), 10000, 'getPrimaryService');
      this._writeChar = await withTimeout(
        service.getCharacteristic(WRITE_UUID), 10000, 'getCharacteristic(write)');
      this._notifyChar = await withTimeout(
        service.getCharacteristic(NOTIFY_UUID), 10000, 'getCharacteristic(notify)');

      this._onValueChanged = (event) => {
        try {
          const dv = event.target.value;   // DataView per the Web Bluetooth spec
          this.emit('notify', Buffer.from(dv.buffer, dv.byteOffset, dv.byteLength));
        } catch (e) {
          this.err(`notify handler error: ${e.message}`);
        }
      };
      this._notifyChar.addEventListener('characteristicvaluechanged', this._onValueChanged);
      await withTimeout(
        this._notifyChar.startNotifications(), 10000, 'startNotifications');

      // React to an unsolicited disconnect from the device side.
      this._onGattDisconnected = () => {
        if (this._stopped) return;
        this.log('fridge disconnected');
        this._teardown().finally(() => this._scheduleReconnect());
      };
      this._device.addEventListener('gattserverdisconnected', this._onGattDisconnected);

      this._backoff = this.minBackoffMs; // reset backoff on a good connection
      this._connectFails = 0;
      this.connected = true;
      this.log(`connected to fridge ${this.mac}`);
      this.emit('connected');
    } catch (e) {
      let detail = e.message;
      if (this.staleLink && this.staleLink.wasConnected && !this.staleLink.released) {
        // Without this sentence, the owner goes hunting for a "missing" fridge
        // that is sitting there connected the whole time.
        detail += ' — the fridge is ALREADY CONNECTED on this host\'s Bluetooth (an orphaned '
          + 'link that could not be released); a connected device never advertises, so scans cannot find it';
      }
      this.err(`BLE connect failed: ${detail}`);
      // The streak lets the owner distinguish "one missed advert window" from
      // "cannot connect at all" (e.g. another device holds the fridge's single
      // BLE connection) and say so in its status.
      this._connectFails += 1;
      this.emit('connectFailed', this._connectFails, e);
      await this._teardown();
      this._scheduleReconnect();
    }
  }
}

module.exports = { FridgeBLE, withTimeout, SERVICE_UUID, WRITE_UUID, NOTIFY_UUID };
