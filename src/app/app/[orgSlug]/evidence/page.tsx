import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { buildBundleForMetric, currentSnapshotId } from '@/modules/evidence';
import {
  evidenceHref, formatFigure, labelFor, loadDimensioned, loadMetricSeries, loadPeriodScope, parseDateRange,
  type SnapshotRow,
} from '@/modules/dashboard';
import { isMetricKey, metricDefinition } from '@/modules/financial-engine';
import { Card, CardBody, PageHeader } from '@/components/ui/surfaces';
import { TableWrap, THead, TBody, TR, TD } from '@/components/ui/table';
import { getAccessContext } from '@/modules/tenancy';
import { requirePermission } from '@/app/_lib/authz';

export const dynamic = 'force-dynamic';

/**
 * The "Why?" link every figure carries (`UX_ARCHITECTURE.md` §4, EVIDENCE_MODEL.md §6).
 *
 * A card is rendered from `metric_current`, so its link says which METRIC and which MONTH, never a
 * snapshot id: a link with an id in it would go stale the next time the figures were recalculated,
 * and "Why?" would open last month's answer. This resolves the pointer at the moment the link is
 * followed, materialises the bundle if nobody has opened that figure before, and redirects to the
 * bundle's own deep-linkable page — so what lands in history and in a shared link is the immutable
 * bundle, which is the thing that must never change.
 */
export default async function EvidenceEntryPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgSlug: string }>;
  searchParams: Promise<{
    metric?: string; period?: string; dim?: string; dimension?: string; key?: string; snapshot?: string;
    from?: string; to?: string;
  }>;
}) {
  const { orgSlug } = await params;
  const { metric, period, dim, dimension, key, snapshot, from, to } = await searchParams;

  const ctx = await getAccessContext(orgSlug);
  requirePermission(ctx, 'financials.view');
  /*
   * `?snapshot=` is how the drawer descends into a component (§6 level 2, "a link to its own
   * snapshot"). It names an id because a component IS one specific figure — the one this
   * calculation used — and resolving it through the current pointer would open a different figure
   * from the one being explained.
   */
  if (snapshot) {
    redirect(`/app/${orgSlug}/evidence/${await buildBundleForMetric(ctx, snapshot)}`);
  }

  if (!metric || !period) notFound();

  // A figure on a from–to range page (owner, 2026-12-10) is several months rolled up: its "Why?" is
  // those months, each with its own working one click further.
  const range = parseDateRange(from, to);
  if (range) {
    const scope = await loadPeriodScope(ctx.db, ctx.orgId!, period, ctx.requestId, range);
    if (scope?.range) {
      const dimensionType = dim ?? (dimension ? 'counterparty' : undefined);
      return (
        <RangeEvidence
          orgSlug={orgSlug} metric={metric} label={scope.period.label} months={scope.range.months}
          rows={dimensionType
            ? (await loadDimensioned(ctx.db, ctx.orgId!, metric, scope.range.months.map((m) => m.id), ctx.requestId))
              .filter((r) => r.dimensionType === dimensionType
                && (dimension ? r.dimensionId === dimension : true) && (key ? r.dimensionKey === key : true))
            : await loadMetricSeries(ctx.db, ctx.orgId!, [metric], scope.range.months.map((m) => m.id), ctx.requestId)}
        />
      );
    }
  }

  // A figure broken down by account, customer or standard category names its row (`dim` with the
  // row's id or, for a category, its key — `evidenceHref`). A bare `?dimension=` is a customer, the
  // form older links used.
  const dimensionType = dim ?? (dimension ? 'counterparty' : undefined);
  const snapshotId = await currentSnapshotId(ctx, {
    metricKey: metric,
    periodId: period,
    ...(dimensionType ? { dimensionType, dimensionId: dimension ?? null, dimensionKey: key ?? null } : {}),
  });
  // No snapshot for that metric and month is NOT FOUND, not an empty drawer: there is no evidence
  // because there is no figure, and an empty panel would suggest the evidence had been lost.
  if (snapshotId === null) notFound();

  redirect(`/app/${orgSlug}/evidence/${await buildBundleForMetric(ctx, snapshotId)}`);
}

const HOW: Readonly<Record<string, string>> = {
  sum: 'For the range, the months are added up. If any month is unknown, the total is unknown too.',
  last: 'This is a position at a point in time, so the range shows it as at the last month.',
  recompute: 'This is worked out from other figures, so for the range it is worked out again from their totals.',
};

function RangeEvidence({ orgSlug, metric, label, months, rows }: {
  orgSlug: string; metric: string; label: string;
  months: readonly { id: string; label: string }[]; rows: readonly SnapshotRow[];
}) {
  const byMonth = new Map(rows.map((r) => [r.periodId, r]));
  const how = isMetricKey(metric) ? HOW[metricDefinition(metric).aggregation] : undefined;
  return (
    <>
      <PageHeader
        eyebrow="Why?"
        title={`${labelFor(metric).plain} — ${label}`}
        description={`This figure covers ${months.length} month${months.length === 1 ? '' : 's'}. ${how ?? ''} Open a month to see how its figure was worked out.`}
      />
      <Card>
        <CardBody className="px-0 py-0">
          <TableWrap>
            <caption className="sr-only">{labelFor(metric).plain}, month by month, {label}</caption>
            <THead columns={['Month', 'Figure', '']} />
            <TBody>
              {months.map((m) => {
                const row = byMonth.get(m.id);
                return (
                  <TR key={m.id}>
                    <TD>{m.label}</TD>
                    <TD>{row ? formatFigure(row) : '—'}</TD>
                    <TD>
                      {row ? (
                        <Link className="text-accent underline underline-offset-2" href={evidenceHref(orgSlug, row, m.id)}>
                          How {m.label} was worked out
                        </Link>
                      ) : 'No figure for this month'}
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </TableWrap>
        </CardBody>
      </Card>
    </>
  );
}
