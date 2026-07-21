'use strict';

// BLE transport for the Alpicool fridge, over BlueZ via DBus (node-ble). Chosen
// over noble because the Signal K container already mounts /run/dbus +
// /var/run/dbus, so this needs no raw HCI socket / CAP_NET_RAW / root.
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

// Reject a promise if it doesn't settle within `ms` (node-ble's connect() never
// times out on its own, which can wedge the reconnect loop forever).
function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(`${label} timed out (${ms}ms)`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

class FridgeBLE extends EventEmitter {
  // opts: { mac, log, err, minBackoffMs, maxBackoffMs, discoverMs }
  constructor(opts) {
    super();
    this.mac = String(opts.mac || '').toUpperCase();
    this.log = opts.log || (() => {});
    this.err = opts.err || (() => {});
    this.minBackoffMs = opts.minBackoffMs || 3000;
    this.maxBackoffMs = opts.maxBackoffMs || 60000;
    this.discoverMs = opts.discoverMs || 20000;

    this._bt = null;        // { bluetooth, destroy } from createBluetooth()
    this._device = null;
    this._writeChar = null;
    this._notifyChar = null;
    this._backoff = this.minBackoffMs;
    this._stopped = false;
    this._reconnectTimer = null;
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
  }

  // Write a command frame to the fridge. The write char 0x1235 only permits
  // WRITE-WITHOUT-RESPONSE ('command'); 'request' fails with "Write not permitted".
  async write(buffer) {
    if (!this._writeChar) throw new Error('fridge not connected');
    await this._writeChar.writeValue(buffer, { type: 'command' });
  }

  async _teardown() {
    try {
      if (this._notifyChar) await this._notifyChar.stopNotifications().catch(() => {});
    } catch (e) { /* ignore */ }
    try {
      if (this._device) await this._device.disconnect().catch(() => {});
    } catch (e) { /* ignore */ }
    try {
      if (this._bt && this._bt.destroy) this._bt.destroy();
    } catch (e) { /* ignore */ }
    this._notifyChar = null;
    this._writeChar = null;
    this._device = null;
    this._bt = null;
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

  async _connectLoop() {
    if (this._stopped) return;
    // Lazy-require so `node --test` on the codec never needs the native DBus dep.
    let createBluetooth;
    try {
      ({ createBluetooth } = require('node-ble'));
    } catch (e) {
      this.err(`node-ble not available: ${e.message}`);
      return this._scheduleReconnect();
    }

    try {
      this._bt = createBluetooth();
      const adapter = await this._bt.bluetooth.defaultAdapter();
      if (!(await adapter.isDiscovering())) {
        await adapter.startDiscovery().catch(() => {});
      }
      this.log(`waiting for fridge ${this.mac} …`);
      this._device = await adapter.waitDevice(this.mac, this.discoverMs);

      // The fridge advertises intermittently. Do what the phone does: KEEP scanning
      // and retry the connect until an attempt coincides with an advert window.
      // (Stopping discovery connects to a stale cached entry → `operation timed out`;
      // connecting during a scan can transiently `le-connection-abort-by-local` — both
      // clear by simply retrying while discovery stays on.)
      let connected = false;
      for (let attempt = 1; attempt <= 25 && !connected; attempt++) {
        try {
          if (!(await adapter.isDiscovering())) await adapter.startDiscovery().catch(() => {});
          // node-ble's connect() has NO timeout: at boot-time adapter contention it
          // can await forever and starve this retry loop. Bound each attempt so the
          // loop actually cycles until an advert window frees the connection.
          await withTimeout(this._device.connect(), 12000, 'connect');
          connected = true;
        } catch (e) {
          if (attempt === 25) throw e;
          this.log(`connect retry ${attempt}/25 (${e.message})`);
          await this._device.disconnect().catch(() => {});   // clear the half-open attempt
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      const gatt = await this._device.gatt();
      const service = await gatt.getPrimaryService(SERVICE_UUID);
      this._writeChar = await service.getCharacteristic(WRITE_UUID);
      this._notifyChar = await service.getCharacteristic(NOTIFY_UUID);

      await this._notifyChar.startNotifications();
      this._notifyChar.on('valuechanged', (buf) => {
        try {
          this.emit('notify', Buffer.from(buf));
        } catch (e) {
          this.err(`notify handler error: ${e.message}`);
        }
      });

      // React to an unsolicited disconnect from the device side.
      if (typeof this._device.on === 'function') {
        this._device.on('disconnect', () => {
          if (this._stopped) return;
          this.log('fridge disconnected');
          this._teardown().finally(() => this._scheduleReconnect());
        });
      }

      this._backoff = this.minBackoffMs; // reset backoff on a good connection
      this.connected = true;
      this.log(`connected to fridge ${this.mac}`);
      this.emit('connected');
    } catch (e) {
      this.err(`BLE connect failed: ${e.message}`);
      await this._teardown();
      this._scheduleReconnect();
    }
  }
}

module.exports = { FridgeBLE, SERVICE_UUID, WRITE_UUID, NOTIFY_UUID };
