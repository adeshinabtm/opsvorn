import type { Measure } from '@shared/query';
import { BellPlus } from 'lucide-react';
import { ButtonLink } from '../../../components/ui';
import { useCan } from '../../../lib/auth';
import { newMonitorLink } from './model';

interface Search {
  source: 'logs' | 'spans';
  query: string;
  measure?: Measure;
  groupBy?: string[];
  entryOnly?: boolean;
}

/** "Create monitor" for an explorer: opens the monitor form with the current search (responders and up). */
export function CreateMonitorButton({ size = 'sm', ...search }: Search & { size?: 'xs' | 'sm' }) {
  const canEdit = useCan('responder');
  if (!canEdit) return null;
  const { source, query, measure = { agg: 'count' }, groupBy, entryOnly } = search;
  const link = newMonitorLink(source === 'logs' ? 'log' : 'apm', [
    { name: 'a', source, query: query.trim(), measure, ...(groupBy?.length ? { groupBy } : {}), ...(source === 'spans' ? { entryOnly } : {}) },
  ]);
  return (
    <ButtonLink size={size} variant="secondary" icon={<BellPlus />} to={link} title="Get alerted when this search returns too much or too little">
      Create monitor
    </ButtonLink>
  );
}
