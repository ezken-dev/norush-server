// ============================================================
// NO RUSH :: auth.js
// Accounts (bcryptjs), one-click guests, cloud garage. JWT in the Authorization header
// ONLY (never cookies), so it works inside itch.io / Game Jolt / Netlify iframes.
// ============================================================
import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { newId } from './db.js';

// JWT_SECRET from env in production; locally a random secret kept in data/ so logins survive restarts
const SECRET = process.env.JWT_SECRET || (() => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', '.jwt_secret');
  try { const s = fs.readFileSync(file, 'utf8').trim(); if (s.length >= 32) return s; } catch (e) { /* first run */ }
  const s = crypto.randomBytes(32).toString('hex');
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, s); } catch (e) { console.warn('[auth] could not save the dev secret:', e.message); }
  console.warn('[auth] JWT_SECRET not set: using a local dev secret (data/.jwt_secret). Set JWT_SECRET in production.');
  return s;
})();
const USER_TTL = '30d', GUEST_TTL = '7d';
const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const CAR_IDS = ['apex86', 'bayside34', 'pearl100'];
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

export const handleOf = (u) => (u.isGuest ? u.username : `${u.username}#${u.tag}`);
export const publicUser = (u) => ({ id: u.id, username: u.username, tag: u.tag || null, handle: handleOf(u), isGuest: !!u.isGuest });

export function signToken(u) {
  return jwt.sign({ sub: u.id, name: u.username, tag: u.tag || null, isGuest: !!u.isGuest }, SECRET, { expiresIn: u.isGuest ? GUEST_TTL : USER_TTL });
}
export function verifyToken(token) {
  try {
    const p = jwt.verify(token, SECRET);
    return { id: p.sub, username: p.name, tag: p.tag, isGuest: !!p.isGuest };
  } catch (e) { return null; }
}
export function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}
// attaches req.user (or 401)
export function requireAuth(req, res, next) {
  const u = verifyToken(bearer(req) || '');
  if (!u) return res.status(401).json({ error: 'NOT SIGNED IN' });
  req.user = u;
  next();
}

export function defaultGarage() {
  return {
    carId: 'apex86', paint: '#f2f0e8', wheelColor: '#c8ccd0', rideHeight: 0, plate: '品川 33 / な 86-86',
    clutter: { cans: true, bobble: true, ashtray: true, charm: 0, drink: 0 }, bestFlow: 0, totalKm: 0,
  };
}
// keep only known fields with sane values (the client is not trusted)
export function cleanGarage(g, prev = defaultGarage()) {
  const out = { ...defaultGarage(), ...prev };
  if (!g || typeof g !== 'object') return out;
  if (CAR_IDS.includes(g.carId)) out.carId = g.carId;
  if (HEX_RE.test(g.paint)) out.paint = g.paint;
  if (HEX_RE.test(g.wheelColor)) out.wheelColor = g.wheelColor;
  if (Number.isFinite(+g.rideHeight)) out.rideHeight = Math.max(-3, Math.min(3, Math.round(+g.rideHeight)));
  if (typeof g.plate === 'string') out.plate = g.plate.replace(/[\u0000-\u001f<>]/g, '').slice(0, 26) || out.plate;
  if (g.clutter && typeof g.clutter === 'object') {
    const c = g.clutter, o = { ...out.clutter };
    for (const k of ['cans', 'bobble', 'ashtray']) if (typeof c[k] === 'boolean') o[k] = c[k];
    for (const k of ['charm', 'drink']) if (Number.isFinite(+c[k])) o[k] = Math.max(0, Math.min(16, Math.floor(+c[k])));
    out.clutter = o;
  }
  if (Number.isFinite(+g.bestFlow)) out.bestFlow = Math.max(out.bestFlow || 0, Math.min(1e9, Math.floor(+g.bestFlow)));
  if (Number.isFinite(+g.totalKm)) out.totalKm = Math.max(out.totalKm || 0, Math.min(1e7, +g.totalKm));
  return out;
}

// small in-memory limiter: N hits per window per IP + route
const hits = new Map();
function limit(n, ms) {
  return (req, res, next) => {
    const k = (req.ip || 'x') + req.path, now = Date.now();
    const h = hits.get(k) || { n: 0, t: now };
    if (now - h.t > ms) { h.n = 0; h.t = now; }
    h.n++; hits.set(k, h);
    if (h.n > n) return res.status(429).json({ error: 'TOO MANY TRIES :: WAIT A MINUTE' });
    next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (now - h.t > 120000) hits.delete(k); }, 60000).unref();

const randTag = () => String(1000 + crypto.randomInt(9000));

export function authRouter(db) {
  const r = express.Router();

  r.post('/auth/register', limit(10, 60000), async (req, res) => {
    try {
      const { username, password } = req.body || {};
      if (!NAME_RE.test(username || '')) return res.status(400).json({ error: 'NAME: 3-16 LETTERS, DIGITS OR _' });
      if (typeof password !== 'string' || password.length < 6 || password.length > 72) return res.status(400).json({ error: 'PASSWORD: 6-72 CHARACTERS' });
      if (/^guest_/i.test(username)) return res.status(400).json({ error: 'THAT NAME IS RESERVED' });
      const lower = username.toLowerCase();
      const taken = new Set((await db.findUsersByName(lower)).map((u) => u.tag));
      let tag = randTag();
      for (let i = 0; i < 40 && taken.has(tag); i++) tag = randTag();
      if (taken.has(tag)) return res.status(409).json({ error: 'NAME IS FULL :: TRY ANOTHER' });
      const user = { id: newId(), username, username_lower: lower, tag, pass_hash: await bcrypt.hash(password, 10), created_at: new Date().toISOString() };
      await db.createUser(user);
      const garage = cleanGarage(req.body.garage);
      await db.setGarage(user.id, garage);
      res.json({ token: signToken(user), user: publicUser(user), garage });
    } catch (e) { console.error('[auth] register', e); res.status(500).json({ error: 'SERVER ERROR' }); }
  });

  r.post('/auth/login', limit(20, 60000), async (req, res) => {
    try {
      const { username, password } = req.body || {};
      if (typeof username !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'NAME AND PASSWORD NEEDED' });
      const [name, tag] = username.trim().split('#');
      const lower = (name || '').toLowerCase();
      let cands = tag ? [await db.findUser(lower, tag)].filter(Boolean) : await db.findUsersByName(lower);
      let user = null;
      for (const c of cands) if (await bcrypt.compare(password, c.pass_hash)) { user = c; break; }
      if (!user) return res.status(401).json({ error: 'WRONG NAME OR PASSWORD' });
      const garage = (await db.getGarage(user.id)) || defaultGarage();
      res.json({ token: signToken(user), user: publicUser(user), garage });
    } catch (e) { console.error('[auth] login', e); res.status(500).json({ error: 'SERVER ERROR' }); }
  });

  // one click, no signup wall: a signed temporary identity (not stored)
  r.post('/auth/guest', limit(30, 60000), (req, res) => {
    const n = randTag();
    const user = { id: 'guest_' + crypto.randomBytes(6).toString('hex'), username: 'GUEST_' + n, tag: null, isGuest: true };
    res.json({ token: signToken(user), user: publicUser(user), garage: defaultGarage() });
  });

  r.get('/auth/me', requireAuth, async (req, res) => {
    try {
      if (req.user.isGuest) return res.json({ user: publicUser(req.user), garage: defaultGarage() });
      const user = await db.getUser(req.user.id);
      if (!user) return res.status(401).json({ error: 'ACCOUNT NOT FOUND' });
      res.json({ user: publicUser(user), garage: (await db.getGarage(user.id)) || defaultGarage() });
    } catch (e) { console.error('[auth] me', e); res.status(500).json({ error: 'SERVER ERROR' }); }
  });

  r.put('/garage', requireAuth, async (req, res) => {
    try {
      if (req.user.isGuest) return res.status(403).json({ error: 'GUEST :: REGISTER TO SAVE YOUR GARAGE' });
      const prev = (await db.getGarage(req.user.id)) || defaultGarage();
      const garage = await db.setGarage(req.user.id, cleanGarage(req.body, prev));
      res.json({ garage });
    } catch (e) { console.error('[auth] garage', e); res.status(500).json({ error: 'SERVER ERROR' }); }
  });

  return r;
}
