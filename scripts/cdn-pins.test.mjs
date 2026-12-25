import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pinProblems, pinsIn, readPins } from './cdn-pins.mjs';

test('the pins of a text are its package URLs and the version badge', () => {
  assert.deepEqual(pinsIn(`
    ![Version](https://img.shields.io/badge/version-1.2.3-blue)
    ![Version](https://img.shields.io/badge/version-1.2.4--rc.1-blue)
    <script src="https://cdn.jsdelivr.net/npm/@voicetel.com/voiceml-rtc@1.2.5/dist/browser/voiceml-rtc.min.js"></script>
    npm install @voicetel.com/voiceml-rtc@1.2.6-rc.1 sip.js@0.21.2
    npm install @voicetel.com/voiceml-rtc sip.js@0.21.2
    npm view @voicetel.com/voiceml-rtc@<version> version
  `), ['1.2.3', '1.2.4-rc.1', '1.2.5', '1.2.6-rc.1']);
});

test('pins of one published version pass', () => {
  assert.deepEqual(pinProblems([{ path: 'a', version: '1.0.0' }, { path: 'b', version: '1.0.0' }], ['0.9.0', '1.0.0']), []);
});

test('a pin that leads npm is refused, by file', () => {
  assert.deepEqual(pinProblems([{ path: 'README.md', version: '1.0.1' }], ['1.0.0']), ['README.md names 1.0.1, which is not on npm']);
});

test('pins that disagree, or that are not there, are refused', () => {
  assert.match(pinProblems([{ path: 'a', version: '1.0.0' }, { path: 'b', version: '0.9.0' }], ['0.9.0', '1.0.0']).join(), /different versions: 1\.0\.0, 0\.9\.0/);
  assert.equal(pinProblems([], ['1.0.0']).length, 1);
});

test('the README, docs and examples pin one version, whichever package.json names', () => {
  const pins = readPins();
  for (const path of ['README.md', 'docs/browser-bundle.md', 'examples/cdn-script-tag/README.md', 'examples/cdn-script-tag/index.html']) {
    assert.ok(pins.some((pin) => pin.path === path), `${path} has no pin`);
  }
  // Whether npm has it is for the command, which CI runs: tests stay offline.
  assert.deepEqual(pinProblems(pins, pins.map(({ version }) => version)), []);
});
