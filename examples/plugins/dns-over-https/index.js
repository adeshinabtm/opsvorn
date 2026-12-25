'use strict';
// DNS over HTTPS: a check type that resolves a record through a public DoH resolver's JSON API.
const { definePlugin } = require('@opsvorn/plugin-sdk');

const RESOLVERS = {
  cloudflare: 'https://cloudflare-dns.com/dns-query',
  google: 'https://dns.google/resolve',
  quad9: 'https://dns.quad9.net:5053/dns-query',
};
const RCODES = { 1: 'FORMERR', 2: 'SERVFAIL', 3: 'NXDOMAIN', 4: 'NOTIMP', 5: 'REFUSED' };
const TYPES = { A: 1, NS: 2, CNAME: 5, MX: 15, TXT: 16, AAAA: 28, CAA: 257 };

module.exports = definePlugin({
  checks: {
    async 'doh-record'(config, ctx) {
      const url = new URL(RESOLVERS[config.resolver] || RESOLVERS.cloudflare);
      url.searchParams.set('name', config.name);
      url.searchParams.set('type', config.type);
      const res = await ctx.http.fetch(url, { headers: { accept: 'application/dns-json' } });
      if (!res.ok) return { status: 'down', message: `The resolver answered HTTP ${res.status}`, latencyMs: res.durationMs };
      const body = await res.json();
      if (body.Status !== 0) return { status: 'down', message: `${config.name} ${config.type}: ${RCODES[body.Status] || `rcode ${body.Status}`}`, latencyMs: res.durationMs };
      const answers = (body.Answer || []).filter((a) => a.type === TYPES[config.type]).map((a) => String(a.data).replace(/^"|"$/g, ''));
      if (!answers.length) return { status: 'down', message: `${config.name} has no ${config.type} record`, latencyMs: res.durationMs };
      const want = (config.expected || '').trim();
      const ok = !want || answers.some((a) => a.toLowerCase().includes(want.toLowerCase()));
      return {
        status: ok ? 'up' : 'down',
        message: ok ? `${config.type} ${answers.slice(0, 3).join(', ')}${answers.length > 3 ? ` (+${answers.length - 3})` : ''}` : `No ${config.type} answer contains "${want}" (got ${answers.slice(0, 3).join(', ')})`,
        latencyMs: res.durationMs,
        metrics: { Answers: answers.length, TTL: (body.Answer || [])[0] ? body.Answer[0].TTL : null, Resolver: config.resolver },
      };
    },
  },
});
