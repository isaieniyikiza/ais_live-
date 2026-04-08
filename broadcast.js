

// ── Config ────────────────────────────────────────────────────────────────────
const RTC_CONFIG = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ],
};

let selectedQuality = { w: 1920, h: 1080, fps: 30 };

// ── State ─────────────────────────────────────────────────────────────────────
let ws = null;
let localStream = null;
let streamActive = false;
let micMuted = false;
let camMuted = false;
let reconnectTimer = null;
let timerInterval = null;
let streamStartedAt = null;
const peers = new Map();
const pendingViewers = new Set();
const viewerNames = new Map();

// ── DOM refs ──────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const preview = $('preview'), previewWrap = $('previewWrap');
const hudBadge = $('hudBadge'), hudLabel = $('hudLabel'), hudViewers = $('hudViewers');
const statViewers = $('statViewers'), statCamera = $('statCamera'), statStream = $('statStream');
const socketBadge = $('socketBadge'), socketBadgeLabel = $('socketBadgeLabel');
const broadcastBadge = $('broadcastBadge'), broadcastBadgeLabel = $('broadcastBadgeLabel');
const connBar = $('connBar');
const goLiveBtn = $('goLiveBtn');
const startCamBtn = $('startCamBtn'), stopCamBtn = $('stopCamBtn');
const muteMicBtn = $('muteMicBtn'), muteVidBtn = $('muteVidBtn');
const titleInput = $('titleInput'), streamTitleDisplay = $('streamTitleDisplay');
const viewerList = $('viewerList'), chatMessages = $('chatMessages'), logList = $('logList');
const chatInput = $('chatInput'), sendBtn = $('sendBtn');
const viewerLink = $('viewerLink'), copyBtn = $('copyBtn'), openBtn = $('openBtn');
const timer = $('timer');

viewerLink.value = `${location.origin}/view.html`;

// ── Logging ───────────────────────────────────────────────────────────────────
function addLog(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = `log-entry ${type}`;
  const t = new Date().toLocaleTimeString('en-US', { hour12: false });
  el.textContent = `[${t}] ${msg}`;
  logList.prepend(el);
  while (logList.children.length > 60) logList.removeChild(logList.lastChild);
}

// ── Timer ─────────────────────────────────────────────────────────────────────
function startTimer() {
  streamStartedAt = Date.now();
  timer.classList.add('running');
  timerInterval = setInterval(() => {
    const s = Math.floor((Date.now() - streamStartedAt) / 1000);
    const h = String(Math.floor(s / 3600)).padStart(2, '0');
    const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    const sec = String(s % 60).padStart(2, '0');
    timer.textContent = `${h}:${m}:${sec}`;
  }, 1000);
}

function stopTimer() {
  clearInterval(timerInterval);
  timer.textContent = '00:00:00';
  timer.classList.remove('running');
}

// ── UI Update ─────────────────────────────────────────────────────────────────
function updateUI(viewerCount = null) {
  const camOn = Boolean(localStream);
  const count = viewerCount !== null ? viewerCount : parseInt(statViewers.textContent) || 0;

  statCamera.textContent = camOn ? 'Ready' : 'Off';
  statCamera.className = `stat-value ${camOn ? 'green' : ''}`;
  statStream.textContent = streamActive ? 'Live' : camOn ? 'Standby' : 'Idle';
  statStream.className = `stat-value ${streamActive ? 'live' : ''}`;
  statViewers.textContent = count;
  hudViewers.textContent = count;

  hudBadge.className = `hud-badge ${streamActive ? 'is-live' : ''}`;
  hudLabel.textContent = streamActive ? 'LIVE' : 'OFFLINE';

  broadcastBadge.className = `badge ${streamActive ? 'badge-live' : camOn ? 'badge-ready' : 'badge-offline'}`;
  broadcastBadgeLabel.textContent = streamActive ? 'Live' : camOn ? 'Ready' : 'Offline';

  streamTitleDisplay.textContent = titleInput.value || '—';

  goLiveBtn.disabled = !camOn || !ws || ws.readyState !== WebSocket.OPEN;
  goLiveBtn.className = `go-live-btn ${streamActive ? 'stop-mode' : ''}`;
  goLiveBtn.innerHTML = streamActive ? '<span>⏹</span> Stop Stream' : '<span>🔴</span> Go Live';

  startCamBtn.disabled = camOn;
  stopCamBtn.disabled = !camOn;
  muteMicBtn.disabled = !camOn;
  muteVidBtn.disabled = !camOn;

  if (camOn) {
    muteMicBtn.innerHTML = `<span class="ctrl-icon">${micMuted ? '🔇' : '🎤'}</span> ${micMuted ? 'Unmute Mic' : 'Mute Mic'}`;
    muteVidBtn.innerHTML = `<span class="ctrl-icon">${camMuted ? '🙈' : '👁'}</span> ${camMuted ? 'Show Cam' : 'Hide Cam'}`;
  }
}

// ── Viewer list ───────────────────────────────────────────────────────────────
function renderViewerList() {
  if (viewerNames.size === 0) {
    viewerList.innerHTML = `<div class="empty-state"><div class="empty-icon">👥</div><span>No viewers connected</span></div>`;
    return;
  }
  viewerList.innerHTML = '';
  for (const [id, name] of viewerNames) {
    const el = document.createElement('div');
    el.className = 'viewer-item';
    el.innerHTML = `
      <div>
        <div class="viewer-name">${name}</div>
        <div class="viewer-id">${id}</div>
      </div>
      <button class="kick-btn" data-id="${id}">Kick</button>
    `;
    el.querySelector('.kick-btn').onclick = () => {
      send({ type: 'kick-viewer', viewerId: id });
      addLog(`Kicked viewer ${id}`, 'warn');
    };
    viewerList.appendChild(el);
  }
}

// ── Chat ──────────────────────────────────────────────────────────────────────
function addChatMessage(msg) {
  const el = document.createElement('div');
  el.className = `chat-msg ${msg.role === 'broadcaster' ? 'broadcaster-msg' : ''}`;
  const t = new Date(msg.ts).toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' });
  el.innerHTML = `
    <div class="chat-author ${msg.role === 'broadcaster' ? 'broadcaster' : 'viewer'}">
      ${msg.name}
      <span class="chat-time">${t}</span>
    </div>
    ${msg.text}
  `;
  chatMessages.appendChild(el);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function sendChat() {
  const text = chatInput.value.trim();
  if (!text) return;
  send({ type: 'chat', text });
  chatInput.value = '';
}

// ── WebSocket ─────────────────────────────────────────────────────────────────
function send(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(payload));
}

function setSocketState(label, connected) {
  socketBadge.className = `badge ${connected ? 'badge-ready' : 'badge-offline'}`;
  socketBadgeLabel.textContent = label;
  connBar.className = `conn-bar ${connected ? 'connected' : 'error'}`;
}

function connectSocket() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}`);
  setSocketState('Connecting…', false);

  ws.onopen = () => {
    setSocketState('Connected', true);
    addLog('WebSocket connected', 'success');
    send({ type: 'register', role: 'broadcaster', title: titleInput.value });
  };

  ws.onmessage = async (evt) => {
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }
    await handleMessage(msg);
  };

  ws.onclose = () => {
    setSocketState('Reconnecting…', false);
    addLog('WebSocket disconnected. Reconnecting…', 'warn');
    closeAllPeers();
    updateUI();
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectSocket, 2000);
  };

  ws.onerror = () => addLog('WebSocket error', 'error');
}

async function handleMessage(msg) {
  switch (msg.type) {
    case 'registered':
      viewerNames.clear();
      (msg.waitingViewers || []).forEach(id => pendingViewers.add(id));
      renderViewerList();
      addLog(`Registered as broadcaster (${msg.viewerCount} viewers)`, 'success');
      if (localStream) { send({ type: 'broadcast-state', active: streamActive, title: titleInput.value }); flushPendingViewers(); }
      updateUI(msg.viewerCount);
      if (msg.chatHistory) msg.chatHistory.forEach(addChatMessage);
      break;

    case 'viewer-joined':
      viewerNames.set(msg.viewerId, msg.name || msg.viewerId);
      pendingViewers.add(msg.viewerId);
      renderViewerList();
      addLog(`${msg.name || msg.viewerId} joined`, 'success');
      flushPendingViewers();
      break;

    case 'viewer-left':
      viewerNames.delete(msg.viewerId);
      pendingViewers.delete(msg.viewerId);
      closePeer(msg.viewerId);
      renderViewerList();
      addLog(`${msg.viewerId} left`);
      break;

    case 'viewer-rename':
      viewerNames.set(msg.viewerId, msg.name);
      renderViewerList();
      break;

    case 'viewer-list':
      (msg.viewerIds || []).forEach(id => { pendingViewers.add(id); });
      flushPendingViewers();
      break;

    case 'viewer-count':
      updateUI(msg.viewerCount);
      break;

    case 'stream-status':
      updateUI(msg.viewerCount);
      break;

    case 'signal':
      await handleSignal(msg);
      break;

    case 'chat':
      addChatMessage(msg);
      break;

    case 'error':
      addLog(`Server: ${msg.error}`, 'error');
      break;

    default:
      addLog(`Unhandled: ${msg.type}`);
  }
}

// ── WebRTC ────────────────────────────────────────────────────────────────────
function closePeer(viewerId) {
  const pc = peers.get(viewerId);
  if (!pc) return;
  pc.onicecandidate = null; pc.onconnectionstatechange = null; pc.close();
  peers.delete(viewerId);
}

function closeAllPeers() { for (const id of peers.keys()) closePeer(id); }

function buildPeer(viewerId) {
  closePeer(viewerId);
  const pc = new RTCPeerConnection(RTC_CONFIG);
  if (localStream) localStream.getTracks().forEach(t => pc.addTrack(t, localStream));

  pc.onicecandidate = ({ candidate }) => {
    if (candidate) send({ type: 'signal', viewerId, candidate });
  };

  pc.onconnectionstatechange = () => {
    addLog(`Peer ${viewerId}: ${pc.connectionState}`);
    if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) closePeer(viewerId);
  };

  peers.set(viewerId, pc);
  return pc;
}

async function createOffer(viewerId) {
  if (!localStream) { pendingViewers.add(viewerId); return; }
  try {
    const pc = buildPeer(viewerId);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    send({ type: 'signal', viewerId, description: pc.localDescription });
    addLog(`Offer sent to ${viewerId}`);
  } catch (e) { addLog(`Offer failed for ${viewerId}: ${e.message}`, 'error'); }
}

function flushPendingViewers() {
  if (!localStream) return;
  const ids = Array.from(pendingViewers);
  pendingViewers.clear();
  ids.forEach(createOffer);
}

async function handleSignal(msg) {
  const pc = peers.get(msg.viewerId);
  if (!pc) { addLog(`Signal for unknown viewer ${msg.viewerId}`, 'warn'); return; }
  try {
    if (msg.description) { await pc.setRemoteDescription(msg.description); addLog(`Answer received from ${msg.viewerId}`); }
    if (msg.candidate) await pc.addIceCandidate(msg.candidate);
  } catch (e) { addLog(`Signal error (${msg.viewerId}): ${e.message}`, 'error'); }
}

// ── Camera ────────────────────────────────────────────────────────────────────
async function startCamera() {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: selectedQuality.w }, height: { ideal: selectedQuality.h }, frameRate: { ideal: selectedQuality.fps, max: selectedQuality.fps } },
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, sampleRate: 48000 },
    });
    preview.srcObject = localStream;
    micMuted = false; camMuted = false;
    addLog(`Camera started at ${selectedQuality.w}×${selectedQuality.h}@${selectedQuality.fps}fps`, 'success');
    updateUI();
  } catch (e) {
    addLog(`Camera error: ${e.message}`, 'error');
    setSocketState('Camera blocked', false);
  }
}

function stopCamera() {
  if (streamActive) stopStream();
  if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; }
  preview.srcObject = null;
  addLog('Camera stopped');
  updateUI();
}

function toggleMic() {
  if (!localStream) return;
  micMuted = !micMuted;
  localStream.getAudioTracks().forEach(t => t.enabled = !micMuted);
  addLog(`Mic ${micMuted ? 'muted' : 'unmuted'}`);
  updateUI();
}

function toggleCam() {
  if (!localStream) return;
  camMuted = !camMuted;
  localStream.getVideoTracks().forEach(t => t.enabled = !camMuted);
  addLog(`Camera ${camMuted ? 'hidden' : 'shown'}`);
  updateUI();
}

// ── Stream ────────────────────────────────────────────────────────────────────
function goLive() {
  if (streamActive) { stopStream(); return; }
  if (!localStream) return;
  streamActive = true;
  send({ type: 'broadcast-state', active: true, title: titleInput.value });
  send({ type: 'sync-viewers' });
  flushPendingViewers();
  startTimer();
  addLog('Stream started', 'success');
  updateUI();
}

function stopStream() {
  if (!streamActive) return;
  streamActive = false;
  closeAllPeers();
  pendingViewers.clear();
  send({ type: 'broadcast-state', active: false });
  stopTimer();
  addLog('Stream stopped', 'warn');
  updateUI();
}

// ── Tabs ──────────────────────────────────────────────────────────────────────
document.querySelectorAll('.tab').forEach(tab => {
  tab.onclick = () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
    tab.classList.add('active');
    $('tab-' + tab.dataset.tab).classList.add('active');
  };
});

// ── Quality buttons ───────────────────────────────────────────────────────────
document.querySelectorAll('.q-btn').forEach(btn => {
  btn.onclick = () => {
    if (localStream) { addLog('Stop camera before changing quality', 'warn'); return; }
    document.querySelectorAll('.q-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    selectedQuality = { w: +btn.dataset.w, h: +btn.dataset.h, fps: +btn.dataset.fps };
    addLog(`Quality set to ${btn.dataset.w}×${btn.dataset.h}@${btn.dataset.fps}fps`);
  };
});

// ── Events ────────────────────────────────────────────────────────────────────
startCamBtn.onclick = startCamera;
stopCamBtn.onclick = stopCamera;
muteMicBtn.onclick = toggleMic;
muteVidBtn.onclick = toggleCam;
goLiveBtn.onclick = goLive;
sendBtn.onclick = sendChat;
chatInput.onkeydown = e => { if (e.key === 'Enter') sendChat(); };

copyBtn.onclick = async () => {
  try { await navigator.clipboard.writeText(viewerLink.value); addLog('Link copied!', 'success'); }
  catch { addLog('Copy failed', 'error'); }
};
openBtn.onclick = () => window.open(viewerLink.value, '_blank', 'noopener');

titleInput.oninput = () => { streamTitleDisplay.textContent = titleInput.value || '—'; };

window.onbeforeunload = () => {
  stopStream(); stopCamera();
  if (ws && ws.readyState === WebSocket.OPEN) ws.close();
};

// ── Init ──────────────────────────────────────────────────────────────────────
updateUI();
connectSocket();