// An `error` of a Device that nobody listens for is an uncaught exception, as
// in 's SDK. Most tests are not about the errors of their device and do
// not listen for them, so those of the SDK are dropped here, and they alone:
// what else goes uncaught still fails the run. A test that is about them puts
// its own function in place.

import { isVoiceMLError } from '../../src/errors';

globalThis.reportError = (error: unknown): void => {
  if (!isVoiceMLError(error)) {
    queueMicrotask(() => {
      throw error;
    });
  }
};
