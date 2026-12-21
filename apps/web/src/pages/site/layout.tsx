import type { ReactNode } from 'react';

export const wrap = 'mx-auto w-full max-w-7xl px-5 sm:px-8 lg:px-12';
export const eyebrow = 'font-mono text-xs font-semibold tracking-[0.12em] text-accent-300 uppercase';
export const primary = 'focus-ring inline-flex min-h-12 items-center justify-center gap-3 rounded-lg bg-accent-600 px-5 py-3 text-[15px] font-semibold text-white shadow-sm transition-colors hover:bg-accent-700 disabled:opacity-60';
export const textLink = 'focus-ring inline-flex items-center gap-2 rounded text-sm font-semibold text-accent-300 hover:underline';
export const card = 'group flex flex-col rounded-2xl border border-zinc-800 bg-zinc-900 p-6 transition-colors hover:border-accent-400/60 sm:p-8';
export const input = 'h-12 w-full rounded-lg border border-zinc-600 bg-zinc-900 px-4 text-base text-zinc-100 placeholder:text-zinc-500 focus:outline-2 focus:outline-accent-400';

export function Intro({ label, title, children }: { label: string; title: string; children: ReactNode }) {
  return (
    <div className="mb-10 max-w-3xl">
      <p className={eyebrow}>{label}</p>
      <h1 className="mt-4 text-[2rem] leading-[1.1] font-bold tracking-[-0.04em] text-balance wrap-anywhere sm:text-5xl lg:text-6xl">{title}</h1>
      <div className="mt-5 max-w-2xl text-lg leading-relaxed text-zinc-300">{children}</div>
    </div>
  );
}
