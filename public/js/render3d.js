/* Rev-Trac Racer — 3D renderer (PROTOTYPE).
 *
 * A drop-in alternative to js/render.js: same frame(view, dt, now), resize(),
 * resetRace() and fx API, fed the same interpolated view, so the server,
 * physics and networking are untouched. Toggled with V in a race; loaded on
 * demand by main.js so nobody downloads three.js unless they ask for it.
 *
 * World units are the game's pixels. The track lies on the XZ plane: world
 * (x, y) -> three (x, 0, y), Y up. A world heading `a` (atan2 in screen space)
 * is a rotation of -a about Y.
 *
 * Everything static (ground, road, kerbs, rails, furniture, scenery, logo) is
 * built once per map; per frame only cars, boxes, hazards, missiles,
 * particles, the camera and the 2D overlay (minimap, vignettes, ink, outage)
 * change.
 */
import * as THREE from '../vendor/three.module.min.js';

const { THEMES, pointAt, closest } = window.RTMaps;
const F = window.RTItems.FLAGS;
const TAU = Math.PI * 2;
const KERB = 8, RAIL_IN = 8, RAIL_OUT = 14, RAIL_H = 20;

// Sky and fog per theme (the 2D themes only define ground colours).
const SKY = {
  dark: 0x0b1020, day: 0x9fd0f0, snow: 0xcfe3f2, desert: 0xf0d9a8, autumn: 0xd8c39a,
  beach: 0xa8dcf5, night: 0x0b1020, lava: 0x240c08, datacenter: 0x0a0e15, void: 0x0c0620,
  christmas: 0xc9dcee,
};
const skyFor = (name, theme) => SKY[name] ?? (theme.dark ? SKY.dark : SKY.day);

const col = (hex) => new THREE.Color(hex);
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const angLerp = (a, b, k) => { let d = (b - a) % TAU; if (d > Math.PI) d -= TAU; if (d < -Math.PI) d += TAU; return a + d * k; };

function canvasTexture(w, h, draw) {
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  draw(cv.getContext('2d'), w, h);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function textSprite(text, color, px = 40) {
  const pad = 14;
  const tmp = document.createElement('canvas').getContext('2d');
  tmp.font = `800 ${px}px "DM Sans", system-ui, sans-serif`;
  const w = Math.ceil(tmp.measureText(text).width) + pad * 2, h = px + pad * 2;
  const tex = canvasTexture(w, h, (c) => {
    c.font = `800 ${px}px "DM Sans", system-ui, sans-serif`;
    c.textAlign = 'center'; c.textBaseline = 'middle';
    c.lineWidth = px * 0.22; c.strokeStyle = 'rgba(0,0,0,0.8)';
    c.strokeText(text, w / 2, h / 2);
    c.fillStyle = color; c.fillText(text, w / 2, h / 2);
  });
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  sp.userData.aspect = w / h;
  sp.renderOrder = 10;
  return sp;
}

// ---- track geometry --------------------------------------------------------
// Points along the loop with unit tangents/normals, sampled from the path.
function loopSamples(path, step) {
  const n = Math.max(64, Math.ceil(path.total / step));
  const out = [];
  for (let i = 0; i < n; i++) {
    const u = i / n, p = pointAt(path, u);
    out.push({ u, d: u * path.total, x: p.x, y: p.y, nx: -p.ty, ny: p.tx });
  }
  return out;
}

// A flat strip between lateral offsets a..b (negative = right side), at
// height y. colorAt(d) gives the colour for the segment starting at distance d.
// `closed` joins the last sample back to the first (the whole loop).
function strip(samples, a, b, y, colorAt, closed = true) {
  const pos = [], cols = [];
  const n = samples.length;
  const c = new THREE.Color();
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const s0 = samples[i], s1 = samples[(i + 1) % n];
    const p = (s, o) => [s.x + s.nx * o, y, s.y + s.ny * o];
    const A = p(s0, a), B = p(s0, b), C = p(s1, a), D = p(s1, b);
    // counter-clockwise seen from above, so the face (and its normal) points up
    pos.push(...A, ...B, ...C, ...B, ...D, ...C);
    c.set(colorAt ? colorAt(s0.d) : 0xffffff);
    for (let k = 0; k < 6; k++) cols.push(c.r, c.g, c.b);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  // flat on the ground: every normal points straight up
  const nrm = new Float32Array(pos.length);
  for (let i = 1; i < nrm.length; i += 3) nrm[i] = 1;
  g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  return g;
}

// A solid rail: inner face, top and outer face between offsets a..b (|a|<|b|).
// `skip(x, y)` drops pieces that would stand on another stretch of road, so a
// circuit that crosses itself is not walled off at the crossing.
function rail(samples, a, b, h, skip) {
  const pos = [];
  const n = samples.length;
  for (let i = 0; i < n; i++) {
    const s0 = samples[i], s1 = samples[(i + 1) % n];
    const P = (s, o, y) => [s.x + s.nx * o, y, s.y + s.ny * o];
    const mid = (a + b) / 2;
    if (skip && skip((s0.x + s1.x) / 2 + ((s0.nx + s1.nx) / 2) * mid, (s0.y + s1.y) / 2 + ((s0.ny + s1.ny) / 2) * mid)) continue;
    const quad = (p0, p1, p2, p3) => pos.push(...p0, ...p1, ...p2, ...p2, ...p1, ...p3);
    quad(P(s0, a, 0), P(s1, a, 0), P(s0, a, h), P(s1, a, h));     // inner face
    quad(P(s0, a, h), P(s1, a, h), P(s0, b, h), P(s1, b, h));     // top
    quad(P(s0, b, h), P(s1, b, h), P(s0, b, 0), P(s1, b, 0));     // outer face
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

// ---- cars -----------------------------------------------------------------
// Each body type is a small model: a side profile extruded across the car's
// width for the shell, plus glass, lights, trim and four wheels. x is forward,
// y is up, z is across. To keep draw calls down a car is merged into three
// meshes (paint, trim, lights) plus its wheels; trim and lights carry their
// colours per vertex.
const C = { glass: 0x1b2636, dark: 0x16181d, chrome: 0xc9ced6, rim: 0xd9dde4, tyre: 0x15171c,
  head: 0xfff3c4, tail: 0xff2b2b, white: 0xf4f6f8, seat: 0x2a2d35, wood: 0x9a6a3a, amber: 0xffa31a };

function mergeC(parts) {
  const geo = merge(parts.map((p) => p[0]));
  const n = geo.attributes.position.count;
  const colr = new Float32Array(n * 3);
  let o = 0;
  const k = new THREE.Color();
  for (const [g, hex] of parts) {
    k.set(hex);
    const cnt = (g.index ? g.index.count : g.attributes.position.count);
    for (let i = 0; i < cnt; i++, o++) { colr[o * 3] = k.r; colr[o * 3 + 1] = k.g; colr[o * 3 + 2] = k.b; }
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colr, 3));
  return geo;
}
// side profile [[x, y], ...] extruded to width w, edges softened
function prof(pts, w, bevel = 0.8) {
  const s = new THREE.Shape();
  s.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) s.lineTo(pts[i][0], pts[i][1]);
  s.closePath();
  const d = Math.max(0.2, w - 2 * bevel);
  const g = new THREE.ExtrudeGeometry(s, { depth: d, steps: 1, bevelEnabled: bevel > 0, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 1 });
  g.deleteAttribute('uv');
  return at(g, 0, 0, -d / 2);
}
const box = (l, h, w, x, y, z) => at(new THREE.BoxGeometry(l, h, w), x, y, z);
const ball = (rx, ry, rz, x, y, z) => { const g = new THREE.SphereGeometry(1, 14, 10); g.scale(rx, ry, rz); return at(g, x, y, z); };
const tubeX = (r, l, x, y, z) => { const g = new THREE.CylinderGeometry(r, r, l, 10); g.rotateZ(Math.PI / 2); return at(g, x, y, z); };
const both = (f) => [f(-1), f(1)];   // mirror a part across the car

// Every builder returns { paint: [geo], trim: [[geo, colour]], lights: [[geo, colour]],
// wheels: { r, w, rear: x, front: x, track: half-width, rearR? }, flameY, tail: x }.
const CAR_MODELS = {
  muscle() {
    const W = 24;
    return {
      paint: [
        prof([[-22, 4], [22, 4], [22.5, 10], [20, 13.2], [-19, 14], [-22, 12.5]], W),
        box(12, 1.2, W * 0.72, -4, 21.4, 0),                       // roof
        box(3.5, 1, W - 1, -21, 17.6, 0),                          // boot spoiler
      ],
      trim: [
        [prof([[-14, 13.8], [-10.5, 21], [2.5, 21], [9, 13.6]], W * 0.78, 0.4), C.glass],
        [box(9, 2.2, 7, 12, 14.2, 0), C.dark],                     // bonnet scoop
        ...both((s) => [box(40, 0.3, 2.2, 0, 14.25, s * 3.2), C.white]),   // racing stripes
        ...both((s) => [box(11.5, 0.3, 2.2, -4, 22.1, s * 3.2), C.white]),
        ...both((s) => [box(1.2, 3.4, 1.2, -21, 15.6, s * 9), C.dark]),    // spoiler struts
        [box(1.2, 3.2, 13, 22.6, 8.4, 0), C.dark],                 // grille
        [box(2, 2, W + 0.6, 22.3, 5.2, 0), C.chrome],              // bumpers
        [box(2, 2, W + 0.6, -22.3, 5.4, 0), C.chrome],
        ...both((s) => [tubeX(1.1, 4, -23, 4.6, s * 7), C.chrome]),
      ],
      lights: [
        ...both((s) => [box(1, 2.6, 4.6, 22.9, 9.6, s * 8.6), C.head]),
        ...both((s) => [box(1, 2.2, 6.5, -22.7, 10.6, s * 7.6), C.tail]),
      ],
      wheels: { r: 7, w: 6, rear: -13.5, front: 13.5, track: W / 2 + 0.5 }, flameY: 8, tail: -23,
    };
  },
  wedge() {
    const W = 24;
    return {
      paint: [
        prof([[-23, 4], [23.5, 4], [23.5, 6], [11, 11], [-6, 13.5], [-20, 13.2], [-23, 10.5]], W),
        box(8, 1, W * 0.6, -3, 18.2, 0),                           // roof
        box(4.5, 1, W + 1, -21, 19.6, 0),                          // rear wing
        ...both((s) => box(4.5, 6, 1, -21, 16.6, s * (W / 2))),    // wing endplates
      ],
      trim: [
        [prof([[-10.5, 13.2], [-6.5, 18], [1.5, 18], [11.5, 11.2]], W * 0.7, 0.4), C.glass],
        [box(4, 1, W + 1.5, 22.5, 4.3, 0), C.dark],                // splitter
        [box(7, 1.6, W - 4, -18, 13.6, 0), C.dark],                // engine cover louvres
        ...both((s) => [box(9, 3.5, 0.8, -8, 9, s * (W / 2 + 0.2)), C.dark]),   // side intakes
        ...both((s) => [box(22, 0.8, 0.5, 4, 5.4, s * (W / 2 + 0.2)), C.dark]), // sills
        [box(1.5, 2.5, W - 6, -23.2, 6, 0), C.dark],               // diffuser
        ...both((s) => [tubeX(1.3, 3, -23.5, 7.5, s * 3), C.chrome]),
      ],
      lights: [
        ...both((s) => [box(4, 0.9, 4.5, 19.5, 7.9, s * 8.5), C.head]),
        [box(0.8, 1.2, W - 3, -23.4, 11, 0), C.tail],              // full-width light bar
      ],
      wheels: { r: 7, w: 6.5, rear: -14, front: 14.5, track: W / 2 + 0.5 }, flameY: 8, tail: -23.5,
    };
  },
  formula() {
    return {
      paint: [
        prof([[-20, 4.5], [10, 4.5], [24, 5], [24, 6.5], [8, 10], [-3, 11.5], [-9, 16.5], [-12, 16.5], [-20, 11]], 9, 1),
        ...both((s) => box(15, 5, 5.5, -5, 7.5, s * 7.2)),         // side pods
        box(5.5, 1, 27, 24, 4.6, 0),                               // front wing
        ...both((s) => box(6, 3.5, 0.9, 24, 5.8, s * 13.5)),
        box(5.5, 1.2, 21, -22, 19.5, 0),                           // rear wing
        box(5, 1, 21, -22, 15.5, 0),
        ...both((s) => box(6.5, 9, 0.9, -22, 16, s * 10.5)),
      ],
      trim: [
        [box(40, 1, 12, -1, 4, 0), C.dark],                        // floor
        [box(6, 2, 6, -3.5, 11.6, 0), C.dark],                     // cockpit opening
        ...both((s) => [box(2.5, 3.5, 1, 2.5, 7.5, s * 10), C.dark]),       // pod inlets
        ...both((s) => [box(1.2, 1, 9, 13.5, 7, s * 8), C.dark]),           // front suspension
        ...both((s) => [box(1.2, 1, 7, -15.5, 8, s * 8), C.dark]),          // rear suspension
        [box(1.2, 6, 1.2, -21, 12.5, 0), C.dark],                  // rear wing pillar
        [ball(3.2, 3.2, 3.2, -3.5, 14.2, 0), C.white],             // helmet
        [box(1.6, 1.3, 4.6, -1.2, 14.6, 0), C.dark],               // visor
        [prof([[-8, 15.5], [-1, 17.5], [2, 12], [1, 12], [-1.5, 16.3], [-8, 14.5]], 1.2, 0), C.dark], // halo
      ],
      lights: [[box(0.8, 2.4, 2, -24.6, 9, 0), C.tail]],
      wheels: { r: 6.5, w: 6, rearR: 7.5, rearW: 7.5, rear: -15.5, front: 13.5, track: 13 }, flameY: 8, tail: -24,
    };
  },
  kart() {
    return {
      paint: [
        prof([[7, 4], [17.5, 4], [17.5, 6], [11, 9.5], [7, 9.5]], 10, 1),   // nose
        ...both((s) => box(15, 3.6, 4, -1, 6, s * 9)),              // side pods
        box(3, 3, 22, -16.5, 6.5, 0),                               // rear bumper
        ball(3.6, 3.6, 3.6, -7.5, 19.5, 0),                         // helmet
      ],
      trim: [
        [box(31, 1.6, 13, -1, 4.2, 0), C.dark],                     // floor pan
        [prof([[-11, 5], [-3.5, 5], [-3.5, 7], [-8, 7.8], [-10.5, 15.5], [-12.5, 15.5]], 8.5, 0.6), C.seat],
        [box(4.5, 8, 6.5, -7.5, 12.5, 0), C.white],                 // driver's torso
        ...both((s) => [box(8, 1.8, 1.8, -3, 13.5, s * 3.6), C.white]),     // arms
        [box(1.8, 1.4, 5, -4.8, 19.9, 0), C.dark],                  // visor
        [tilt(new THREE.CylinderGeometry(0.6, 0.6, 9, 6), 0, -0.9).translate(4.5, 9.5, 0), C.dark], // steering column
        [new THREE.TorusGeometry(2.8, 0.6, 6, 14).rotateY(Math.PI / 2).rotateZ(-0.6).translate(1.5, 13, 0), C.dark],
        [box(6, 5, 5, -13, 8, 6.5), C.chrome],                      // engine
        [tubeX(1, 7, -15, 6.5, -6.5), C.chrome],                    // exhaust
        [box(1.2, 1, 24, 10.5, 5.5, 0), C.dark],                    // axles
        [box(1.2, 1, 24, -12, 5.5, 0), C.dark],
        [box(1.5, 1.5, 12, 18, 5, 0), C.dark],                      // front bumper
      ],
      lights: [],
      wheels: { r: 5, w: 6, rearR: 5.6, rearW: 7.5, rear: -12, front: 10.5, track: 12.5 }, flameY: 7, tail: -18,
    };
  },
  van() {
    const W = 26;
    return {
      paint: [prof([[-23, 4], [23, 4], [23.5, 12], [21, 15.5], [15.5, 26.5], [-23, 26.5]], W, 1.2)],
      trim: [
        [prof([[21.6, 15.6], [16.4, 25.6], [15.4, 25.6], [20.6, 15.6]], W * 0.84, 0), C.glass],   // windscreen
        ...both((s) => [box(8.5, 6.5, 0.6, 9.5, 20.5, s * (W / 2 + 0.1)), C.glass]),              // door windows
        ...both((s) => [box(36, 2.2, 0.5, -3, 13.5, s * (W / 2 + 0.15)), C.white]),               // side stripe
        ...both((s) => [box(0.4, 17, 0.5, 4, 14.5, s * (W / 2 + 0.15)), C.dark]),                 // door seams
        ...both((s) => [box(0.4, 17, 0.5, -9, 14.5, s * (W / 2 + 0.15)), C.dark]),
        [box(0.5, 17, 0.5, -23.3, 16, 0), C.dark],                  // rear door split
        ...both((s) => [box(0.6, 5, 7, -23.3, 21.5, s * 6), C.glass]),      // rear windows
        [box(2.2, 3, W + 0.8, 23, 5.6, 0), C.dark],                 // bumpers
        [box(2.2, 3, W + 0.8, -23, 5.6, 0), C.dark],
        [box(1, 2.6, 12, 23.7, 10, 0), C.dark],                     // grille
        ...both((s) => [box(30, 1, 1, -5, 28.4, s * 9), C.chrome]),         // roof rack
        ...[-16, -5, 6].map((x) => [box(1, 1.6, 20, x, 27.6, 0), C.chrome]),
        ...both((s) => [box(2, 2.5, 1.5, 17, 19, s * (W / 2 + 1.2)), C.dark]),  // mirrors
      ],
      lights: [
        ...both((s) => [box(1, 2.6, 4.5, 23.7, 10.2, s * 9.6), C.head]),
        ...both((s) => [box(0.8, 6, 2, -23.4, 13, s * 11.6), C.tail]),
      ],
      wheels: { r: 7, w: 6, rear: -14, front: 14, track: W / 2 + 0.3 }, flameY: 10, tail: -23.5,
    };
  },
  ute() {
    const W = 24;
    return {
      paint: [
        prof([[-23, 4.5], [23, 4.5], [23.5, 11.5], [21.5, 14.5], [6, 15.5], [-23, 15.5]], W),
        prof([[-3, 15], [-1.5, 24.5], [9.5, 24.5], [15.5, 15]], W * 0.9, 0.8),      // cab
        ...both((s) => box(20, 3, 1.2, -13, 17, s * (W / 2 - 0.6))),   // tray sides
        box(1.2, 3, W, -22.4, 17, 0),                                // tailgate
      ],
      trim: [
        [prof([[15.9, 15.4], [10, 24.2], [9, 24.2], [14.9, 15.4]], W * 0.78, 0), C.glass],   // windscreen
        ...both((s) => [box(9.5, 5.6, 0.6, 4.5, 20.4, s * (W * 0.45 + 0.1)), C.glass]),
        [box(0.6, 5, W * 0.7, -2.6, 20.6, 0), C.glass],             // rear window
        [box(19, 0.5, W - 3, -13, 15.9, 0), C.dark],                // tray floor
        [box(7, 6, 8, -15, 19, 3), C.wood],                         // cargo crate
        [box(7.4, 1, 8.4, -15, 19, 3), C.dark],
        [box(5, 4, 6, -8, 18, -5), C.wood],
        ...both((s) => [box(1.4, 11, 1.4, -4.5, 21, s * (W / 2 - 1.5)), C.chrome]),  // roll bar
        [box(1.4, 1.4, W - 3, -4.5, 26.4, 0), C.chrome],
        ...both((s) => [box(1.4, 8, 1.4, 24.6, 9, s * 6), C.chrome]),               // bull bar
        [box(1.4, 1.4, W - 4, 24.6, 12.5, 0), C.chrome],
        [box(1.4, 1.4, W - 4, 24.6, 7, 0), C.chrome],
        [box(2, 2.4, W + 0.6, -23, 5.6, 0), C.dark],                // rear bumper
        ...both((s) => [box(12, 2.6, 1, 14, 8, s * (W / 2 + 0.6)), C.dark]),        // wheel-arch flares
        ...both((s) => [box(12, 2.6, 1, -14, 8, s * (W / 2 + 0.6)), C.dark]),
      ],
      lights: [
        ...both((s) => [box(1, 2.4, 4.4, 23.8, 11, s * 8.8), C.head]),
        ...both((s) => [box(1, 1.2, 2, 25.4, 13.8, s * 4), C.amber]),   // spotlights on the bar
        ...both((s) => [box(0.8, 3.6, 2.2, -23.2, 12, s * 10.4), C.tail]),
      ],
      wheels: { r: 8, w: 6.5, rear: -14, front: 14, track: W / 2 + 0.6 }, flameY: 9, tail: -24,
    };
  },
  roadster() {
    const W = 22;
    return {
      paint: [
        prof([[-21, 4], [21, 4], [21.5, 8], [17, 11.6], [4, 12.6], [-14, 12.6], [-21, 10]], W, 1.2),
        ...both((s) => ball(5.5, 1.6, 3.4, -13, 12.8, s * 4.6)),     // fairings behind the seats
        ball(3.1, 3.1, 3.1, -6.5, 16, -4.6),                         // helmet
      ],
      trim: [
        [prof([[5.6, 12.6], [2.6, 17.8], [1.8, 17.8], [4.8, 12.6]], W * 0.82, 0), C.glass],   // windscreen
        [box(1.2, 0.9, W * 0.84, 2.2, 18.1, 0), C.chrome],
        [box(12, 0.5, W * 0.74, -4, 13.1, 0), C.dark],              // cockpit
        ...both((s) => [box(4.5, 5.5, 6.5, -8, 13.5, s * 4.6), C.seat]),
        [box(1.6, 1.3, 4.4, -4.4, 16.4, -4.6), C.dark],             // visor
        ...both((s) => [box(1.2, 4.5, 5.5, -10.6, 15.5, s * 4.6), C.chrome]),   // roll hoops
        [box(30, 0.3, 2.4, 3, 12.75, 0), C.white],                  // centre stripe
        [box(1.2, 2.2, 9, 21.9, 6.6, 0), C.dark],                   // grille
        [box(1.6, 1.4, W, -21.4, 5.2, 0), C.chrome],
        ...both((s) => [tubeX(1, 3.5, -22, 5, s * 6), C.chrome]),
        ...both((s) => [box(2, 1.6, 1.2, 5, 14, s * (W / 2 + 0.8)), C.chrome]),  // mirrors
      ],
      lights: [
        ...both((s) => [ball(0.9, 1.9, 2.2, 20.6, 9.2, s * 7.4), C.head]),
        ...both((s) => [ball(0.8, 1.5, 2.4, -21.2, 9.6, s * 7.2), C.tail]),
      ],
      wheels: { r: 7, w: 6, rear: -13, front: 13.5, track: W / 2 + 0.6 }, flameY: 8, tail: -22,
    };
  },
  beetle() {
    const W = 24;
    return {
      paint: [
        prof([[-18.5, 5], [18.5, 5], [19.5, 9.5], [15, 14], [-15, 14], [-19.5, 9.5]], W - 3, 2),
        ball(7.5, 10.4, W * 0.36, -1, 13.5, 0),                        // roof (inside the glass bubble)
        ...both((s) => ball(8.5, 6, 3.5, 12, 8.5, s * (W / 2 - 2))), // round wings over the wheels
        ...both((s) => ball(8.5, 6, 3.5, -12, 8.5, s * (W / 2 - 2))),
        ball(7, 3.5, 7, 15.5, 11, 0),                               // bonnet bulge
      ],
      trim: [
        [ball(11.5, 9, W * 0.4, -1, 13.6, 0), C.glass],             // bubble canopy
        [box(1.6, 1.6, W - 2, 20, 6, 0), C.chrome],                 // bumpers
        [box(1.6, 1.6, W - 2, -20, 6, 0), C.chrome],
        ...both((s) => [box(16, 1.2, 1.4, 0, 5.6, s * (W / 2 - 0.4)), C.dark]),  // running boards
        [tubeX(1, 3.5, -20.5, 5, 5), C.chrome],
        [box(6, 0.4, 5, -16, 13.2, 0), C.dark],                     // engine vents
      ],
      lights: [
        ...both((s) => [ball(1.2, 2.3, 2.3, 18.4, 10.6, s * 7.4), C.head]),
        ...both((s) => [ball(1, 1.6, 1.6, -19.2, 10.4, s * 7.6), C.tail]),
      ],
      wheels: { r: 6.5, w: 5.5, rear: -12, front: 12, track: W / 2 - 0.5 }, flameY: 9, tail: -20,
    };
  },
};

// tyre + rim + spokes, merged; the axle runs along z so rotation.z spins it
const wheelGeos = new Map();
function wheelGeo(r, w) {
  const key = `${r}:${w}`;
  if (wheelGeos.has(key)) return wheelGeos.get(key);
  const cyl = (rad, wid, seg) => { const g = new THREE.CylinderGeometry(rad, rad, wid, seg); g.rotateX(Math.PI / 2); return g; };
  const g = mergeC([
    [cyl(r, w, 18), C.tyre],
    [cyl(r * 0.62, w + 0.5, 14), C.rim],
    [box(r * 1.1, 1.3, w + 0.9, 0, 0, 0), C.dark],
    [box(1.3, r * 1.1, w + 0.9, 0, 0, 0), C.dark],
    [cyl(r * 0.2, w + 1.3, 8), C.chrome],
  ]);
  g.userData.shared = true;
  wheelGeos.set(key, g);
  return g;
}
const wheelMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.2 });
wheelMat.userData.shared = true;

function buildCar(car) {
  const m = (CAR_MODELS[car.body] || CAR_MODELS.wedge)();
  const g = new THREE.Group();
  const paint = new THREE.MeshStandardMaterial({ color: col(car.color), roughness: 0.38, metalness: 0.35 });
  const trim = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.3, metalness: 0.45 });
  g.add(new THREE.Mesh(merge(m.paint), paint));
  g.add(new THREE.Mesh(mergeC(m.trim), trim));
  g.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
  if (m.lights.length) g.add(new THREE.Mesh(mergeC(m.lights), new THREE.MeshBasicMaterial({ vertexColors: true })));
  // wheels: the fronts sit in a pivot so they can steer
  const wh = m.wheels, wheels = [], steer = [];
  for (const front of [false, true]) for (const side of [-1, 1]) {
    const r = front ? wh.r : (wh.rearR || wh.r), w = front ? wh.w : (wh.rearW || wh.w);
    const mesh = new THREE.Mesh(wheelGeo(r, w), wheelMat);
    mesh.castShadow = true;
    mesh.userData.r = r;
    const pivot = new THREE.Group();
    pivot.position.set(front ? wh.front : wh.rear, r, side * wh.track);
    pivot.add(mesh);
    g.add(pivot);
    wheels.push(mesh);
    if (front) steer.push(pivot);
  }
  const flame = new THREE.Mesh(new THREE.ConeGeometry(5, 22, 10), new THREE.MeshBasicMaterial({ color: 0xffa31a, transparent: true, opacity: 0.85 }));
  flame.rotation.z = Math.PI / 2;
  flame.position.set(m.tail - 10, m.flameY, 0);
  flame.visible = false;
  g.add(flame);
  const shield = new THREE.Mesh(new THREE.SphereGeometry(34, 20, 14), new THREE.MeshBasicMaterial({ color: 0xffd60a, transparent: true, opacity: 0.22, depthWrite: false }));
  shield.position.y = 10;
  shield.visible = false;
  g.add(shield);
  g.userData = { paint, flame, shield, wheels, steer };
  return g;
}

// ---- scenery --------------------------------------------------------------
// Each 2D scenery kind (THEMES[..].scenery in maps.js) becomes one or more
// instanced meshes. Placement, size and the 0-1 variant `r` come from the 2D
// renderer, so both views put the same thing in the same spot.

// Join several geometries into one (positions + normals), so a multi-part
// shape with one material is still a single instanced draw.
function merge(geos) {
  const parts = geos.map((g) => (g.index ? g.toNonIndexed() : g));
  const n = parts.reduce((s, g) => s + g.attributes.position.count, 0);
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3);
  let o = 0;
  for (const g of parts) {
    g.computeVertexNormals();
    pos.set(g.attributes.position.array, o * 3);
    nor.set(g.attributes.normal.array, o * 3);
    o += g.attributes.position.count;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  return out;
}
const at = (geo, x, y, z) => { geo.translate(x, y, z); return geo; };
const tilt = (geo, rx, rz) => { geo.rotateX(rx); geo.rotateZ(rz); return geo; };

// lit-window and LED textures for buildings and racks
function windowsTexture(cols, rows, onColours, rng, bg = '#141a33') {
  return canvasTexture(128, 256, (c, w, h) => {
    c.fillStyle = bg; c.fillRect(0, 0, w, h);
    const cw = w / cols, ch = h / rows;
    for (let iy = 0; iy < rows; iy++) for (let ix = 0; ix < cols; ix++) {
      const v = rng();
      if (v > onColours.length * 0.3) continue;
      c.fillStyle = onColours[Math.floor(v / 0.3)];
      c.fillRect(ix * cw + cw * 0.28, iy * ch + ch * 0.3, cw * 0.44, ch * 0.4);
    }
  });
}
function seeded(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function glowTexture() {
  return canvasTexture(128, 128, (c, w) => {
    const g = c.createRadialGradient(w / 2, w / 2, 0, w / 2, w / 2, w / 2);
    g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.35, 'rgba(255,255,255,0.45)'); g.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = g; c.fillRect(0, 0, w, w);
  });
}

function sceneryMeshes(items, themeName) {
  const groups = new Map(); // key -> { geo, mat, shadow, list: [{x,y,s,r,dy,sy,color}] }
  const add = (key, geo, mat, o, dy, sy = 1, extra = {}) => {
    if (!groups.has(key)) groups.set(key, { geo, mat, shadow: extra.shadow !== false, list: [] });
    groups.get(key).list.push({ x: o.x, y: o.y, s: o.s, r: o.r, dy, sy, color: extra.color });
  };
  // shared geometry, built lazily so a theme only pays for its own kinds
  const memo = new Map();
  const G = (name, make) => { if (!memo.has(name)) memo.set(name, make()); return memo.get(name); };
  const mats = new Map();
  const M = (c, opts = {}) => {
    const k = c + JSON.stringify(opts);
    if (!mats.has(k)) mats.set(k, new THREE.MeshStandardMaterial({ color: c, roughness: 0.85, flatShading: true, ...opts }));
    return mats.get(k);
  };
  const glow = (o, color, radius, y = 0.8) => {
    const geo = G('glow', () => { const g = new THREE.PlaneGeometry(2, 2); g.rotateX(-Math.PI / 2); return g; });
    const mat = G('glowMat', () => new THREE.MeshBasicMaterial({ map: glowTexture(), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.55 }));
    groups.has('glow') || groups.set('glow', { geo, mat, shadow: false, list: [] });
    groups.get('glow').list.push({ x: o.x, y: o.y, s: radius, r: 0, dy: y / radius, sy: 1, color: new THREE.Color(color) });
  };
  const leaf = { tree: 0x3f9443, treeOrange: 0xd9742a, treeRed: 0xc0402c, treeYellow: 0xd9ad2b };
  const trunk = () => G('trunk', () => at(new THREE.CylinderGeometry(3, 4.5, 30, 7), 0, 15, 0));
  const bark = M(0x6b4a2b);

  for (const o of items) {
    const k = o.kind;
    if (leaf[k] !== undefined) {
      add('trunk', trunk(), bark, o, 0);
      add('leaf-' + k, G('ball', () => new THREE.IcosahedronGeometry(24, 1)), M(leaf[k]), o, 42);
    } else if (k === 'pine') {
      add('trunk', trunk(), bark, o, -10, 0.6);
      add('pine', G('cone', () => at(new THREE.ConeGeometry(20, 56, 8), 0, 28, 0)), M(themeName === 'snow' ? 0x1d5637 : 0x2c6b3a), o, 6);
      if (themeName === 'snow') add('pinecap', G('cap', () => at(new THREE.ConeGeometry(9, 20, 8), 0, 52, 0)), M(0xf4f8fb), o, 6);
    } else if (k === 'deadtree') {
      add('deadtree', G('deadtree', () => merge([
        at(new THREE.CylinderGeometry(2, 4, 44, 6), 0, 22, 0),
        at(tilt(new THREE.CylinderGeometry(1.2, 2, 22, 5), 0, 0.9), -9, 36, 0),
        at(tilt(new THREE.CylinderGeometry(1.2, 2, 18, 5), 0.2, -0.8), 7, 30, 1),
        at(tilt(new THREE.CylinderGeometry(1, 1.6, 14, 5), -0.9, 0), 0, 40, -5),
      ])), M(0x241717), o, 0);
    } else if (k === 'rock') {
      add('rock', G('rock', () => new THREE.DodecahedronGeometry(13, 0)), M(0x8c8f96), o, 6, 0.8);
    } else if (k === 'tyres') {
      const geo = G('tyre', () => { const g = new THREE.TorusGeometry(8, 3.5, 6, 12); g.rotateX(Math.PI / 2); return g; });
      for (const lvl of [0, 7, 14]) add('tyre', geo, M(0x1b1d22), o, 4 + lvl);
    } else if (k === 'cactus') {
      add('cactus', G('cactus', () => merge([
        at(new THREE.CapsuleGeometry(7, 34, 3, 8), 0, 24, 0),
        at(new THREE.CapsuleGeometry(4, 12, 2, 6), -12, 26, 0),
        at(tilt(new THREE.CylinderGeometry(3.5, 3.5, 10, 6), 0, Math.PI / 2), -7, 20, 0),
        at(new THREE.CapsuleGeometry(3.6, 10, 2, 6), 11, 32, 0),
        at(tilt(new THREE.CylinderGeometry(3.2, 3.2, 8, 6), 0, Math.PI / 2), 7, 27, 0),
      ])), M(0x3f7d3a), o, 0);
      add('cactusflower', G('flower', () => at(new THREE.IcosahedronGeometry(3, 0), 0, 49, 0)), M(0xff8fb1), o, 0, 1, { shadow: false });
    } else if (k === 'palm') {
      add('palmtrunk', G('palmtrunk', () => at(tilt(new THREE.CylinderGeometry(2.6, 4.2, 74, 7), 0, 0.12), -4, 37, 0)), M(0x7a5230), o, 0);
      add('palmleaves', G('palmleaves', () => {
        const fronds = [];
        for (let i = 0; i < 7; i++) {
          const f = new THREE.SphereGeometry(1, 6, 4);
          f.scale(22, 2.2, 6); f.translate(18, -4, 0); f.rotateZ(-0.35); f.rotateY((i / 7) * TAU);
          fronds.push(at(f, -8, 74, 0));
        }
        return merge(fronds);
      }), M(0x3c9a4a), o, 0);
    } else if (k === 'umbrella') {
      add('pole', G('pole', () => at(new THREE.CylinderGeometry(1.2, 1.2, 40, 5), 0, 20, 0)), M(0x666a72), o, 0);
      add('canopy-' + (o.r > 0.5 ? 'red' : 'blue'), G('canopy', () => at(new THREE.ConeGeometry(28, 12, 8, 1, true), 0, 40, 0)),
        M(o.r > 0.5 ? 0xef4d57 : 0x1e88e5, { side: THREE.DoubleSide }), o, 0);
      add('towel-' + (o.r > 0.5 ? 'w' : 'y'), G('towel', () => at(new THREE.BoxGeometry(14, 0.6, 30), 16, 0.4, 6)), M(o.r > 0.5 ? 0xffffff : 0xffd60a), o, 0, 1, { shadow: false });
    } else if (k === 'building') {
      const rng = seeded(Math.floor(o.r * 1e6));
      const h = 70 + rng() * 120;
      const trim = o.r > 0.5 ? 0xff3d81 : 0x22d3ee;
      const winMat = G('winMat', () => {
        const tex = windowsTexture(5, 10, ['rgba(255,220,120,1)', 'rgba(120,220,255,1)'], seeded(9));
        return new THREE.MeshStandardMaterial({ color: 0x1b2240, map: tex, emissive: 0xffffff, emissiveMap: tex, emissiveIntensity: 0.9, roughness: 0.6 });
      });
      add('building', G('building', () => at(new THREE.BoxGeometry(50, 1, 36), 0, 0.5, 0)), winMat, o, 0, h / o.s);
      add('roof-' + trim, G('roof', () => at(new THREE.BoxGeometry(52, 3, 38), 0, 1.5, 0)), M(trim, { emissive: trim, emissiveIntensity: 0.8 }), o, h / o.s, 1, { shadow: false });
      glow(o, trim, 60 * o.s, 0.6);
    } else if (k === 'lamp') {
      add('lamppost', G('lamppost', () => merge([
        at(new THREE.CylinderGeometry(1.6, 2.4, 80, 6), 0, 40, 0),
        at(tilt(new THREE.CylinderGeometry(1.2, 1.2, 16, 5), 0, Math.PI / 2), 7, 79, 0),
      ])), M(0x3a3f4d), o, 0);
      add('bulb', G('bulb', () => at(new THREE.SphereGeometry(4, 8, 6), 14, 76, 0)), M(0xffe9a8, { emissive: 0xffe9a8, emissiveIntensity: 1.6 }), o, 0, 1, { shadow: false });
      glow(o, 0xffe18c, 70, 0.7);
    } else if (k === 'lavapool') {
      add('lavarim', G('lavarim', () => at(new THREE.CylinderGeometry(19, 21, 3, 12), 0, 1.5, 0)), M(0x1e1414), o, 0);
      add('lava', G('lava', () => at(new THREE.CircleGeometry(17, 16).rotateX(-Math.PI / 2), 0, 3.2, 0)), M(0xff6a00, { emissive: 0xff5a00, emissiveIntensity: 1.3, flatShading: false }), o, 0, 1, { shadow: false });
      add('lavahot', G('lavahot', () => at(new THREE.CircleGeometry(8, 12).rotateX(-Math.PI / 2), -2, 3.4, -2)), M(0xffd60a, { emissive: 0xffb000, emissiveIntensity: 1.4 }), o, 0, 1, { shadow: false });
      glow(o, 0xff7800, 46 * o.s, 1);
    } else if (k === 'xmastree') {
      add('trunk', trunk(), bark, o, -18, 0.6);
      add('xtree', G('xtree', () => merge([
        at(new THREE.ConeGeometry(25, 30, 9), 0, 22, 0),
        at(new THREE.ConeGeometry(19, 26, 9), 0, 40, 0),
        at(new THREE.ConeGeometry(12, 22, 9), 0, 56, 0),
      ])), M(0x1d6b3b), o, 0);
      // baubles sit on the surface of each layer; the cone radius at height
      // y is base * (apex - y) / height
      const ring = (cy, h, base, y, n, a0) => {
        const rad = base * ((cy + h / 2) - y) / h + 1.2;
        const out = [];
        for (let i = 0; i < n; i++) { const a = a0 + (i / n) * TAU; out.push(at(new THREE.SphereGeometry(2.3, 8, 6), Math.cos(a) * rad, y, Math.sin(a) * rad)); }
        return out;
      };
      add('bauble-red', G('bauble-red', () => merge([...ring(22, 30, 25, 11, 5, 0), ...ring(40, 26, 19, 31, 4, 0.6), ...ring(56, 22, 12, 49, 3, 0.3)])),
        M(0xe63946, { emissive: 0xe63946, emissiveIntensity: 0.35, roughness: 0.3, metalness: 0.4, flatShading: false }), o, 0, 1, { shadow: false });
      add('bauble-gold', G('bauble-gold', () => merge([...ring(22, 30, 25, 15, 5, 0.6), ...ring(40, 26, 19, 35, 4, 0)])),
        M(0xffc400, { emissive: 0xffb000, emissiveIntensity: 0.45, roughness: 0.3, metalness: 0.5, flatShading: false }), o, 0, 1, { shadow: false });
      add('xstar', G('xstar', () => at(new THREE.OctahedronGeometry(4.5, 0), 0, 70, 0)), M(0xffd60a, { emissive: 0xffd60a, emissiveIntensity: 1.3 }), o, 0, 1, { shadow: false });
    } else if (k === 'present') {
      const cols = [0xe63946, 0x2a9d8f, 0x3a86ff, 0x9d4edd, 0xf4832b];
      add('present', G('present', () => at(new THREE.BoxGeometry(16, 12, 16), 0, 6, 0)), M(0xffffff, { roughness: 0.6 }), o, 0, 1, { color: new THREE.Color(cols[Math.floor(o.r * 997) % cols.length]) });
      add('ribbon', G('ribbon', () => merge([
        at(new THREE.BoxGeometry(16.6, 12.6, 3), 0, 6, 0),
        at(new THREE.BoxGeometry(3, 12.6, 16.6), 0, 6, 0),
        at(new THREE.TorusGeometry(2.4, 0.9, 5, 10).rotateY(Math.PI / 4), -2.2, 14, 0),
        at(new THREE.TorusGeometry(2.4, 0.9, 5, 10).rotateY(Math.PI / 4), 2.2, 14, 0),
      ])), M(0xffd60a, { roughness: 0.4, metalness: 0.3 }), o, 0);
    } else if (k === 'candycane') {
      // a striped stem and a hook; stripes alternate between two meshes
      const seg = (i) => at(new THREE.CylinderGeometry(1.9, 1.9, 6, 8), 0, 3 + i * 6, 0);
      const hook = (from, to) => at(new THREE.TorusGeometry(6, 1.9, 6, 6, (to - from)).rotateZ(from), 6, 36, 0);
      add('cane-red', G('cane-red', () => merge([seg(0), seg(2), seg(4), hook(0, Math.PI / 3), hook((2 * Math.PI) / 3, Math.PI)])), M(0xd62839, { roughness: 0.35, flatShading: false }), o, 0);
      add('cane-white', G('cane-white', () => merge([seg(1), seg(3), seg(5), hook(Math.PI / 3, (2 * Math.PI) / 3), at(new THREE.CylinderGeometry(1.9, 1.9, 6, 8), 12, 33, 0)])), M(0xffffff, { roughness: 0.35, flatShading: false }), o, 0);
    } else if (k === 'bigstar') {
      add('bigstar', G('bigstar', () => {
        const sh = new THREE.Shape();
        for (let i = 0; i < 10; i++) { const a = Math.PI / 2 + (i / 10) * TAU; const k2 = i % 2 ? 11 : 25; sh[i ? 'lineTo' : 'moveTo'](Math.cos(a) * k2, Math.sin(a) * k2); }
        sh.closePath();
        const g = new THREE.ExtrudeGeometry(sh, { depth: 6, bevelEnabled: true, bevelSize: 1.5, bevelThickness: 1.5, bevelSegments: 1 });
        g.deleteAttribute('uv');
        return at(g, 0, 46, -3);
      }), M(0xffd60a, { emissive: 0xffc400, emissiveIntensity: 0.9, metalness: 0.3, roughness: 0.3 }), o, 0);
      add('starpole', G('starpole', () => at(new THREE.CylinderGeometry(1.5, 2, 24, 6), 0, 12, 0)), M(0x8a6a2b), o, 0);
      glow(o, 0xffd60a, 70 * o.s, 1);
    } else if (k === 'snowman') {
      add('snowman', G('snowman', () => merge([
        at(new THREE.IcosahedronGeometry(12, 1), 0, 11, 0),
        at(new THREE.IcosahedronGeometry(8, 1), 0, 28, 0),
        at(new THREE.IcosahedronGeometry(5.5, 1), 0, 40, 0),
      ])), M(0xffffff, { roughness: 0.95 }), o, 0);
      add('nose', G('nose', () => at(new THREE.ConeGeometry(1.4, 7, 5).rotateZ(-Math.PI / 2), 8, 40, 0)), M(0xff8a1f), o, 0, 1, { shadow: false });
      add('hat', G('hat', () => merge([at(new THREE.CylinderGeometry(4, 4, 7, 8), 0, 48, 0), at(new THREE.CylinderGeometry(7, 7, 1, 10), 0, 44.5, 0)])), M(0x1b1d22), o, 0);
    } else if (k === 'rack') {
      const ledMat = G('ledMat', () => {
        const tex = windowsTexture(3, 16, ['#57cc3f', '#57cc3f', '#ffb000'], seeded(4), '#12161d');
        return new THREE.MeshStandardMaterial({ color: 0x12161d, map: tex, emissive: 0xffffff, emissiveMap: tex, emissiveIntensity: 1, roughness: 0.5, metalness: 0.4 });
      });
      add('rack', G('rack', () => at(new THREE.BoxGeometry(30, 76, 46), 0, 38, 0)), ledMat, o, 0);
      add('racktop', G('racktop', () => at(new THREE.BoxGeometry(31, 2, 47), 0, 77, 0)), M(0x303a49), o, 0);
    } else if (k === 'crate') {
      add('crate', G('crate', () => at(new THREE.BoxGeometry(22, 22, 22), 0, 11, 0)), M(0x34435c, { roughness: 0.7 }), o, 0);
      add('crateedge', G('crateedge', () => at(new THREE.BoxGeometry(23, 3, 23), 0, 20, 0)), M(0x4f6283), o, 0);
    } else if (k === 'crystal') {
      const c = o.r > 0.5 ? 0xb14dff : 0x22d3ee;
      add('crystal-' + c, G('crystal', () => merge([
        at(new THREE.OctahedronGeometry(1, 0).scale(10, 26, 10), 0, 24, 0),
        at(tilt(new THREE.OctahedronGeometry(1, 0).scale(6, 15, 6), 0, 0.5), 9, 13, 3),
        at(tilt(new THREE.OctahedronGeometry(1, 0).scale(5, 12, 5), 0.3, -0.6), -8, 10, -4),
      ])), M(c, { emissive: c, emissiveIntensity: 0.7, roughness: 0.2, metalness: 0.1, transparent: true, opacity: 0.92 }), o, 0);
      glow(o, c, 44 * o.s, 0.8);
    } else if (k === 'star') {
      add('star', G('star', () => new THREE.OctahedronGeometry(2.4, 0)), M(0xffffff, { emissive: 0xffffff, emissiveIntensity: 1.5 }), o, (40 + o.r * 140) / o.s, 1, { shadow: false });
    } else {
      add('bush', G('bush', () => new THREE.IcosahedronGeometry(16, 1)), M(0x3a8a40), o, 8, 0.7);
    }
  }
  const out = [];
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), p = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  for (const [, g] of groups) {
    const mesh = new THREE.InstancedMesh(g.geo, g.mat, g.list.length);
    g.list.forEach((o, i) => {
      q.setFromAxisAngle(up, o.r * TAU);
      sc.set(o.s, o.s * o.sy, o.s);
      p.set(o.x, o.dy * o.s, o.y);
      mesh.setMatrixAt(i, m4.compose(p, q, sc));
      if (o.color) mesh.setColorAt(i, o.color);
    });
    mesh.castShadow = g.shadow;
    mesh.receiveShadow = g.shadow;
    if (g.mat.blending === THREE.AdditiveBlending) mesh.renderOrder = 1;
    out.push(mesh);
  }
  return out;
}

// ---- the renderer ---------------------------------------------------------
export function create(host) {
  const canvas = document.createElement('canvas');
  const overlay = document.createElement('canvas');
  for (const c of [canvas, overlay]) {
    Object.assign(c.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'none' });
  }
  overlay.style.pointerEvents = 'none';
  const anchor = host.querySelector('#game-canvas');
  host.insertBefore(overlay, anchor.nextSibling);
  host.insertBefore(canvas, overlay);
  const octx = overlay.getContext('2d');

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(58, 16 / 10, 4, 16000);

  const hemi = new THREE.HemisphereLight(0xffffff, 0x445544, 1.15);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xffffff, 1.9);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -900, right: 900, top: 900, bottom: -900, near: 10, far: 4000 });
  sun.shadow.bias = -0.0008;
  scene.add(sun, sun.target);

  let map = null, world = null;
  const cars = new Map();      // car index -> { g, label, me }
  const boxes = new Map();     // item box id -> mesh
  const hazards = new Map();   // hazard id -> mesh
  const missiles = new Map();  // missile id -> mesh
  let boxMat = null, cabMat = null, missileGeo = null, missileMat = null;
  let meMarker = null;

  // camera state
  const cam = { ready: false, x: 0, y: 0, z: 0, lx: 0, ly: 0, lz: 0, heading: 0, follow: -1, px: null, py: null };
  let shake = 0;

  // ---- particles ----
  const MAXP = 900;
  const pGeo = new THREE.BufferGeometry();
  const pPos = new Float32Array(MAXP * 3), pCol = new Float32Array(MAXP * 3);
  pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
  pGeo.setAttribute('color', new THREE.BufferAttribute(pCol, 3));
  const pMat = new THREE.PointsMaterial({ size: 7, vertexColors: true, transparent: true, opacity: 0.9, depthWrite: false, sizeAttenuation: true });
  const points = new THREE.Points(pGeo, pMat);
  points.frustumCulled = false;
  const parts = [];
  const tmpC = new THREE.Color();
  function spawn(x, y, h, vx, vy, vh, life, color, size) {
    if (parts.length >= MAXP) return;
    parts.push({ x, y, h, vx, vy, vh, life, max: life, c: tmpC.set(color).clone(), size });
  }
  const floaters = []; // floating text sprites
  const rnd = (a, b) => a + Math.random() * (b - a);

  const fx = {
    shake(n) { shake = Math.max(shake, n); },
    text(x, y, str, color = '#fff') {
      const sp = textSprite(str, color, 44);
      sp.position.set(x, 70, y);
      sp.scale.set(28 * sp.userData.aspect, 28, 1);
      scene.add(sp);
      floaters.push({ sp, life: 1200, max: 1200 });
    },
    ring(x, y, color = '#fff') { for (let i = 0; i < 18; i++) { const a = (i / 18) * TAU; spawn(x, y, 8, Math.cos(a) * 160, Math.sin(a) * 160, 0, 380, color, 6); } },
    sparks(x, y, n = 12, color = '#ffd60a') {
      for (let i = 0; i < n; i++) { const a = Math.random() * TAU, sp = rnd(60, 260); spawn(x, y, 10, Math.cos(a) * sp, Math.sin(a) * sp, rnd(40, 160), rnd(200, 420), color, 4); }
    },
    boom(x, y, big = false) {
      const cols = ['#fff3b0', '#ffd60a', '#ff9a1f', '#ff5a1f'];
      for (let i = 0; i < (big ? 70 : 40); i++) { const a = Math.random() * TAU, sp = rnd(50, big ? 420 : 300); spawn(x, y, 12, Math.cos(a) * sp, Math.sin(a) * sp, rnd(80, 300), rnd(300, 800), cols[i % 4], big ? 12 : 9); }
      fx.shake(big ? 17 : 9);
    },
    confetti(x, y) {
      const cols = ['#ef4d57', '#1e396b', '#ffd60a', '#57cc3f', '#22d3ee', '#ffffff'];
      for (let i = 0; i < 100; i++) { const a = Math.random() * TAU, sp = rnd(60, 380); spawn(x, y, 20, Math.cos(a) * sp, Math.sin(a) * sp, rnd(150, 420), rnd(700, 1600), cols[i % 6], 7); }
    },
    puff(x, y, color = '#ffffff', n = 10) {
      for (let i = 0; i < n; i++) { const a = Math.random() * TAU, sp = rnd(20, 110); spawn(x, y, 8, Math.cos(a) * sp, Math.sin(a) * sp, rnd(10, 60), 520, color, 10); }
    },
  };

  function updateParticles(dt) {
    const s = dt / 1000;
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      p.life -= dt;
      if (p.life <= 0 || p.h < -2) { parts[i] = parts[parts.length - 1]; parts.pop(); continue; }
      p.x += p.vx * s; p.y += p.vy * s; p.h += p.vh * s;
      p.vh -= 420 * s; // gravity
      const d = Math.exp(-2.5 * s); p.vx *= d; p.vy *= d;
    }
    for (let i = 0; i < MAXP; i++) {
      const p = parts[i];
      if (p) {
        pPos[i * 3] = p.x; pPos[i * 3 + 1] = Math.max(1, p.h); pPos[i * 3 + 2] = p.y;
        const f = p.life / p.max;
        pCol[i * 3] = p.c.r * f + (1 - f) * 0.2; pCol[i * 3 + 1] = p.c.g * f + (1 - f) * 0.2; pCol[i * 3 + 2] = p.c.b * f + (1 - f) * 0.2;
      } else {
        pPos[i * 3 + 1] = -9999;
      }
    }
    pGeo.attributes.position.needsUpdate = true;
    pGeo.attributes.color.needsUpdate = true;
    pGeo.setDrawRange(0, Math.max(1, parts.length));
    for (let i = floaters.length - 1; i >= 0; i--) {
      const f = floaters[i];
      f.life -= dt;
      if (f.life <= 0) { scene.remove(f.sp); f.sp.material.map.dispose(); f.sp.material.dispose(); floaters.splice(i, 1); continue; }
      f.sp.position.y += dt * 0.05;
      f.sp.material.opacity = Math.min(1, (f.life / f.max) * 2.5);
    }
  }

  // ---- static world, built once per map ----
  let staticGroup = null;
  // Materials shared across maps (item boxes, CAB, missiles) are flagged and kept.
  function disposeGroup(g) {
    g.traverse((o) => {
      if (o.geometry && !o.geometry.userData.shared) o.geometry.dispose();
      if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => {
        if (m.userData.shared) return;
        if (m.map) m.map.dispose();
        if (m.emissiveMap && m.emissiveMap !== m.map) m.emissiveMap.dispose();
        m.dispose();
      });
    });
  }

  function buildWorld(m) {
    if (staticGroup) { scene.remove(staticGroup); disposeGroup(staticGroup); }
    for (const [, c] of cars) { scene.remove(c.g, c.label); disposeGroup(c.g); c.label.material.map.dispose(); c.label.material.dispose(); }
    for (const [, h] of hazards) { scene.remove(h); h.geometry.dispose(); }
    for (const [, ms] of missiles) scene.remove(ms);
    cars.clear(); boxes.clear(); hazards.clear(); missiles.clear();
    const theme = THEMES[m.theme];
    world = m.world;
    const g = new THREE.Group();
    const sky = skyFor(m.theme, theme);
    scene.background = col(sky);
    scene.fog = new THREE.Fog(sky, 1400, 5200);
    hemi.color.set(theme.dark ? 0x8896c8 : 0xffffff);
    hemi.groundColor.set(theme.ground);
    hemi.intensity = theme.dark ? 0.7 : 1.15;
    sun.intensity = theme.dark ? 0.6 : 1.9;

    // ground: theme colour with mower stripes, generously past the world edge
    const pad = 3000;
    // as in 2D: a 50-unit grid for the data centre, soft blotches for the
    // other dark themes, mower stripes for the rest
    const stripes = canvasTexture(256, 256, (c, w, h) => {
      c.fillStyle = theme.ground; c.fillRect(0, 0, w, h);
      c.fillStyle = theme.ground2; c.strokeStyle = theme.ground2;
      if (theme.grid) {
        c.lineWidth = 6;
        for (let i = 0; i <= 4; i++) { c.beginPath(); c.moveTo(i * w / 4, 0); c.lineTo(i * w / 4, h); c.moveTo(0, i * h / 4); c.lineTo(w, i * h / 4); c.stroke(); }
      } else if (theme.dark) {
        const rnd = seeded(77);
        for (let i = 0; i < 6; i++) {
          const x = rnd() * w, y = rnd() * h, r = 14 + rnd() * 34;
          for (const ox of [-w, 0, w]) for (const oy of [-h, 0, h]) { c.beginPath(); c.arc(x + ox, y + oy, r, 0, TAU); c.fill(); }
        }
      } else c.fillRect(0, 0, w, h / 2);
    });
    stripes.wrapS = stripes.wrapT = THREE.RepeatWrapping;
    if (theme.grid) stripes.repeat.set((world.w + pad * 2) / 200, (world.h + pad * 2) / 200);
    else if (theme.dark) stripes.repeat.set((world.w + pad * 2) / 800, (world.h + pad * 2) / 800);
    else stripes.repeat.set(1, (world.h + pad * 2) / 160);
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(world.w + pad * 2, world.h + pad * 2),
      new THREE.MeshStandardMaterial({ map: stripes, roughness: 1 }));
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(world.w / 2, 0, world.h / 2);
    ground.receiveShadow = true;
    g.add(ground);

    const samples = loopSamples(m.path, 14);
    const hw = m.halfWidth;
    const vtx = (rough) => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: rough, side: THREE.DoubleSide });
    // asphalt with a pale edge line, as in 2D
    const asphalt = new THREE.Mesh(strip(samples, -hw, hw, 0.6, () => theme.track), vtx(0.9));
    const edgeL = new THREE.Mesh(strip(samples, hw - 8, hw - 4, 0.8, () => 0xd9dde4), vtx(0.8));
    const edgeR = new THREE.Mesh(strip(samples, -hw + 4, -hw + 8, 0.8, () => 0xd9dde4), vtx(0.8));
    const kerbCol = (d) => (Math.floor(d / 26) % 2 ? theme.kerbB : theme.kerbA);
    const kerbL = new THREE.Mesh(strip(samples, hw, hw + KERB, 1.2, kerbCol), vtx(0.7));
    const kerbR = new THREE.Mesh(strip(samples, -hw - KERB, -hw, 1.2, kerbCol), vtx(0.7));
    for (const msh of [asphalt, edgeL, edgeR, kerbL, kerbR]) { msh.receiveShadow = true; g.add(msh); }
    // centre dashes
    const dashPos = [];
    for (let d = 0; d < m.path.total; d += 64) {
      const a = pointAt(m.path, d / m.path.total), b = pointAt(m.path, (d + 30) / m.path.total);
      const nx = -a.ty * 2, ny = a.tx * 2;
      const P = (p, s) => [p.x + nx * s, 1, p.y + ny * s];
      dashPos.push(...P(a, -1), ...P(b, -1), ...P(a, 1), ...P(a, 1), ...P(b, -1), ...P(b, 1));
    }
    const dg = new THREE.BufferGeometry(); dg.setAttribute('position', new THREE.Float32BufferAttribute(dashPos, 3));
    g.add(new THREE.Mesh(dg, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.5, side: THREE.DoubleSide })));

    // the rails: solid steel barriers just outside the kerbs
    const steel = new THREE.MeshStandardMaterial({ color: 0xc9ced6, metalness: 0.7, roughness: 0.35, side: THREE.DoubleSide });
    const onRoad = (x, y) => closest(m.path, x, y).dist < hw;
    for (const side of [1, -1]) {
      const r = new THREE.Mesh(rail(samples, side * (hw + RAIL_IN), side * (hw + RAIL_OUT), RAIL_H, onRoad), steel);
      r.castShadow = true; r.receiveShadow = true;
      g.add(r);
    }
    // rail posts
    const postGeo = new THREE.BoxGeometry(5, RAIL_H + 6, 5); postGeo.translate(0, (RAIL_H + 6) / 2, 0);
    const postSpots = [];
    for (let d = 0; d < m.path.total; d += 60) {
      const p = pointAt(m.path, d / m.path.total);
      for (const side of [1, -1]) {
        const x = p.x - p.ty * side * (hw + RAIL_OUT + 3), y = p.y + p.tx * side * (hw + RAIL_OUT + 3);
        if (!onRoad(x, y)) postSpots.push([x, y]);
      }
    }
    const posts = new THREE.InstancedMesh(postGeo, new THREE.MeshStandardMaterial({ color: 0x5d636d, roughness: 0.6 }), postSpots.length);
    const m4 = new THREE.Matrix4();
    postSpots.forEach(([x, y], i) => posts.setMatrixAt(i, m4.makeTranslation(x, 0, y)));
    posts.castShadow = true;
    g.add(posts);

    // start line
    const st = pointAt(m.path, 0);
    const checker = canvasTexture(64, 256, (c, w, h) => {
      const sq = 32;
      for (let r = 0; r < h / sq; r++) for (let k = 0; k < w / sq; k++) { c.fillStyle = (r + k) % 2 ? '#111' : '#fff'; c.fillRect(k * sq, r * sq, sq, sq); }
    });
    const line = new THREE.Mesh(new THREE.PlaneGeometry(30, hw * 2), new THREE.MeshStandardMaterial({ map: checker }));
    line.rotation.x = -Math.PI / 2;
    line.rotation.z = -Math.atan2(st.ty, st.tx);
    line.position.set(st.x, 1.4, st.y);
    g.add(line);
    // gantry over the start
    const gantryMat = new THREE.MeshStandardMaterial({ color: 0x1e396b, roughness: 0.5 });
    for (const side of [1, -1]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(10, 120, 10), gantryMat);
      leg.position.set(st.x - st.ty * side * (hw + 24), 60, st.y + st.tx * side * (hw + 24));
      leg.castShadow = true; g.add(leg);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(14, 22, hw * 2 + 58), gantryMat);
    beam.position.set(st.x, 120, st.y);
    beam.rotation.y = -Math.atan2(st.ty, st.tx);
    beam.castShadow = true; g.add(beam);

    // boost pads
    const chevTex = canvasTexture(128, 256, (c, w, h) => {
      c.fillStyle = 'rgba(255,255,255,0.12)'; c.fillRect(0, 0, w, h);
      c.strokeStyle = '#ef4d57'; c.lineCap = 'round'; c.lineJoin = 'round';
      [[0.4, 22], [0.7, 64], [1, 106]].forEach(([a, x]) => {
        c.globalAlpha = a; c.lineWidth = 16;
        c.beginPath(); c.moveTo(x - 18, h * 0.22); c.lineTo(x + 18, h / 2); c.lineTo(x - 18, h * 0.78); c.stroke();
      });
    });
    for (const pad of m.boostPads) {
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(72, hw * 2 - 30), new THREE.MeshStandardMaterial({ map: chevTex, transparent: true, emissive: 0x551015 }));
      mesh.rotation.x = -Math.PI / 2;
      mesh.rotation.z = -pad.angle;
      mesh.position.set(pad.x, 1.6, pad.y);
      g.add(mesh);
    }
    // oil
    const oilMat = new THREE.MeshStandardMaterial({ color: 0x08080c, roughness: 0.15, metalness: 0.3 });
    for (const o of m.oil) {
      const d = new THREE.Mesh(new THREE.CircleGeometry(o.r * 1.2, 20), oilMat);
      d.rotation.x = -Math.PI / 2; d.position.set(o.x, 1.5, o.y); g.add(d);
    }
    // black ice
    for (const [a, b] of m.ice) {
      const s = samples.filter((p) => p.u >= a && p.u <= b);
      if (s.length > 1) {
        const ice = new THREE.Mesh(strip(s, -hw + 8, hw - 8, 1.3, () => 0xaadeff, false),
          new THREE.MeshStandardMaterial({ vertexColors: true, transparent: true, opacity: 0.55, roughness: 0.1, side: THREE.DoubleSide }));
        g.add(ice);
      }
    }

    // scenery, from the 2D renderer's placement so both views agree
    for (const mesh of sceneryMeshes(window.RT.Render.scenery(m), m.theme)) g.add(mesh);

    // the Rev-Trac logo as a billboard on posts
    const lg = m.logo, lh = lg.w * 0.262;
    const logoImg = new Image();
    const logoTex = canvasTexture(1024, Math.round(1024 * 0.262) + 80, (c, w, h) => { c.fillStyle = '#f6f7f9'; c.fillRect(0, 0, w, h); });
    logoImg.onload = () => {
      const c = logoTex.image.getContext('2d');
      c.fillStyle = '#f6f7f9'; c.fillRect(0, 0, logoTex.image.width, logoTex.image.height);
      c.drawImage(logoImg, 40, 40, logoTex.image.width - 80, logoTex.image.height - 80);
      logoTex.needsUpdate = true;
    };
    logoImg.src = 'revtrac-logo.svg';
    const board = new THREE.Mesh(new THREE.PlaneGeometry(lg.w, lh + lg.w * 0.08), new THREE.MeshStandardMaterial({ map: logoTex, side: THREE.DoubleSide,
      // lit from within on the dark themes, like a floodlit hoarding
      ...(theme.dark ? { emissive: 0xffffff, emissiveMap: logoTex, emissiveIntensity: 0.55 } : {}) }));
    board.position.set(lg.x, lh / 2 + 90, lg.y);
    board.castShadow = true;
    g.add(board);
    for (const x of [-lg.w * 0.4, lg.w * 0.4]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(12, 100, 12), gantryMat);
      leg.position.set(lg.x + x, 50, lg.y - 4);
      g.add(leg);
    }
    board.userData.billboard = true;
    staticGroup = g;
    staticGroup.userData.board = board;
    scene.add(g);

    // shared materials for dynamic objects
    if (!boxMat) {
      const q = canvasTexture(128, 128, (c, w, h) => {
        c.fillStyle = '#1e396b'; c.fillRect(0, 0, w, h);
        c.strokeStyle = '#ffd60a'; c.lineWidth = 10; c.strokeRect(5, 5, w - 10, h - 10);
        c.fillStyle = '#ffd60a'; c.font = '900 92px system-ui'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText('?', w / 2, h / 2 + 6);
      });
      boxMat = new THREE.MeshStandardMaterial({ map: q, emissive: 0x332a00 });
      const cab = canvasTexture(128, 64, (c, w, h) => {
        c.fillStyle = '#f4a832'; c.fillRect(0, 0, w, h);
        c.fillStyle = '#3b2a05'; c.font = '900 36px system-ui'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText('CAB', w / 2, h / 2 + 2);
      });
      cabMat = new THREE.MeshStandardMaterial({ map: cab });
      missileGeo = new THREE.CylinderGeometry(4, 4, 26, 10); missileGeo.rotateZ(Math.PI / 2);
      missileGeo.userData.shared = true;
      missileMat = new THREE.MeshStandardMaterial({ color: 0xf1f3f5, emissive: 0x401010 });
      for (const mt of [boxMat, cabMat, missileMat]) mt.userData.shared = true;
      meMarker = new THREE.Mesh(new THREE.ConeGeometry(9, 20, 4), new THREE.MeshBasicMaterial({ color: 0xffd60a }));
      meMarker.rotation.x = Math.PI;
      scene.add(meMarker);
    }
    for (const b of m.itemBoxes) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(30, 30, 30), boxMat);
      mesh.position.set(b.x, 26, b.y);
      mesh.castShadow = true;
      g.add(mesh);
      boxes.set(b.id, mesh);
    }
    scene.add(points);
    cam.ready = false;
  }

  // ---- per-frame dynamic objects ----
  function syncCars(view, dt, now) {
    const seen = new Set();
    for (const c of view.cars) {
      seen.add(c.i);
      let e = cars.get(c.i);
      if (!e) {
        const g = buildCar(c.car);
        const label = textSprite(c.name, c.me ? '#ffd60a' : c.bot ? 'rgba(255,255,255,0.85)' : '#ffffff', c.me ? 44 : 36);
        scene.add(g, label);
        e = { g, label, prev: null };
        cars.set(c.i, e);
      }
      const out = !!(c.f & F.OUT);
      e.g.visible = !out; e.label.visible = !out;
      if (out) continue;
      const giant = !!(c.f & F.GIANT);
      const sc = (e.sc = (e.sc || 1) + ((giant ? 1.85 : 1) - (e.sc || 1)) * Math.min(1, dt / 130));
      e.g.position.set(c.x, 0, c.y);
      e.g.rotation.y = -c.a;
      e.g.scale.setScalar(sc);
      const ghost = !!(c.f & F.FINISHED);
      const paint = e.g.userData.paint;
      if (paint.transparent !== ghost) { paint.transparent = ghost; paint.opacity = ghost ? 0.45 : 1; paint.needsUpdate = true; }
      // wheels roll with the car's speed; the fronts turn into the corner
      const ud = e.g.userData;
      for (const w of ud.wheels) w.rotation.z -= ((c.v || 0) * dt) / 1000 / w.userData.r;
      const yaw = e.pa === undefined || dt <= 0 ? 0 : angLerp(0, c.a - e.pa, 1) / (dt / 1000);
      e.pa = c.a;
      e.steer = (e.steer || 0) + (clamp(yaw * 0.22, -0.5, 0.5) - (e.steer || 0)) * Math.min(1, dt / 90);
      for (const p of ud.steer) p.rotation.y = -e.steer;
      e.g.userData.flame.visible = !!(c.f & F.BOOST);
      if (c.f & F.BOOST) e.g.userData.flame.scale.set(1, 0.8 + Math.random() * 0.5, 1);
      e.g.userData.shield.visible = !!(c.f & F.SHIELD);
      e.label.position.set(c.x, 58 * sc, c.y);
      const lh = c.me ? 17 : 14;
      e.label.scale.set(lh * e.label.userData.aspect, lh, 1);
      // tyre smoke, drift smoke, spin smoke, ice glitter
      const cos = Math.cos(c.a), sin = Math.sin(c.a);
      const bx = c.x - cos * 22 * sc, by = c.y - sin * 22 * sc;
      const chance = (perSec) => Math.random() < (perSec * dt) / 1000;
      if (c.d >= 1 && chance(30)) spawn(bx + rnd(-8, 8), by + rnd(-8, 8), 4, rnd(-20, 20), rnd(-20, 20), rnd(20, 50), 500, '#e6e6ea', 12);
      if (c.d >= 2 && chance(40)) spawn(bx, by, 4, rnd(-90, 90), rnd(-90, 90), rnd(40, 120), 240, c.d >= 3 ? '#ff9a1f' : '#58c7ff', 5);
      if ((c.f & F.SPIN) && chance(40)) spawn(c.x + rnd(-10, 10), c.y + rnd(-10, 10), 6, rnd(-40, 40), rnd(-40, 40), rnd(30, 60), 480, '#c9c9d2', 12);
      if ((c.f & F.BOOST) && chance(50)) spawn(bx, by, 10, -cos * 140 + rnd(-30, 30), -sin * 140 + rnd(-30, 30), rnd(0, 40), 260, '#ff9a1f', 7);
      if (c.me) {
        meMarker.visible = !ghost;
        meMarker.position.set(c.x, 84 * sc + Math.sin(now * 0.008) * 4, c.y);
      }
    }
    for (const [i, e] of cars) if (!seen.has(i)) { e.g.visible = false; e.label.visible = false; }
    if (!view.me) meMarker.visible = false;
  }

  function syncItems(view, now) {
    for (const [id, mesh] of boxes) {
      const off = view.boxesOff.has(id);
      mesh.visible = !off;
      if (!off) {
        mesh.rotation.y = now * 0.0015 + id;
        mesh.position.y = 26 + Math.sin(now * 0.004 + id) * 4;
      }
    }
    const hz = new Set();
    for (const [id, x, y] of view.hazards) {
      hz.add(id);
      let mesh = hazards.get(id);
      if (!mesh) { mesh = new THREE.Mesh(new THREE.BoxGeometry(48, 26, 34), cabMat); mesh.castShadow = true; scene.add(mesh); hazards.set(id, mesh); }
      mesh.position.set(x, 13, y);
      mesh.rotation.y = Math.sin(now * 0.006 + id) * 0.15;
    }
    for (const [id, mesh] of hazards) if (!hz.has(id)) { scene.remove(mesh); mesh.geometry.dispose(); hazards.delete(id); }
    const ms = new Set();
    for (const [id, x, y, a] of view.missiles) {
      ms.add(id);
      let mesh = missiles.get(id);
      if (!mesh) { mesh = new THREE.Mesh(missileGeo, missileMat); scene.add(mesh); missiles.set(id, mesh); }
      mesh.position.set(x, 18, y);
      mesh.rotation.y = -a;
      if (Math.random() < 0.8) spawn(x - Math.cos(a) * 16, y - Math.sin(a) * 16, 18, rnd(-30, 30), rnd(-30, 30), rnd(0, 30), 300, Math.random() < 0.5 ? '#ff9a1f' : '#d8d8de', 9);
    }
    for (const [id, mesh] of missiles) if (!ms.has(id)) { scene.remove(mesh); missiles.delete(id); }
  }

  // ---- camera ----
  // Same choice of subject as the 2D camera: you while racing, else the
  // leader; during the countdown a high view over the whole circuit.
  function camTarget(view) {
    if (view.status === 'countdown') return null;
    const me = view.me;
    if (me && !(me.f & (F.OUT | F.FINISHED))) return me;
    let best = null;
    for (const c of view.cars) if (!(c.f & (F.OUT | F.FINISHED)) && (!best || c.rk < best.rk)) best = c;
    return best;
  }

  const CHASE_BACK = 250, CHASE_UP = 125, LOOK_AHEAD = 170;
  function updateCamera(view, dt) {
    const t = camTarget(view);
    let px, py, pz, lx, ly, lz;
    if (t) {
      // heading from actual motion (steady through spins), falling back to the
      // nose when nearly stopped
      let want = t.a;
      if (cam.follow === t.i && cam.px !== null) {
        const dx = t.x - cam.px, dy = t.y - cam.py;
        if (Math.hypot(dx, dy) > 0.6) want = Math.atan2(dy, dx);
      }
      if (cam.follow !== t.i) cam.heading = t.a;
      cam.follow = t.i; cam.px = t.x; cam.py = t.y;
      cam.heading = angLerp(cam.heading, want, 1 - Math.exp(-dt / 160));
      const hx = Math.cos(cam.heading), hy = Math.sin(cam.heading);
      px = t.x - hx * CHASE_BACK; py = CHASE_UP; pz = t.y - hy * CHASE_BACK;
      lx = t.x + hx * LOOK_AHEAD; ly = 0; lz = t.y + hy * LOOK_AHEAD;
    } else {
      cam.follow = -1; cam.px = null;
      // high over the middle, tilted so the far side reads as distance
      const cx = world.w / 2, cy = world.h / 2, span = Math.max(world.w, world.h);
      px = cx; py = span * 0.62; pz = cy + span * 0.42;
      lx = cx; ly = 0; lz = cy;
    }
    if (!cam.ready) {
      Object.assign(cam, { x: px, y: py, z: pz, lx, ly, lz, ready: true });
    } else {
      // slower while swooping down from the overview, firm once chasing
      const far = Math.min(1, Math.abs(cam.y - py) / 600);
      const k = 1 - Math.exp(-dt / (60 + 340 * far));
      cam.x += (px - cam.x) * k; cam.y += (py - cam.y) * k; cam.z += (pz - cam.z) * k;
      const kl = 1 - Math.exp(-dt / (50 + 250 * far));
      cam.lx += (lx - cam.lx) * kl; cam.ly += (ly - cam.ly) * kl; cam.lz += (lz - cam.lz) * kl;
    }
    let sx = 0, sy = 0;
    if (shake > 0.4) { sx = (Math.random() - 0.5) * shake; sy = (Math.random() - 0.5) * shake; shake *= Math.exp(-dt / 110); } else shake = 0;
    camera.position.set(cam.x + sx, cam.y + sy, cam.z);
    camera.lookAt(cam.lx + sx, cam.ly, cam.lz);
    // fog for depth when chasing; pushed out of the way for the high overview
    scene.fog.near = 1400 + cam.y * 1.6;
    scene.fog.far = 5200 + cam.y * 2.2;
    // keep the shadow-casting light over the action
    const fx0 = t ? t.x : world.w / 2, fy0 = t ? t.y : world.h / 2;
    sun.position.set(fx0 + 500, 1400, fy0 + 300);
    sun.target.position.set(fx0, 0, fy0);
    const span = t ? 900 : Math.max(world.w, world.h) * 0.6;
    Object.assign(sun.shadow.camera, { left: -span, right: span, top: span, bottom: -span });
    sun.shadow.camera.updateProjectionMatrix();
    // the logo board faces the camera about its vertical axis
    const board = staticGroup.userData.board;
    board.rotation.y = Math.atan2(camera.position.x - board.position.x, camera.position.z - board.position.z);
  }

  // ---- 2D overlay: vignettes, ink, outage, minimap ----
  const v3 = new THREE.Vector3();
  function toScreen(x, y, h = 0) {
    v3.set(x, h, y).project(camera);
    return { x: (v3.x * 0.5 + 0.5) * overlay.width, y: (-v3.y * 0.5 + 0.5) * overlay.height, behind: v3.z > 1 };
  }
  function vignette(rgb, a) {
    const w = overlay.width, h = overlay.height;
    const g = octx.createRadialGradient(w / 2, h / 2, h * 0.4, w / 2, h / 2, h * 0.98);
    g.addColorStop(0, `rgba(${rgb},0)`); g.addColorStop(1, `rgba(${rgb},${a})`);
    octx.fillStyle = g; octx.fillRect(0, 0, w, h);
  }
  function drawOverlay(view) {
    const w = overlay.width, h = overlay.height;
    octx.setTransform(1, 0, 0, 1, 0, 0);
    octx.clearRect(0, 0, w, h);
    const ch = view.chaos;
    if (ch && ch.a > 0) {
      if (ch.k === 'outage') {
        // darkness with a pool of light around each car
        octx.save();
        octx.fillStyle = `rgba(3,5,12,${0.93 * ch.a})`;
        octx.fillRect(0, 0, w, h);
        octx.globalCompositeOperation = 'destination-out';
        for (const c of view.cars) {
          if (c.f & F.OUT) continue;
          const s = toScreen(c.x + Math.cos(c.a) * 60, c.y + Math.sin(c.a) * 60);
          if (s.behind) continue;
          const r = (c.me ? 0.2 : 0.11) * h;
          const g = octx.createRadialGradient(s.x, s.y, r * 0.15, s.x, s.y, r);
          g.addColorStop(0, 'rgba(0,0,0,1)'); g.addColorStop(1, 'rgba(0,0,0,0)');
          octx.fillStyle = g; octx.beginPath(); octx.arc(s.x, s.y, r, 0, TAU); octx.fill();
        }
        octx.restore();
      } else if (ch.k === 'freeze') vignette('170,222,255', 0.5 * ch.a);
      else if (ch.k === 'turbo') vignette('255,150,40', 0.38 * ch.a);
    }
    if (view.me && (view.me.f & F.ICY) && !(ch && ch.k === 'freeze')) vignette('170,222,255', 0.42);
    if (view.ink && view.ink.a > 0) {
      let seed = view.ink.seed >>> 0;
      const r01 = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      octx.fillStyle = `rgba(8,8,12,${0.94 * view.ink.a})`;
      for (let i = 0; i < 8; i++) {
        const x = (0.054 + r01() * 0.892) * w, y = (0.07 + r01() * 0.86) * h, r = (0.029 + r01() * 0.038) * w;
        octx.beginPath(); octx.arc(x, y, r, 0, TAU); octx.fill();
      }
    }
    drawMinimap(view);
  }

  let miniPath = null;
  function drawMinimap(view) {
    if (!view.status || view.status === 'countdown') return;
    const w = overlay.width, h = overlay.height;
    const dpr = w / Math.max(1, overlay.clientWidth || w);
    const s = Math.min((w * 0.19) / world.w, (h * 0.27) / world.h);
    const pad = 10 * dpr, mw = world.w * s + pad * 2, mh = world.h * s + pad * 2, x0 = 12 * dpr, y0 = 12 * dpr;
    if (!miniPath || miniPath.map !== map) {
      const p = new Path2D();
      map.pts.forEach(([x, y], i) => (i ? p.lineTo(x, y) : p.moveTo(x, y)));
      p.closePath();
      miniPath = { map, p };
    }
    octx.fillStyle = 'rgba(14,18,28,0.62)';
    octx.beginPath(); octx.roundRect(x0, y0, mw, mh, 10 * dpr); octx.fill();
    octx.save();
    octx.translate(x0 + pad, y0 + pad); octx.scale(s, s);
    octx.lineJoin = 'round'; octx.lineCap = 'round';
    octx.lineWidth = Math.max(map.halfWidth * 1.2, (4 * dpr) / s);
    octx.strokeStyle = 'rgba(225,228,235,0.85)'; octx.stroke(miniPath.p);
    octx.restore();
    const mx = (x) => x0 + pad + x * s, my = (y) => y0 + pad + y * s;
    const list = view.cars.filter((c) => !(c.f & F.OUT)).sort((a, b) => (a.me ? 1 : 0) - (b.me ? 1 : 0));
    for (const c of list) {
      const r = (c.me ? 5.5 : 4) * dpr;
      octx.globalAlpha = c.f & F.FINISHED ? 0.45 : 1;
      octx.fillStyle = c.me ? '#ffd60a' : 'rgba(0,0,0,0.7)';
      octx.beginPath(); octx.arc(mx(c.x), my(c.y), r + 1.5 * dpr, 0, TAU); octx.fill();
      octx.fillStyle = c.car.color;
      octx.beginPath(); octx.arc(mx(c.x), my(c.y), r, 0, TAU); octx.fill();
    }
    octx.globalAlpha = 1;
  }

  // ---- public ----
  function resize() {
    const r = host.getBoundingClientRect();
    const w = Math.max(320, Math.floor(r.width)), h = Math.max(240, Math.floor(r.height));
    // phones have very dense screens and little graphics memory
    const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    const dpr = Math.min(window.devicePixelRatio || 1, coarse ? 1.5 : 2);
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    overlay.width = Math.round(w * dpr); overlay.height = Math.round(h * dpr);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  function frame(view, dt, now) {
    if (map !== view.map) { map = view.map; buildWorld(map); }
    syncCars(view, dt, now);
    syncItems(view, now);
    updateParticles(dt);
    updateCamera(view, dt);
    renderer.render(scene, camera);
    drawOverlay(view);
  }

  function resetRace() {
    parts.length = 0;
    for (const f of floaters) scene.remove(f.sp);
    floaters.length = 0;
    shake = 0;
    cam.ready = false;
  }

  function show(on) {
    canvas.style.display = on ? 'block' : 'none';
    overlay.style.display = on ? 'block' : 'none';
    if (on) resize();
  }

  return { frame, resize, resetRace, show, fx, renderer, scene, THREE };
}
