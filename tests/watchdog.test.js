// The failure mode the watchdog guards against is a link that stays nominally
// CONNECTED while no status frames arrive — the plugin then polls into the
// void forever because recovery depends on a 'disconnected' event that never
// fires. So the things worth testing are: frames keep it quiet, sustained
// silence fires it EXACTLY ONCE, the legitimately quiet window right after
// connect does not trip it early, and stop/disconnect leave no timer behind.
// All timing is driven by a fake clock — no real sleeps.
const test = require('node:test');
const assert = require('node:assert');
const { DataWatchdog, staleThresholdMs } = require('../lib/watchdog.js');

// Minimal deterministic clock + interval scheduler.
function fakeClock() {
  let now = 0;
  let nextId = 1;
  const intervals = new Map();
  return {
    now: () => now,
    setIntervalFn: (fn, ms) => {
      const id = nextId++;
      intervals.set(id, { fn, ms, next: now + ms });
      return id;
    },
    clearIntervalFn: (id) => { intervals.delete(id); },
    pending: () => intervals.size,
    // Advance time, firing due interval ticks in order.
    advance: (ms) => {
      const end = now + ms;
      for (;;) {
        let due = null;
        for (const [id, t] of intervals) {
          if (t.next <= end && (!due || t.next < due.t.next)) due = { id, t };
        }
        if (!due) break;
        now = due.t.next;
        due.t.next += due.t.ms;
        due.t.fn();
      }
      now = end;
    },
  };
}

function makeWatchdog(clock, opts = {}) {
  const fired = [];
  const wd = new DataWatchdog({
    staleMs: 90,   // "3 poll intervals" at a 30ms fake poll interval
    checkMs: 30,
    onStale: (silentMs) => fired.push(silentMs),
    now: clock.now,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    ...opts,
  });
  return { wd, fired };
}

test('a frame arriving keeps the link alive', () => {
  const clock = fakeClock();
  const { wd, fired } = makeWatchdog(clock);
  wd.connected();
  // Frames every 25ms — always inside the 90ms budget.
  for (let i = 0; i < 20; i++) {
    clock.advance(25);
    wd.frame();
  }
  assert.strictEqual(fired.length, 0, 'regular frames must never trip the watchdog');
  wd.stop();
});

test('silence past the threshold triggers exactly one stale callback', () => {
  const clock = fakeClock();
  const { wd, fired } = makeWatchdog(clock);
  wd.connected();
  clock.advance(20);
  wd.frame();          // one frame lands, then the fridge goes silent
  clock.advance(1000); // way past staleMs, many check ticks
  assert.strictEqual(fired.length, 1, 'one stale episode must fire exactly one forced reconnect');
  assert.ok(fired[0] >= 90, `reported silence (${fired[0]}ms) must be at least staleMs`);
  assert.strictEqual(clock.pending(), 0, 'after firing, the watchdog must stop ticking until reconnected');
  wd.stop();
});

test('the quiet window right after connect does not trip it early', () => {
  const clock = fakeClock();
  const { wd, fired } = makeWatchdog(clock);
  wd.connected();      // no frame ever arrives
  clock.advance(89);   // just inside the budget measured FROM CONNECT
  assert.strictEqual(fired.length, 0, 'silence is budgeted from connect, not fired at the first tick');
  clock.advance(60);   // now past it
  assert.strictEqual(fired.length, 1, 'a connection that never yields data must still be declared dead');
  wd.stop();
});

test('reconnect after a firing re-arms it', () => {
  const clock = fakeClock();
  const { wd, fired } = makeWatchdog(clock);
  wd.connected();
  clock.advance(1000);
  assert.strictEqual(fired.length, 1);
  wd.connected();      // the backoff loop got us a new connection
  clock.advance(1000);
  assert.strictEqual(fired.length, 2, 'each new silent connection must fire again');
  wd.stop();
});

test('disconnect pauses it — no firing against a torn-down connection', () => {
  const clock = fakeClock();
  const { wd, fired } = makeWatchdog(clock);
  wd.connected();
  clock.advance(20);
  wd.disconnected();   // BLE stack reported the drop; backoff loop owns recovery
  clock.advance(10000);
  assert.strictEqual(fired.length, 0, 'a dropped link is the reconnect loop\'s job, not the watchdog\'s');
  assert.strictEqual(clock.pending(), 0, 'no timer may keep running while disconnected');
  wd.stop();
});

test('stop leaves no timer behind', () => {
  const clock = fakeClock();
  const { wd, fired } = makeWatchdog(clock);
  wd.connected();
  assert.strictEqual(clock.pending(), 1);
  wd.stop();
  assert.strictEqual(clock.pending(), 0, 'plugin stop must clear the watchdog timer');
  clock.advance(100000);
  assert.strictEqual(fired.length, 0, 'a stopped watchdog must never fire');
});

test('staleness threshold: 3x poll interval, capped for long intervals', () => {
  // Normal configs self-scale at 3x…
  assert.strictEqual(staleThresholdMs(30_000), 90_000, '30s poll → 90s threshold');
  assert.strictEqual(staleThresholdMs(60_000), 180_000, '60s poll → 3min threshold');
  // …but a long poll interval must not quietly disable the protection: the
  // grace beyond one poll interval is capped (30min poll → 35min, not 90min)…
  assert.strictEqual(staleThresholdMs(30 * 60_000), 35 * 60_000, 'cap: 30min poll → 35min, not 90min');
  // …and the threshold always exceeds one poll interval, so a slow-poll
  // config can never false-positive between two legitimately spaced answers.
  for (const p of [5_000, 60_000, 10 * 60_000, 60 * 60_000]) {
    assert.ok(staleThresholdMs(p) > p, `threshold must exceed the ${p}ms poll interval`);
  }
});

test('connected() twice does not leak the first timer', () => {
  const clock = fakeClock();
  const { wd } = makeWatchdog(clock);
  wd.connected();
  wd.connected();      // e.g. a fast reconnect
  assert.strictEqual(clock.pending(), 1, 'restart must replace the timer, not stack a second one');
  wd.stop();
  assert.strictEqual(clock.pending(), 0);
});
