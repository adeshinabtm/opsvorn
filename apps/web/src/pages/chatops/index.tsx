import { MessagesSquare } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the chatops team: replace this whole file with the real pages.
export default function ChatopsPage() {
  return (
    <Planned
      title="Slack & Teams"
      icon={MessagesSquare}
      description="Run on-call and incidents from chat: slash commands, incident channels, actionable alerts and link previews in Slack, Microsoft Teams and Mattermost."
      features={["One-click Slack app and Teams bot install", "Slash commands to page, ack, declare incidents and see who is on call", "Incident channels synced with the timeline", "Link unfurls with live graph snapshots"]}
    />
  );
}
