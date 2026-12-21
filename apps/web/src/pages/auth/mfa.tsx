// Two-factor building blocks shared by sign-in enrollment and Profile → Security.
import { clsx } from 'clsx';
import { Check, Copy, Download } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { CopyField } from '../../components/data';
import { Button } from '../../components/ui';
import type { MfaEnrollment } from './api';

/** 6-digit authenticator code. Calls `onComplete` once all digits are in (typed or pasted). */
export function CodeInput({
  id,
  value,
  onChange,
  onComplete,
  autoFocus,
  disabled,
  invalid,
  size = 'lg',
}: {
  id?: string;
  value: string;
  onChange: (v: string) => void;
  onComplete?: (v: string) => void;
  autoFocus?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  size?: 'md' | 'lg';
}) {
  return (
    <input
      id={id}
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern="[0-9]*"
      maxLength={7}
      aria-label="6-digit code"
      aria-invalid={invalid || undefined}
      autoFocus={autoFocus}
      disabled={disabled}
      placeholder="000000"
      value={value}
      onChange={(e) => {
        const v = e.target.value.replace(/\D/g, '').slice(0, 6);
        onChange(v);
        if (v.length === 6 && v !== value) onComplete?.(v);
      }}
      className={clsx(
        'w-full rounded-lg border border-zinc-700/80 bg-zinc-950/70 text-center font-mono text-zinc-50 tabular-nums shadow-inner shadow-black/20 transition-colors placeholder:text-zinc-700 hover:border-zinc-600 focus:border-accent-500/70 focus:ring-2 focus:ring-accent-500/20 focus:outline-none disabled:opacity-60 aria-invalid:border-rose-500/60',
        size === 'lg' ? 'h-12 text-2xl tracking-[0.45em]' : 'h-9 text-base tracking-[0.35em]',
      )}
    />
  );
}

export function QrCode({ qr, className }: { qr: NonNullable<MfaEnrollment['qr']>; className?: string }) {
  return (
    <svg viewBox={`0 0 ${qr.size} ${qr.size}`} shapeRendering="crispEdges" role="img" aria-label="QR code for your authenticator app" className={clsx('rounded-lg', className)}>
      <rect width={qr.size} height={qr.size} fill="#fff" />
      <path d={qr.path} fill="#09090b" />
    </svg>
  );
}

const groupSecret = (secret: string) => secret.replace(/(.{4})(?=.)/g, '$1 ');

function StepNumber({ n }: { n: number }) {
  return <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-accent-500/15 text-[11px] font-semibold text-accent-300 ring-1 ring-accent-500/30">{n}</span>;
}

/** Scan, then confirm with a code. `onActivate` resolves once the server accepted the code. */
export function EnrollmentSteps({
  enrollment,
  onActivate,
  busy,
  error,
  layout = 'stacked',
  footer,
}: {
  enrollment: MfaEnrollment;
  onActivate: (code: string) => void;
  busy?: boolean;
  error?: string | null;
  layout?: 'stacked' | 'side';
  footer?: ReactNode;
}) {
  const [code, setCode] = useState('');
  useEffect(() => {
    if (error) setCode('');
  }, [error]);
  const submit = (c = code) => c.length === 6 && !busy && onActivate(c);
  return (
    <div className="flex flex-col gap-5">
      <div className={clsx('flex gap-4', layout === 'stacked' ? 'flex-col' : 'flex-col sm:flex-row')}>
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <div className="flex items-start gap-2.5 text-[13px] text-zinc-300">
            <StepNumber n={1} />
            <span>Scan this code with an authenticator app such as 1Password, Google Authenticator or Authy.</span>
          </div>
          <div className={clsx('flex flex-col items-center gap-3', layout === 'side' && 'sm:items-start')}>
            {enrollment.qr ? (
              <QrCode qr={enrollment.qr} className="size-44 shadow-lg shadow-black/40" />
            ) : (
              <div className="rounded-lg border border-zinc-800 px-3 py-6 text-center text-xs text-zinc-500">Your app can’t scan this one; enter the key below.</div>
            )}
            <div className="w-full">
              <div className="mb-1 text-[11px] text-zinc-500">Can’t scan it? Enter this key instead:</div>
              <CopyField value={groupSecret(enrollment.secret)} />
            </div>
          </div>
        </div>
        <form
          className={clsx('flex min-w-0 flex-col gap-3', layout === 'side' && 'sm:w-64')}
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <label htmlFor="mfa-activate" className="flex items-start gap-2.5 text-[13px] text-zinc-300">
            <StepNumber n={2} />
            <span>Enter the 6-digit code the app shows.</span>
          </label>
          <CodeInput id="mfa-activate" value={code} onChange={setCode} onComplete={submit} invalid={Boolean(error)} disabled={busy} />
          {error && <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">{error}</div>}
          <Button type="submit" variant="primary" loading={busy} disabled={code.length !== 6} className="w-full">
            Turn on two-factor
          </Button>
          {footer}
        </form>
      </div>
    </div>
  );
}

/** Shows freshly generated recovery codes once, with copy and download. */
export function RecoveryCodes({ codes, account }: { codes: string[]; account?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const text = codes.join('\n');
  const download = () => {
    const header = ['Opsvorn recovery codes', account ? `Account: ${account}` : null, `Generated: ${new Date().toLocaleString()}`, 'Each code signs you in once.', ''].filter((l) => l !== null);
    const url = URL.createObjectURL(new Blob([[...header, ...codes, ''].join('\n')], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'opsvorn-recovery-codes.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="flex flex-col gap-3">
      <ol className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-lg border border-zinc-800 bg-zinc-950/70 px-4 py-3 font-mono text-[13px] text-zinc-100">
        {codes.map((c, i) => (
          <li key={c} className="flex items-baseline gap-2">
            <span className="w-4 text-right text-[10px] text-zinc-600">{i + 1}</span>
            {c}
          </li>
        ))}
      </ol>
      <div className="flex gap-2">
        <Button
          size="sm"
          icon={copied ? <Check /> : <Copy />}
          className="flex-1"
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(() => setCopied(true));
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <Button size="sm" icon={<Download />} className="flex-1" onClick={download}>
          Download .txt
        </Button>
      </div>
    </div>
  );
}
