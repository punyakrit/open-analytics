/** @type {import('tailwindcss').Config} */
import plugin from 'tailwindcss/plugin';

/*
 * Two themes from one set of names. Every colour the components use is a CSS variable, set here for the
 * light theme on :root and for the dark theme under [data-theme="dark"] (public/theme.js picks one before
 * the page draws, from the saved choice or the system setting). `stone-50…800` always run from the
 * quietest fill to the strongest text, so a class like `text-stone-500` means "secondary text" in both.
 *
 * Data colours: blue for visitors, gold for revenue, green for people online right now. The visitors/revenue
 * pair is checked for colour-blind separation and contrast in both themes.
 *
 * `night*` is the live rail on the right of the dashboard: it is the night side of the page in both themes.
 */
const LIGHT = {
  paper: '#eef0f4', // page
  surface: '#ffffff', // panels, inputs, menus
  ink: '#0d1324', // main text
  visitors: '#3355f0',
  revenue: '#cf8210',
  visitorsSoft: '#e5eafe',
  revenueSoft: '#fbedd5',
  live: '#0c9b6c',
  night: '#0d1324',
  nightSoft: '#161e35',
  nightLine: '#252e4a',
  nightInk: '#eef1f8',
  nightMuted: '#8c95ad',
  nightLive: '#3ddba6',
  'stone-50': '#f5f6f9',
  'stone-100': '#eceef3',
  'stone-200': '#e0e3ea',
  'stone-300': '#cbd0da',
  'stone-400': '#959cab',
  'stone-500': '#636b7c',
  'stone-600': '#454d5e',
  'stone-700': '#2f3647',
  'stone-800': '#1c2233',
  'stone-900': '#121829',
  'stone-950': '#0a0f1c',
  'amber-50': '#fffbeb',
  'amber-100': '#fef3c7',
  'amber-200': '#fde68a',
  'amber-700': '#b45309',
  'amber-800': '#92400e',
  'amber-900': '#78350f',
  'emerald-50': '#ebfaf3',
  'emerald-100': '#d1f5e5',
  'emerald-200': '#a7ebcf',
  'emerald-600': '#078a5f',
  'emerald-800': '#065f46',
  'emerald-900': '#064e3b',
  'green-50': '#f0fdf4',
  'green-100': '#dcfce7',
  'red-50': '#fef2f2',
  'red-100': '#fee2e2',
  'red-200': '#fecaca',
  'red-500': '#e5484d',
  'red-600': '#d13438',
  'violet-50': '#f5f3ff',
  'violet-200': '#ddd6fe',
  'violet-700': '#6d28d9',
  'sky-50': '#f0f9ff',
};

const DARK = {
  paper: '#0a0f1d',
  surface: '#111829',
  ink: '#e7ebf4',
  visitors: '#7f93fa',
  revenue: '#cf8f2a',
  visitorsSoft: '#1b2550',
  revenueSoft: '#33270f',
  live: '#3ddba6',
  night: '#060a14',
  nightSoft: '#0f1526',
  nightLine: '#1d2640',
  nightInk: '#e7ebf4',
  nightMuted: '#838ca5',
  nightLive: '#3ddba6',
  'stone-50': '#151d30',
  'stone-100': '#1a2337',
  'stone-200': '#232d44',
  'stone-300': '#323d57',
  'stone-400': '#66718a',
  'stone-500': '#8f99ae',
  'stone-600': '#b0b8c9',
  'stone-700': '#ccd2de',
  'stone-800': '#e0e5ee',
  'stone-900': '#070b15',
  'stone-950': '#04070e',
  'amber-50': '#2a2210',
  'amber-100': '#3a2e12',
  'amber-200': '#5a4614',
  'amber-700': '#fbbf24',
  'amber-800': '#fcd34d',
  'amber-900': '#fde68a',
  'emerald-50': '#0d2620',
  'emerald-100': '#11352b',
  'emerald-200': '#1c4d3d',
  'emerald-600': '#3ddba6',
  'emerald-800': '#6ee7b7',
  'emerald-900': '#a7f3d0',
  'green-50': '#0f2818',
  'green-100': '#123520',
  'red-50': '#2c1418',
  'red-100': '#3b171c',
  'red-200': '#5c2429',
  'red-500': '#f2777a',
  'red-600': '#f2777a',
  'violet-50': '#1f1830',
  'violet-200': '#4c3b7a',
  'violet-700': '#c4b5fd',
  'sky-50': '#0f2230',
};

const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(' ');
const vars = (palette) => Object.fromEntries(Object.entries(palette).map(([k, v]) => [`--${k}`, channels(v)]));
const color = (name) => `rgb(var(--${name}) / <alpha-value>)`;

// { stone: { 50: 'rgb(var(--stone-50) / …)', … }, ink: '…', … }
const colors = {};
for (const name of Object.keys(LIGHT)) {
  const [family, shade] = name.split('-');
  if (shade) (colors[family] ??= {})[shade] = color(name);
  else colors[family] = color(name);
}

export default {
  content: ['./src/dashboard/**/*.{ts,tsx,html}'],
  theme: {
    extend: {
      // Archivo: a grotesque drawn for data-heavy pages, with true tabular figures and a width axis. Numbers are
      // set a little narrow (.figure), the site name a little wide (.wordmark); everything else is normal width.
      fontFamily: { sans: ['Archivo', 'ui-sans-serif', 'system-ui', 'sans-serif'] },
      colors,
      boxShadow: {
        card: '0 1px 0 rgb(var(--stone-200) / 0.6)',
        pop: '0 16px 48px -16px rgb(5 10 30 / 0.35), 0 0 0 1px rgb(var(--stone-200))',
        rail: '-24px 0 48px -32px rgb(5 10 30 / 0.45)',
      },
    },
  },
  plugins: [
    plugin(({ addBase }) => {
      addBase({
        ':root': { ...vars(LIGHT), colorScheme: 'light' },
        // No saved choice yet and the script didn't run: follow the system.
        '@media (prefers-color-scheme: dark)': { ':root:not([data-theme="light"])': { ...vars(DARK), colorScheme: 'dark' } },
        ':root[data-theme="dark"]': { ...vars(DARK), colorScheme: 'dark' },
      });
    }),
  ],
};
