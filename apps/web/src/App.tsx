import { lazy, Suspense, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router';
import { UserContext, useSession } from './lib/auth';
import { AppShell } from './layout/AppShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ErrorState, LoadingState } from './components/data';
import { Logo } from './components/Logo';

const Landing = lazy(() => import('./pages/Landing'));
const Login = lazy(() => import('./pages/auth/Login'));
const Setup = lazy(() => import('./pages/auth/Setup'));
const PublicStatusPage = lazy(() => import('./pages/statuspages/PublicStatusPage'));
const Overview = lazy(() => import('./pages/Overview'));
const MonitorList = lazy(() => import('./pages/monitors/MonitorList'));
const MonitorForm = lazy(() => import('./pages/monitors/MonitorForm'));
const MonitorDetail = lazy(() => import('./pages/monitors/MonitorDetail'));
const AlertList = lazy(() => import('./pages/alerts/AlertList'));
const AlertDetail = lazy(() => import('./pages/alerts/AlertDetail'));
const Incidents = lazy(() => import('./pages/incidents'));
const ScheduleList = lazy(() => import('./pages/schedules/ScheduleList'));
const OncallImport = lazy(() => import('./pages/schedules/OncallImport'));
const ScheduleDetail = lazy(() => import('./pages/schedules/ScheduleDetail'));
const PolicyList = lazy(() => import('./pages/policies/PolicyList'));
const PolicyEditor = lazy(() => import('./pages/policies/PolicyEditor'));
const ServiceList = lazy(() => import('./pages/services/ServiceList'));
const ServiceDetail = lazy(() => import('./pages/services/ServiceDetail'));
const StatusPageList = lazy(() => import('./pages/statuspages/StatusPageList'));
const StatusPageEditor = lazy(() => import('./pages/statuspages/StatusPageEditor'));
const Slos = lazy(() => import('./pages/slos'));
const Maintenance = lazy(() => import('./pages/maintenance/Maintenance'));
const Channels = lazy(() => import('./pages/channels/Channels'));
const Locations = lazy(() => import('./pages/locations/Locations'));
const Users = lazy(() => import('./pages/users/Users'));
const Profile = lazy(() => import('./pages/profile/Profile'));
const Settings = lazy(() => import('./pages/settings/Settings'));
const Audit = lazy(() => import('./pages/audit/Audit'));
const Dashboards = lazy(() => import('./pages/dashboards'));
const Metrics = lazy(() => import('./pages/metrics'));
const Logs = lazy(() => import('./pages/logs'));
const Apm = lazy(() => import('./pages/apm'));
const Infrastructure = lazy(() => import('./pages/infrastructure'));
const Rum = lazy(() => import('./pages/rum'));
const Insights = lazy(() => import('./pages/insights'));
const Events = lazy(() => import('./pages/events'));
const Llm = lazy(() => import('./pages/llm'));
// One area per team; each team replaces its pages/<area>/index.tsx and leaves these lines alone.
const Synthetics = lazy(() => import('./pages/synthetics'));
const Certificates = lazy(() => import('./pages/certificates'));
const Notebooks = lazy(() => import('./pages/notebooks'));
const Profiling = lazy(() => import('./pages/profiling'));
const Catalog = lazy(() => import('./pages/catalog'));
const Databases = lazy(() => import('./pages/databases'));
const Network = lazy(() => import('./pages/network'));
const Cost = lazy(() => import('./pages/cost'));
const LoadTests = lazy(() => import('./pages/load-tests'));
const Ci = lazy(() => import('./pages/ci'));
const Delivery = lazy(() => import('./pages/delivery'));
const FeatureFlags = lazy(() => import('./pages/feature-flags'));
const Security = lazy(() => import('./pages/security'));
const AppSecurity = lazy(() => import('./pages/app-security'));
const SensitiveData = lazy(() => import('./pages/sensitive-data'));
const Cases = lazy(() => import('./pages/cases'));
const OnCall = lazy(() => import('./pages/on-call'));
const Routing = lazy(() => import('./pages/routing'));
const Workflows = lazy(() => import('./pages/workflows'));
const Rpa = lazy(() => import('./pages/rpa'));
const Assistant = lazy(() => import('./pages/assistant'));
const Pipelines = lazy(() => import('./pages/pipelines'));
const DataSources = lazy(() => import('./pages/data-sources'));
const Integrations = lazy(() => import('./pages/integrations'));
const ProductAnalytics = lazy(() => import('./pages/product-analytics'));
const Mobile = lazy(() => import('./pages/mobile'));
const DataStreams = lazy(() => import('./pages/data-streams'));
const DataObservability = lazy(() => import('./pages/data-observability'));
const CloudSecurity = lazy(() => import('./pages/cloud-security'));
const Debugger = lazy(() => import('./pages/debugger'));
const Chaos = lazy(() => import('./pages/chaos'));
const ConfigAsCode = lazy(() => import('./pages/config-as-code'));
const ErrorTracking = lazy(() => import('./pages/errors'));
const Fleet = lazy(() => import('./pages/fleet'));
const Usage = lazy(() => import('./pages/usage'));
const WorkloadSecurity = lazy(() => import('./pages/workload-security'));
const Quality = lazy(() => import('./pages/quality'));
const CodeSecurity = lazy(() => import('./pages/code-security'));
const Explorer = lazy(() => import('./pages/explorer'));
const Optimization = lazy(() => import('./pages/optimization'));
const CloudMap = lazy(() => import('./pages/cloud-map'));
const SearchPage = lazy(() => import('./pages/search'));
const MobileTests = lazy(() => import('./pages/mobile-tests'));
const AppBuilder = lazy(() => import('./pages/app-builder'));
const ApiCatalog = lazy(() => import('./pages/api-catalog'));
const Correlations = lazy(() => import('./pages/correlations'));
const Plugins = lazy(() => import('./pages/plugins'));
const Gpu = lazy(() => import('./pages/gpu'));
const Agent = lazy(() => import('./pages/agent'));
const DashboardSharing = lazy(() => import('./pages/dashshare'));
const PublicDashboard = lazy(() => import('./pages/dashshare/PublicDashboard'));
const Powerpacks = lazy(() => import('./pages/powerpacks'));
const GeneratedMetrics = lazy(() => import('./pages/generated-metrics'));
const Prometheus = lazy(() => import('./pages/prometheus'));
const ServerlessArea = lazy(() => import('./pages/serverless'));
const DatadogMigrationArea = lazy(() => import('./pages/datadog-migration'));
const AdminArea = lazy(() => import('./pages/admin'));
const ChatopsArea = lazy(() => import('./pages/chatops'));
const InstrumentationArea = lazy(() => import('./pages/instrumentation'));
const AutofixArea = lazy(() => import('./pages/autofix'));
const NotFound = lazy(() => import('./pages/NotFound'));

export function FullScreen({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-full flex-col items-center justify-center gap-4 p-6">
      <Logo className="size-9" />
      {children}
    </div>
  );
}

/** The public product page shares the workspace's front door, never its data. */
function AuthGate({ preview = false }: { preview?: boolean }) {
  const session = useSession();
  const location = useLocation();
  if (session.isLoading) {
    return (
      <FullScreen>
        <LoadingState label="Loading Opsvorn…" className="py-0" />
      </FullScreen>
    );
  }
  if (!session.data) {
    return (
      <FullScreen>
        <ErrorState error={session.error ?? new Error('Could not reach the server')} onRetry={() => void session.refetch()} />
      </FullScreen>
    );
  }
  if (preview || (location.pathname === '/' && !session.data.user && !session.data.hosted)) {
    return <Landing access={session.data.setupRequired ? 'setup' : session.data.user ? 'signed-in' : 'signed-out'} />;
  }
  if (session.data.setupRequired) return <Navigate to="/setup" replace />;
  if (!session.data.user) {
    const next = location.pathname + location.search + location.hash;
    return <Navigate to={next && next !== '/' ? `/login?next=${encodeURIComponent(next)}` : '/login'} replace />;
  }
  return (
    <UserContext.Provider value={session.data.user}>
      <AppShell />
    </UserContext.Provider>
  );
}

export function App() {
  const location = useLocation();
  return (
    <ErrorBoundary resetKey={location.pathname}>
      <Suspense
        fallback={
          <FullScreen>
            <LoadingState className="py-0" />
          </FullScreen>
        }
      >
        <Routes>
          {['/welcome', '/demo', '/solutions', '/pricing', '/about', '/blog', '/blog/:slug', '/docs', '/docs/:slug'].map((path) => (
            <Route key={path} path={path} element={<AuthGate preview />} />
          ))}
          <Route path="/login" element={<Login />} />
          <Route path="/setup" element={<Setup />} />
          <Route path="/status/:slug" element={<PublicStatusPage />} />
          <Route path="/share/d/:token" element={<PublicDashboard />} />
          <Route element={<AuthGate />}>
            <Route index element={<Overview />} />
            <Route path="monitors" element={<MonitorList />} />
            <Route path="monitors/new" element={<MonitorForm />} />
            <Route path="monitors/:id" element={<MonitorDetail />} />
            <Route path="monitors/:id/edit" element={<MonitorForm />} />
            <Route path="alerts" element={<AlertList />} />
            <Route path="alerts/:id" element={<AlertDetail />} />
            <Route path="incidents/*" element={<Incidents />} />
            <Route path="schedules" element={<ScheduleList />} />
            <Route path="schedules/import" element={<OncallImport />} />
            <Route path="schedules/:id" element={<ScheduleDetail />} />
            <Route path="escalation-policies" element={<PolicyList />} />
            <Route path="escalation-policies/new" element={<PolicyEditor />} />
            <Route path="escalation-policies/:id" element={<PolicyEditor />} />
            <Route path="services" element={<ServiceList />} />
            <Route path="services/:id" element={<ServiceDetail />} />
            <Route path="status-pages" element={<StatusPageList />} />
            <Route path="status-pages/new" element={<StatusPageEditor />} />
            <Route path="status-pages/:id" element={<StatusPageEditor />} />
            <Route path="slos/*" element={<Slos />} />
            <Route path="maintenance" element={<Maintenance />} />
            <Route path="channels" element={<Channels />} />
            <Route path="locations" element={<Locations />} />
            <Route path="users" element={<Users />} />
            <Route path="profile" element={<Profile />} />
            <Route path="settings" element={<Settings />} />
            <Route path="audit" element={<Audit />} />
            <Route path="dashboards/*" element={<Dashboards />} />
            <Route path="metrics/*" element={<Metrics />} />
            <Route path="logs/*" element={<Logs />} />
            <Route path="apm/*" element={<Apm />} />
            <Route path="infrastructure/*" element={<Infrastructure />} />
            <Route path="rum/*" element={<Rum />} />
            <Route path="insights/*" element={<Insights />} />
            <Route path="events" element={<Events />} />
            <Route path="llm/*" element={<Llm />} />
            <Route path="synthetics/*" element={<Synthetics />} />
            <Route path="certificates/*" element={<Certificates />} />
            <Route path="notebooks/*" element={<Notebooks />} />
            <Route path="profiling/*" element={<Profiling />} />
            <Route path="catalog/*" element={<Catalog />} />
            <Route path="databases/*" element={<Databases />} />
            <Route path="network/*" element={<Network />} />
            <Route path="cost/*" element={<Cost />} />
            <Route path="load-tests/*" element={<LoadTests />} />
            <Route path="ci/*" element={<Ci />} />
            <Route path="delivery/*" element={<Delivery />} />
            <Route path="feature-flags/*" element={<FeatureFlags />} />
            <Route path="security/*" element={<Security />} />
            <Route path="app-security/*" element={<AppSecurity />} />
            <Route path="sensitive-data/*" element={<SensitiveData />} />
            <Route path="cases/*" element={<Cases />} />
            <Route path="on-call/*" element={<OnCall />} />
            <Route path="routing/*" element={<Routing />} />
            <Route path="workflows/*" element={<Workflows />} />
            <Route path="rpa/*" element={<Rpa />} />
            <Route path="assistant/*" element={<Assistant />} />
            <Route path="pipelines/*" element={<Pipelines />} />
            <Route path="data-sources/*" element={<DataSources />} />
            <Route path="integrations/*" element={<Integrations />} />
            <Route path="product-analytics/*" element={<ProductAnalytics />} />
            <Route path="mobile/*" element={<Mobile />} />
            <Route path="data-streams/*" element={<DataStreams />} />
            <Route path="data-observability/*" element={<DataObservability />} />
            <Route path="cloud-security/*" element={<CloudSecurity />} />
            <Route path="debugger/*" element={<Debugger />} />
            <Route path="chaos/*" element={<Chaos />} />
            <Route path="config-as-code/*" element={<ConfigAsCode />} />
            <Route path="errors/*" element={<ErrorTracking />} />
            <Route path="fleet/*" element={<Fleet />} />
            <Route path="usage/*" element={<Usage />} />
            <Route path="workload-security/*" element={<WorkloadSecurity />} />
            <Route path="quality/*" element={<Quality />} />
            <Route path="code-security/*" element={<CodeSecurity />} />
            <Route path="explorer/*" element={<Explorer />} />
            <Route path="optimization/*" element={<Optimization />} />
            <Route path="cloud-map/*" element={<CloudMap />} />
            <Route path="search/*" element={<SearchPage />} />
            <Route path="mobile-tests/*" element={<MobileTests />} />
            <Route path="app-builder/*" element={<AppBuilder />} />
            <Route path="api-catalog/*" element={<ApiCatalog />} />
            <Route path="correlations/*" element={<Correlations />} />
            <Route path="plugins/*" element={<Plugins />} />
            <Route path="gpu/*" element={<Gpu />} />
            <Route path="agent/*" element={<Agent />} />
            <Route path="dashboard-sharing/*" element={<DashboardSharing />} />
            <Route path="powerpacks/*" element={<Powerpacks />} />
            <Route path="generated-metrics/*" element={<GeneratedMetrics />} />
            <Route path="prometheus/*" element={<Prometheus />} />
            <Route path="serverless/*" element={<ServerlessArea />} />
            <Route path="datadog-migration/*" element={<DatadogMigrationArea />} />
            <Route path="admin/*" element={<AdminArea />} />
            <Route path="chatops/*" element={<ChatopsArea />} />
            <Route path="instrumentation/*" element={<InstrumentationArea />} />
            <Route path="autofix/*" element={<AutofixArea />} />
            <Route path="*" element={<NotFound />} />
          </Route>
        </Routes>
      </Suspense>
    </ErrorBoundary>
  );
}
