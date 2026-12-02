'use strict';
/* Replays network delays through the client race clock (public/js/clock.js)
 * and the same snapshot interpolation as public/js/main.js getView(), with a
 * car driving at constant speed, and checks the drawn motion is smooth.
 *
 * test/fixtures/wifi-rtt.txt is 1500 consecutive pings (seq, round-trip ms)
 * from an office Mac on Wi-Fi to the internal server: median ~6 ms, but one in
 * ten over 45 ms and a few over 100 ms. That network made the follow camera
 * judder about once a second.
 * Usage: node test/clock.js */
const fs = require('fs');
const path = require('path');
const RTClock = require('../public/js/clock.js');

let failures = 0;
function check(cond, msg) {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!cond) failures++;
}

const TICK = 1000 / 60;
const SPEED = 0.5; // px per ms
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function replay(rtts) {
  // Snapshot k leaves the server at k*TICK; websockets ride TCP, so a late
  // packet also holds up everything behind it.
  const arrivals = [];
  let prev = 0;
  rtts.forEach((rtt, k) => {
    const at = Math.max(prev, k * TICK + rtt / 2 + 2);
    arrivals.push({ t: k * TICK, x: k * TICK * SPEED, at });
    prev = at;
  });

  const clock = RTClock.create();
  const snaps = [];
  let ai = 0, last = null, seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const out = { frames: 0, freezes: 0, jumps: 0, backwards: 0, starved: 0, worst: 0, delays: [] };
  for (let now = 200; now < arrivals[arrivals.length - 1].at - 200; now += TICK + (rnd() - 0.5) * 2) {
    while (ai < arrivals.length && arrivals[ai].at <= now) {
      clock.onSnapshot(arrivals[ai].t, arrivals[ai].at);
      snaps.push(arrivals[ai]);
      if (snaps.length > 40) snaps.shift();
      ai++;
    }
    if (snaps.length < 2 || now < 1500) { last = null; continue; }
    // as getView(): bracket the render time, clamp, no extrapolation
    const rt = clock.renderTime(now);
    let j = snaps.length - 1;
    while (j > 0 && snaps[j].t > rt) j--;
    const s0 = snaps[j], s1 = snaps[Math.min(snaps.length - 1, j + 1)];
    const f = s1.t > s0.t ? clamp((rt - s0.t) / (s1.t - s0.t), 0, 1) : 0;
    const x = s0.x + (s1.x - s0.x) * f;
    if (last) {
      const step = x - last.x, ideal = (now - last.now) * SPEED;
      out.frames++;
      if (rt > snaps[snaps.length - 1].t) out.starved++;
      if (step < ideal * 0.4) out.freezes++;
      if (step > ideal * 1.6) out.jumps++;
      if (step < 0) out.backwards++;
      out.worst = Math.max(out.worst, Math.abs(step - ideal));
      out.delays.push(clock.delayMs);
    }
    last = { x, now };
  }
  out.delays.sort((a, b) => a - b);
  out.delayMed = out.delays[Math.floor(out.delays.length / 2)];
  return out;
}

const wifi = fs.readFileSync(path.join(__dirname, 'fixtures', 'wifi-rtt.txt'), 'utf8')
  .trim().split('\n').map((l) => Number(l.split(' ')[1]));
const clean = wifi.map(() => 8);

console.log('1. Bursty Wi-Fi (recorded)');
{
  const r = replay(wifi);
  console.log(`   ${r.frames} frames: ${r.freezes} freezes, ${r.jumps} jumps, ${r.starved} starved, worst step error ${r.worst.toFixed(1)}px, median delay ${r.delayMed.toFixed(0)}ms`);
  check(r.freezes === 0, 'the car never freezes on screen');
  check(r.jumps === 0, 'the car never jumps on screen');
  check(r.backwards === 0, 'the car never moves backwards');
  check(r.starved <= r.frames * 0.01, 'the render time outruns the newest snapshot on at most 1% of frames');
  check(r.delayMed <= RTClock.MAX_MS, 'the delay stays within its cap');
}

console.log('2. Steady wired network');
{
  const r = replay(clean);
  console.log(`   ${r.frames} frames: ${r.freezes} freezes, ${r.jumps} jumps, median delay ${r.delayMed.toFixed(0)}ms`);
  check(r.freezes === 0 && r.jumps === 0, 'smooth');
  check(r.delayMed <= RTClock.MIN_MS + 4, 'no extra delay (input lag) on a good network');
}

console.log('3. Recovers after a bad patch');
{
  // 25 s of the Wi-Fi recording, then 25 s of a clean network
  const clock = RTClock.create();
  let t = 0, peak = 0;
  for (const rtt of wifi) { clock.onSnapshot(t, t + rtt / 2); t += TICK; peak = Math.max(peak, clock.delayMs); }
  for (let i = 0; i < 25 * 60; i++) { clock.onSnapshot(t, t + 4); t += TICK; }
  console.log(`   delay after 25 s of clean network: ${clock.delayMs.toFixed(0)}ms (peak during Wi-Fi ${peak.toFixed(0)}ms)`);
  check(clock.delayMs <= RTClock.MIN_MS + 6, 'the delay shrinks back once the network is steady');
}

console.log('4. A real clock change is followed');
{
  const clock = RTClock.create();
  let t = 0;
  for (let i = 0; i < 300; i++) { clock.onSnapshot(t, t + 5); t += TICK; }
  const before = clock.renderTime(t);
  for (let i = 0; i < 60; i++) { clock.onSnapshot(t + 2000, t + 5); t += TICK; } // server time jumped 2 s
  check(clock.renderTime(t) - before > 1500, 'a jump of seconds is taken at once');
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL CLOCK TESTS PASSED');
process.exit(failures ? 1 : 0);
