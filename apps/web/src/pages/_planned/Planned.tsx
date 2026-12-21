import type { LucideIcon } from 'lucide-react';
import { CircleDashed } from 'lucide-react';
import { PageHeader } from '../../components/data';
import { Badge, Card } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';

/** Placeholder for an area whose team is still building it; each team replaces its page. */
export function Planned({ title, icon: Icon, description, features }: { title: string; icon: LucideIcon; description: string; features: string[] }) {
  useDocumentTitle(title);
  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader
        title={title}
        description={description}
        icon={<Icon className="size-5" />}
        meta={
          <Badge tone="amber" icon={<CircleDashed className="size-3" />}>
            In progress
          </Badge>
        }
      />
      <Card className="p-5">
        <div className="mb-3 text-sm font-medium text-zinc-200">Coming to this page</div>
        <ul className="grid gap-2 sm:grid-cols-2">
          {features.map((f) => (
            <li key={f} className="flex items-start gap-2 text-sm text-zinc-400">
              <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-accent-400/70" />
              {f}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
