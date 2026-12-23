// Which tabs belong to agents, and how those tabs stay out of the user's way.
//
// Every client gets one Chrome tab group per name. An external harness may
// only touch tabs inside an AgentBrowser group: tabs it opened, tabs another
// agent opened (so a cleanup script can close what an earlier run left), and
// tabs the user dragged into a group on purpose. Side panel chats are driven
// by the user in this window, so they keep access to every tab.

const STORE_KEY = 'agentGroups'; // storage.session: { [clientName]: groupId }
const COLORS = ['blue', 'green', 'orange', 'pink', 'cyan', 'purple', 'red'];
const INPUT_WINDOW_MS = 5000; // a tab the page opens this soon after agent input is the agent's
const MATCH_WINDOW_MS = 1500; // how far apart the page's request and the new tab can be

let groups = null; // name -> groupId
let loading = null;
let tail = Promise.resolve(); // serializes group creation

async function load() {
  if (groups) return groups;
  if (!loading) {
    loading = chrome.storage.session.get(STORE_KEY).then((stored) => {
      groups = new Map(Object.entries((stored && stored[STORE_KEY]) || {}));
      return groups;
    });
  }
  return loading;
}

function save() {
  return chrome.storage.session.set({ [STORE_KEY]: Object.fromEntries(groups) });
}

function locked(fn) {
  const run = tail.then(fn);
  tail = run.catch(() => {});
  return run;
}

function colorFor(name) {
  let sum = 0;
  for (const ch of name) sum = (sum * 31 + ch.charCodeAt(0)) >>> 0;
  return COLORS[sum % COLORS.length];
}

export async function isAgentTab(tab) {
  const known = await load();
  return tab.groupId != null && tab.groupId !== -1 && [...known.values()].includes(tab.groupId);
}

export async function agentTabs() {
  await load();
  const tabs = await chrome.tabs.query({});
  const out = [];
  for (const tab of tabs) if (await isAgentTab(tab)) out.push(tab);
  return out;
}

async function liveGroup(name) {
  const known = await load();
  const id = known.get(name);
  if (id == null) return null;
  try {
    return await chrome.tabGroups.get(id);
  } catch {
    known.delete(name);
    await save();
    return null;
  }
}

// A normal window that is not minimized, preferring the one last used. Creates
// an unfocused window only when the browser has none.
async function hostWindowId() {
  const all = (await chrome.windows.getAll({ windowTypes: ['normal'] })).filter((w) => !w.incognito);
  const visible = all.filter((w) => w.state !== 'minimized');
  let last = null;
  try {
    last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
  } catch {
    // no window yet
  }
  const pick = visible.find((w) => last && w.id === last.id) || visible[0] || all[0];
  if (pick) return pick.id;
  return (await chrome.windows.create({ focused: false, type: 'normal' })).id;
}

async function addToGroup(tabId, windowId, name) {
  const existing = await liveGroup(name);
  if (existing) {
    await chrome.tabs.group({ tabIds: [tabId], groupId: existing.id });
    return existing.id;
  }
  const groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
  await chrome.tabGroups.update(groupId, { title: name, color: colorFor(name) });
  groups.set(name, groupId);
  await save();
  return groupId;
}

/** Open a tab in the client's group without changing what the user sees. */
export function openTab(name, url) {
  return locked(async () => {
    const existing = await liveGroup(name);
    const windowId = existing ? existing.windowId : await hostWindowId();
    // about:blank, not the new tab page: chrome:// pages refuse the debugger.
    const tab = await chrome.tabs.create({ windowId, active: false, url: url || 'about:blank' });
    try {
      await addToGroup(tab.id, windowId, name);
    } catch (err) {
      // An ungrouped tab would be one the agent cannot reach or clean up.
      await chrome.tabs.remove(tab.id).catch(() => {});
      throw err;
    }
    // A hidden tab that thinks it is visible will autoplay with sound.
    await chrome.tabs.update(tab.id, { muted: true }).catch(() => {});
    return tab;
  });
}

// --- tabs that pages open ---------------------------------------------------
//
// A click on a target=_blank link opens its tab in front, even when the click
// happened in a hidden tab. Put it in the opener's group and give the user back
// the tab they were on.
//
// openerTabId cannot tell us which tab asked: for a click in a hidden tab
// Chrome reports the tab in view. The debugger's windowOpen event can, so match
// that against the tab that appears around the same moment, in either order.

const lastInput = new Map(); // tabId -> time of the agent's last input there
const activeTab = new Map(); // windowId -> {now, prev}: tabIds

export function noteInput(tabId) {
  lastInput.set(tabId, Date.now());
}

chrome.tabs.query({ active: true }).then((tabs) => {
  for (const tab of tabs) if (!activeTab.has(tab.windowId)) activeTab.set(tab.windowId, { now: tab.id });
}).catch(() => {});

let asked = []; // {openerId, time}: a page asked for a tab that has not appeared
let appeared = []; // {tab, before, time}: a tab appeared that no page has claimed

const recent = (list) => list.filter((e) => Date.now() - e.time < MATCH_WINDOW_MS);

/** The page in this tab is opening a window. Called from the debugger event. */
export function pageOpenedWindow(openerId) {
  if (Date.now() - (lastInput.get(openerId) || 0) > INPUT_WINDOW_MS) return;
  appeared = recent(appeared);
  const match = appeared.shift();
  if (match) adopt(match.tab, openerId, match.before).catch(() => {});
  else asked.push({ openerId, time: Date.now() });
}

chrome.tabs.onCreated.addListener((tab) => {
  // Chrome may report the new tab as activated before it reports it created.
  const seen = activeTab.get(tab.windowId) || {};
  const before = seen.now === tab.id ? seen.prev : seen.now;
  if (!tab.active) return; // openTab's own, or already out of the way
  asked = recent(asked);
  const match = asked.shift();
  if (match) adopt(tab, match.openerId, before).catch(() => {});
  else appeared = [...recent(appeared), { tab, before, time: Date.now() }];
});

async function adopt(tab, openerId, before) {
  const opener = await chrome.tabs.get(openerId);
  if (!(await isAgentTab(opener))) return;
  // The user was watching the agent's own tab: leave Chrome's behaviour alone.
  if (tab.active && before != null && before !== openerId) {
    await chrome.tabs.update(before, { active: true }).catch(() => {});
  }
  if (tab.windowId === opener.windowId) {
    await chrome.tabs.group({ tabIds: [tab.id], groupId: opener.groupId });
  }
}

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  const seen = activeTab.get(windowId) || {};
  if (seen.now !== tabId) activeTab.set(windowId, { now: tabId, prev: seen.now });
  try {
    const tab = await chrome.tabs.get(tabId);
    const info = tab.mutedInfo || {};
    // The user opened an agent tab to look at it, so give it its sound back.
    if (info.muted && info.extensionId === chrome.runtime.id) {
      await chrome.tabs.update(tabId, { muted: false });
    }
  } catch {
    // tab already gone
  }
});

chrome.tabs.onRemoved.addListener((tabId) => lastInput.delete(tabId));

chrome.tabGroups.onRemoved.addListener(async (group) => {
  const known = await load();
  for (const [name, id] of known) {
    if (id === group.id) {
      known.delete(name);
      await save();
    }
  }
});
