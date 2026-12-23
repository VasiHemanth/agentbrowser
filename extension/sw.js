// AgentBrowser service worker: message routing + the browser tool executor.
// The worker can be killed at any time; all top-level code runs again on each
// wakeup and re-derives state (offscreen doc, hub connection). Chat streams
// survive via the offscreen document, which owns the WebSocket.

import * as cdp from './cdp.js';
import * as workspace from './workspace.js';

cdp.setWindowOpenHandler(workspace.pageOpenedWindow);

const DEFAULT_HUB_URL = 'ws://127.0.0.1:9010';

let panelPort = null;
let panelChatIds = new Set(); // chatIds started by the current panel Port
let hubConnected = false;
let lastCapabilities = null; // last {type:'capabilities'} from the hub, replayed on panel connect

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// --- offscreen document -----------------------------------------------------

let creatingOffscreen = null;

async function offscreenExists() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
    });
    return contexts.length > 0;
  }
  return chrome.offscreen.hasDocument();
}

async function ensureOffscreen() {
  if (await offscreenExists()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: ['WORKERS'],
        justification: 'persistent WebSocket to local agent hub',
      })
      .catch((err) => {
        // A concurrent create makes this a no-op.
        const message = String((err && err.message) || err);
        if (!/single offscreen|already exists/i.test(message)) throw err;
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  return creatingOffscreen;
}

function sendToOffscreen(message) {
  return chrome.runtime.sendMessage(message).catch(() => {});
}

async function connectHub() {
  await ensureOffscreen();
  const { hubUrl } = await chrome.storage.local.get('hubUrl');
  await sendToOffscreen({
    target: 'offscreen',
    cmd: 'connect',
    url: hubUrl || DEFAULT_HUB_URL,
  });
}

connectHub().catch(() => {});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.hubUrl) {
    connectHub().catch(() => {});
  }
});

// --- hub <-> panel routing --------------------------------------------------

function postToPanel(message) {
  if (!panelPort) return;
  try {
    panelPort.postMessage(message);
  } catch {
    panelPort = null;
  }
}

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.target !== 'sw') return;
  if (message.cmd === 'ws_status') {
    hubConnected = !!message.connected;
    if (hubConnected) {
      sendToOffscreen({
        target: 'offscreen',
        cmd: 'send',
        payload: { type: 'hello', role: 'extension', version: '1.0.0' },
      });
    }
    postToPanel({ type: 'status', connected: hubConnected });
  } else if (message.cmd === 'ws_message') {
    handleHubMessage(message.payload);
  }
});

function handleHubMessage(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.type === 'tool_call') {
    handleToolCall(payload);
  } else if (payload.type === 'chat_event') {
    // Events for chatIds the current panel did not start are dropped.
    if (panelPort && panelChatIds.has(payload.chatId)) {
      postToPanel({ type: 'chat_event', chatId: payload.chatId, event: payload.event });
    }
  } else if (payload.type === 'capabilities') {
    // Relayed verbatim. Cached so a panel that reconnects gets its picker back
    // without waiting for the round trip its own get_capabilities makes.
    lastCapabilities = payload;
    postToPanel(payload);
  }
}

async function handleToolCall({ id, tool, args, client }) {
  let reply;
  try {
    // A hub that does not say who is calling gets the stricter rules.
    const caller = {
      kind: client && client.kind === 'panel' ? 'panel' : 'external',
      name: String((client && client.name) || 'Agent').slice(0, 40),
    };
    const result = await executeTool(tool, args || {}, caller, { deadline: Date.now() + CALL_BUDGET_MS });
    reply = { type: 'tool_result', id, ok: true, result };
  } catch (err) {
    reply = { type: 'tool_result', id, ok: false, error: String((err && err.message) || err) };
  }
  sendToOffscreen({ target: 'offscreen', cmd: 'send', payload: reply });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sidepanel') return;
  panelPort = port;
  panelChatIds = new Set();
  port.postMessage({ type: 'status', connected: hubConnected });
  if (lastCapabilities) port.postMessage(lastCapabilities);
  connectHub().catch(() => {});
  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'chat' || msg.type === 'command') {
      // A command answers on the same chat_event stream as a chat turn
      // (PROTOCOL v1.3 B), so its chatId has to be registered the same way or
      // every event it produces would be dropped on the way back.
      panelChatIds.add(msg.chatId);
      // Verbatim, every field: picking fields out would drop model, context
      // and attachments.
      sendToOffscreen({ target: 'offscreen', cmd: 'send', payload: msg });
    } else if (
      msg.type === 'chat_abort' ||
      msg.type === 'set_key' ||
      msg.type === 'get_capabilities'
    ) {
      sendToOffscreen({ target: 'offscreen', cmd: 'send', payload: msg });
    }
  });
  port.onDisconnect.addListener(() => {
    if (panelPort === port) panelPort = null;
  });
});

// --- tool executor ----------------------------------------------------------
//
// Each call arrives with the client that made it: {kind, name}. Side panel
// chats ("panel") are the user's own and default to the tab in view. Everything
// else is an external harness: it must name a tab, and only tabs in an
// AgentBrowser group are open to it.

const CALL_BUDGET_MS = 55000; // the hub gives up at 60s; never act after that
const MAX_BATCH = 25;

async function activeTabId() {
  let [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) {
    const activeTabs = await chrome.tabs.query({ active: true });
    if (activeTabs.length > 0) tab = activeTabs[0];
  }
  if (!tab) {
    const allTabs = await chrome.tabs.query({});
    if (allTabs.length > 0) tab = allTabs[allTabs.length - 1];
  }
  if (!tab) throw new Error('no active tab');
  return tab.id;
}

async function targetTab(tabId, client) {
  if (client.kind === 'panel') return tabId != null ? tabId : activeTabId();
  if (tabId == null) {
    throw new Error('tabId is required; open your own tab with tab_new or pick one from tabs_list');
  }
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw new Error(`no tab with id ${tabId}`);
  }
  if (!(await workspace.isAgentTab(tab))) {
    throw new Error(
      `tab ${tabId} belongs to the user. Open your own with tab_new, or ask the user to drag it into an agent tab group`,
    );
  }
  return tabId;
}

// One whole tool at a time per tab, so two agents can never interleave a press
// with someone else's release. Different tabs run in parallel.
const tabQueues = new Map();

function onTab(tabId, call, fn) {
  if (call.heldTab === tabId) return fn(); // inside a batch that owns the tab
  const tail = tabQueues.get(tabId) || Promise.resolve();
  const run = tail.then(() => {
    if (Date.now() > call.deadline) throw new Error('timed out waiting for another agent on this tab');
    return cdp.holding(tabId, fn);
  });
  const settled = run.catch(() => {});
  tabQueues.set(tabId, settled);
  settled.then(() => {
    if (tabQueues.get(tabId) === settled) tabQueues.delete(tabId);
  });
  return run;
}

function waitForLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let timer;
    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') finish();
    };
    const onRemoved = (removedTabId) => {
      if (removedTabId === tabId) finish();
    };
    function finish() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve();
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    timer = setTimeout(finish, timeoutMs);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Tools that act on one tab, in that tab's queue.
const PAGE_TOOLS = {
  async navigate(tabId, args) {
    await cdp.leaving(tabId, args.force === true, async () => {
      const loaded = waitForLoad(tabId, 20000);
      await chrome.tabs.update(tabId, { url: args.url });
      await loaded;
    });
    // After the load: navigation wipes anything injected before it. navigate is
    // the one tool that does not go through CDP, so it is the one place the
    // overlay has to be fired by hand. showOverlay never rejects and is bounded
    // at 250ms, so it is safe to leave unawaited here.
    cdp.showOverlay(tabId, 'navigate');
    const tab = await chrome.tabs.get(tabId);
    return { url: tab.url, title: tab.title };
  },
  read_page: (tabId, args) => cdp.readPage(tabId, args.maxChars),
  screenshot: (tabId, args) => cdp.screenshot(tabId, args),
  click: (tabId, args) => cdp.click(tabId, args),
  hover: (tabId, args) => cdp.hover(tabId, args),
  drag: (tabId, args) => cdp.drag(tabId, args),
  scroll: (tabId, args) => cdp.scroll(tabId, args),
  type_text: (tabId, args) => cdp.typeText(tabId, args.text, args.ref),
  press_key: (tabId, args) => cdp.pressKey(tabId, args.key),
  form_input: (tabId, args) => cdp.formInput(tabId, args.ref, args.value),
  file_upload: (tabId, args) => cdp.uploadFiles(tabId, args.ref, args.paths),
  eval_js: (tabId, args) => cdp.evalJs(tabId, args.expression),
  get_interactive_elements: (tabId, args) => cdp.getInteractiveElements(tabId, args.maxElements),
  find: (tabId, args) => {
    if (!args.query || !String(args.query).trim()) throw new Error('query is required');
    return cdp.getInteractiveElements(tabId, args.maxElements || 20, String(args.query));
  },
  console_messages: (tabId, args) => cdp.consoleMessages(tabId, args),
  network_requests: (tabId, args) => cdp.networkRequests(tabId, args),
  gif_record: (tabId, args) => {
    if (args.action === 'start') return cdp.startRecording(tabId);
    if (args.action === 'stop') return cdp.stopRecording(tabId);
    throw new Error('action must be start or stop');
  },
};

// Tools after which the page may open a tab of its own.
const INPUT_TOOLS = new Set(['click', 'press_key', 'eval_js', 'drag', 'form_input']);
// Tools worth a frame when the tab is being recorded.
const FRAME_TOOLS = new Set([...INPUT_TOOLS, 'navigate', 'type_text', 'scroll', 'hover', 'file_upload']);

// Tools that do not wait their turn: they create, inspect or unblock tabs.
const FREE_TOOLS = {
  async tabs_list(args, client) {
    const mine = client.kind !== 'panel';
    const tabs = mine ? await workspace.agentTabs() : await chrome.tabs.query({});
    return {
      tabs: tabs.map((t) => ({ tabId: t.id, url: t.url, title: t.title, active: t.active })),
    };
  },

  async tab_new(args, client) {
    const tab = await workspace.openTab(client.name, args.url);
    return { tabId: tab.id };
  },

  async tab_close(args, client) {
    if (args.tabId == null) throw new Error('tabId is required');
    const tabId = await targetTab(args.tabId, client);
    await cdp.leaving(tabId, true, () =>
      Promise.race([
        chrome.tabs.remove(tabId),
        sleep(5000).then(() => { throw new Error(`tab ${tabId} did not close`); }),
      ]));
    return { closed: true };
  },

  async handle_dialog(args, client) {
    const tabId = await targetTab(args.tabId, client);
    return cdp.holding(tabId, () => cdp.handleDialog(tabId, args.accept, args.promptText));
  },

  async wait(args) {
    const seconds = Number(args.seconds);
    if (!(seconds > 0 && seconds <= 10)) throw new Error('seconds must be between 0 and 10');
    await sleep(seconds * 1000);
    return { waited: seconds };
  },
};

async function runBatch(args, client, call) {
  const actions = args.actions;
  if (!Array.isArray(actions) || !actions.length) throw new Error('actions must be a non-empty list');
  if (actions.length > MAX_BATCH) throw new Error(`a batch takes at most ${MAX_BATCH} actions`);
  let current = args.tabId;

  const runAll = async (inner) => {
    const results = [];
    for (const [i, action] of actions.entries()) {
      const tool = action && action.tool;
      const step = { ...((action && action.args) || {}) };
      if (step.tabId == null && current != null) step.tabId = current;
      try {
        if (tool === 'batch') throw new Error('a batch cannot contain a batch');
        if (Date.now() > call.deadline) throw new Error('the batch ran out of time');
        const result = await executeTool(tool, step, client, inner);
        if (tool === 'tab_new') current = result.tabId;
        results.push({ tool, ok: true, result });
        if (result && result.dialog && i < actions.length - 1) {
          throw new Error('stopped because the page opened a dialog');
        }
      } catch (err) {
        results.push({ tool, ok: false, error: String((err && err.message) || err) });
        return { completed: false, results, notRun: actions.length - i - 1 };
      }
    }
    return { completed: true, results };
  };

  if (current == null) return runAll(call);
  // Holding the tab for the whole batch keeps click-then-type together.
  const tabId = await targetTab(current, client);
  return onTab(tabId, call, () => runAll({ ...call, heldTab: tabId }));
}

async function executeTool(tool, args, client, call) {
  if (tool === 'batch') return runBatch(args, client, call);
  if (Object.hasOwn(FREE_TOOLS, tool)) return FREE_TOOLS[tool](args, client);
  if (!Object.hasOwn(PAGE_TOOLS, tool)) throw new Error(`unknown tool: ${tool}`);
  const tabId = await targetTab(args.tabId, client);
  return onTab(tabId, call, async () => {
    if (INPUT_TOOLS.has(tool)) workspace.noteInput(tabId);
    const result = await PAGE_TOOLS[tool](tabId, args);
    if (FRAME_TOOLS.has(tool) && cdp.isRecording(tabId)) {
      await sleep(150); // let the page react first
      await cdp.captureFrame(tabId, result);
    }
    return result;
  });
}
