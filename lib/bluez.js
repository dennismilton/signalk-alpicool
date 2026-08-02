'use strict';

// Minimal BlueZ D-Bus client — just enough to ask the host's BlueZ whether the
// fridge is ALREADY connected and, if so, release that link.
//
// Why this exists: BlueZ is a host daemon and OUTLIVES this process (in a
// container it is reached over the mounted system-bus socket). A plugin
// process that dies without a clean stop leaves BlueZ holding the fridge's
// single BLE connection — and a connected device does not advertise, so every
// scan after that times out forever ("scan timed out" while `bluetoothctl
// info` shows Connected: yes). webbluetooth/SimpleBLE cannot even SEE that
// state: it only surfaces devices that advertise (scan results) or are paired
// (`pairedPeripherals`), and an orphaned Alpicool link is neither. Asking
// BlueZ directly over D-Bus is the only in-process way to detect and clear it.
//
// Why hand-rolled: the node D-Bus libraries are the unmaintained advisory
// chain this plugin escaped in 0.2.0 (node-ble → dbus-next), and the need here
// is four fixed method calls with trivial signatures (Hello, Introspect,
// Properties.Get "ss", Device1.Disconnect). So this speaks the D-Bus wire
// protocol directly over the unix socket: pure marshal/unmarshal functions,
// unit-tested like the FE FE codec, zero dependencies.
//
// Scope guard: BlueZ's Device1.Connected only reflects links made through
// THIS host's adapter. A phone holding the fridge is a different machine and
// never shows up here — so releasing a link found here can only ever kick a
// process on this same host (almost always our own dead predecessor), never
// the owner's phone.

const net = require('net');
const fs = require('fs');

const TYPE = { CALL: 1, RETURN: 2, ERROR: 3, SIGNAL: 4 };
const FIELD = {
  PATH: 1, INTERFACE: 2, MEMBER: 3, ERROR_NAME: 4,
  REPLY_SERIAL: 5, DESTINATION: 6, SENDER: 7, SIGNATURE: 8,
};
const LITTLE_ENDIAN = 0x6c; // 'l' — the only endianness we speak (Pi + x86)

// --- wire marshalling -------------------------------------------------------

class Writer {
  constructor() { this.bytes = []; }
  get length() { return this.bytes.length; }
  align(n) { while (this.bytes.length % n) this.bytes.push(0); }
  u8(v) { this.bytes.push(v & 0xff); }
  u32(v) {
    this.align(4);
    this.bytes.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  }
  string(s) {
    const b = Buffer.from(String(s), 'utf8');
    this.u32(b.length);
    for (const x of b) this.bytes.push(x);
    this.bytes.push(0);
  }
  signature(s) {
    const b = Buffer.from(String(s), 'utf8');
    this.u8(b.length);
    for (const x of b) this.bytes.push(x);
    this.bytes.push(0);
  }
  buffer() { return Buffer.from(this.bytes); }
}

class Reader {
  constructor(buf) { this.buf = buf; this.pos = 0; }
  align(n) { this.pos = Math.ceil(this.pos / n) * n; }
  u8() { return this.buf[this.pos++]; }
  u32() {
    this.align(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  string() {
    const len = this.u32();
    const s = this.buf.toString('utf8', this.pos, this.pos + len);
    this.pos += len + 1; // skip the NUL terminator
    return s;
  }
  signature() {
    const len = this.u8();
    const s = this.buf.toString('utf8', this.pos, this.pos + len);
    this.pos += len + 1;
    return s;
  }
}

// Marshal consecutive strings — enough for every body we send ('ss').
function marshalStrings(...strs) {
  const w = new Writer();
  for (const s of strs) w.string(s);
  return w.buffer();
}

// Build a complete message. m: { type, serial, path, iface, member,
// destination, errorName, replySerial, signature, body }.
function buildMessage(m) {
  const body = m.body || Buffer.alloc(0);
  const fields = [];
  if (m.path) fields.push([FIELD.PATH, 'o', m.path]);
  if (m.iface) fields.push([FIELD.INTERFACE, 's', m.iface]);
  if (m.member) fields.push([FIELD.MEMBER, 's', m.member]);
  if (m.errorName) fields.push([FIELD.ERROR_NAME, 's', m.errorName]);
  if (m.replySerial !== undefined) fields.push([FIELD.REPLY_SERIAL, 'u', m.replySerial]);
  if (m.destination) fields.push([FIELD.DESTINATION, 's', m.destination]);
  if (body.length) fields.push([FIELD.SIGNATURE, 'g', m.signature]);

  const w = new Writer();
  w.u8(LITTLE_ENDIAN);
  w.u8(m.type);
  w.u8(0); // flags
  w.u8(1); // protocol version
  w.u32(body.length);
  w.u32(m.serial);
  w.u32(0); // header-fields array length — patched below (content starts at 16, already 8-aligned)
  const fieldsStart = w.length;
  for (const [code, sig, value] of fields) {
    w.align(8); // array of STRUCT — each element 8-aligned
    w.u8(code);
    w.signature(sig); // the variant's signature
    if (sig === 'u') w.u32(value);
    else if (sig === 'g') w.signature(value);
    else w.string(value); // 's' and 'o' marshal identically
  }
  const fieldsLen = w.length - fieldsStart;
  w.align(8); // header always ends on an 8-byte boundary before the body
  const buf = Buffer.concat([w.buffer(), body]);
  buf.writeUInt32LE(fieldsLen, 12);
  return buf;
}

// Total length of the first message in buf, or null if not yet determinable.
function messageLength(buf) {
  if (buf.length < 16) return null;
  const bodyLen = buf.readUInt32LE(4);
  const fieldsLen = buf.readUInt32LE(12);
  const headerLen = Math.ceil((16 + fieldsLen) / 8) * 8;
  return headerLen + bodyLen;
}

function parseMessage(buf) {
  const r = new Reader(buf);
  const endian = r.u8();
  if (endian !== LITTLE_ENDIAN) throw new Error('big-endian D-Bus peer not supported');
  const type = r.u8();
  r.u8(); // flags
  r.u8(); // version
  const bodyLen = r.u32();
  const serial = r.u32();
  const fieldsLen = r.u32();
  const fieldsEnd = r.pos + fieldsLen;
  const fields = {};
  while (r.pos < fieldsEnd) {
    r.align(8);
    if (r.pos >= fieldsEnd) break;
    const code = r.u8();
    const sig = r.signature();
    let value;
    if (sig === 'u') value = r.u32();
    else if (sig === 'g') value = r.signature();
    else if (sig === 's' || sig === 'o') value = r.string();
    else throw new Error(`unexpected header field signature '${sig}'`);
    fields[code] = value;
  }
  r.pos = fieldsEnd;
  r.align(8);
  const body = buf.slice(r.pos, r.pos + bodyLen);
  return { type, serial, fields, body };
}

function readBodyString(body) {
  return new Reader(body).string();
}

function readVariantBoolean(body) {
  const r = new Reader(body);
  const sig = r.signature();
  if (sig !== 'b') throw new Error(`expected variant 'b', got '${sig}'`);
  return r.u32() !== 0;
}

// --- client -----------------------------------------------------------------

class DBusClient {
  constructor(socket) {
    this.socket = socket;
    this._serial = 0;
    this._pending = new Map();
    this._recv = Buffer.alloc(0);
    this._authed = false;
    this._auth = null; // { resolve, reject, timer } during the auth handshake
    socket.on('data', (d) => this._onData(d));
    socket.on('error', (e) => this._failAll(e));
    socket.on('close', () => this._failAll(new Error('D-Bus socket closed')));
  }

  auth(uid, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this._failAll(new Error(`D-Bus auth timed out (${timeoutMs}ms)`)), timeoutMs);
      this._auth = { resolve, reject, timer };
      const hexUid = Buffer.from(String(uid), 'ascii').toString('hex');
      this.socket.write(`\0AUTH EXTERNAL ${hexUid}\r\n`);
    });
  }

  call(m, timeoutMs) {
    const serial = ++this._serial;
    const buf = buildMessage({ ...m, type: TYPE.CALL, serial });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(serial);
        reject(new Error(`D-Bus call ${m.member} timed out (${timeoutMs}ms)`));
      }, timeoutMs);
      this._pending.set(serial, { resolve, reject, timer });
      this.socket.write(buf);
    });
  }

  close() {
    try { this.socket.destroy(); } catch (e) { /* ignore */ }
    this._failAll(new Error('D-Bus client closed'));
  }

  _onData(d) {
    this._recv = Buffer.concat([this._recv, d]);
    if (!this._authed) {
      const idx = this._recv.indexOf('\r\n');
      if (idx < 0) return;
      const line = this._recv.toString('ascii', 0, idx);
      this._recv = this._recv.slice(idx + 2);
      if (!this._auth) return;
      const { resolve, reject, timer } = this._auth;
      this._auth = null;
      clearTimeout(timer);
      if (line.startsWith('OK')) {
        // The daemon sends nothing further until BEGIN, so any bytes already
        // buffered past this line are binary messages — switch modes now.
        this.socket.write('BEGIN\r\n');
        this._authed = true;
        resolve();
      } else {
        reject(new Error(`D-Bus auth failed: ${line}`));
        return;
      }
    }
    for (;;) {
      const len = messageLength(this._recv);
      if (len === null || this._recv.length < len) return;
      let msg;
      try {
        msg = parseMessage(this._recv.slice(0, len));
      } catch (e) {
        this._failAll(e);
        return;
      }
      this._recv = this._recv.slice(len);
      this._dispatch(msg);
    }
  }

  _dispatch(msg) {
    if (msg.type !== TYPE.RETURN && msg.type !== TYPE.ERROR) return; // ignore signals
    const p = this._pending.get(msg.fields[FIELD.REPLY_SERIAL]);
    if (!p) return;
    this._pending.delete(msg.fields[FIELD.REPLY_SERIAL]);
    clearTimeout(p.timer);
    if (msg.type === TYPE.RETURN) {
      p.resolve(msg);
    } else {
      const name = msg.fields[FIELD.ERROR_NAME] || 'org.freedesktop.DBus.Error.Failed';
      let text = name;
      if ((msg.fields[FIELD.SIGNATURE] || '').startsWith('s')) {
        try { text = `${name}: ${readBodyString(msg.body)}`; } catch (e) { /* keep name */ }
      }
      const err = new Error(text);
      err.dbusError = name;
      p.reject(err);
    }
  }

  _failAll(error) {
    if (this._auth) {
      clearTimeout(this._auth.timer);
      this._auth.reject(error);
      this._auth = null;
    }
    for (const [, p] of this._pending) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this._pending.clear();
  }
}

// --- BlueZ operations ---------------------------------------------------------

function devicePathFor(adapter, mac) {
  return `/org/bluez/${adapter}/dev_${String(mac).toUpperCase().replace(/:/g, '_')}`;
}

function systemBusSocketPath(env, fsMod) {
  const addr = env.DBUS_SYSTEM_BUS_ADDRESS;
  if (addr) {
    const m = /unix:path=([^,;]+)/.exec(addr);
    if (m) return m[1];
  }
  for (const p of ['/run/dbus/system_bus_socket', '/var/run/dbus/system_bus_socket']) {
    if (fsMod.existsSync(p)) return p;
  }
  return null;
}

// Check whether BlueZ holds a connection to `mac` on any local adapter and
// release it. Never throws; returns:
//   { checked, wasConnected, released, adapter, detail }
// checked=false  → could not ask BlueZ at all (non-Linux, no bus socket,
//                  auth/transport failure) — detail says why.
// wasConnected   → BlueZ held a link to the device (on `adapter`).
// released       → that link was successfully torn down.
async function releaseIfConnected(mac, opts = {}) {
  const result = { checked: false, wasConnected: false, released: false, adapter: null, detail: null };
  const platform = opts.platform || process.platform;
  if (platform !== 'linux') {
    result.detail = `BlueZ self-heal only applies on Linux (platform: ${platform})`;
    return result;
  }
  const sockPath = opts.socketPath
    || systemBusSocketPath(opts.env || process.env, opts.fs || fs);
  if (!sockPath) {
    result.detail = 'no D-Bus system bus socket found';
    return result;
  }
  const timeoutMs = opts.timeoutMs || 10000;
  const uid = opts.uid !== undefined ? opts.uid : (process.getuid ? process.getuid() : 0);

  let socket;
  try {
    socket = (opts.connect || ((p) => net.createConnection(p)))(sockPath);
  } catch (e) {
    result.detail = e.message;
    return result;
  }
  const client = new DBusClient(socket);
  try {
    await client.auth(uid, timeoutMs);
    await client.call({
      destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus',
      iface: 'org.freedesktop.DBus', member: 'Hello',
    }, timeoutMs);

    // Enumerate adapters (hci0, hci1, …) — the children of /org/bluez.
    const introspect = await client.call({
      destination: 'org.bluez', path: '/org/bluez',
      iface: 'org.freedesktop.DBus.Introspectable', member: 'Introspect',
    }, timeoutMs);
    const xml = readBodyString(introspect.body);
    const adapters = [];
    const re = /<node name="([^"]+)"/g;
    for (let m = re.exec(xml); m; m = re.exec(xml)) adapters.push(m[1]);

    result.checked = true;
    for (const adapter of adapters) {
      const devPath = devicePathFor(adapter, mac);
      let connected;
      try {
        const reply = await client.call({
          destination: 'org.bluez', path: devPath,
          iface: 'org.freedesktop.DBus.Properties', member: 'Get',
          signature: 'ss', body: marshalStrings('org.bluez.Device1', 'Connected'),
        }, timeoutMs);
        connected = readVariantBoolean(reply.body);
      } catch (e) {
        continue; // BlueZ doesn't know the device on this adapter — nothing to release
      }
      if (!connected) continue;
      result.wasConnected = true;
      result.adapter = adapter;
      try {
        // BlueZ answers Disconnect only after the link is actually down, so a
        // successful reply means the device can advertise (and be scanned) again.
        await client.call({
          destination: 'org.bluez', path: devPath,
          iface: 'org.bluez.Device1', member: 'Disconnect',
        }, Math.max(timeoutMs, 15000));
        result.released = true;
      } catch (e) {
        result.detail = e.message;
      }
    }
    return result;
  } catch (e) {
    result.checked = false;
    result.detail = e.message;
    return result;
  } finally {
    client.close();
  }
}

module.exports = {
  releaseIfConnected,
  // exported for tests (and reuse) — pure wire-protocol pieces
  _wire: {
    TYPE, FIELD, Writer, Reader,
    buildMessage, parseMessage, messageLength,
    marshalStrings, readBodyString, readVariantBoolean,
    devicePathFor, systemBusSocketPath,
  },
  DBusClient,
};
