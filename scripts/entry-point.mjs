// Whether a module is the script Node was asked to run. Both paths are
// resolved through symlinks and the module URL is decoded first, so a
// checkout whose path has a space and a script invoked through a symlink
// still count as the entry point.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isMainModule(moduleUrl, argv1 = process.argv[1]) {
  if (!argv1) {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argv1);
  } catch {
    return false;
  }
}
