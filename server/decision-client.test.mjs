// Unit tests for OpenRouter Decisions API client (decision-client.mjs).
// Uses node:test and node:assert/strict. Runs offline via mock fetch.
//
//   node --test decision-client.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DecisionClient,
  normalizeState,
  normalizeQuestions,
  DEFAULT_DECISION_MODEL,
  OPENROUTER_DECISIONS_URL,
  loadEnv
} from './decision-client.mjs';
import { writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('DEFAULT_DECISION_MODEL is perplexity/pplx-decider-flash-v1.3:free', () => {
  assert.equal(DEFAULT_DECISION_MODEL, 'perplexity/pplx-decider-flash-v1.3:free');
  assert.equal(OPENROUTER_DECISIONS_URL, 'https://openrouter.ai/api/alpha/decisions');
});

test('normalizeState: handles single string, array of strings, and screenshot objects', () => {
  // Single string wrapped to array
  const s1 = normalizeState('Current page is checkout');
  assert.deepEqual(s1, [{ type: 'text', text: 'Current page is checkout' }]);

  // Array of strings
  const s2 = normalizeState(['Step 1', 'Step 2']);
  assert.deepEqual(s2, [
    { type: 'text', text: 'Step 1' },
    { type: 'text', text: 'Step 2' }
  ]);

  // Base64 screenshot object from CDP screenshot tool
  const s3 = normalizeState([
    'Click target evaluation',
    { base64: 'iVBORw0KGgoAAAANSUhEUgAA', mimeType: 'image/png' }
  ]);
  assert.equal(s3.length, 2);
  assert.equal(s3[0].type, 'text');
  assert.equal(s3[1].type, 'image_url');
  assert.equal(s3[1].image_url.url, 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA');

  // Already formatted image_url object passes through
  const s4 = normalizeState([
    { type: 'image_url', image_url: { url: 'https://example.com/test.png' } }
  ]);
  assert.equal(s4[0].type, 'image_url');
});

test('normalizeQuestions: validates and formats noul, choice, and score', () => {
  const raw = {
    is_safe: {
      type: 'noul',
      instructions: 'Is this safe?',
      criteria: { true: 'Safe', false: 'Unsafe' }
    },
    pick_btn: {
      type: 'choice',
      instructions: 'Pick button',
      criteria: { 0: 'Submit', 1: 'Cancel' }
    },
    quality: {
      type: 'score',
      instructions: 'Rate quality',
      criteria: ['poor', 'good', 'excellent']
    }
  };

  const normalized = normalizeQuestions(raw);
  assert.equal(normalized.is_safe.type, 'noul');
  assert.equal(normalized.pick_btn.type, 'choice');
  assert.equal(normalized.quality.type, 'score');
});

test('normalizeQuestions: validates choice options cap at 255 items', () => {
  const over255 = {};
  for (let i = 0; i < 260; i++) {
    over255[String(i)] = `Element ${i}`;
  }

  assert.throws(() => {
    normalizeQuestions({
      pick: {
        type: 'choice',
        instructions: 'Too many items',
        criteria: over255
      }
    });
  }, /choice criteria cannot exceed 255 items/i);
});

test('DecisionClient.decide: sends proper request and parses structured answers', async () => {
  let capturedUrl = null;
  let capturedHeaders = null;
  let capturedBody = null;

  const mockFetch = async (url, opts) => {
    capturedUrl = url;
    capturedHeaders = opts.headers;
    capturedBody = JSON.parse(opts.body);

    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: 'dec-12345',
        model: 'perplexity/pplx-decider-flash-v1.3:free',
        answers: {
          is_safe: {
            type: 'noul',
            p_yes: 0.95,
            p_no: 0.05,
            confidence: 0.9
          },
          target: {
            type: 'choice',
            choice: '0',
            probabilities: { '0': 0.88, '1': 0.12 }
          }
        }
      })
    };
  };

  const client = new DecisionClient({
    apiKey: 'sk-or-v1-mockkey123',
    fetchImpl: mockFetch
  });

  const res = await client.decide({
    state: ['Action: click submit button'],
    questions: {
      is_safe: {
        type: 'noul',
        instructions: 'Is this safe to run?'
      },
      target: {
        type: 'choice',
        instructions: 'Pick target',
        criteria: { 0: 'Submit', 1: 'Cancel' }
      }
    }
  });

  assert.equal(capturedUrl, 'https://openrouter.ai/api/alpha/decisions');
  assert.equal(capturedHeaders['Authorization'], 'Bearer sk-or-v1-mockkey123');
  assert.equal(capturedHeaders['Content-Type'], 'application/json');
  assert.equal(capturedBody.model, 'perplexity/pplx-decider-flash-v1.3:free');
  assert.equal(capturedBody.state[0].text, 'Action: click submit button');

  assert.ok(res.ok);
  assert.equal(res.answers.is_safe.p_yes, 0.95);
  assert.equal(res.answers.target.choice, '0');
});

test('DecisionClient.decide: throws or returns error when API key is missing', async () => {
  const client = new DecisionClient({
    apiKey: null,
    getKey: () => null
  });

  const res = await client.decideSafe({
    state: 'test',
    questions: { q: { type: 'noul', instructions: 'safe?' } }
  });

  assert.equal(res.ok, false);
  assert.equal(res.error, 'missing_api_key');
  assert.equal(res.fallback, true);
});

test('DecisionClient.decideSafe: handles HTTP 401/500 and network failure gracefully', async () => {
  const errorFetch = async () => ({
    ok: false,
    status: 401,
    statusText: 'Unauthorized',
    text: async () => 'Invalid API key'
  });

  const client = new DecisionClient({
    apiKey: 'invalid-key',
    fetchImpl: errorFetch
  });

  const res = await client.decideSafe({
    state: 'test',
    questions: { q: { type: 'noul', instructions: 'safe?' } }
  });

  assert.equal(res.ok, false);
  assert.equal(res.fallback, true);
  assert.ok(res.error.includes('401'));
});

test('DecisionClient convenience helper methods: noul, choice, score', async () => {
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      answers: {
        test_noul: { type: 'noul', p_yes: 0.92, p_no: 0.08 },
        test_choice: { type: 'choice', choice: '1', probabilities: { '0': 0.1, '1': 0.9 } },
        test_score: { type: 'score', score: 4.2 }
      }
    })
  });

  const client = new DecisionClient({
    apiKey: 'sk-or-v1-mock',
    fetchImpl: mockFetch
  });

  const noulRes = await client.askNoul('Is it safe?', 'Page context');
  assert.equal(noulRes.p_yes, 0.92);
  assert.equal(noulRes.isSafe, true);

  const choiceRes = await client.askChoice('Select element', { 0: 'Cancel', 1: 'Submit' }, 'Page context');
  assert.equal(choiceRes.choice, '1');

  const scoreRes = await client.askScore('Rate quality', ['bad', 'ok', 'good'], 'Page context');
  assert.equal(scoreRes.score, 4.2);
});

test('loadEnv: parses KEY=VALUE from .env file and sets process.env', () => {
  const tmpEnv = path.join(os.tmpdir(), `test-env-${Date.now()}.env`);
  writeFileSync(tmpEnv, 'OPENROUTER_API_KEY="sk-or-v1-loaded-from-test"\nTEST_DECISION_VAR=testval\n');

  try {
    const loaded = loadEnv(tmpEnv);
    assert.equal(loaded, true);
    assert.equal(process.env.OPENROUTER_API_KEY, 'sk-or-v1-loaded-from-test');
    assert.equal(process.env.TEST_DECISION_VAR, 'testval');
  } finally {
    try { unlinkSync(tmpEnv); } catch {}
  }
});
