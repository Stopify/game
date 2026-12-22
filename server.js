const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

// ── Game Constants ───────────────────────────────────────────────────────────
const ARENA_SIZE = 3400;
const PLAYERS_PER_ROUND = 12;
const TICK_HZ = 60;
const TICK_DT = 1 / TICK_HZ;
const BROADCAST_EVERY = 2; // 30 Hz snapshot broadcasts

// Movement & Boost Tuning
const NORMAL_SPEED = 200;       // units/sec
const BOOST_SPEED = 320;        // units/sec
const BOOST_DURATION = 0.65;    // sec
const BOOST_COOLDOWN = 2.5;     // sec
const BOOST_ACCEL_TIME = 0.15;  // sec
const TURN_RATE_NORMAL = 4.2;   // rad/sec (tight, responsive)
const TURN_RATE_BOOST = 2.05;   // rad/sec (wider turns during boost)

// Collision Geometry
const HEAD_RADIUS = 7;
const TRAIL_RADIUS = 4.5;
const COLLISION_DIST = HEAD_RADIUS + TRAIL_RADIUS; // 11.5 units
const COLLISION_DIST_SQ = COLLISION_DIST * COLLISION_DIST;
const TRAIL_VERTEX_STEP = 12;   // units between committed polyline vertices
const OWN_SEG_SKIP = 3;         // skip last 3 committed segments of own trail
const GRID_CELL = 80;

// Round Timing
const COUNTDOWN_SEC = 3.0;
const ROUND_OVER_SEC = 4.5;
const MAX_ROUND_SEC = 210;      // 3.5 min safety cap

const NEON_COLORS = [
  '#00ff88', // Neon Mint
  '#00e5ff', // TRON Cyan
  '#ff3366', // Crimson Pulse
  '#ffd166', // Solar Gold
  '#b388ff', // Electric Violet
  '#ff6b35', // Plasma Orange
  '#ff4dff', // Hyper Magenta
  '#4dff4d', // Laser Lime
  '#38bdf8', // Sky Arc
  '#fb7185', // Coral Neon
  '#facc15', // Volt Yellow
  '#2dd4bf'  // Teal Surge
];

const BOT_NAMES = [
  'Vortex', 'Kairo', 'Zephyr', 'Nova', 'Apex', 'Cipher',
  'Pulse', 'Echo', 'Drift', 'Razor', 'Vector', 'Flux',
  'Orion', 'Neon', 'Blitz', 'Ghost', 'Viper', 'Astra'
];

// ── Math & Geometry Helpers ──────────────────────────────────────────────────
function normalizeAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

// Exact squared distance between two line segments AB and CD
function distSqSegToSeg(ax, ay, bx, by, cx, cy, dx, dy) {
  const ux = bx - ax, uy = by - ay;
  const vx = dx - cx, vy = dy - cy;
  const wx = ax - cx, wy = ay - cy;

  const a = ux * ux + uy * uy;
  const b = ux * vx + uy * vy;
  const c = vx * vx + vy * vy;
  const d = ux * wx + uy * wy;
  const e = vx * wx + vy * wy;
  const D = a * c - b * b;

  let sc, sN, sD = D;
  let tc, tN, tD = D;
  const EPS = 1e-8;

  if (D < EPS) {
    sN = 0.0;
    sD = 1.0;
    tN = e;
    tD = c;
  } else {
    sN = (b * e - c * d);
    tN = (a * e - b * d);
    if (sN < 0.0) {
      sN = 0.0;
      tN = e;
      tD = c;
    } else if (sN > sD) {
      sN = sD;
      tN = e + b;
      tD = c;
    }
  }

  if (tN < 0.0) {
    tN = 0.0;
    if (-d < 0.0) {
      sN = 0.0;
    } else if (-d > a) {
      sN = sD;
    } else {
      sN = -d;
      sD = a;
    }
  } else if (tN > tD) {
    tN = tD;
    if ((-d + b) < 0.0) {
      sN = 0.0;
    } else if ((-d + b) > a) {
      sN = sD;
    } else {
      sN = (-d + b);
      sD = a;
    }
  }

  sc = Math.abs(sN) < EPS ? 0.0 : sN / sD;
  tc = Math.abs(tN) < EPS ? 0.0 : tN / tD;

  const dPx = wx + sc * ux - tc * vx;
  const dPy = wy + sc * uy - tc * vy;
  return dPx * dPx + dPy * dPy;
}

// ── Spatial Hash Grid for Trail Segments ─────────────────────────────────────
class SpatialGrid {
  constructor(cellSize) {
    this.cellSize = cellSize;
    this.cells = new Map();
  }

  clear() {
    this.cells.clear();
  }

  _key(cx, cy) {
    return (cx + 1024) * 4096 + (cy + 1024);
  }

  insertSegment(seg) {
    const pad = COLLISION_DIST + 2;
    const minX = Math.floor((Math.min(seg.ax, seg.bx) - pad) / this.cellSize);
    const maxX = Math.floor((Math.max(seg.ax, seg.bx) + pad) / this.cellSize);
    const minY = Math.floor((Math.min(seg.ay, seg.by) - pad) / this.cellSize);
    const maxY = Math.floor((Math.max(seg.ay, seg.by) + pad) / this.cellSize);

    for (let cy = minY; cy <= maxY; cy++) {
      for (let cx = minX; cx <= maxX; cx++) {
        const k = this._key(cx, cy);
        let bucket = this.cells.get(k);
        if (!bucket) {
          bucket = [];
          this.cells.set(k, bucket);
        }
        bucket.push(seg);
      }
    }
  }

  queryAABB(minX, minY, maxX, maxY) {
    const cMinX = Math.floor(minX / this.cellSize);
    const cMaxX = Math.floor(maxX / this.cellSize);
    const cMinY = Math.floor(minY / this.cellSize);
    const cMaxY = Math.floor(maxY / this.cellSize);

    const seen = new Set();
    const out = [];
    for (let cy = cMinY; cy <= cMaxY; cy++) {
      for (let cx = cMinX; cx <= cMaxX; cx++) {
        const bucket = this.cells.get(this._key(cx, cy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const s = bucket[i];
          if (!seen.has(s)) {
            seen.add(s);
            out.push(s);
          }
        }
      }
    }
    return out;
  }
}

// ── Room & Match Simulation ──────────────────────────────────────────────────
const rooms = {};

function roomSize(roomCode) {
  const s = io.sockets.adapter.rooms.get(roomCode);
  return s ? s.size : 0;
}

function createRoom(roomCode) {
  const room = {
    code: roomCode,
    phase: 'countdown', // 'countdown' | 'playing' | 'roundOver'
    phaseTimer: COUNTDOWN_SEC,
    roundNumber: 1,
    roundTime: 0,
    tickCount: 0,
    players: [],        // 12 active entities for current round
    pendingHumans: new Map(), // socketId -> { id, name, color }
    grid: new SpatialGrid(GRID_CELL),
    pendingSegs: [],    // newly committed vertices to broadcast
    winner: null,
    interval: null
  };

  startNewRound(room);
  room.interval = setInterval(() => tickRoom(room), 1000 / TICK_HZ);
  rooms[roomCode] = room;
  return room;
}

function ensureRoom(roomCode) {
  return rooms[roomCode] || createRoom(roomCode);
}

function pickColor(usedColors, preferred) {
  if (preferred && NEON_COLORS.includes(preferred) && !usedColors.has(preferred)) {
    return preferred;
  }
  for (const c of NEON_COLORS) {
    if (!usedColors.has(c)) return c;
  }
  return NEON_COLORS[usedColors.size % NEON_COLORS.length];
}

function createEntity({ id, name, color, isBot, spawnX, spawnY, angle, index }) {
  return {
    id,
    index,
    name,
    color,
    isBot,
    x: spawnX,
    y: spawnY,
    prevX: spawnX,
    prevY: spawnY,
    angle,
    targetAngle: angle,
    speed: NORMAL_SPEED,
    boosting: false,
    boostTimer: 0,
    boostCooldown: 0,
    boostPressed: false,
    alive: true,
    survivalTime: 0,
    kills: 0,
    deathReason: null,
    killedBy: null,
    trail: [{ x: spawnX, y: spawnY }],
    segCount: 0,
    // Bot AI state
    aiAggro: 0.3 + Math.random() * 0.7,
    aiWanderPhase: Math.random() * Math.PI * 2,
    aiThinkTimer: 0
  };
}

function startNewRound(room) {
  room.phase = 'countdown';
  room.phaseTimer = COUNTDOWN_SEC;
  room.roundTime = 0;
  room.winner = null;
  room.grid.clear();
  room.pendingSegs = [];
  room.players = [];

  // Gather human players from pendingHumans + connected sockets in room
  const humans = Array.from(room.pendingHumans.values());
  const usedColors = new Set();
  const usedBotNames = new Set();

  // Shuffle spawn slots around a wide ring
  const slots = Array.from({ length: PLAYERS_PER_ROUND }, (_, i) => i);
  for (let i = slots.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [slots[i], slots[j]] = [slots[j], slots[i]];
  }

  const cx = ARENA_SIZE / 2;
  const cy = ARENA_SIZE / 2;
  const spawnRadius = ARENA_SIZE * 0.35;

  const roster = [];
  for (let i = 0; i < Math.min(humans.length, PLAYERS_PER_ROUND); i++) {
    const h = humans[i];
    const color = pickColor(usedColors, h.color);
    usedColors.add(color);
    roster.push({ id: h.id, name: h.name, color, isBot: false });
  }

  let botIdx = 1;
  while (roster.length < PLAYERS_PER_ROUND) {
    const color = pickColor(usedColors);
    usedColors.add(color);
    let bName = BOT_NAMES[(botIdx - 1) % BOT_NAMES.length];
    if (usedBotNames.has(bName)) bName = `${bName}${botIdx}`;
    usedBotNames.add(bName);
    roster.push({ id: `bot-${botIdx}`, name: bName, color, isBot: true });
    botIdx++;
  }

  for (let i = 0; i < roster.length; i++) {
    const slot = slots[i];
    const ringAngle = (slot / PLAYERS_PER_ROUND) * Math.PI * 2;
    const spawnX = cx + Math.cos(ringAngle) * spawnRadius;
    const spawnY = cy + Math.sin(ringAngle) * spawnRadius;
    // Face inward toward arena center with a slight natural offset
    const inwardAngle = normalizeAngle(ringAngle + Math.PI + (Math.random() - 0.5) * 0.35);

    room.players.push(createEntity({
      ...roster[i],
      index: i,
      spawnX,
      spawnY,
      angle: inwardAngle
    }));
  }

  broadcastRoundInit(room);
}

function buildRoundInitPayload(room) {
  return {
    arenaSize: ARENA_SIZE,
    phase: room.phase,
    phaseTimer: room.phaseTimer,
    roundNumber: room.roundNumber,
    roundTime: room.roundTime,
    trailRadius: TRAIL_RADIUS,
    headRadius: HEAD_RADIUS,
    players: room.players.map(p => ({
      id: p.id,
      index: p.index,
      name: p.name,
      color: p.color,
      isBot: p.isBot,
      x: Math.round(p.x * 10) / 10,
      y: Math.round(p.y * 10) / 10,
      angle: Math.round(p.angle * 1000) / 1000,
      speed: p.speed,
      alive: p.alive,
      survivalTime: p.survivalTime,
      boostTimer: p.boostTimer,
      boostCooldown: p.boostCooldown,
      trail: p.trail.map(pt => [Math.round(pt.x * 10) / 10, Math.round(pt.y * 10) / 10])
    }))
  };
}

function broadcastRoundInit(room) {
  io.to(room.code).emit('roundInit', buildRoundInitPayload(room));
}

// ── Bot AI ───────────────────────────────────────────────────────────────────
function updateBotAI(room, bot, dt) {
  bot.aiThinkTimer -= dt;
  bot.aiWanderPhase += dt * 1.4;

  // Cast feeler rays to evaluate open distance in 7 directions
  const rayAngles = [0, -0.36, 0.36, -0.78, 0.78, -1.3, 1.3];
  const maxCheck = bot.boosting ? 320 : 250;
  const stepSize = 22;

  let bestScore = -Infinity;
  let bestOffset = 0;
  let forwardDist = maxCheck;

  for (let r = 0; r < rayAngles.length; r++) {
    const offset = rayAngles[r];
    const ang = bot.angle + offset;
    const cos = Math.cos(ang);
    const sin = Math.sin(ang);

    let clearDist = maxCheck;
    for (let d = stepSize; d <= maxCheck; d += stepSize) {
      const px = bot.x + cos * d;
      const py = bot.y + sin * d;

      // Wall check with margin
      if (px < 26 || px > ARENA_SIZE - 26 || py < 26 || py > ARENA_SIZE - 26) {
        clearDist = d;
        break;
      }

      // Spatial grid check
      const nearby = room.grid.queryAABB(px - 18, py - 18, px + 18, py + 18);
      let hit = false;
      for (let i = 0; i < nearby.length; i++) {
        const seg = nearby[i];
        if (seg.ownerIndex === bot.index && seg.segIdx >= bot.segCount - OWN_SEG_SKIP) {
          continue;
        }
        const dSq = distSqSegToSeg(px, py, px, py, seg.ax, seg.ay, seg.bx, seg.by);
        if (dSq < (COLLISION_DIST + 12) * (COLLISION_DIST + 12)) {
          hit = true;
          break;
        }
      }
      if (hit) {
        clearDist = d;
        break;
      }
    }

    if (r === 0) forwardDist = clearDist;

    // Slight preference for staying straight when safe + gentle organic weave
    const straightBonus = offset === 0 ? 18 : -Math.abs(offset) * 14;
    const centerBias =
      ((ARENA_SIZE / 2 - bot.x) * cos + (ARENA_SIZE / 2 - bot.y) * sin) * 0.004;
    const score = clearDist + straightBonus + centerBias;

    if (score > bestScore) {
      bestScore = score;
      bestOffset = offset;
    }
  }

  // If plenty of open space ahead, weave slightly for organic movement
  if (forwardDist >= maxCheck && Math.abs(bestOffset) < 0.1) {
    bot.targetAngle = normalizeAngle(bot.angle + Math.sin(bot.aiWanderPhase) * 0.25);
  } else {
    bot.targetAngle = normalizeAngle(bot.angle + bestOffset);
  }

  // Smart boost usage:
  // 1) Escape if close danger ahead and a clear side path exists
  // 2) Occasional aggressive intercept when open space is ahead
  bot.boostPressed = false;
  if (bot.boostCooldown <= 0 && !bot.boosting) {
    if (forwardDist < 95 && bestScore > 160) {
      bot.boostPressed = true;
    } else if (forwardDist >= maxCheck && Math.random() < 0.006 * bot.aiAggro) {
      // Check if an opponent is nearby in front/side
      for (let i = 0; i < room.players.length; i++) {
        const other = room.players[i];
        if (!other.alive || other.index === bot.index) continue;
        const dx = other.x - bot.x;
        const dy = other.y - bot.y;
        const distSq = dx * dx + dy * dy;
        if (distSq < 260 * 260 && distSq > 80 * 80) {
          bot.boostPressed = true;
          break;
        }
      }
    }
  }
}

// ── Physics & Authoritative Collision ────────────────────────────────────────
function updatePlayerMovement(p, dt) {
  // Handle boost activation & timers
  if (p.boostCooldown > 0) {
    p.boostCooldown = Math.max(0, p.boostCooldown - dt);
  }
  if (p.boostPressed && !p.boosting && p.boostCooldown <= 0) {
    p.boosting = true;
    p.boostTimer = BOOST_DURATION;
    p.boostCooldown = BOOST_COOLDOWN;
  }
  p.boostPressed = false;

  if (p.boosting) {
    p.boostTimer -= dt;
    if (p.boostTimer <= 0) {
      p.boosting = false;
      p.boostTimer = 0;
    }
  }

  // Smoothly accelerate / decelerate over BOOST_ACCEL_TIME (0.15s)
  const targetSpeed = p.boosting ? BOOST_SPEED : NORMAL_SPEED;
  const accelRate = (BOOST_SPEED - NORMAL_SPEED) / BOOST_ACCEL_TIME;
  if (p.speed < targetSpeed) {
    p.speed = Math.min(targetSpeed, p.speed + accelRate * dt);
  } else if (p.speed > targetSpeed) {
    p.speed = Math.max(targetSpeed, p.speed - accelRate * dt);
  }

  // Steering: reduced angular responsiveness at higher speeds
  const speedRatio = clamp((p.speed - NORMAL_SPEED) / (BOOST_SPEED - NORMAL_SPEED), 0, 1);
  const maxTurnRate = TURN_RATE_NORMAL + (TURN_RATE_BOOST - TURN_RATE_NORMAL) * speedRatio;
  const angleDiff = normalizeAngle(p.targetAngle - p.angle);
  const maxStep = maxTurnRate * dt;
  p.angle = normalizeAngle(p.angle + clamp(angleDiff, -maxStep, maxStep));

  // Advance position continuously
  p.prevX = p.x;
  p.prevY = p.y;
  p.x += Math.cos(p.angle) * p.speed * dt;
  p.y += Math.sin(p.angle) * p.speed * dt;
}

function commitTrailVertexIfNeeded(room, p) {
  const last = p.trail[p.trail.length - 1];
  const dx = p.x - last.x;
  const dy = p.y - last.y;
  if (dx * dx + dy * dy >= TRAIL_VERTEX_STEP * TRAIL_VERTEX_STEP) {
    const seg = {
      ax: last.x,
      ay: last.y,
      bx: p.x,
      by: p.y,
      ownerIndex: p.index,
      segIdx: p.segCount
    };
    room.grid.insertSegment(seg);
    p.segCount++;
    p.trail.push({ x: p.x, y: p.y });
    room.pendingSegs.push([
      p.index,
      Math.round(p.x * 10) / 10,
      Math.round(p.y * 10) / 10
    ]);
  }
}

function eliminatePlayer(room, p, reason, killer) {
  if (!p.alive) return;
  p.alive = false;
  p.deathReason = reason;
  p.killedBy = killer ? killer.name : null;

  // Commit final tip segment so the trail stays intact where they died
  const last = p.trail[p.trail.length - 1];
  if (last.x !== p.x || last.y !== p.y) {
    const seg = {
      ax: last.x,
      ay: last.y,
      bx: p.x,
      by: p.y,
      ownerIndex: p.index,
      segIdx: p.segCount
    };
    room.grid.insertSegment(seg);
    p.segCount++;
    p.trail.push({ x: p.x, y: p.y });
    room.pendingSegs.push([
      p.index,
      Math.round(p.x * 10) / 10,
      Math.round(p.y * 10) / 10
    ]);
  }

  if (killer && killer.index !== p.index) {
    killer.kills++;
  }

  io.to(room.code).emit('eliminated', {
    id: p.id,
    index: p.index,
    name: p.name,
    color: p.color,
    x: Math.round(p.x * 10) / 10,
    y: Math.round(p.y * 10) / 10,
    reason,
    killedBy: p.killedBy,
    survivalTime: Math.round(p.survivalTime * 100) / 100
  });
}

function checkCollisions(room) {
  const eliminations = [];

  for (let i = 0; i < room.players.length; i++) {
    const p = room.players[i];
    if (!p.alive) continue;

    // 1) Boundary collision
    if (
      p.x - HEAD_RADIUS <= 0 ||
      p.x + HEAD_RADIUS >= ARENA_SIZE ||
      p.y - HEAD_RADIUS <= 0 ||
      p.y + HEAD_RADIUS >= ARENA_SIZE
    ) {
      eliminations.push({ p, reason: 'boundary', killer: null });
      continue;
    }

    // 2) Committed trail segments in spatial hash
    const minX = Math.min(p.prevX, p.x) - COLLISION_DIST - 2;
    const maxX = Math.max(p.prevX, p.x) + COLLISION_DIST + 2;
    const minY = Math.min(p.prevY, p.y) - COLLISION_DIST - 2;
    const maxY = Math.max(p.prevY, p.y) + COLLISION_DIST + 2;
    const nearby = room.grid.queryAABB(minX, minY, maxX, maxY);

    let hitSeg = null;
    for (let s = 0; s < nearby.length; s++) {
      const seg = nearby[s];
      if (seg.ownerIndex === p.index && seg.segIdx >= p.segCount - OWN_SEG_SKIP) {
        continue;
      }
      const dSq = distSqSegToSeg(
        p.prevX, p.prevY, p.x, p.y,
        seg.ax, seg.ay, seg.bx, seg.by
      );
      if (dSq <= COLLISION_DIST_SQ) {
        hitSeg = seg;
        break;
      }
    }

    if (hitSeg) {
      const owner = room.players[hitSeg.ownerIndex];
      const reason = hitSeg.ownerIndex === p.index ? 'self' : 'trail';
      eliminations.push({ p, reason, killer: reason === 'trail' ? owner : null });
      continue;
    }

    // 3) Live tip segments & head-to-head collisions with other living players
    let hitOther = null;
    let hitHead = false;
    for (let j = 0; j < room.players.length; j++) {
      if (i === j) continue;
      const other = room.players[j];
      if (!other.alive) continue;

      // Head-to-head swept check
      const headDistSq = distSqSegToSeg(
        p.prevX, p.prevY, p.x, p.y,
        other.prevX, other.prevY, other.x, other.y
      );
      if (headDistSq <= (HEAD_RADIUS * 2) * (HEAD_RADIUS * 2)) {
        hitOther = other;
        hitHead = true;
        break;
      }

      // Live un-committed tip segment of other player
      const lastPt = other.trail[other.trail.length - 1];
      const tipDistSq = distSqSegToSeg(
        p.prevX, p.prevY, p.x, p.y,
        lastPt.x, lastPt.y, other.x, other.y
      );
      if (tipDistSq <= COLLISION_DIST_SQ) {
        hitOther = other;
        hitHead = false;
        break;
      }
    }

    if (hitOther) {
      eliminations.push({
        p,
        reason: hitHead ? 'head' : 'trail',
        killer: hitOther
      });
    }
  }

  for (const e of eliminations) {
    eliminatePlayer(room, e.p, e.reason, e.killer);
  }
}

function finishRound(room, winner) {
  room.phase = 'roundOver';
  room.phaseTimer = ROUND_OVER_SEC;
  room.winner = winner ? {
    id: winner.id,
    name: winner.name,
    color: winner.color,
    survivalTime: Math.round(winner.survivalTime * 100) / 100,
    kills: winner.kills
  } : null;

  const standings = [...room.players]
    .sort((a, b) => {
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      return b.survivalTime - a.survivalTime;
    })
    .map((p, idx) => ({
      rank: idx + 1,
      id: p.id,
      name: p.name,
      color: p.color,
      alive: p.alive,
      survivalTime: Math.round(p.survivalTime * 100) / 100,
      kills: p.kills
    }));

  io.to(room.code).emit('roundOver', {
    winner: room.winner,
    roundNumber: room.roundNumber,
    standings,
    nextRoundIn: ROUND_OVER_SEC
  });
}

function tickRoom(room) {
  room.tickCount++;

  if (room.phase === 'countdown') {
    room.phaseTimer -= TICK_DT;
    if (room.phaseTimer <= 0) {
      room.phase = 'playing';
      room.phaseTimer = 0;
      io.to(room.code).emit('roundStart', { roundNumber: room.roundNumber });
    }
  } else if (room.phase === 'playing') {
    room.roundTime += TICK_DT;

    for (let i = 0; i < room.players.length; i++) {
      const p = room.players[i];
      if (!p.alive) continue;
      p.survivalTime = room.roundTime;
      if (p.isBot) {
        updateBotAI(room, p, TICK_DT);
      }
      updatePlayerMovement(p, TICK_DT);
    }

    checkCollisions(room);

    // Commit vertices for surviving players
    let aliveCount = 0;
    let lastAlive = null;
    for (let i = 0; i < room.players.length; i++) {
      const p = room.players[i];
      if (p.alive) {
        commitTrailVertexIfNeeded(room, p);
        aliveCount++;
        lastAlive = p;
      }
    }

    if (aliveCount <= 1 || room.roundTime >= MAX_ROUND_SEC) {
      finishRound(room, aliveCount === 1 ? lastAlive : null);
    }
  } else if (room.phase === 'roundOver') {
    room.phaseTimer -= TICK_DT;
    if (room.phaseTimer <= 0) {
      room.roundNumber++;
      startNewRound(room);
    }
  }

  // Broadcast snapshots at 30 Hz
  if (room.tickCount % BROADCAST_EVERY === 0) {
    const snap = {
      phase: room.phase,
      phaseTimer: Math.max(0, Math.round(room.phaseTimer * 100) / 100),
      roundTime: Math.round(room.roundTime * 100) / 100,
      players: room.players.map(p => ({
        i: p.index,
        x: Math.round(p.x * 10) / 10,
        y: Math.round(p.y * 10) / 10,
        a: Math.round(p.angle * 1000) / 1000,
        s: Math.round(p.speed),
        b: p.boosting ? 1 : 0,
        bc: Math.round(p.boostCooldown * 100) / 100,
        al: p.alive ? 1 : 0,
        st: Math.round(p.survivalTime * 10) / 10,
        k: p.kills
      })),
      segs: room.pendingSegs
    };
    room.pendingSegs = [];
    io.to(room.code).emit('snap', snap);
  }
}

// ── Socket.IO Connection Handling ────────────────────────────────────────────
io.on('connection', socket => {
  socket.on('join', data => {
    const roomCode = (data && data.room ? String(data.room) : 'PUBLIC')
      .trim().toUpperCase().slice(0, 6) || 'PUBLIC';
    const name = (data && data.name ? String(data.name) : 'Player')
      .trim().slice(0, 14) || 'Player';
    const color = data && data.color ? String(data.color) : null;

    socket.data.room = roomCode;
    socket.join(roomCode);

    const room = ensureRoom(roomCode);
    room.pendingHumans.set(socket.id, { id: socket.id, name, color });

    // If we are still in countdown, let the human take over a bot slot immediately
    if (room.phase === 'countdown') {
      const botSlot = room.players.find(p => p.isBot);
      if (botSlot) {
        const usedColors = new Set(room.players.filter(p => p.index !== botSlot.index).map(p => p.color));
        botSlot.id = socket.id;
        botSlot.name = name;
        botSlot.color = pickColor(usedColors, color);
        botSlot.isBot = false;
        broadcastRoundInit(room);
        return;
      }
    }

    socket.emit('roundInit', buildRoundInitPayload(room));
  });

  socket.on('input', data => {
    const roomCode = socket.data.room;
    if (!roomCode || !rooms[roomCode]) return;
    const room = rooms[roomCode];
    const p = room.players.find(pl => pl.id === socket.id);
    if (!p || !p.alive) return;

    if (typeof data.angle === 'number' && Number.isFinite(data.angle)) {
      p.targetAngle = normalizeAngle(data.angle);
    }
    if (data.boost && room.phase === 'playing') {
      p.boostPressed = true;
    }
  });

  socket.on('disconnect', () => {
    const roomCode = socket.data.room;
    if (!roomCode || !rooms[roomCode]) return;
    const room = rooms[roomCode];
    room.pendingHumans.delete(socket.id);

    // If human was active in current round, convert to bot or mark if needed
    const p = room.players.find(pl => pl.id === socket.id);
    if (p) {
      p.isBot = true;
      p.name = `${p.name} (AI)`;
    }

    setTimeout(() => {
      if (roomSize(roomCode) === 0 && rooms[roomCode]) {
        clearInterval(rooms[roomCode].interval);
        delete rooms[roomCode];
      }
    }, 2000);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('TRON Snake Arena listening on port ' + PORT));
