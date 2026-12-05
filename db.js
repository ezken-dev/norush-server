// ============================================================
// NO RUSH :: db.js
// Zero-setup dual store.
//  - DATABASE_URL set (Supabase / Render / Railway Postgres): `pg`, tables auto-created
//    from schema.sql on startup.
//  - otherwise: an atomic local JSON file (data/db.json). Writes are serialised and go
//    to a temp file that is renamed over the real one, so a crash never leaves half a file.
// Both stores expose the same async API (below), so the routes never care which is live.
// ============================================================
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const newId = () => crypto.randomUUID();

// ------------------------------------------------------------ JSON store
class JsonStore {
  constructor(file) {
    this.kind = 'json';
    this.file = file;
    this.data = { users: [], garages: {}, friendships: [] };
    this.writing = Promise.resolve();
  }
  async init() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const d = JSON.parse(raw);
      this.data = { users: d.users || [], garages: d.garages || {}, friendships: d.friendships || [] };
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn('[db] could not read db.json, starting fresh:', e.message);
      await this.flush();
    }
  }
  flush() {
    const snapshot = JSON.stringify(this.data);
    this.writing = this.writing.then(() => new Promise((resolve) => {
      const tmp = this.file + '.tmp';
      fs.writeFile(tmp, snapshot, (err) => {
        if (err) { console.error('[db] write failed:', err.message); resolve(); return; }
        fs.rename(tmp, this.file, (err2) => { if (err2) console.error('[db] rename failed:', err2.message); resolve(); });
      });
    }));
    return this.writing;
  }
  async findUsersByName(lower) { return this.data.users.filter((u) => u.username_lower === lower); }
  async findUser(lower, tag) { return this.data.users.find((u) => u.username_lower === lower && u.tag === tag) || null; }
  async getUser(id) { return this.data.users.find((u) => u.id === id) || null; }
  async getUsers(ids) { const s = new Set(ids); return this.data.users.filter((u) => s.has(u.id)); }
  async createUser(u) { this.data.users.push(u); await this.flush(); return u; }
  async getGarage(userId) { return this.data.garages[userId] || null; }
  async setGarage(userId, data) { this.data.garages[userId] = data; await this.flush(); return data; }
  async friendshipsOf(userId) { return this.data.friendships.filter((f) => f.requester_id === userId || f.addressee_id === userId); }
  async findFriendship(a, b) { return this.data.friendships.find((f) => (f.requester_id === a && f.addressee_id === b) || (f.requester_id === b && f.addressee_id === a)) || null; }
  async getFriendship(id) { return this.data.friendships.find((f) => f.id === id) || null; }
  async createFriendship(f) { this.data.friendships.push(f); await this.flush(); return f; }
  async setFriendshipStatus(id, status) { const f = await this.getFriendship(id); if (f) { f.status = status; await this.flush(); } return f; }
  async deleteFriendship(id) { this.data.friendships = this.data.friendships.filter((f) => f.id !== id); await this.flush(); }
}

// ------------------------------------------------------------ Postgres store
class PgStore {
  constructor(url) { this.kind = 'postgres'; this.url = url; }
  async init() {
    const { default: pg } = await import('pg');
    const local = /localhost|127\.0\.0\.1/.test(this.url);
    this.pool = new pg.Pool({ connectionString: this.url, ssl: local || process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false }, max: 8 });
    const schema = fs.readFileSync(path.join(HERE, 'schema.sql'), 'utf8');
    await this.pool.query(schema);
  }
  async q(sql, args) { return (await this.pool.query(sql, args)).rows; }
  async findUsersByName(lower) { return this.q('SELECT * FROM users WHERE username_lower = $1', [lower]); }
  async findUser(lower, tag) { return (await this.q('SELECT * FROM users WHERE username_lower = $1 AND tag = $2', [lower, tag]))[0] || null; }
  async getUser(id) { return (await this.q('SELECT * FROM users WHERE id = $1', [id]))[0] || null; }
  async getUsers(ids) { return ids.length ? this.q('SELECT * FROM users WHERE id = ANY($1)', [ids]) : []; }
  async createUser(u) {
    await this.q('INSERT INTO users (id, username, username_lower, tag, pass_hash, created_at) VALUES ($1,$2,$3,$4,$5,$6)', [u.id, u.username, u.username_lower, u.tag, u.pass_hash, u.created_at]);
    return u;
  }
  async getGarage(userId) { const r = (await this.q('SELECT data FROM garages WHERE user_id = $1', [userId]))[0]; return r ? r.data : null; }
  async setGarage(userId, data) {
    await this.q('INSERT INTO garages (user_id, data, updated_at) VALUES ($1, $2, now()) ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()', [userId, data]);
    return data;
  }
  async friendshipsOf(userId) { return this.q('SELECT * FROM friendships WHERE requester_id = $1 OR addressee_id = $1', [userId]); }
  async findFriendship(a, b) { return (await this.q('SELECT * FROM friendships WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)', [a, b]))[0] || null; }
  async getFriendship(id) { return (await this.q('SELECT * FROM friendships WHERE id = $1', [id]))[0] || null; }
  async createFriendship(f) {
    await this.q('INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1,$2,$3,$4,$5)', [f.id, f.requester_id, f.addressee_id, f.status, f.created_at]);
    return f;
  }
  async setFriendshipStatus(id, status) { await this.q('UPDATE friendships SET status = $2 WHERE id = $1', [id, status]); return this.getFriendship(id); }
  async deleteFriendship(id) { await this.q('DELETE FROM friendships WHERE id = $1', [id]); }
}

export async function openDb() {
  const url = process.env.DATABASE_URL;
  const store = url ? new PgStore(url) : new JsonStore(process.env.DB_FILE || path.join(HERE, 'data', 'db.json'));
  await store.init();
  console.log(`[db] using ${store.kind}${store.kind === 'json' ? ' (' + store.file + ')' : ''}`);
  return store;
}
