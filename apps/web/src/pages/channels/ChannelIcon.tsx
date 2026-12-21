import { clsx } from 'clsx';
import { Phone, Radio, ScrollText, Smartphone, Webhook, type LucideIcon } from 'lucide-react';
import { ProviderIcon } from '../../components/ProviderFields';
import { hashColor } from '../../lib/format';

// Channel logos without image downloads: built-ins keep their lucide glyphs, catalog channels get
// a lettered tile (or a glyph for generic transports) in a stable color.

const BUILT_IN = new Set([
  'webhook',
  'slack',
  'mattermost',
  'discord',
  'teams',
  'google_chat',
  'telegram',
  'email',
  'ntfy',
  'pushover',
  'gotify',
  'web_push',
  'twilio_sms',
  'twilio_voice',
  'pagerduty',
  'opsgenie',
]);

const GLYPHS: Record<string, LucideIcon> = { http: Webhook, mqtt: Radio, syslog: ScrollText, sms_gateway: Smartphone };

const LETTERS: Record<string, string> = {
  n8n: 'n8n',
  elks46: '46',
  sevenio: '7',
  incident_io: 'io',
  xmatters: 'xM',
  signl4: 'S4',
  ilert: 'iL',
  smseagle: 'SE',
  matrix: '[m]',
  ifttt: 'IF',
  aws_sns: 'SNS',
  aws_ses: 'SES',
  fcm: 'FCM',
  microsoft_graph: 'MS',
  firehydrant: 'FH',
  splunk_oncall: 'VO',
  feishu: 'Lk',
  messagebird: 'MB',
};

const TONES = [
  'text-rose-300 bg-rose-500/15',
  'text-orange-300 bg-orange-500/15',
  'text-amber-300 bg-amber-500/15',
  'text-lime-300 bg-lime-500/15',
  'text-emerald-300 bg-emerald-500/15',
  'text-teal-300 bg-teal-500/15',
  'text-cyan-300 bg-cyan-500/15',
  'text-sky-300 bg-sky-500/15',
  'text-blue-300 bg-blue-500/15',
  'text-indigo-300 bg-indigo-500/15',
  'text-violet-300 bg-violet-500/15',
  'text-fuchsia-300 bg-fuchsia-500/15',
  'text-pink-300 bg-pink-500/15',
];

const NOISE = new Set(['SMS', 'Voice', 'call', 'email', 'Issues', 'API', 'Boards', 'Signals']);

/** Initials for a channel label: "Rocket.Chat" → RC, "SendGrid" → SG, "Zulip" → Z. */
export function lettersFor(type: string, label: string): string {
  if (LETTERS[type]) return LETTERS[type];
  const words = label
    .replace(/\(.*?\)/g, ' ')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w && !NOISE.has(w));
  if (words.length >= 2) return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
  const word = words[0] ?? label;
  const caps = word.match(/[A-Z]/g) ?? [];
  if (caps.length >= 2 && caps.length < word.length && /^[A-Z]/.test(word)) return caps.slice(0, 2).join('');
  return (word[0] ?? '?').toUpperCase();
}

const SIZES = {
  sm: { box: 'size-6 text-[10px] [&_svg]:size-3.5', small: 'text-[8px]' },
  md: { box: 'size-8 text-[11px] [&_svg]:size-4', small: 'text-[9px]' },
  lg: { box: 'size-10 text-[13px] [&_svg]:size-5', small: 'text-[11px]' },
};

export function ChannelIcon({ type, label, category, size = 'md' }: { type: string; label?: string; category?: string; size?: 'sm' | 'md' | 'lg' }) {
  if (BUILT_IN.has(type)) return <ProviderIcon type={type} size={size} />;
  const tone = hashColor(type, TONES);
  const Glyph = GLYPHS[type] ?? (category === 'voice' ? Phone : undefined);
  const letters = lettersFor(type, label ?? type);
  return (
    <span
      aria-hidden
      className={clsx(
        'inline-flex shrink-0 items-center justify-center rounded-lg font-semibold tracking-tight select-none',
        SIZES[size].box,
        letters.length > 2 && !Glyph && SIZES[size].small,
        tone,
      )}
    >
      {Glyph ? <Glyph /> : letters}
    </span>
  );
}
