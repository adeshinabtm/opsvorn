import { DEFAULT_PUBLIC_MESSAGES, type IncidentDetail } from '@shared/incidents';
import { DeclareModal } from './DeclareModal';

/** Default status-page update text per status. */
export const MESSAGE_TEMPLATES = DEFAULT_PUBLIC_MESSAGES;

/**
 * Declares an incident, optionally from an alert or for a status page.
 * Kept for existing callers: new code should use `DeclareModal`, which takes more defaults.
 */
export function IncidentModal({
  open,
  onClose,
  alertId,
  defaultTitle,
  defaultStatusPageId,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  alertId?: number;
  defaultTitle?: string;
  defaultStatusPageId?: string;
  onSaved?: (incident: IncidentDetail) => void;
}) {
  return (
    <DeclareModal
      open={open}
      onClose={onClose}
      fromAlertId={alertId}
      defaultTitle={defaultTitle}
      defaultStatusPageId={defaultStatusPageId}
      onDeclared={onSaved}
    />
  );
}
