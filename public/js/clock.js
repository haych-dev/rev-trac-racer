/* Rev-Trac Racer — the client's race clock.
 * The server sends a snapshot every tick stamped with its own race time. The
 * client draws the race slightly in the past (the render delay), interpolating
 * between the two snapshots around that moment. This decides what "now" is in
 * race time and how big the delay should be. It is pure, with no DOM or
 * sockets, so test/clock.js can replay a recorded network and check it.
 *
 *   const clock = RTClock.create();
 *   socket.on('state', (snap) => clock.onSnapshot(snap.t, performance.now()));
 *   const rt = clock.renderTime(performance.now()); // race time to draw
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RTClock = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const MIN_MS = 34, MAX_MS = 130, START_MS = 60;
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  const TICK_MS = 1000 / 60;

  function create() {
    const c = {
      offset: null,       // race time minus local time, from the fastest arrivals
      delayMs: START_MS,  // render delay (adaptive)
      lateMax: 0,         // worst recent lateness in ms, decaying
    };
    c.onSnapshot = (t, now) => {
      const sample = t - now;
      // A snapshot that arrives late says something about the network, not the
      // clock: the true offset is what the FASTEST snapshots show. So follow
      // early arrivals quickly and late ones only very slowly. Averaging them
      // (as this used to) dragged race time back after every burst of late
      // packets, and on bursty Wi-Fi the screen froze and jumped about once a
      // second.
      if (c.offset === null || Math.abs(sample - c.offset) > 400) c.offset = sample;
      else if (sample > c.offset) c.offset += (sample - c.offset) * 0.5;
      else c.offset += (sample - c.offset) * 0.002;
      // Size the delay from how late snapshots really are: the worst lateness
      // seen lately (forgotten over a few seconds) plus a tick of headroom.
      // Grows fast so the next burst is covered, shrinks slowly so it does not
      // pump, and on a steady network sits at the minimum (no added lag).
      const late = Math.max(0, c.offset - sample);
      c.lateMax = Math.max(c.lateMax * 0.995, late);
      const want = clamp(c.lateMax + TICK_MS * 1.2, MIN_MS, MAX_MS);
      c.delayMs += (want - c.delayMs) * (want > c.delayMs ? 0.15 : 0.02);
    };
    c.renderTime = (now) => now + c.offset - c.delayMs;
    return c;
  }

  return { create, MIN_MS, MAX_MS };
});
