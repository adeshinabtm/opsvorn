import '../index.css';
import { startReplay } from './replay';

const root = document.getElementById('root')!;
const say = (html: string) => {
  root.innerHTML = `<div class="grid min-h-dvh place-items-center p-6 text-center text-sm text-zinc-400">${html}</div>`;
};

say('Opening the demo…');
startReplay().then(
  () => import('../main'),
  (error: unknown) => {
    console.error(error);
    say(
      '<p class="max-w-sm">The demo could not be opened. Reload the page to try again, or <a class="text-emerald-400 underline" href="/install">install Opsvorn</a> to see it with your own data.</p>',
    );
  },
);
