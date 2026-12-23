# AgentBrowser

A Chrome side panel that chats with a coding harness while the harness drives
your real browser. The extension executes browser actions through
`chrome.debugger` (CDP) in your normal, logged-in profile. The chat backend is
pluggable: the Claude Agent SDK runs in-process, the Claude Code CLI runs
headless, and any MCP-capable harness (Codex, Gemini CLI, Cursor, another
Claude Code) can attach through a small stdio proxy.

Message shapes, tool names, and file paths are specified in
[PROTOCOL.md](PROTOCOL.md). That file is the source of truth; this one is the
tour. [DESIGN.md](DESIGN.md) covers why the pieces are shaped the way they are.

## Why CDP

Synthetic events from content scripts carry `isTrusted: false` and modern
editors (Lexical, React composers) ignore them. Input dispatched via
`chrome.debugger` is trusted: CDP clicks and `Input.insertText` land exactly
like a human's, verified against the Threads composer on 2026-08-01. Because
the extension attaches to your existing profile, there is no separate
automation profile, no re-login, and no content scripts.
The manifest asks for `debugger, tabs, tabGroups, storage, offscreen,
sidePanel` and access to all sites.

## Architecture

```
side panel  <-- runtime Port -->  service worker  <-- offscreen doc / WebSocket -->  hub (127.0.0.1:9010)
                                        |                                              |
                                  chrome.debugger                              adapters (SDK, CLI)
                                   (CDP executor)                              mcp-proxy.mjs (external harnesses)
```

The hub (`server/hub.mjs`) relays chat between the panel and the active
adapter, and relays tool calls from any harness to the extension, which
executes them via CDP and returns the result.

## Requirements

- Chrome (or any Chromium with `chrome.debugger` and `sidePanel`)
- Node.js 20.11 or newer
- At least one backend: a coding CLI on your PATH, or an Anthropic/OpenAI API key

## Install

AgentBrowser has two local pieces that must come from the **same checkout**:

- `extension/` runs in Chrome and is the only component allowed to control
  tabs through `chrome.debugger`.
- `server/` is the local companion hub. It starts a selected coding CLI and
  exposes the MCP proxy to Codex and other harnesses.

```bash
git clone https://github.com/VasiHemanth/agentbrowser.git
cd agentbrowser/server
npm install
npm start          # listens on ws://127.0.0.1:9010
```

Then load the extension:

1. Open `chrome://extensions` and enable Developer mode.
2. Disable or remove every other unpacked copy named **AgentBrowser**. Two
   copies on the same port continuously displace each other.
3. Load unpacked, and select **this checkout's** `extension/` directory.
4. Click the AgentBrowser toolbar icon. The side panel opens; the status dot
   turns green when the hub is reachable.

Keep exactly one extension connected to one hub. In this checkout the three
paths must agree:

```text
extension: extension/
hub:       server/hub.mjs
MCP proxy: server/mcp-proxy.mjs
```

The extension cannot inspect a user's PATH or discover installed coding CLIs;
that belongs to the local hub. It resolves a selected CLI from `PATH` (plus a
few common macOS locations) when a chat starts. If a GUI-launched hub cannot
find yours, set `AGENTCHAT_BIN_<NAME>` to its absolute path, for example
`AGENTCHAT_BIN_CODEX=/opt/homebrew/bin/codex`.

The status dot should stay green. If it flips green/red about every three
seconds and the hub log contains `extension displaced by new connection`,
unload the duplicate extension in `chrome://extensions`; a normal Codex or
OpenCode MCP connection does not displace the extension.

Type a message, pick an adapter from the dropdown if you don't want the
default from `server/config.json`, and send. Tool activity shows up as compact
chips in the transcript.

Override the port with `AGENTCHAT_PORT`. To keep the hub running across
logins, [server/autostart.md](server/autostart.md) has a launchd recipe for
macOS. Logs go to `/tmp/agentbrowser-hub.log` when started by that recipe.
If the hub reports the port is in use, another local hub is already running.

## Use Codex or another external harness

The Chrome extension stays responsible for browser control; the coding harness
connects to the hub through the stdio MCP proxy. It is not necessary to open a
second AgentBrowser extension for each harness.

```text
Codex / OpenCode / other MCP client
              │ stdio
       server/mcp-proxy.mjs
              │ WebSocket, localhost only
         server/hub.mjs
              │
        one Chrome extension
```

Use the Codex command in [Codex setup](#codex-setup) after the hub is running.
For a safe first check, ask Codex to open a new tab; it should
not need the side-panel chat to control the browser.

## Picking a model

The adapter dropdown is filled from the hub, not hardcoded: on connect the hub
tells the panel which adapters exist, what each one is called, which models it
can run, and which model it uses by default. Adapters with no model switch
(most of the CLIs, which read their own config) show an empty model list.

Changing the model mid-chat restarts that chat's session, because the model is
fixed when the session is created. You get a "session restarted with model X"
line in the transcript and the next turn starts with no history. Leaving the
model alone never restarts anything.

## Using an API key instead of a CLI

Two adapters, `anthropic-api` and `openai-api`, call the provider's API
directly instead of shelling out to a CLI. They are useful when you don't have
that vendor's CLI installed or logged in, or when you want to pin a specific
model without touching a CLI config.

They need a key. Paste it into the panel; the hub writes it to
`~/.agentchat/keys.json` with mode 0600 in a directory with mode 0700, and that
is the only place it goes. The key never leaves the machine except in the
request to the provider you gave it for, never comes back to the panel (the
panel only ever learns whether a key is set), and never appears in the hub's
log, in a chat message, or in an error. Clearing the field deletes the key.

API adapters get the same browser tools the CLI adapters get, so
"summarize this page" or "fill this form" works the same way. What they don't
get is a CLI's file and shell tools, so attachments arrive as paths they can't
open. Use a CLI adapter when a turn needs to read files off disk.

Send a chat to an API adapter with no key and nothing is spawned: the
transcript gets an error naming the missing key and the turn ends.

## Tabs, files, and voice

The panel sends more than your text with each message.

- Tab context: the tab you are looking at goes along with every message, so
  "summarize this page" or "fill this form" works without you pasting a URL.
  The harness gets its tabId and uses it for `read_page`, `screenshot`, and
  `eval_js`.
- `@` tagging: type `@` in the composer to pick other open tabs by title. Each
  tagged tab is sent with the message and the harness can read any of them.
  Tag two tabs to ask for a comparison.
- Attachments: pick or drop files into the composer. The panel base64-encodes
  them and the hub writes them to
  `<tmpdir>/agentchat-uploads/<chatId>/<name>`, then tells the harness the
  absolute paths so it can open them with its file tools. Total decoded size
  per message is capped at 8 MB; over that the message is rejected with an
  error in the transcript and nothing is written. The upload directory for a
  chat is deleted when its session is disposed.
- Mic: the mic button dictates into the composer. It fills the text box, it
  does not send; you still read it and hit send.

## Taking control of a form

Ask the harness to fill a form on the page you have open and it reads the
form first (labels, names, types, current values), then clicks each field and
types into it with trusted CDP input, then reads the values back so you can
check them.

It will not click submit, send, post, or buy unless you asked for that in the
chat. Filling is not permission to submit. If you want it to go through, say
so: "fill it and submit".

## Adapters

Selected per chat or via `server/config.json`:

- `claude-agent-sdk`: runs `@anthropic-ai/claude-agent-sdk` inside the hub
  process. The same browser tools are exposed to the model as an in-process
  MCP server; screenshots come back as images the model can see. One SDK
  session per chat, so context carries across turns.
- `claude-cli`: spawns `claude -p` in stream-json mode with a generated MCP
  config pointing at `mcp-proxy.mjs`. The child process stays alive for the
  whole session. Useful if you want the full Claude Code toolset (files,
  bash) alongside the browser tools.

Six more CLIs are wrapped by `server/adapters/generic-cli.mjs`. These spawn
one process per turn and resume the CLI's own session between turns; browser
tools attach through `mcp-proxy.mjs`:

- `codex`: `codex exec --json`, resumes via `codex exec resume <thread id>`,
  MCP attached per invocation with `-c mcp_servers.browser.*` overrides.
- `opencode`: `opencode run --format json`, resumes via `-s <sessionID>`,
  MCP via a generated `opencode.json` in a temp dir used as cwd.
- `copilot`: `copilot -p ... -s`, plain-text reply, deterministic session via
  `--session-id <uuid>` reused every turn, MCP via `--additional-mcp-config`.
- `grok`: `grok -p ... --output-format json`, resumes via `--resume
  <sessionId>`, MCP via a generated `.grok/config.toml` in a temp cwd.
- `agy`: `agy -p ...`, plain-text reply, resumes via `--conversation <id>`
  (id found by diffing the conversations dir after turn 1, `-c` fallback),
  MCP registered once in the global `~/.gemini/config/mcp_config.json`
  (merge-only; existing entries are kept).
- `gemini`: `gemini -p ... -o stream-json`, resumes via `-r <session_id>`,
  MCP via a generated `.gemini/settings.json` in a temp cwd, other configured
  servers excluded with `--allowed-mcp-server-names browser`.

Each CLI is looked up on your `PATH`. If yours lives somewhere unusual, set
`AGENTCHAT_BIN_<NAME>` to an absolute path, e.g.
`AGENTCHAT_BIN_CODEX=/opt/homebrew/bin/codex`.

Two more talk to a provider API directly and need a key rather than a CLI:

- `anthropic-api`: Anthropic's API, key stored under the `anthropic` provider.
- `openai-api`: OpenAI's API, key stored under the `openai` provider.

## Using any other harness

`server/mcp-proxy.mjs` is a stdio MCP server that forwards tool calls to the
hub over WebSocket. Any harness that speaks MCP can drive the browser by
adding it to its MCP config:

```json
{
  "mcpServers": {
    "agentbrowser": {
      "command": "node",
      "args": ["/absolute/path/to/agentbrowser/server/mcp-proxy.mjs"]
    }
  }
}
```

Start the hub, keep the extension loaded, and the harness gets the same
tools the built-in adapters use, with no adapter of its own. Cursor, Cline,
Qwen CLI, Codex, Gemini CLI and Claude Code all take a config in this shape;
only the file name differs (`config.toml` for Codex, `settings.json` for
Gemini, `.mcp.json` for Claude Code).

### Codex setup

With the hub running and the unpacked `extension/` loaded in Chrome, register
the stdio proxy once:

```bash
codex mcp add agentbrowser -- node /absolute/path/to/agentbrowser/server/mcp-proxy.mjs
```

Restart Codex or open a new task so it loads the new MCP server. A safe first
check is: “Use AgentBrowser to open example.com and read it.” The same browser tools are
available to Codex only while the hub is reachable and the extension status
dot is green.

Three more take the same server definition under a different key:

| client | where the server goes |
|---|---|
| [OpenClaw](https://docs.openclaw.ai/cli/mcp) | `mcp.servers` in `openclaw.json`, or `openclaw mcp add browser --command node --arg <path>` |
| [Muse Code](https://dev.meta.ai/docs/muse-code/extending) | `mcp_servers` in the settings file, with `"transport": "stdio"` |
| [Hermes Agent](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp) | `mcp_servers` in `~/.hermes/config.yaml`, or `hermes mcp add browser --command node --args <path>` |

The one requirement is **stdio** transport, since `mcp-proxy.mjs` is a stdio
server. A client that only speaks HTTP to MCP servers cannot reach it as
things stand. Prime Agent is the case in point: it is an MCP client, but its
host "drops non-HTTP entries", so stdio servers never reach the kernel.

Python agent frameworks reach it the same way. LangGraph and DeepAgents both
load stdio MCP servers through
[`langchain-mcp-adapters`](https://github.com/langchain-ai/langchain-mcp-adapters):

```python
from langchain_mcp_adapters.client import MultiServerMCPClient

client = MultiServerMCPClient({
    "agentbrowser": {
        "command": "node",
        "args": ["/absolute/path/to/agentbrowser/server/mcp-proxy.mjs"],
        "transport": "stdio",
    }
})
tools = await client.get_tools()
```

## Staying out of your way

Agents work in background tabs. Opening, clicking, typing and screenshots all
happen without changing the tab you are looking at.

- **Tab groups.** Each agent gets its own Chrome tab group, named after its MCP
  client (`Codex`, `Claude Code`). Set `AGENTBROWSER_NAME` in the MCP server's
  environment to choose the name.
- **Your tabs are yours.** An external agent sees and controls only tabs in
  AgentBrowser groups. To hand it one of yours, drag the tab into its group.
  Agents can use each other's tabs, so a cleanup run can close what an earlier
  one left open.
- **Explicit targets.** External agents must pass a `tabId`. Side panel chats
  still default to the tab in view, and can use any tab.
- **Links that open a tab** from a hidden page join the agent's group, and you
  are returned to your tab. Chrome may show the new tab for a moment first.
  Pages that open a separate pop-up window can still take focus.
- **The debugging bar** goes away about 30 seconds after an agent stops using a
  tab (two minutes if it is reading console or network logs).
- Tabs agents open are muted until you switch to them.

Reloading the extension or restarting Chrome makes it forget its groups. Tabs
left in them count as yours from then on.

## Browser tools

| tool | args | result |
|---|---|---|
| `tabs_list` | `{}` | `{tabs:[{tabId,url,title,active}]}` |
| `tab_new` | `{url?}` | `{tabId}`, opened in the background |
| `tab_close` | `{tabId}` | `{closed:true}`, or an error if it did not close |
| `navigate` | `{url, tabId, force?}` | `{url, title}` after load (20s cap) |
| `read_page` | `{tabId, maxChars?}` | `{url, title, text}` (innerText, 60k char default cap) |
| `find` | `{query, tabId, maxElements?}` | `{elements:[{ref, role, text, ...}]}`, best match first |
| `get_interactive_elements` | `{tabId, maxElements?}` | `{elements:[...]}`, up to 255 |
| `screenshot` | `{tabId, region?, scale?}` | PNG image |
| `click` | `{ref \| x,y, button?, clickCount?, tabId}` | `{clicked:true, x, y, dialog?}` |
| `hover`, `drag` | `{ref \| x,y}`, `{from, to}` | |
| `scroll` | `{direction?, pixels?, ref? \| x,y, tabId}` | `{scrolled, position, max}` |
| `type_text` | `{text, ref?, tabId}` | `{typed, into}`; fails if nothing is focused |
| `press_key` | `{key, tabId}` | `{pressed:key}` (e.g. "Enter", "Escape", "Meta+A") |
| `form_input` | `{ref, value, tabId}` | `{value}` |
| `file_upload` | `{ref, paths, tabId}` | `{uploaded}` |
| `handle_dialog` | `{accept, promptText?, tabId}` | `{handled, type, message}` |
| `eval_js` | `{expression, tabId}` | `{value}` |
| `console_messages` | `{pattern?, onlyErrors?, limit?, clear?, tabId}` | `{total, messages}` |
| `network_requests` | `{urlPattern?, limit?, clear?, tabId}` | `{total, requests}`, from the first call on |
| `gif_record` | `{action:"start"\|"stop", filename?, tabId}` | `{path, frames}` on stop |
| `wait` | `{seconds}` | up to 10 |
| `batch` | `{actions:[{tool,args}], tabId?}` | `{completed, results, notRun}` |

Prefer a `ref` over coordinates: a ref click scrolls the element into view and
fails if it is covered, disabled or gone. Refs stop working after a navigation.

The service worker runs one whole tool at a time per tab, so two agents cannot
mix their input. `batch` with a `tabId` holds the tab for all its steps.
Different tabs run in parallel. Elements inside iframes are not listed; use a
screenshot and coordinates for those.

## Tests

```bash
cd server
npm test           # pricing, API adapters, protocol v1.3
npm run test:e2e   # end-to-end against a real hub over a real WebSocket
npm run test:browser   # real Chromium; set AGENTBROWSER_CHROME to its binary
npm run smoke      # hub routing round trip; needs `npm start` in another shell

cd ../extension
node --test markdown.test.mjs overlay.test.mjs sidepanel.test.mjs sidepanel.dom.test.mjs
```

No test spends model tokens or spawns a CLI. The end-to-end suite points the
hub at `server/stub-adapter.mjs` via `AGENTCHAT_ADAPTER_MODULE`.

## Known constraints

- Chrome allows one debugger client per tab. If DevTools is open on a tab, or
  another CDP client is attached to it, tool calls on that tab fail until
  the other client detaches. Use different tabs or close DevTools.
- Chrome shows an "is being debugged" infobar while the debugger is attached.
  Dismissing it detaches the debugger; the next tool call re-attaches.
- The hub only accepts extension ids it knows, and an unpacked extension's id
  depends on its folder. For another checkout, copy the id from
  `chrome://extensions` into `AGENTCHAT_EXTENSION_IDS` (comma separated) and
  restart the hub.
- The hub accepts one extension connection. Loading the extension in a second
  Chrome profile or window displaces the first: the old socket is closed and
  its in-flight tool calls fail with "displaced".
- Tool calls time out at the hub after 60 seconds.
- Adapter sessions are kept per chat and disposed after 30 minutes idle;
  sending to an old chatId after that starts a fresh session. Switching the
  adapter or the model dropdown mid-chat also ends the old session, so that
  turn starts with no history.
- API keys are per provider, not per adapter: one Anthropic key serves every
  adapter that talks to Anthropic. They are stored in plain text in
  `~/.agentchat/keys.json`, protected by file permissions, not encrypted.

## License

MIT. See [LICENSE](LICENSE).
