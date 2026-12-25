import colors from 'tailwindcss/colors';
import plugin from 'tailwindcss/plugin';

// Compile both palettes into the render-blocking stylesheet. A public page (including
// an editor preview) must reset every inherited token, even on a light workspace.
const neutral = {
  50: ['#fffaf5', '#17161c'],
  100: ['#f5f4f7', '#201f28'],
  200: ['#e7e5ec', '#2f2d38'],
  300: ['#d6d4df', '#403e4a'],
  400: ['#bcb9c7', '#504e5a'],
  500: ['#aaa7b7', '#5b5967'],
  600: ['#9b98aa', '#636170'],
  700: ['#484654', '#c6c4ce'],
  800: ['#32313b', '#dcdbe3'],
  900: ['#1d1c24', '#ffffff'],
  950: ['#131218', '#f7f7f9'],
} as const;

const hues = ['red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald', 'teal', 'cyan', 'sky', 'blue', 'indigo', 'violet', 'purple', 'fuchsia', 'pink', 'rose'] as const;
const lightShades = { 50: '950', 100: '950', 200: '900', 300: '800', 400: '700', 800: '200', 900: '100', 950: '50' } as const;

export default plugin(({ addBase }) => {
  const dark: Record<string, string> = { colorScheme: 'dark', '--panel-shadow': '0 18px 60px #0004', '--ink-share': '100%', '--line-share': '100%' };
  const light: Record<string, string> = { colorScheme: 'light', '--panel-shadow': '0 16px 54px #29223812', '--ink-share': '55%', '--line-share': '72%' };
  for (const name of ['zinc', 'slate', 'gray', 'neutral', 'stone']) {
    for (const [shade, pair] of Object.entries(neutral)) {
      const key = `--color-${name}-${shade}`;
      dark[key] = pair[0];
      light[key] = pair[1];
    }
  }
  for (const name of hues) {
    const palette: Record<string, string> = colors[name];
    for (const [shade, to] of Object.entries(lightShades)) {
      const key = `--color-${name}-${shade}`;
      dark[key] = palette[shade];
      light[key] = palette[to];
    }
  }
  addBase({
    ':root, .sp-scope, .vs-share': dark,
    'html[data-theme="light"], .sp-scope[data-sp-theme="light"], .vs-share[data-share-theme="light"]': light,
    '@media (prefers-color-scheme: light)': { '.sp-scope[data-sp-theme="auto"]': light },
  });
});
