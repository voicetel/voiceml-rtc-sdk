// The name of the server's internal project is in no file that is tracked.
// What is published says VoiceML.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('no tracked file names the internal project', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  // In two parts, so that this file does not.
  const internal = new RegExp(['call', 'broadcast'].join('[-_ ]?'), 'i');
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  expect(files.length).toBeGreaterThan(50);

  const naming = files.filter((file) => internal.test(file) ||
    (existsSync(`${root}/${file}`) && internal.test(readFileSync(`${root}/${file}`, 'utf8'))));
  expect(naming).toEqual([]);
});
