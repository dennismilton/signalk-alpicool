// The failure mode these guard against is silent: a BLE promise that never
// settles wedges the plugin with no error, no log line and no reconnect. So the
// thing worth testing is not "does it resolve" but "does a promise that NEVER
// settles still reject, and does it say which call hung".
const test = require('node:test');
const assert = require('node:assert');
const { withTimeout } = require('./lib/ble.js');

test('withTimeout rejects a promise that never settles', async () => {
  await assert.rejects(
    () => withTimeout(new Promise(() => {}), 20, 'getPrimaryService'),
    /getPrimaryService timed out \(20ms\)/,
    'a hung GATT call must surface as an error, not hang forever');
});

test('withTimeout passes through a value that arrives in time', async () => {
  const v = await withTimeout(Promise.resolve('char'), 1000, 'getCharacteristic');
  assert.strictEqual(v, 'char');
});

test('withTimeout propagates the original rejection, not a timeout', async () => {
  await assert.rejects(
    () => withTimeout(Promise.reject(new Error('GATT operation failed')), 1000, 'startNotifications'),
    /GATT operation failed/);
});

test('withTimeout clears its timer so the process can exit', async () => {
  // A leaked setTimeout would keep the event loop alive for the full duration.
  // 60s is far longer than this test file takes, so if the timer were leaked
  // `node --test` would hang here rather than finish.
  await withTimeout(Promise.resolve(1), 60000, 'connect');
  assert.ok(true);
});
