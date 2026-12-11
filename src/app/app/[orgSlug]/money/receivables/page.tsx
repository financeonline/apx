import { getAccessContext } from '@/modules/tenancy';
import { loadLedgerBook, loadPeriodScope, parseDateRange } from '@/modules/dashboard';
import { LedgerBookPage, LedgerBookEmpty } from '../_components/ledger-book';
import { requirePermission } from '@/app/_lib/authz';

export const dynamic = 'force-dynamic';

const TITLE = 'Owed to you';

/** ROUTE_ARCHITECTURE.md §4: aging, overdue and days for one month, with the invoices behind them. */
export default async function ReceivablesPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgSlug: string }>;
  searchParams: Promise<{ period?: string; from?: string; to?: string }>;
}) {
  const { orgSlug } = await params;
  const { period, from, to } = await searchParams;
  const ctx = await getAccessContext(orgSlug);
  requirePermission(ctx, 'financials.view');

  const scope = await loadPeriodScope(ctx.db, ctx.orgId!, period ?? null, ctx.requestId, parseDateRange(from, to));
  if (!scope) return <LedgerBookEmpty orgSlug={orgSlug} title={TITLE} />;

  const view = await loadLedgerBook(
    ctx.db, ctx.orgId!, orgSlug, scope, 'receivables',
    // Aging is measured against today, injected rather than read from an ambient clock (ADR-030.5).
    ctx.now().toISOString().slice(0, 10),
    ctx.requestId,
  );

  return (
    <LedgerBookPage
      orgSlug={orgSlug}
      title={TITLE}
      description="Who still owes you money, and how much of it is late? Chasing the oldest invoices first brings cash in soonest."
      route="receivables"
      view={view}
    />
  );
}
