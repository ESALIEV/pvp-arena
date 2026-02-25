// server.js
// Node + ws, сервер авторитетный, отдаёт public/index.html и держит WebSocket
const http = require("http");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = path.join(__dirname, "public");

const server = http.createServer((req, res) => {
  // Отдаём игру
  const urlPath = req.url === "/" ? "/index.html" : req.url;
  const filePath = path.join(PUBLIC_DIR, urlPath);

  // мини-защита от выхода из папки public
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      // healthcheck
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("ok");
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }

    const ext = path.extname(filePath).toLowerCase();
    const type =
      ext === ".html" ? "text/html; charset=utf-8" :
      ext === ".js" ? "application/javascript; charset=utf-8" :
      ext === ".css" ? "text/css; charset=utf-8" :
      "application/octet-stream";

    res.writeHead(200, { "Content-Type": type });
    res.end(data);
  });
});

const wss = new WebSocket.Server({ server });

/**
 * Комнаты:
 * roomId -> { clients: [wsA, wsB], state, lastTick }
 */
const rooms = new Map();

function makeRoomId() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}
function now() { return Date.now(); }
function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

function makeInitialState() {
  return {
    arena: { w: 900, h: 520 },
    players: {
      A: {
        x: 180, y: 260, vx: 0, vy: 0,
        hp: 100, face: 1,
        attacking: 0, stunned: 0,
        dashCd: 0, shootCd: 0, qCd: 0, shield: 0,
      },
      B: {
        x: 720, y: 260, vx: 0, vy: 0,
        hp: 100, face: -1,
        attacking: 0, stunned: 0,
        dashCd: 0, shootCd: 0, qCd: 0, shield: 0,
      },
    },
    // снаряды (стрелы)
    projectiles: [],
    // точка захвата
    point: {
      x: 450, y: 260, r: 70,
      holdA: 0, holdB: 0, // сколько секунд удержания
      required: 30,        // победа по удержанию 30 сек
    },
    winner: null,
    t: now(),
  };
}

function broadcast(room, obj) {
  const s = JSON.stringify(obj);
  for (const ws of room.clients) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(s);
  }
}

function applyDamage(defender, dmg) {
  // Щит (Q): режет урон в 2 раза
  if (defender.shield > 0) dmg *= 0.5;
  defender.hp = Math.max(0, defender.hp - dmg);
}

function stepRoom(room, dtMs) {
  const st = room.state;
  if (st.winner) return;

  const dt = dtMs / 1000;
  const { w, h } = st.arena;

  const A = st.players.A;
  const B = st.players.B;

  // таймеры
  for (const k of ["A", "B"]) {
    const p = st.players[k];
    p.attacking = Math.max(0, p.attacking - dtMs);
    p.stunned   = Math.max(0, p.stunned - dtMs);
    p.dashCd    = Math.max(0, p.dashCd - dtMs);
    p.shootCd   = Math.max(0, p.shootCd - dtMs);
    p.qCd       = Math.max(0, p.qCd - dtMs);
    p.shield    = Math.max(0, p.shield - dtMs);
  }

  // движение
  for (const k of ["A","B"]) {
    const p = st.players[k];
    const slow = p.stunned > 0 ? 0.25 : 1.0;
    p.x += p.vx * dt * slow;
    p.y += p.vy * dt * slow;
    p.x = clamp(p.x, 30, w - 30);
    p.y = clamp(p.y, 30, h - 30);
  }

  // куда смотрят (на противника)
  A.face = (B.x >= A.x) ? 1 : -1;
  B.face = (A.x >= B.x) ? 1 : -1;

  // МЕЧ: если атакует, и противник близко, и впереди
  function tryMelee(attacker, defender, attackerKey) {
    if (attacker.attacking <= 0) return false;
    if (defender.stunned > 0) return false;

    const dx = defender.x - attacker.x;
    const dy = defender.y - attacker.y;
    const dist = Math.hypot(dx, dy);
    if (dist > 95) return false;

    if (dx * attacker.face < 0) return false;

    applyDamage(defender, 18);
    defender.stunned = 260;
    attacker.attacking = 0;

    if (defender.hp <= 0) st.winner = attackerKey;
    return true;
  }
  tryMelee(A, B, "A");
  tryMelee(B, A, "B");

  // СТРЕЛЫ: двигаем + проверка попаданий
  const proj = st.projectiles;
  for (let i = proj.length - 1; i >= 0; i--) {
    const pr = proj[i];
    pr.ttl -= dtMs;
    pr.x += pr.vx * dt;
    pr.y += pr.vy * dt;

    // исчезает
    if (pr.ttl <= 0 || pr.x < -50 || pr.x > w + 50 || pr.y < -50 || pr.y > h + 50) {
      proj.splice(i, 1);
      continue;
    }

    const targetKey = pr.owner === "A" ? "B" : "A";
    const target = st.players[targetKey];

    const dist = Math.hypot(target.x - pr.x, target.y - pr.y);
    if (dist <= 24) {
      applyDamage(target, 12);
      target.stunned = 140; // маленький стан от стрелы
      proj.splice(i, 1);
      if (target.hp <= 0) st.winner = pr.owner;
    }
  }

  // ТОЧКА ЗАХВАТА: победа по удержанию 30 сек (когда один внутри, другой вне)
  const pt = st.point;
  const inA = Math.hypot(A.x - pt.x, A.y - pt.y) <= pt.r;
  const inB = Math.hypot(B.x - pt.x, B.y - pt.y) <= pt.r;

  if (inA && !inB) pt.holdA += dt;
  else if (inB && !inA) pt.holdB += dt;

  pt.holdA = clamp(pt.holdA, 0, pt.required);
  pt.holdB = clamp(pt.holdB, 0, pt.required);

  if (pt.holdA >= pt.required) st.winner = "A";
  if (pt.holdB >= pt.required) st.winner = "B";
}

// Серверный тик
setInterval(() => {
  const t = now();
  for (const [roomId, room] of rooms) {
    if (room.clients.length === 0) {
      rooms.delete(roomId);
      continue;
    }
    const dt = Math.min(80, t - room.lastTick);
    room.lastTick = t;

    stepRoom(room, dt);
    broadcast(room, { type: "state", roomId, state: room.state });
  }
}, 50); // 20 FPS

wss.on("connection", (ws) => {
  ws.roomId = null;
  ws.role = null; // A / B

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === "create") {
      const roomId = makeRoomId();
      rooms.set(roomId, { clients: [ws], state: makeInitialState(), lastTick: now() });
      ws.roomId = roomId;
      ws.role = "A";
      ws.send(JSON.stringify({ type: "joined", roomId, role: "A" }));
      return;
    }

    if (msg.type === "join") {
      const roomId = String(msg.roomId || "").trim().toUpperCase();
      const room = rooms.get(roomId);
      if (!room) return ws.send(JSON.stringify({ type: "error", msg: "Room not found" }));
      if (room.clients.length >= 2) return ws.send(JSON.stringify({ type: "error", msg: "Room is full" }));

      room.clients.push(ws);
      ws.roomId = roomId;
      ws.role = "B";
      ws.send(JSON.stringify({ type: "joined", roomId, role: "B" }));
      broadcast(room, { type: "info", msg: "Player B joined" });
      return;
    }

    if (msg.type === "reset") {
      const room = rooms.get(ws.roomId);
      if (!room) return;
      room.state = makeInitialState();
      broadcast(room, { type: "info", msg: "Game reset" });
      return;
    }

    if (msg.type === "input") {
      const room = rooms.get(ws.roomId);
      if (!room || !ws.role) return;

      const p = room.state.players[ws.role];
      const st = room.state;
      const k = msg.keys || {};

      // скорость
      const baseSpeed = 260;

      // движение
      p.vx = ((k.right ? 1 : 0) + (k.left ? -1 : 0)) * baseSpeed;
      p.vy = ((k.down ? 1 : 0) + (k.up ? -1 : 0)) * baseSpeed;

      // (2) РЫВОК (Shift): импульс + кулдаун
      if (k.dash && p.dashCd === 0) {
        const dx = (k.right ? 1 : 0) + (k.left ? -1 : 0);
        const dy = (k.down ? 1 : 0) + (k.up ? -1 : 0);
        const mag = Math.hypot(dx, dy) || 1;
        const nx = dx / mag;
        const ny = dy / mag;

        // если стоишь, рывок в сторону лица
        const fx = (dx === 0 && dy === 0) ? p.face : nx;
        const fy = (dx === 0 && dy === 0) ? 0 : ny;

        p.x += fx * 110;
        p.y += fy * 110;
        p.dashCd = 1500; // 1.5 сек
      }

      // (меч) атака
      if (k.attack && p.attacking === 0) {
        p.attacking = 180; // окно удара
      }

      // (1) ЛУЧНИК: выстрел (F) с кулдауном
      if (k.shoot && p.shootCd === 0) {
        p.shootCd = 550; // 0.55 сек
        const speed = 520;
        st.projectiles.push({
          owner: ws.role,
          x: p.x + p.face * 28,
          y: p.y,
          vx: p.face * speed,
          vy: 0,
          ttl: 1400, // ms
        });
      }

      // (3) Q-УМЕНИЕ: щит на 2 сек, кулдаун 6 сек
      if (k.ability && p.qCd === 0) {
        p.qCd = 6000;
        p.shield = 2000;
      }

      return;
    }
  });

  ws.on("close", () => {
    const room = rooms.get(ws.roomId);
    if (!room) return;
    room.clients = room.clients.filter((c) => c !== ws);
    broadcast(room, { type: "info", msg: "A player left" });
  });
});

server.listen(PORT, () => {
  console.log("Server listening on", PORT);
});