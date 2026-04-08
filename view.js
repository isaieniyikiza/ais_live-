
const RTC_CONFIG = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ],
};

// State
let ws = null, peer = null, viewerId = null, myName = '';
let reconnectTimer = null, durInterval = null;
let notifOpen = false, unread = 0, chatCount = 0;
const pendingCandidates = [];
const notifs = [];

// DOM helpers
const $ = id => document.getElementById(id);

// ── Join ──────────────────────────────────────────────────────────────────────
function doJoin() {
  const v = $('joinName').value.trim();
  if (!v) {
    $('joinName').classList.add('error');
    showToast('Please enter your name', 'error', '⚠️');
    setTimeout(() => $('joinName').classList.remove('error'), 1500);
    $('joinName').focus();
    return;
  }
  myName = v;
  enterApp();
}

function doGuest() {
  myName = `Guest ${Math.floor(Math.random()*9000)+1000}`;
  enterApp();
}

function enterApp() {
  $('joinScreen').classList.add('leaving');
  setTimeout(() => {
    $('joinScreen').style.display = 'none';
    $('app').classList.add('visible');
    const ini = myName.split(' ').slice(0,2).map(w=>w[0]).join('').toUpperCase() || '?';
    $('userAvatar').textContent = ini;
    $('userAvatarName').textContent = myName;
    connectSocket();
    showToast(`Welcome, ${myName}!`, 'gold', '👋');
  }, 600);
}

function changeName() {
  const n = prompt('Change display name:', myName);
  if (n && n.trim()) {
    myName = n.trim().slice(0,40);
    const ini = myName.split(' ').slice(0,2).map(w=>w[0]).join('').toUpperCase() || '?';
    $('userAvatar').textContent = ini;
    $('userAvatarName').textContent = myName;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type:'set-name', name:myName }));
    showToast(`Name updated to "${myName}"`, 'green', '✓');
  }
}

// ── Notifications ──────────────────────────────────────────────────────────────
function pushNotif(html, type='viewer', icon='🔔') {
  notifs.unshift({ html, type, icon });
  if (notifs.length > 20) notifs.pop();
  unread++;
  const b = $('notifBadge');
  b.textContent = unread > 9 ? '9+' : unread;
  b.classList.add('on');
  renderNotifs();
}

function renderNotifs() {
  const el = $('notifItems');
  if (!notifs.length) { el.innerHTML = '<div class="notif-empty">No notifications yet</div>'; return; }
  el.innerHTML = '';
  notifs.slice(0,10).forEach(n => {
    const d = document.createElement('div');
    d.className = 'notif-item';
    d.innerHTML = `<div class="notif-icon ev-${n.type}">${n.icon}</div><div class="notif-text">${n.html}</div>`;
    el.appendChild(d);
  });
}

function toggleNotif() {
  notifOpen = !notifOpen;
  $('notifPanel').classList.toggle('open', notifOpen);
  if (notifOpen) { unread = 0; $('notifBadge').classList.remove('on'); }
}

function clearNotifs() { notifs.length = 0; unread = 0; $('notifBadge').classList.remove('on'); renderNotifs(); }

document.addEventListener('click', e => {
  if (notifOpen && !$('notifPanel').contains(e.target) && !$('notifBtn').contains(e.target)) {
    notifOpen = false; $('notifPanel').classList.remove('open');
  }
});

// ── Toast ─────────────────────────────────────────────────────────────────────
function showToast(msg, type='info', icon='•') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `<span class="toast-icon">${icon}</span>${msg}`;
  $('toastStack').appendChild(el);
  setTimeout(() => { el.classList.add('removing'); setTimeout(() => el.remove(), 260); }, 3200);
}

// ── Duration ──────────────────────────────────────────────────────────────────
function startDur(t) {
  clearInterval(durInterval);
  durInterval = setInterval(() => {
    const s = Math.floor((Date.now()-t)/1000);
    const h=Math.floor(s/3600), m=String(Math.floor((s%3600)/60)).padStart(2,'0'), sc=String(s%60).padStart(2,'0');
    $('durVal').textContent = h ? `${h}:${m}:${sc}` : `${m}:${sc}`;
  }, 1000);
}
function stopDur() { clearInterval(durInterval); $('durVal').textContent = '—'; }

// ── Stream status ─────────────────────────────────────────────────────────────
function updateStatus(msg) {
  const c = msg.viewerCount || 0;
  $('hudViewers').textContent = c; $('vcVal').textContent = c;
  $('joinViewerCount').textContent = `${c} watching`;

  const title = msg.broadcastTitle || 'Live Stream';
  $('topStreamName').textContent = title;
  $('hudTitle').textContent = title;
  $('ibTitle').textContent = title;

  if (msg.broadcastActive) {
    $('statusPill').className = 'status-pill live'; $('statusPillTxt').textContent = 'Live';
    $('hudChip').className = 'hud-live-chip live'; $('hudChipTxt').textContent = 'LIVE';
    $('ibSub').textContent = 'Stream is live now';
    $('playerOuter').classList.add('is-live');
    if (msg.broadcastStartedAt) startDur(msg.broadcastStartedAt);
  } else if (msg.broadcasterOnline) {
    $('statusPill').className = 'status-pill soon'; $('statusPillTxt').textContent = 'Soon';
    $('hudChip').className = 'hud-live-chip'; $('hudChipTxt').textContent = 'SOON';
    $('ibSub').textContent = 'Broadcaster is getting ready…';
    $('playerOuter').classList.remove('is-live');
    stopDur(); closePeer(); $('player').srcObject = null;
    showOverlay('Getting Ready', 'The broadcaster is online and about to go live.', false);
  } else {
    $('statusPill').className = 'status-pill offline'; $('statusPillTxt').textContent = 'Offline';
    $('hudChip').className = 'hud-live-chip'; $('hudChipTxt').textContent = 'OFFLINE';
    $('ibSub').textContent = 'Offline — no live stream';
    $('playerOuter').classList.remove('is-live');
    stopDur(); closePeer(); $('player').srcObject = null;
    showOverlay('Waiting for Broadcast', "No live stream right now. You'll connect automatically.", false);
  }
}

function showOverlay(title, sub, play) {
  $('wTitle').textContent = title; $('wSub').textContent = sub;
  $('wPlayBtn').classList.toggle('show', play);
  $('waitingOverlay').classList.remove('hidden');
}
function hideOverlay() { $('waitingOverlay').classList.add('hidden'); }

async function tryPlay() {
  try { await $('player').play(); hideOverlay(); }
  catch { showOverlay('Tap to Play', 'Your browser needs a tap to enable audio.', true); }
}

// ── Chat ──────────────────────────────────────────────────────────────────────
function addChat(msg) {
  const isMe = msg.from === viewerId;
  const isBr = msg.role === 'broadcaster';
  const el = document.createElement('div');
  el.className = `chat-msg${isBr?' broadcaster':isMe?' mine':''}`;
  const t = new Date(msg.ts).toLocaleTimeString('en-US',{hour:'2-digit',minute:'2-digit',hour12:false});
  const nc = isBr ? 'host' : isMe ? 'mine' : '';
  el.innerHTML = `
    <div class="msg-head">
      <span><span class="msg-name ${nc}">${msg.name}${isMe?' (you)':''}</span>${isBr?'<span class="msg-host-tag">HOST</span>':''}</span>
      <span class="msg-time">${t}</span>
    </div>${msg.text}`;
  $('chatMsgs').appendChild(el);
  $('chatMsgs').scrollTop = $('chatMsgs').scrollHeight;
  chatCount++;
  $('chatBadge').textContent = chatCount;
  if (isBr) pushNotif(`<strong>Broadcaster:</strong> ${msg.text.slice(0,60)}`, 'chat', '💬');
}

function addSys(txt) {
  const el = document.createElement('div');
  el.className = 'sys-msg'; el.textContent = txt;
  $('chatMsgs').appendChild(el);
  $('chatMsgs').scrollTop = $('chatMsgs').scrollHeight;
}

function sendChat() {
  const t = $('chatInput').value.trim();
  if (!t || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type:'chat', text:t }));
  $('chatInput').value = '';
}

// ── WebRTC ────────────────────────────────────────────────────────────────────
function closePeer() {
  if (!peer) return;
  peer.ontrack = peer.onicecandidate = peer.onconnectionstatechange = null;
  peer.close(); peer = null; pendingCandidates.length = 0;
}

function buildPeer() {
  closePeer();
  peer = new RTCPeerConnection(RTC_CONFIG);
  peer.ontrack = e => {
    $('player').srcObject = e.streams[0];
    addSys('📡 Stream connected');
    tryPlay();
  };
  peer.onicecandidate = ({candidate}) => {
    if (candidate && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({type:'signal',candidate}));
  };
  peer.onconnectionstatechange = () => {
    if (peer.connectionState === 'connected') showToast('Connected to stream!','green','✓');
    if (['failed','disconnected','closed'].includes(peer.connectionState))
      showOverlay('Connection Dropped','Reconnecting to the broadcaster…',false);
  };
  return peer;
}

async function handleSignal(msg) {
  try {
    if (msg.description?.type === 'offer') {
      const pc = buildPeer();
      await pc.setRemoteDescription(msg.description);
      const ans = await pc.createAnswer();
      await pc.setLocalDescription(ans);
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({type:'signal',description:pc.localDescription}));
      for (const c of pendingCandidates) await pc.addIceCandidate(c);
      pendingCandidates.length = 0;
    }
    if (msg.candidate) { if (peer) await peer.addIceCandidate(msg.candidate); else pendingCandidates.push(msg.candidate); }
  } catch(e) { console.error(e); }
}

// ── WebSocket ─────────────────────────────────────────────────────────────────
function connectSocket() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}`);

  ws.onopen = () => {
    ws.send(JSON.stringify({type:'register',role:'viewer'}));
  };

  ws.onmessage = async evt => {
    let msg; try { msg = JSON.parse(evt.data); } catch { return; }
    switch (msg.type) {
      case 'registered':
        viewerId = msg.viewerId;
        if (myName) ws.send(JSON.stringify({type:'set-name',name:myName}));
        updateStatus({ broadcasterOnline:msg.broadcasterOnline, broadcastActive:msg.broadcastActive,
          broadcastTitle:msg.broadcastTitle, broadcastStartedAt:msg.broadcastStartedAt, viewerCount:msg.viewerCount });
        if (msg.chatHistory?.length) { addSys('— Recent messages —'); msg.chatHistory.forEach(addChat); addSys('— Now —'); }
        break;
      case 'stream-status': {
        const wasLive = $('statusPill').classList.contains('live');
        updateStatus(msg);
        if (!wasLive && msg.broadcastActive) {
          showToast('Stream is now LIVE!','gold','🔴');
          pushNotif('<strong>Stream started!</strong> The broadcaster is now live.','live','🔴');
        } else if (wasLive && !msg.broadcastActive) {
          showToast('Stream has ended','info','⏹');
          pushNotif('<strong>Stream ended.</strong> The broadcaster stopped the stream.','live','⏹');
        }
        break;
      }
      case 'signal': await handleSignal(msg); break;
      case 'chat': addChat(msg); break;
      case 'kicked':
        showOverlay('You Were Removed','The broadcaster has removed you from this stream.',false);
        ws.close(); showToast('You were kicked','error','⛔');
        pushNotif('<strong>Removed:</strong> The broadcaster removed you.','live','⛔');
        break;
      case 'name-set':
        myName = msg.name; $('userAvatarName').textContent = myName; break;
      case 'error': showToast(msg.error,'error','⚠️'); break;
    }
  };

  ws.onclose = () => {
    closePeer(); showToast('Reconnecting…','info','↺');
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectSocket, 2000);
  };
}

function manualReconnect() {
  clearTimeout(reconnectTimer);
  if (ws?.readyState === WebSocket.OPEN) ws.close(); else connectSocket();
  showToast('Reconnecting…','info','↺');
}

// ── Events ────────────────────────────────────────────────────────────────────
$('chatInput').addEventListener('keydown', e => { if (e.key==='Enter') sendChat(); });
$('joinName').addEventListener('keydown', e => { if (e.key==='Enter') doJoin(); });
window.addEventListener('beforeunload', () => { closePeer(); ws?.close(); });
setTimeout(() => $('joinName').focus(), 400);