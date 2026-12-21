const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const NAMES: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

const num = (v: string) => /^\d+$/.test(v);
const pad = (v: string) => v.padStart(2, '0');
const dayIndex = (v: string) => (num(v) ? Number(v) % 7 : (NAMES[v.toLowerCase()] ?? -1));

/** Plain-English text for the common cron shapes, or null when the expression is unusual. */
export function describeCron(cron: string): string | null {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const [min, hour, dom, mon, dow] = f as [string, string, string, string, string];
  if (mon !== '*') return null;
  const every = /^\*\/(\d+)$/;
  if (dom === '*' && dow === '*' && hour === '*') {
    if (min === '*') return 'Every minute';
    const m = every.exec(min);
    if (m) return m[1] === '1' ? 'Every minute' : `Every ${m[1]} minutes`;
    if (num(min)) return min === '0' ? 'Every hour' : `Every hour at :${pad(min)}`;
    return null;
  }
  const h = every.exec(hour);
  if (h && num(min) && dom === '*' && dow === '*') return `Every ${h[1]} hours${min === '0' ? '' : ` at :${pad(min)}`}`;
  if (!num(min) || !num(hour)) return null;
  const at = `${pad(hour)}:${pad(min)}`;
  if (dom !== '*') return num(dom) && dow === '*' ? `Day ${dom} of every month at ${at}` : null;
  if (dow === '*') return `Every day at ${at}`;
  const d = dow.toLowerCase();
  if (d === '1-5' || d === 'mon-fri') return `Weekdays at ${at}`;
  if (d === '0,6' || d === '6,0' || d === 'sat,sun' || d === 'sun,sat') return `Weekends at ${at}`;
  const list = d.split(',').map(dayIndex);
  if (list.some((i) => i < 0)) return null;
  if (list.length === 1) return `${DAYS[list[0]!]}s at ${at}`;
  return `${list.map((i) => DAYS[i]!.slice(0, 3)).join(', ')} at ${at}`;
}

export const CRON_PRESETS = [
  { cron: '*/15 * * * *', label: 'Every 15 minutes' },
  { cron: '0 * * * *', label: 'Every hour' },
  { cron: '0 6 * * *', label: 'Every day at 06:00' },
  { cron: '0 9 * * 1-5', label: 'Weekdays at 09:00' },
  { cron: '0 8 * * 1', label: 'Mondays at 08:00' },
  { cron: '0 7 1 * *', label: 'First of the month' },
];

/** ISO weekdays as used by business hours (1 = Monday). */
export const ISO_DAYS = [
  { value: 1, label: 'Mon' },
  { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' },
  { value: 4, label: 'Thu' },
  { value: 5, label: 'Fri' },
  { value: 6, label: 'Sat' },
  { value: 7, label: 'Sun' },
];
