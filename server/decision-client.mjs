// OpenRouter Decisions API client.
// Talks to POST https://openrouter.ai/api/alpha/decisions
// Default model: perplexity/pplx-decider-flash-v1.3:free
//
// Structured decision layer to bypass slow text generation for routine browser action loops.

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_DECISION_MODEL = 'perplexity/pplx-decider-flash-v1.3:free';
export const OPENROUTER_DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions';
export const DEFAULT_TIMEOUT_MS = 5000;
export const MAX_CHOICE_ITEMS = 255;

/**
 * Lightweight .env parser to load OPENROUTER_API_KEY from project root or server dir.
 *
 * @param {string} [targetPath]
 * @returns {boolean}
 */
export function loadEnv(targetPath) {
  const candidates = [
    targetPath,
    path.join(process.cwd(), '.env'),
    path.join(process.cwd(), 'server', '.env'),
    path.join(process.cwd(), '..', '.env')
  ].filter(Boolean);

  for (const file of candidates) {
    try {
      if (existsSync(file)) {
        const content = readFileSync(file, 'utf8');
        for (const line of content.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const idx = trimmed.indexOf('=');
          if (idx > 0) {
            const key = trimmed.slice(0, idx).trim();
            let val = trimmed.slice(idx + 1).trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
              val = val.slice(1, -1);
            }
            if (!process.env[key]) {
              process.env[key] = val;
            }
          }
        }
        return true;
      }
    } catch {}
  }
  return false;
}

/**
 * Normalizes input state (text strings, screenshot objects, or multimodal arrays)
 * into the format expected by the OpenRouter Decisions API.
 *
 * @param {string|Array<string|object>|object} state
 * @returns {Array<object>}
 */
export function normalizeState(state) {
  if (!state) return [];
  const rawList = Array.isArray(state) ? state : [state];
  const out = [];

  for (const item of rawList) {
    if (typeof item === 'string') {
      out.push({ type: 'text', text: item });
    } else if (item && typeof item === 'object') {
      // Case: CDP screenshot tool result { base64: "...", mimeType: "image/png" }
      if (item.base64 && typeof item.base64 === 'string') {
        const mime = item.mimeType || 'image/png';
        out.push({
          type: 'image_url',
          image_url: {
            url: `data:${mime};base64,${item.base64}`
          }
        });
      } else if (item.type) {
        // Already formatted object (e.g. { type: 'text', ... } or { type: 'image_url', ... })
        out.push(item);
      } else if (item.text && typeof item.text === 'string') {
        out.push({ type: 'text', text: item.text });
      } else {
        out.push({ type: 'text', text: JSON.stringify(item) });
      }
    }
  }

  return out;
}

/**
 * Validates and normalizes questions dictionary for the Decisions API.
 *
 * @param {Record<string, object>} questions
 * @returns {Record<string, object>}
 */
export function normalizeQuestions(questions) {
  if (!questions || typeof questions !== 'object' || Array.isArray(questions)) {
    throw new Error('questions must be a non-empty dictionary object');
  }

  const normalized = {};

  for (const [key, q] of Object.entries(questions)) {
    if (!q || typeof q !== 'object') {
      throw new Error(`question "${key}" must be an object`);
    }

    const type = q.type || 'noul';
    if (!['noul', 'choice', 'score'].includes(type)) {
      throw new Error(`question "${key}" has unsupported type: "${type}". Expected noul, choice, or score.`);
    }

    const entry = {
      type,
      instructions: String(q.instructions || '')
    };

    if (type === 'choice') {
      if (!q.criteria || typeof q.criteria !== 'object') {
        throw new Error(`choice question "${key}" requires a criteria object mapping option IDs to descriptions`);
      }
      const itemCount = Object.keys(q.criteria).length;
      if (itemCount > MAX_CHOICE_ITEMS) {
        throw new Error(`choice criteria cannot exceed ${MAX_CHOICE_ITEMS} items (received ${itemCount})`);
      }
      entry.criteria = q.criteria;
    } else if (type === 'noul') {
      if (q.criteria && typeof q.criteria === 'object') {
        entry.criteria = q.criteria;
      }
    } else if (type === 'score') {
      if (q.criteria) {
        entry.criteria = q.criteria;
      }
    }

    normalized[key] = entry;
  }

  return normalized;
}

export class DecisionClient {
  /**
   * @param {object} [opts]
   * @param {string} [opts.apiKey]
   * @param {Function} [opts.getKey]
   * @param {string} [opts.model]
   * @param {number} [opts.timeoutMs]
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor(opts = {}) {
    this.apiKey = opts.apiKey || null;
    this.getKey = typeof opts.getKey === 'function' ? opts.getKey : null;
    this.model = opts.model || DEFAULT_DECISION_MODEL;
    this.timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
  }

  resolveApiKey() {
    loadEnv();
    if (this.apiKey) return this.apiKey;
    if (typeof process !== 'undefined' && process.env && process.env.OPENROUTER_API_KEY) {
      return process.env.OPENROUTER_API_KEY;
    }
    if (this.getKey) {
      const stored = this.getKey('openrouter');
      if (stored) return stored;
    }
    return null;
  }

  hasKey() {
    return Boolean(this.resolveApiKey());
  }

  /**
   * Invokes the OpenRouter Decisions endpoint. Throws on API or network error.
   *
   * @param {object} params
   * @param {any} params.state
   * @param {Record<string, object>} params.questions
   * @param {string} [params.model]
   * @returns {Promise<{ ok: true, id?: string, model: string, answers: Record<string, any>, raw: any }>}
   */
  async decide({ state, questions, model }) {
    const key = this.resolveApiKey();
    if (!key) {
      throw new Error('missing_api_key: No OpenRouter API key found in options, env, or keystore');
    }

    const normState = normalizeState(state);
    const normQuestions = normalizeQuestions(questions);
    const chosenModel = model || this.model || DEFAULT_DECISION_MODEL;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchImpl(OPENROUTER_DECISIONS_URL, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://agentbrowser.local',
          'X-Title': 'AgentBrowser Decision Layer'
        },
        body: JSON.stringify({
          model: chosenModel,
          state: normState,
          questions: normQuestions
        }),
        signal: controller.signal
      });

      if (!res.ok) {
        let errText = '';
        try {
          errText = await res.text();
        } catch {}
        throw new Error(`OpenRouter Decisions API returned status ${res.status}: ${errText || res.statusText}`);
      }

      const data = await res.json();
      return {
        ok: true,
        id: data.id,
        model: chosenModel,
        answers: data.answers || {},
        raw: data
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Safe wrapper around decide(). Catches any error, logging nothing sensitive,
   * and returns a structured fallback indicator so the host can proceed without crashing.
   *
   * @param {object} params
   * @returns {Promise<{ ok: boolean, answers?: Record<string, any>, fallback: boolean, error?: string }>}
   */
  async decideSafe(params) {
    try {
      const res = await this.decide(params);
      return {
        ok: true,
        answers: res.answers,
        fallback: false
      };
    } catch (err) {
      const msg = String((err && err.message) || err);
      return {
        ok: false,
        fallback: true,
        error: /missing_api_key/i.test(msg) ? 'missing_api_key' : msg
      };
    }
  }

  /**
   * Convenience: Ask a single yes/no (noul) question.
   *
   * @param {string} instructions
   * @param {any} state
   * @param {object} [criteria]
   * @returns {Promise<{ ok: boolean, isSafe: boolean, p_yes: number, p_no: number, fallback: boolean }>}
   */
  async askNoul(instructions, state, criteria) {
    const q = { type: 'noul', instructions };
    if (criteria) q.criteria = criteria;

    const res = await this.decideSafe({
      state,
      questions: { test_noul: q }
    });

    if (!res.ok || !res.answers || !res.answers.test_noul) {
      return { ok: false, isSafe: true, p_yes: 1.0, p_no: 0.0, fallback: true };
    }

    const ans = res.answers.test_noul;
    const p_yes = typeof ans.p_yes === 'number' ? ans.p_yes : (ans.noul ?? 1.0);
    const p_no = typeof ans.p_no === 'number' ? ans.p_no : (1.0 - p_yes);

    return {
      ok: true,
      isSafe: p_yes >= 0.7,
      p_yes,
      p_no,
      fallback: false
    };
  }

  /**
   * Convenience: Ask a discrete choice question across candidates.
   *
   * @param {string} instructions
   * @param {Record<string|number, string>} criteria
   * @param {any} state
   * @returns {Promise<{ ok: boolean, choice: string|null, probabilities: Record<string, number>, fallback: boolean }>}
   */
  async askChoice(instructions, criteria, state) {
    const res = await this.decideSafe({
      state,
      questions: {
        test_choice: {
          type: 'choice',
          instructions,
          criteria
        }
      }
    });

    if (!res.ok || !res.answers || !res.answers.test_choice) {
      return { ok: false, choice: null, probabilities: {}, fallback: true };
    }

    const ans = res.answers.test_choice;
    return {
      ok: true,
      choice: ans.choice != null ? String(ans.choice) : null,
      probabilities: ans.probabilities || {},
      confidence: ans.confidence,
      fallback: false
    };
  }

  /**
   * Convenience: Ask a scored rubric question.
   *
   * @param {string} instructions
   * @param {Array<string>|Record<string, string>} criteria
   * @param {any} state
   * @returns {Promise<{ ok: boolean, score: number|null, fallback: boolean }>}
   */
  async askScore(instructions, criteria, state) {
    const res = await this.decideSafe({
      state,
      questions: {
        test_score: {
          type: 'score',
          instructions,
          criteria
        }
      }
    });

    if (!res.ok || !res.answers || !res.answers.test_score) {
      return { ok: false, score: null, fallback: true };
    }

    const ans = res.answers.test_score;
    return {
      ok: true,
      score: ans.score ?? null,
      fallback: false
    };
  }
}
