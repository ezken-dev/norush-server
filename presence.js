// ============================================================
// NO RUSH :: presence.js
// Who is online right now and where (shared by rooms.js and friends.js).
// userId -> { sockets: Set<socketId>, roomCode, status }
// ============================================================
export const MOOD_NAMES = ['SHIBUYA NIGHT', 'HARAJUKU DUSK', 'OVERCAST MORNING', 'RAINY SHUTOKO', 'MIDNIGHT SNOW'];
export const MAX_PLAYERS = 8;

const online = new Map();
let roomLookup = () => null;   // set by rooms.js: code -> room

export function setRoomLookup(fn) { roomLookup = fn; }
export function socketOnline(userId, socketId) {
  const p = online.get(userId) || { sockets: new Set(), roomCode: null };
  p.sockets.add(socketId);
  online.set(userId, p);
}
export function socketOffline(userId, socketId) {
  const p = online.get(userId);
  if (!p) return;
  p.sockets.delete(socketId);
  if (!p.sockets.size) online.delete(userId);
}
export function setRoom(userId, code) { const p = online.get(userId); if (p) p.roomCode = code; }
export function socketsOf(userId) { const p = online.get(userId); return p ? [...p.sockets] : []; }
export function isOnline(userId) { return online.has(userId); }

// { status: 'OFFLINE' | 'IN GARAGE' | 'CRUISING :: SHIBUYA NIGHT', roomCode, canJoin }
export function presenceOf(userId) {
  const p = online.get(userId);
  if (!p) return { status: 'OFFLINE', roomCode: null, canJoin: false };
  const room = p.roomCode ? roomLookup(p.roomCode) : null;
  if (!room) return { status: 'IN GARAGE', roomCode: null, canJoin: false };
  return {
    status: 'CRUISING :: ' + (MOOD_NAMES[room.mood] || 'TOKYO'),
    roomCode: room.code,
    canJoin: room.players.size < MAX_PLAYERS,
  };
}
