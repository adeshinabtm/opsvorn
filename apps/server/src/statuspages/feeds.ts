// RSS 2.0 and Atom feeds of a status page's incidents and maintenance.
import { escapeXml } from '../notify/messages';
import { statusTranslator, type PublicIncidentView, type PublicMaintenanceView } from '../shared/statuspages';
import type { PublicCore } from './public';

interface FeedItem {
  id: string;
  title: string;
  link: string;
  html: string;
  published: string;
  updated: string;
}

const fmt = (iso: string) => {
  const d = new Date(iso);
  return `${d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' })} UTC`;
};

function items(core: PublicCore, incidents: PublicIncidentView[]): FeedItem[] {
  const t = statusTranslator(core.locale, core.strings);
  const names = new Map(core.components.map((c) => [c.id, c.name]));
  const affected = (ids: string[]) => {
    const list = ids.map((id) => names.get(id)).filter(Boolean);
    return list.length ? `<p><strong>${escapeXml(t('incident.affected'))}:</strong> ${list.map((n) => escapeXml(n!)).join(', ')}</p>` : '';
  };
  const out: FeedItem[] = incidents.map((i) => ({
    id: `incident-${i.id}`,
    title: `[${t(`incident.${i.status}`)}] ${i.title}`,
    link: `${core.url}?incident=${i.id}`,
    html:
      i.updates
        .map((u) => `<p><small>${escapeXml(fmt(u.createdAt))}</small><br><strong>${escapeXml(t(`incident.${u.status}`))}</strong> - ${escapeXml(u.message)}</p>`)
        .join('') + affected(i.componentIds),
    published: i.createdAt,
    updated: i.updatedAt,
  }));
  const maint = (m: PublicMaintenanceView) => {
    const window = [m.startsAt && fmt(m.startsAt), m.endsAt && fmt(m.endsAt)].filter(Boolean).join(' – ');
    const at = m.startsAt ?? core.generatedAt;
    out.push({
      id: `maintenance-${m.id}-${at}`,
      title: `[${t(`maintenance.${m.status}`)}] ${m.title}`,
      link: core.url,
      html: `${window ? `<p><small>${escapeXml(window)}</small></p>` : ''}${m.description ? `<p>${escapeXml(m.description)}</p>` : ''}${affected(m.componentIds)}`,
      published: at,
      updated: m.status === 'completed' ? (m.endsAt ?? at) : at,
    });
  };
  core.maintenance.forEach(maint);
  core.completedMaintenance.forEach(maint);
  return out.sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated)).slice(0, 50);
}

const feedTitle = (core: PublicCore) => `${core.title} - ${statusTranslator(core.locale, core.strings)('history.title')}`;

export function rssFeed(core: PublicCore, incidents: PublicIncidentView[], selfUrl: string): string {
  const list = items(core, incidents);
  const body = list
    .map(
      (i) => `    <item>
      <title>${escapeXml(i.title)}</title>
      <link>${escapeXml(i.link)}</link>
      <guid isPermaLink="false">${escapeXml(i.id)}</guid>
      <pubDate>${new Date(i.published).toUTCString()}</pubDate>
      <description>${escapeXml(i.html)}</description>
    </item>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(feedTitle(core))}</title>
    <link>${escapeXml(core.url)}</link>
    <description>${escapeXml(core.description || `Incidents and maintenance for ${core.title}`)}</description>
    <language>${core.locale}</language>
    <atom:link href="${escapeXml(selfUrl)}" rel="self" type="application/rss+xml"/>
    <lastBuildDate>${new Date(core.generatedAt).toUTCString()}</lastBuildDate>
${body}
  </channel>
</rss>
`;
}

export function atomFeed(core: PublicCore, incidents: PublicIncidentView[], selfUrl: string): string {
  const list = items(core, incidents);
  const updated = list[0]?.updated ?? core.generatedAt;
  const body = list
    .map(
      (i) => `  <entry>
    <id>tag:opsvorn,2024:${escapeXml(i.id)}</id>
    <title>${escapeXml(i.title)}</title>
    <link rel="alternate" type="text/html" href="${escapeXml(i.link)}"/>
    <published>${new Date(i.published).toISOString()}</published>
    <updated>${new Date(i.updated).toISOString()}</updated>
    <content type="html">${escapeXml(i.html)}</content>
  </entry>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="${core.locale}">
  <id>${escapeXml(selfUrl)}</id>
  <title>${escapeXml(feedTitle(core))}</title>
  <link rel="alternate" type="text/html" href="${escapeXml(core.url)}"/>
  <link rel="self" type="application/atom+xml" href="${escapeXml(selfUrl)}"/>
  <updated>${new Date(updated).toISOString()}</updated>
  <author><name>${escapeXml(core.title)}</name></author>
${body}
</feed>
`;
}
