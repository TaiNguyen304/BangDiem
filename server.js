import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const STATE_FILE = path.join(__dirname, 'scores-state.json');

const ROUND_IDS = ['khoi_dong', 'thu_thach', 'dong_hanh', 've_dich'];
const ALLOWED_ROUND_IDS = new Set(ROUND_IDS);

function createDefaultRounds() {
  return [
    { id: 'khoi_dong', name: 'Khởi động', plusButtons: [10, 20], minusButtons: [] },
    { id: 'thu_thach', name: 'Thử thách', plusButtons: [10, 20, 30, 40, 50, 60], minusButtons: [] },
    { id: 'dong_hanh', name: 'Đồng hành', plusButtons: [20, 30], minusButtons: [] },
    {
      id: 've_dich',
      name: 'Về đích',
      plusButtons: [10, 20, 30, 40, 60],
      minusButtons: [-5, -10, -15, -20, -30],
    },
  ];
}

const MAX_HISTORY = 60;
const MAX_ROOMS = 500;
const MAX_BUTTONS_PER_SIGN = 12;

function isValidRoomId(roomId) {
  return typeof roomId === 'string' && /^\d{6}$/.test(roomId);
}

function createDefaultState() {
  return {
    contestants: [
      { id: 0, name: 'Thí sinh 1' },
      { id: 1, name: 'Thí sinh 2' },
      { id: 2, name: 'Thí sinh 3' },
      { id: 3, name: 'Thí sinh 4' },
      { id: 4, name: 'Thí sinh 5' },
    ],
    hasFifthPlayer: false,
    tieWinnerIndex: null,
    rounds: createDefaultRounds(),
    scores: {
      khoi_dong: [0, 0, 0, 0, 0],
      thu_thach: [0, 0, 0, 0, 0],
      dong_hanh: [0, 0, 0, 0, 0],
      ve_dich: [0, 0, 0, 0, 0],
    },
    manualOffsets: [0, 0, 0, 0, 0],
    activeRound: null,
    lastUpdate: null,
  };
}

function sanitizeButtons(arr, sign) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr.slice(0, MAX_BUTTONS_PER_SIGN)) {
    const n = Number(item);
    if (!Number.isFinite(n)) continue;
    const absInt = Math.trunc(Math.abs(n));
    if (absInt === 0) continue;
    out.push(sign > 0 ? absInt : -absInt);
  }
  return out;
}

function sanitizeState(rawState) {
  const base = createDefaultState();
  if (!rawState || typeof rawState !== 'object') return base;

  base.hasFifthPlayer = Boolean(rawState.hasFifthPlayer);

  if (Array.isArray(rawState.contestants)) {
    base.contestants = [0, 1, 2, 3, 4].map((idx) => {
      const c = rawState.contestants[idx];
      return {
        id: idx,
        name:
          typeof c?.name === 'string' && c.name.trim()
            ? c.name.trim().slice(0, 40)
            : `Thí sinh ${idx + 1}`,
      };
    });
  }

  if (Array.isArray(rawState.rounds) && rawState.rounds.length === 4) {
    base.rounds = base.rounds.map((def, idx) => {
      const incoming = rawState.rounds[idx];
      return {
        id: def.id,
        name:
          typeof incoming?.name === 'string' && incoming.name.trim()
            ? incoming.name.trim().slice(0, 40)
            : def.name,
        plusButtons: Array.isArray(incoming?.plusButtons)
          ? sanitizeButtons(incoming.plusButtons, 1)
          : def.plusButtons,
        minusButtons: Array.isArray(incoming?.minusButtons)
          ? sanitizeButtons(incoming.minusButtons, -1)
          : def.minusButtons,
      };
    });
  }

  if (rawState.scores && typeof rawState.scores === 'object') {
    for (const roundId of ROUND_IDS) {
      const arr = rawState.scores[roundId];
      if (Array.isArray(arr)) {
        base.scores[roundId] = [0, 1, 2, 3, 4].map((idx) => {
          const v = arr[idx];
          return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0;
        });
      }
    }
  }

  if (Array.isArray(rawState.manualOffsets)) {
    base.manualOffsets = [0, 1, 2, 3, 4].map((idx) => {
      const v = rawState.manualOffsets[idx];
      return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0;
    });
  }

  const maxIdx = base.hasFifthPlayer ? 4 : 3;
  if (
    Number.isInteger(rawState.tieWinnerIndex) &&
    rawState.tieWinnerIndex >= 0 &&
    rawState.tieWinnerIndex <= maxIdx
  ) {
    base.tieWinnerIndex = rawState.tieWinnerIndex;
  }

  if (typeof rawState.activeRound === 'string' && ALLOWED_ROUND_IDS.has(rawState.activeRound)) {
    base.activeRound = rawState.activeRound;
  }

  return base;
}

const rooms = new Map();

function loadRooms() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.rooms && typeof parsed.rooms === 'object') {
      for (const [roomId, entry] of Object.entries(parsed.rooms)) {
        if (!isValidRoomId(roomId)) continue;
        rooms.set(roomId, {
          state: sanitizeState(entry?.state),
          history: [],
          updatedAt: typeof entry?.updatedAt === 'number' ? entry.updatedAt : Date.now(),
        });
      }
    }
  } catch (err) {
    console.warn('Could not load saved rooms, starting fresh:', err.message);
  }
}

loadRooms();

function pruneRoomsIfNeeded() {
  if (rooms.size <= MAX_ROOMS) return;
  const sorted = [...rooms.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  const toRemove = sorted.length - MAX_ROOMS;
  for (let i = 0; i < toRemove; i++) {
    rooms.delete(sorted[i][0]);
  }
}

function persistRooms() {
  try {
    pruneRoomsIfNeeded();
    const serialized = {};
    for (const [roomId, room] of rooms.entries()) {
      serialized[roomId] = {
        state: room.state,
        updatedAt: room.updatedAt,
      };
    }
    fs.writeFile(STATE_FILE, JSON.stringify({ rooms: serialized }, null, 2), 'utf8', (err) => {
      if (err) {
        console.warn('Failed to persist rooms:', err.message);
      }
    });
  } catch (err) {
    console.warn('Failed to schedule persist:', err.message);
  }
}

function getOrCreateRoom(roomId) {
  if (!isValidRoomId(roomId)) return null;
  let room = rooms.get(roomId);
  if (!room) {
    room = {
      state: createDefaultState(),
      history: [],
      updatedAt: Date.now(),
    };
    rooms.set(roomId, room);
    persistRooms();
  }
  return room;
}

function generateUniqueRoomId() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = String(Math.floor(100000 + Math.random() * 900000));
    if (!rooms.has(candidate)) {
      return candidate;
    }
  }
  return String(Math.floor(100000 + Math.random() * 900000));
}

function pushHistory(room) {
  room.history.push(
    JSON.stringify({
      contestants: room.state.contestants,
      hasFifthPlayer: room.state.hasFifthPlayer,
      tieWinnerIndex: room.state.tieWinnerIndex,
      rounds: room.state.rounds,
      scores: room.state.scores,
      manualOffsets: room.state.manualOffsets,
      activeRound: room.state.activeRound,
    })
  );
  if (room.history.length > MAX_HISTORY) {
    room.history.shift();
  }
}

function computeRoundSums(currentState) {
  return [0, 1, 2, 3, 4].map((playerIndex) =>
    ROUND_IDS.reduce((sum, roundId) => sum + (currentState.scores[roundId][playerIndex] || 0), 0)
  );
}

function computeTotals(currentState) {
  const roundSums = computeRoundSums(currentState);
  return roundSums.map((sum, idx) => sum + (currentState.manualOffsets?.[idx] || 0));
}

function getPublicPayload(roomId, room, event = null) {
  return {
    type: 'state:sync',
    roomId,
    state: {
      ...room.state,
      totals: computeTotals(room.state),
      canUndo: room.history.length > 0,
    },
    event,
  };
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json());

// Health check for Render
app.get('/healthz', (_req, res) => {
  res.status(200).json({ ok: true, rooms: rooms.size });
});

// Create a new 6-digit room
app.post('/api/rooms', (_req, res) => {
  const roomId = generateUniqueRoomId();
  getOrCreateRoom(roomId);
  res.status(201).json({
    roomId,
    controllerUrl: `/pages/Controller.html?roomid=${roomId}`,
    viewerUrl: `/pages/Viewer.html?roomid=${roomId}`,
    projectorUrl: `/pages/Projector.html?roomid=${roomId}`,
  });
});

// REST fallback for room state
app.get('/api/state', (req, res) => {
  const roomId = typeof req.query.roomid === 'string' ? req.query.roomid.trim() : '';
  if (!isValidRoomId(roomId)) {
    return res.status(400).json({ error: 'INVALID_ROOM', message: 'Mã phòng phải gồm 6 chữ số.' });
  }
  const room = getOrCreateRoom(roomId);
  return res.json(getPublicPayload(roomId, room));
});

// Explicit routes for Viewer, Projector and Controller HTML files (both root and /pages/*)
app.get(['/Viewer.html', '/viewer.html', '/viewer'], (_req, res) => {
  res.sendFile(path.join(__dirname, 'Viewer.html'));
});

app.get(['/Projector.html', '/projector.html', '/projector'], (_req, res) => {
  res.sendFile(path.join(__dirname, 'Projector.html'));
});

app.get(['/Controller.html', '/controller.html', '/controller'], (_req, res) => {
  res.sendFile(path.join(__dirname, 'Controller.html'));
});

app.get('/pages/:filename', (req, res, next) => {
  const rawName = String(req.params.filename || '').trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(rawName) || rawName.includes('..')) {
    return next();
  }
  const targetName = rawName.toLowerCase().endsWith('.html') ? rawName : `${rawName}.html`;
  try {
    const rootFiles = fs.readdirSync(__dirname);
    const matched = rootFiles.find(
      (f) => f.toLowerCase() === targetName.toLowerCase() && f.toLowerCase().endsWith('.html')
    );
    if (!matched) {
      return res.status(404).send('Không tìm thấy trang HTML yêu cầu.');
    }
    const fullPath = path.resolve(__dirname, matched);
    if (!fullPath.startsWith(__dirname + path.sep)) {
      return res.status(403).send('Forbidden');
    }
    return res.sendFile(fullPath);
  } catch {
    return next();
  }
});

// Serve built Vite portal if present, otherwise a clean fallback launcher
const distDir = path.join(__dirname, 'dist');
if (fs.existsSync(path.join(distDir, 'index.html'))) {
  app.use(express.static(distDir));
}

app.get('/', (_req, res) => {
  const distIndex = path.join(distDir, 'index.html');
  if (fs.existsSync(distIndex)) {
    return res.sendFile(distIndex);
  }
  return res.type('html').send(`<!doctype html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Bảng Điểm — Tạo Phòng</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-weight: bold; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background: #0b1120;
      color: #f8fafc;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
    }
    .panel {
      width: 100%;
      max-width: 640px;
      background: #111827;
      border: 1px solid rgba(255,255,255,0.12);
      border-radius: 16px;
      padding: 28px;
    }
    h1 { font-size: 22px; margin-bottom: 8px; }
    p { color: #94a3b8; font-size: 14px; line-height: 1.5; margin-bottom: 20px; }
    .row { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 20px; }
    input {
      flex: 1;
      min-width: 180px;
      padding: 10px 14px;
      border-radius: 8px;
      border: 1px solid rgba(255,255,255,0.18);
      background: #090e1a;
      color: #f8fafc;
      font-size: 15px;
    }
    button, .link-btn {
      padding: 10px 18px;
      border-radius: 8px;
      border: 1px solid rgba(255,255,255,0.18);
      background: #1e293b;
      color: #f8fafc;
      font-size: 14px;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    button:hover, .link-btn:hover { background: #2563eb; border-color: #60a5fa; color: #fff; }
    .links { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 12px; }
    .room-code { font-family: monospace; font-size: 20px; color: #f59e0b; }
  </style>
</head>
<body>
  <main class="panel">
    <h1>Bảng Điểm</h1>
    <p>Tạo phòng mới để nhận mã phòng 6 chữ số riêng biệt hoặc nhập mã phòng đã có.</p>
    <div class="row">
      <button id="createBtn" type="button">Tạo phòng mới (6 số)</button>
      <input id="joinInput" type="text" maxlength="6" placeholder="Nhập mã phòng 6 số..." />
      <button id="joinBtn" type="button">Vào phòng</button>
    </div>
    <div id="roomResult" style="display:none;">
      <div>Mã phòng hiện tại: <span id="roomCode" class="room-code"></span></div>
      <div class="links" style="grid-template-columns: repeat(3, 1fr);">
        <a id="ctrlLink" class="link-btn" href="#">Mở Controller</a>
        <a id="viewLink" class="link-btn" href="#">Mở Viewer</a>
        <a id="projLink" class="link-btn" href="#">Mở Projector</a>
      </div>
    </div>
  </main>
  <script>
    const resultEl = document.getElementById('roomResult');
    const codeEl = document.getElementById('roomCode');
    const ctrlLink = document.getElementById('ctrlLink');
    const viewLink = document.getElementById('viewLink');
    const projLink = document.getElementById('projLink');
    function showRoom(id) {
      codeEl.textContent = id;
      ctrlLink.href = '/pages/Controller.html?roomid=' + id;
      viewLink.href = '/pages/Viewer.html?roomid=' + id;
      projLink.href = '/pages/Projector.html?roomid=' + id;
      resultEl.style.display = 'block';
    }
    document.getElementById('createBtn').addEventListener('click', async () => {
      const res = await fetch('/api/rooms', { method: 'POST' });
      const data = await res.json();
      if (data.roomId) showRoom(data.roomId);
    });
    document.getElementById('joinBtn').addEventListener('click', () => {
      const val = document.getElementById('joinInput').value.trim();
      if (/^\\d{6}$/.test(val)) showRoom(val);
    });
  </script>
</body>
</html>`);
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

function broadcastToRoom(roomId, payload) {
  const encoded = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.roomId === roomId) {
      client.send(encoded);
    }
  }
}

function handleAction(roomId, msg) {
  if (!msg || typeof msg !== 'object') return;
  const room = getOrCreateRoom(roomId);
  if (!room) return;

  const state = room.state;
  const maxPlayerIndex = state.hasFifthPlayer ? 4 : 3;

  switch (msg.type) {
    case 'score:add': {
      const { roundId, playerIndex, delta } = msg;
      if (
        !ALLOWED_ROUND_IDS.has(roundId) ||
        !Number.isInteger(playerIndex) ||
        playerIndex < 0 ||
        playerIndex > maxPlayerIndex ||
        typeof delta !== 'number' ||
        !Number.isInteger(delta)
      ) {
        return;
      }
      const roundObj = state.rounds.find((r) => r.id === roundId);
      if (!roundObj) return;
      const allowed = new Set([...roundObj.plusButtons, ...roundObj.minusButtons]);
      if (!allowed.has(delta)) return;

      pushHistory(room);
      state.scores[roundId][playerIndex] += delta;
      state.tieWinnerIndex = null;
      state.lastUpdate = {
        roundId,
        playerIndex,
        delta,
        timestamp: Date.now(),
      };
      room.updatedAt = Date.now();
      persistRooms();
      broadcastToRoom(
        roomId,
        getPublicPayload(roomId, room, { type: 'score:add', roundId, playerIndex, delta })
      );
      break;
    }

    case 'score:set': {
      const { roundId, playerIndex, value } = msg;
      if (
        !ALLOWED_ROUND_IDS.has(roundId) ||
        !Number.isInteger(playerIndex) ||
        playerIndex < 0 ||
        playerIndex > maxPlayerIndex ||
        typeof value !== 'number' ||
        !Number.isFinite(value)
      ) {
        return;
      }
      const nextVal = Math.trunc(value);
      const prevVal = state.scores[roundId][playerIndex];
      if (nextVal === prevVal) return;
      pushHistory(room);
      state.scores[roundId][playerIndex] = nextVal;
      state.tieWinnerIndex = null;
      state.lastUpdate = {
        roundId,
        playerIndex,
        delta: nextVal - prevVal,
        timestamp: Date.now(),
      };
      room.updatedAt = Date.now();
      persistRooms();
      broadcastToRoom(
        roomId,
        getPublicPayload(roomId, room, {
          type: 'score:set',
          roundId,
          playerIndex,
          delta: nextVal - prevVal,
        })
      );
      break;
    }

    case 'totals:setManual': {
      const { totals } = msg;
      const expectedLen = state.hasFifthPlayer ? 5 : 4;
      if (!Array.isArray(totals) || (totals.length !== expectedLen && totals.length !== 5)) return;
      const cleanTotals = [0, 1, 2, 3, 4].map((idx) => {
        if (idx >= expectedLen && totals[idx] === undefined) return null;
        const v = totals[idx];
        return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null;
      });
      for (let i = 0; i < expectedLen; i++) {
        if (cleanTotals[i] === null) return;
      }

      pushHistory(room);
      const roundSums = computeRoundSums(state);
      for (let i = 0; i < expectedLen; i++) {
        state.manualOffsets[i] = cleanTotals[i] - roundSums[i];
      }
      state.tieWinnerIndex = null;
      state.lastUpdate = {
        roundId: null,
        playerIndex: null,
        delta: 0,
        timestamp: Date.now(),
      };
      room.updatedAt = Date.now();
      persistRooms();
      broadcastToRoom(roomId, getPublicPayload(roomId, room, { type: 'totals:setManual' }));
      break;
    }

    case 'scores:setManual': {
      const { scores } = msg;
      if (!scores || typeof scores !== 'object') return;
      const expectedLen = state.hasFifthPlayer ? 5 : 4;
      const nextScores = {};
      for (const rId of ROUND_IDS) {
        const arr = scores[rId];
        if (!Array.isArray(arr) || (arr.length !== expectedLen && arr.length !== 5)) return;
        const parsed = [...state.scores[rId]];
        for (let i = 0; i < expectedLen; i++) {
          const v = arr[i];
          if (typeof v !== 'number' || !Number.isFinite(v)) return;
          parsed[i] = Math.trunc(v);
        }
        nextScores[rId] = parsed;
      }

      pushHistory(room);
      state.scores = nextScores;
      state.tieWinnerIndex = null;
      state.lastUpdate = {
        roundId: null,
        playerIndex: null,
        delta: 0,
        timestamp: Date.now(),
      };
      room.updatedAt = Date.now();
      persistRooms();
      broadcastToRoom(roomId, getPublicPayload(roomId, room, { type: 'scores:setManual' }));
      break;
    }

    case 'players:setFifth': {
      const enabled = Boolean(msg.enabled);
      if (state.hasFifthPlayer === enabled) return;
      pushHistory(room);
      state.hasFifthPlayer = enabled;
      if (!enabled && state.tieWinnerIndex === 4) {
        state.tieWinnerIndex = null;
      }
      room.updatedAt = Date.now();
      persistRooms();
      broadcastToRoom(roomId, getPublicPayload(roomId, room, { type: 'players:setFifth', enabled }));
      break;
    }

    case 'winner:setTie': {
      const { playerIndex } = msg;
      if (
        playerIndex !== null &&
        (!Number.isInteger(playerIndex) || playerIndex < 0 || playerIndex > maxPlayerIndex)
      ) {
        return;
      }
      if (state.tieWinnerIndex === playerIndex) return;
      pushHistory(room);
      state.tieWinnerIndex = playerIndex;
      room.updatedAt = Date.now();
      persistRooms();
      broadcastToRoom(
        roomId,
        getPublicPayload(roomId, room, { type: 'winner:setTie', playerIndex })
      );
      break;
    }

    case 'rounds:rename': {
      const { names } = msg;
      if (!Array.isArray(names) || names.length !== 4) return;
      const defaults = createDefaultRounds();
      pushHistory(room);
      state.rounds = state.rounds.map((r, idx) => ({
        ...r,
        name:
          typeof names[idx] === 'string' && names[idx].trim()
            ? names[idx].trim().slice(0, 40)
            : defaults[idx].name,
      }));
      room.updatedAt = Date.now();
      persistRooms();
      broadcastToRoom(roomId, getPublicPayload(roomId, room, { type: 'rounds:rename' }));
      break;
    }

    case 'rounds:setButtons': {
      const { configs } = msg;
      if (!Array.isArray(configs) || configs.length !== 4) return;
      pushHistory(room);
      state.rounds = state.rounds.map((r, idx) => {
        const cfg = configs[idx] || {};
        return {
          ...r,
          plusButtons: sanitizeButtons(cfg.plusButtons, 1),
          minusButtons: sanitizeButtons(cfg.minusButtons, -1),
        };
      });
      room.updatedAt = Date.now();
      persistRooms();
      broadcastToRoom(roomId, getPublicPayload(roomId, room, { type: 'rounds:setButtons' }));
      break;
    }

    case 'contestant:rename': {
      const { playerIndex, name } = msg;
      if (!Number.isInteger(playerIndex) || playerIndex < 0 || playerIndex > 4) {
        return;
      }
      const cleaned =
        typeof name === 'string' && name.trim()
          ? name.trim().slice(0, 40)
          : `Thí sinh ${playerIndex + 1}`;
      if (state.contestants[playerIndex].name === cleaned) return;
      pushHistory(room);
      state.contestants[playerIndex] = { id: playerIndex, name: cleaned };
      room.updatedAt = Date.now();
      persistRooms();
      broadcastToRoom(
        roomId,
        getPublicPayload(roomId, room, { type: 'contestant:rename', playerIndex })
      );
      break;
    }

    case 'round:spotlight': {
      const { roundId } = msg;
      const nextRound =
        typeof roundId === 'string' && ALLOWED_ROUND_IDS.has(roundId)
          ? state.activeRound === roundId
            ? null
            : roundId
          : null;
      state.activeRound = nextRound;
      room.updatedAt = Date.now();
      persistRooms();
      broadcastToRoom(
        roomId,
        getPublicPayload(roomId, room, { type: 'round:spotlight', roundId: nextRound })
      );
      break;
    }

    case 'history:undo': {
      if (room.history.length === 0) return;
      const prevRaw = room.history.pop();
      try {
        const prev = JSON.parse(prevRaw);
        state.contestants = prev.contestants;
        state.hasFifthPlayer = Boolean(prev.hasFifthPlayer);
        state.tieWinnerIndex =
          Number.isInteger(prev.tieWinnerIndex) ? prev.tieWinnerIndex : null;
        if (Array.isArray(prev.rounds) && prev.rounds.length === 4) {
          state.rounds = prev.rounds;
        }
        state.scores = prev.scores;
        state.manualOffsets = Array.isArray(prev.manualOffsets)
          ? prev.manualOffsets
          : [0, 0, 0, 0, 0];
        state.activeRound = prev.activeRound ?? null;
        state.lastUpdate = {
          roundId: null,
          playerIndex: null,
          delta: 0,
          timestamp: Date.now(),
        };
        room.updatedAt = Date.now();
        persistRooms();
        broadcastToRoom(roomId, getPublicPayload(roomId, room, { type: 'history:undo' }));
      } catch (err) {
        console.warn('Undo failed:', err.message);
      }
      break;
    }

    case 'state:reset': {
      const keepNames = msg.keepNames !== false;
      pushHistory(room);
      const fresh = createDefaultState();
      if (keepNames) {
        fresh.contestants = state.contestants;
      }
      fresh.hasFifthPlayer = state.hasFifthPlayer;
      fresh.rounds = state.rounds;
      room.state = fresh;
      room.updatedAt = Date.now();
      persistRooms();
      broadcastToRoom(roomId, getPublicPayload(roomId, room, { type: 'state:reset' }));
      break;
    }

    default:
      break;
  }
}

wss.on('connection', (ws, req) => {
  let roomId = '';
  try {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    roomId = (parsedUrl.searchParams.get('roomid') || '').trim();
  } catch {
    roomId = '';
  }

  if (!isValidRoomId(roomId)) {
    ws.send(
      JSON.stringify({
        type: 'error',
        code: 'INVALID_ROOM',
        message: 'Thiếu hoặc sai mã phòng 6 chữ số (?roomid=XXXXXX).',
      })
    );
    ws.close(4000, 'Invalid roomid');
    return;
  }

  ws.isAlive = true;
  ws.roomId = roomId;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  const room = getOrCreateRoom(roomId);
  ws.send(JSON.stringify(getPublicPayload(roomId, room, { type: 'init' })));

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg?.type === 'ping') {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
        return;
      }
      handleAction(ws.roomId, msg);
    } catch {
      // Ignore malformed JSON messages
    }
  });
});

// Keep-alive heartbeat to prevent Render / proxy idle WebSocket timeouts
const heartbeatInterval = setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      client.terminate();
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, 25000);

wss.on('close', () => {
  clearInterval(heartbeatInterval);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Scoreboard server listening on http://0.0.0.0:${PORT}`);
  console.log(`- Viewer:     http://localhost:${PORT}/Viewer.html?roomid=123456`);
  console.log(`- Projector:  http://localhost:${PORT}/Projector.html?roomid=123456`);
  console.log(`- Controller: http://localhost:${PORT}/Controller.html?roomid=123456`);
});
