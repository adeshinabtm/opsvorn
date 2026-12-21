import {
  AppWindow,
  ArrowUpDown,
  Braces,
  Camera,
  CircleStop,
  Code,
  Database,
  Download,
  FileText,
  Frame,
  Gauge,
  Globe,
  Hand,
  Hourglass,
  Keyboard,
  Layers,
  ListChecks,
  ListOrdered,
  MessageSquare,
  Milestone,
  MonitorSmartphone,
  MousePointer2,
  MousePointerClick,
  Network,
  PanelsTopLeft,
  Play,
  Regex,
  Repeat,
  ScanSearch,
  Send,
  ShieldCheck,
  Split,
  SquareCheck,
  SquareFunction,
  Square,
  Table,
  TextCursorInput,
  Upload,
  Variable,
  Activity,
  Bot,
  DatabaseZap,
  Flag,
  type LucideIcon,
} from 'lucide-react';
import { describeSelector, stepDef, type RpaStep, type RpaStepGroup, type RpaStepType, type RpaTarget } from '@shared/rpa';

export const STEP_ICONS: Record<RpaStepType, LucideIcon> = {
  goto: Globe,
  click: MousePointerClick,
  dblclick: MousePointer2,
  fill: TextCursorInput,
  type: Keyboard,
  select: ListChecks,
  check: SquareCheck,
  uncheck: Square,
  hover: MousePointer2,
  press: Keyboard,
  scroll: ArrowUpDown,
  upload: Upload,
  download: Download,
  waitFor: Hourglass,
  switchTab: PanelsTopLeft,
  switchFrame: Frame,
  dialog: AppWindow,
  screenshot: Camera,
  viewport: MonitorSmartphone,
  evaluate: Code,
  extract: ScanSearch,
  extractTable: Table,
  regex: Regex,
  jsonPath: Braces,
  set: Variable,
  output: Flag,
  log: FileText,
  assert: ShieldCheck,
  if: Split,
  loop: Repeat,
  paginate: ListOrdered,
  try: Layers,
  group: Layers,
  wait: Hourglass,
  stop: CircleStop,
  http: Network,
  notify: Send,
  metric: Gauge,
  event: Activity,
  datasetRead: Database,
  datasetWrite: DatabaseZap,
  approval: Hand,
  subBot: Bot,
};

export const GROUP_META: Record<RpaStepGroup, { label: string; tone: string; description: string; icon: LucideIcon }> = {
  browser: { label: 'Browser', tone: 'text-sky-300 bg-sky-500/10 ring-sky-500/25', description: 'Open pages, click, type, read and download', icon: Globe },
  data: { label: 'Data', tone: 'text-emerald-300 bg-emerald-500/10 ring-emerald-500/25', description: 'Extract, transform, check and output values', icon: SquareFunction },
  control: { label: 'Flow', tone: 'text-amber-300 bg-amber-500/10 ring-amber-500/25', description: 'Conditions, loops, retries and waits', icon: Milestone },
  integration: { label: 'Integrations', tone: 'text-violet-300 bg-violet-500/10 ring-violet-500/25', description: 'APIs, datasets, approvals, Opsvorn metrics and alerts', icon: MessageSquare },
};

export function stepIcon(type: string): LucideIcon {
  return STEP_ICONS[type as RpaStepType] ?? Play;
}

export function groupOf(type: string): RpaStepGroup {
  return stepDef(type)?.group ?? 'control';
}

function targetText(t: unknown): string {
  const target = t as RpaTarget | undefined;
  if (!target?.selectors?.length) return '';
  return target.description?.trim() || describeSelector(target.selectors[0]!);
}

const clip = (s: string, n = 64) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** One line describing what a step does, shown under its title in the tree. */
export function stepSummary(step: RpaStep): string {
  const a = step.args ?? {};
  const str = (k: string) => (typeof a[k] === 'string' ? (a[k] as string) : '');
  switch (step.type) {
    case 'goto':
      return clip(str('url'));
    case 'fill':
    case 'type':
      return clip(`${targetText(a.target)}${str('value') || str('text') ? ` ← ${str('value') || str('text')}` : ''}`);
    case 'select':
      return clip(`${targetText(a.target)} ← ${str('value')}`);
    case 'press':
      return clip(`${str('key')}${a.target ? ` on ${targetText(a.target)}` : ''}`);
    case 'extract':
    case 'extractTable':
    case 'download':
      return clip(`${targetText(a.target)}${str('var') ? ` → ${str('var')}` : ''}`);
    case 'regex':
    case 'jsonPath':
      return clip(`${str('input')} → ${str('var')}`);
    case 'set':
      return clip(`${str('var')} = ${str('value')}`);
    case 'output':
      return clip(`${str('name')} = ${str('value')}`);
    case 'log':
      return clip(str('message'));
    case 'assert':
    case 'if':
      return clip(str('condition'));
    case 'loop': {
      const src = str('source') || 'list';
      const as = str('as') || 'item';
      if (src === 'range') return clip(`${as} from ${String(a.from ?? '')} to ${String(a.to ?? '')}`);
      if (src === 'dataset') return `${as} in dataset rows`;
      return clip(`${as} in ${str('items')}`);
    }
    case 'paginate':
      return clip(`Next: ${targetText(a.next)}`);
    case 'try':
      return `${Number(a.retries ?? 0)} retries`;
    case 'wait':
      return `${String(a.ms ?? '')} ms`;
    case 'waitFor':
      return clip(str('mode') === 'text' ? `text "${str('text')}"` : str('mode') === 'url' ? `URL contains ${str('url')}` : str('mode') === 'networkidle' ? 'network idle' : targetText(a.target));
    case 'http':
      return clip(`${str('method') || 'GET'} ${str('url')}`);
    case 'notify':
    case 'approval':
    case 'event':
      return clip(str('title'));
    case 'metric':
      return clip(`${str('name')} = ${str('value')}`);
    case 'stop':
      return clip(`${str('status') || 'succeeded'}${str('message') ? `: ${str('message')}` : ''}`);
    case 'evaluate':
      return clip(str('code').replace(/\s+/g, ' '));
    case 'switchTab':
    case 'switchFrame':
      return clip(`${str('which')}${str('value') ? ` ${str('value')}` : ''}`);
    case 'subBot':
    case 'datasetRead':
    case 'datasetWrite':
      return '';
    default:
      return clip(targetText(a.target));
  }
}
