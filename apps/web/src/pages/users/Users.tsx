// Team page: members, teams, roles, service accounts and API keys.
import { Bot, KeyRound, Plus, ShieldCheck, UserPlus, Users as UsersIcon, UsersRound } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { useDocumentTitle } from '../../lib/hooks';
import { PageHeader, Tabs } from '../../components/data';
import { Button } from '../../components/ui';
import { usePermissions } from '../auth/api';
import { useAllApiKeys, useDirectory, useRoles, useServiceAccounts, useTeams } from './api';
import { ApiKeysPanel } from './ApiKeys';
import { MembersTab } from './Members';
import { RolesTab } from './Roles';
import { ServiceAccountsTab } from './ServiceAccounts';
import { TeamsTab } from './Teams';

type Tab = 'members' | 'teams' | 'roles' | 'service-accounts' | 'api-keys';
const TABS: Tab[] = ['members', 'teams', 'roles', 'service-accounts', 'api-keys'];

export default function Users() {
  useDocumentTitle('Team');
  const perms = usePermissions();
  const [params, setParams] = useSearchParams();
  const canServiceAccounts = perms.has('service_accounts.write');
  const visible = TABS.filter((t) => t !== 'service-accounts' || canServiceAccounts);
  const requested = params.get('tab') as Tab | null;
  const tab: Tab = requested && visible.includes(requested) ? requested : 'members';
  const setTab = (t: Tab) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        next.delete('team');
        if (t === 'members') next.delete('tab');
        else next.set('tab', t);
        return next;
      },
      { replace: true },
    );
  const [creating, setCreating] = useState<Tab | null>(null);
  const directory = useDirectory();
  const teams = useTeams();
  const roles = useRoles();
  const accounts = useServiceAccounts();
  const keys = useAllApiKeys({});

  const actions: Record<Tab, { label: string; icon: ReactNode; allowed: boolean }> = {
    members: { label: 'Invite member', icon: <UserPlus />, allowed: perms.has('users.write') },
    teams: { label: 'New team', icon: <Plus />, allowed: perms.has('teams.write') },
    roles: { label: 'New role', icon: <Plus />, allowed: perms.has('roles.write') },
    'service-accounts': { label: 'New service account', icon: <Plus />, allowed: canServiceAccounts },
    'api-keys': { label: 'New API key', icon: <Plus />, allowed: perms.has('api_keys.write') },
  };
  const action = actions[tab];
  const set = (on: boolean, t: Tab) => setCreating(on ? t : null);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        className="mb-0!"
        title="Team"
        description="People, teams and the access they have: roles, service accounts and API keys."
        actions={
          action.allowed && (
            <Button variant="primary" icon={action.icon} onClick={() => setCreating(tab)}>
              {action.label}
            </Button>
          )
        }
      />
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'members', label: 'Members', icon: <UsersIcon />, count: directory.data?.filter((m) => !m.deactivatedAt).length },
          { value: 'teams', label: 'Teams', icon: <UsersRound />, count: teams.data?.length },
          { value: 'roles', label: 'Roles', icon: <ShieldCheck />, count: roles.data?.length },
          ...(canServiceAccounts ? [{ value: 'service-accounts' as const, label: 'Service accounts', icon: <Bot />, count: accounts.data?.length }] : []),
          { value: 'api-keys', label: 'API keys', icon: <KeyRound />, count: keys.data?.length },
        ]}
      />
      {tab === 'members' && <MembersTab inviting={creating === 'members'} setInviting={(v) => set(v, 'members')} onInvite={actions.members.allowed ? () => setCreating('members') : undefined} />}
      {tab === 'teams' && <TeamsTab creating={creating === 'teams'} setCreating={(v) => set(v, 'teams')} />}
      {tab === 'roles' && <RolesTab creating={creating === 'roles'} setCreating={(v) => set(v, 'roles')} />}
      {tab === 'service-accounts' && <ServiceAccountsTab creating={creating === 'service-accounts'} setCreating={(v) => set(v, 'service-accounts')} />}
      {tab === 'api-keys' && <ApiKeysPanel creating={creating === 'api-keys'} setCreating={(v) => set(v, 'api-keys')} />}
    </div>
  );
}
