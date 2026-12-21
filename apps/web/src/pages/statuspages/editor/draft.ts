// The editor keeps one draft for every tab and saves it with a single PUT.
import {
  DEFAULT_OPTIONS,
  DEFAULT_SUBSCRIPTIONS,
  type StatusLocale,
  type StatusPageAccess,
  type StatusPageOptions,
  type StatusPageSubscriptions,
  type ThemeMode,
} from '@shared/statuspages';
import type { Dispatch, SetStateAction } from 'react';
import type { AdminPage, AdminPageDetail, PageInput } from '../api';

export type EditorTab = 'page' | 'appearance' | 'access' | 'subscribers' | 'maintenance' | 'embeds' | 'analytics';

export interface DraftComponent {
  key: string;
  id?: string;
  name: string;
  description: string;
  monitorIds: string[];
  group: string;
  internal: boolean;
  /** Set when the component mirrors another company's status page instead of monitors. */
  external: { url: string; componentName: string } | null;
}

export interface DraftTheme {
  logoUrl: string;
  faviconUrl: string;
  brandColor: string;
  mode: ThemeMode;
  customCss: string;
  hideBranding: boolean;
  homepageUrl: string;
  supportUrl: string;
}

export interface Draft {
  title: string;
  slug: string;
  description: string;
  footer: string;
  published: boolean;
  components: DraftComponent[];
  access: StatusPageAccess;
  /** A new password; empty keeps the current one. */
  password: string;
  ipAllowlist: string[];
  customDomain: string;
  theme: DraftTheme;
  locale: StatusLocale;
  strings: Record<string, string>;
  subscriptions: StatusPageSubscriptions;
  options: StatusPageOptions;
}

let keySeq = 0;
export const newKey = () => `c${++keySeq}`;

export function newComponent(patch: Partial<DraftComponent> = {}): DraftComponent {
  return { key: newKey(), name: '', description: '', monitorIds: [], group: '', internal: false, external: null, ...patch };
}

export function toDraft(page: AdminPage | undefined, keys?: string[]): Draft {
  const t = page?.theme ?? {};
  return {
    title: page?.title ?? '',
    slug: page?.slug ?? '',
    description: page?.description ?? '',
    footer: page?.footer ?? '',
    published: page?.published ?? true,
    components: (page?.components ?? []).map((c, i) => ({
      key: keys?.[i] ?? c.id,
      id: c.id,
      name: c.name,
      description: c.description ?? '',
      monitorIds: c.monitorIds,
      group: c.group ?? '',
      internal: c.audience === 'internal',
      external: c.external ? { url: c.external.url, componentName: c.external.componentName ?? '' } : null,
    })),
    access: page?.access ?? 'public',
    password: '',
    ipAllowlist: page?.ipAllowlist ?? [],
    customDomain: page?.customDomain ?? '',
    theme: {
      logoUrl: t.logoUrl ?? '',
      faviconUrl: t.faviconUrl ?? '',
      brandColor: t.brandColor ?? '',
      mode: t.mode ?? 'light',
      customCss: t.customCss ?? '',
      hideBranding: t.hideBranding ?? false,
      homepageUrl: t.homepageUrl ?? '',
      supportUrl: t.supportUrl ?? '',
    },
    locale: page?.locale ?? 'en',
    strings: { ...(page?.strings ?? {}) },
    subscriptions: { ...DEFAULT_SUBSCRIPTIONS, ...(page?.subscriptions ?? {}) },
    options: { ...DEFAULT_OPTIONS, ...(page?.options ?? {}) },
  };
}

export function toInput(d: Draft): PageInput {
  return {
    slug: d.slug.trim(),
    title: d.title.trim(),
    description: d.description,
    published: d.published,
    footer: d.footer,
    components: d.components.map((c) => ({
      id: c.id,
      name: c.name.trim(),
      description: c.description,
      monitorIds: c.external ? [] : c.monitorIds,
      group: c.group.trim(),
      audience: c.internal ? 'internal' : 'public',
      external: c.external ? { url: c.external.url.trim(), componentName: c.external.componentName.trim() || undefined } : null,
    })),
    access: d.access,
    ...(d.password ? { accessPassword: d.password } : {}),
    ipAllowlist: d.ipAllowlist,
    customDomain: d.customDomain.trim().toLowerCase() || null,
    theme: { ...d.theme, brandColor: d.theme.brandColor.trim() },
    locale: d.locale,
    strings: Object.fromEntries(Object.entries(d.strings).filter(([, v]) => v.trim())),
    subscriptions: d.subscriptions,
    options: d.options,
  };
}

// ------------------------------------------------------------------ validation (the server checks again)

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
const RESERVED = new Set(['api', 'admin', 'new', 'edit']);
const HTTP_RE = /^https?:\/\/[^\s]+$/i;
const LINK_RE = /^(https?:\/\/|mailto:)[^\s]+$/i;
const HEX_RE = /^#[0-9a-f]{6}$/i;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function slugify(v: string): string {
  return v
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 60)
    .replace(/-+$/, '');
}

export function isCidr(v: string): boolean {
  const [ip = '', bits, extra] = v.trim().split('/');
  if (extra !== undefined) return false;
  const v4 = IPV4.test(ip);
  const v6 = !v4 && ip.includes(':') && /^[0-9a-f:.]+$/i.test(ip) && ip.split('::').length <= 2;
  if (!v4 && !v6) return false;
  if (bits === undefined) return true;
  const n = Number(bits);
  return /^\d{1,3}$/.test(bits) && n >= 0 && n <= (v4 ? 32 : 128);
}

export interface DraftErrors {
  title?: string;
  slug?: string;
  components: Array<string | null>;
  external: Array<string | null>;
  password?: string;
  ipAllowlist?: string;
  customDomain?: string;
  theme: Partial<Record<'logoUrl' | 'faviconUrl' | 'brandColor' | 'homepageUrl' | 'supportUrl' | 'customCss', string>>;
  maxPerHour?: string;
}

export function validate(d: Draft, hasPassword: boolean): DraftErrors {
  const e: DraftErrors = { components: [], external: [], theme: {} };
  if (!d.title.trim()) e.title = 'Title is required';
  const slug = d.slug.trim();
  if (!slug) e.slug = 'Slug is required';
  else if (!SLUG_RE.test(slug)) e.slug = 'Use lowercase letters, digits and dashes (not at the start or end)';
  else if (RESERVED.has(slug)) e.slug = 'This slug is reserved';
  e.components = d.components.map((c) => (c.name.trim() ? null : 'Name is required'));
  e.external = d.components.map((c) => (!c.external ? null : HTTP_RE.test(c.external.url.trim()) ? null : 'Enter the https:// address of the status page'));
  if (d.password && d.password.length < 4) e.password = 'Use at least 4 characters';
  else if (d.access === 'password' && !d.password && !hasPassword) e.password = 'Set a password for a password-protected page';
  const badIp = d.ipAllowlist.find((c) => !isCidr(c));
  if (badIp) e.ipAllowlist = `"${badIp}" is not an IP address or CIDR range`;
  else if (d.access === 'ip' && !d.ipAllowlist.length) e.ipAllowlist = 'Add at least one allowed network';
  const domain = d.customDomain.trim();
  if (domain && !HOST_RE.test(domain)) e.customDomain = 'Enter a host name such as status.example.com';
  for (const k of ['logoUrl', 'faviconUrl', 'homepageUrl'] as const) if (d.theme[k].trim() && !HTTP_RE.test(d.theme[k].trim())) e.theme[k] = 'Use an http(s) URL';
  if (d.theme.supportUrl.trim() && !LINK_RE.test(d.theme.supportUrl.trim())) e.theme.supportUrl = 'Use an http(s) or mailto: link';
  if (d.theme.brandColor.trim() && !HEX_RE.test(d.theme.brandColor.trim())) e.theme.brandColor = 'Use a hex color such as #2563eb';
  if (d.theme.customCss.length > 20_000) e.theme.customCss = 'Custom CSS is limited to 20,000 characters';
  const n = d.subscriptions.maxPerHour;
  if (!Number.isInteger(n) || n < 1 || n > 1000) e.maxPerHour = 'Between 1 and 1000';
  return e;
}

/** Number of problems on each tab, for the tab badges. */
export function errorsByTab(e: DraftErrors): Partial<Record<EditorTab, number>> {
  const n = (...v: unknown[]) => v.filter(Boolean).length;
  return {
    page: n(e.title, e.slug, ...e.components, ...e.external),
    appearance: n(...Object.values(e.theme)),
    access: n(e.password, e.ipAllowlist, e.customDomain),
    subscribers: n(e.maxPerHour),
  };
}

export interface TabProps {
  draft: Draft;
  update: (patch: Partial<Draft>) => void;
  setDraft: Dispatch<SetStateAction<Draft>>;
  errors: DraftErrors;
  showErrors: boolean;
  /** The saved page; undefined while creating one. */
  page?: AdminPageDetail;
  isAdmin: boolean;
}
