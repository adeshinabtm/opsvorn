// Provider, matcher and team-source registry. Modules register at import time; the registry is
// process-wide (providers are code), while index data is kept per Opsvorn instance (search/live.ts).
import type { SearchMatcher, SearchProvider, SearchTeamSource } from './types';

const providers = new Map<string, SearchProvider>();
const matchers = new Map<string, SearchMatcher>();
let teamSource: SearchTeamSource | null = null;
let version = 0;

const TYPE_RE = /^[a-z][a-z0-9_]{0,39}$/;

/** Adds (or replaces) the provider for `provider.type`. Returns a function that removes it. */
export function registerSearchProvider(provider: SearchProvider): () => void {
  if (!TYPE_RE.test(provider.type)) throw new Error(`Invalid search provider type "${provider.type}"`);
  providers.set(provider.type, provider);
  version++;
  return () => {
    if (providers.get(provider.type) === provider) {
      providers.delete(provider.type);
      version++;
    }
  };
}

export function listSearchProviders(): SearchProvider[] {
  return [...providers.values()];
}

export function getSearchProvider(type: string): SearchProvider | undefined {
  return providers.get(type);
}

/** Bumped on every (un)registration so each index notices new or removed providers. */
export function registryVersion(): number {
  return version;
}

/** Adds (or replaces) a special matcher. Returns a function that removes it. */
export function registerSearchMatcher(matcher: SearchMatcher): () => void {
  matchers.set(matcher.id, matcher);
  return () => {
    if (matchers.get(matcher.id) === matcher) matchers.delete(matcher.id);
  };
}

export function listSearchMatchers(): SearchMatcher[] {
  return [...matchers.values()];
}

/** Replaces where teams come from (null restores the default). */
export function setSearchTeamSource(source: SearchTeamSource | null): void {
  teamSource = source;
}

export function customTeamSource(): SearchTeamSource | null {
  return teamSource;
}
