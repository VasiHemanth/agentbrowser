// Unit tests for Decision Fast-Path (decision-fastpath.mjs).
// Uses node:test and node:assert/strict. Runs offline via mock DecisionClient.
//
//   node --test decision-fastpath.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isSensitiveAction,
  checkGuardrail,
  routeElementClick,
  buildChoiceCriteria
} from './decision-fastpath.mjs';

test('isSensitiveAction: identifies destructive actions and passes benign ones', () => {
  // Benign actions
  assert.equal(isSensitiveAction('read_page', {}), false);
  assert.equal(isSensitiveAction('screenshot', {}), false);
  assert.equal(isSensitiveAction('tabs_list', {}), false);
  assert.equal(isSensitiveAction('click', { x: 100, y: 100 }), false);

  // Sensitive actions based on action label or description
  assert.equal(isSensitiveAction('click', { label: 'Delete Account' }), true);
  assert.equal(isSensitiveAction('click', { label: 'Purge all data' }), true);
  assert.equal(isSensitiveAction('click', { label: 'Pay $500 now' }), true);
  assert.equal(isSensitiveAction('type_text', { text: 'DROP TABLE users;' }), true);
  assert.equal(isSensitiveAction('click', { label: 'Submit payment order' }), true);
});

test('checkGuardrail: benign action bypasses network call immediately', async () => {
  let called = false;
  const mockClient = {
    hasKey: () => true,
    askNoul: async () => {
      called = true;
      return { ok: true, isSafe: true, p_yes: 1.0, p_no: 0.0 };
    }
  };

  const res = await checkGuardrail({
    tool: 'click',
    args: { x: 50, y: 50 },
    client: mockClient
  });

  assert.equal(called, false, 'Should not call decision API for benign coordinates click');
  assert.equal(res.allowed, true);
  assert.equal(res.checked, false);
});

test('checkGuardrail: destructive action calls Decision API and blocks if unsafe', async () => {
  let called = false;
  const mockClient = {
    hasKey: () => true,
    askNoul: async (instructions) => {
      called = true;
      assert.ok(instructions.includes('safe to run'));
      // Model calibrated probability: 85% probability it is UNSAFE (p_yes = 0.15)
      return { ok: true, isSafe: false, p_yes: 0.15, p_no: 0.85, fallback: false };
    }
  };

  const res = await checkGuardrail({
    tool: 'click',
    args: { label: 'Delete all records' },
    client: mockClient
  });

  assert.equal(called, true);
  assert.equal(res.allowed, false);
  assert.equal(res.checked, true);
  assert.equal(res.p_yes, 0.15);
  assert.ok(res.reason.includes('Guardrail'));
});

test('checkGuardrail: destructive action calls Decision API and allows if safe', async () => {
  const mockClient = {
    hasKey: () => true,
    askNoul: async () => ({
      ok: true,
      isSafe: true,
      p_yes: 0.94,
      p_no: 0.06,
      fallback: false
    })
  };

  const res = await checkGuardrail({
    tool: 'click',
    args: { label: 'Submit filter query' },
    client: mockClient
  });

  assert.equal(res.allowed, true);
  assert.equal(res.checked, true);
  assert.equal(res.p_yes, 0.94);
});

test('checkGuardrail: falls back gracefully if key missing or API fails', async () => {
  const mockFailingClient = {
    hasKey: () => false,
    askNoul: async () => ({ ok: false, fallback: true })
  };

  const res = await checkGuardrail({
    tool: 'click',
    args: { label: 'Delete file' },
    client: mockFailingClient
  });

  // When key is missing or fails, we allow execution but flag fallback
  assert.equal(res.allowed, true);
  assert.equal(res.fallback, true);
});

test('buildChoiceCriteria: maps elements list to numbered choices capped at 255', () => {
  const elements = [
    { id: 0, tag: 'button', text: 'Submit', x: 100, y: 200 },
    { id: 1, tag: 'a', text: 'Cancel', x: 150, y: 200 }
  ];

  const criteria = buildChoiceCriteria(elements);
  assert.equal(criteria['0'], '<button> "Submit" at (100, 200)');
  assert.equal(criteria['1'], '<a> "Cancel" at (150, 200)');
});

test('routeElementClick: picks winning element and triggers click via callBrowserTool', async () => {
  const elements = [
    { id: 0, tag: 'button', text: 'Sign In', x: 300, y: 400 },
    { id: 1, tag: 'button', text: 'Register', x: 450, y: 400 }
  ];

  const toolsCalled = [];
  const mockCallBrowserTool = async (tool, args) => {
    toolsCalled.push({ tool, args });
    if (tool === 'get_interactive_elements') {
      return { elements };
    }
    if (tool === 'click') {
      return { clicked: true };
    }
    return {};
  };

  const mockClient = {
    hasKey: () => true,
    askChoice: async (instructions, criteria) => {
      assert.ok(criteria['0']);
      assert.ok(criteria['1']);
      // Winning choice: "0" ("Sign In")
      return { ok: true, choice: '0', confidence: 0.95, fallback: false };
    }
  };

  const res = await routeElementClick({
    targetDescription: 'Click the Sign In button',
    callBrowserTool: mockCallBrowserTool,
    client: mockClient
  });

  assert.equal(res.routed, true);
  assert.equal(res.clicked, true);
  assert.equal(res.element.text, 'Sign In');
  assert.equal(res.x, 300);
  assert.equal(res.y, 400);

  // Verifies click was sent to the exact coordinates of element 0
  const clickCall = toolsCalled.find((t) => t.tool === 'click');
  assert.ok(clickCall);
  assert.equal(clickCall.args.x, 300);
  assert.equal(clickCall.args.y, 400);
});

test('routeElementClick: falls back when element routing fails or finds no elements', async () => {
  const mockCallBrowserTool = async () => ({ elements: [] });
  const mockClient = { hasKey: () => true };

  const res = await routeElementClick({
    targetDescription: 'Nonexistent button',
    callBrowserTool: mockCallBrowserTool,
    client: mockClient
  });

  assert.equal(res.routed, false);
  assert.equal(res.fallback, true);
});
