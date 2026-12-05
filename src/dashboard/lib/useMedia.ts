import { useEffect, useState } from 'react';

/** Whether a media query matches right now, kept up to date as the window changes. */
export function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const sync = () => setOn(m.matches);
    sync();
    m.addEventListener('change', sync);
    return () => m.removeEventListener('change', sync);
  }, [query]);
  return on;
}

/** Wide enough for the live rail to sit beside the page (Tailwind's xl). */
export const WIDE = '(min-width: 1280px)';
