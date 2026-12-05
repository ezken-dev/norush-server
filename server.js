// ============================================================
// NO RUSH :: server.js
// Express REST (auth, garage, friends) + Socket.IO (rooms, traffic, chat) on one port.
// Also serves ../client, so http://localhost:3000 plays the game with the backend live.
//   npm install && npm start
// Env: PORT (3000), JWT_SECRET, DATABASE_URL (Postgres, optional), CLIENT_ORIGIN (extra CORS origin)
// ============================================================
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import cors from 'cors';
import { Server } from 'socket.io';
import { openDb } from './db.js';
import { authRouter } from './auth.js';
import { friendsRouter } from './friends.js';
import { attachRooms } from './rooms.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const CLIENT_DIR = path.resolve(HERE, '..', 'client');

// ---------------------------------------------------------- CORS (no cookies, so credentials: false)
const extra = (process.env.CLIENT_ORIGIN || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
export function originAllowed(origin) {
  if (!origin || origin === 'null') return true;   // same-origin, file://, curl, sandboxed iframes
  try {
    const u = new URL(origin);
    const h = u.hostname;
    if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.localhost')) return true;
    if (h.endsWith('.netlify.app') || h.endsWith('.itch.zone') || h.endsWith('.itch.io') || h.endsWith('.gamejolt.net') || h.endsWith('.gamejolt.com')) return true;
    return extra.includes(u.origin);
  } catch (e) { return false; }
}
const corsOrigin = (origin, cb) => cb(null, originAllowed(origin));

export async function startServer({ port = PORT, quiet = false } = {}) {
  const db = await openDb();
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(cors({ origin: corsOrigin, credentials: false, methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization'] }));
  app.use(express.json({ limit: '32kb' }));

  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: corsOrigin, credentials: false, methods: ['GET', 'POST'] },
    pingInterval: 10000, pingTimeout: 8000, maxHttpBufferSize: 64 * 1024,
  });
  const rooms = attachRooms(io, db);

  app.get('/api/health', (_req, res) => res.json({ ok: true, game: 'NO RUSH', db: db.kind, ...rooms.stats(), serverTs: Date.now() }));
  app.use('/api', authRouter(db));
  app.use('/api', friendsRouter(db, { notify: rooms.notify }));
  app.use('/api', (_req, res) => res.status(404).json({ error: 'NOT FOUND' }));
  app.use((err, _req, res, _next) => {
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'BAD JSON' });
    console.error('[http]', err);
    res.status(500).json({ error: 'SERVER ERROR' });
  });

  // the game itself (same origin -> no CORS at all when played from here)
  if (fs.existsSync(path.join(CLIENT_DIR, 'index.html'))) {
    app.use(express.static(CLIENT_DIR, { extensions: ['html'] }));
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => resolve());
  });
  const actual = server.address().port;
  if (!quiet) {
    console.log(`[no-rush] server on http://localhost:${actual}`);
    if (fs.existsSync(CLIENT_DIR)) console.log(`[no-rush] serving the game from ${CLIENT_DIR} -> open http://localhost:${actual}`);
  }
  const close = () => new Promise((resolve) => { rooms.stop(); io.close(() => resolve()); });
  return { app, io, server, port: actual, db, rooms, close };
}

// run directly: node server.js
const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct) {
  startServer().catch((e) => {
    if (e && e.code === 'EADDRINUSE') console.error(`[no-rush] port ${PORT} is already in use. Close the other server or run with PORT=3001.`);
    else console.error('[no-rush] failed to start:', e);
    process.exit(1);
  });
}
