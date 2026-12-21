import { Flame } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { PageHeader } from '../../components/data';
import { Button } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { IncidentsNav } from './common';
import { DeclareModal } from './DeclareModal';

/** Header shared by the incidents sub-pages (follow-ups, analytics, settings). */
export function IncidentsHeader({ description, extra }: { description: ReactNode; extra?: ReactNode }) {
  const canAct = useCan('responder');
  const [declareOpen, setDeclareOpen] = useState(false);
  return (
    <>
      <PageHeader
        title="Incidents"
        description={description}
        actions={
          canAct && (
            <Button variant="primary" icon={<Flame />} onClick={() => setDeclareOpen(true)}>
              Declare incident
            </Button>
          )
        }
      />
      <IncidentsNav extra={extra} />
      <DeclareModal open={declareOpen} onClose={() => setDeclareOpen(false)} />
    </>
  );
}
