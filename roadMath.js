// ============================================================
// NO RUSH :: roadMath.js (server)
// The road numbers the traffic AI needs, copied from client/js/config.js ROAD and the pure
// functions of client/js/road.js. The server must also deploy on its own (Render / Railway)
// without the client folder, so this is a copy, not an import. test/selftest.mjs compares it
// with the client config whenever the client folder is present, so the two can't drift.
//
// Coordinates are ROAD SPACE: z = continuous road distance (never wraps; only the flyover /
// tunnel profile repeats every LOOP metres), off = lateral offset from the centre line
// (+ = the driver's left / our side). Every client turns (z, off, level) into its exact world
// position with its own roadPoint(), so server traffic lines up with the client street exactly.
// ============================================================
export const ROAD = {
  laneWidth: 3.5,
  chunkLength: 40,
  cycleChunks: 128,
  laneOffsets: [9.0, 5.5, 2.0, -2.0, -5.5],
  ourLanes: [0, 1, 2],
  oncomingLanes: [3, 4],
  laneSpeedKmh: [[65, 95], [105, 130], [135, 160], [70, 110], [60, 95]],
  edgeL: 10.75,
  edgeR: -7.25,
  flyover: { c0: 72, c1: 127, up0: 2880, up1: 3080, down0: 4920, down1: 5120, h: 10,
    rampIn: 7.25, rampOut: 11.6, deckIn: 3.4, deckOut: 11.6, taper: 80, oIn: -3.75, oOut: -8.1 },
};
export const LOOP = ROAD.cycleChunks * ROAD.chunkLength;
const FLY = ROAD.flyover;
const mod = (n, m) => ((n % m) + m) % m;
const smooth01 = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
export const loopZ = (z) => mod(z, LOOP);

export function inFlyover(z) { const zz = mod(z, LOOP); return zz > FLY.up0 && zz < FLY.down1; }
export function deckInner(z) {
  const zz = mod(z, LOOP);
  if (zz <= FLY.up1 || zz >= FLY.down0) return FLY.rampIn;
  const t = Math.min((zz - FLY.up1) / FLY.taper, (FLY.down0 - zz) / FLY.taper, 1);
  return FLY.rampIn + (FLY.deckIn - FLY.rampIn) * smooth01(t);
}

// NPC fleet = client TRAFFIC_FLEET order (modelIdx indexes it). Sizes are close to the pack
// models (the client does the exact bumper checks with the real meshes).
export const FLEET = [
  { asset: 'car_sedan_red', w: 5, L: 4.5, W: 1.8 },
  { asset: 'car_sedan_blue', w: 5, L: 4.5, W: 1.8 },
  { asset: 'car_sedan_green', w: 5, L: 4.5, W: 1.8 },
  { asset: 'car_taxi', w: 6, L: 4.6, W: 1.8 },
  { asset: 'car_police', w: 1, L: 4.7, W: 1.85 },
  { asset: 'car_ambulance', w: 1, L: 5.6, W: 2.1, heavy: true },
  { asset: 'car_fire_truck', w: 1, L: 8.0, W: 2.5, heavy: true },
];
