/**
 * Driver identity. A profile is a random id held by the browser in a signed
 * httpOnly cookie; a name is *owned* by that id. This is what makes the hall
 * of fame meaningful — impersonation needs cookie theft, not a text field.
 */
const crypto = require('crypto');

const COOKIE = 'rtr_pid';
const NAME_RE = /^[A-Za-z0-9 _-]{3,16}$/;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = 24 * 60 * 60 * 1000;
// A profile is only written to disk once it claims a name, so a visit costs
// nothing to store. Named profiles are bounded two ways: one that has earned
// nothing and has not been seen for EXPIRE_DAYS is dropped, and past
// MAX_PROFILES the least recently seen of those makes room for a newcomer.
// A driver with a place in the hall of fame is never dropped by either.
const MAX_PROFILES = Number(process.env.RTR_MAX_PROFILES) || 2000;
const EXPIRE_DAYS = Number(process.env.RTR_PROFILE_EXPIRE_DAYS) || 180;

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      out[k] = part.slice(i + 1).trim();
    }
  }
  return out;
}

/**
 * opts.reserved: names nobody may claim (the AI drivers'), so a person can
 * never share a name with a bot on the grid or in the standings.
 * opts.keep(pid): true for a profile that must never be dropped (it holds
 * records, or is sitting in a room right now).
 * opts.maxProfiles / opts.expireDays override the limits (the tests do).
 */
function createProfiles(store, opts = {}) {
  // Persisted so a restart does not invalidate everyone's identity. The env
  // override exists for the case where you want to rotate it deliberately.
  const secret = process.env.RTR_SECRET || store.data.secret;
  const reserved = new Set((opts.reserved || []).map((n) => n.toLowerCase()));
  const keep = opts.keep || (() => false);
  const maxProfiles = opts.maxProfiles || MAX_PROFILES;
  const expireMs = (opts.expireDays || EXPIRE_DAYS) * DAY;
  const lastSeen = (p) => p.seenAt || p.createdAt || 0;

  function sign(id) {
    return crypto.createHmac('sha256', secret).update(String(id)).digest('hex').slice(0, 32);
  }

  function verify(token) {
    if (typeof token !== 'string') return null;
    const i = token.lastIndexOf('.');
    if (i <= 0) return null;
    const id = token.slice(0, i);
    const sig = token.slice(i + 1);
    const want = sign(id);
    // Compare BYTE length, not string .length: a crafted multi-byte/astral
    // signature can have the same UTF-16 .length as `want` while producing a
    // differently-sized Buffer, which makes timingSafeEqual throw instead of
    // returning false. Guard on the actual buffer sizes it will compare.
    const sigBuf = Buffer.from(sig);
    const wantBuf = Buffer.from(want);
    if (sigBuf.length !== wantBuf.length) return null;
    if (!crypto.timingSafeEqual(sigBuf, wantBuf)) return null;
    return id;
  }

  // Nothing is stored here: the signed cookie IS the profile until it claims
  // a name. A first visit therefore writes nothing, however many there are.
  function mint() {
    const id = crypto.randomUUID();
    return { id, token: `${id}.${sign(id)}` };
  }

  // Note that a known profile was here, at most one write a day each.
  function touch(id, now = Date.now()) {
    const p = get(id);
    if (!p || now - lastSeen(p) < DAY) return;
    p.seenAt = now;
    store.save();
  }

  // Drop what is not worth keeping: nameless leftovers, and named profiles
  // that earned nothing and have not been back in a long time.
  function prune(now = Date.now()) {
    let dropped = 0, stamped = false;
    for (const [pid, p] of Object.entries(store.data.profiles)) {
      if (keep(pid)) continue;
      if (!p || !p.name) { delete store.data.profiles[pid]; dropped++; continue; }
      // A named profile from before last-seen was tracked: its clock starts
      // now, so nobody loses a name the day this ships.
      if (!p.seenAt) { p.seenAt = now; stamped = true; continue; }
      if (now - p.seenAt > expireMs) { delete store.data.profiles[pid]; dropped++; }
    }
    if (dropped || stamped) store.save();
    return dropped;
  }

  // At the cap, the least recently seen profile with nothing to lose goes.
  function makeRoom() {
    if (Object.keys(store.data.profiles).length < maxProfiles) return true;
    let oldest = null;
    for (const [pid, p] of Object.entries(store.data.profiles)) {
      if (keep(pid)) continue;
      if (!oldest || lastSeen(p) < lastSeen(oldest[1])) oldest = [pid, p];
    }
    if (!oldest) return false;
    delete store.data.profiles[oldest[0]];
    return true;
  }

  function get(id) {
    // hasOwnProperty guard, not a bare `profiles[id]` truthiness check: without
    // it, get('__proto__') would return Object.prototype (inherited, truthy),
    // and claim() would then write name/nameLower onto Object.prototype itself.
    // claim() and holderOf() both route profile lookups through this function
    // (holderOf additionally only ever sees Object.entries()'s own-enumerable
    // keys, which can't include an inherited '__proto__' either), so guarding
    // here is sufficient.
    if (!id || !Object.prototype.hasOwnProperty.call(store.data.profiles, id)) return null;
    return store.data.profiles[id];
  }

  function validateName(raw) {
    const name = String(raw ?? '').trim();
    if (!NAME_RE.test(name)) {
      return {
        ok: false, code: 400,
        error: 'Name must be 3-16 characters: letters, numbers, space, _ or -',
      };
    }
    return { ok: true, name };
  }

  function holderOf(nameLower, exceptId) {
    for (const [pid, p] of Object.entries(store.data.profiles)) {
      if (pid !== exceptId && p.nameLower === nameLower) return pid;
    }
    return null;
  }

  // `id` must come from verify(): a first claim is what creates the stored
  // profile. The shape check keeps anything that is not one of our ids
  // ('__proto__', say) from ever becoming a key.
  function claim(id, raw) {
    let p = get(id);
    if (!p && !(typeof id === 'string' && ID_RE.test(id))) return { ok: false, code: 400, error: 'No profile' };
    const v = validateName(raw);
    if (!v.ok) return v;
    const lower = v.name.toLowerCase();
    if (reserved.has(lower) || holderOf(lower, id)) {
      return { ok: false, code: 409, error: 'That name is taken' };
    }
    if (!p) {
      if (!makeRoom()) return { ok: false, code: 503, error: 'The driver list is full — try again later' };
      const now = Date.now();
      p = store.data.profiles[id] = { name: null, nameLower: null, createdAt: now, seenAt: now };
    }
    // Overwriting nameLower is what frees the previous name.
    p.name = v.name;
    p.nameLower = lower;
    store.save();
    return { ok: true, name: v.name };
  }

  function release(name) {
    const lower = String(name || '').trim().toLowerCase();
    if (!lower) return { ok: false, error: 'Give a name to release' };
    const pid = holderOf(lower, null);
    if (!pid) return { ok: false, error: 'No profile holds that name' };
    const p = store.data.profiles[pid];
    const had = p.name;
    p.name = null;
    p.nameLower = null;
    store.save();
    return { ok: true, id: pid, name: had };
  }

  return { COOKIE, sign, verify, mint, get, claim, release, validateName, touch, prune };
}

module.exports = { createProfiles, parseCookies, COOKIE, NAME_RE };
