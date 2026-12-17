import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { resolveTargetUrl } from './module-root.mjs';

test('client.js parses cleanly, registers 5 DSH slots, and avoids removed React 18 APIs', () => {
  const targetUrl = resolveTargetUrl('client.js');
  const code = readFileSync(targetUrl, 'utf8');
  // Valid JS syntax check
  new Script(code, { filename: 'client.js' });

  for (const slot of [
    'conversation.composer.dock',
    'conversation.input.dock',
    'conversation.chat.turnTail',
    'settings.section',
    'sidebar.footer.action',
  ]) {
    assert.ok(code.includes(slot), `Missing slot ${slot}`);
  }

  for (const legacyApi of ['ReactDOM.render', 'findDOMNode', 'unmountComponentAtNode', 'test-utils']) {
    assert.equal(code.includes(legacyApi), false, `Unexpected legacy React 18 API: ${legacyApi}`);
  }

  assert.ok(code.includes('/analyze-session'), 'Missing one-click new-session analysis endpoint');
});
