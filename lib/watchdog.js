'use strict';

// Data watchdog for the fridge link.
//
// Every guard in lib/ble.js defends the SOCKET — scan/connect/GATT timeouts,
// reconnect with backoff — but none of it can see whether status frames
// actually arrive. A BLE link can stay nominally connected while the fridge
// stops answering; the plugin then polls into the void forever, publishing
// nothing, with no error, because recovery depends entirely on the stack
// firing 'disconnected'. This class watches the DATA instead: the owner
// reports every parsed status frame, and if none arrives for `staleMs` while
// the link claims to be up, `onStale` fires so the owner can force a
// disconnect and let the existing reconnect machinery take over.
//
// Timer/clock functions are injectable so the behaviour is unit-testable with
// fake timers (see tests/watchdog.test.js) — same reasoning as withTimeout in
// lib/ble.js: the failure mode is silence, so the tests must prove it fires,
// fires once, and never leaks a timer.

// Silence threshold for a given poll interval. 3× the interval self-scales
// for normal configs (one unanswered poll can be an RF blip, two can straddle
// a slow answer, three means the fridge has stopped talking) — but the excess
// over one poll interval is capped so a very long poll interval cannot
// quietly disable the protection (a 30-minute poll must not mean a 90-minute
// watchdog). The threshold always stays above one full poll interval plus the
// grace, so a slow-poll config can never false-positive between two
// legitimately spaced answers.
const STALE_GRACE_CAP_MS = 5 * 60 * 1000;
function staleThresholdMs(pollIntervalMs) {
  return Math.min(3 * pollIntervalMs, pollIntervalMs + STALE_GRACE_CAP_MS);
}

class DataWatchdog {
  // opts: {
  //   staleMs   — declare the link dead after this long without a frame
  //   checkMs   — how often to check (granularity of detection)
  //   onStale   — callback(silentMs) when staleness is detected
  //   now, setIntervalFn, clearIntervalFn — injectable for tests
  // }
  constructor(opts) {
    this.staleMs = opts.staleMs;
    this.checkMs = opts.checkMs || Math.max(1, Math.floor(opts.staleMs / 3));
    this.onStale = opts.onStale;
    this._now = opts.now || Date.now;
    this._setInterval = opts.setIntervalFn || setInterval;
    this._clearInterval = opts.clearIntervalFn || clearInterval;
    this._timer = null;
    // Time of the last frame — or of the connect, so the legitimately quiet
    // window right after connect (before the first poll is answered) counts
    // against the same staleMs budget instead of tripping the watchdog early.
    this._baseline = null;
  }

  // The link came up: start (or restart) watching, measuring from now.
  connected() {
    this._stopTimer();
    this._baseline = this._now();
    this._timer = this._setInterval(() => this._check(), this.checkMs);
    // Never hold the process open for a watchdog tick.
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
  }

  // A status frame arrived — the link is demonstrably alive.
  frame() {
    if (this._baseline !== null) this._baseline = this._now();
  }

  // The link dropped: the reconnect loop owns recovery while it is down, so
  // stop checking (a watchdog firing against a torn-down connection would
  // force-disconnect a connection that no longer exists).
  disconnected() {
    this._stopTimer();
    this._baseline = null;
  }

  // Plugin stop — must leave no timer behind.
  stop() {
    this._stopTimer();
    this._baseline = null;
  }

  get running() {
    return this._timer !== null;
  }

  _stopTimer() {
    if (this._timer !== null) {
      this._clearInterval(this._timer);
      this._timer = null;
    }
  }

  _check() {
    if (this._baseline === null) return;
    const silentMs = this._now() - this._baseline;
    if (silentMs >= this.staleMs) {
      // Fire exactly once per stale episode: stop watching until the owner
      // reconnects and calls connected() again.
      this._stopTimer();
      this._baseline = null;
      this.onStale(silentMs);
    }
  }
}

module.exports = { DataWatchdog, staleThresholdMs, STALE_GRACE_CAP_MS };
