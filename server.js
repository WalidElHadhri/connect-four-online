// Online Connect Four — no database. All game state lives in this process's memory.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const ROWS = 6, COLS = 7;
const rooms = new Map(); // roomCode -> room

function newRoom() {
  return {
    board: Array.from({ length: ROWS }, () => Array(COLS).fill(0)),
    players: [null, null], // [{id, name}] slot 0 = red (1), slot 1 = yellow (2)
    turn: 1,
    winner: 0, // 0 none, 1/2 player, 3 draw
    winLine: [],
    score: [0, 0],
    starter: 1,
    clients: new Set(),
    lastActive: Date.now(),
  };
}

function getRoom(code) {
  if (!rooms.has(code)) rooms.set(code, newRoom());
  const room = rooms.get(code);
  room.lastActive = Date.now();
  return room;
}

function publicState(room) {
  return {
    board: room.board,
    players: room.players.map((p) => (p ? { name: p.name, online: p.online } : null)),
    turn: room.turn,
    winner: room.winner,
    winLine: room.winLine,
    score: room.score,
  };
}

function broadcast(room) {
  const data = `data: ${JSON.stringify(publicState(room))}\n\n`;
  for (const c of room.clients) c.res.write(data);
}

function checkWin(b, r, c, p) {
  const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
  for (const [dr, dc] of dirs) {
    const line = [[r, c]];
    for (const s of [1, -1]) {
      let rr = r + dr * s, cc = c + dc * s;
      while (rr >= 0 && rr < ROWS && cc >= 0 && cc < COLS && b[rr][cc] === p) {
        line.push([rr, cc]);
        rr += dr * s; cc += dc * s;
      }
    }
    if (line.length >= 4) return line;
  }
  return null;
}

function slotOf(room, id) {
  return room.players.findIndex((p) => p && p.id === id);
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (d) => { body += d; if (body.length > 1e4) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(body)); } catch { resolve({}); } });
  });
}

function json(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

const validCode = (s) => typeof s === "string" && /^[A-Za-z0-9]{1,12}$/.test(s);
const validId = (s) => typeof s === "string" && /^[a-f0-9-]{8,40}$/.test(s);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return fs.createReadStream(path.join(__dirname, "index.html")).pipe(res);
  }

  if (req.method === "GET" && url.pathname === "/new") {
    return json(res, 200, { room: crypto.randomBytes(3).toString("hex").toUpperCase() });
  }

  // Live updates via Server-Sent Events
  if (req.method === "GET" && url.pathname === "/events") {
    const code = url.searchParams.get("room");
    const id = url.searchParams.get("id");
    const name = (url.searchParams.get("name") || "Player").slice(0, 20);
    if (!validCode(code) || !validId(id)) return json(res, 400, { error: "bad params" });

    const room = getRoom(code.toUpperCase());
    let slot = slotOf(room, id);
    if (slot === -1) {
      slot = room.players.indexOf(null);
      if (slot !== -1) room.players[slot] = { id, name };
    }
    if (slot !== -1) { room.players[slot].online = true; room.players[slot].name = name; }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ you: slot === -1 ? 0 : slot + 1 })}\n\n`);
    const client = { res, id };
    room.clients.add(client);
    broadcast(room);

    const ping = setInterval(() => res.write(": ping\n\n"), 20000);
    req.on("close", () => {
      clearInterval(ping);
      room.clients.delete(client);
      const s = slotOf(room, id);
      if (s !== -1 && ![...room.clients].some((c) => c.id === id)) {
        room.players[s].online = false;
        broadcast(room);
      }
    });
    return;
  }

  if (req.method === "POST" && (url.pathname === "/move" || url.pathname === "/rematch")) {
    const { room: code, id, col } = await readBody(req);
    if (!validCode(code) || !validId(id) || !rooms.has(code.toUpperCase())) return json(res, 400, { error: "bad params" });
    const room = getRoom(code.toUpperCase());
    const slot = slotOf(room, id);
    if (slot === -1) return json(res, 403, { error: "spectator" });
    const me = slot + 1;

    if (url.pathname === "/rematch") {
      if (!room.winner) return json(res, 400, { error: "game not over" });
      room.board = Array.from({ length: ROWS }, () => Array(COLS).fill(0));
      room.starter = room.starter === 1 ? 2 : 1; // alternate who starts
      room.turn = room.starter;
      room.winner = 0;
      room.winLine = [];
      broadcast(room);
      return json(res, 200, { ok: true });
    }

    if (room.winner) return json(res, 400, { error: "game over" });
    if (!room.players[0] || !room.players[1]) return json(res, 400, { error: "waiting for opponent" });
    if (room.turn !== me) return json(res, 400, { error: "not your turn" });
    if (!Number.isInteger(col) || col < 0 || col >= COLS) return json(res, 400, { error: "bad column" });

    let row = -1;
    for (let r = ROWS - 1; r >= 0; r--) if (room.board[r][col] === 0) { row = r; break; }
    if (row === -1) return json(res, 400, { error: "column full" });

    room.board[row][col] = me;
    const line = checkWin(room.board, row, col, me);
    if (line) { room.winner = me; room.winLine = line; room.score[slot]++; }
    else if (room.board[0].every((v) => v !== 0)) room.winner = 3;
    else room.turn = me === 1 ? 2 : 1;

    broadcast(room);
    return json(res, 200, { ok: true });
  }

  res.writeHead(404);
  res.end("Not found");
});

// Forget rooms nobody has touched for 6 hours
setInterval(() => {
  const cutoff = Date.now() - 6 * 3600 * 1000;
  for (const [code, room] of rooms) if (room.clients.size === 0 && room.lastActive < cutoff) rooms.delete(code);
}, 600000);

server.listen(PORT, () => console.log(`Connect Four running on http://localhost:${PORT}`));
