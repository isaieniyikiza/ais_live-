/**
 * LiveStream Signaling Server
 * WebSocket-based WebRTC signaling + HTTP health/status endpoints
 * Run: node server.js
 * Env: PORT, HOST, HEARTBEAT_INTERVAL_MS
 */

const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_INTERVAL_MS) || 25000;

const app = express();
app.disable('x-powered-by');
app.use(express.json());

const server = http.createServer(app);
const wss = new WebSocket.Server({ server, perMessageDeflate: false });

// Serve static files from same directory
app.use(express.static(__dirname, { extensions: ['html'] }));

// ─── State ────────────────────────────────────────────────────────────────────
let broadcaster = null;
let broadcastActive = false;
let broadcastTitle = 'Live Stream';
let broadcastStartedAt = null;
let nextViewerId = 1;
const viewers = new Map();       // viewerId → ws
const chatHistory = [];          // last 50 messages
const MAX_CHAT = 50;

// ─── Helpers ─────────────────────────────────────────────────────────────────
function log(event, details = {}) {
  const pairs = Object.entries(details)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${v}`);
  console.log(`[${new Date().toISOString()}] ${event}${pairs.length ? ' ' + pairs.join(' ') : ''}`);
}

function isOpen(ws) { return ws && ws.readyState === WebSocket.OPEN; }

function send(ws, payload) {
  if (!isOpen(ws)) return false;
  try { ws.send(JSON.stringify(payload)); return true; } catch { return false; }
}

function broadcast(payload, exclude = null) {
  if (isOpen(broadcaster) && broadcaster !== exclude) send(broadcaster, payload);
  for (const v of viewers.values()) if (v !== exclude) send(v, payload);
}

function streamStatus() {
  return {
    type: 'stream-status',
    broadcasterOnline: isOpen(broadcaster),
    broadcastActive,
    broadcastTitle,
    broadcastStartedAt,
    viewerCount: viewers.size,
  };
}

function pushStreamStatus(target = null) {
  const p = streamStatus();
  if (target) { send(target, p); return; }
  broadcast(p);
}

// ─── Registration ─────────────────────────────────────────────────────────────
function registerBroadcaster(ws, payload) {
  if (isOpen(broadcaster) && broadcaster !== ws) {
    send(ws, { type: 'error', error: 'A broadcaster is already active.' });
    ws.close(4009, 'Broadcaster slot taken');
    return;
  }
  broadcaster = ws;
  ws.role = 'broadcaster';
  broadcastActive = false;
  if (payload.title) broadcastTitle = payload.title.slice(0, 120);

  send(ws, {
    type: 'registered',
    role: 'broadcaster',
    viewerCount: viewers.size,
    waitingViewers: Array.from(viewers.keys()),
    chatHistory: chatHistory.slice(-20),
  });
  pushStreamStatus();
  log('broadcaster_registered');
}

function registerViewer(ws) {
  const viewerId = `v${nextViewerId++}`;
  ws.role = 'viewer';
  ws.viewerId = viewerId;
  ws.name = `Guest ${nextViewerId - 1}`;
  viewers.set(viewerId, ws);

  send(ws, {
    type: 'registered',
    role: 'viewer',
    viewerId,
    name: ws.name,
    broadcasterOnline: isOpen(broadcaster),
    broadcastActive,
    broadcastTitle,
    broadcastStartedAt,
    viewerCount: viewers.size,
    chatHistory: chatHistory.slice(-30),
  });

  if (isOpen(broadcaster)) {
    send(broadcaster, { type: 'viewer-joined', viewerId, name: ws.name });
  }
  pushStreamStatus();
  log('viewer_registered', { viewerId, total: viewers.size });
}

// ─── Viewer removal ───────────────────────────────────────────────────────────
function removeViewer(ws) {
  if (!ws.viewerId || !viewers.has(ws.viewerId)) return;
  viewers.delete(ws.viewerId);
  if (isOpen(broadcaster)) {
    send(broadcaster, { type: 'viewer-left', viewerId: ws.viewerId });
  }
  pushStreamStatus();
  log('viewer_removed', { viewerId: ws.viewerId, total: viewers.size });
}

// ─── Chat ─────────────────────────────────────────────────────────────────────
function handleChat(ws, payload) {
  const text = (payload.text || '').trim().slice(0, 300);
  if (!text) return;

  const msg = {
    type: 'chat',
    from: ws.viewerId || 'broadcaster',
    name: ws.name || 'Broadcaster',
    role: ws.role,
    text,
    ts: Date.now(),
  };
  chatHistory.push(msg);
  if (chatHistory.length > MAX_CHAT) chatHistory.shift();
  broadcast(msg);
}

// ─── Signaling ────────────────────────────────────────────────────────────────
function forwardFromBroadcaster(ws, payload) {
  if (ws !== broadcaster) { send(ws, { type: 'error', error: 'Forbidden.' }); return; }
  const target = viewers.get(payload.viewerId);
  if (!isOpen(target)) { send(ws, { type: 'error', error: `Viewer ${payload.viewerId} gone.` }); return; }
  send(target, {
    type: 'signal',
    viewerId: payload.viewerId,
    description: payload.description || null,
    candidate: payload.candidate || null,
  });
}

function forwardFromViewer(ws, payload) {
  if (!isOpen(broadcaster)) { send(ws, { type: 'error', error: 'Broadcaster offline.' }); return; }
  send(broadcaster, {
    type: 'signal',
    viewerId: ws.viewerId,
    description: payload.description || null,
    candidate: payload.candidate || null,
  });
}

// ─── Message router ───────────────────────────────────────────────────────────
function handleMessage(ws, raw) {
  let p;
  try { p = JSON.parse(raw.toString()); } catch {
    send(ws, { type: 'error', error: 'Invalid JSON.' }); return;
  }

  switch (p.type) {
    case 'register':
      if (p.role === 'broadcaster') registerBroadcaster(ws, p);
      else if (p.role === 'viewer') registerViewer(ws);
      else send(ws, { type: 'error', error: 'Unknown role.' });
      break;

    case 'broadcast-state':
      if (ws !== broadcaster) { send(ws, { type: 'error', error: 'Forbidden.' }); return; }
      broadcastActive = Boolean(p.active);
      if (p.title) broadcastTitle = p.title.slice(0, 120);
      broadcastStartedAt = broadcastActive ? (broadcastStartedAt || Date.now()) : null;
      pushStreamStatus();
      log('broadcast_state', { active: broadcastActive });
      break;

    case 'sync-viewers':
      if (ws !== broadcaster) { send(ws, { type: 'error', error: 'Forbidden.' }); return; }
      send(ws, { type: 'viewer-list', viewerIds: Array.from(viewers.keys()) });
      break;

    case 'kick-viewer':
      if (ws !== broadcaster) { send(ws, { type: 'error', error: 'Forbidden.' }); return; }
      { const v = viewers.get(p.viewerId); if (isOpen(v)) { send(v, { type: 'kicked' }); v.close(4000, 'Kicked'); } }
      break;

    case 'set-name':
      if (ws.role === 'viewer') {
        ws.name = (p.name || '').trim().slice(0, 40) || ws.name;
        send(ws, { type: 'name-set', name: ws.name });
        if (isOpen(broadcaster)) send(broadcaster, { type: 'viewer-rename', viewerId: ws.viewerId, name: ws.name });
      }
      break;

    case 'signal':
      if (ws === broadcaster) forwardFromBroadcaster(ws, p);
      else forwardFromViewer(ws, p);
      break;

    case 'chat':
      handleChat(ws, p);
      break;

    case 'ping':
      send(ws, { type: 'pong', ts: Date.now() });
      break;

    default:
      send(ws, { type: 'error', error: `Unknown type: ${p.type}` });
  }
}

// ─── WS lifecycle ─────────────────────────────────────────────────────────────
wss.on('connection', (ws, req) => {
  ws.role = 'guest';
  ws.viewerId = null;
  ws.isAlive = true;
  ws.name = 'Guest';
  log('socket_connected', { ip: req.socket.remoteAddress });

  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (msg, isBinary) => {
    if (isBinary) { send(ws, { type: 'error', error: 'Binary unsupported.' }); return; }
    handleMessage(ws, msg);
  });
  ws.on('close', () => {
    if (ws === broadcaster) {
      broadcaster = null;
      broadcastActive = false;
      broadcastStartedAt = null;
      pushStreamStatus();
      log('broadcaster_disconnected');
    } else {
      removeViewer(ws);
    }
  });
  ws.on('error', (e) => log('socket_error', { role: ws.role, err: e.message }));
});

// ─── Heartbeat ────────────────────────────────────────────────────────────────
const hb = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_MS);
hb.unref();

// ─── HTTP endpoints ───────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({
  status: 'ok',
  broadcasterOnline: isOpen(broadcaster),
  broadcastActive,
  viewerCount: viewers.size,
  uptime: process.uptime(),
}));

app.get('/status', (_req, res) => res.json({
  broadcasterOnline: isOpen(broadcaster),
  broadcastActive,
  broadcastTitle,
  broadcastStartedAt,
  viewerCount: viewers.size,
  viewerIds: Array.from(viewers.keys()),
}));

// ─── Start ────────────────────────────────────────────────────────────────────
server.listen(PORT, HOST, () => {
  log('server_started', { url: `http://${HOST}:${PORT}` });
  console.log('\n  Broadcaster: http://localhost:' + PORT + '/broadcast.html');
  console.log('  Viewer:      http://localhost:' + PORT + '/view.html\n');
});