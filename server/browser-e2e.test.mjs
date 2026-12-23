// The browser tools against a real Chromium, through a real hub and proxy
// protocol. Covers what unit tests cannot: hidden tabs, tab groups, ownership.
//
//   AGENTBROWSER_CHROME=/path/to/chrome npm run test:browser
//
// Needs Chrome for Testing or Chromium: branded Chrome ignores
// --load-extension. Runs headless on a throwaway profile with a copy of the
// extension pointed at a private port, so it never touches your own browser
// or a hub on the default port. AGENTBROWSER_HEADED=1 shows a window
// (macOS opens it behind your other windows).

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
const CHROME = process.env.AGENTBROWSER_CHROME;
const skip = CHROME ? false : 'set AGENTBROWSER_CHROME to run';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGE = `<!doctype html><title>Fixture</title>
<body style="margin:0;font:16px sans-serif">
<button id=b onclick="this.dataset.n=1+(+this.dataset.n||0);out.textContent='clicked '+this.dataset.n">Press me</button>
<button onclick="out.textContent=confirm('Sure?')?'yes':'no'">Ask</button>
<button disabled>Locked</button>
<a href="/two" target=_blank>Open other</a>
<input id=name placeholder="Your name"> <input type=checkbox aria-label=Agree>
<select aria-label=Size><option value=s>Small<option value=l>Large</select>
<input type=file aria-label=Attach onchange="out.textContent=this.files[0].name">
<div id=ed contenteditable=true role=textbox aria-label=Composer style="border:1px solid;min-height:30px"></div>
<div id=drag style="width:40px;height:40px;background:#c33;position:absolute;left:20px;top:300px"></div>
<div id=out></div><div id=log></div>
<div style="height:3000px"></div><button onclick="out.textContent='bottom'">Far away</button>
<script>
window.trusted=[];addEventListener('click',e=>trusted.push(e.isTrusted),true);
window.seen=[];for(const t of ['mousedown','mouseup'])addEventListener(t,e=>seen.push(t),true);
let on=false;drag.onmousedown=()=>on=true;onmousemove=e=>{if(on){drag.style.left=e.clientX+'px'}};onmouseup=()=>on=false;
window.frames_=0;(function f(){frames_++;requestAnimationFrame(f)})();
console.log('fixture ready');console.error('fixture problem');
</script>`;
const LEAVE = `<!doctype html><title>Leave</title><textarea id=t></textarea>
<script>onbeforeunload=e=>{e.preventDefault();e.returnValue='x'}</script>`;

let hubLog = '';
let web, hub, chrome, tmp, base, port;
const clients = [];

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

/** A harness as the hub sees it. ids can be forced, to test routing. */
async function connect(name, origin) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  ws.send(JSON.stringify({ type: 'hello', role: 'harness', name, origin }));
  const waiting = new Map();
  ws.on('close', () => { for (const w of waiting.values()) w.reject(new Error(`hub went away\n${hubLog.slice(-1500)}`)); });
  let n = 0;
  ws.on('message', (data) => {
    const msg = JSON.parse(data);
    const done = waiting.get(msg.id);
    waiting.delete(msg.id);
    if (!done) return;
    if (msg.ok) done.resolve(msg.result);
    else done.reject(new Error(msg.error));
  });
  const call = (tool, args = {}, id = `id-${n += 1}`) => new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    setTimeout(() => reject(new Error(`${tool} got no reply`)), 20000).unref();
    ws.send(JSON.stringify({ type: 'tool_call', id, tool, args }));
  });
  clients.push(ws);
  return call;
}

let codex, claude, user;
let userTab;

async function open(call, url = base) {
  const { tabId } = await call('tab_new', { url });
  await call('wait', { seconds: 0.5 });
  return tabId;
}
const js = async (call, tabId, expression) => (await call('eval_js', { tabId, expression })).value;
const refOf = async (call, tabId, query) => {
  const { elements } = await call('find', { tabId, query });
  assert.ok(elements.length, `nothing found for ${query}`);
  return elements[0].ref;
};
const activeId = async () => (await user('tabs_list')).tabs.find((t) => t.active).tabId;

before(async () => {
  if (skip) return;
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentbrowser-e2e-')));
  port = await freePort();
  web = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(req.url === '/leave' ? LEAVE : req.url === '/two' ? '<title>Two</title>second' : PAGE);
  });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${web.address().port}/`;

  const ext = path.join(tmp, 'extension');
  fs.cpSync(path.join(here, '..', 'extension'), ext, { recursive: true });
  for (const f of ['sw.js', 'offscreen.js']) {
    const file = path.join(ext, f);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes('127.0.0.1:9010'));
    fs.writeFileSync(file, text.replaceAll('127.0.0.1:9010', `127.0.0.1:${port}`));
  }
  // Chrome derives an unpacked extension's id from its path.
  const id = [...createHash('sha256').update(ext).digest('hex').slice(0, 32)]
    .map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');

  hub = spawn(process.execPath, [path.join(here, 'hub.mjs')], {
    env: { ...process.env, AGENTCHAT_PORT: String(port), AGENTCHAT_EXTENSION_IDS: id,
      AGENTCHAT_ADAPTER_MODULE: path.join(here, 'stub-adapter.mjs') },
  });
  for (const s of [hub.stdout, hub.stderr]) s.on('data', (d) => { hubLog += d; });

  const flags = [
    `--user-data-dir=${path.join(tmp, 'profile')}`, `--load-extension=${ext}`,
    `--disable-extensions-except=${ext}`, '--disable-features=DisableLoadExtensionCommandLineSwitch',
    '--no-first-run', '--no-default-browser-check', '--use-mock-keychain', '--window-size=1000,700',
  ];
  if (process.env.AGENTBROWSER_HEADED === '1' && process.platform === 'darwin') {
    // -g keeps the test window behind whatever you are doing.
    const app = CHROME.replace(/\/Contents\/MacOS\/.*$/, '');
    chrome = spawn('open', ['-g', '-n', '-W', '-a', app, '--args', ...flags, `${base}user`]);
  } else {
    chrome = spawn(CHROME, [...flags, '--headless=new', `${base}user`], { stdio: 'ignore' });
  }

  const deadline = Date.now() + 20000;
  while (!hubLog.includes('extension connected')) {
    if (Date.now() > deadline) throw new Error(`extension never connected\n${hubLog}`);
    await sleep(100);
  }
  codex = await connect('codex-mcp-client');
  claude = await connect('claude-code');
  user = await connect('Chat', 'panel');
  await sleep(500);
  userTab = (await user('tabs_list')).tabs.find((t) => t.url.endsWith('/user')).tabId;
});

after(async () => {
  if (skip) return;
  for (const ws of clients) ws.close();
  // With `open`, the browser is not our child, so find it by its profile.
  if (process.env.AGENTBROWSER_HEADED === '1') spawn('pkill', ['-f', path.join(tmp, 'profile')]);
  chrome?.kill();
  hub?.kill();
  web?.close();
  web?.closeAllConnections();
  await sleep(1000);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const it = (name, fn) => test(name, { skip, timeout: 60000 }, fn);

it('new tabs never take the view', async () => {
  const before = await activeId();
  assert.equal(before, userTab);
  const tab = await open(codex);
  assert.equal(await activeId(), before);
  await codex('navigate', { tabId: tab, url: `${base}two` });
  await codex('screenshot', { tabId: tab });
  assert.equal(await activeId(), before);
  await codex('tab_close', { tabId: tab });
  assert.equal(await activeId(), before);
});

it('a hidden tab clicks, types, paints and screenshots like a visible one', async () => {
  const tab = await open(codex);
  const click = await codex('click', { tabId: tab, ref: await refOf(codex, tab, 'press me') });
  assert.equal(click.element, 'Press me');
  assert.equal(await js(codex, tab, 'out.textContent'), 'clicked 1');
  assert.deepEqual(await js(codex, tab, 'trusted'), [true]);
  const typed = await codex('type_text', { tabId: tab, ref: await refOf(codex, tab, 'composer'), text: 'hello there' });
  assert.match(typed.into, /Composer/);
  assert.equal(await js(codex, tab, 'ed.textContent'), 'hello there');
  assert.equal(await js(codex, tab, 'document.hasFocus()+document.visibilityState'), 'truevisible');
  const f = await js(codex, tab, 'frames_');
  await sleep(500);
  assert.ok(await js(codex, tab, 'frames_') > f, 'animation frames stopped');
  const shot = Buffer.from((await codex('screenshot', { tabId: tab })).base64, 'base64');
  const small = Buffer.from((await codex('screenshot', { tabId: tab, scale: 0.5 })).base64, 'base64');
  assert.equal(small.readUInt32BE(16) * 2, shot.readUInt32BE(16) + (shot.readUInt32BE(16) % 2));
  assert.ok(shot.length > 5000, 'screenshot looks blank');
  assert.equal(await activeId(), userTab);
  await codex('tab_close', { tabId: tab });
});

it('agents must name a tab, and cannot reach the user\'s', async () => {
  await assert.rejects(codex('click', { x: 5, y: 5 }), /tabId is required/);
  await assert.rejects(codex('navigate', { url: `${base}two` }), /tabId is required/);
  for (const [tool, args] of [['tab_close', {}], ['read_page', {}], ['navigate', { url: base }], ['handle_dialog', { accept: true }]]) {
    await assert.rejects(codex(tool, { ...args, tabId: userTab }), /belongs to the user/);
  }
  assert.ok(!(await codex('tabs_list')).tabs.some((t) => t.tabId === userTab));
  // The side panel is the user's own, and still defaults to the tab in view.
  assert.match((await user('read_page')).url, /\/user$/);
});

it('agents get separate groups and can clean up each other\'s tabs', async () => {
  const a = await open(codex);
  const b = await open(claude);
  const ids = (await claude('tabs_list')).tabs.map((t) => t.tabId);
  assert.ok(ids.includes(a) && ids.includes(b));
  await claude('tab_close', { tabId: a });
  await assert.rejects(codex('read_page', { tabId: a }), /no tab with id/);
  await claude('tab_close', { tabId: b });
  assert.equal((await claude('tabs_list')).tabs.length, 0);
  // Racing tab_new calls must share one group, not make several.
  const many = await Promise.all([1, 2, 3, 4].map(() => codex('tab_new', { url: base })));
  assert.equal((await codex('tabs_list')).tabs.length, 4);
  for (const { tabId } of many) await codex('tab_close', { tabId });
});

it('a link opened from a hidden tab stays hidden and joins the group', async () => {
  const tab = await open(codex);
  await codex('click', { tabId: tab, ref: await refOf(codex, tab, 'open other') });
  await sleep(800);
  assert.equal(await activeId(), userTab);
  const { tabs } = await codex('tabs_list');
  assert.equal(tabs.length, 2);
  for (const t of tabs) await codex('tab_close', { tabId: t.tabId });
});

it('two agents on one tab never interleave, and duplicate ids do not cross', async () => {
  const tab = await open(codex);
  await js(codex, tab, 'seen.length=0');
  const [p, q] = await Promise.all([
    codex('eval_js', { tabId: tab, expression: '"from codex"' }, 'same'),
    claude('eval_js', { tabId: tab, expression: '"from claude"' }, 'same'),
  ]);
  assert.equal(p.value, 'from codex');
  assert.equal(q.value, 'from claude');
  await Promise.all([codex, claude, codex, claude].map((c) => c('click', { tabId: tab, x: 40, y: 12 })));
  assert.equal((await js(codex, tab, 'seen')).join(), 'mousedown,mouseup,'.repeat(4).slice(0, -1));
  // Batches that own the tab keep focus-then-type together.
  const ref = await refOf(codex, tab, 'your name');
  const write = (call, text) => call('batch', { tabId: tab, actions: [
    { tool: 'form_input', args: { ref, value: '' } },
    { tool: 'type_text', args: { ref, text } },
    { tool: 'wait', args: { seconds: 0.2 } },
    { tool: 'type_text', args: { text } },
    { tool: 'eval_js', args: { expression: 'document.getElementById("name").value' } },
  ] });
  const [m, n] = await Promise.all([write(codex, 'aa'), write(claude, 'bb')]);
  assert.equal(m.results[4].result.value, 'aaaa');
  assert.equal(n.results[4].result.value, 'bbbb');
  await codex('tab_close', { tabId: tab });
});

it('different tabs run at the same time', async () => {
  const [a, b] = [await open(codex), await open(claude)];
  const slow = 'new Promise(r=>setTimeout(()=>r(1),1200))';
  const t = Date.now();
  await Promise.all([js(codex, a, slow), js(claude, b, slow)]);
  assert.ok(Date.now() - t < 2000, 'ran one after the other');
  await codex('tab_close', { tabId: a });
  await claude('tab_close', { tabId: b });
});

it('dialogs are reported and answered instead of hanging', async () => {
  const tab = await open(codex);
  const t = Date.now();
  const res = await codex('click', { tabId: tab, ref: await refOf(codex, tab, 'ask') });
  assert.deepEqual(res.dialog, { type: 'confirm', message: 'Sure?' });
  assert.ok(Date.now() - t < 5000);
  await assert.rejects(codex('read_page', { tabId: tab }), /dialog is open: "Sure\?"/);
  await codex('handle_dialog', { tabId: tab, accept: true });
  assert.equal(await js(codex, tab, 'out.textContent'), 'yes');
  await assert.rejects(codex('handle_dialog', { tabId: tab, accept: true }), /no dialog/);
  await codex('tab_close', { tabId: tab });
});

it('unsaved changes block navigate unless forced, never tab_close', async () => {
  const tab = await open(codex, `${base}leave`);
  await codex('click', { tabId: tab, x: 30, y: 20 });
  await codex('type_text', { tabId: tab, text: 'draft' });
  await assert.rejects(codex('navigate', { tabId: tab, url: base }), /unsaved changes/);
  assert.equal(await js(codex, tab, 't.value'), 'draft');
  await codex('navigate', { tabId: tab, url: `${base}leave`, force: true });
  await codex('click', { tabId: tab, x: 30, y: 20 });
  await codex('type_text', { tabId: tab, text: 'draft' });
  assert.deepEqual(await codex('tab_close', { tabId: tab }), { closed: true });
  assert.equal((await codex('tabs_list')).tabs.length, 0);
  assert.equal(await activeId(), userTab);
});

it('forms, files, refs, scroll, hover, drag', async () => {
  const tab = await open(codex);
  const set = async (query, value) => codex('form_input', { tabId: tab, ref: await refOf(codex, tab, query), value });
  assert.equal((await set('your name', 'Ada')).value, 'Ada');
  assert.equal((await set('agree', true)).value, true);
  assert.equal((await set('size', 'Large')).value, 'l');
  await assert.rejects(set('size', 'Huge'), /choices: Small, Large/);

  const file = path.join(tmp, 'note.txt');
  fs.writeFileSync(file, 'hi');
  const attach = await refOf(codex, tab, 'attach');
  await assert.rejects(codex('file_upload', { tabId: tab, ref: attach, paths: ['/no/such/file'] }), /no such file/);
  await codex('file_upload', { tabId: tab, ref: attach, paths: [file] });
  assert.equal(await js(codex, tab, 'out.textContent'), 'note.txt');

  await assert.rejects(codex('click', { tabId: tab, ref: await refOf(codex, tab, 'locked') }), /disabled/);
  await codex('click', { tabId: tab, ref: await refOf(codex, tab, 'far away') }); // off screen
  assert.equal(await js(codex, tab, 'out.textContent'), 'bottom');
  const far = await refOf(codex, tab, 'far away');
  await codex('scroll', { tabId: tab, direction: 'up', pixels: 99999 });
  assert.equal(await js(codex, tab, 'scrollY'), 0);
  assert.equal((await codex('scroll', { tabId: tab, direction: 'down' })).scrolled, true);
  await codex('scroll', { tabId: tab, direction: 'up', pixels: 99999 });
  await codex('hover', { tabId: tab, x: 10, y: 10 });
  await codex('drag', { tabId: tab, from: { x: 30, y: 310 }, to: { x: 400, y: 310 } });
  assert.equal(await js(codex, tab, 'drag.style.left'), '400px');
  await codex('click', { tabId: tab, x: 40, y: 12, clickCount: 2 });
  assert.equal(await js(codex, tab, 'b.dataset.n'), '2');

  await js(codex, tab, 'document.activeElement.blur()');
  await assert.rejects(codex('type_text', { tabId: tab, text: 'lost' }), /nothing is focused/);
  await codex('navigate', { tabId: tab, url: base });
  await assert.rejects(codex('click', { tabId: tab, ref: far }), /no longer on the page/);
  await codex('tab_close', { tabId: tab });
});

it('console, network, batch and gif', async () => {
  const tab = await open(codex);
  const log = await codex('console_messages', { tabId: tab });
  assert.ok(log.messages.some((m) => m.text === 'fixture ready'), 'earlier output is replayed');
  assert.deepEqual((await codex('console_messages', { tabId: tab, onlyErrors: true })).messages.map((m) => m.text), ['fixture problem']);
  await codex('network_requests', { tabId: tab });
  await js(codex, tab, 'fetch("/two?q=1").then(r=>r.status)');
  const net_ = await codex('network_requests', { tabId: tab, urlPattern: '/two' });
  assert.equal(net_.requests[0].status, 200);

  const batch = await codex('batch', { actions: [
    { tool: 'tab_new', args: { url: base } }, { tool: 'wait', args: { seconds: 0.5 } },
    { tool: 'click', args: { x: 40, y: 12 } }, { tool: 'eval_js', args: { expression: 'out.textContent' } },
    { tool: 'nope' }, { tool: 'read_page' },
  ] });
  assert.equal(batch.results[3].result.value, 'clicked 1');
  assert.equal(batch.completed, false);
  assert.equal(batch.notRun, 1);
  await codex('tab_close', { tabId: batch.results[0].result.tabId });

  await codex('gif_record', { tabId: tab, action: 'start' });
  await codex('click', { tabId: tab, x: 40, y: 12 });
  await codex('scroll', { tabId: tab, direction: 'down' });
  const gif = await codex('gif_record', { tabId: tab, action: 'stop', filename: 'e2e' });
  assert.equal(gif.frames, 3);
  assert.equal(fs.readFileSync(gif.path).subarray(0, 6).toString(), 'GIF89a');
  if (process.env.KEEP_GIF) fs.copyFileSync(gif.path, process.env.KEEP_GIF);
  fs.rmSync(gif.path);
  await codex('tab_close', { tabId: tab });
});

it('the debugger lets go of an idle tab and comes back when needed', async () => {
  const tab = await open(codex);
  await js(codex, tab, 'window.kept=1');
  // Emulated focus ends with the debugger session, so a page timer can see it.
  await js(codex, tab, 'window.lost=0;setInterval(()=>{if(!document.hasFocus())lost=1},500);0');
  await sleep(33000);
  assert.equal(await js(codex, tab, 'kept+":"+lost'), '1:1');
  await codex('tab_close', { tabId: tab });
});
