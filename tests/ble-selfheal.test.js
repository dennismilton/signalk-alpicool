'use strict';

// The failure these guard against: BlueZ (a host daemon that outlives the
// plugin process) still holds the fridge's single BLE connection after an
// unclean shutdown. A connected device never advertises, so every scan times
// out forever — the plugin looks "enabled" and publishes nothing until someone
// runs `bluetoothctl disconnect` by hand. FridgeBLE must therefore (a) release
// any existing link BEFORE scanning, (b) release the link deterministically on
// stop, and (c) name the condition when it cannot clear it. All with fakes —
// no Bluetooth, no sleeps.

const test = require('node:test');
const assert = require('node:assert');
const { FridgeBLE, WRITE_UUID, NOTIFY_UUID } = require('../lib/ble.js');

const MAC = 'AA:BB:CC:DD:EE:FF';

// Fake webbluetooth module: a scan immediately "finds" a fridge whose GATT
// calls all succeed. Every step is appended to `log` so tests can assert order.
function makeFakeWb(log) {
  const char = () => ({
    addEventListener() {},
    removeEventListener() {},
    async startNotifications() { log.push('startNotifications'); },
    async stopNotifications() {},
    async writeValueWithoutResponse() {},
  });
  const chars = { [WRITE_UUID]: char(), [NOTIFY_UUID]: char() };
  const service = { getCharacteristic: async (uuid) => chars[uuid] };
  const device = {
    id: MAC,
    addEventListener() {},
    removeEventListener() {},
  };
  device.gatt = {
    connected: false,
    async connect() { log.push('gatt.connect'); device.gatt.connected = true; },
    disconnect() { log.push('gatt.disconnect'); device.gatt.connected = false; },
    getPrimaryService: async () => service,
  };
  class Bluetooth {
    constructor() {}
    async requestDevice() { log.push('scan'); return device; }
    cancelRequest() {}
  }
  return { Bluetooth };
}

// Fake lib/bluez: scripted releaseIfConnected results (first call gets
// results[0], second results[1], …; the last one repeats).
function makeFakeBluez(log, results) {
  let n = 0;
  return {
    async releaseIfConnected(mac) {
      log.push('bluez.release');
      const r = results[Math.min(n++, results.length - 1)];
      return Object.assign(
        { checked: true, wasConnected: false, released: false, adapter: null, detail: null }, r);
    },
  };
}

test('an already-connected fridge is released BEFORE scanning, then connects', async () => {
  const log = [];
  const bluez = makeFakeBluez(log, [{ wasConnected: true, released: true, adapter: 'hci0' }, {}]);
  const ble = new FridgeBLE({ mac: MAC, bluez, webbluetooth: makeFakeWb(log), minBackoffMs: 60000 });
  const staleEvents = [];
  ble.on('staleLink', (r) => staleEvents.push(r));
  const connected = new Promise((resolve) => ble.on('connected', resolve));
  ble.start();
  await connected;

  assert.ok(log.indexOf('bluez.release') >= 0, 'the BlueZ check must run');
  assert.ok(log.indexOf('bluez.release') < log.indexOf('scan'),
    'the stale link must be released BEFORE the scan — a connected device never advertises');
  assert.strictEqual(staleEvents.length, 1, 'the stale link must be reported');
  assert.strictEqual(staleEvents[0].released, true);
  assert.strictEqual(ble.connected, true, 'and the connect must then succeed');
  await ble.stop();
});

test('a clean stop tears the GATT link down AND releases it via BlueZ', async () => {
  const log = [];
  const bluez = makeFakeBluez(log, [{}]);
  const ble = new FridgeBLE({ mac: MAC, bluez, webbluetooth: makeFakeWb(log), minBackoffMs: 60000 });
  const connected = new Promise((resolve) => ble.on('connected', resolve));
  ble.start();
  await connected;

  await ble.stop();
  assert.ok(log.includes('gatt.disconnect'), 'stop must disconnect the GATT link');
  const releases = log.filter((e) => e === 'bluez.release');
  assert.strictEqual(releases.length, 2,
    'stop must ALSO ask BlueZ directly (gatt.disconnect is fire-and-forget in webbluetooth)');
  assert.ok(log.lastIndexOf('bluez.release') > log.indexOf('gatt.disconnect'),
    'the deterministic BlueZ release happens after the GATT teardown');
  assert.strictEqual(ble.connected, false);
});

test('an unreleasable stale link is NAMED in the connect failure, not a bare scan timeout', async () => {
  const log = [];
  const errors = [];
  const bluez = makeFakeBluez(log, [{ wasConnected: true, released: false, detail: 'Operation failed' }]);
  // A scan that times out — exactly what an already-connected fridge produces.
  class Bluetooth {
    constructor() {}
    async requestDevice() { throw new Error('scan timed out (25000ms)'); }
    cancelRequest() {}
  }
  const ble = new FridgeBLE({
    mac: MAC, bluez, webbluetooth: { Bluetooth },
    minBackoffMs: 60000, err: (m) => errors.push(m),
  });
  const staleEvents = [];
  ble.on('staleLink', (r) => staleEvents.push(r));
  const failed = new Promise((resolve) => ble.on('connectFailed', resolve));
  ble.start();
  await failed;

  assert.strictEqual(staleEvents.length, 1);
  assert.strictEqual(staleEvents[0].released, false);
  assert.ok(errors.some((m) => /ALREADY CONNECTED/.test(m)),
    `the failure must say the fridge is already connected, got: ${JSON.stringify(errors)}`);
  await ble.stop();
});
