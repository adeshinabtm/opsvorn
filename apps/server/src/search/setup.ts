import { registerBaseMatchers } from './matchers';
import { registerBaseProviders } from './providers';
import { registerAreaProviders } from './providers-areas';

/** Registers the built-in providers and matchers (idempotent). */
export function ensureSearchRegistered(): void {
  registerBaseProviders();
  registerAreaProviders();
  registerBaseMatchers();
}
