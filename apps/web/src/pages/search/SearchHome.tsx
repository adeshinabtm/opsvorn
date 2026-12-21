// /search: one page for everything search and personal navigation — results, favorites, recent
// history, saved views and (for admins) search analytics, as tabs that keep the query.
import { BarChart3, Bookmark, BookOpen, Clock, Search, Star } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { useFavorites, useSavedViews } from '../../components/command/api';
import { PageHeader, Tabs } from '../../components/data';
import { ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useDocumentTitle } from '../../lib/hooks';
import { AnalyticsTab } from './Analytics';
import { MyTeams } from './MyTeams';
import { FavoritesTab, RecentsTab } from './Personal';
import { Results } from './Results';
import { ViewsTab } from './Views';

type Tab = 'results' | 'favorites' | 'recents' | 'views' | 'analytics';

const TITLES: Record<Tab, string> = { results: 'Search', favorites: 'Favorites', recents: 'Recently viewed', views: 'Saved views', analytics: 'Search analytics' };

export default function SearchHome() {
  const [params, setParams] = useSearchParams();
  const isAdmin = useCan('admin');
  const raw = params.get('tab');
  const tab: Tab = raw === 'favorites' || raw === 'recents' || raw === 'views' || (raw === 'analytics' && isAdmin) ? raw : 'results';
  const q = params.get('q') ?? '';
  const favorites = useFavorites();
  const views = useSavedViews();
  useDocumentTitle(tab === 'results' ? (q ? `${q} – Search` : 'Search') : TITLES[tab]);

  const setTab = (next: Tab) =>
    setParams((p) => {
      const n = new URLSearchParams(p);
      if (next === 'results') n.delete('tab');
      else n.set('tab', next);
      return n;
    });

  return (
    <div className="flex flex-col" data-testid="search-page">
      <PageHeader
        title="Search"
        description="Everything in Opsvorn in one place: monitors, services, incidents, alerts, people, dashboards, telemetry and more."
        icon={<Search />}
        meta={<MyTeams />}
        actions={
          <ButtonLink to="/search/help" variant="ghost" size="sm" icon={<BookOpen />}>
            Search syntax
          </ButtonLink>
        }
      />
      <Tabs<Tab>
        className="mb-5"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'results', label: 'Results', icon: <Search /> },
          { value: 'favorites', label: 'Favorites', icon: <Star />, count: favorites.data?.length ?? null },
          { value: 'recents', label: 'Recent', icon: <Clock /> },
          { value: 'views', label: 'Saved views', icon: <Bookmark />, count: views.data?.length ?? null },
          ...(isAdmin ? [{ value: 'analytics' as const, label: 'Analytics', icon: <BarChart3 /> }] : []),
        ]}
      />
      {tab === 'results' && <Results />}
      {tab === 'favorites' && <FavoritesTab />}
      {tab === 'recents' && <RecentsTab />}
      {tab === 'views' && <ViewsTab />}
      {tab === 'analytics' && <AnalyticsTab />}
    </div>
  );
}
