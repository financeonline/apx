'use client';

import { Fragment, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { PnlStatementView } from '@/modules/dashboard';

/**
 * The profit and loss as the report the owner uploads (ADR-194): one row per section — Turnover,
 * Cost of sales, Administrative costs, Finance costs, Taxation — with the months across the top.
 * Each section shows its totals and opens, with its button, to list every line under it. The
 * profit lines between the sections are always shown.
 *
 * The only state here is which sections are open; every figure arrives formatted from the server.
 */
export function StatementTable({ view }: { view: PnlStatementView }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const sections = view.rows.filter((r) => r.kind === 'section' && r.lines.length > 0).map((r) => r.key);
  const allOpen = sections.length > 0 && sections.every((k) => open.has(k));
  const toggle = (key: string) => setOpen((now) => {
    const next = new Set(now);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const num = 'whitespace-nowrap px-3 py-2 text-right tabular';
  const first = 'sticky left-0 z-10 min-w-56 px-4 py-2 text-left';

  return (
    <div className="flex flex-col gap-2">
      {sections.length > 0 ? (
        <div className="flex justify-end px-4 pt-3">
          <button
            type="button"
            className="rounded-md px-2 py-1 text-sm text-accent hover:bg-accent-soft"
            onClick={() => setOpen(allOpen ? new Set() : new Set(sections))}
          >
            {allOpen ? 'Close all sections' : 'Open all sections'}
          </button>
        </div>
      ) : null}
      <div className="relative w-full min-w-0 overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <caption className="sr-only">
            Profit and loss by month: each section with its total, opening to its lines.
          </caption>
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-[0.08em] text-ink-faint">
              <th scope="col" className={`${first} bg-surface font-medium`}>Account</th>
              {view.columns.map((c) => (
                <th key={c.id} scope="col" className={`${num} font-medium`}>{c.label}</th>
              ))}
              {view.showTotal ? <th scope="col" className={`${num} font-semibold text-ink`}>Total</th> : null}
            </tr>
          </thead>
          <tbody>
            {view.rows.map((row) => {
              if (row.kind === 'result') {
                return (
                  <tr key={row.key} className="border-y-2 border-line bg-surface-sunken font-semibold text-ink">
                    <th scope="row" className={`${first} bg-surface-sunken`}>{row.title}</th>
                    {row.amounts.map((a, i) => <td key={view.columns[i]?.id ?? i} className={num}>{a}</td>)}
                    {view.showTotal ? <td className={num}>{row.total}</td> : null}
                  </tr>
                );
              }
              const isOpen = open.has(row.key);
              const canOpen = row.lines.length > 0;
              return (
                <Fragment key={row.key}>
                  <tr className="border-b border-line font-medium text-ink">
                    <th scope="row" className={`${first} bg-surface`}>
                      {canOpen ? (
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          aria-controls={`section-${row.key}`}
                          onClick={() => toggle(row.key)}
                          className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md text-left hover:text-accent"
                        >
                          <ChevronRight
                            aria-hidden="true"
                            className={`size-4 shrink-0 transition-transform duration-150 ${isOpen ? 'rotate-90' : ''}`}
                          />
                          {row.title}
                          <span className="text-xs font-normal text-ink-faint">
                            {row.lines.length} {row.lines.length === 1 ? 'line' : 'lines'}
                          </span>
                        </button>
                      ) : (
                        <span className="pl-5">{row.title}</span>
                      )}
                    </th>
                    {row.amounts.map((a, i) => <td key={view.columns[i]?.id ?? i} className={num}>{a}</td>)}
                    {view.showTotal ? <td className={`${num} font-semibold`}>{row.total}</td> : null}
                  </tr>
                  {isOpen ? row.lines.map((line, n) => (
                    <tr
                      key={line.id}
                      id={n === 0 ? `section-${row.key}` : undefined}
                      className="border-b border-line/60 text-ink-muted"
                    >
                      <th scope="row" className={`${first} bg-surface pl-11 font-normal`}>{line.name}</th>
                      {line.amounts.map((a, i) => <td key={view.columns[i]?.id ?? i} className={num}>{a}</td>)}
                      {view.showTotal ? <td className={num}>{line.total}</td> : null}
                    </tr>
                  )) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
