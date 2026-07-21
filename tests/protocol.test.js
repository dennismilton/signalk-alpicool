'use strict';

// Deterministic codec tests — NO Bluetooth required. The known frames come from
// the reference implementations:
//   - alpicoold (Go) pkg/k25/fridge_test.go  -> set-temp + set-state vectors
//   - alpicoold PingCommand                  -> query vector
//   - klightspeed BrassMonkeyFridgeMonitor   -> byte layout + checksum rule
// The status-report decode vector is built to the documented layout (no public
// capture exists) with a checksum computed by the SAME rule the four reference
// vectors validate, so the decode offsets are what's under test.

const { test } = require('node:test');
const assert = require('node:assert');
const p = require('../lib/protocol');

const hex = (buf) => Buffer.from(buf).toString('hex');

test('checksum = sum of all bytes, 16-bit (matches reference vectors)', () => {
  // FE FE 04 05 25 -> 0x022a (alpicoold NewSetTempCommand test)
  assert.strictEqual(p.checksum([0xfe, 0xfe, 0x04, 0x05, 0x25]), 0x022a);
  // FE FE 03 01 -> 0x0200 (alpicoold PingCommand checksum bytes 02 00)
  assert.strictEqual(p.checksum([0xfe, 0xfe, 0x03, 0x01]), 0x0200);
});

test('buildQuery -> fefe03010200 (alpicoold PingCommand)', () => {
  assert.strictEqual(hex(p.buildQuery()), 'fefe03010200');
});

test('buildSetTarget zone 1 -> known alpicoold vectors', () => {
  // NewSetTempCommand(0x25) == fefe040525022a
  assert.strictEqual(hex(p.buildSetTarget(0x25, 1)), 'fefe040525022a');
  // SetTempCommand{Temp:0x26} MarshalBinary == fefe040526022b
  assert.strictEqual(hex(p.buildSetTarget(0x26, 1)), 'fefe040526022b');
});

test('buildSetTarget zone 2 uses command 0x06', () => {
  const f = p.buildSetTarget(0x25, 2);
  assert.strictEqual(f[3], p.CMD.SET_TARGET_2);
  // checksum still consistent: FE FE 04 06 25 -> 0x022b
  assert.strictEqual(hex(f), 'fefe040625022b');
});

test('buildSetTarget rounds and handles negative temps (two\'s complement)', () => {
  // -4°C -> 0xfc
  const f = p.buildSetTarget(-4, 1);
  assert.strictEqual(f[4], 0xfc);
});

test('buildSetState -> known alpicoold SetStateCommand vectors', () => {
  // alpicoold NewSetStateCommand(...) == fefe1102010101014344fc0400010000fb000496
  const s1 = {
    locked: true, power: true, ecoMode: true, batterySaver: 1,
    targetTemperature: 0x43, maxSelectable: 0x44, minSelectable: -4,
    hysteresis: 4, startDelay: 0, temperatureUnit: 'F',
    tempCorrectionHot: 0, tempCorrectionMid: 0, tempCorrectionCold: -5, tempCorrectionHalt: 0,
  };
  assert.strictEqual(hex(p.buildSetState(s1)), 'fefe1102010101014344fc0400010000fb000496');

  // alpicoold fridgestate sample == fefe1102000101022444fc0400010000fb000477
  const s2 = {
    locked: false, power: true, ecoMode: true, batterySaver: 2,
    targetTemperature: 0x24, maxSelectable: 0x44, minSelectable: -4,
    hysteresis: 4, startDelay: 0, temperatureUnit: 'F',
    tempCorrectionHot: 0, tempCorrectionMid: 0, tempCorrectionCold: -5, tempCorrectionHalt: 0,
  };
  assert.strictEqual(hex(p.buildSetState(s2)), 'fefe1102000101022444fc0400010000fb000477');
});

test('frame length byte = bytes after DataLen (payload + 2 checksum)', () => {
  const q = p.buildQuery();          // FE FE 03 01 02 00
  assert.strictEqual(q[2], q.length - 3);
  const s = p.buildSetTarget(5, 1);  // DataLen 0x04
  assert.strictEqual(s[2], 0x04);
});

test('parseNotify decodes a full status report to typed fields', () => {
  // Documented status layout, checksum by the validated rule (= 0x0394):
  //  locked=0 power=1 mode=eco saver=0 target=4C max=20 min=-20 hyst=2
  //  unit=C corrections=0 currentTemp=6C battery=99% voltage=12.5V
  const frame = Buffer.from(
    'fefe1501000101000414ec0200000000000006630c050394', 'hex'
  );
  const r = p.parseNotify(frame);
  assert.strictEqual(r.cmd, p.CMD.QUERY);
  assert.strictEqual(r.power, true);
  assert.strictEqual(r.locked, false);
  assert.strictEqual(r.runMode, 'eco');
  assert.strictEqual(r.ecoMode, true);
  assert.strictEqual(r.targetTemperature, 4);
  assert.strictEqual(r.temperature, 6);
  assert.strictEqual(r.maxSelectable, 20);
  assert.strictEqual(r.minSelectable, -20);
  assert.strictEqual(r.hysteresis, 2);
  assert.strictEqual(r.temperatureUnit, 'C');
  assert.strictEqual(r.batteryPercent, 99);
  assert.strictEqual(r.batteryVoltage, 12.5);
});

test('parseNotify decodes negative fridge temperature', () => {
  // Same layout but currentTemp = 0xed (-19C), target = 0xec (-20C).
  // Rebuild with a correct checksum via frame() so the vector stays valid.
  const body = [
    p.CMD.QUERY,
    0, 1, 1, 0, 0xec, 0x14, 0xec, 0x02, 0x00, 0x00, 0, 0, 0, 0, 0xed, 0x50, 0x0b, 0x08,
  ];
  const frame = p.frame(body);
  const r = p.parseNotify(frame);
  assert.strictEqual(r.targetTemperature, -20);
  assert.strictEqual(r.temperature, -19);
  assert.strictEqual(r.batteryPercent, 0x50);
  assert.strictEqual(r.batteryVoltage, 11.8);
});

test('parseNotify decodes a set-target echo (0x05)', () => {
  // A short 0x05 echo frame: FE FE 04 05 25 <cksum>
  const frame = p.frame([p.CMD.SET_TARGET_1, 0x25]);
  const r = p.parseNotify(frame);
  assert.strictEqual(r.cmd, p.CMD.SET_TARGET_1);
  assert.strictEqual(r.zone, 1);
  assert.strictEqual(r.targetTemperature, 0x25);
});

test('build -> parse round-trip preserves state fields', () => {
  const s = {
    locked: false, power: true, ecoMode: false, batterySaver: 2,
    targetTemperature: -2, maxSelectable: 20, minSelectable: -20,
    hysteresis: 3, startDelay: 0, temperatureUnit: 'C',
    tempCorrectionHot: 0, tempCorrectionMid: 0, tempCorrectionCold: 0, tempCorrectionHalt: 0,
  };
  const r = p.parseNotify(p.buildSetState(s));
  assert.strictEqual(r.cmd, p.CMD.SET);
  assert.strictEqual(r.power, true);
  assert.strictEqual(r.ecoMode, false);
  assert.strictEqual(r.runMode, 'max');
  assert.strictEqual(r.targetTemperature, -2);
  assert.strictEqual(r.batterySaver, 2);
  assert.strictEqual(r.temperatureUnit, 'C');
});

test('unwrap rejects a bad header', () => {
  assert.throws(() => p.unwrap(Buffer.from('aabb03010200', 'hex')), /bad header/);
});

test('unwrap rejects a bad checksum', () => {
  assert.throws(() => p.unwrap(Buffer.from('fefe03010201', 'hex')), /bad checksum/);
});

test('unwrap rejects a length mismatch', () => {
  assert.throws(() => p.unwrap(Buffer.from('fefe09010200', 'hex')), /length mismatch/);
});

// --- frame reassembly (fragmented notifications at the ATT MTU) --------------
test('FrameReassembler yields a whole frame from fragments', () => {
  const full = p.buildQuery(); // FE FE 03 01 02 00 (6 bytes)
  const r = new p.FrameReassembler();
  assert.deepStrictEqual(r.push(full.slice(0, 3)), []);        // partial → nothing
  const out = r.push(full.slice(3));                            // rest → one frame
  assert.strictEqual(out.length, 1);
  assert.strictEqual(hex(out[0]), hex(full));
});

test('FrameReassembler splits two concatenated frames + keeps a trailing partial', () => {
  const a = p.buildSetTarget(37, 1); // FE FE 04 05 25 02 2a
  const b = p.buildQuery();
  const r = new p.FrameReassembler();
  const out = r.push(Buffer.concat([a, b, a.slice(0, 2)])); // a + b + partial-a
  assert.strictEqual(out.length, 2);
  assert.strictEqual(hex(out[0]), hex(a));
  assert.strictEqual(hex(out[1]), hex(b));
  assert.strictEqual(hex(r.push(a.slice(2))[0]), hex(a));   // partial completes next push
});

test('FrameReassembler resyncs past leading garbage to FE FE', () => {
  const f = p.buildQuery();
  const r = new p.FrameReassembler();
  const out = r.push(Buffer.concat([Buffer.from([0x00, 0x11, 0x22]), f]));
  assert.strictEqual(out.length, 1);
  assert.strictEqual(hex(out[0]), hex(f));
});
