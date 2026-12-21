// Hosts from the host inventory (agents, cloud pollers, telemetry). EC2 instances get their ARN as
// id so that they merge with the AWS inventory; every host is also known as `host:<name>`.
import { gt } from 'drizzle-orm';
import { hosts } from '../../../db/schema';
import type { ResourceInput } from '../../../shared/cloudmap';
import type { ResourceSource } from '../registry';

/** Hosts not seen for this long are gone from the map (a "deleted" change). */
export const HOST_GONE_MS = 24 * 3_600_000;
const INSTANCE_ID = /^i-[0-9a-f]{8,17}$/;

export const hostId = (name: string) => `host:${name}`;

export const hostsSource: ResourceSource = {
  id: 'hosts',
  label: 'Host inventory',
  priority: 50,
  async collect(ctx, { now }) {
    const rows = await ctx.db
      .select({ name: hosts.name, tags: hosts.tags, meta: hosts.meta })
      .from(hosts)
      .where(gt(hosts.lastSeenAt, new Date(now - HOST_GONE_MS)));
    const resources: ResourceInput[] = [];
    for (const h of rows) {
      const tags = { ...(h.tags ?? {}) };
      delete tags.host;
      const meta = h.meta ?? {};
      const provider = (meta.cloud?.provider ?? tags.cloud_provider ?? 'onprem').toLowerCase();
      const region = tags.region ?? meta.cloud?.region ?? null;
      const zone = tags['availability-zone'] ?? tags.availability_zone ?? tags.zone ?? null;
      const account = tags.aws_account ?? tags.project_id ?? tags.subscription_id ?? null;
      const instanceId = INSTANCE_ID.test(h.name) ? h.name : (tags.instance_id ?? tags['instance-id'] ?? null);
      const ec2 = provider === 'aws' && instanceId && account && region;
      const attrs: Record<string, unknown> = {
        hostname: h.name,
        os: meta.os ?? null,
        platform: meta.platform ?? null,
        arch: meta.arch ?? null,
        kernel: meta.kernel ?? null,
        cpuCores: meta.cpuCores ?? null,
        memoryTotalBytes: meta.memoryTotalBytes ?? null,
        instanceType: meta.cloud?.instanceType ?? tags['instance-type'] ?? null,
        ips: [...(meta.ips ?? [])].sort(),
        image: tags.image ?? null,
      };
      for (const k of Object.keys(attrs)) if (attrs[k] === null || (Array.isArray(attrs[k]) && !(attrs[k] as unknown[]).length)) delete attrs[k];
      const aliases = [hostId(h.name)];
      if (instanceId) aliases.push(instanceId);
      resources.push({
        id: ec2 ? `arn:aws:ec2:${region}:${account}:instance/${instanceId}` : hostId(h.name),
        provider,
        type: ec2 ? 'aws.ec2.instance' : 'host',
        name: tags.name ?? tags.Name ?? h.name,
        account,
        region,
        zone,
        cluster: tags.kube_cluster_name ?? tags.cluster_name ?? null,
        service: tags.service ?? null,
        owner: tags.team ?? tags.owner ?? null,
        tags,
        attrs,
        aliases,
      });
    }
    return { resources };
  },
};
