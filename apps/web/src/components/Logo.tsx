import { useTheme } from './command/theme';

const asset = (name: string) => `${import.meta.env?.BASE_URL ?? '/'}${name}`;

export function Logo({ className = 'size-7' }: { className?: string }) {
  return <img src={asset('opsvorn-mark.svg')} alt="" width="120" height="120" className={className} />;
}

export function Wordmark({ className }: { className?: string }) {
  const theme = useTheme();
  return <img src={asset(`opsvorn-${theme}.svg`)} width="529" height="120" className={className} alt="Opsvorn" />;
}
