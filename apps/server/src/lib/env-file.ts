import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

/**
 * Loads `.env` from the working directory, or else from the repository root, and returns the file
 * it loaded. Variables already set in the environment take precedence over the file.
 */
export function loadDotEnv(): string | undefined {
  for (const dir of [process.cwd(), repoRoot]) {
    const file = path.join(dir, '.env');
    if (existsSync(file)) {
      process.loadEnvFile(file);
      return file;
    }
  }
  return undefined;
}
