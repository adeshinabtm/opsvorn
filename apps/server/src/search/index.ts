// Public surface of global search for other areas: register a provider for your entity type, a
// matcher for a special query shape, or the team source. See docs/search-and-navigation.md.
import { ensureSearchRegistered } from './setup';

ensureSearchRegistered();

export type * from './types';
export { registerSearchProvider, registerSearchMatcher, setSearchTeamSource, listSearchProviders, listSearchMatchers, getSearchProvider } from './registry';
export { tableProvider, docToHit, textWhere, countToken } from './providers';
export { ownersFromTags, normalizeHandle } from './teams';
export { prepareQuery, prepareText, scoreText } from './text';
export { runSearch, parseSearchQuery, providerCatalog, resolveType, PREFIX_TYPES } from './run';
export { refreshSearchIndex, searchIndexStatus, upsertSearchDocs, removeFromSearchIndex } from './live';
export { ensureSearchRegistered };
