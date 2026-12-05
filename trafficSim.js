// ============================================================
// NO RUSH :: trafficSim.js
// 100% server-authoritative traffic, one instance per room. A port of client/js/traffic.js
// (IDM following, signal 1 s before every lane change, yield to horn / flash, queue + flash +
// honk + overtake a slow player, hazard recovery after bumps, flyover levels) that reacts to
// EVERY human in the room at once, so everybody sees the same NPC do the same thing.
//
// Wire format, one 7-number tuple per car (road space, see roadMath.js):
//   [id, modelIdx, off, z, yaw, speed, flags]
//   off   = lateral road offset (m, + = our side)   z = continuous road distance (m)
//   yaw   = heading relative to the road (rad, lane-change steer)   speed = m/s along travel
//   flags = 1 braking | 2 blinkLeft | 4 blinkRight | 8 honking | 16 flashingBeams | 32 oncoming
//           | 64 on our flyover deck | 128 on the oncoming deck
// ============================================================
import { ROAD, FLEET, inFlyover, deckInner, loopZ } from './roadMath.js';

const FLY = ROAD.flyover;
const KMH = 1 / 3.6;
const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r1 = (v) => Math.round(v * 10) / 10, r2 = (v) => Math.round(v * 100) / 100, r3 = (v) => Math.round(v * 1000) / 1000;

export const DENSITY_CAPS = [0, 14, 24, 36];   // OFF / LOW / MED / HIGH (client TRAFFIC_DENSITY order)
export const HARD_CAP = 45;
export const BEHIND = 110, AHEAD = 260, DESPAWN = 300, INTEREST = 280;
const PLAYER_CLEAR = 45, LANE_CLEAR = 18;

export const F = { BRAKE: 1, BLINK_L: 2, BLINK_R: 4, HONK: 8, FLASH: 16, ONCOMING: 32, DECK1: 64, DECK2: 128 };

function pickModel() {
  const tot = FLEET.reduce((s, f) => s + f.w, 0);
  let r = Math.random() * tot;
  for (let i = 0; i < FLEET.length; i++) { r -= FLEET[i].w; if (r <= 0) return i; }
  return 0;
}

export class TrafficSimulation {
  constructor({ density = 2 } = {}) {
    this.cars = [];
    this.nextId = 1;
    this.time = 0;
    this.setDensity(density);
    this.prevInput = new Map();   // playerId -> { horn, flash } for rising edges
  }

  setDensity(idx) {
    this.densityIdx = clamp(idx | 0, 0, DENSITY_CAPS.length - 1);
    const cap = Math.min(HARD_CAP, DENSITY_CAPS[this.densityIdx]);
    this.want = { ours: Math.round(cap * 2 / 3), oncoming: cap - Math.round(cap * 2 / 3) };
  }

  laneCruise(lane, heavy) {
    const [a, b] = ROAD.laneSpeedKmh[lane];
    return rand(a, b) * KMH * (heavy ? 0.85 : 1);
  }

  // ---------------------------------------------------------- population
  // players: [{ id, z, off, level, speed, len, wid, horn, flash }]
  spawn(dir, players) {
    const anchor = players[Math.floor(Math.random() * players.length)];
    const lanes = dir > 0 ? ROAD.ourLanes : ROAD.oncomingLanes;
    for (let tries = 0; tries < 10; tries++) {
      const lane = lanes[Math.floor(Math.random() * lanes.length)];
      const behind = dir > 0 && Math.random() < 0.22;
      const z = behind ? anchor.z - rand(PLAYER_CLEAR, BEHIND) : anchor.z + rand(dir > 0 ? PLAYER_CLEAR : 80, AHEAD);
      const off = ROAD.laneOffsets[lane];
      if (players.some((p) => Math.abs(p.z - z) < PLAYER_CLEAR)) continue;
      if (this.cars.some((o) => Math.abs(o.z - z) < LANE_CLEAR && Math.abs(o.off - off) < 2.6)) continue;
      const modelIdx = pickModel(), m = FLEET[modelIdx];
      const c = {
        id: this.nextId++, modelIdx, dir, L: m.L, W: m.W, heavy: !!m.heavy,
        lane, off, targetOff: off, laneFrom: off, laneK: 1, z, prevOff: off, yaw: 0,
        speed: 0, cruise: 0, acc: 0,
        laneCd: rand(2, 5), signal: 0, signalT: 0, pendingLane: -1,
        braking: false, brakeFlash: 0, flashT: 0, hazardT: 0, honkT: 0, honkCd: 0,
        yieldReq: null, pressure: 0, pressureStage: 0,
        nudge: 0, wobble: 0, bumpT: 0, passGuard: 0, level: 0, inFly: false,
      };
      c.cruise = this.laneCruise(lane, c.heavy);
      c.speed = behind ? c.cruise * 1.05 : c.cruise;
      this.cars.push(c);
      this.setLevelFromLane(c);
      return c;
    }
    return null;
  }

  // lanes a car may use where it is (same rules as client traffic.js)
  lanesFor(c) {
    if (c.level === 1) return deckInner(c.z) < 4 ? [0, 1] : [0];
    if (c.level === 2) return [4];
    if (c.inFly) return c.dir > 0 ? [1, 2] : [3];
    return c.dir > 0 ? ROAD.ourLanes : ROAD.oncomingLanes;
  }
  fixLane(c) {
    const ok = this.lanesFor(c);
    if (ok.includes(c.lane) && (c.pendingLane < 0 || ok.includes(c.pendingLane))) return;
    let best = ok[0];
    for (const l of ok) if (Math.abs(ROAD.laneOffsets[l] - c.off) < Math.abs(ROAD.laneOffsets[best] - c.off)) best = l;
    c.pendingLane = -1;
    if (best === c.lane) return;
    c.laneFrom = c.off - c.nudge; c.lane = best; c.targetOff = ROAD.laneOffsets[best]; c.laneK = 0.25;
    c.signal = Math.sign(c.targetOff - c.off) * c.dir;
  }
  setLevelFromLane(c) {
    c.inFly = inFlyover(c.z);
    c.level = 0;
    if (!c.inFly) return;
    if (c.dir > 0) c.level = c.lane === 0 || (c.lane === 1 && deckInner(c.z) < 4 && Math.random() < 0.15) ? 1 : 0;
    else c.level = c.lane === 4 ? 2 : 0;
    this.fixLane(c);
    c.off = c.targetOff; c.laneK = 1; c.signal = 0;
  }

  laneFree(c, lane, players) {
    const off = ROAD.laneOffsets[lane];
    for (const o of this.cars) {
      if (o === c || o.dir !== c.dir || o.level !== c.level) continue;
      if (Math.abs(o.targetOff - off) > 2.6 && Math.abs(o.off - off) > 2.6) continue;
      const ds = (o.z - c.z) * c.dir;
      if (ds > -14 && ds < 28) return false;
    }
    for (const p of players) {
      if ((p.level || 0) !== c.level || Math.abs(p.off - off) >= 2.6) continue;
      const ds = (p.z - c.z) * c.dir;
      if (ds > -18 && ds < 26) return false;
    }
    return true;
  }

  startLaneChange(c, lane) {
    if (c.pendingLane >= 0 || lane === c.lane) return false;
    c.pendingLane = lane;
    c.signal = Math.sign(ROAD.laneOffsets[lane] - c.off) * c.dir;   // +1 = blinker on the car's left
    c.signalT = 1.0;
    return true;
  }

  honk(c, dur = 0.6) {
    if (c.honkCd > 0) return;
    c.honkCd = 2.5; c.honkT = dur;
  }

  // a player honked or flashed: NPCs up to 45 m ahead in that player's lane react
  playerSignal(p) {
    for (const c of this.cars) {
      if (c.dir < 0 || c.bumpT > 0 || c.level !== (p.level || 0) || c.yieldReq) continue;
      const ds = c.z - p.z;
      if (ds < 0 || ds > 45 + c.L / 2) continue;
      if (Math.abs(c.off - p.off) > 2.2) continue;
      const stubborn = Math.random() < 0.15;
      c.yieldReq = { t: stubborn ? rand(2.2, 3.2) : rand(0.15, 0.45), stubborn, tries: 0, from: p.id, off: p.off };
      if (stubborn) { if (Math.random() < 0.5) c.brakeFlash = 1.3; else this.honk(c, 0.45); }
    }
  }

  // a client reported touching an NPC: validated by distance, then the NPC is knocked aside,
  // hazards on, startled honk (everybody sees it)
  bump(p, carId, side) {
    const c = this.cars.find((o) => o.id === carId);
    if (!c || !p) return false;
    if (Math.abs(c.z - p.z) > 12 || Math.abs(c.off - p.off) > 4.5 || c.level !== (p.level || 0) || c.bumpT > 1.5) return false;
    const s = Math.sign(side) || Math.sign(p.off - c.off) || 1;
    c.wobble += -s * 0.7;
    c.bumpT = 3.0; c.hazardT = 5.0;
    c.honkCd = 0; this.honk(c, 0.5);
    const dz = c.z - p.z;
    if (c.dir > 0) c.speed = clamp(dz > 0 ? Math.max(c.speed, p.speed * 0.85) : c.speed * 0.6, 0, c.cruise * 1.1);
    else c.speed *= 0.4;
    c.yieldReq = null; c.pendingLane = -1; c.signal = 0;
    return true;
  }

  // ---------------------------------------------------------- one fixed 50 ms tick
  step(dt, players) {
    this.time += dt;
    if (!players.length) return;

    // rising edges of horn / high-beam flash -> yield requests
    for (const p of players) {
      const prev = this.prevInput.get(p.id) || { horn: false, flash: false };
      if ((p.horn && !prev.horn) || (p.flash && !prev.flash)) this.playerSignal(p);
      this.prevInput.set(p.id, { horn: !!p.horn, flash: !!p.flash });
    }
    for (const id of [...this.prevInput.keys()]) if (!players.some((p) => p.id === id)) this.prevInput.delete(id);

    // despawn outside every player's window, top up the population (2 per tick max)
    const minZ = Math.min(...players.map((p) => p.z)), maxZ = Math.max(...players.map((p) => p.z));
    this.cars = this.cars.filter((c) => {
      const near = players.some((p) => Math.abs(c.z - p.z) <= DESPAWN);
      return near && c.z > minZ - BEHIND - 20 && c.z < maxZ + DESPAWN;
    });
    let ours = 0; for (const c of this.cars) if (c.dir > 0) ours++;
    let onc = this.cars.length - ours;
    for (let k = 0; k < 2; k++) {
      if (ours < this.want.ours && this.spawn(1, players)) ours++;
      if (onc < this.want.oncoming && this.spawn(-1, players)) onc++;
    }
    while (this.cars.length > HARD_CAP) this.cars.pop();

    for (const c of this.cars) this.stepCar(c, dt, players);
  }

  stepCar(c, dt, players) {
    const dir = c.dir;
    c.honkCd = Math.max(0, c.honkCd - dt);
    c.honkT = Math.max(0, c.honkT - dt);
    c.flashT = Math.max(0, c.flashT - dt);
    c.brakeFlash = Math.max(0, c.brakeFlash - dt);
    c.hazardT = Math.max(0, c.hazardT - dt);
    c.bumpT = Math.max(0, c.bumpT - dt);
    c.passGuard = Math.max(0, c.passGuard - dt);

    // ---- leader in my lane (NPC or any player on my level)
    let gap = Infinity, leadV = c.cruise, leader = null;
    for (const o of this.cars) {
      if (o === c || o.dir !== dir || o.level !== c.level) continue;
      if (Math.abs(o.off - c.off) > 2.3 && Math.abs(o.targetOff - c.off) > 2.0) continue;
      const ds = (o.z - c.z) * dir;
      if (ds > 0) { const g = ds - (o.L + c.L) / 2; if (g < gap) { gap = g; leadV = o.speed; leader = null; } }
    }
    let headOnPlayer = null;
    for (const p of players) {
      if ((p.level || 0) !== c.level) continue;
      const pds = (p.z - c.z) * dir;
      const overlap = Math.abs(p.off - c.off) < (p.wid + c.W) / 2 + 0.5;
      if (pds > 0 && overlap) {
        const g = pds - (p.len + c.L) / 2;
        if (g < gap) { gap = g; leadV = p.speed * dir; leader = p; }
        if (dir < 0 && pds < 90) headOnPlayer = p;
      }
    }

    // ---- IDM
    const v0 = c.bumpT > 0 ? c.cruise * 0.6 : c.cruise;
    const aMax = c.heavy ? 1.6 : 2.4, bComf = 4.0, T = 1.3, s0 = 4.5;
    const dv = c.speed - leadV;
    const sStar = s0 + Math.max(0, c.speed * T + (c.speed * dv) / (2 * Math.sqrt(aMax * bComf)));
    let a = aMax * (1 - Math.pow(c.speed / Math.max(v0, 1), 4));
    if (gap < 400) a -= aMax * Math.pow(sStar / Math.max(gap, 0.5), 2);
    a = clamp(a, -9, aMax);
    c.acc = a;
    c.speed = Math.max(0, c.speed + a * dt);
    c.braking = a < -1.2 || c.speed < 0.3;

    // ---- reacting to players
    if (dir > 0) {
      const pressing = leader && gap < 32 && leader.speed < c.cruise - 4;
      if (pressing) {
        c.pressure += dt;
        if (c.pressure > 1.4 && c.pressureStage === 0) { c.pressureStage = 1; c.flashT = 0.6; }
        if (c.pressure > 2.8 && c.pressureStage === 1) { c.pressureStage = 2; this.honk(c); }
        if (c.pressure > 3.4 && c.pressureStage === 2 && c.pendingLane < 0 && c.laneK >= 1) {
          const opts = this.lanesFor(c).filter((l) => Math.abs(l - c.lane) === 1).sort(() => Math.random() - 0.5);
          for (const l of opts) if (this.laneFree(c, l, players)) { this.startLaneChange(c, l); c.passGuard = 6; break; }
        }
      } else if (!leader) {
        c.pressure = Math.max(0, c.pressure - dt * 2);
        if (c.pressure === 0) c.pressureStage = 0;
      }
      if (c.yieldReq) {
        const Y = c.yieldReq;
        Y.t -= dt;
        if (Y.t <= 0 && c.pendingLane < 0 && c.laneK >= 1) {
          const req = players.find((p) => p.id === Y.from);
          const pl = req ? req.off : Y.off;
          const opts = this.lanesFor(c).filter((l) => Math.abs(l - c.lane) === 1 && Math.abs(ROAD.laneOffsets[l] - pl) > 2).sort((x, y) => x - y);
          let moved = false;
          for (const l of opts) if (this.laneFree(c, l, players)) { moved = this.startLaneChange(c, l); break; }
          if (moved) { c.yieldReq = null; c.passGuard = 8; c.cruise = this.laneCruise(c.pendingLane, c.heavy); }
          else if (++Y.tries > 8) c.yieldReq = null;
          else Y.t = 0.5;
        }
      }
    } else if (headOnPlayer) {
      if (c.flashT <= 0) c.flashT = 0.9;
      this.honk(c);
      c.nudge += (-1.6 - c.nudge) * Math.min(1, dt * 2.5);
    }

    // ---- discretionary lane changes
    c.laneCd -= dt;
    const heldUp = gap < 40 && leadV < c.cruise - 2.5 && !leader;
    if (heldUp && c.laneCd <= 0 && c.pendingLane < 0 && c.laneK >= 1 && c.bumpT <= 0) {
      c.laneCd = rand(3, 6);
      const opts = this.lanesFor(c).filter((l) => Math.abs(l - c.lane) === 1).sort(() => Math.random() - 0.5);
      for (const l of opts) if (this.laneFree(c, l, players)) { this.startLaneChange(c, l); break; }
    }
    if (c.level === 1 && c.lane === 1 && c.pendingLane < 0 && c.laneK >= 1 && loopZ(c.z) > FLY.down0 - 260 && this.laneFree(c, 0, players)) this.startLaneChange(c, 0);
    if (dir > 0 && c.passGuard <= 0 && c.laneCd <= 0 && !heldUp && c.pendingLane < 0 && c.laneK >= 1 && Math.random() < dt * 0.05) {
      c.laneCd = rand(6, 12);
      const l = c.lane - 1;
      if (l >= 0 && this.lanesFor(c).includes(l) && this.laneFree(c, l, players)) this.startLaneChange(c, l);
    }

    // ---- signal 1 s, then move (re-checked)
    if (c.pendingLane >= 0) {
      c.signalT -= dt;
      if (c.signalT <= 0) {
        if (this.lanesFor(c).includes(c.pendingLane) && this.laneFree(c, c.pendingLane, players)) {
          c.laneFrom = c.off - c.nudge;
          c.lane = c.pendingLane;
          c.targetOff = ROAD.laneOffsets[c.lane];
          c.laneK = 0;
          if (dir > 0 && c.passGuard <= 0) c.cruise = this.laneCruise(c.lane, c.heavy);
        } else c.signal = 0;
        c.pendingLane = -1;
      }
    }
    let baseOff = c.targetOff;
    if (c.laneK < 1) {
      c.laneK = Math.min(1, c.laneK + dt / 2.4);
      const k = c.laneK * c.laneK * (3 - 2 * c.laneK);
      baseOff = c.laneFrom + (c.targetOff - c.laneFrom) * k;
      if (c.laneK >= 1) c.signal = 0;
    }

    // ---- nudge away from a swerving player alongside, wobble after bumps
    let pushed = false;
    for (const p of players) {
      if ((p.level || 0) !== c.level) continue;
      const widSum = (c.W + p.wid) / 2, lenSum = (c.L + p.len) / 2;
      const doffSigned = baseOff + c.nudge - p.off;
      if (Math.abs(p.z - c.z) < lenSum + 4 && Math.abs(doffSigned) < widSum + 1.0) {
        const push = Math.sign(doffSigned || 1) * (widSum + 1.0 - Math.abs(doffSigned));
        c.nudge += clamp(push, -0.9, 0.9) * Math.min(1, dt * 3);
        pushed = true;
      }
    }
    if (!pushed && (dir > 0 || !headOnPlayer)) c.nudge *= Math.max(0, 1 - dt * 1.5);
    c.nudge = clamp(c.nudge, -1.8, 1.8);
    c.wobble *= Math.max(0, 1 - dt * 2.2);
    c.prevOff = c.off;
    c.off = baseOff + c.nudge + c.wobble;
    c.z += c.speed * dir * dt;
    const lat = (c.off - c.prevOff) / Math.max(dt, 1e-4);
    c.yaw = Math.atan2(lat * dir, Math.max(c.speed, 2)) * 0.9;

    // ---- level at the gore
    const inF = inFlyover(c.z);
    if (inF !== c.inFly) {
      c.inFly = inF;
      c.level = !inF ? 0 : dir > 0 ? (c.off > FLY.rampIn ? 1 : 0) : (c.off < FLY.oIn ? 2 : 0);
    }
    if (c.laneK >= 1 || c.inFly) this.fixLane(c);
  }

  flagsOf(c) {
    const hazard = c.hazardT > 0;
    let f = 0;
    if (c.braking || (c.brakeFlash > 0 && (c.brakeFlash % 0.4) < 0.22)) f |= F.BRAKE;
    if (c.signal > 0 || hazard) f |= F.BLINK_L;
    if (c.signal < 0 || hazard) f |= F.BLINK_R;
    if (c.honkT > 0) f |= F.HONK;
    if (c.flashT > 0) f |= F.FLASH;
    if (c.dir < 0) f |= F.ONCOMING;
    if (c.level === 1) f |= F.DECK1;
    if (c.level === 2) f |= F.DECK2;
    return f;
  }
  tuple(c) { return [c.id, c.modelIdx, r2(c.off), r2(c.z), r3(c.yaw), r1(c.speed), this.flagsOf(c)]; }

  // spatial interest: only the cars within INTEREST m of this player
  snapshotFor(z) {
    const out = [];
    for (const c of this.cars) if (Math.abs(c.z - z) <= INTEREST) out.push(this.tuple(c));
    return out;
  }
}
