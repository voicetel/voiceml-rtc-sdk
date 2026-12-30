// Writes the parts of a recording to a local file, in the order they came.

/** A file name for a recording, with the extension of its container type. */
export function recordingName(mimeType, now = new Date()) {
  const stamp = now.toISOString().slice(0, 19).replaceAll(':', '-');
  return `meeting-${stamp}.${mimeType.startsWith('video/mp4') ? 'mp4' : 'webm'}`;
}

/**
 * Queues parts for a target, one write at a time. The first failure is
 * reported once, nothing is written after it, and finish() rejects with it.
 *
 * @param {{ write: (part: Blob) => unknown, close: () => unknown, abort?: () => unknown }} target
 * @param {(error: unknown) => void} onFailure
 */
export function createPartWriter(target, onFailure) {
  let queue = Promise.resolve();
  let failure;
  let written = 0;

  return {
    write(part) {
      queue = queue.then(async () => {
        if (failure) return;
        try {
          await target.write(part);
          written += 1;
        } catch (error) {
          failure = { error };
          onFailure(error);
        }
      });
    },
    /** Waits for every part, then closes the file. False when there was nothing to save. */
    async finish() {
      await queue;
      if (failure) {
        await target.abort?.();
        throw failure.error;
      }
      if (written === 0) {
        await target.abort?.();
        return false;
      }
      await target.close();
      return true;
    },
    /** Gives the file up, for a recording that never started. */
    async abort() {
      await queue;
      await target.abort?.();
    },
  };
}

/** A target that keeps the parts in memory and hands them over together. */
export function memoryTarget(save) {
  const parts = [];
  return {
    write: (part) => void parts.push(part),
    close: () => save(parts),
  };
}
