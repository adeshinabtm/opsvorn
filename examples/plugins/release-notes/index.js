'use strict';
// Release notes: an action that records releases, a data source that lists them (with GitHub
// releases of the configured repositories) and a UI panel (ui/) that draws the timeline.
const { definePlugin } = require('@opsvorn/plugin-sdk');

const MAX_TIME = 9999999999999;
// Keys sort ascending, so an inverted timestamp lists the newest release first.
const keyFor = (ms, id) => `release:${String(MAX_TIME - ms).padStart(13, '0')}:${id}`;

async function githubReleases(repo, ctx) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    ctx.log.warn(`Skipping "${repo}": use owner/name`);
    return [];
  }
  const cacheKey = `github:${repo}`;
  const cached = await ctx.kv.get(cacheKey);
  if (cached) return cached;
  const res = await ctx.http.fetch(`https://api.github.com/repos/${repo}/releases?per_page=10`, { headers: { accept: 'application/vnd.github+json' } });
  if (!res.ok) {
    ctx.log.warn(`GitHub answered HTTP ${res.status} for ${repo}`);
    return [];
  }
  const list = (await res.json())
    .filter((r) => !r.draft)
    .map((r) => ({
      id: `gh-${r.id}`,
      service: repo.split('/')[1],
      version: r.tag_name,
      notes: String(r.body || '').slice(0, 2000),
      url: r.html_url,
      author: r.author ? r.author.login : '',
      publishedAt: r.published_at,
      source: 'github',
    }));
  await ctx.kv.set(cacheKey, list, { ttlSeconds: 600 }).catch(() => undefined);
  return list;
}

module.exports = definePlugin({
  actions: {
    async publish(input, ctx) {
      const now = Date.now();
      const id = ctx.crypto.randomHex(6);
      const release = {
        id,
        service: input.service.trim(),
        version: input.version.trim(),
        notes: input.notes || '',
        url: input.url || '',
        author: input.author || (ctx.run ? `workflow ${ctx.run.workflowName}` : ''),
        publishedAt: new Date(now).toISOString(),
        source: 'opsvorn',
      };
      await ctx.kv.set(keyFor(now, id), release, { ttlSeconds: Number(ctx.settings.keepDays || 90) * 86400 });
      ctx.log.info(`Published ${release.service} ${release.version}`);
      return { id, publishedAt: release.publishedAt };
    },
  },
  datasources: {
    async releases(request, ctx) {
      const limit = request.query.limit || 20;
      const service = (request.query.service || '').trim();
      const stored = (await ctx.kv.list('release:', { limit: 500 })).map((e) => e.value);
      const repos = ctx.settings.repositories || [];
      const remote = (await Promise.all(repos.map((r) => githubReleases(r, ctx).catch((err) => (ctx.log.warn(err.message), []))))).flat();
      const rows = stored
        .concat(remote)
        .filter((r) => r && (!service || r.service === service))
        .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
        .slice(0, limit);
      return {
        columns: [
          { name: 'time', type: 'time' },
          { name: 'service', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'notes', type: 'string' },
          { name: 'author', type: 'string' },
          { name: 'url', type: 'string' },
          { name: 'source', type: 'string' },
        ],
        rows: rows.map((r) => [Date.parse(r.publishedAt), r.service, r.version, r.notes, r.author, r.url, r.source]),
      };
    },
  },
});
