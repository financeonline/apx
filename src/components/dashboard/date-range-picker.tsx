'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * From and To: two calendars, each choosing a year, month and day (owner, 2026-12-10: "a calendar
 * where I can choose the year, month and date, from where to where — everywhere").
 *
 * The range lives in the URL (`?from=&to=`), like the month (ADR-030): a refresh, a bookmark or a
 * link sent to a colleague opens on the same days. Changing a date applies the range once both are set;
 * Clear goes back to the default month. Other query parameters (an account, a filter)
 * are kept; `period` and `page` are dropped, because the range replaces the month and a page number
 * belongs to the old list.
 */
export function DateRangePicker({
  from, to, min, max, showClear,
}: {
  from: string | null;
  to: string | null;
  /** Offer Clear (back to the default month). By default, whenever both dates are set. */
  showClear?: boolean;
  /** The first day of the earliest month with figures, and the last day of the latest. */
  min?: string;
  max?: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [draft, setDraft] = useState({ from: from ?? '', to: to ?? '' });

  const go = (next: { from: string; to: string } | null) => {
    const query = new URLSearchParams(window.location.search);
    query.delete('period');
    query.delete('page');
    if (next) {
      const [a, b] = next.from <= next.to ? [next.from, next.to] : [next.to, next.from];
      query.set('from', a);
      query.set('to', b);
    } else {
      query.delete('from');
      query.delete('to');
    }
    const search = query.toString();
    startTransition(() => router.push(`${window.location.pathname}${search ? `?${search}` : ''}`, { scroll: false }));
  };

  const change = (part: 'from' | 'to', value: string) => {
    const next = { ...draft, [part]: value };
    setDraft(next);
    if (ISO_DATE.test(next.from) && ISO_DATE.test(next.to)) go(next);
  };

  const field = 'rounded-md border border-line bg-surface px-2 py-1 text-sm text-ink tabular focus:outline-none focus:ring-2 focus:ring-accent';
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-ink-muted" role="group" aria-label="Date range" aria-busy={pending}>
      <label htmlFor="range-from">From</label>
      <input
        id="range-from" type="date" className={field}
        value={draft.from} min={min} max={draft.to || max}
        onChange={(e) => change('from', e.target.value)}
      />
      <label htmlFor="range-to">To</label>
      <input
        id="range-to" type="date" className={field}
        value={draft.to} min={draft.from || min} max={max}
        onChange={(e) => change('to', e.target.value)}
      />
      {(showClear ?? Boolean(from && to)) ? (
        <button
          type="button"
          className="rounded-md px-2 py-1 text-sm text-accent hover:bg-accent-soft"
          onClick={() => { setDraft({ from: '', to: '' }); go(null); }}
        >
          Clear
        </button>
      ) : null}
    </div>
  );
}
