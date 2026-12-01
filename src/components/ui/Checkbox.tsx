import { forwardRef, useId, type InputHTMLAttributes, type ReactNode } from 'react';
import * as LabelPrimitive from '@radix-ui/react-label';
import { cn } from './cn';

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  /** The words beside the box. A real `<label htmlFor>`, so a press on them ticks it. */
  label: ReactNode;
  /** One line under the label, read out with the box (`aria-describedby`). */
  hint?: ReactNode;
}

/**
 * A checkbox with its label beside it and an optional hint below.
 *
 * The browser's own control, tinted with the brand (`accent-brand`), as the
 * Rollen matrix and the Abrechnung schedule already draw theirs: it is
 * keyboard-operable, form-aware and read correctly without any script. The
 * label is the touch target — at least 36 px tall, 44 px on a coarse pointer —
 * so the small box itself does not have to be hit. Sides are logical, so the
 * box sits at the start in Arabic too.
 */
export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(
  ({ label, hint, id, className, ...props }, ref) => {
    const generatedId = useId();
    const controlId = id ?? `checkbox${generatedId.replace(/:/g, '')}`;
    const hintId = hint ? `${controlId}-hint` : undefined;

    return (
      <div className={cn('grid content-start gap-0.5 font-ui', className)}>
        <div className="flex items-center gap-2.5">
          <input
            ref={ref}
            id={controlId}
            type="checkbox"
            aria-describedby={hintId}
            className="size-4 shrink-0 cursor-pointer accent-brand disabled:cursor-not-allowed [@media(pointer:coarse)]:size-5"
            {...props}
          />
          <LabelPrimitive.Root
            htmlFor={controlId}
            className="flex min-h-9 flex-1 cursor-pointer items-center text-sm text-fg [@media(pointer:coarse)]:min-h-11"
          >
            {label}
          </LabelPrimitive.Root>
        </div>
        {hint ? (
          <p id={hintId} className="ps-[26px] text-[12.5px] text-fg-subtle [@media(pointer:coarse)]:ps-[30px]">
            {hint}
          </p>
        ) : null}
      </div>
    );
  },
);
Checkbox.displayName = 'Checkbox';
