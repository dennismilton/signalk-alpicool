'use strict';

// lib/bluez.js exists because webbluetooth/SimpleBLE cannot see a device that
// is already connected (it neither advertises nor is paired) — the exact state
// a killed plugin process leaves behind in BlueZ. These tests drive the full
// releaseIfConnected() flow against a scripted fake D-Bus daemon (no real
// Bluetooth, no real sockets), plus wire-level vectors for the marshalling,
// with the same intent as the FE FE codec tests: the protocol code is pure and
// must be provably right without hardware.

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { releaseIfConnected, _wire } = require('../lib/bluez.js');

const MAC = '5A:8C:82:30:08:A8';
const DEV_PATH = '/org/bluez/hci0/dev_5A_8C_82_30_08_A8';

// --- wire-level vectors -----------------------------------------------------

test('a method call with a two-string body round-trips through the parser', () => {
  const body = _wire.marshalStrings('org.bluez.Device1', 'Connected');
  const buf = _wire.buildMessage({
    type: _wire.TYPE.CALL, serial: 7,
    path: DEV_PATH, iface: 'org.freedesktop.DBus.Properties', member: 'Get',
    destination: 'org.bluez', signature: 'ss', body,
  });
  assert.strictEqual(buf[0], 0x6c, 'endianness marker must be little-endian');
  assert.strictEqual(buf[3], 1, 'protocol version must be 1');
  const msg = _wire.parseMessage(buf);
  assert.strictEqual(msg.type, _wire.TYPE.CALL);
  assert.strictEqual(msg.serial, 7);
  assert.strictEqual(msg.fields[_wire.FIELD.PATH], DEV_PATH);
  assert.strictEqual(msg.fields[_wire.FIELD.MEMBER], 'Get');
  assert.strictEqual(msg.fields[_wire.FIELD.DESTINATION], 'org.bluez');
  assert.strictEqual(msg.fields[_wire.FIELD.SIGNATURE], 'ss');
  const r = new _wire.Reader(msg.body);
  assert.strictEqual(r.string(), 'org.bluez.Device1');
  assert.strictEqual(r.string(), 'Connected');
});

test('a bodiless call parses with no signature field and 8-aligned header', () => {
  const buf = _wire.buildMessage({
    type: _wire.TYPE.CALL, serial: 1,
    path: '/org/freedesktop/DBus', iface: 'org.freedesktop.DBus',
    member: 'Hello', destination: 'org.freedesktop.DBus',
  });
  assert.strictEqual(buf.length % 8, 0, 'a header with no body must end on an 8-byte boundary');
  const msg = _wire.parseMessage(buf);
  assert.strictEqual(msg.fields[_wire.FIELD.SIGNATURE], undefined);
  assert.strictEqual(msg.body.length, 0);
});

test('messageLength frames a stream: null while partial, exact once complete', () => {
  const buf = _wire.buildMessage({
    type: _wire.TYPE.CALL, serial: 3, path: '/org/bluez',
    iface: 'org.freedesktop.DBus.Introspectable', member: 'Introspect',
    destination: 'org.bluez',
  });
  assert.strictEqual(_wire.messageLength(buf.slice(0, 15)), null, 'cannot frame before 16 header bytes');
  assert.strictEqual(_wire.messageLength(buf), buf.length);
  const two = Buffer.concat([buf, buf]);
  assert.strictEqual(_wire.messageLength(two), buf.length, 'must frame only the FIRST message');
});

test('variant booleans decode both ways and reject a wrong signature', () => {
  for (const v of [true, false]) {
    const w = new _wire.Writer();
    w.signature('b');
    w.u32(v ? 1 : 0);
    assert.strictEqual(_wire.readVariantBoolean(w.buffer()), v);
  }
  const w = new _wire.Writer();
  w.signature('s');
  w.string('nope');
  assert.throws(() => _wire.readVariantBoolean(w.buffer()), /expected variant 'b'/);
});

test('devicePathFor builds the BlueZ object path from any MAC case', () => {
  assert.strictEqual(_wire.devicePathFor('hci0', '5a:8c:82:30:08:a8'), DEV_PATH);
});

// --- scripted fake D-Bus daemon ----------------------------------------------

// Stands in for the socket to the system bus: answers AUTH, Hello, the
// /org/bluez Introspect (one adapter, hci0), Properties.Get(Connected) and
// Device1.Disconnect according to the scenario.
class FakeDaemon extends EventEmitter {
  // scenario: { connected: true|false|undefined (undefined = BlueZ has no such
  //             device), disconnectFails, rejectAuth }
  constructor(scenario) {
    super();
    this.scenario = scenario;
    this.calls = [];
    this._begun = false;
    this._buf = Buffer.alloc(0);
    this.destroyed = false;
  }

  write(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (!this._begun) {
      const text = buf.toString('ascii');
      if (text.includes('AUTH')) {
        const line = this.scenario.rejectAuth ? 'REJECTED EXTERNAL\r\n' : 'OK 1234abcd5678\r\n';
        setImmediate(() => { if (!this.destroyed) this.emit('data', Buffer.from(line)); });
      }
      if (text.includes('BEGIN')) this._begun = true;
      return true;
    }
    this._buf = Buffer.concat([this._buf, buf]);
    for (;;) {
      const len = _wire.messageLength(this._buf);
      if (len === null || this._buf.length < len) return true;
      const msg = _wire.parseMessage(this._buf.slice(0, len));
      this._buf = this._buf.slice(len);
      this._reply(msg);
    }
  }

  destroy() {
    this.destroyed = true;
    this.emit('close');
  }

  _send(m) {
    setImmediate(() => { if (!this.destroyed) this.emit('data', _wire.buildMessage(m)); });
  }

  _reply(msg) {
    const member = msg.fields[_wire.FIELD.MEMBER];
    const path = msg.fields[_wire.FIELD.PATH];
    this.calls.push({ member, path });
    if (member === 'Hello') {
      this._send({ type: _wire.TYPE.RETURN, serial: 900, replySerial: msg.serial,
        signature: 's', body: _wire.marshalStrings(':1.42') });
    } else if (member === 'Introspect') {
      this._send({ type: _wire.TYPE.RETURN, serial: 901, replySerial: msg.serial,
        signature: 's', body: _wire.marshalStrings('<node><node name="hci0"/></node>') });
    } else if (member === 'Get') {
      if (this.scenario.connected === undefined) {
        this._send({ type: _wire.TYPE.ERROR, serial: 902, replySerial: msg.serial,
          errorName: 'org.freedesktop.DBus.Error.UnknownObject',
          signature: 's', body: _wire.marshalStrings('Unknown object') });
      } else {
        const w = new _wire.Writer();
        w.signature('b');
        w.u32(this.scenario.connected ? 1 : 0);
        this._send({ type: _wire.TYPE.RETURN, serial: 903, replySerial: msg.serial,
          signature: 'v', body: w.buffer() });
      }
    } else if (member === 'Disconnect') {
      if (this.scenario.disconnectFails) {
        this._send({ type: _wire.TYPE.ERROR, serial: 904, replySerial: msg.serial,
          errorName: 'org.bluez.Error.Failed',
          signature: 's', body: _wire.marshalStrings('Operation failed') });
      } else {
        this.scenario.connected = false;
        this._send({ type: _wire.TYPE.RETURN, serial: 905, replySerial: msg.serial });
      }
    }
  }
}

function optsFor(daemon, extra) {
  return Object.assign({
    platform: 'linux', socketPath: '/fake/system_bus_socket', uid: 0,
    connect: () => daemon, timeoutMs: 1000,
  }, extra);
}

// --- releaseIfConnected flows -------------------------------------------------

test('an orphaned connection is found and released', async () => {
  const daemon = new FakeDaemon({ connected: true });
  const res = await releaseIfConnected(MAC, optsFor(daemon));
  assert.strictEqual(res.checked, true);
  assert.strictEqual(res.wasConnected, true);
  assert.strictEqual(res.released, true);
  assert.strictEqual(res.adapter, 'hci0');
  const disc = daemon.calls.find((c) => c.member === 'Disconnect');
  assert.ok(disc, 'Device1.Disconnect must be called');
  assert.strictEqual(disc.path, DEV_PATH, 'must disconnect the RIGHT device object');
});

test('a device BlueZ knows but is not connected is left alone', async () => {
  const daemon = new FakeDaemon({ connected: false });
  const res = await releaseIfConnected(MAC, optsFor(daemon));
  assert.strictEqual(res.checked, true);
  assert.strictEqual(res.wasConnected, false);
  assert.ok(!daemon.calls.some((c) => c.member === 'Disconnect'),
    'must never call Disconnect on a device that is not connected');
});

test('a device BlueZ has never seen reports no connection', async () => {
  const daemon = new FakeDaemon({ connected: undefined });
  const res = await releaseIfConnected(MAC, optsFor(daemon));
  assert.strictEqual(res.checked, true);
  assert.strictEqual(res.wasConnected, false);
});

test('a Disconnect failure is reported, not swallowed', async () => {
  const daemon = new FakeDaemon({ connected: true, disconnectFails: true });
  const res = await releaseIfConnected(MAC, optsFor(daemon));
  assert.strictEqual(res.wasConnected, true);
  assert.strictEqual(res.released, false);
  assert.match(res.detail, /org\.bluez\.Error\.Failed/);
});

test('non-Linux platforms skip the check without touching a socket', async () => {
  let connected = false;
  const res = await releaseIfConnected(MAC, {
    platform: 'darwin',
    connect: () => { connected = true; return new FakeDaemon({}); },
  });
  assert.strictEqual(res.checked, false);
  assert.match(res.detail, /Linux/);
  assert.strictEqual(connected, false);
});

test('an auth rejection yields checked:false with the reason', async () => {
  const daemon = new FakeDaemon({ rejectAuth: true });
  const res = await releaseIfConnected(MAC, optsFor(daemon));
  assert.strictEqual(res.checked, false);
  assert.match(res.detail, /auth failed/);
});
