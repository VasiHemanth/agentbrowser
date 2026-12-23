// CDP helpers for the AgentBrowser tool executor. Imported by sw.js.
//
// Attach on demand per tab, protocol "1.3", and detach again once a tab has
// been idle, so Chrome's debugging bar does not outlive the work. State here is
// re-derivable: if the service worker is killed the attached set is rebuilt
// lazily (an "already attached" error on re-attach is treated as attached,
// since debugger attachments outlive the worker).
//
// Ordering is the caller's job: sw.js runs one whole tool at a time per tab.

import { buildOverlayScript } from './overlay.js';
import { encodeGif } from './gif.js';
import * as page from './page-scripts.js';

const PROTOCOL_VERSION = '1.3';
const COMMAND_TIMEOUT_MS = 30000;
const IDLE_DETACH_MS = 30000;
// Detaching stops log capture, so tabs being watched get longer.
const IDLE_DETACH_WATCHED_MS = 120000;
const LOG_LIMIT = 500;

const attached = new Set();
const attaching = new Map(); // tabId -> in-flight attach, so concurrent callers share one
const busy = new Map(); // tabId -> number of tools using it right now
const idleTimers = new Map();
const dialogs = new Map(); // tabId -> {type, message}
const dialogWaiters = new Map(); // tabId -> Set of callbacks
const leavePolicy = new Map(); // tabId -> {accept, blocked, onBlocked}
const logs = new Map(); // tabId -> {console: [] | null, network: Map | null}

function forget(tabId) {
  attached.delete(tabId);
  dialogs.delete(tabId);
  clearTimeout(idleTimers.get(tabId));
  idleTimers.delete(tabId);
}

chrome.debugger.onDetach.addListener((source) => {
  if (source && source.tabId != null) forget(source.tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (attached.has(tabId)) {
    chrome.debugger.detach({ tabId }).catch(() => {});
  }
  forget(tabId);
  busy.delete(tabId);
  logs.delete(tabId);
  leavePolicy.delete(tabId);
});

function raw(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

// Setup is best effort: a tool's own command reports the real problem.
function setup(tabId, method, params) {
  return Promise.race([
    raw(tabId, method, params).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 2000)),
  ]);
}

async function ensureAttached(tabId) {
  if (attached.has(tabId)) return;
  // The overlay runs outside the tool queue, so two callers can land here at
  // once. Share one attach rather than racing two chrome.debugger.attach calls.
  let pending = attaching.get(tabId);
  if (!pending) {
    pending = (async () => {
      try {
        await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
      } catch (err) {
        const message = String((err && err.message) || err);
        // Our own attachment can survive a worker restart while the set is empty.
        if (!/already attached/i.test(message)) throw err;
      }
      attached.add(tabId);
      scheduleDetach(tabId);
      // Page events report dialogs. Focus emulation makes a hidden tab behave
      // as the focused, visible one: it paints, takes input and runs timers.
      await setup(tabId, 'Page.enable');
      await setup(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true });
      const log = logs.get(tabId);
      if (log && log.console) await enableConsole(tabId);
      if (log && log.network) await setup(tabId, 'Network.enable');
    })();
    attaching.set(tabId, pending);
    pending.catch(() => {}).then(() => {
      if (attaching.get(tabId) === pending) attaching.delete(tabId);
    });
  }
  return pending;
}

// --- idle detach ------------------------------------------------------------

function scheduleDetach(tabId) {
  clearTimeout(idleTimers.get(tabId));
  const wait = logs.has(tabId) ? IDLE_DETACH_WATCHED_MS : IDLE_DETACH_MS;
  idleTimers.set(tabId, setTimeout(() => {
    if (busy.get(tabId) || recordings.has(tabId)) {
      scheduleDetach(tabId);
      return;
    }
    if (!attached.has(tabId)) return;
    forget(tabId);
    chrome.debugger.detach({ tabId }).catch(() => {});
  }, wait));
}

/** Keep the debugger on a tab while fn runs; the idle clock restarts after. */
export async function holding(tabId, fn) {
  busy.set(tabId, (busy.get(tabId) || 0) + 1);
  try {
    return await fn();
  } finally {
    const left = (busy.get(tabId) || 1) - 1;
    if (left > 0) busy.set(tabId, left);
    else busy.delete(tabId);
    if (attached.has(tabId)) scheduleDetach(tabId);
  }
}

// Attachments from before a worker restart have no timer. Give them one.
// Detaching fails harmlessly on tabs another debugger holds.
chrome.debugger.getTargets().then((targets) => {
  for (const t of targets) {
    if (t.attached && t.tabId != null && !attached.has(t.tabId)) {
      setTimeout(() => {
        if (!attached.has(t.tabId)) chrome.debugger.detach({ tabId: t.tabId }).catch(() => {});
      }, IDLE_DETACH_MS);
    }
  }
}).catch(() => {});

// --- dialogs and logs -------------------------------------------------------

let onWindowOpen = () => {};

/** Called with the tab id when a page opens a window or tab. */
export function setWindowOpenHandler(fn) {
  onWindowOpen = fn;
}

class DialogOpen extends Error {
  constructor(dialog) {
    super(`a ${dialog.type} dialog is open: "${dialog.message}". Answer it with handle_dialog first`);
    this.dialog = dialog;
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source && source.tabId;
  if (tabId == null || !params) return;
  if (method === 'Page.javascriptDialogOpening') {
    const policy = leavePolicy.get(tabId);
    if (params.type === 'beforeunload' && policy) {
      raw(tabId, 'Page.handleJavaScriptDialog', { accept: policy.accept }).catch(() => {});
      if (!policy.accept) policy.onBlocked();
      return;
    }
    const dialog = { type: params.type, message: String(params.message || '').slice(0, 300) };
    dialogs.set(tabId, dialog);
    for (const notify of dialogWaiters.get(tabId) || []) notify(dialog);
  } else if (method === 'Page.windowOpen') {
    onWindowOpen(tabId);
  } else if (method === 'Page.javascriptDialogClosed') {
    dialogs.delete(tabId);
  } else {
    record(tabId, method, params);
  }
});

/** The dialog open on a tab, if any. */
export function openDialog(tabId) {
  return dialogs.get(tabId) || null;
}

function push(list, item) {
  list.push(item);
  if (list.length > LOG_LIMIT) list.shift();
}

function record(tabId, method, params) {
  const log = logs.get(tabId);
  if (!log) return;
  if (log.console) {
    if (method === 'Runtime.consoleAPICalled') {
      const text = (params.args || [])
        .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type)).join(' ');
      push(log.console, { level: params.type, text: text.slice(0, 2000), time: Math.round(params.timestamp) });
    } else if (method === 'Runtime.exceptionThrown') {
      push(log.console, {
        level: 'error',
        text: describeException(params.exceptionDetails).slice(0, 2000),
        time: Math.round(params.timestamp),
      });
    } else if (method === 'Log.entryAdded') {
      const e = params.entry;
      push(log.console, { level: e.level, text: String(e.text).slice(0, 2000), url: e.url, time: Math.round(e.timestamp) });
    }
  }
  if (log.network) {
    const known = log.network.get(params.requestId);
    if (method === 'Network.requestWillBeSent') {
      log.network.set(params.requestId, {
        method: params.request.method, url: params.request.url.slice(0, 2000), type: params.type, status: null,
      });
      if (log.network.size > LOG_LIMIT) log.network.delete(log.network.keys().next().value);
    } else if (method === 'Network.responseReceived' && known) {
      known.status = params.response.status;
    } else if (method === 'Network.loadingFailed' && known) {
      known.error = params.errorText;
    }
  }
}

async function enableConsole(tabId) {
  // Both domains replay what the page logged before they were enabled.
  logs.get(tabId).console.length = 0;
  await setup(tabId, 'Runtime.enable');
  await setup(tabId, 'Log.enable');
}

/** True when this module believes it holds a debugger session for the tab. */
export function isAttached(tabId) {
  return attached.has(tabId);
}

/**
 * Send one CDP command. Rejects if a JavaScript dialog is open or opens while
 * the command runs (the page is frozen then), and never waits forever.
 */
export async function sendCommand(tabId, method, params = {}, timeoutMs = COMMAND_TIMEOUT_MS) {
  if (dialogs.has(tabId) && method !== 'Page.handleJavaScriptDialog') {
    throw new DialogOpen(dialogs.get(tabId));
  }
  const attempt = async () => {
    await ensureAttached(tabId);
    let timer;
    let onDialog;
    const waiters = dialogWaiters.get(tabId) || new Set();
    dialogWaiters.set(tabId, waiters);
    const interrupted = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${method} got no answer from the page`)), timeoutMs);
      onDialog = (dialog) => reject(new DialogOpen(dialog));
      waiters.add(onDialog);
    });
    const command = raw(tabId, method, params);
    command.catch(() => {}); // it may settle after the race is over
    try {
      return await Promise.race([command, interrupted]);
    } finally {
      clearTimeout(timer);
      waiters.delete(onDialog);
      if (!waiters.size) dialogWaiters.delete(tabId);
    }
  };
  try {
    return await attempt();
  } catch (err) {
    const message = String((err && err.message) || err);
    // "already attached" swallowed in ensureAttached may have belonged to
    // another client (DevTools); the set then lies. Re-attach for real once.
    if (!/not attached/i.test(message)) throw err;
    forget(tabId);
    return attempt();
  }
}

async function evaluate(tabId, expression, options = {}) {
  const res = await sendCommand(tabId, 'Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, ...options,
  });
  if (res.exceptionDetails) {
    // Our page scripts throw plain messages; drop the stack trace.
    const text = describeException(res.exceptionDetails);
    throw new Error(text.replace(/^(Uncaught )?Error: /, '').split('\n    at ')[0]);
  }
  return res.result;
}

// --- on-page overlay --------------------------------------------------------
//
// The overlay is cosmetic and must never fail or delay a tool. Three rules
// follow from that:
//   1. It runs outside the tool. Waiting for it would put the real Input event
//      behind a Runtime.evaluate that can hang forever on a page with a
//      blocked main thread or an open modal dialog.
//   2. Every call is bounded by OVERLAY_TIMEOUT_MS and resolves, never rejects.
//   3. Tool functions fire it and drop the promise on the floor.

const OVERLAY_TIMEOUT_MS = 250;

// Pages where Runtime.evaluate cannot run or the debugger cannot attach.
// The try/catch is the real defense; this just avoids pointless work.
const OVERLAY_BLOCKED_URL = /^(chrome|chrome-extension|chrome-untrusted|devtools|view-source|about|edge|brave|opera|vivaldi):/i;
const OVERLAY_BLOCKED_HOST = /^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i;

// chrome.storage.local.overlayEnabled, default true. Only an explicit false
// disables the overlay, so an unset key behaves as on.
let overlayEnabled = null;
let overlayPref = null;

function overlayAllowed() {
  if (overlayEnabled !== null) return Promise.resolve(overlayEnabled);
  if (!overlayPref) {
    overlayPref = chrome.storage.local
      .get('overlayEnabled')
      .then((stored) => {
        // An onChanged that landed while this read was in flight wins: it is
        // newer than what we just read.
        if (overlayEnabled === null) {
          overlayEnabled = !(stored && stored.overlayEnabled === false);
        }
        return overlayEnabled;
      })
      .catch(() => true);
  }
  return overlayPref;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.overlayEnabled) return;
  overlayEnabled = changes.overlayEnabled.newValue !== false;
});

async function sendUnqueued(tabId, method, params) {
  await ensureAttached(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function injectOverlay(tabId, action, detail) {
  if (!(await overlayAllowed())) return false;
  let url = '';
  try {
    const tab = await chrome.tabs.get(tabId);
    url = String((tab && tab.url) || '');
  } catch {
    return false;
  }
  if (!url || OVERLAY_BLOCKED_URL.test(url) || OVERLAY_BLOCKED_HOST.test(url)) return false;
  await sendUnqueued(tabId, 'Runtime.evaluate', {
    expression: buildOverlayScript(action, detail),
    returnByValue: true,
    // Never let a page's own promise machinery hold the call open.
    awaitPromise: false,
    userGesture: false,
  });
  return true;
}

/**
 * Show the "AgentBrowser is driving this tab" overlay. Always resolves, within
 * OVERLAY_TIMEOUT_MS. Callers do not await it.
 *
 * @param {number} tabId
 * @param {string} action  tool name, e.g. "click"
 * @param {{label?: string, x?: number, y?: number}} [detail]
 * @returns {Promise<boolean>} whether the overlay was injected
 */
export function showOverlay(tabId, action, detail) {
  const work = Promise.resolve()
    .then(() => injectOverlay(tabId, action, detail))
    .then(
      (ok) => !!ok,
      () => false,
    );
  const bail = new Promise((resolve) => setTimeout(() => resolve(false), OVERLAY_TIMEOUT_MS));
  return Promise.race([work, bail]);
}

// Fire-and-forget wrapper: no caller ever sees this promise.
function flashOverlay(tabId, action, detail) {
  try {
    showOverlay(tabId, action, detail).catch(() => {});
  } catch {
    /* cosmetic only */
  }
}

function describeException(details) {
  if (details.exception && details.exception.description) {
    return details.exception.description;
  }
  return details.text || 'evaluation failed';
}

export async function readPage(tabId, maxChars = 60000) {
  // The overlay lives on <html>, not <body>, so it never lands in this text.
  flashOverlay(tabId, 'read_page');
  const result = await evaluate(tabId, 'document.body ? document.body.innerText : ""');
  let text = String((result && result.value) || '');
  const cap = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 60000;
  if (text.length > cap) text = text.slice(0, cap);
  const tab = await chrome.tabs.get(tabId);
  return { url: tab.url, title: tab.title, text };
}

export async function screenshot(tabId, { region, scale } = {}) {
  // The capture will include the overlay. That is unavoidable: in a real loop
  // (screenshot, click, screenshot) the pill from the previous action is still
  // up anyway, so suppressing it here would buy only a clean first frame.
  flashOverlay(tabId, 'screenshot');
  const params = { format: 'png' };
  if (region || scale != null) {
    const factor = scale == null ? 1 : Number(scale);
    if (!(factor >= 0.1 && factor <= 4)) throw new Error('scale must be between 0.1 and 4');
    const { cssVisualViewport: view } = await sendCommand(tabId, 'Page.getLayoutMetrics');
    const box = region || { x: 0, y: 0, width: view.clientWidth, height: view.clientHeight };
    if (![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) {
      throw new Error('region needs x, y, width and height');
    }
    params.clip = {
      x: view.pageX + box.x, y: view.pageY + box.y, width: box.width, height: box.height, scale: factor,
    };
  }
  const res = await sendCommand(tabId, 'Page.captureScreenshot', params);
  return { base64: res.data, mimeType: 'image/png' };
}

// --- mouse ------------------------------------------------------------------

async function pointFor(tabId, { ref, x, y }) {
  if (ref) {
    const found = (await evaluate(tabId, page.locate(ref))).value;
    return found;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('give a ref, or both x and y');
  return { x, y };
}

function mouse(tabId, type, x, y, extra = {}) {
  return sendCommand(tabId, 'Input.dispatchMouseEvent', { type, x, y, ...extra });
}

// An alert opened by the click freezes the page mid-event. The click did land,
// so say so and report the dialog rather than calling it a failure.
async function reportingDialog(result, fn) {
  try {
    await fn();
  } catch (err) {
    if (!(err instanceof DialogOpen)) throw err;
    return { ...result, dialog: err.dialog };
  }
  return result;
}

const BUTTON_BITS = { left: 1, right: 2, middle: 4 };

export async function click(tabId, args) {
  const button = args.button || 'left';
  if (!BUTTON_BITS[button]) throw new Error('button must be left, right or middle');
  const count = args.clickCount == null ? 1 : Number(args.clickCount);
  if (![1, 2, 3].includes(count)) throw new Error('clickCount must be 1, 2 or 3');
  if (openDialog(tabId)) throw new DialogOpen(openDialog(tabId));
  const { x, y, name } = await pointFor(tabId, args);
  flashOverlay(tabId, 'click', { x, y });
  const result = { clicked: true, x, y };
  if (name) result.element = name;
  return reportingDialog(result, async () => {
    await mouse(tabId, 'mouseMoved', x, y);
    for (let n = 1; n <= count; n += 1) {
      const press = { button, clickCount: n };
      await mouse(tabId, 'mousePressed', x, y, { ...press, buttons: BUTTON_BITS[button] });
      await mouse(tabId, 'mouseReleased', x, y, press);
    }
  });
}

export async function hover(tabId, args) {
  const { x, y } = await pointFor(tabId, args);
  flashOverlay(tabId, 'hover', { x, y });
  await mouse(tabId, 'mouseMoved', x, y);
  return { hovered: true, x, y };
}

export async function drag(tabId, { from, to }) {
  if (!from || !to) throw new Error('drag needs from and to');
  const end = await pointFor(tabId, to);
  // Resolved second: scrolling to the target could have moved the start.
  const start = await pointFor(tabId, from);
  if (to.ref) {
    const again = (await evaluate(tabId, page.locate(to.ref))).value;
    const still = (await evaluate(tabId, page.locate(from.ref || to.ref))).value;
    if (from.ref && (still.x !== start.x || still.y !== start.y)) {
      throw new Error('start and end do not fit on screen together; scroll or use coordinates');
    }
    Object.assign(end, again);
  }
  flashOverlay(tabId, 'drag', start);
  return reportingDialog({ dragged: true }, async () => {
    await mouse(tabId, 'mouseMoved', start.x, start.y);
    await mouse(tabId, 'mousePressed', start.x, start.y, { button: 'left', buttons: 1, clickCount: 1 });
    const steps = 10;
    for (let i = 1; i <= steps; i += 1) {
      const at = (a, b) => Math.round(a + ((b - a) * i) / steps);
      await mouse(tabId, 'mouseMoved', at(start.x, end.x), at(start.y, end.y), { button: 'left', buttons: 1 });
    }
    await mouse(tabId, 'mouseReleased', end.x, end.y, { button: 'left', clickCount: 1 });
  });
}

export async function scroll(tabId, args) {
  if (args.direction && !['up', 'down', 'left', 'right'].includes(args.direction)) {
    throw new Error('direction must be up, down, left or right');
  }
  if (!args.direction && !args.ref) throw new Error('give a direction, or a ref to scroll to');
  flashOverlay(tabId, 'scroll');
  return (await evaluate(tabId, page.scrollBy(args))).value;
}

// --- text and forms ---------------------------------------------------------

export async function typeText(tabId, text, ref) {
  const value = String(text ?? '');
  flashOverlay(tabId, 'type_text');
  if (ref) await evaluate(tabId, page.focusRef(ref));
  const into = (await evaluate(tabId, page.focusedField())).value;
  // Without this, insertText drops the text and still reports success.
  if (!into) throw new Error('nothing is focused, so the text would be lost; click a field first or pass its ref');
  await sendCommand(tabId, 'Input.insertText', { text: value });
  return { typed: value.length, into };
}

export async function formInput(tabId, ref, value) {
  flashOverlay(tabId, 'form_input');
  return (await evaluate(tabId, page.setField(ref, value))).value;
}

export async function uploadFiles(tabId, ref, paths) {
  flashOverlay(tabId, 'file_upload');
  const handle = await evaluate(tabId, page.elementHandle(ref), { returnByValue: false });
  await sendCommand(tabId, 'DOM.setFileInputFiles', { files: paths, objectId: handle.objectId });
  return { uploaded: paths.length };
}

export async function evalJs(tabId, expression) {
  flashOverlay(tabId, 'eval_js');
  const res = await sendCommand(tabId, 'Runtime.evaluate', {
    expression: String(expression),
    returnByValue: true,
    awaitPromise: true,
  }, 50000);
  if (res.exceptionDetails) throw new Error(describeException(res.exceptionDetails));
  return { value: res.result ? res.result.value : undefined };
}

export async function getInteractiveElements(tabId, maxElements = 255, query = '') {
  flashOverlay(tabId, query ? 'find' : 'get_interactive_elements');
  const cap = Number.isFinite(maxElements) && maxElements > 0 ? Math.min(maxElements, 255) : 255;
  const result = await evaluate(tabId, page.listElements(cap, query));
  return { elements: Array.isArray(result && result.value) ? result.value : [] };
}

// --- dialogs, leaving pages, logs -------------------------------------------

export async function handleDialog(tabId, accept, promptText) {
  const dialog = openDialog(tabId);
  const params = { accept: accept !== false };
  if (promptText != null) params.promptText = String(promptText);
  try {
    await sendCommand(tabId, 'Page.handleJavaScriptDialog', params);
  } catch (err) {
    if (/no dialog/i.test(String(err && err.message))) throw new Error('no dialog is open on this tab');
    throw err;
  }
  dialogs.delete(tabId);
  return { handled: true, ...(dialog || {}) };
}

/**
 * Run fn, which navigates or closes the tab, answering any "Leave site?" prompt.
 * accept=false stays on the page and rejects, so unsaved text is not lost.
 */
export async function leaving(tabId, accept, fn) {
  // Pages the debugger cannot attach to cannot be answered for either.
  await Promise.race([
    ensureAttached(tabId).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
  let onBlocked;
  const blocked = new Promise((_, reject) => {
    onBlocked = () => reject(new Error('the page has unsaved changes and asked to stay; pass force:true to discard them'));
  });
  blocked.catch(() => {});
  leavePolicy.set(tabId, { accept, onBlocked });
  try {
    return await Promise.race([fn(), blocked]);
  } finally {
    leavePolicy.delete(tabId);
  }
}

function logFor(tabId) {
  if (!logs.has(tabId)) logs.set(tabId, { console: null, network: null });
  return logs.get(tabId);
}

function limited(list, limit) {
  const n = Number.isFinite(limit) && limit > 0 ? Math.min(limit, LOG_LIMIT) : 100;
  return { total: list.length, list: list.slice(-n) };
}

export async function consoleMessages(tabId, { pattern, onlyErrors, limit, clear } = {}) {
  const re = pattern ? new RegExp(pattern, 'i') : null;
  const log = logFor(tabId);
  await ensureAttached(tabId);
  if (!log.console) {
    log.console = [];
    await enableConsole(tabId);
  }
  const hits = log.console.filter((m) =>
    (!onlyErrors || m.level === 'error' || m.level === 'assert') && (!re || re.test(m.text)));
  const { total, list } = limited(hits, limit);
  if (clear) log.console.length = 0;
  return { total, messages: list };
}

export async function networkRequests(tabId, { urlPattern, limit, clear } = {}) {
  const log = logFor(tabId);
  await ensureAttached(tabId);
  const started = !log.network;
  if (started) {
    log.network = new Map();
    await setup(tabId, 'Network.enable');
  }
  const hits = [...log.network.values()].filter((r) => !urlPattern || r.url.includes(urlPattern));
  const { total, list } = limited(hits, limit);
  if (clear) log.network.clear();
  return started
    ? { total, requests: list, note: 'capture starts now; reload or act on the page, then call again' }
    : { total, requests: list };
}

// --- recording --------------------------------------------------------------

const MAX_FRAMES = 50;
const FRAME_WIDTH = 800;
const recordings = new Map(); // tabId -> {frames: [{jpeg, mark}]}

export function isRecording(tabId) {
  return recordings.has(tabId);
}

export async function startRecording(tabId) {
  recordings.set(tabId, { frames: [] });
  await captureFrame(tabId);
  return { recording: true };
}

/** Add a frame after an action. Never fails the action it follows. */
export async function captureFrame(tabId, mark) {
  const rec = recordings.get(tabId);
  if (!rec || openDialog(tabId)) return;
  try {
    const { cssVisualViewport: view } = await sendCommand(tabId, 'Page.getLayoutMetrics', {}, 3000);
    const scale = Math.min(1, FRAME_WIDTH / view.clientWidth);
    const res = await sendCommand(tabId, 'Page.captureScreenshot', {
      format: 'jpeg',
      quality: 70,
      clip: { x: view.pageX, y: view.pageY, width: view.clientWidth, height: view.clientHeight, scale },
    }, 5000);
    rec.frames.push({
      jpeg: res.data,
      mark: mark && Number.isFinite(mark.x) ? { x: mark.x / view.clientWidth, y: mark.y / view.clientHeight } : null,
    });
    if (rec.frames.length > MAX_FRAMES) rec.frames.shift();
  } catch {
    // a missed frame is not worth an error
  }
}

export async function stopRecording(tabId) {
  const rec = recordings.get(tabId);
  if (!rec) throw new Error('this tab is not being recorded');
  recordings.delete(tabId);
  if (!rec.frames.length) throw new Error('no frames were captured');
  let canvas = null;
  let g = null;
  const frames = [];
  for (const [i, frame] of rec.frames.entries()) {
    const bytes = Uint8Array.from(atob(frame.jpeg), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    if (!canvas) {
      const fit = Math.min(1, FRAME_WIDTH / bitmap.width); // high-density screens
      canvas = new OffscreenCanvas(Math.round(bitmap.width * fit), Math.round(bitmap.height * fit));
      g = canvas.getContext('2d', { willReadFrequently: true });
    }
    g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (frame.mark) {
      g.beginPath();
      g.arc(frame.mark.x * canvas.width, frame.mark.y * canvas.height, 14, 0, Math.PI * 2);
      g.lineWidth = 4;
      g.strokeStyle = '#22c55e';
      g.stroke();
    }
    frames.push({
      data: g.getImageData(0, 0, canvas.width, canvas.height).data,
      delayMs: i === rec.frames.length - 1 ? 2000 : 900,
    });
  }
  const gif = encodeGif(frames, canvas.width, canvas.height);
  let binary = '';
  for (let i = 0; i < gif.length; i += 32768) binary += String.fromCharCode(...gif.subarray(i, i + 32768));
  return { gifBase64: btoa(binary), frames: frames.length };
}

// press_key: modifiers bitmask Alt=1, Ctrl=2, Meta=4, Shift=8.
const MODIFIER_BITS = {
  alt: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

const NAMED_KEYS = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  space: { key: ' ', code: 'Space', keyCode: 32 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

// macOS editing commands CDP needs on the keydown for Meta combos.
const MAC_EDIT_COMMANDS = {
  a: 'selectAll',
  c: 'copy',
  v: 'paste',
  x: 'cut',
  z: 'undo',
};

function keyDef(token, modifiers) {
  const named = NAMED_KEYS[token.toLowerCase()];
  if (named) return named;
  if (token.length === 1) {
    if (/[a-zA-Z]/.test(token)) {
      const upper = token.toUpperCase();
      return {
        key: (modifiers & 8) ? upper : token.toLowerCase(),
        code: `Key${upper}`,
        keyCode: upper.charCodeAt(0),
      };
    }
    if (/[0-9]/.test(token)) {
      return { key: token, code: `Digit${token}`, keyCode: token.charCodeAt(0) };
    }
    return { key: token, code: '', keyCode: 0 };
  }
  throw new Error(`unsupported key: ${token}`);
}

export async function pressKey(tabId, spec) {
  const parts = String(spec).split('+');
  const keyToken = parts.pop();
  if (!keyToken) throw new Error(`unsupported key: ${spec}`);
  let modifiers = 0;
  for (const part of parts) {
    const bit = MODIFIER_BITS[part.toLowerCase()];
    if (!bit) throw new Error(`unknown modifier: ${part}`);
    modifiers |= bit;
  }
  const def = keyDef(keyToken, modifiers);
  flashOverlay(tabId, 'press_key');
  const down = {
    type: 'rawKeyDown',
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
    modifiers,
  };
  if (modifiers & MODIFIER_BITS.meta) {
    const command = MAC_EDIT_COMMANDS[def.key.toLowerCase()];
    if (command) down.commands = [command];
  }
  await sendCommand(tabId, 'Input.dispatchKeyEvent', down);
  await sendCommand(tabId, 'Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
    modifiers,
  });
  return { pressed: spec };
}
