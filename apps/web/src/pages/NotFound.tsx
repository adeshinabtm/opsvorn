import { ArrowLeft, Compass } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router';
import { useDocumentTitle } from '../lib/hooks';
import { EmptyState } from '../components/data';
import { Button, ButtonLink, Card } from '../components/ui';

export default function NotFound() {
  useDocumentTitle('Page not found');
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <Card className="mt-6">
      <h1 className="sr-only">Page not found</h1>
      <EmptyState
        icon={<Compass />}
        title="Page not found"
        description={
          <>
            Nothing lives at <code className="font-mono text-zinc-300">{location.pathname}</code>. It may have been moved or deleted.
          </>
        }
        action={
          <div className="flex gap-2">
            {location.key !== 'default' && (
              <Button variant="ghost" icon={<ArrowLeft />} onClick={() => navigate(-1)}>
                Go back
              </Button>
            )}
            <ButtonLink to="/" variant="primary">
              Go to overview
            </ButtonLink>
          </div>
        }
      />
    </Card>
  );
}
