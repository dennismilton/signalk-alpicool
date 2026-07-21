'use strict';

// Alpicool / Brass Monkey (K25 board) BLE fridge protocol codec.
//
// Ported from klightspeed/BrassMonkeyFridgeMonitor (Python, protocol source of
// truth — https://github.com/klightspeed/BrassMonkeyFridgeMonitor/blob/main/fridge.py)
// and CROSS-CHECKED against johnelliott/alpicoold (Go, pkg/k25 —
// https://github.com/johnelliott/alpicoold). Both agree on the byte layout and
// the checksum; the known test vectors in tests/protocol.test.js come from the
// Go unit tests (alpicoold pkg/k25/fridge_test.go).
//
// Wire format (BLE-to-serial bridge, all frames):
//   FE FE | DataLen | CommandCode | payload... | checksum(2, big-endian)
//   - FE FE          : fixed 2-byte header.
//   - DataLen        : number of bytes AFTER this byte = command + payload + 2
//                      checksum bytes (i.e. payloadBytesAfterHeader.length + 2).
//   - CommandCode    : see CMD below.
//   - checksum       : uint16 = sum of EVERY byte from the first FE through the
//                      last payload byte, big-endian. (Booleans serialize to 0x01,
//                      so summing all bytes == alpicoold's field-sum-plus-flags CRC.)
//
// GATT: service 0x1234, write char 0x1235, notify char 0x1236. No pairing.

const HEADER = [0xfe, 0xfe];

// Command codes (klightspeed FridgeCommand).
const CMD = {
  BIND: 0x00,
  QUERY: 0x01,        // poll full status -> notify status report
  SET: 0x02,          // bulk settings: power on/off, run mode (Max/Eco), etc.
  RESET: 0x04,
  SET_TARGET_1: 0x05, // set target temperature, unit 1 / left zone
  SET_TARGET_2: 0x06, // set target temperature, unit 2 / right zone (dual-zone)
};

const RUN_MODE = { MAX: 0, ECO: 1 };
const BATTERY_SAVER = { LOW: 0, MID: 1, HIGH: 2 };
const TEMP_UNIT = { CELSIUS: 0, FAHRENHEIT: 1 };

// --- low-level helpers -----------------------------------------------------

// uint16 checksum: sum of all bytes, masked to 16 bits (matches Python
// create_packet: struct.pack('>H', sum(bytes))). Emitted big-endian.
function checksum(bytes) {
  let sum = 0;
  for (const b of bytes) sum += b & 0xff;
  return sum & 0xffff;
}

// Interpret a byte as a signed 8-bit integer (fridge temps can be negative).
function toInt8(b) {
  return (b & 0x80) ? b - 0x100 : b;
}

// Serialize a signed value into an unsigned byte (two's complement).
function fromInt8(v) {
  return v & 0xff;
}

// Wrap a payload (command byte + args) in the FE FE frame with length + checksum.
// `payload` is an array/Buffer of the bytes that follow DataLen (i.e. starting
// with the command code).
function frame(payload) {
  const body = [...HEADER, payload.length + 2, ...payload];
  const cs = checksum(body);
  return Buffer.from([...body, (cs >> 8) & 0xff, cs & 0xff]);
}

// --- frame builders --------------------------------------------------------

function buildBind() {
  return frame([CMD.BIND]);
}

// Poll full status. -> FE FE 03 01 02 00
function buildQuery() {
  return frame([CMD.QUERY]);
}

// Set target temperature for a zone. zone 1 -> 0x05, zone 2 -> 0x06.
// temp is the fridge's own temperature unit (whole degrees, may be negative).
function buildSetTarget(temp, zone = 1) {
  const cmd = zone === 2 ? CMD.SET_TARGET_2 : CMD.SET_TARGET_1;
  return frame([cmd, fromInt8(Math.round(temp))]);
}

// Bulk settings write (command 0x02) — the ONLY way to change power on/off and
// run mode (Max/Eco). The fridge is stateful: you must send back the full
// current settings block with the field(s) you want changed. Callers pass the
// decoded status (from parseNotify) mutated with the desired power / ecoMode /
// target, and this re-serializes it. Field order matches klightspeed
// encode_set_command single-unit format '>B??BBbbbbBBbbbb' and the alpicoold
// SetStateCommand byte layout (verified against the 0x0496 / 0x0477 test vectors).
function buildSetState(s) {
  const runMode = s.ecoMode ? RUN_MODE.ECO : RUN_MODE.MAX;
  const unit = s.temperatureUnit === 'F' ? TEMP_UNIT.FAHRENHEIT : TEMP_UNIT.CELSIUS;
  const payload = [
    CMD.SET,
    s.locked ? 1 : 0,
    s.power ? 1 : 0,
    runMode & 0xff,
    (s.batterySaver | 0) & 0xff,
    fromInt8(s.targetTemperature | 0),
    fromInt8(s.maxSelectable | 0),
    fromInt8(s.minSelectable | 0),
    fromInt8(s.hysteresis | 0),
    (s.startDelay | 0) & 0xff,
    unit & 0xff,
    fromInt8(s.tempCorrectionHot | 0),
    fromInt8(s.tempCorrectionMid | 0),
    fromInt8(s.tempCorrectionCold | 0),
    fromInt8(s.tempCorrectionHalt | 0),
  ];
  return frame(payload);
}

// --- notify parsing --------------------------------------------------------

// Validate a raw frame and return its inner bytes (command code + payload,
// i.e. the bytes between DataLen and the checksum), or throw on a bad frame.
function unwrap(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length <= 4) throw new Error(`frame too short (${buf.length} bytes)`);
  if (buf[0] !== 0xfe || buf[1] !== 0xfe) {
    throw new Error(`bad header ${buf.slice(0, 2).toString('hex')}`);
  }
  const dataLen = buf[2];
  if (dataLen !== buf.length - 3) {
    throw new Error(`length mismatch: header says ${dataLen}, have ${buf.length - 3}`);
  }
  const got = (buf[buf.length - 2] << 8) | buf[buf.length - 1];
  const calc = checksum(buf.slice(0, buf.length - 2));
  // Some firmware doubles the checksum (klightspeed accepts calc and calc*2).
  if (got !== calc && got !== ((calc * 2) & 0xffff)) {
    throw new Error(`bad checksum: got ${got.toString(16)}, want ${calc.toString(16)}`);
  }
  return buf.slice(3, buf.length - 2);
}

// Decode a full status report body (the bytes AFTER the command byte) into a
// flat object. Offsets are relative to the start of the settings block, matching
// klightspeed decode_fridge_data / decode_unit1_data and alpicoold's
// StatusReport{Settings,Sensors} struct.
//
//   0 locked  1 power  2 runMode  3 batterySaver
//   4 target(int8)  5 maxSelectable(int8)  6 minSelectable(int8)  7 hysteresis
//   8 startDelay  9 temperatureUnit  10..13 tempCorrections (hot/mid/cold/halt)
//  14 currentTemp(int8)  15 batteryPercent  16 voltageWhole  17 voltageTenths
function decodeStatus(d) {
  // A query/reset NOTIFY carries the full 18+ byte report (settings + sensors).
  // A SET (0x02) command/echo carries only the 14-byte settings block — the same
  // leading layout, no sensor bytes — so sensors are decoded only when present.
  if (d.length < 14) throw new Error(`status body too short (${d.length} bytes)`);
  const out = {
    locked: d[0] !== 0,
    power: d[1] !== 0,
    runMode: d[2] === RUN_MODE.ECO ? 'eco' : 'max',
    ecoMode: d[2] === RUN_MODE.ECO,
    batterySaver: d[3],
    targetTemperature: toInt8(d[4]),
    maxSelectable: toInt8(d[5]),
    minSelectable: toInt8(d[6]),
    hysteresis: toInt8(d[7]),
    startDelay: d[8],
    temperatureUnit: d[9] === TEMP_UNIT.FAHRENHEIT ? 'F' : 'C',
    tempCorrectionHot: toInt8(d[10]),
    tempCorrectionMid: toInt8(d[11]),
    tempCorrectionCold: toInt8(d[12]),
    tempCorrectionHalt: toInt8(d[13]),
  };
  if (d.length >= 18) {
    out.temperature = toInt8(d[14]);
    out.batteryPercent = d[15];
    out.batteryVoltage = d[16] + d[17] / 10;
  }
  // Dual-zone units carry a second block (klightspeed decode_unit2_data reads
  // target at offset 18, current at offset 24 of the >=28-byte body).
  if (d.length >= 28) {
    out.zone2 = {
      targetTemperature: toInt8(d[18]),
      temperature: toInt8(d[24]),
    };
  }
  return out;
}

// Parse a raw notify frame into a typed result. For status-bearing commands
// (query / set / reset) the fridge fields are included; for target-set echoes
// the acknowledged temperature is returned.
function parseNotify(buf) {
  const body = unwrap(buf);
  const cmd = body[0];
  const data = body.slice(1);
  switch (cmd) {
    case CMD.QUERY:
    case CMD.SET:
    case CMD.RESET:
      return { cmd, ...decodeStatus(data) };
    case CMD.SET_TARGET_1:
      return { cmd, targetTemperature: toInt8(data[0]), zone: 1 };
    case CMD.SET_TARGET_2:
      return { cmd, targetTemperature: toInt8(data[0]), zone: 2 };
    case CMD.BIND:
      return { cmd, bind: data[0] };
    default:
      return { cmd, raw: data };
  }
}

// Notify frames FRAGMENT at the default ATT MTU (~20 payload bytes): a status
// report (18–28+ bytes) arrives split across several `valuechanged` events. Feed
// every chunk through a reassembler that buffers bytes and emits only COMPLETE
// FE FE frames (by the DataLen field). Without this, unwrap() throws
// "length mismatch" on each fragment and the status is silently dropped.
class FrameReassembler {
  constructor() { this.buf = Buffer.alloc(0); }

  // push(chunk) → array of complete raw frame Buffers (may be empty).
  push(chunk) {
    this.buf = Buffer.concat([this.buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    const frames = [];
    // Safety cap: never let a garbage stream grow the buffer unbounded.
    if (this.buf.length > 512) this.buf = this.buf.slice(-256);
    while (this.buf.length >= 3) {
      // Resync to the FE FE header if we don't start on it.
      if (this.buf[0] !== 0xfe || this.buf[1] !== 0xfe) {
        const next = this.buf.indexOf(0xfe, 1);
        if (next < 0) { this.buf = Buffer.alloc(0); break; }
        this.buf = this.buf.slice(next);
        continue;
      }
      const total = 3 + this.buf[2];   // FE FE + DataLen byte + DataLen bytes
      if (this.buf.length < total) break;   // wait for the rest of this frame
      frames.push(this.buf.slice(0, total));
      this.buf = this.buf.slice(total);
    }
    return frames;
  }
}

module.exports = {
  CMD,
  FrameReassembler,
  RUN_MODE,
  BATTERY_SAVER,
  TEMP_UNIT,
  checksum,
  toInt8,
  fromInt8,
  frame,
  buildBind,
  buildQuery,
  buildSetTarget,
  buildSetState,
  unwrap,
  decodeStatus,
  parseNotify,
};
