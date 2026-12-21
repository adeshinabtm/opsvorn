import { useTheme } from './command/theme';

export function Logo({ className = 'size-7' }: { className?: string }) {
  return <img src="/opsvorn-mark.svg" alt="" width="120" height="120" className={className} />;
}

export function Wordmark({ className }: { className?: string }) {
  const theme = useTheme();
  return <img src={`/opsvorn-${theme}.svg`} width="529" height="120" className={className} alt="Opsvorn" />;
}
