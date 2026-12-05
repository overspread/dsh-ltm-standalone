import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Compare real paths so directory aliases and preserved symlinks share one entry identity. */
export function isMain(moduleUrl, entry = process.argv[1]) {
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(entry);
  } catch {
    return false;
  }
}
