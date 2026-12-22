const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_, res) => res.json({ ok: true }));

const games = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const REPORT_WINDOW_MS = 8000; // how long runners have to send a fresh GPS fix
const MAX_PLAYERS = 30;

// Fortnite Mode
const SHRINK_DONE_AT = 0.9;        // share of the game after which the circle is at its smallest
const ZONE_NOTICE_COOLDOWN_MS = 15000; // stops GPS jitter on the edge from spamming hunters
const LIVE_STALE_MS = 15000;       // a live position older than this is flagged as stale
// Powerups
const PICKUP_RADIUS_M = 20;
const DELAY_MS = 30000;
const PING_MS = 20000;
const SHIELD_MS = 60000;

const newCode = () => {
  let c;
  do { c = Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join(''); }
  while (games.has(c));
  return c;
};
const clamp = (v, min, max, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : d; };
const cleanName = n => String(n || '').trim().slice(0, 20);
const alive = g => [...g.players.values()].filter(p => p.role === 'runner' && p.status === 'active');
const canSee = p => p.role === 'hunter' || p.status === 'caught';
const newPlayer = (id, name) => ({
  id: String(id), name, role: null, status: 'active', connected: true, lastFix: null,
  outside: false, outNotified: false, zoneNoticeAt: 0, ghosts: 0, shieldUntil: 0, liveKey: '',
});

// ---- geo ----
const M_PER_DEG = 111320;
const rad = d => d * Math.PI / 180;
function distance(a, b) {
  const s = Math.sin(rad(b.lat - a.lat) / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(s)));
}
/** Uniformly random point within `radius` metres of `c`. */
function randomPoint(c, radius) {
  const d = radius * Math.sqrt(Math.random()), a = Math.random() * 2 * Math.PI;
  return {
    lat: c.lat + d * Math.cos(a) / M_PER_DEG,
    lng: c.lng + d * Math.sin(a) / (M_PER_DEG * Math.cos(rad(c.lat))),
  };
}

function publicState(g) {
  return {
    code: g.code, phase: g.phase, hostId: g.hostId, config: g.config,
    endsAt: g.endsAt, nextRevealAt: g.nextRevealAt, revealing: g.revealing,
    lastRevealAt: g.lastRevealAt, winner: g.winner, zone: g.zone, powerups: g.powerups, serverNow: Date.now(),
    players: [...g.players.values()].map(p => ({ id: p.id, name: p.name, role: p.role, status: p.status, connected: p.connected })),
  };
}
const broadcast = g => io.to(g.code).emit('state', publicState(g));
function sendLocations(g, p, quiet) {
  if (p.connected && canSee(p) && g.lastRevealAt)
    io.to(p.socketId).emit('locations:revealed', { locations: g.locations, hidden: g.hidden, at: g.lastRevealAt, quiet: !!quiet });
}
/** One-off event for the players matching `to`; clients show it as a toast and a notification. */
function notice(g, data, to = () => true) {
  for (const p of g.players.values()) if (p.connected && to(p)) io.to(p.socketId).emit('notice', data);
}

// ---- live data: runners outside the circle, pinged hunters and the player's own effects ----
function liveFor(g, p, now) {
  const live = { runners: {}, hunters: {}, outside: false, ghosts: 0, shieldUntil: 0, pingUntil: 0 };
  if (g.phase !== 'playing') return live;
  const loc = x => ({ name: x.name, lat: x.lastFix.lat, lng: x.lastFix.lng, accuracy: x.lastFix.accuracy, stale: now - x.lastFix.at > LIVE_STALE_MS });
  if (canSee(p)) {
    for (const x of alive(g)) if (x.outside && x.lastFix) live.runners[x.id] = loc(x);
  } else {
    live.outside = p.outside; live.ghosts = p.ghosts;
    if (p.shieldUntil > now) live.shieldUntil = p.shieldUntil;
    if (g.pingUntil > now) {
      live.pingUntil = g.pingUntil;
      for (const x of g.players.values()) if (x.role === 'hunter' && x.lastFix) live.hunters[x.id] = loc(x);
    }
  }
  return live;
}
/** Sends each player their live data, but only when it changed. */
function pushLive(g) {
  const now = Date.now();
  for (const p of g.players.values()) {
    if (!p.connected) continue;
    const live = liveFor(g, p, now), key = JSON.stringify(live);
    if (key === p.liveKey) continue;
    p.liveKey = key;
    io.to(p.socketId).emit('live', live);
  }
}

// ---- Fortnite Mode ----
function zoneRadius(z, now) {
  const t = Math.min(1, Math.max(0, (now - z.startsAt) / (z.smallestAt - z.startsAt)));
  return z.startRadius + (z.endRadius - z.startRadius) * t;
}
function updateZone(g) {
  if (!g.zone || g.phase !== 'playing') return;
  const now = Date.now(), r = zoneRadius(g.zone, now);
  for (const p of alive(g)) {
    if (!p.lastFix) continue;
    const d = distance(p.lastFix, g.zone), acc = p.lastFix.accuracy || 0;
    if (d <= r || p.shieldUntil > now) p.outside = false;
    else if (acc <= 50 || d - acc > r) p.outside = true; // a very inaccurate fix must be clearly outside
    if (p.outside && !p.outNotified && now - p.zoneNoticeAt >= ZONE_NOTICE_COOLDOWN_MS) {
      p.outNotified = true; p.zoneNoticeAt = now;
      notice(g, { type: 'zone:out', id: p.id, name: p.name }, x => x.role === 'hunter');
      notice(g, { type: 'zone:self' }, x => x === p);
    } else if (!p.outside && p.outNotified) {
      p.outNotified = false;
      notice(g, { type: 'zone:back', id: p.id, name: p.name }, x => x.role === 'hunter' || x === p);
    }
  }
}

// ---- powerups ----
const POWERUPS = {
  delay: g => { g.nextRevealAt += DELAY_MS; },
  ghost: (g, p) => { p.ghosts++; },
  ping: g => { g.pingUntil = Math.max(g.pingUntil, Date.now()) + PING_MS; },
  shield: (g, p) => { p.shieldUntil = Math.max(p.shieldUntil, Date.now()) + SHIELD_MS; },
};
function maybeSpawnPowerup(g) {
  if (!g.config.powerups || Math.random() * 100 >= g.config.powerupChance) return;
  let center = g.zone, radius;
  if (g.zone) radius = zoneRadius(g.zone, Date.now());
  else {
    const fixes = alive(g).map(p => p.lastFix).filter(Boolean);
    if (!fixes.length) return;
    const avg = k => fixes.reduce((sum, f) => sum + f[k], 0) / fixes.length;
    center = { lat: avg('lat'), lng: avg('lng') };
    radius = g.config.powerupRange;
  }
  const kinds = Object.keys(POWERUPS).filter(k => k !== 'shield' || g.zone);
  const kind = kinds[Math.floor(Math.random() * kinds.length)];
  g.powerups.push({ id: ++g.powerupSeq, kind, ...randomPoint(center, radius) });
  notice(g, { type: 'powerup:spawn', kind });
}
function checkPickup(g, p) {
  if (p.role !== 'runner' || p.status !== 'active') return;
  const got = g.powerups.filter(u => distance(u, p.lastFix) <= PICKUP_RADIUS_M);
  if (!got.length) return;
  g.powerups = g.powerups.filter(u => !got.includes(u));
  for (const u of got) {
    POWERUPS[u.kind](g, p);
    notice(g, { type: 'powerup:pickup', id: p.id, name: p.name, kind: u.kind });
  }
  broadcast(g);
}

/** Validates and stores a position sent by a player. Returns null if it is unusable. */
function recordFix(g, p, f) {
  const lat = Number(f.lat), lng = Number(f.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  p.lastFix = { lat, lng, accuracy: Number(f.accuracy) || null, ts: Number(f.ts) || Date.now(), at: Date.now() };
  checkPickup(g, p); updateZone(g); pushLive(g);
  return p.lastFix;
}

function assignRandom(g) {
  const ps = [...g.players.values()];
  for (let i = ps.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [ps[i], ps[j]] = [ps[j], ps[i]]; }
  const h = Math.min(g.config.hunters, Math.max(1, ps.length - 1));
  ps.forEach((p, i) => { p.role = i < h ? 'hunter' : 'runner'; });
}

function startReveal(g) {
  g.revealing = true; g.fresh = {};
  g.nextRevealAt = Date.now() + g.config.revealMinutes * 60000;
  const runners = alive(g);
  g.pending = new Set(runners.filter(p => p.connected).map(p => p.id));
  runners.forEach(p => p.connected && io.to(p.socketId).emit('location:request', { timeoutMs: REPORT_WINDOW_MS }));
  if (!g.pending.size) return finishReveal(g);
  g.revealTimer = setTimeout(() => finishReveal(g), REPORT_WINDOW_MS);
  broadcast(g);
}

function finishReveal(g) {
  if (!g.revealing) return;
  clearTimeout(g.revealTimer);
  g.revealing = false;
  const locs = {}, now = Date.now(), ghosted = new Set();
  for (const p of alive(g)) {
    if (p.ghosts) { p.ghosts--; ghosted.add(p.id); continue; }
    const f = g.fresh[p.id] || p.lastFix;
    if (f) locs[p.id] = { name: p.name, lat: f.lat, lng: f.lng, accuracy: f.accuracy, ts: f.ts, stale: !g.fresh[p.id] && !(now - f.at < LIVE_STALE_MS) };
  }
  g.locations = locs; g.hidden = ghosted.size; g.lastRevealAt = now;
  for (const p of g.players.values()) {
    if (!p.connected) continue;
    if (canSee(p)) sendLocations(g, p);
    else if (p.role === 'runner') io.to(p.socketId).emit('reveal:notice', { at: g.lastRevealAt, hidden: ghosted.has(p.id) });
  }
  maybeSpawnPowerup(g);
  broadcast(g); pushLive(g);
}

function endGame(g, winner) {
  clearTimeout(g.revealTimer);
  g.revealing = false; g.phase = 'ended'; g.winner = winner; g.powerups = [];
  broadcast(g); pushLive(g);
}

setInterval(() => {
  const now = Date.now();
  for (const g of games.values()) {
    const anyone = [...g.players.values()].some(p => p.connected);
    if (anyone) g.emptySince = null;
    else if (!g.emptySince) g.emptySince = now;
    else if (now - g.emptySince > 2 * 3600e3) { clearTimeout(g.revealTimer); games.delete(g.code); continue; }
    if (g.phase !== 'playing') continue;
    if (now >= g.endsAt) endGame(g, 'runners');
    else {
      if (!g.revealing && now >= g.nextRevealAt) startReveal(g);
      updateZone(g); pushLive(g); // the circle shrinks and effects run out even if nobody moves
    }
  }
}, 1000);

io.on('connection', socket => {
  const on = (ev, fn) => socket.on(ev, (data, cb) => {
    if (typeof data === 'function') { cb = data; data = undefined; }
    cb = typeof cb === 'function' ? cb : () => {};
    try { fn(data || {}, cb); } catch (e) { console.error(e); cb({ ok: false, error: 'Server error' }); }
  });
  const ctx = () => {
    const g = games.get(socket.data.code);
    const p = g && g.players.get(socket.data.pid);
    return g && p ? { g, p } : {};
  };
  const hostCtx = () => { const { g, p } = ctx(); return g && g.hostId === p.id ? { g, p } : {}; };
  const attach = (g, p) => { p.socketId = socket.id; p.connected = true; p.liveKey = ''; socket.data = { code: g.code, pid: p.id }; socket.join(g.code); };

  on('game:create', ({ name, playerId }, cb) => {
    name = cleanName(name);
    if (!name || !playerId) return cb({ ok: false, error: 'Enter a name' });
    const g = {
      code: newCode(), hostId: playerId, phase: 'lobby', players: new Map(), winner: null,
      config: {
        hunters: 1, totalMinutes: 30, revealMinutes: 5, roleMode: 'random',
        fortnite: false, zoneLat: null, zoneLng: null, zoneRadius: 500, zoneEndPercent: 20,
        powerups: false, powerupChance: 15, powerupRange: 300,
      },
      endsAt: null, nextRevealAt: null, revealing: false, locations: {}, hidden: 0, lastRevealAt: null, fresh: {}, pending: new Set(),
      zone: null, powerups: [], powerupSeq: 0, pingUntil: 0,
    };
    const p = newPlayer(playerId, name);
    g.players.set(p.id, p); games.set(g.code, g);
    attach(g, p); broadcast(g);
    cb({ ok: true, code: g.code, playerId: p.id });
  });

  on('game:join', ({ code, name, playerId }, cb) => {
    const g = games.get(String(code || '').toUpperCase().trim());
    if (!g) return cb({ ok: false, error: 'Game not found. Check the code.' });
    let p = g.players.get(String(playerId));
    if (p) { attach(g, p); }
    else {
      name = cleanName(name);
      if (!name || !playerId) return cb({ ok: false, error: 'Enter a name' });
      if (g.phase !== 'lobby') return cb({ ok: false, error: 'This game has already started.' });
      if (g.players.size >= MAX_PLAYERS) return cb({ ok: false, error: 'Game is full.' });
      if ([...g.players.values()].some(x => x.name.toLowerCase() === name.toLowerCase())) return cb({ ok: false, error: 'That name is taken.' });
      p = newPlayer(playerId, name);
      g.players.set(p.id, p); attach(g, p);
    }
    broadcast(g); sendLocations(g, p, true); pushLive(g);
    cb({ ok: true, code: g.code, playerId: p.id, name: p.name });
  });

  on('game:leave', (_, cb) => {
    const { g, p } = ctx();
    if (g) {
      socket.leave(g.code);
      if (g.phase === 'lobby') g.players.delete(p.id); else p.connected = false;
      if (g.hostId === p.id && g.phase === 'lobby') { const next = [...g.players.values()][0]; if (next) g.hostId = next.id; }
      broadcast(g);
    }
    socket.data = {}; cb({ ok: true });
  });

  on('lobby:config', (c, cb) => {
    const { g } = hostCtx();
    if (!g || g.phase !== 'lobby') return cb({ ok: false });
    const cfg = g.config;
    cfg.hunters = clamp(c.hunters, 1, 29, cfg.hunters);
    cfg.totalMinutes = clamp(c.totalMinutes, 1, 600, cfg.totalMinutes);
    cfg.revealMinutes = clamp(c.revealMinutes, 1, 120, cfg.revealMinutes);
    if (c.roleMode === 'random' || c.roleMode === 'manual') {
      if (c.roleMode === 'random' && cfg.roleMode !== 'random') g.players.forEach(p => { p.role = null; });
      cfg.roleMode = c.roleMode;
    }
    if (typeof c.fortnite === 'boolean') cfg.fortnite = c.fortnite;
    if (typeof c.powerups === 'boolean') cfg.powerups = c.powerups;
    if (Number.isFinite(c.zoneLat) && Number.isFinite(c.zoneLng) && Math.abs(c.zoneLat) <= 85 && Math.abs(c.zoneLng) <= 180) {
      cfg.zoneLat = c.zoneLat; cfg.zoneLng = c.zoneLng;
    }
    cfg.zoneRadius = clamp(c.zoneRadius, 50, 20000, cfg.zoneRadius);
    cfg.zoneEndPercent = clamp(c.zoneEndPercent, 1, 100, cfg.zoneEndPercent);
    cfg.powerupChance = clamp(c.powerupChance, 1, 100, cfg.powerupChance);
    cfg.powerupRange = clamp(c.powerupRange, 20, 5000, cfg.powerupRange);
    broadcast(g); cb({ ok: true });
  });

  on('lobby:setRole', ({ playerId, role }, cb) => {
    const { g } = hostCtx();
    const p = g && g.players.get(playerId);
    if (!p || g.phase !== 'lobby' || g.config.roleMode !== 'manual') return cb({ ok: false });
    p.role = role === 'hunter' || role === 'runner' ? role : null;
    broadcast(g); cb({ ok: true });
  });

  on('lobby:randomize', (_, cb) => {
    const { g } = hostCtx();
    if (!g || g.phase !== 'lobby') return cb({ ok: false });
    g.config.roleMode = 'manual'; assignRandom(g); broadcast(g); cb({ ok: true });
  });

  on('game:start', (_, cb) => {
    const { g } = hostCtx();
    if (!g || g.phase !== 'lobby') return cb({ ok: false, error: 'Only the host can start' });
    const ps = [...g.players.values()];
    if (ps.length < 2) return cb({ ok: false, error: 'You need at least 2 players.' });
    if (g.config.fortnite && g.config.zoneLat === null) return cb({ ok: false, error: 'Choose where the circle goes first.' });
    if (g.config.roleMode === 'random') assignRandom(g);
    if (ps.some(p => !p.role)) return cb({ ok: false, error: 'Assign a role to every player.' });
    if (!ps.some(p => p.role === 'hunter') || !ps.some(p => p.role === 'runner'))
      return cb({ ok: false, error: 'You need at least one hunter and one runner.' });
    const now = Date.now();
    g.phase = 'playing';
    g.endsAt = now + g.config.totalMinutes * 60000;
    g.nextRevealAt = now + g.config.revealMinutes * 60000;
    if (g.config.fortnite) {
      const { zoneLat, zoneLng, zoneRadius: radius, zoneEndPercent } = g.config;
      g.zone = {
        lat: zoneLat, lng: zoneLng, startRadius: radius, endRadius: radius * zoneEndPercent / 100,
        startsAt: now, smallestAt: now + (g.endsAt - now) * SHRINK_DONE_AT,
      };
    }
    broadcast(g); cb({ ok: true });
  });

  on('game:end', (_, cb) => {
    const { g } = hostCtx();
    if (!g || g.phase !== 'playing') return cb({ ok: false });
    endGame(g, null); cb({ ok: true });
  });

  on('location:report', f => {
    const { g, p } = ctx();
    if (!g || p.role !== 'runner' || g.phase !== 'playing') return;
    if (f.error) {
      if (g.revealing && g.pending.delete(p.id) && !g.pending.size) finishReveal(g);
      return;
    }
    const fix = recordFix(g, p, f);
    if (!fix) return;
    if (g.revealing && g.pending.has(p.id)) {
      g.fresh[p.id] = fix; g.pending.delete(p.id);
      if (!g.pending.size) finishReveal(g);
    }
  });

  // continuous positions, only sent by clients while a mode needs them
  on('location:update', f => {
    const { g, p } = ctx();
    if (!g || g.phase !== 'playing' || p.status !== 'active') return;
    if (p.role === 'runner' ? g.zone || g.config.powerups : g.config.powerups) recordFix(g, p, f);
  });

  on('runner:caught', (_, cb) => {
    const { g, p } = ctx();
    if (!g || g.phase !== 'playing' || p.role !== 'runner' || p.status !== 'active') return cb({ ok: false });
    p.status = 'caught'; p.outside = false; g.pending.delete(p.id);
    if (!alive(g).length) endGame(g, 'hunters');
    else { broadcast(g); sendLocations(g, p, true); pushLive(g); if (g.revealing && !g.pending.size) finishReveal(g); }
    cb({ ok: true });
  });

  socket.on('disconnect', () => {
    const { g, p } = ctx();
    if (!g || p.socketId !== socket.id) return;
    p.connected = false;
    if (g.phase === 'lobby' && p.id !== g.hostId) g.players.delete(p.id);
    broadcast(g);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Manhunt server on http://localhost:${PORT}`));
