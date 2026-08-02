'use strict';

// The plugin status must NAME the already-connected condition. A generic
// "scan timed out" once sent the owner hunting for a missing fridge that was
// sitting there advertising-less because an orphaned link held its single BLE
// connection. These tests drive index.js with a fake app and a fake transport
// (via the plugin._bleFactory seam) and assert the words a user actually sees.

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const createPlugin = require('../index.js');

const MAC = 'AA:BB:CC:DD:EE:FF';

function makeApp() {
  const app = { statuses: [], pluginErrors: [] };
  app.debug = () => {};
  app.error = () => {};
  app.handleMessage = () => {};
  app.setPluginStatus = (m) => app.statuses.push(m);
  app.setPluginError = (m) => app.pluginErrors.push(m);
  app.registerPutHandler = () => {};
  return app;
}

function makeFakeBle() {
  const ble = new EventEmitter();
  ble.connected = false;
  ble.stopCalls = 0;
  ble.start = () => {};
  ble.stop = () => { ble.stopCalls += 1; return Promise.resolve(); };
  ble.write = async () => {};
  ble.forceReconnect = async () => {};
  return ble;
}

function startPlugin() {
  const app = makeApp();
  const plugin = createPlugin(app);
  const ble = makeFakeBle();
  plugin._bleFactory = () => ble;
  plugin.start({ macAddress: MAC });
  return { app, plugin, ble };
}

test('a released orphan link is named in the plugin status', async () => {
  const { app, plugin, ble } = startPlugin();
  ble.emit('staleLink', { checked: true, wasConnected: true, released: true, adapter: 'hci0' });
  assert.ok(
    app.statuses.some((s) => /already connected/i.test(s) && /released/i.test(s)),
    `status must say the link existed and was released, got: ${JSON.stringify(app.statuses)}`);
  await plugin.stop();
});

test('an unreleasable orphan link status names the condition and the manual fix', async () => {
  const { app, plugin, ble } = startPlugin();
  ble.emit('staleLink', { checked: true, wasConnected: true, released: false, detail: 'Operation failed' });
  const s = app.statuses[app.statuses.length - 1];
  assert.match(s, /ALREADY CONNECTED/i, 'must say the fridge is present but connected');
  assert.ok(s.includes(`bluetoothctl disconnect ${MAC}`),
    `must give the one command that clears it, got: ${s}`);
  await plugin.stop();
});

test('plugin.stop awaits the transport teardown and reports Stopped', async () => {
  const { app, plugin, ble } = startPlugin();
  const result = plugin.stop();
  assert.ok(result && typeof result.then === 'function',
    'stop must return the teardown promise so the server can await the link release');
  await result;
  assert.strictEqual(ble.stopCalls, 1);
  assert.strictEqual(app.statuses[app.statuses.length - 1], 'Stopped');
});
