import {
  Activity,
  ArrowRightLeft,
  BadgeCheck,
  BellRing,
  Blocks,
  Bomb,
  Bot,
  Boxes,
  Braces,
  Briefcase,
  Bug,
  Cable,
  CalendarClock,
  ChartLine,
  ChartPie,
  CircleDashed,
  CircleDollarSign,
  Combine,
  Cpu,
  Database,
  DatabaseZap,
  EyeOff,
  FileCode,
  Filter,
  Flag,
  Flame,
  Gauge,
  GitBranch,
  Globe,
  HardDrive,
  LayoutDashboard,
  LayoutGrid,
  LayoutTemplate,
  Logs,
  MapPin,
  Megaphone,
  MessageSquareText,
  MessagesSquare,
  Microchip,
  Milestone,
  MonitorSmartphone,
  Network,
  NotebookPen,
  OctagonAlert,
  PlaneLanding,
  Plug,
  PlugZap,
  Puzzle,
  Radar,
  RadioTower,
  Rocket,
  Route,
  Satellite,
  Scale,
  ScanEye,
  ScanSearch,
  ScrollText,
  Server,
  ServerCog,
  Settings,
  Share2,
  Sheet,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
  ShieldEllipsis,
  ShieldHalf,
  Sigma,
  Siren,
  Smartphone,
  Sparkles,
  Split,
  SquareFunction,
  Syringe,
  TabletSmartphone,
  Target,
  TrendingDown,
  Users,
  Wand2,
  Waypoints,
  Workflow,
  Wrench,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import type { Role } from '../lib/types';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end?: boolean;
  role?: Role;
  permission?: string;
  badge?: 'alerts' | 'insights' | 'incidents';
}

export interface NavGroup {
  title: string;
  icon: LucideIcon;
  items: NavItem[];
  /** Unfolded until the user folds it. */
  open?: boolean;
}

export const NAV: NavGroup[] = [
  {
    title: 'Monitor',
    icon: Activity,
    open: true,
    items: [
      { to: '/', label: 'Overview', icon: LayoutDashboard, end: true },
      { to: '/monitors', label: 'Monitors', icon: Activity, permission: 'monitors.read' },
      { to: '/synthetics', label: 'Synthetics', icon: ScanEye, permission: 'monitors.read' },
      { to: '/certificates', label: 'Certificates', icon: ShieldCheck, permission: 'monitors.read' },
      { to: '/slos', label: 'SLOs', icon: Target, permission: 'monitors.read' },
      { to: '/status-pages', label: 'Status pages', icon: RadioTower, permission: 'oncall.read' },
      { to: '/maintenance', label: 'Maintenance', icon: Wrench, permission: 'monitors.read' },
    ],
  },
  {
    title: 'Respond',
    icon: Siren,
    open: true,
    items: [
      { to: '/alerts', label: 'Alerts', icon: Siren, badge: 'alerts', permission: 'alerts.read' },
      { to: '/incidents', label: 'Incidents', icon: Megaphone, badge: 'incidents', permission: 'incidents.read' },
      { to: '/cases', label: 'Cases', icon: Briefcase, permission: 'incidents.read' },
      { to: '/on-call', label: 'My on-call', icon: BellRing },
      { to: '/schedules', label: 'On-call schedules', icon: CalendarClock },
      { to: '/escalation-policies', label: 'Escalation policies', icon: Route },
      { to: '/services', label: 'Services', icon: Server },
      { to: '/routing', label: 'Routing rules', icon: Split },
      { to: '/correlations', label: 'Event correlation', icon: Combine, permission: 'alerts.read' },
      { to: '/autofix', label: 'Autofix', icon: Wand2 },
    ],
  },
  {
    title: 'Observe',
    icon: ChartLine,
    open: true,
    items: [
      { to: '/dashboards', label: 'Dashboards', icon: LayoutGrid },
      { to: '/powerpacks', label: 'Powerpacks', icon: LayoutTemplate },
      { to: '/metrics', label: 'Metrics', icon: ChartLine },
      { to: '/logs', label: 'Logs', icon: Logs },
      { to: '/events', label: 'Events', icon: Milestone },
      { to: '/insights', label: 'Insights', icon: Radar, badge: 'insights', permission: 'telemetry.read' },
      { to: '/explorer', label: 'Data explorer', icon: Sheet },
      { to: '/notebooks', label: 'Notebooks', icon: NotebookPen },
      { to: '/generated-metrics', label: 'Generated metrics', icon: Sigma },
      { to: '/dashboard-sharing', label: 'Sharing & reports', icon: Share2 },
    ],
  },
  {
    title: 'Applications',
    icon: Waypoints,
    items: [
      { to: '/apm', label: 'APM', icon: Waypoints },
      { to: '/errors', label: 'Error tracking', icon: OctagonAlert },
      { to: '/profiling', label: 'Profiler', icon: Flame },
      { to: '/catalog', label: 'Service catalog', icon: Boxes },
      { to: '/api-catalog', label: 'API inventory', icon: Braces },
      { to: '/rum', label: 'RUM', icon: MonitorSmartphone },
      { to: '/mobile', label: 'Mobile RUM', icon: Smartphone },
      { to: '/product-analytics', label: 'Product analytics', icon: ChartPie },
      { to: '/llm', label: 'LLM Observability', icon: Sparkles },
    ],
  },
  {
    title: 'Infrastructure & data',
    icon: ServerCog,
    items: [
      { to: '/infrastructure', label: 'Infrastructure', icon: ServerCog },
      { to: '/serverless', label: 'AWS Lambda', icon: Zap },
      { to: '/cloud-map', label: 'Cloud map', icon: Globe },
      { to: '/gpu', label: 'GPU monitoring', icon: Microchip },
      { to: '/network', label: 'Network', icon: Network },
      { to: '/databases', label: 'Databases', icon: Database },
      { to: '/data-streams', label: 'Data streams', icon: ArrowRightLeft },
      { to: '/data-observability', label: 'Data observability', icon: DatabaseZap },
    ],
  },
  {
    title: 'Test & release',
    icon: Rocket,
    items: [
      { to: '/load-tests', label: 'Load tests', icon: Gauge },
      { to: '/ci', label: 'CI Visibility', icon: GitBranch },
      { to: '/delivery', label: 'Delivery', icon: Rocket },
      { to: '/feature-flags', label: 'Feature flags', icon: Flag },
      { to: '/chaos', label: 'Chaos experiments', icon: Bomb },
    ],
  },
  {
    title: 'Security',
    icon: ShieldAlert,
    items: [
      { to: '/security', label: 'Cloud SIEM', icon: ShieldAlert },
      { to: '/app-security', label: 'App & API security', icon: ShieldHalf },
      { to: '/sensitive-data', label: 'Sensitive data', icon: EyeOff },
      { to: '/cloud-security', label: 'Cloud security', icon: ShieldEllipsis },
      { to: '/code-security', label: 'Code security', icon: ScanSearch },
    ],
  },
  {
    title: 'Automate',
    icon: Workflow,
    items: [
      { to: '/workflows', label: 'Workflows', icon: Workflow },
      { to: '/app-builder', label: 'App builder', icon: Blocks, permission: 'apps.run' },
      { to: '/rpa', label: 'RPA bots', icon: Bot, permission: 'monitors.read' },
      { to: '/assistant', label: 'Assistant', icon: MessageSquareText },
    ],
  },
  {
    title: 'Cost',
    icon: CircleDollarSign,
    items: [
      { to: '/cost', label: 'Cloud cost', icon: CircleDollarSign },
      { to: '/optimization', label: 'Optimization', icon: TrendingDown },
      { to: '/usage', label: 'Usage & metering', icon: Scale },
    ],
  },
  {
    title: 'Collect data',
    icon: Cable,
    items: [
      { to: '/data-sources', label: 'Data sources', icon: Cable },
      { to: '/agent', label: 'Opsvorn Agent', icon: Cpu },
      { to: '/instrumentation', label: 'Instrumentation', icon: Syringe },
      { to: '/prometheus', label: 'Prometheus intake', icon: SquareFunction },
      { to: '/integrations', label: 'Integrations', icon: Puzzle },
      { to: '/fleet', label: 'Fleet automation', icon: Satellite },
      { to: '/pipelines', label: 'Data pipelines', icon: Filter },
    ],
  },
  {
    title: 'Configure',
    icon: Settings,
    items: [
      { to: '/channels', label: 'Notification channels', icon: Plug },
      { to: '/chatops', label: 'Slack & Teams', icon: MessagesSquare },
      { to: '/plugins', label: 'Plugins', icon: PlugZap },
      { to: '/config-as-code', label: 'Config as code', icon: FileCode },
      { to: '/migrate', label: 'Migrate to Opsvorn', icon: PlaneLanding },
      { to: '/locations', label: 'Locations', icon: MapPin },
      { to: '/users', label: 'Team', icon: Users },
      { to: '/settings', label: 'Settings', icon: Settings, role: 'admin' },
      { to: '/admin', label: 'System', icon: HardDrive, role: 'admin' },
      { to: '/audit', label: 'Audit log', icon: ScrollText, role: 'admin' },
    ],
  },
  {
    title: 'Planned',
    icon: CircleDashed,
    items: [
      { to: '/mobile-tests', label: 'Mobile app tests', icon: TabletSmartphone },
      { to: '/debugger', label: 'Live debugger', icon: Bug },
      { to: '/quality', label: 'Quality gates', icon: BadgeCheck },
      { to: '/workload-security', label: 'Workload protection', icon: ShieldBan },
    ],
  },
];

export function navItemActive(item: NavItem, pathname: string): boolean {
  return item.end ? pathname === item.to : pathname === item.to || pathname.startsWith(`${item.to}/`);
}

/** The sidebar entry a path belongs to (longest match) and its section title. */
export function navEntryFor(pathname: string): { item: NavItem; section: string } | null {
  let best: { item: NavItem; section: string } | null = null;
  for (const group of NAV) {
    for (const item of group.items) {
      if (navItemActive(item, pathname) && (!best || item.to.length > best.item.to.length)) best = { item, section: group.title };
    }
  }
  return best;
}
