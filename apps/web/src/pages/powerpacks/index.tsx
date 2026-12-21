import { LayoutTemplate } from 'lucide-react';
import { Planned } from '../_planned/Planned';

// Placeholder owned by the widgets team: replace this whole file with the real pages.
export default function PowerpacksPage() {
  return (
    <Planned
      title="Powerpacks"
      icon={LayoutTemplate}
      description="Reusable, templated groups of widgets that teams can drop into any dashboard and keep in sync."
      features={["Save a widget group as a powerpack", "Template variables per instance", "Update every dashboard that uses a powerpack", "Widget gallery with 30+ widget types"]}
    />
  );
}
