import type { LucideIcon } from 'lucide-react';
import { ArrowRight, CircleDashed } from 'lucide-react';
import { Link } from 'react-router';
import { PageHeader } from '../../components/data';
import { Badge } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';

export function Planned({
  title,
  icon: Icon,
  description,
  alternatives,
}: {
  title: string;
  icon: LucideIcon;
  description: string;
  alternatives: { to: string; label: string; description: string }[];
}) {
  useDocumentTitle(title);
  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader
        title={title}
        description={description}
        icon={<Icon className="size-5" />}
        meta={
          <Badge tone="amber" icon={<CircleDashed className="size-3" />}>
            Planned
          </Badge>
        }
      />
      <h2 className="mb-3 text-sm font-semibold text-zinc-200">Available now</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        {alternatives.map(({ to, label, description }) => (
          <Link key={to} to={to} className="focus-ring rounded-xl border border-zinc-800 bg-zinc-900 p-4 hover:border-accent-500/50">
            <span className="flex items-center justify-between gap-2 text-sm font-medium text-accent-300">
              {label}
              <ArrowRight className="size-4 shrink-0" />
            </span>
            <p className="mt-1.5 text-[13px] leading-relaxed text-zinc-400">{description}</p>
          </Link>
        ))}
      </div>
    </div>
  );
}
