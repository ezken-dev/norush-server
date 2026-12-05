# NO RUSH :: server (Milestone 2)

Node.js + Express + Socket.IO. Accounts, cloud garage, friends with presence, rooms (max 8),
chat, and **100% server-authoritative traffic**, one simulation per room. Pure-JS dependencies only
(bcryptjs, jsonwebtoken, pg, express, cors, socket.io), so `npm install` never compiles anything.

```
cd "C:\NO RUSH\server"
npm install
npm start          # http://localhost:3000 serves the game AND the API
npm test           # automated self-test (REST, CORS, sockets, identical traffic, horn replication)
```

Open **two tabs** at http://localhost:3000. Each tab is its own guest driver (guest identities are kept per tab).
Then pick ONLINE CRUISE > QUICK JOIN in both tabs. Or use PRIVATE PARTY > START CRUISE in tab 1 and ENTER CODE in tab 2.

The game also still runs from any static server (for example `node serve.mjs` on :8093). On localhost it finds the backend on port 3000 by itself. FREE CRUISE never needs the server.

## Environment

| var | default | |
|---|---|---|
| `PORT` | 3000 | |
| `JWT_SECRET` | random, saved to `data/.jwt_secret` | **set it in production** |
| `DATABASE_URL` | unset, so it uses `data/db.json` (atomic writes) | Postgres (Supabase / Render / Railway). Tables are created from `schema.sql` |
| `PGSSL` | on for remote hosts | `off` to disable |
| `CLIENT_ORIGIN` | | extra allowed origin(s), comma separated |
| `DB_FILE` | `data/db.json` | JSON store path |

CORS allows localhost / 127.0.0.1, `*.netlify.app`, `*.itch.zone` / `*.itch.io`, `*.gamejolt.net` / `.com` and `CLIENT_ORIGIN`, with `credentials: false`. Auth is a JWT in the `Authorization: Bearer` header only. There are no cookies, so it works inside itch.io / Game Jolt iframes.

Deploying the client elsewhere: set `PROD_SERVER_URL` in `client/js/config.js`, or add `?server=https://your-host` to the URL.

## REST

| | |
|---|---|
| `GET /api/health` | `{ok, db, rooms, players}` |
| `POST /api/auth/register` | `{username 3-16 [A-Za-z0-9_], password 6-72, garage?}` returns `{token, user{handle NAME#1234}, garage}` |
| `POST /api/auth/login` | `{username: "name" or "name#1234", password}` |
| `POST /api/auth/guest` | temporary `GUEST_####` (not stored) |
| `GET /api/auth/me` | `{user, garage}` |
| `PUT /api/garage` | `{carId, paint, wheelColor, rideHeight, plate, clutter, bestFlow, totalKm}` (registered only) |
| `GET /api/friends` | `{friends, incoming, outgoing}` with presence `OFFLINE / IN GARAGE / CRUISING :: <MOOD>`, `roomCode`, `canJoin` |
| `POST /api/friends/request` | `{handle}` (a reverse pending request is accepted at once) |
| `POST /api/friends/respond` | `{requestId, action: accept or decline}` |
| `DELETE /api/friends/:friendId` | |

## Socket.IO (`io(url, { auth: { token } })`)

| client to server | |
|---|---|
| `net:ping {clientTs}` | ack (or `net:pong`) `{clientTs, serverTs}` |
| `room:list` | public rooms |
| `room:create {isPublic, name?, mood, trafficDensity, car}` | 4-character code, starts a `TrafficSimulation` |
| `room:join {code, car}` / `room:quickJoin {car}` / `room:leave` | max 8. Quick join makes `TOKYO CRUISE #NN` when none is open |
| `room:updateSettings {mood?, trafficDensity?}` | host only |
| `friend:invite {friendId}` | the friend gets `invite:received {fromName, roomCode, mood}` |
| `player:state` | 20 Hz telemetry `{x, z, off, level, rotY, steer, speed, braking, headlights, flashBeams, blinkLeft, blinkRight, hazards, horn, smoking, flow}` |
| `player:config {car}` | repaint |
| `traffic:bump {id, side}` | validated: dz <= 12 m, doff <= 4.5 m, same level |
| `room:chat {text}` | 120 characters max, 1 per 1.5 s |

| server to client | |
|---|---|
| `room:snap {t, players, cars?}` | **one volatile packet per socket per 50 ms tick**: players at 20 Hz, traffic at 15 Hz (only cars within 280 m of that player) |
| `player:joined / player:left / player:config / room:host / room:settings / room:chat / room:chatRejected` | |
| `invite:received`, `friends:request`, `friends:changed`, `hello` | |

Traffic tuple: `[id, modelIdx, off, z, yaw, speed, flags]` in road space (z = continuous road distance, off = lateral offset, + is the driver's left). Flags: 1 brake, 2 blink L, 4 blink R, 8 honk, 16 flash, 32 oncoming, 64 our flyover deck, 128 oncoming deck. Caps: LOW 14 / MED 24 / HIGH 36, hard cap 45. Cars spawn in a window from -110 m to +260 m around the players and despawn past 300 m. A new car keeps 45 m from any player and 18 m from cars in its lane.

Why one packet: two volatile emits to the same socket in the same tick drop the second while the transport is still busy with the first.

## Files

`server.js` (express, CORS, static client, boot) · `rooms.js` (sockets, room loop) · `trafficSim.js` (the NPC AI, a port of client traffic.js for many players) · `roadMath.js` (road numbers copied from the client; the self-test checks they match) · `auth.js` · `friends.js` · `presence.js` · `db.js` + `schema.sql` · `test/selftest.mjs`
