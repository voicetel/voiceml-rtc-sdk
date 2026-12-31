// The live presence check's own logic, checked offline: what it reads from the
// socket and which scenarios it runs.

import assert from 'node:assert/strict';
import test from 'node:test';
import { answers, facts, readSip, selected } from './presence.mjs';

const message = (start, headers, body = '') =>
  `${start}\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n${body}`;
const publish = (cseq, headers = {}) => readSip(message('PUBLISH sip:a@one.example SIP/2.0', { 'Call-ID': 'p', CSeq: `${cseq} PUBLISH`, Expires: '3600', ...headers }));
const taken = (cseq, etag) => readSip(message('SIP/2.0 200 OK', { 'Call-ID': 'p', CSeq: `${cseq} PUBLISH`, 'SIP-ETag': etag }));

test('a SIP message is read by its headers, and a keep-alive is none', () => {
  assert.equal(readSip('\r\n\r\n'), null);
  assert.equal(readSip('\r\n'), null);
  const read = readSip(Buffer.from(message('SIP/2.0 412 Conditional Request Failed', { 'call-id': 'x', cseq: '4 PUBLISH' }, 'CSeq: 9 INVITE')));
  assert.equal(read.method, 'PUBLISH');
  assert.equal(read.status, 412);
  assert.equal(publish(1).status, undefined);
});

test('a change that keeps its entity tag is told from one that gets another', () => {
  const seen = [
    publish(1), taken(1, 'one'),
    publish(2, { 'SIP-If-Match': 'one' }), taken(2, 'one'),
    publish(3, { 'SIP-If-Match': 'one' }), taken(3, 'two'),
    // The removal is not a change.
    publish(4, { 'SIP-If-Match': 'two', Expires: '0' }), taken(4, 'three'),
  ];
  assert.deepEqual(facts(seen, 'one.example').publishChanges, { entityTagKept: 1, entityTagRotated: 1 });
  assert.deepEqual(answers(seen), { 'PUBLISH 200': 4 });
});

test('the domain header is counted and compared, and its value is not reported', () => {
  const answer = (status, headers) => readSip(message(`SIP/2.0 ${status} X`, { 'Call-ID': 'r', CSeq: '1 REGISTER', ...headers }));
  const result = facts([
    answer(401, {}), answer(200, { 'X-VoiceML-Domain': 'One.example' }), answer(200, { 'X-VoiceML-Domain': 'two.example' }), answer(200, {}),
  ], 'one.example');
  assert.deepEqual(result.registerAnswers, { total: 3, withDomainHeader: 2, namingTheConfiguredDomain: 1 });
  assert.doesNotMatch(JSON.stringify(result), /example/);
});

test('the scenario that needs a person runs only when it is named', () => {
  assert.ok(!selected([]).includes('voicemail-count'));
  assert.deepEqual(selected(['voicemail-count']), ['voicemail-count']);
  assert.throws(() => selected(['toString']), /Unknown scenario toString/);
});
