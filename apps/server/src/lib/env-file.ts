import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adoptFormerSettings } from './former-name';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

/**
 * Loads `.env` from the working directory, or else from the repository root, and returns the file
 * it loaded. Variables already set in the environment take precedence over the file.
 */
export function loadDotEnv(): string | undefined {
  const file = [process.cwd(), repoRoot].map((dir) => path.join(dir, '.env')).find((f) => existsSync(f));
  if (file) process.loadEnvFile(file);
  adoptFormerSettings();
  return file;
}
