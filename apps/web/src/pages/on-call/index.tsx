import { BellRing, HandHelping, Plane } from 'lucide-react';
import { lazy, Suspense, useState } from 'react';
import { Outlet, Route, Routes, useMatch } from 'react-router';
import { LoadingState, PageHeader } from '../../components/data';
import { Button, ButtonLink } from '../../components/ui';
import { useCan } from '../../lib/auth';
import NotFound from '../NotFound';
import { useMyOnCall } from './api';
import { OnCallNav } from './common';
import Coverage from './Coverage';
import Handoffs, { HandoffDetailPage } from './Handoffs';
import MyOnCall from './MyOnCall';
import Swaps, { SwapRequestModal } from './Swaps';
import TimeOff from './TimeOff';

// Charts and settings are visited rarely: keep them out of the main chunk.
const Reports = lazy(() => import('./Reports'));
const Settings = lazy(() => import('./Settings'));

const TITLES: Record<string, { title: string; description: string }> = {
  '': { title: 'My on-call', description: 'Your shifts, pages, handoffs and requests across every schedule.' },
  swaps: { title: 'Swaps and cover', description: 'Trade shifts, ask for cover or pick up a teammate’s shift. Accepted requests become overrides.' },
  handoffs: { title: 'Handoffs', description: 'What happened on the last shift, delivered to the next person at every shift change.' },
  'time-off': { title: 'Time off', description: 'Plan time away; Opsvorn finds the shifts it touches and lines up cover.' },
  reports: { title: 'On-call reports', description: 'Who carried the pager, when, and how fairly the load was shared.' },
  coverage: { title: 'Coverage', description: 'Stretches in the coming days when nobody is on call.' },
  settings: { title: 'On-call settings', description: 'Push to your devices, holiday calendars and Slack on-call groups.' },
};

function Layout() {
  const me = useMyOnCall();
  const [requesting, setRequesting] = useState(false);
  const canRequest = useCan('responder');
  const section = useMatch('/on-call/:section/*')?.params.section ?? '';
  const head = TITLES[section] ?? TITLES['']!;
  return (
    <>
      <PageHeader
        title={head.title}
        description={head.description}
        icon={<BellRing />}
        actions={
          <>
            <ButtonLink icon={<Plane />} to="/on-call/time-off">
              Time off
            </ButtonLink>
            {canRequest && (
              <Button variant="primary" icon={<HandHelping />} onClick={() => setRequesting(true)}>
                New request
              </Button>
            )}
          </>
        }
      />
      <OnCallNav counts={{ swaps: me.data?.swaps.inbox.length, handoffs: me.data?.handoffs.unread }} />
      <Suspense fallback={<LoadingState />}>
        <Outlet />
      </Suspense>
      <SwapRequestModal open={requesting} onClose={() => setRequesting(false)} />
    </>
  );
}

/** Routes under /on-call. Owned by the on-call area. */
export default function OnCallSection() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<MyOnCall />} />
        <Route path="swaps" element={<Swaps />} />
        <Route path="handoffs" element={<Handoffs />} />
        <Route path="handoffs/:id" element={<HandoffDetailPage />} />
        <Route path="time-off" element={<TimeOff />} />
        <Route path="reports" element={<Reports />} />
        <Route path="coverage" element={<Coverage />} />
        <Route path="settings" element={<Settings />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
