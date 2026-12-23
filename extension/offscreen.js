// Owns the WebSocket to the hub. Lives in the offscreen document so the
// connection survives service worker shutdowns. Reconnects with a 3s backoff
// forever and reports every status change to the service worker.

const RECONNECT_MS = 3000;
const DEFAULT_HUB_URL = 'ws://127.0.0.1:9010';

let hubUrl = DEFAULT_HUB_URL;
let ws = null;
let reconnectTimer = null;
let helloSent = false;

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.target !== 'offscreen') return;
  if (message.cmd === 'connect') {
    if (message.url !== hubUrl || !ws || ws.readyState > WebSocket.OPEN) {
      hubUrl = message.url;
      reconnect();
    } else if (ws.readyState === WebSocket.OPEN) {
      // Same URL, already connected: the service worker probably restarted
      // and lost its status; re-report so it catches up.
      report(true);
    }
  } else if (message.cmd === 'send') {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      const p = message.payload;
      // A dropped chat has no timeout covering it (unlike tool_results);
      // surface the failure to the panel instead of losing the message.
      if (p && p.type === 'chat' && p.chatId) {
        post({ target: 'sw', cmd: 'ws_message', payload: { type: 'chat_event', chatId: p.chatId, event: { kind: 'error', message: 'hub not connected' } } });
        post({ target: 'sw', cmd: 'ws_message', payload: { type: 'chat_event', chatId: p.chatId, event: { kind: 'done' } } });
      }
      report(false);
      return;
    }
    if (message.payload && message.payload.type === 'hello') {
      // A restarted service worker re-sends hello on every ws_status
      // connected report; one hello per socket is enough.
      if (helloSent) return;
      helloSent = true;
    }
    ws.send(JSON.stringify(message.payload));
  }
});

function reconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (ws) {
    const old = ws;
    ws = null;
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    try {
      old.close();
    } catch {
      // ignore
    }
  }
  if (hubUrl) open();
}

function open() {
  let socket;
  try {
    socket = new WebSocket(hubUrl);
  } catch {
    report(false);
    scheduleReconnect();
    return;
  }
  ws = socket;
  helloSent = false;
  socket.onopen = () => {
    if (ws !== socket) return;
    report(true);
  };
  socket.onmessage = (event) => {
    if (ws !== socket) return;
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    post({ target: 'sw', cmd: 'ws_message', payload });
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    report(false);
    scheduleReconnect();
  };
  socket.onerror = () => {
    // onclose follows and handles the reconnect.
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!ws && hubUrl) open();
  }, RECONNECT_MS);
}

function report(connected) {
  post({ target: 'sw', cmd: 'ws_status', connected });
}

function post(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

// Auto-connect on startup
open();
