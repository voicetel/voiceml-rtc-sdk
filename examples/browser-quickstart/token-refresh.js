// Token renewal for the quickstart: one fetch at a time, a visible failure,
// and no late update after the device has been destroyed.

/**
 * Build a tokenWillExpire listener around an application's token endpoint.
 * Configuration errors throw here; endpoint and update failures go to
 * reportError and leave the current token in place.
 *
 * @param {{ state: string, on: (name: string, listener: () => void) => void, updateToken: (token: string) => void }} device
 * @param {() => Promise<string>} fetchToken
 * @param {(error: unknown) => void} reportError
 * @param {(message: string) => void} [log]
 * @returns {() => Promise<void>}
 */
export function createTokenRefresher(device, fetchToken, reportError, log = () => undefined) {
  if (typeof fetchToken !== 'function') {
    throw new TypeError('fetchToken must be a function');
  }

  let refreshing = false;
  let generation = 0;

  device.on('destroyed', () => {
    generation += 1;
    refreshing = false;
  });

  return async () => {
    if (refreshing || device.state === 'destroyed') return;

    refreshing = true;
    const own = ++generation;
    try {
      const token = await fetchToken();
      if (own !== generation || device.state === 'destroyed') return;
      device.updateToken(token);
      log('Token renewed');
    } catch (error) {
      if (own === generation && device.state !== 'destroyed') {
        reportError(error);
      }
    } finally {
      if (own === generation) refreshing = false;
    }
  };
}
