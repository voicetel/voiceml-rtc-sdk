import { describe, expect, it } from 'vitest';
import { VERSION } from '../src/index';

describe('the package entry', () => {
  it('exports its version', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
