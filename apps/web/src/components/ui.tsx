import { clsx } from 'clsx';
import { LoaderCircle } from 'lucide-react';
import { forwardRef, type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router';
import { hashColor, initials } from '../lib/format';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'subtle' | 'success';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';

const VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-accent-600 text-white hover:bg-accent-700 shadow-sm shadow-accent-600/15 border border-accent-500',
  secondary: 'bg-zinc-900 text-zinc-100 hover:bg-zinc-800 border border-zinc-700 shadow-xs',
  ghost: 'text-zinc-300 hover:bg-zinc-800/70 hover:text-zinc-100 border border-transparent',
  subtle: 'bg-zinc-900 text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 border border-zinc-800',
  danger: 'bg-rose-700 text-white hover:brightness-90 border border-rose-700 shadow-sm',
  success: 'bg-emerald-700 text-white hover:brightness-90 border border-emerald-700 shadow-sm',
};

const SIZES: Record<ButtonSize, string> = {
  xs: 'h-6 gap-1 rounded px-2 text-[11px]',
  sm: 'h-7 gap-1.5 rounded-md px-2.5 text-xs',
  md: 'h-8 gap-1.5 rounded-md px-3 text-[13px]',
  lg: 'h-10 gap-2 rounded-lg px-4 text-sm',
};

export function buttonClass(variant: ButtonVariant = 'secondary', size: ButtonSize = 'md', className?: string) {
  return clsx(
    'focus-ring inline-flex shrink-0 cursor-pointer items-center justify-center font-medium whitespace-nowrap transition-colors select-none disabled:pointer-events-none disabled:opacity-50 [&_svg]:shrink-0',
    VARIANTS[variant],
    SIZES[size],
    className,
  );
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', loading, icon, className, children, disabled, type = 'button', ...rest },
  ref,
) {
  const small = size === 'xs' || size === 'sm';
  return (
    <button ref={ref} type={type} className={buttonClass(variant, size, className)} disabled={disabled || loading} {...rest}>
      {loading ? (
        <LoaderCircle className={clsx(small ? 'size-3.5' : 'size-4', 'animate-spin')} />
      ) : icon ? (
        <span className={clsx('flex', small ? '[&_svg]:size-3.5' : '[&_svg]:size-4')}>{icon}</span>
      ) : null}
      {children}
    </button>
  );
});

export function ButtonLink({
  variant = 'secondary',
  size = 'md',
  icon,
  className,
  children,
  ...rest
}: LinkProps & { variant?: ButtonVariant; size?: ButtonSize; icon?: ReactNode }) {
  const small = size === 'xs' || size === 'sm';
  return (
    <Link className={buttonClass(variant, size, className)} {...rest}>
      {icon && <span className={clsx('flex', small ? '[&_svg]:size-3.5' : '[&_svg]:size-4')}>{icon}</span>}
      {children}
    </Link>
  );
}

export function IconButton({
  label,
  className,
  size = 'md',
  variant = 'ghost',
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; size?: 'sm' | 'md'; variant?: ButtonVariant }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={clsx(
        buttonClass(variant, size === 'sm' ? 'xs' : 'sm'),
        size === 'sm' ? 'size-6 px-0 [&_svg]:size-3.5' : 'size-8 px-0 [&_svg]:size-4',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

export function Card({ className, children, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={clsx('rounded-xl border border-zinc-800 bg-zinc-900 shadow-xs', className)} {...rest}>
      {children}
    </div>
  );
}

export function CardHeader({
  title,
  description,
  actions,
  icon,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <div className={clsx('flex flex-wrap items-start justify-between gap-x-3 gap-y-2 border-b border-zinc-800/70 px-4 py-3', className)}>
      <div className="flex min-w-0 flex-1 basis-40 items-start gap-2.5">
        {icon && <div className="mt-0.5 text-zinc-500 [&_svg]:size-4">{icon}</div>}
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
          {description && <p className="mt-0.5 text-xs text-zinc-500">{description}</p>}
        </div>
      </div>
      {actions && <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">{actions}</div>}
    </div>
  );
}

export function CardBody({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={clsx('p-4', className)}>{children}</div>;
}

export type BadgeTone = 'neutral' | 'accent' | 'emerald' | 'rose' | 'amber' | 'sky' | 'orange' | 'violet' | 'slate';

const BADGE_TONES: Record<BadgeTone, string> = {
  neutral: 'bg-zinc-800/80 text-zinc-300 ring-zinc-700/60',
  accent: 'bg-accent-500/15 text-accent-200 ring-accent-500/30',
  emerald: 'bg-emerald-500/12 text-emerald-300 ring-emerald-500/25',
  rose: 'bg-rose-500/12 text-rose-300 ring-rose-500/25',
  amber: 'bg-amber-500/12 text-amber-300 ring-amber-500/25',
  sky: 'bg-sky-500/12 text-sky-300 ring-sky-500/25',
  orange: 'bg-orange-500/12 text-orange-300 ring-orange-500/25',
  violet: 'bg-violet-500/12 text-violet-300 ring-violet-500/25',
  slate: 'bg-slate-500/12 text-slate-300 ring-slate-500/25',
};

export function Badge({
  tone = 'neutral',
  className,
  children,
  icon,
  title,
  wrap,
}: {
  tone?: BadgeTone;
  className?: string;
  children: ReactNode;
  icon?: ReactNode;
  title?: string;
  /** For texts that can be longer than a line. */
  wrap?: boolean;
}) {
  return (
    <span
      title={title}
      className={clsx(
        'inline-flex items-center gap-1 rounded-md px-1.5 text-[11px] font-medium ring-1 ring-inset [&_svg]:size-3',
        wrap ? 'min-h-5 py-0.5 leading-4 wrap-anywhere' : 'h-5 shrink-0 leading-none whitespace-nowrap',
        BADGE_TONES[tone],
        className,
      )}
    >
      {icon}
      {children}
    </span>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle className={clsx('size-4 animate-spin text-zinc-500', className)} />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-zinc-700 bg-zinc-800 px-1 font-mono text-[10px] text-zinc-400">
      {children}
    </kbd>
  );
}

export function Avatar({ name, size = 'md', className }: { name: string; size?: 'xs' | 'sm' | 'md' | 'lg'; className?: string }) {
  const sizes = { xs: 'size-5 text-[9px]', sm: 'size-6 text-[10px]', md: 'size-7 text-[11px]', lg: 'size-10 text-sm' };
  return (
    <span
      title={name}
      className={clsx('inline-flex shrink-0 items-center justify-center rounded-full font-semibold ring-1 ring-black/20', sizes[size], hashColor(name), className)}
    >
      {initials(name)}
    </span>
  );
}

export function Divider({ className }: { className?: string }) {
  return <div className={clsx('h-px bg-zinc-800/80', className)} />;
}

export function Muted({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={clsx('text-zinc-500', className)}>{children}</span>;
}

export function ExternalA({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={clsx('text-accent-300 hover:text-accent-200 hover:underline', className)}>
      {children}
    </a>
  );
}
