// Organization settings: delivery providers, sign-in and provisioning, audit streaming and the access review.
import { Building2, ClipboardCheck, ScrollText, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { useDocumentTitle } from '../../lib/hooks';
import { EmptyState, PageHeader, Tabs } from '../../components/data';
import { Card } from '../../components/ui';
import { usePermissions } from '../auth/api';
import { AccessReviewTab } from './AccessReview';
import { AuditSettingsTab } from './AuditSettings';
import { AuthenticationTab } from './Authentication';
import { GeneralTab } from './General';

type Tab = 'general' | 'authentication' | 'audit' | 'access-review';

const TABS: Array<{ value: Tab; label: string; icon: ReactNode; permission: string; description: string }> = [
  { value: 'general', label: 'General', icon: <Building2 />, permission: 'settings.read', description: 'Organization details, email and SMS delivery, and system status.' },
  {
    value: 'authentication',
    label: 'Authentication',
    icon: <ShieldCheck />,
    permission: 'settings.read',
    description: 'How people sign in: single sign-on, SCIM provisioning, two-factor authentication and sessions.',
  },
  { value: 'audit', label: 'Audit log', icon: <ScrollText />, permission: 'audit.read', description: 'Where audit events are streamed and how long they are kept.' },
  {
    value: 'access-review',
    label: 'Access review',
    icon: <ClipboardCheck />,
    permission: 'settings.read',
    description: 'Who has access, how they sign in, and API keys that need attention.',
  },
];

export default function Settings() {
  useDocumentTitle('Settings');
  const perms = usePermissions();
  const [params, setParams] = useSearchParams();
  const visible = TABS.filter((t) => perms.has(t.permission));
  const requested = params.get('tab');
  const current = visible.find((t) => t.value === requested) ?? visible[0];

  if (!current)
    return (
      <>
        <PageHeader title="Settings" />
        <Card>
          <EmptyState icon={<ShieldAlert />} title="Admins only" description="Ask an admin or owner to change organization settings." />
        </Card>
      </>
    );

  const setTab = (t: Tab) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (t === visible[0]?.value) next.delete('tab');
        else next.set('tab', t);
        return next;
      },
      { replace: true },
    );

  return (
    <div className="flex flex-col gap-4">
      <PageHeader className="mb-0!" title="Settings" description={current.description} />
      <Tabs<Tab> value={current.value} onChange={setTab} tabs={visible.map(({ value, label, icon }) => ({ value, label, icon }))} />
      {current.value === 'general' && <GeneralTab />}
      {current.value === 'authentication' && <AuthenticationTab />}
      {current.value === 'audit' && <AuditSettingsTab />}
      {current.value === 'access-review' && <AccessReviewTab />}
    </div>
  );
}
