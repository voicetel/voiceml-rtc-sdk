import assert from 'node:assert/strict';
import test from 'node:test';

import { messageLine, parseContent } from './messages.js';

test('any JSON value but null is a message body', () => {
  assert.deepEqual(parseContent('{ "text": "hello" }'), { ok: true, content: { text: 'hello' } });
  assert.deepEqual(parseContent('[1, 2]'), { ok: true, content: [1, 2] });
  assert.deepEqual(parseContent('false'), { ok: true, content: false });
  assert.deepEqual(parseContent('0'), { ok: true, content: 0 });
});

test('an empty, malformed or null body is refused with a reason', () => {
  assert.match(parseContent('  ').reason, /empty/);
  assert.match(parseContent('{ text: hello }').reason, /not valid JSON/);
  assert.match(parseContent('null').reason, /null cannot be sent/);
});

test('a line shows the content as JSON, markup included', () => {
  assert.equal(messageLine('sent', { content: { text: 'hello' } }), 'sent: {"text":"hello"}');
  assert.equal(messageLine('received', { content: '<b>hi</b>' }), 'received: "<b>hi</b>"');
});
