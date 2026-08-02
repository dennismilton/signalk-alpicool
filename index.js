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
const { DataWatchdog, staleThresholdMs } = require('./lib/watchdog');

const ISO = (d) => new Date(d).toISOString();

// Data watchdog: no status frame for staleThresholdMs (3× the poll interval,
// capped — see lib/watchdog.js) ⇒ the link is dead no matter what the socket
// says, so force a reconnect and let the backoff loop recover.
// Go red (setPluginError) after this many watchdog-forced reconnects with no
// data in between: by then reconnecting has been tried and the cause is
// outside the plugin (fridge off, out of range, or another device holding
// the fridge's single BLE connection).
const WATCHDOG_ERROR_STRIKES = 3;
// Mention BLE-connection contention after this many consecutive failed
// connect cycles — the fridge accepts exactly ONE BLE connection, and the
// most common reason connects keep failing is the phone app holding it.
const CONTENTION_HINT_AFTER = 3;

// Human-readable "how long ago" for status lines.
function agoStr(ms) {
  const s = Math.round(ms / 1000);
  return s < 90 ? `${s}s` : `${Math.round(s / 60)}min`;
}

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
  let watchdog = null;
  // When the last parsed status frame landed (ms epoch) — data freshness, the
  // thing the plugin status reports instead of mere socket state.
  let lastFrameAt = null;
  // Consecutive watchdog-forced reconnects with no data in between.
  let blindStrikes = 0;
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
          description: 'How often to query the fridge for status (BLE command 0x01). '
            + 'Fridge temperatures move slowly — once a minute is plenty, and fewer '
            + 'polls mean less traffic on the fridge\'s single BLE connection.',
          default: 60,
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
        lastFrameAt = Date.now();
        if (watchdog) watchdog.frame();
        // Data is flowing again — recover from red immediately.
        blindStrikes = 0;
        app.setPluginStatus(`Connected — receiving data (last reading just now)`);
        lastStatus = { ...lastStatus, ...r };
        publishStatus(lastStatus);
      } else if (r.cmd === protocol.CMD.SET_TARGET_1 || r.cmd === protocol.CMD.SET_TARGET_2) {
        // target-set echo — re-query so the correct (freezer/fridge) zone republishes.
        poll();
      }
    }
  }

  // While red, ordinary status updates must not paper over the error — only a
  // real status frame (which resets blindStrikes) clears it.
  function setStatusUnlessRed(msg) {
    if (blindStrikes < WATCHDOG_ERROR_STRIKES) app.setPluginStatus(msg);
  }

  async function poll() {
    if (!ble || !ble.connected) return;
    // Refresh data freshness in the status each poll so it can go visibly
    // stale ("last reading 4min ago") instead of claiming Connected forever.
    if (lastFrameAt) setStatusUnlessRed(`Connected — last reading ${agoStr(Date.now() - lastFrameAt)} ago`);
    try {
      await ble.write(protocol.buildQuery());
    } catch (e) {
      // A failed poll write is a real signal (the link is probably dying, and
      // the watchdog is already counting down) — not a debug-level footnote.
      app.error(`poll write failed: ${e.message}`);
    }
  }

  // The data watchdog says the link is up but no frames have arrived within
  // the staleness threshold: force a disconnect and let the existing backoff
  // loop reconnect. After WATCHDOG_ERROR_STRIKES blind
  // cycles, surface it as a plugin error instead of looking healthy.
  function onWatchdogStale(silentMs) {
    blindStrikes += 1;
    app.error(`no data from fridge for ${agoStr(silentMs)} despite an open connection — forcing reconnect (${blindStrikes}/${WATCHDOG_ERROR_STRIKES} before error)`);
    const b = ble;
    if (!b) return;
    b.forceReconnect().then(() => {
      if (blindStrikes >= WATCHDOG_ERROR_STRIKES) {
        app.setPluginError(`No data from fridge despite ${blindStrikes} reconnects — check the fridge is on and in range, and close the Alpicool phone app (the fridge accepts only one BLE connection)`);
      } else {
        app.setPluginStatus(`Connected but silent for ${agoStr(silentMs)} — forced reconnect (${blindStrikes}/${WATCHDOG_ERROR_STRIKES})`);
      }
    }).catch((e) => app.error(`watchdog reconnect failed: ${e.message}`));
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
      { pollInterval: 60, pathPrefix: 'environment.inside.refrigerator', batteryId: 'fridge', fridgeUnitFallback: 'C', enableControl: false },
      opts || {}
    );
    if (!options.macAddress) {
      app.setPluginError('No fridge MAC address configured');
      return;
    }

    emitMeta();

    // plugin._bleFactory is a test seam — tests substitute a fake transport
    // the same way the watchdog tests inject a fake clock.
    ble = (plugin._bleFactory || ((o) => new FridgeBLE(o)))({
      mac: options.macAddress,
      log: (m) => app.debug(m),
      err: (m) => app.error(m),
    });
    ble.on('notify', onNotify);
    ble.on('connected', async () => {
      reassembler = new protocol.FrameReassembler();   // fresh frame buffer per connection
      if (watchdog) watchdog.connected();
      setStatusUnlessRed(`Connected to fridge ${options.macAddress} — waiting for first reading`);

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
    ble.on('disconnected', () => {
      if (watchdog) watchdog.disconnected();   // reconnect loop owns recovery while down
      const ago = lastFrameAt ? ` (last reading ${agoStr(Date.now() - lastFrameAt)} ago)` : '';
      setStatusUnlessRed(`Disconnected — reconnecting to ${options.macAddress}${ago}`);
    });
    ble.on('staleLink', (r) => {
      // The sibling of the phone-app contention case: the fridge is PRESENT
      // but a link on this computer (usually orphaned by an earlier run that
      // was killed rather than stopped) holds its single BLE connection, so
      // scans time out. Name it — a bare "scan timed out" sends the owner
      // hunting for a missing fridge that is sitting there the whole time.
      if (r.released) {
        setStatusUnlessRed('Fridge was already connected on this computer\'s Bluetooth '
          + '(link left by an earlier run) — released it, reconnecting');
      } else {
        setStatusUnlessRed('Fridge is present but ALREADY CONNECTED on this computer\'s Bluetooth '
          + `and the link could not be released (${r.detail || 'unknown D-Bus error'}) — `
          + `try: bluetoothctl disconnect ${options.macAddress}`);
      }
    });
    ble.on('connectFailed', (streak) => {
      // The fridge accepts exactly ONE BLE connection — when connects keep
      // failing, the likeliest cause is the phone app holding it. Say so
      // instead of looping "reconnecting" silently forever.
      if (streak >= CONTENTION_HINT_AFTER) {
        setStatusUnlessRed(`Cannot reach fridge (${streak} failed attempts) — if the Alpicool phone app is open, close it: the fridge accepts only one BLE connection`);
      }
    });
    ble.start();

    const periodMs = Math.max(5, options.pollInterval) * 1000;
    pollTimer = setInterval(poll, periodMs);
    watchdog = new DataWatchdog({
      staleMs: staleThresholdMs(periodMs),
      // Check at most once a minute so detection stays timely even when the
      // poll interval (and thus the threshold) is long.
      checkMs: Math.min(periodMs, 60000),
      onStale: onWatchdogStale,
    });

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
    if (watchdog) {
      watchdog.stop();   // must not leak a tick against the next start's connection
      watchdog = null;
    }
    let stopped = Promise.resolve();
    if (ble) {
      ble.removeAllListeners();
      // Await the teardown: ble.stop() releases the fridge's single BLE
      // connection via BlueZ and only resolves once it is down, so an
      // ordinary plugin restart never orphans the link. (Returned so a
      // server that awaits stop gets the guarantee; a SIGKILL is covered by
      // the self-heal on the next start.)
      stopped = ble.stop().catch(() => {});
      ble = null;
    }
    lastStatus = null;
    lastFrameAt = null;
    blindStrikes = 0;
    app.setPluginStatus('Stopped');
    return stopped;
  };

  return plugin;
};
