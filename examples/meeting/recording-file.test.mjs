import assert from 'node:assert/strict';
import test from 'node:test';

import { createPartWriter, memoryTarget, recordingName } from './recording-file.js';

const noFailure = (error) => assert.fail(`unexpected failure: ${error}`);

test('the file name carries the container type', () => {
  const now = new Date('2026-01-02T03:04:05Z');
  assert.equal(recordingName('video/webm;codecs=vp8,opus', now), 'meeting-2026-01-02T03-04-05.webm');
  assert.equal(recordingName('video/mp4', now), 'meeting-2026-01-02T03-04-05.mp4');
  assert.equal(recordingName('', now), 'meeting-2026-01-02T03-04-05.webm');
});

test('parts are written in order, one at a time, before the file is closed', async () => {
  const events = [];
  const writer = createPartWriter({
    write: async (part) => {
      events.push(`start ${part}`);
      // The first part is the slowest: order must not depend on speed.
      await new Promise((resolve) => setTimeout(resolve, part === 'a' ? 20 : 0));
      events.push(`end ${part}`);
    },
    close: () => events.push('close'),
  }, noFailure);

  writer.write('a');
  writer.write('b');
  assert.equal(await writer.finish(), true);
  assert.deepEqual(events, ['start a', 'end a', 'start b', 'end b', 'close']);
});

test('a failed write is reported once, stops the writing and gives the file up', async () => {
  const written = [];
  const failures = [];
  let aborted = 0;
  const writer = createPartWriter({
    write: async (part) => {
      if (part === 'b') throw new Error('disk full');
      written.push(part);
    },
    close: () => assert.fail('a broken file must not be closed as complete'),
    abort: () => { aborted += 1; },
  }, (error) => failures.push(error.message));

  for (const part of ['a', 'b', 'c']) writer.write(part);
  await assert.rejects(writer.finish(), /disk full/);
  assert.deepEqual(written, ['a']);
  assert.deepEqual(failures, ['disk full']);
  assert.equal(aborted, 1);
});

test('the memory target hands every part over at the end', async () => {
  const saved = [];
  const writer = createPartWriter(memoryTarget((parts) => saved.push([...parts])), noFailure);
  writer.write('a');
  writer.write('b');
  await writer.finish();
  assert.deepEqual(saved, [['a', 'b']]);
});

test('a recording without parts is not saved', async () => {
  const writer = createPartWriter(memoryTarget(() => assert.fail('nothing to save')), noFailure);
  assert.equal(await writer.finish(), false);
});

test('aborting saves nothing', async () => {
  const writer = createPartWriter(memoryTarget(() => assert.fail('nothing to save')), noFailure);
  await writer.abort();
});
