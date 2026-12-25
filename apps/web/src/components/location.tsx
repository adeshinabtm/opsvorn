// Where Opsvorn reads something from: its own location, or a private location inside a customer's network.
import { clsx } from 'clsx';
import { MapPin } from 'lucide-react';
import { Link } from 'react-router';
import { useLocations } from '../lib/hooks';
import { Field, Select } from './form';

/** `null` is Opsvorn's own location, or `automatic`: the private one used while none is chosen. */
export function LocationField({ value, onChange, automatic, className }: { value: string | null; onChange: (id: string | null) => void; automatic?: string | null; className?: string }) {
  const locations = useLocations();
  const all = locations.data ?? [];
  const remote = all.filter((l) => !l.local);
  const own = automatic ? `Where its monitors run (${remote.find((l) => l.id === automatic)?.name ?? automatic})` : (all.find((l) => l.local)?.name ?? 'Opsvorn');
  const chosen = value ? remote.find((l) => l.id === value) : undefined;
  const link = (label: string) => (
    <Link to="/locations" target="_blank" className="text-accent-300 hover:text-accent-200">
      {label}
    </Link>
  );
  return (
    <Field
      label="Connect from"
      className={className}
      hint={
        chosen && !chosen.online ? (
          <span className="text-amber-300">
            {chosen.lastSeenAt ? 'This location is offline.' : 'No runner has connected here yet.'} {link('Start its runner')}
          </span>
        ) : chosen ? (
          'Your runner at this location makes the connection.'
        ) : remote.length ? (
          'Choose a private location for anything only reachable inside your network.'
        ) : (
          <>Only reachable inside your network? {link('Add a private location')} and choose it here.</>
        )
      }
    >
      <Select
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value || null)}
        options={[
          { value: '', label: own },
          ...remote.map((l) => ({ value: l.id, label: l.online ? l.name : `${l.name} (offline)` })),
          ...(value && locations.data && !chosen ? [{ value, label: 'Deleted location' }] : []),
        ]}
      />
    </Field>
  );
}

/** Names the private location something is read from; nothing for Opsvorn's own. */
export function LocationTag({ id, className }: { id: string | null; className?: string }) {
  const locations = useLocations();
  if (!id) return null;
  const found = locations.data?.find((l) => l.id === id);
  return (
    <span
      className={clsx('inline-flex min-w-0 items-center gap-1 font-sans', found && !found.online ? 'text-amber-300' : 'text-zinc-500', className)}
      title={`Read from the private location ${found?.name ?? id}${found && !found.online ? ', which is offline' : ''}`}
    >
      <MapPin className="size-3 shrink-0" />
      <span className="truncate">{found?.name ?? id}</span>
    </span>
  );
}
