import type { PeriodOptionInput } from './presentation';
import { DateRangePicker } from './date-range-picker';

/**
 * The days a period-scoped page is showing (UX_ARCHITECTURE.md §5, ADR-030, ADR-192).
 *
 * A From–To calendar (owner, 2026-12-10) picks any days; the page then shows the months they
 * cover rolled up (`modules/dashboard/domain/range.ts`). The row of month buttons beside it was
 * removed (owner, 2026-12-11): the calendar alone chooses. With no range in the URL the page shows
 * the latest complete month, and the calendar opens on that month's first and last day.
 *
 * Only days inside the months that carry data can be chosen (§5), so the picker never leads to an
 * empty page.
 */
export function PeriodPicker({
  periods,
  value,
  range = null,
}: {
  /** Months with accepted data, newest first. */
  periods: readonly PeriodOptionInput[];
  value: string | null;
  /** Kept so callers need not change; the month buttons it linked are gone. */
  hrefFor?: (periodId: string) => string;
  label?: string;
  /** The from–to range the page is showing, if any (`?from=&to=`). */
  range?: { readonly from: string; readonly to: string } | null;
}) {
  const starts = periods.map((p) => p.periodStart).filter((d): d is string => typeof d === 'string').sort();
  const ends = periods.map((p) => p.periodEnd).filter((d): d is string => typeof d === 'string').sort();

  if (periods.length === 0) {
    return <p className="text-sm text-ink-faint">No months with data yet.</p>;
  }

  const shown = periods.find((p) => p.id === value);
  const from = range?.from ?? shown?.periodStart ?? null;
  const to = range?.to ?? shown?.periodEnd ?? null;

  return (
    <DateRangePicker
      key={`${from}:${to}`}
      from={from}
      to={to}
      min={starts[0]}
      max={ends[ends.length - 1]}
      showClear={range !== null}
    />
  );
}
