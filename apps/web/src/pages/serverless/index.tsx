import { Zap } from 'lucide-react';
import { PageHeader } from '../../components/data';
import { ButtonLink } from '../../components/ui';
import { useDocumentTitle } from '../../lib/hooks';
import Lambda from '../data-sources/cloud/aws/Lambda';

export default function ServerlessPage() {
  useDocumentTitle('AWS Lambda');
  return (
    <>
      <PageHeader
        title="AWS Lambda"
        icon={<Zap />}
        description="Review invocations, duration, errors and estimated cost by function and region."
        actions={<ButtonLink to="/data-sources/cloud/aws">AWS data sources</ButtonLink>}
      />
      <Lambda />
    </>
  );
}
