import type { DashboardParams } from '@/modules/departments';

/** The dashboard's URL state (`?dept=&months=&view=&from=&to=`), with one part changed. */
export function dashHref(homePath: string, params: DashboardParams, patch: Partial<DashboardParams>): string {
  const next = { ...params, ...patch };
  const query = new URLSearchParams({ dept: next.dept, months: String(next.months), view: next.view });
  if (next.from && next.to) { query.set('from', next.from); query.set('to', next.to); }
  return `${homePath}?${query.toString()}`;
}
