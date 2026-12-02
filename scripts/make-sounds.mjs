#!/usr/bin/env node
/* Generate the game's sound files with ElevenLabs, from scripts/sounds.json.
 *
 * Run this ONCE on a developer machine and commit the files: the game plays
 * the files in public/sfx/ and never calls ElevenLabs itself, so players never
 * see the key and nobody is billed per play. Anything not generated falls back
 * to the synthesized sound in public/js/audio.js.
 *
 *   ELEVENLABS_API_KEY=... node scripts/make-sounds.mjs --balance       # credits left
 *   ELEVENLABS_API_KEY=... node scripts/make-sounds.mjs --only boost    # one sound (cost probe)
 *   ELEVENLABS_API_KEY=... node scripts/make-sounds.mjs                 # everything missing
 *   ELEVENLABS_API_KEY=... node scripts/make-sounds.mjs --only boost,spin --force
 *   ELEVENLABS_API_KEY=... node scripts/make-sounds.mjs --no-music
 *
 * Writes public/sfx/<name>.mp3 and public/sfx/manifest.json (the list the game
 * loads, with each sound's level). Prints the credits used.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'public', 'sfx');
const API = 'https://api.elevenlabs.io';
const SFX_MODEL = 'eleven_text_to_sound_v2';
const MUSIC_MODEL = 'music_v1';

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const only = opt('--only') ? new Set(opt('--only').split(',').map((s) => s.trim())) : null;

const KEY = process.env.ELEVENLABS_API_KEY;
if (!KEY) { console.error('Set ELEVENLABS_API_KEY in the environment (never on the command line history if you can help it).'); process.exit(2); }

const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'sounds.json'), 'utf8'));

async function credits() {
  const r = await fetch(`${API}/v1/user/subscription`, { headers: { 'xi-api-key': KEY } });
  if (!r.ok) throw new Error(`subscription: HTTP ${r.status} ${await r.text()}`);
  const s = await r.json();
  return { used: s.character_count, limit: s.character_limit, tier: s.tier, resets: s.next_character_count_reset_unix };
}

async function soundEffect(text, seconds, loop) {
  const r = await fetch(`${API}/v1/sound-generation?output_format=mp3_44100_64`, {
    method: 'POST',
    headers: { 'xi-api-key': KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, duration_seconds: seconds, loop: !!loop, prompt_influence: 0.5, model_id: SFX_MODEL }),
  });
  if (!r.ok) throw new Error(`sound-generation: HTTP ${r.status} ${await r.text()}`);
  return Buffer.from(await r.arrayBuffer());
}

async function music(text, seconds) {
  const r = await fetch(`${API}/v1/music?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'xi-api-key': KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: text, music_length_ms: Math.round(seconds * 1000), model_id: MUSIC_MODEL, force_instrumental: true }),
  });
  if (!r.ok) throw new Error(`music: HTTP ${r.status} ${await r.text()}`);
  return Buffer.from(await r.arrayBuffer());
}

function readManifest() {
  try { return JSON.parse(fs.readFileSync(path.join(OUT, 'manifest.json'), 'utf8')); }
  catch { return { sfx: {}, loops: {}, music: null }; }
}

async function main() {
  const start = await credits();
  console.log(`ElevenLabs ${start.tier}: ${start.used.toLocaleString()} of ${start.limit.toLocaleString()} credits used`);
  if (flag('--balance')) return;

  fs.mkdirSync(OUT, { recursive: true });
  const manifest = readManifest();
  const jobs = [];
  for (const [name, s] of Object.entries(spec.sfx)) jobs.push({ kind: 'sfx', name, s });
  for (const [name, s] of Object.entries(spec.loops)) jobs.push({ kind: 'loops', name, s });
  if (!flag('--no-music')) jobs.push({ kind: 'music', name: 'music', s: spec.music });

  let made = 0, failed = 0;
  for (const j of jobs) {
    if (only && !only.has(j.name)) continue;
    const file = path.join(OUT, `${j.name}.mp3`);
    if (fs.existsSync(file) && !flag('--force')) { console.log(`  skip  ${j.name} (exists; --force to remake)`); continue; }
    const before = Date.now();
    try {
      const prompt = j.kind === 'music' ? j.s.text : `${spec.style} ${j.s.text}`;
      const audio = j.kind === 'music' ? await music(prompt, j.s.seconds) : await soundEffect(prompt, j.s.seconds, j.kind === 'loops');
      fs.writeFileSync(file, audio);
      if (j.kind === 'music') manifest.music = { file: `${j.name}.mp3`, level: j.s.level };
      else manifest[j.kind][j.name] = { file: `${j.name}.mp3`, level: j.s.level };
      made++;
      console.log(`  made  ${j.name.padEnd(8)} ${(audio.length / 1024).toFixed(0).padStart(4)} KB  ${((Date.now() - before) / 1000).toFixed(1)}s`);
    } catch (e) {
      failed++;
      console.error(`  FAIL  ${j.name}: ${e.message}`);
    }
    fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  }

  const end = await credits();
  const spent = end.used - start.used;
  console.log(`\n${made} made, ${failed} failed. Credits used: ${spent.toLocaleString()}${made ? ` (~${Math.round(spent / made).toLocaleString()} each)` : ''}. Left: ${(end.limit - end.used).toLocaleString()}.`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
