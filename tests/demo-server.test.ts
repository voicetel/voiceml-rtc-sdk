import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error: a plain ES module without declarations.
import { createDemoServer } from '../demo/serve.mjs';

describe('the demo server', () => {
  let server: ReturnType<typeof createDemoServer> | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it('loads and serves the demo page on an assigned port', async () => {
    server = createDemoServer();
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    expect(address).not.toBeNull();
    expect(typeof address).toBe('object');
    const { port } = address as { port: number };

    const index = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' });
    expect(index.status).toBe(302);
    expect(index.headers.get('location')).toBe('/demo/');

    const demo = await fetch(`http://127.0.0.1:${port}/demo/`);
    expect(demo.status).toBe(200);
    expect(await demo.text()).toContain('VoiceML RTC SDK demo');

    const missing = await fetch(`http://127.0.0.1:${port}/package.json`);
    expect(missing.status).toBe(404);
  });
});
