// Claude Agent SDK adapter (PROTOCOL.md "Adapter interface").
//
// One SDK session per chat session: query() is started once with a streaming
// input generator fed by a queue, so every send() lands in the same
// conversation. Browser tools are exposed to the model as an in-process MCP
// server whose handlers call ctx.callBrowserTool.

import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { TOOLS, TOOL_NAMES, splitImages } from '../tools.mjs';

const MCP_SERVER_NAME = 'browser';
const TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;

const SYSTEM_PROMPT = [
  "You are a browser operator. You control the user's real, logged-in browser",
  'through trusted CDP input using the browser tools. Tabs you open stay in the',
  'background, so the user keeps their view. Read the page (read_page, find or',
  'screenshot) before acting on it, and prefer element refs over coordinates.',
  'A message may start with a <context> block listing the current tab, tabs the',
  'user tagged, and files saved on this machine. When the user says "this page",',
  '"this tab" or names a tagged tab, pass that tabId to read_page, screenshot',
  'and eval_js instead of guessing, and read the tab before you act on it.',
  'Read attached files with your file tools at the paths given.',
  'To fill a form: first read its structure with eval_js over the inputs and',
  'their labels, names, types and current values. Then fill one field at a time',
  'with click on the field followed by type_text; press_key "Tab" moves focus',
  'to the next field when that is easier. After filling, read the values back',
  '(eval_js or read_page) and report what is in each field.',
  'Never click submit, send, post, buy or any equivalent action, and never',
  'publish content anywhere, unless the user explicitly asked for that',
  'submission in this chat. Filling a form is not permission to submit it.'
].join(' ');

// The shapes tools.mjs uses, as zod. One table drives every adapter.
export function toZod(schema) {
  let type;
  if (Array.isArray(schema.type)) type = z.union(schema.type.map((t) => toZod({ type: t })));
  else if (schema.enum) type = z.enum(schema.enum);
  else if (schema.type === 'array') type = z.array(toZod(schema.items || {}));
  else if (schema.type === 'object') {
    type = schema.properties ? z.object(toZodShape(schema)) : z.record(z.any());
  } else if (schema.type === 'number') type = z.number();
  else if (schema.type === 'boolean') type = z.boolean();
  else if (schema.type === 'string') type = z.string();
  else type = z.any();
  return schema.description ? type.describe(schema.description) : type;
}

function toZodShape(schema) {
  const required = new Set(schema.required || []);
  return Object.fromEntries(Object.entries(schema.properties).map(([key, value]) =>
    [key, required.has(key) ? toZod(value) : toZod(value).optional()]));
}

function errorResult(err) {
  const message = err && err.message ? err.message : String(err);
  return { content: [{ type: 'text', text: message }], isError: true };
}

function buildMcpServer(ctx) {
  const tools = TOOLS.map(({ name, description, args: schema }) =>
    tool(name, description, toZodShape(schema), async (args) => {
      try {
        const { value, images } = splitImages(name, await ctx.callBrowserTool(name, args));
        const content = images.map((i) => ({ type: 'image', data: i.base64, mimeType: i.mimeType }));
        if (value !== undefined) content.unshift({ type: 'text', text: JSON.stringify(value) });
        return { content };
      } catch (err) {
        return errorResult(err);
      }
    }));

  return createSdkMcpServer({ name: MCP_SERVER_NAME, version: '1.0.0', tools });
}

function shortToolName(name) {
  return name && name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name;
}

function summarizeToolResult(content) {
  if (content == null) return 'ok';
  if (typeof content === 'string') return truncate(content);
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (block && block.type === 'text' && block.text) parts.push(block.text);
      else if (block && block.type === 'image') parts.push('[image]');
    }
    return truncate(parts.join(' ')) || 'ok';
  }
  return truncate(JSON.stringify(content));
}

function truncate(s, max = 200) {
  if (!s) return s;
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// --- usage ------------------------------------------------------------------
//
// SDKResultMessage.usage is typed NonNullableUsage in
// node_modules/@anthropic-ai/claude-agent-sdk/entrypoints/sdk/coreTypes.d.ts,
// which is the Anthropic API's BetaUsage with every field non-nullable — so the
// wire names are the API's: input_tokens, output_tokens,
// cache_read_input_tokens, cache_creation_input_tokens.
//
// The numbers are per turn, not cumulative. In streaming-input mode the SDK's
// cli.js runs one generator per input prompt and starts that generator's usage
// accumulator at zero, so each `result` message covers only its own turn. The
// hub can add them into session totals without double counting.
const EMPTY_USAGE = {
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null
};

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// Exported so the parser can be tested against a canned result message without
// starting an SDK query.
export function usageFromApi(usage) {
  if (!usage || typeof usage !== 'object') return { ...EMPTY_USAGE };
  return {
    inputTokens: num(usage.input_tokens),
    outputTokens: num(usage.output_tokens),
    cacheReadTokens: num(usage.cache_read_input_tokens),
    cacheWriteTokens: num(usage.cache_creation_input_tokens)
  };
}

export function createClaudeAgentSdkSession(ctx) {
  const abortController = new AbortController();
  let closed = false;
  let activeQuery = null;
  let pushInput = null; // rebound by ensureStarted for the current query
  let wakeCurrent = null; // wakes the current query's generator (for dispose)
  let turn = null; // { emit, resolve, startedAt }
  let turnUsage = { ...EMPTY_USAGE }; // filled by the result message, if it arrives
  const toolNamesById = new Map();

  // Ends the current turn exactly once: optional error event, meta, then done.
  // Every termination path (result, stream error, dispose) goes through here,
  // so exactly one meta lands per turn — with nulls on the paths that never saw
  // a result message, since the contract still wants a meta on those turns.
  function endTurn(errorMessage) {
    const t = turn;
    if (!t) return;
    turn = null;
    if (errorMessage) t.emit({ kind: 'error', message: errorMessage });
    t.emit({
      kind: 'meta',
      model: ctx.model || (ctx.config && ctx.config.model) || null,
      adapter: 'claude-agent-sdk',
      elapsedMs: Date.now() - t.startedAt,
      ...turnUsage
    });
    turnUsage = { ...EMPTY_USAGE };
    t.emit({ kind: 'done' });
    t.resolve();
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'system' && msg.subtype === 'init') {
      if (turn) turn.emit({ kind: 'info', message: `session started (model ${msg.model})` });
      return;
    }
    if (msg.type === 'assistant') {
      const content = msg.message && msg.message.content;
      if (!Array.isArray(content) || !turn) return;
      for (const block of content) {
        if (block.type === 'text' && block.text) {
          turn.emit({ kind: 'token', text: block.text });
        } else if (block.type === 'tool_use') {
          toolNamesById.set(block.id, block.name);
          turn.emit({ kind: 'tool_use', tool: shortToolName(block.name), args: block.input || {} });
        }
      }
      return;
    }
    if (msg.type === 'user') {
      const content = msg.message && msg.message.content;
      if (!Array.isArray(content) || !turn) return;
      for (const block of content) {
        if (block.type === 'tool_result') {
          const name = toolNamesById.get(block.tool_use_id) || 'tool';
          toolNamesById.delete(block.tool_use_id);
          turn.emit({
            kind: 'tool_result',
            tool: shortToolName(name),
            ok: !block.is_error,
            summary: summarizeToolResult(block.content)
          });
        }
      }
      return;
    }
    if (msg.type === 'result') {
      // Read usage before endTurn — endTurn is what emits the meta event.
      turnUsage = usageFromApi(msg.usage);
      if (msg.is_error) {
        const message = Array.isArray(msg.errors) && msg.errors.length > 0
          ? msg.errors.join('; ')
          : (msg.result || msg.subtype || 'error');
        endTurn(message);
      } else {
        endTurn(null);
      }
    }
  }

  function ensureStarted() {
    if (activeQuery) return;
    // Input state is per-query. After a stream error the abandoned generator
    // can stay suspended holding the old wake resolver; sharing one queue
    // with it would let it steal the next message into a dead query. Fresh
    // queue + generator per query makes that impossible.
    const queue = [];
    let wake = null;
    pushInput = (message) => {
      queue.push(message);
      if (wake) {
        const w = wake;
        wake = null;
        w();
      }
    };
    wakeCurrent = () => {
      if (wake) {
        const w = wake;
        wake = null;
        w();
      }
    };
    async function* inputStream() {
      while (!closed) {
        while (queue.length > 0) yield queue.shift();
        if (closed) break;
        await new Promise((resolve) => { wake = resolve; });
      }
    }
    activeQuery = query({
      prompt: inputStream(),
      options: {
        abortController,
        model: ctx.model || (ctx.config && ctx.config.model),
        systemPrompt: SYSTEM_PROMPT,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        // Pre-approval list, not a restriction (the SDK's `tools` option is
        // what restricts). Read is listed because chats can carry attachments
        // the hub saved to disk and named in the prompt.
        allowedTools: [...TOOL_NAMES.map((n) => TOOL_PREFIX + n), 'Read'],
        mcpServers: { [MCP_SERVER_NAME]: buildMcpServer(ctx) },
        persistSession: false
      }
    });
    runReader(activeQuery);
  }

  async function runReader(q) {
    try {
      for await (const msg of q) handleMessage(msg);
      endTurn(closed ? null : 'SDK stream ended unexpectedly');
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      endTurn(closed ? null : message);
    } finally {
      if (activeQuery === q) activeQuery = null;
    }
  }

  return {
    async send(text, emit) {
      if (closed) {
        emit({ kind: 'error', message: 'session disposed' });
        emit({ kind: 'done' });
        return;
      }
      if (turn) {
        emit({ kind: 'error', message: 'a turn is already in progress for this chat' });
        emit({ kind: 'done' });
        return;
      }
      // Below the concurrency guard (so an in-flight turn's tally is never
      // clobbered) but above ensureStarted, which can bail out without
      // reaching endTurn.
      turnUsage = { ...EMPTY_USAGE };
      try {
        ensureStarted();
      } catch (err) {
        emit({ kind: 'error', message: err && err.message ? err.message : String(err) });
        emit({ kind: 'done' });
        return;
      }
      await new Promise((resolve) => {
        turn = { emit, resolve, startedAt: Date.now() };
        pushInput({
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text }] },
          parent_tool_use_id: null,
          session_id: ''
        });
      });
    },

    abort() {
      if (activeQuery) activeQuery.interrupt().catch(() => {});
    },

    dispose() {
      closed = true;
      if (wakeCurrent) wakeCurrent();
      endTurn('session disposed');
      try {
        abortController.abort();
      } catch {
        // ignore
      }
      activeQuery = null;
    }
  };
}
