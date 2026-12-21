import { MessagesSquare } from 'lucide-react';
import { PageHeader, QueryState, SectionCard } from '../../components/data';
import { Badge, ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { useChannels, useDocumentTitle } from '../../lib/hooks';
import { ChannelIcon } from '../channels/ChannelIcon';

const destinations = [
  { type: 'slack', label: 'Slack', description: 'Use an incoming webhook or a Slack app to send alerts to a channel.' },
  { type: 'teams', label: 'Microsoft Teams', description: 'Send alert cards to a Teams channel using a webhook.' },
];

export default function ChatopsPage() {
  useDocumentTitle('Slack & Teams');
  const admin = useCan('admin');
  const channels = useChannels();
  return (
    <>
      <PageHeader
        title="Slack & Teams"
        icon={<MessagesSquare />}
        description="Add a notification channel, then select it on a monitor or escalation policy. Open a channel below to review delivery."
        actions={<ButtonLink to="/channels">All channels</ButtonLink>}
      />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {destinations.map(({ type, label, description }) => (
          <SectionCard key={type} title={label} icon={<ChannelIcon type={type} label={label} size="sm" />} description={description}>
            <QueryState query={channels}>
              {(list) => {
                const connected = list.filter((c) => c.type === type || (type === 'teams' && c.type === 'teams_workflow'));
                return connected.length ? (
                  <ul className="divide-y divide-zinc-800">
                    {connected.map((c) => (
                      <li key={c.id} className="flex flex-wrap items-center gap-2 py-2">
                        <span className="min-w-0 flex-1 basis-28 truncate text-sm text-zinc-200" title={c.name}>{c.name}</span>
                        <Badge tone={c.enabled ? 'emerald' : 'slate'}>{c.enabled ? 'Enabled' : 'Disabled'}</Badge>
                        <ButtonLink to={`/channels?channel=${c.id}`} size="sm" aria-label={`Delivery log for ${c.name}`}>Delivery log</ButtonLink>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-[13px] text-zinc-400">{admin ? 'No channels configured yet.' : 'Ask a workspace admin to add a channel.'}</p>
                );
              }}
            </QueryState>
            <div className="mt-4 flex flex-wrap gap-2">
              {admin && <ButtonLink variant="primary" size="sm" to={`/channels?add=${type}`}>Add {label}</ButtonLink>}
              <ButtonLink size="sm" to={`/integrations/${type}`}>{label} setup guide</ButtonLink>
            </div>
          </SectionCard>
        ))}
      </div>
    </>
  );
}
