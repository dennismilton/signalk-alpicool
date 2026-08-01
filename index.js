'use strict';

// signalk-alpicool — monitor + control an Alpicool / Brass Monkey (K25-board)
// Bluetooth compressor fridge from Signal K.
//   - Polls the fridge (BLE command 0x01) and subscribes to notifications, then
//     publishes temperature / target / battery voltage / power+Eco-Max state as
//     Signal K deltas (SI units: Kelvin, Volts, ratio).
//   - Registers PUT handlers so a Signal K client can SET the target temperature
//     (BLE 0x05/0x06) and power on/off (BLE 0x02) over Bluetooth.
// BLE via Web Bluetooth (webbluetooth/SimpleBLE — BlueZ/DBus on Linux) — no
// pairing (the protocol is unauthenticated).
// See lib/protocol.js for the frame codec and docs/internal/RESEARCH.md §4.

const protocol = require('./lib/protocol');
const { FridgeBLE } = require('./lib/ble');

const ISO = (d) => new Date(d).toISOString();

// --- temperature helpers (fridge whole-degree C/F <-> SI Kelvin) -----------
function fridgeToKelvin(v, unit) {
  const c = unit === 'F' ? (v - 32) * (5 / 9) : v;
  return c + 273.15;
}
function kelvinToFridge(k, unit) {
  const c = k - 273.15;
  return Math.round(unit === 'F' ? c * (9 / 5) + 32 : c);
}

module.exports = function (app) {
  const plugin = {};
  plugin.id = 'signalk-alpicool';
  plugin.name = 'Alpicool BLE fridge/freezer';
  plugin.description =
    'Monitor and control an Alpicool / Brass Monkey Bluetooth compressor fridge — '
    + 'temperature, target setpoint, battery voltage and power/Eco-Max state into '
    + 'Signal K, with PUT control of the target temperature and power over BLE.';

  let options = {};
  let ble = null;
  let pollTimer = null;
  let bindTimer = null;
  // Set by onNotify when the fridge answers a query — proof that no bind is needed.
  let sawStatusThisConnection = false;
  // How long to wait for the fridge to answer before falling back to a BIND.
  const BIND_FALLBACK_MS = 6000;
  // Last full decoded status (needs the settings block) — required to build a
  // 0x02 bulk-set that only flips power/mode without clobbering other settings.
  let lastStatus = null;
  let reassembler = new protocol.FrameReassembler();
  let zoneMap = { freezer: 1, fridge: 2 };   // physical-zone → label, updated per status

  plugin.schema = function () {
    return {
      type: 'object',
      required: ['macAddress'],
      properties: {
        macAddress: {
          type: 'string',
          title: 'Fridge BLE MAC address',
          description:
            'Bluetooth MAC of the fridge, e.g. E4:5F:01:AA:BB:CC. Find it by scanning '
            + 'for the fridge\'s advertised name (WT-0001, or A1-* / AK1-* / AK2-* / '
            + 'AK3-*) with `bluetoothctl scan on` on the Pi — see README.',
          pattern: '^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$',
        },
        pollInterval: {
          type: 'number',
          title: 'Poll interval (seconds)',
          description: 'How often to query the fridge for status (BLE command 0x01).',
          default: 30,
          minimum: 5,
        },
        pathPrefix: {
          type: 'string',
          title: 'Signal K path prefix — REFRIGERATOR (warmer) zone',
          description:
            'Base path for the warmer zone temperature/target + state/mode. On a '
            + 'dual-zone unit the WARMER zone maps here, the colder to the freezer path '
            + 'below (zones are labelled by value, not fixed to a physical side).',
          default: 'environment.inside.refrigerator',
        },
        freezerPrefix: {
          type: 'string',
          title: 'Signal K path prefix — FREEZER (colder) zone',
          description:
            'Dual-zone units only: base path for the COLDER zone temperature/target. '
            + 'Single-zone units publish only to the refrigerator path above.',
          default: 'environment.inside.freezer',
        },
        batteryId: {
          type: 'string',
          title: 'Battery id (electrical.batteries.<id>)',
          description: 'Id for the fridge\'s battery-voltage sense path.',
          default: 'fridge',
        },
        fridgeUnitFallback: {
          type: 'string',
          title: 'Fridge temperature unit (fallback)',
          description:
            'The fridge\'s own display unit. Used to convert to/from Signal K SI '
            + 'Kelvin until the first status report reveals the actual unit.',
          enum: ['C', 'F'],
          enumNames: ['Celsius', 'Fahrenheit'],
          default: 'C',
        },
        enableControl: {
          type: 'boolean',
          title: 'Enable control (PUT → BLE writes)',
          description:
            'When on, register PUT handlers so Signal K can SET the fridge target '
            + 'temperature and power over BLE. When off, the plugin is read-only.',
          default: false,
        },
      },
    };
  };

  // --- Signal K path helpers ------------------------------------------------
  function paths() {
    const friPre = options.pathPrefix || 'environment.inside.refrigerator';
    const frePre = options.freezerPrefix || 'environment.inside.freezer';
    const bat = `electrical.batteries.${options.batteryId || 'fridge'}`;
    return {
      fridge: { temperature: `${friPre}.temperature`, targetTemperature: `${friPre}.targetTemperature` },
      freezer: { temperature: `${frePre}.temperature`, targetTemperature: `${frePre}.targetTemperature` },
      state: `${friPre}.state`,
      mode: `${friPre}.mode`,
      voltage: `${bat}.voltage`,
      soc: `${bat}.capacity.stateOfCharge`,
    };
  }

  // Map the two physical zones (1 = primary block, 2 = zone2) to freezer/fridge by
  // VALUE — the lower-target zone is the freezer, the higher the refrigerator.
  // Single-zone units return { single: true }. `zoneMap` remembers which physical
  // zone each label is, so a freezer/fridge PUT targets the right one (0x05 / 0x06).
  function mapZones(s) {
    if (!s.zone2) return { single: true };
    const z1 = { phys: 1, target: s.targetTemperature, temp: s.temperature };
    const z2 = { phys: 2, target: s.zone2.targetTemperature, temp: s.zone2.temperature };
    return (z1.target <= z2.target)
      ? { single: false, freezer: z1, fridge: z2 }
      : { single: false, freezer: z2, fridge: z1 };
  }

  function emitMeta() {
    const p = paths();
    const meta = [
      { path: p.fridge.temperature, value: { units: 'K' } },
      { path: p.fridge.targetTemperature, value: { units: 'K' } },
      { path: p.freezer.temperature, value: { units: 'K' } },
      { path: p.freezer.targetTemperature, value: { units: 'K' } },
      { path: p.voltage, value: { units: 'V' } },
      { path: p.soc, value: { units: 'ratio' } },
    ];
    app.handleMessage(plugin.id, { updates: [{ meta }] });
  }

  function publish(values) {
    if (!values.length) return;
    app.handleMessage(plugin.id, {
      updates: [{ $source: plugin.id, timestamp: ISO(Date.now()), values }],
    });
  }

  function unit() {
    return (lastStatus && lastStatus.temperatureUnit)
      || options.fridgeUnitFallback || 'C';
  }

  function publishStatus(s) {
    const p = paths();
    const u = s.temperatureUnit;
    const values = [];
    const zm = mapZones(s);
    const t = (v) => fridgeToKelvin(v, u);
    if (zm.single) {
      if (typeof s.temperature === 'number') values.push({ path: p.fridge.temperature, value: t(s.temperature) });
      if (typeof s.targetTemperature === 'number') values.push({ path: p.fridge.targetTemperature, value: t(s.targetTemperature) });
    } else {
      zoneMap = { freezer: zm.freezer.phys, fridge: zm.fridge.phys };
      if (typeof zm.freezer.temp === 'number') values.push({ path: p.freezer.temperature, value: t(zm.freezer.temp) });
      if (typeof zm.freezer.target === 'number') values.push({ path: p.freezer.targetTemperature, value: t(zm.freezer.target) });
      if (typeof zm.fridge.temp === 'number') values.push({ path: p.fridge.temperature, value: t(zm.fridge.temp) });
      if (typeof zm.fridge.target === 'number') values.push({ path: p.fridge.targetTemperature, value: t(zm.fridge.target) });
    }
    if (typeof s.batteryVoltage === 'number') values.push({ path: p.voltage, value: s.batteryVoltage });
    if (typeof s.batteryPercent === 'number') values.push({ path: p.soc, value: s.batteryPercent / 100 });
    if (typeof s.power === 'boolean') values.push({ path: p.state, value: s.power ? 'on' : 'off' });
    if (s.runMode) values.push({ path: p.mode, value: s.runMode });
    publish(values);
  }

  // Notify chunks fragment at the ATT MTU — reassemble into complete FE FE frames.
  function onNotify(chunk) {
    for (const frame of reassembler.push(chunk)) {
      let r;
      try {
        r = protocol.parseNotify(frame);
      } catch (e) {
        app.debug(`ignoring bad notify frame: ${e.message}`);
        continue;
      }
      // Query / Set / Reset responses carry the settings block; keep the last full
      // status (with sensors) so control writes can be built from it.
      if (r.cmd === protocol.CMD.QUERY || r.cmd === protocol.CMD.SET || r.cmd === protocol.CMD.RESET) {
        app.debug(`status: temp=${r.temperature} target=${r.targetTemperature} batt=${r.batteryVoltage}V power=${r.power}`);
        sawStatusThisConnection = true;   // answered without a bind — cancels the fallback
        lastStatus = { ...lastStatus, ...r };
        publishStatus(lastStatus);
      } else if (r.cmd === protocol.CMD.SET_TARGET_1 || r.cmd === protocol.CMD.SET_TARGET_2) {
        // target-set echo — re-query so the correct (freezer/fridge) zone republishes.
        poll();
      }
    }
  }

  async function poll() {
    if (!ble || !ble.connected) return;
    try {
      await ble.write(protocol.buildQuery());
    } catch (e) {
      app.debug(`poll write failed: ${e.message}`);
    }
  }

  // --- PUT handlers ---------------------------------------------------------
  // Set a zone's target. `label` is 'fridge' or 'freezer'; it maps to the physical
  // zone (1/2) via zoneMap so the right compartment is set (0x05 / 0x06).
  function putTargetForZone(label) {
    return function (context, path, value, cb) {
      if (!options.enableControl) {
        return { state: 'FAILURE', statusCode: 403, message: 'control disabled in plugin config' };
      }
      if (!ble || !ble.connected) {
        return { state: 'FAILURE', statusCode: 502, message: 'fridge not connected' };
      }
      const phys = zoneMap[label] || (label === 'freezer' ? 1 : 2);
      const t = kelvinToFridge(Number(value), unit());
      ble.write(protocol.buildSetTarget(t, phys))
        .then(() => { poll(); cb({ state: 'COMPLETED', statusCode: 200 }); })
        .catch((e) => cb({ state: 'FAILURE', statusCode: 502, message: e.message }));
      return { state: 'PENDING' };
    };
  }

  function putPower(context, path, value, cb) {
    if (!options.enableControl) {
      return { state: 'FAILURE', statusCode: 403, message: 'control disabled in plugin config' };
    }
    if (!ble || !ble.connected) {
      return { state: 'FAILURE', statusCode: 502, message: 'fridge not connected' };
    }
    if (!lastStatus || typeof lastStatus.locked !== 'boolean') {
      return { state: 'FAILURE', statusCode: 409, message: 'no fridge status yet — cannot build set frame' };
    }
    const on = value === true || value === 'on' || value === 1 || value === '1';
    const next = { ...lastStatus, power: on };
    ble.write(protocol.buildSetState(next))
      .then(() => cb({ state: 'COMPLETED', statusCode: 200 }))
      .catch((e) => cb({ state: 'FAILURE', statusCode: 502, message: e.message }));
    return { state: 'PENDING' };
  }

  // --- lifecycle ------------------------------------------------------------
  plugin.start = function (opts) {
    options = Object.assign(
      { pollInterval: 30, pathPrefix: 'environment.inside.refrigerator', batteryId: 'fridge', fridgeUnitFallback: 'C', enableControl: false },
      opts || {}
    );
    if (!options.macAddress) {
      app.setPluginError('No fridge MAC address configured');
      return;
    }

    emitMeta();

    ble = new FridgeBLE({
      mac: options.macAddress,
      log: (m) => app.debug(m),
      err: (m) => app.error(m),
    });
    ble.on('notify', onNotify);
    ble.on('connected', async () => {
      reassembler = new protocol.FrameReassembler();   // fresh frame buffer per connection
      app.setPluginStatus(`Connected to fridge ${options.macAddress}`);

      // BIND IS A LAST RESORT, NOT A HANDSHAKE. Writing 0x00 makes the fridge
      // display "APP" and wait for the user to accept a pairing at the unit —
      // and this ran on EVERY connect, so every reconnect nagged the owner at
      // the fridge. Observed on a real K25: queries are answered fine with no
      // bind ever accepted, so the previous "Alpicool needs a BIND handshake
      // before it answers queries" was wrong for at least this firmware.
      // So: poll first, and only bind if the fridge actually stays silent —
      // once per connection, never repeatedly.
      sawStatusThisConnection = false;
      poll();
      if (bindTimer) clearTimeout(bindTimer);
      bindTimer = setTimeout(async () => {
        if (sawStatusThisConnection) return;   // it answered; no bind needed
        app.debug('no status after connect — sending one BIND (fridge may show APP)');
        try {
          await ble.write(protocol.buildBind());
          await new Promise((r) => setTimeout(r, 1000));
          poll();
        } catch (e) {
          app.debug(`bind failed: ${e.message}`);
        }
      }, BIND_FALLBACK_MS);
    });
    ble.on('disconnected', () => app.setPluginStatus(`Disconnected — reconnecting to ${options.macAddress}`));
    ble.start();

    const periodMs = Math.max(5, options.pollInterval) * 1000;
    pollTimer = setInterval(poll, periodMs);

    if (options.enableControl) {
      const p = paths();
      try {
        app.registerPutHandler('vessels.self', p.fridge.targetTemperature, putTargetForZone('fridge'), plugin.id);
        app.registerPutHandler('vessels.self', p.freezer.targetTemperature, putTargetForZone('freezer'), plugin.id);
        app.registerPutHandler('vessels.self', p.state, putPower, plugin.id);
        app.debug(`control enabled: PUT ${p.fridge.targetTemperature} + ${p.freezer.targetTemperature} + ${p.state}`);
      } catch (e) {
        app.error(`failed to register PUT handlers: ${e.message}`);
      }
    }

    app.setPluginStatus(`Starting — connecting to fridge ${options.macAddress}`);
  };

  plugin.stop = function () {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    if (bindTimer) clearTimeout(bindTimer);
    bindTimer = null;
    if (ble) {
      ble.removeAllListeners();
      ble.stop().catch(() => {});
      ble = null;
    }
    lastStatus = null;
    app.setPluginStatus('Stopped');
  };

  return plugin;
};
