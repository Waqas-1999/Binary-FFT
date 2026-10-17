"use client";

import { useId, type ReactNode } from "react";
import { cx } from "@repo/utils";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  /** Accessible name when it should differ from the visible label, e.g. "5 minutes" for "5m". */
  ariaLabel?: string;
  disabled?: boolean;
}

/**
 * Single choice from a few options, as connected segments. Native radios, so arrow keys, a single tab
 * stop and form semantics come for free. Scrolls horizontally when the options don't fit.
 */
export function SegmentedControl<T extends string>({
  label,
  hideLabel = false,
  options,
  value,
  onValueChange,
  fullWidth = false,
  className,
}: {
  /** The group's visible (or screen-reader-only) legend. */
  label: string;
  hideLabel?: boolean;
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onValueChange: (value: T) => void;
  /** Stretch segments to fill the width instead of sizing to content. */
  fullWidth?: boolean;
  className?: string;
}) {
  const name = useId();

  return (
    <fieldset className={cx("min-w-0", className)}>
      <legend className={cx(hideLabel ? "sr-only" : "mb-2 text-body-small font-medium text-text-secondary")}>
        {label}
      </legend>
      <div
        className={cx(
          "flex gap-1 overflow-x-auto rounded-md border border-border bg-surface-muted p-1 [scrollbar-width:none]",
          fullWidth && "*:flex-1",
        )}
      >
        {options.map((option) => (
          <label
            key={option.value}
            className={cx(
              // Relative keeps the visually hidden radio inside its option, so a scrolling strip clips it
              // instead of it widening the page.
              "transition-control relative flex min-h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-sm px-3 text-body-small font-medium whitespace-nowrap text-text-secondary tabular-nums",
              "hover:text-text-primary has-checked:bg-surface-elevated has-checked:font-semibold has-checked:text-text-primary has-checked:shadow-raised",
              "has-focus-visible:outline-2 has-focus-visible:outline-brand has-disabled:cursor-not-allowed has-disabled:opacity-50",
            )}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={option.value === value}
              disabled={option.disabled}
              aria-label={option.ariaLabel}
              onChange={() => onValueChange(option.value)}
              className="sr-only"
            />
            {option.icon && (
              <span aria-hidden="true" className="inline-flex [&>svg]:size-4">
                {option.icon}
              </span>
            )}
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
