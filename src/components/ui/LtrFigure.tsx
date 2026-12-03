import type { ReactNode } from 'react';

/**
 * A figure that reads left to right in every language: an amount, a figure
 * with a unit, a percentage.
 *
 * Money stays German in Arabic too ("119,00 €", Latin digits), but inside a
 * right-to-left line the same text is drawn "€ 119,00". The digits form a
 * left-to-right run; the no-break space and the euro sign after them are
 * neutrals the paragraph's direction claims, so they land on the run's left
 * (UAX #9: an ET joins a number only when it touches it, W5, and the space in
 * between prevents that). Measured in the harness on 03.12.2026, panel r2.
 *
 * An isolate with its own left-to-right direction keeps the figure one island,
 * exactly as German writes it, and leaves the line around it alone. The fix
 * belongs here, at the render site: the formatter's output is the German
 * figure and must not change (src/components/ui/format.ts).
 */
export function LtrFigure({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <bdi dir="ltr" className={className}>
      {children}
    </bdi>
  );
}
