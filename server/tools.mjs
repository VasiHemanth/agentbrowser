// Browser tool definitions shared by the hub, the SDK adapter, and mcp-proxy.
// Names, args and result shapes come from PROTOCOL.md ("Browser tools").
// Dependency-free on purpose: importable from any module without side effects.

// External agents must name a tab. Only side panel chats may leave it out.
const TAB = "Target tab id, from tab_new or tabs_list. Required, except in side panel chats, where omitting it means the tab in view";
const tabId = { type: "number", description: TAB };
const ref = { type: "string", description: "Element ref from find or get_interactive_elements" };
const point = {
  type: "object",
  properties: {
    ref,
    x: { type: "number", description: "Viewport x coordinate" },
    y: { type: "number", description: "Viewport y coordinate" }
  },
  required: []
};

export const TOOLS = [
  {
    name: "tabs_list",
    description: "List the tabs you can use: those in AgentBrowser tab groups, or every open tab in a side panel chat. Returns {tabs:[{tabId,url,title,active}]}.",
    args: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "tab_new",
    description: "Open a tab in the background, in your own tab group, optionally at a URL. The user's view does not change. Returns {tabId}.",
    args: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL to open in the new tab (optional)" }
      },
      required: []
    }
  },
  {
    name: "tab_close",
    description: "Close a tab by id, discarding unsaved input on it. Close the tabs you open when done. Returns {closed:true}, or an error if it did not close.",
    args: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Id of the tab to close" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "navigate",
    description: "Navigate a tab to a URL and wait for the load event (20s cap, then returns the current state). Fails if the page has unsaved changes, unless force is true. Returns {url, title}.",
    args: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL to navigate to" },
        force: { type: "boolean", description: "Discard unsaved changes on the current page" },
        tabId: { type: "number", description: TAB }
      },
      required: ["url"]
    }
  },
  {
    name: "read_page",
    description: "Read the visible text of a page (document.body.innerText, capped at maxChars, default 60000). Returns {url, title, text}.",
    args: {
      type: "object",
      properties: {
        tabId: { type: "number", description: TAB },
        maxChars: { type: "number", description: "Maximum characters of text to return (default 60000)" }
      },
      required: []
    }
  },
  {
    name: "screenshot",
    description: "Capture a screenshot of a tab, even when it is hidden. Use region with scale 2 to zoom in, or scale 0.5 for a smaller image.",
    args: {
      type: "object",
      properties: {
        region: {
          type: "object",
          description: "Part of the viewport to capture",
          properties: {
            x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" }
          },
          required: ["x", "y", "width", "height"]
        },
        scale: { type: "number", description: "0.1 to 4; default 1" },
        tabId: { type: "number", description: TAB }
      },
      required: []
    }
  },
  {
    name: "click",
    description: "Click an element by ref (preferred: it scrolls into view and fails if covered or disabled) or at viewport coordinates. Trusted input. Returns {clicked:true, x, y}, plus dialog if the click opened one.",
    args: {
      type: "object",
      properties: {
        ref,
        button: { type: "string", enum: ["left", "right", "middle"], description: "Default left" },
        clickCount: { type: "number", description: "1, 2 for double click, 3 for triple click" },
        x: { type: "number", description: "Viewport x coordinate" },
        y: { type: "number", description: "Viewport y coordinate" },
        tabId: { type: "number", description: TAB }
      },
      required: []
    }
  },
  {
    name: "type_text",
    description: "Type text into the focused element, or into ref if given. Trusted input, works in rich editors. Fails if nothing is focused. Returns {typed:<charcount>, into}.",
    args: {
      type: "object",
      properties: {
        ref,
        text: { type: "string", description: "Text to insert at the caret" },
        tabId: { type: "number", description: TAB }
      },
      required: ["text"]
    }
  },
  {
    name: "press_key",
    description: "Press a key or modifier combo, e.g. \"Enter\", \"Tab\", \"Escape\", \"Backspace\", \"ArrowDown\", \"Meta+A\", \"Meta+C\", \"Meta+V\". Returns {pressed:key}.",
    args: {
      type: "object",
      properties: {
        key: { type: "string", description: "Key name, optionally with modifiers joined by +" },
        tabId: { type: "number", description: TAB }
      },
      required: ["key"]
    }
  },
  {
    name: "eval_js",
    description: "Evaluate a JavaScript expression in the page (Runtime.evaluate, returnByValue, awaits promises). Returns {value}; page errors come back as a tool error.",
    args: {
      type: "object",
      properties: {
        expression: { type: "string", description: "JavaScript expression to evaluate" },
        tabId: { type: "number", description: TAB }
      },
      required: ["expression"]
    }
  },
  {
    name: "get_interactive_elements",
    description: "List up to 255 interactive elements with refs, roles, text and centre coordinates. Returns {elements:[{ref, tag, role, text, x, y, width, height, inView}]}.",
    args: {
      type: "object",
      properties: {
        tabId: { type: "number", description: TAB },
        maxElements: { type: "number", description: "Maximum elements to return (default 255, max 255)" }
      },
      required: []
    }
  },
  {
    name: "find",
    description: "Find interactive elements whose name, role or placeholder match some words, best match first, including parts of the page out of view. Returns {elements:[{ref, role, text, ...}]}.",
    args: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to match, e.g. \"reply button\"" },
        maxElements: { type: "number", description: "Default 20" },
        tabId
      },
      required: ["query"]
    }
  },
  {
    name: "hover",
    description: "Move the mouse over an element or point without clicking. Returns {hovered:true, x, y}.",
    args: { type: "object", properties: { ...point.properties, tabId }, required: [] }
  },
  {
    name: "drag",
    description: "Press on one element or point, move, and release on another. Returns {dragged:true}.",
    args: { type: "object", properties: { from: point, to: point, tabId }, required: ["from", "to"] }
  },
  {
    name: "scroll",
    description: "Scroll the page, or the scrollable box under a ref or point. With only a ref, scroll that element into view. Returns {scrolled, position, max}; scrolled is false at the end.",
    args: {
      type: "object",
      properties: {
        direction: { type: "string", enum: ["up", "down", "left", "right"], description: "Omit to scroll a ref into view" },
        pixels: { type: "number", description: "Distance; default is 80% of the viewport" },
        ...point.properties,
        tabId
      },
      required: []
    }
  },
  {
    name: "form_input",
    description: "Set a text field, dropdown, checkbox or radio directly. Use type_text for rich editors. Returns {value}.",
    args: {
      type: "object",
      properties: {
        ref,
        value: { type: ["string", "number", "boolean"], description: "Text, option value or label, or true/false for a checkbox" },
        tabId
      },
      required: ["ref", "value"]
    }
  },
  {
    name: "file_upload",
    description: "Put local files into a file input. Do not click the upload button first: it opens a system dialog. Returns {uploaded:<count>}.",
    args: {
      type: "object",
      properties: {
        ref,
        paths: { type: "array", items: { type: "string" }, description: "Absolute paths on this machine" },
        tabId
      },
      required: ["ref", "paths"]
    }
  },
  {
    name: "handle_dialog",
    description: "Answer an open alert, confirm or prompt. Other tools fail while one is open and quote its message.",
    args: {
      type: "object",
      properties: {
        accept: { type: "boolean", description: "true for OK, false for Cancel" },
        promptText: { type: "string", description: "Answer for a prompt" },
        tabId
      },
      required: ["accept"]
    }
  },
  {
    name: "console_messages",
    description: "Read a tab's console output and uncaught errors, newest last. Returns {total, messages:[{level, text, time}]}.",
    args: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Case-insensitive regex to filter by" },
        onlyErrors: { type: "boolean" },
        limit: { type: "number", description: "Default 100, max 500" },
        clear: { type: "boolean", description: "Forget messages after reading" },
        tabId
      },
      required: []
    }
  },
  {
    name: "network_requests",
    description: "Read requests a tab has made since the first call, without headers or bodies. Returns {total, requests:[{method, url, type, status}]}.",
    args: {
      type: "object",
      properties: {
        urlPattern: { type: "string", description: "Only URLs containing this" },
        limit: { type: "number", description: "Default 100, max 500" },
        clear: { type: "boolean", description: "Forget requests after reading" },
        tabId
      },
      required: []
    }
  },
  {
    name: "gif_record",
    description: "Record a tab as a GIF, one frame per action, newest 50 kept. Start, act, then stop. Stop returns {path, frames}.",
    args: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "stop"] },
        filename: { type: "string", description: "Used on stop" },
        tabId
      },
      required: ["action"]
    }
  },
  {
    name: "wait",
    description: "Wait up to 10 seconds, for a page to settle. Returns {waited}.",
    args: {
      type: "object",
      properties: { seconds: { type: "number", description: "Up to 10" } },
      required: ["seconds"]
    }
  },
  {
    name: "batch",
    description: "Run up to 25 tools in order in one call, stopping at the first error. With tabId, no other agent can act on that tab until it finishes. Steps without a tabId use the batch's, or the tab last opened by tab_new in the batch. Keep the total under 50 seconds. Returns {completed, results, notRun}.",
    args: {
      type: "object",
      properties: {
        actions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              tool: { type: "string", description: "Tool name" },
              args: { type: "object", description: "That tool's arguments" }
            },
            required: ["tool"]
          }
        },
        tabId
      },
      required: ["actions"]
    }
  }
];

export const TOOL_NAMES = TOOLS.map((t) => t.name);

/**
 * Pull screenshots out of a result so a model gets them as images, not base64.
 * value is undefined when the result was nothing but an image.
 */
export function splitImages(tool, result) {
  const images = [];
  const take = (r) => {
    images.push({ base64: r.base64, mimeType: r.mimeType || "image/png" });
    return `image ${images.length}`;
  };
  if (tool === "screenshot" && result && result.base64) {
    take(result);
    return { value: undefined, images };
  }
  if (tool === "batch" && result && Array.isArray(result.results)) {
    const results = result.results.map((r) =>
      (r.tool === "screenshot" && r.result && r.result.base64 ? { ...r, result: take(r.result) } : r));
    return { value: { ...result, results }, images };
  }
  return { value: result, images };
}
