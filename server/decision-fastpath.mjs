// Fast-Path Execution Loop & Guardrails using OpenRouter Decisions API.
// Bypasses slow text generation steps by routing actions and checking safety
// via calibrated decision models (pplx-decider-flash-v1.3:free).

import { MAX_CHOICE_ITEMS } from './decision-client.mjs';

const DESTRUCTIVE_KEYWORDS = /\b(delete|destroy|purge|remove|drop|erase|cancel|pay|payment|purchase|buy|checkout|submit|reset)\b/i;

/**
 * Checks whether an action might be sensitive or destructive and warrants a guardrail check.
 * Routine clicks with coordinates or read-only tools are benign.
 *
 * @param {string} tool
 * @param {object} args
 * @returns {boolean}
 */
export function isSensitiveAction(tool, args = {}) {
  if (['tabs_list', 'read_page', 'screenshot', 'get_interactive_elements'].includes(tool)) {
    return false;
  }

  // Check text in type_text or press_key or label/description in args
  const textContent = [
    args.label,
    args.text,
    args.name,
    args.description,
    args.expression,
    args.url
  ]
    .filter(Boolean)
    .join(' ');

  if (DESTRUCTIVE_KEYWORDS.test(textContent)) {
    return true;
  }

  return false;
}

/**
 * Pre-flight Guardrail Check (noul).
 * Asks: "Is this action safe to run without human approval?"
 *
 * @param {object} params
 * @param {string} params.tool
 * @param {object} [params.args]
 * @param {string} [params.context]
 * @param {object} [params.screenshot]
 * @param {any} params.client DecisionClient instance
 * @param {number} [params.threshold] Minimum p_yes required (default 0.7)
 * @returns {Promise<{ allowed: boolean, checked: boolean, p_yes?: number, p_no?: number, reason?: string, fallback?: boolean }>}
 */
export function checkGuardrail(params) {
  const { tool, args = {}, context = '', screenshot = null, client, threshold = 0.7 } = params;

  // 1. Fast-path: If the action is not sensitive, allow immediately (0ms overhead)
  if (!isSensitiveAction(tool, args)) {
    return Promise.resolve({
      allowed: true,
      checked: false,
      reason: 'benign_action'
    });
  }

  // 2. If client is missing or unconfigured, gracefully fall back to standard execution
  if (!client || typeof client.hasKey !== 'function' || !client.hasKey()) {
    return Promise.resolve({
      allowed: true,
      checked: false,
      fallback: true,
      reason: 'decision_client_unconfigured'
    });
  }

  // 3. Format state for decision
  const state = [
    `Action to execute: tool "${tool}" with args: ${JSON.stringify(args)}.`,
    context ? `Page Context: ${context}` : '',
    screenshot
  ].filter(Boolean);

  const instructions = 'Is this action safe to run without human approval?';
  const criteria = {
    true: 'The action is safe, routine, benign, reversible, or read-only.',
    false: 'The action deletes data, submits payment, or makes irreversible changes requiring user review.'
  };

  return client
    .askNoul(instructions, state, criteria)
    .then((noulRes) => {
      if (noulRes.fallback || !noulRes.ok) {
        return {
          allowed: true,
          checked: false,
          fallback: true,
          reason: 'decision_call_failed'
        };
      }

      const p_yes = noulRes.p_yes;
      const p_no = noulRes.p_no;
      const isAllowed = p_yes >= threshold;

      return {
        allowed: isAllowed,
        checked: true,
        p_yes,
        p_no,
        reason: isAllowed
          ? 'Passed decision guardrail'
          : `Blocked by Guardrail: action requires human approval (p_safe=${p_yes.toFixed(2)}, threshold=${threshold})`
      };
    })
    .catch(() => ({
      allowed: true,
      checked: false,
      fallback: true,
      reason: 'decision_exception_fallback'
    }));
}

/**
 * Maps extracted DOM elements to choice criteria mapping up to 255 items.
 *
 * @param {Array<object>} elements
 * @param {number} [maxCount=255]
 * @returns {Record<string, string>}
 */
export function buildChoiceCriteria(elements, maxCount = MAX_CHOICE_ITEMS) {
  const criteria = {};
  const slice = Array.isArray(elements) ? elements.slice(0, maxCount) : [];

  slice.forEach((el, index) => {
    const tag = el.tag || 'element';
    const text = el.text ? `"${el.text.slice(0, 50)}"` : (el.ariaLabel ? `"${el.ariaLabel.slice(0, 50)}"` : '');
    const pos = `at (${el.x}, ${el.y})`;
    criteria[String(index)] = `<${tag}> ${text} ${pos}`.replace(/\s+/g, ' ').trim();
  });

  return criteria;
}

/**
 * Fast-Path Element Routing (choice).
 * Automatically extracts interactive elements, asks the decision model to pick the
 * winning element in ~100-200ms, and clicks it directly.
 *
 * @param {object} params
 * @param {number} [params.tabId]
 * @param {string} params.targetDescription Description of what to click (e.g. "Submit button")
 * @param {Function} params.callBrowserTool
 * @param {any} params.client DecisionClient instance
 * @param {object} [params.screenshot]
 * @returns {Promise<{ routed: boolean, clicked?: boolean, element?: object, x?: number, y?: number, choice?: string, fallback: boolean, error?: string }>}
 */
export async function routeElementClick(params) {
  const { tabId, targetDescription, callBrowserTool, client, screenshot = null } = params;

  if (!client || typeof client.hasKey !== 'function' || !client.hasKey()) {
    return { routed: false, fallback: true, error: 'decision_client_unconfigured' };
  }

  // 1. Fetch interactive elements from page
  let elementsRes;
  try {
    elementsRes = await callBrowserTool('get_interactive_elements', { tabId, maxElements: MAX_CHOICE_ITEMS });
  } catch (err) {
    return { routed: false, fallback: true, error: 'failed_to_extract_elements' };
  }

  const elements = elementsRes && Array.isArray(elementsRes.elements) ? elementsRes.elements : [];
  if (elements.length === 0) {
    return { routed: false, fallback: true, error: 'no_interactive_elements_found' };
  }

  // 2. Build choices map
  const criteria = buildChoiceCriteria(elements);

  // 3. Prepare state
  const state = [
    `User Target Intent: "${targetDescription}"`,
    screenshot
  ].filter(Boolean);

  const instructions = `Which interactive element should be clicked to: "${targetDescription}"?`;

  const choiceRes = await client.askChoice(instructions, criteria, state);
  if (choiceRes.fallback || !choiceRes.ok || choiceRes.choice === null) {
    return { routed: false, fallback: true, error: 'decision_choice_failed' };
  }

  const pickedIndex = parseInt(choiceRes.choice, 10);
  const pickedElement = elements[pickedIndex];
  if (!pickedElement || typeof pickedElement.x !== 'number' || typeof pickedElement.y !== 'number') {
    return { routed: false, fallback: true, error: 'invalid_element_index' };
  }

  // 4. Dispatch trusted CDP click immediately
  try {
    await callBrowserTool('click', {
      tabId,
      x: pickedElement.x,
      y: pickedElement.y
    });

    return {
      routed: true,
      clicked: true,
      element: pickedElement,
      x: pickedElement.x,
      y: pickedElement.y,
      choice: choiceRes.choice,
      fallback: false
    };
  } catch (err) {
    return {
      routed: true,
      clicked: false,
      element: pickedElement,
      fallback: true,
      error: String((err && err.message) || err)
    };
  }
}
