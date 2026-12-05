// ============================================================
// NO RUSH :: rooms.js
// Socket.IO: rooms in RAM (max 8), public browser, quick join, private codes, host
// migration, friend invites, chat, 20 Hz player telemetry, net:ping clock sync, and the
// per-room server-authoritative TrafficSimulation on a fixed 50 ms tick.
// Socket auth: io(url, { auth: { token } }) with the JWT from /api/auth/* (no cookies).
// ============================================================
import { verifyToken, handleOf } from './auth.js';
import { TrafficSimulation, DENSITY_CAPS } from './trafficSim.js';
import { MOOD_NAMES, MAX_PLAYERS, setRoomLookup, socketOnline, socketOffline, setRoom, socketsOf } from './presence.js';

export const TICK_MS = 50;              // traffic sim + player broadcast: 20 Hz
const TRAFFIC_EVERY = [true, true, true, false];   // 3 of every 4 ticks -> 15 Hz traffic in room:snap
const STALE_MS = 3000;                  // a player with no telemetry for 3 s is not "driving"
const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CHAT_MS = 1500, CHAT_MAX = 120;

const num = (v, lo, hi, d = 0) => (Number.isFinite(+v) ? Math.max(lo, Math.min(hi, +v)) : d);
const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, n);
const CAR_IDS = ['apex86', 'bayside34', 'pearl100'];
const HEX = /^#[0-9a-fA-F]{6}$/;

// the look of a player's car (custom JDM builder on every client)
function cleanCar(c) {
  c = c && typeof c === 'object' ? c : {};
  return {
    carId: CAR_IDS.includes(c.carId) ? c.carId : 'apex86',
    paint: HEX.test(c.paint) ? c.paint : '#f2f0e8',
    wheel: HEX.test(c.wheel) ? c.wheel : '#c8ccd0',
    ride: Math.round(num(c.ride, -3, 3, 0)),
    plate: clean(c.plate, 26) || '品川 33 / な 86-86',
  };
}

export function attachRooms(io, db) {
  const rooms = new Map();
  setRoomLookup((code) => rooms.get(code) || null);

  const makeCode = () => {
    for (let i = 0; i < 200; i++) {
      const c = Array.from({ length: 4 }, () => CODE_ABC[Math.floor(Math.random() * CODE_ABC.length)]).join('');
      if (!rooms.has(c)) return c;
    }
    return 'X' + Date.now().toString(36).slice(-3).toUpperCase();
  };

  const playerView = (p) => ({ id: p.id, userId: p.userId, name: p.name, handle: p.handle, isGuest: p.isGuest, car: p.car, state: p.state });
  const roomView = (room, you) => ({
    code: room.code, name: room.name, isPublic: room.isPublic, hostId: room.hostId, mood: room.mood, moodName: MOOD_NAMES[room.mood],
    trafficDensity: room.trafficDensity, maxPlayers: MAX_PLAYERS, players: [...room.players.values()].map(playerView), you, serverTs: Date.now(),
  });
  const listView = (room) => ({ code: room.code, name: room.name, mood: room.mood, moodName: MOOD_NAMES[room.mood], trafficDensity: room.trafficDensity, playerCount: room.players.size, maxPlayers: MAX_PLAYERS });

  function createRoom({ isPublic, name, mood, trafficDensity }, hostId) {
    const code = makeCode();
    const pubCount = [...rooms.values()].filter((r) => r.isPublic).length;
    const room = {
      code, isPublic: !!isPublic,
      name: clean(name, 24).toUpperCase() || (isPublic ? `TOKYO CRUISE #${String(pubCount + 1).padStart(2, '0')}` : `PRIVATE ${code}`),
      hostId, mood: Math.round(num(mood, 0, MOOD_NAMES.length - 1, 0)),
      trafficDensity: Math.round(num(trafficDensity, 0, DENSITY_CAPS.length - 1, 2)),
      players: new Map(), tick: 0, created: Date.now(),
    };
    room.trafficSim = new TrafficSimulation({ density: room.trafficDensity });
    rooms.set(code, room);
    return room;
  }

  function leaveRoom(socket, why = 'left') {
    const code = socket.data.roomCode;
    if (!code) return;
    socket.data.roomCode = null;
    socket.leave(code);
    const room = rooms.get(code);
    setRoom(socket.data.user.id, null);
    if (!room) return;
    room.players.delete(socket.id);
    if (!room.players.size) {
      room.trafficSim = null;          // stop + drop the simulation with the room
      rooms.delete(code);
      return;
    }
    if (room.hostId === socket.id) {
      // host migration: the longest-standing remaining player takes over
      const next = [...room.players.values()].sort((a, b) => a.joinedAt - b.joinedAt)[0];
      room.hostId = next.id;
      io.to(code).emit('room:host', { hostId: room.hostId, name: next.name });
    }
    io.to(code).emit('player:left', { id: socket.id, hostId: room.hostId, why });
  }

  function joinRoom(socket, room, car) {
    if (socket.data.roomCode === room.code) return roomView(room, socket.id);
    leaveRoom(socket, 'switched');
    if (room.players.size >= MAX_PLAYERS) return null;
    const u = socket.data.user;
    const p = {
      id: socket.id, userId: u.id, name: u.username, handle: handleOf(u), isGuest: !!u.isGuest,
      car: cleanCar(car), state: null, stateAt: 0, joinedAt: Date.now(),
    };
    room.players.set(socket.id, p);
    socket.join(room.code);
    socket.data.roomCode = room.code;
    setRoom(u.id, room.code);
    socket.to(room.code).emit('player:joined', playerView(p));
    return roomView(room, socket.id);
  }

  // ---------------------------------------------------------- auth handshake
  io.use((socket, next) => {
    const token = (socket.handshake.auth && socket.handshake.auth.token) || null;
    const user = token && verifyToken(token);
    if (!user) return next(new Error('AUTH'));
    socket.data.user = user;
    next();
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    socketOnline(user.id, socket.id);
    socket.data.lastChat = 0;
    socket.emit('hello', { id: socket.id, user: { id: user.id, username: user.username, tag: user.tag, handle: handleOf(user), isGuest: user.isGuest }, serverTs: Date.now() });

    const reply = (ack, data) => { if (typeof ack === 'function') ack(data); };

    // clock sync: answered at once with the server clock
    socket.on('net:ping', (msg, ack) => {
      const out = { clientTs: msg && msg.clientTs, serverTs: Date.now() };
      if (typeof ack === 'function') ack(out); else socket.emit('net:pong', out);
    });

    socket.on('room:list', (_m, ack) => {
      reply(ack, { rooms: [...rooms.values()].filter((r) => r.isPublic && r.players.size < MAX_PLAYERS).map(listView).sort((a, b) => b.playerCount - a.playerCount) });
    });

    socket.on('room:create', (m = {}, ack) => {
      const room = createRoom(m, socket.id);
      const view = joinRoom(socket, room, m.car);
      reply(ack, view ? { ok: true, room: view } : { ok: false, error: 'COULD NOT CREATE ROOM' });
    });

    socket.on('room:join', (m = {}, ack) => {
      const room = rooms.get(clean(m.code, 8).toUpperCase());
      if (!room) return reply(ack, { ok: false, error: 'NO ROOM WITH THAT CODE' });
      if (room.players.size >= MAX_PLAYERS && socket.data.roomCode !== room.code) return reply(ack, { ok: false, error: 'ROOM IS FULL (8/8)' });
      const view = joinRoom(socket, room, m.car);
      reply(ack, view ? { ok: true, room: view } : { ok: false, error: 'ROOM IS FULL (8/8)' });
    });

    socket.on('room:quickJoin', (m = {}, ack) => {
      const open = [...rooms.values()].filter((r) => r.isPublic && r.players.size < MAX_PLAYERS).sort((a, b) => b.players.size - a.players.size);
      const room = open[0] || createRoom({ isPublic: true, mood: m.mood, trafficDensity: m.trafficDensity }, socket.id);
      const view = joinRoom(socket, room, m.car);
      reply(ack, view ? { ok: true, room: view, created: !open[0] } : { ok: false, error: 'COULD NOT JOIN' });
    });

    socket.on('room:leave', (_m, ack) => { leaveRoom(socket); reply(ack, { ok: true }); });

    socket.on('room:updateSettings', (m = {}, ack) => {
      const room = rooms.get(socket.data.roomCode);
      if (!room) return reply(ack, { ok: false, error: 'NOT IN A ROOM' });
      if (room.hostId !== socket.id) return reply(ack, { ok: false, error: 'ONLY THE HOST CAN CHANGE THAT' });
      if (m.mood !== undefined) room.mood = Math.round(num(m.mood, 0, MOOD_NAMES.length - 1, room.mood));
      if (m.trafficDensity !== undefined) { room.trafficDensity = Math.round(num(m.trafficDensity, 0, DENSITY_CAPS.length - 1, room.trafficDensity)); room.trafficSim.setDensity(room.trafficDensity); }
      io.to(room.code).emit('room:settings', { mood: room.mood, moodName: MOOD_NAMES[room.mood], trafficDensity: room.trafficDensity });
      reply(ack, { ok: true });
    });

    socket.on('friend:invite', async (m = {}, ack) => {
      try {
        const room = rooms.get(socket.data.roomCode);
        if (!room) return reply(ack, { ok: false, error: 'JOIN OR CREATE A ROOM FIRST' });
        if (user.isGuest) return reply(ack, { ok: false, error: 'GUEST :: REGISTER TO INVITE FRIENDS' });
        const f = await db.findFriendship(user.id, String(m.friendId || ''));
        if (!f || f.status !== 'accepted') return reply(ack, { ok: false, error: 'NOT FRIENDS' });
        const targets = socketsOf(String(m.friendId));
        if (!targets.length) return reply(ack, { ok: false, error: 'FRIEND IS OFFLINE' });
        for (const sid of targets) io.to(sid).emit('invite:received', { fromName: handleOf(user), roomCode: room.code, mood: room.mood, moodName: MOOD_NAMES[room.mood] });
        reply(ack, { ok: true });
      } catch (e) { console.error('[rooms] invite', e); reply(ack, { ok: false, error: 'SERVER ERROR' }); }
    });

    // 20 Hz telemetry (road space z/off/level + world x/rotY for the car pose)
    socket.on('player:state', (s) => {
      const room = rooms.get(socket.data.roomCode);
      const p = room && room.players.get(socket.id);
      if (!p || !s || typeof s !== 'object') return;
      p.state = {
        x: num(s.x, -1e7, 1e7), z: num(s.z, -1e9, 1e9), off: num(s.off, -30, 30), level: Math.round(num(s.level, 0, 2)),
        rotY: num(s.rotY, -1e4, 1e4), steer: num(s.steer, -1, 1), speed: num(s.speed, -40, 120),
        braking: !!s.braking, headlights: !!s.headlights, flashBeams: !!s.flashBeams,
        blinkLeft: !!s.blinkLeft, blinkRight: !!s.blinkRight, hazards: !!s.hazards, horn: !!s.horn, smoking: !!s.smoking,
        flow: num(s.flow, 1, 10, 1), len: num(s.len, 3, 6, 4.4), wid: num(s.wid, 1.4, 2.2, 1.7),
      };
      p.stateAt = Date.now();
      // a horn tap / flash between two room ticks must not be lost: latched until the next tick
      if (p.state.horn) p.hornLatch = true;
      if (p.state.flashBeams) p.flashLatch = true;
      if (s.carConfig) p.car = cleanCar(s.carConfig);
    });

    socket.on('player:config', (m = {}) => {
      const room = rooms.get(socket.data.roomCode);
      const p = room && room.players.get(socket.id);
      if (!p) return;
      p.car = cleanCar(m.car);
      socket.to(room.code).emit('player:config', { id: p.id, car: p.car });
    });

    socket.on('traffic:bump', (m = {}) => {
      const room = rooms.get(socket.data.roomCode);
      const p = room && room.players.get(socket.id);
      if (!p || !p.state || !room.trafficSim) return;
      room.trafficSim.bump({ id: p.id, ...p.state }, Math.floor(num(m.id, 0, 1e9)), num(m.side, -1, 1));
    });

    socket.on('room:chat', (m = {}) => {
      const room = rooms.get(socket.data.roomCode);
      if (!room) return;
      const now = Date.now();
      if (now - socket.data.lastChat < CHAT_MS) return socket.emit('room:chatRejected', { error: 'SLOW DOWN' });
      const text = clean(m.text, CHAT_MAX);
      if (!text) return;
      socket.data.lastChat = now;
      io.to(room.code).emit('room:chat', { from: socket.id, name: handleOf(user), text, t: now });
    });

    socket.on('disconnect', () => {
      leaveRoom(socket, 'disconnected');
      socketOffline(user.id, socket.id);
    });
  });

  // ---------------------------------------------------------- fixed 20 Hz room loop
  const loop = setInterval(() => {
    const now = Date.now();
    for (const room of rooms.values()) {
      room.tick++;
      const drivers = [];
      const players = [];
      for (const p of room.players.values()) {
        if (!p.state) continue;
        const live = now - p.stateAt < STALE_MS;
        const horn = p.state.horn || !!p.hornLatch, flash = p.state.flashBeams || !!p.flashLatch;
        p.hornLatch = false; p.flashLatch = false;
        if (live) drivers.push({ id: p.id, z: p.state.z, off: p.state.off, level: p.state.level, speed: p.state.speed, len: p.state.len, wid: p.state.wid, horn, flash });
        players.push({ id: p.id, ...p.state, horn, flashBeams: flash, live });
      }
      // the traffic only runs while somebody is actually driving in the room
      if (drivers.length && room.trafficSim) room.trafficSim.step(TICK_MS / 1000, drivers);
      // ONE volatile packet per socket per tick: { t, players[, cars] }. (Two volatile emits in
      // the same tick would drop the second one while the transport is still busy with the first.)
      // players every tick (20 Hz), traffic on 3 of 4 ticks (15 Hz), only the cars within
      // INTEREST m of that player.
      const withCars = drivers.length && room.trafficSim && TRAFFIC_EVERY[room.tick % 4];
      if (players.length || withCars) {
        for (const p of room.players.values()) {
          const msg = { t: now, players };
          if (withCars && p.state) msg.cars = room.trafficSim.snapshotFor(p.state.z);
          io.to(p.id).volatile.emit('room:snap', msg);
        }
      }
    }
  }, TICK_MS);

  return {
    rooms,
    stop: () => clearInterval(loop),
    notify: (userId, event, data) => { for (const sid of socketsOf(userId)) io.to(sid).emit(event, data); },
    stats: () => ({ rooms: rooms.size, players: [...rooms.values()].reduce((s, r) => s + r.players.size, 0) }),
  };
}
