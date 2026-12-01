import { useEffect, type ReactNode } from 'react';
import { Route } from 'react-router-dom';
import MonthlyPlanEntryPage from '../../src/pages/MonthlyPlanEntryPage';
import LandingPage from '../../src/pages/LandingPage';
import { supabase } from '../../src/lib/supabase';

/**
 * Arrows in Arabic (owner, 01.12.2026: "fix ALL the arrows"). The two back
 * links of /monatsplan's generator and the landing page's mock alert, which no
 * other batch registers. Harness-only.
 */

const SCREENS: Record<string, string> = {
  'arrows-sim-back': '/monatsplan?art=simuliert',
  'arrows-sim-fahrtenbuch': '/monatsplan?art=simuliert&from=fahrtenbuch',
  'arrows-landing': '/landing',
};

const requested = new URLSearchParams(window.location.search).get('screen') ?? '';

/** The landing page issues no query, and capture.mjs's settle() waits for one answered. */
function WithOneRead({ children }: { children: ReactNode }) {
  useEffect(() => { void supabase.from('cars').select('id').then(() => undefined); }, []);
  return <>{children}</>;
}

/** Inside the AppLayout route of main.tsx, as App.tsx registers /monatsplan. */
export const RTL_ARROWS_APP_ROUTES = <Route path="monatsplan" element={<MonthlyPlanEntryPage />} />;

/** Outside every shell, as App.tsx renders the signed-out landing page. */
export const RTL_ARROWS_PUBLIC_ROUTES = (
  <Route path="/landing" element={<WithOneRead><LandingPage /></WithOneRead>} />
);

/** Where the memory router starts on this batch's screens, or undefined on another's. */
export function rtlArrowsInitialEntry(): string | undefined {
  return SCREENS[requested];
}
