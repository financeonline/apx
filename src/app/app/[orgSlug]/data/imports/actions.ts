'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { getAccessContext } from '@/modules/tenancy';
import { callApi, enqueueServerJob } from '@/core/db';
import { parseMoney } from '@/core/money';
import { loadPageConfirmationFacts, setStatementBalancesAndRevalidate } from '@/modules/imports';
import { assertCan } from '@/core/permissions';
import { ValidationError } from '@/core/errors';
import {
  attestReportCompleteness, CheckedInvoiceInput, commitImportBatch, decideImportRows, recordBatchConfirmation,
  rejectImportBatch, rollbackImportBatch, startImport,
} from '@/modules/imports';
import type { ImportType } from '@/modules/imports';
import { fail, done, text } from '@/app/_lib/server-action';
import type { ActionResult } from '@/components/action-result';
import { backgroundWorkerAvailable, startJobWorkerNow } from '@/app/_lib/start-job-worker';

/**
 * The import wizard's writes (IMPORT_ENGINE.md §2–§12).
 *
 * Each is a thin call over a service that is itself thin over a SECURITY DEFINER function. The
 * permission is asserted here so the page can fail early with a sentence, and again in SQL so a
 * forged request achieves nothing (ADR-026).
 */

export async function startImportAction(
  _previous: ActionResult | null,
  form: FormData,
): Promise<ActionResult> {
  const orgSlug = text(form, 'org_slug');
  let requestId: string | undefined;
  let batchId: string | null = null;

  try {
    const ctx = await getAccessContext(orgSlug);
    requestId = ctx.requestId;
    assertCan(ctx, 'imports.create');

    const file = form.get('file');
    if (!(file instanceof File) || file.size === 0) {
      return fail(new Error('Choose a file to import.'), { requestId, action: 'imports.start' });
    }

    const bankAccount = form.get('bank_account_id');

    // ADR-175: one invoice read on the upload page, its fields checked by the reviewer.
    let checkedInvoice: CheckedInvoiceInput | undefined;
    if (form.get('invoice_read') === '1') {
      const parsed = CheckedInvoiceInput.safeParse({
        invoiceNumber: text(form, 'invoice_number'),
        counterparty: text(form, 'invoice_counterparty'),
        issueDate: text(form, 'invoice_issue_date'),
        dueDate: text(form, 'invoice_due_date'),
        subtotal: text(form, 'invoice_subtotal'),
        taxAmount: text(form, 'invoice_tax'),
        total: text(form, 'invoice_total'),
        currency: text(form, 'invoice_currency'),
        description: text(form, 'invoice_description'),
        checked: form.get('invoice_checked') === 'on',
      });
      if (!parsed.success) {
        throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the invoice fields.');
      }
      checkedInvoice = parsed.data;
    }

    const result = await startImport({
      organizationId: ctx.orgId!,
      userId: ctx.userId,
      requestId: ctx.requestId,
      db: ctx.db,
      file,
      importType: text(form, 'import_type') as ImportType,
      periodStart: text(form, 'period_start'),
      periodEnd: text(form, 'period_end'),
      bankAccountId: typeof bankAccount === 'string' && bankAccount !== '' ? bankAccount : null,
      ...(checkedInvoice === undefined ? {} : { checkedInvoice }),
    });

    batchId = result.batchId;
    // ADR-191: the AI cross-check was queued with the upload; start the worker now rather than at
    // the next five-minute tick, so the reviewer sees the result while still on the review page.
    if (result.parseFailure === undefined && backgroundWorkerAvailable()) await startJobWorkerNow(ctx.requestId);
  } catch (error) {
    return fail(error, { requestId, action: 'imports.start' });
  }

  // Outside the try: `redirect` works by throwing, and catching it would turn a successful import
  // into an error message.
  revalidatePath(`/app/${orgSlug}/data/imports`);
  redirect(`/app/${orgSlug}/data/imports/${batchId}`);
}

export async function decideRowsAction(
  _previous: ActionResult | null,
  form: FormData,
): Promise<ActionResult> {
  const orgSlug = text(form, 'org_slug');
  let requestId: string | undefined;
  try {
    const ctx = await getAccessContext(orgSlug);
    requestId = ctx.requestId;
    assertCan(ctx, 'imports.review');

    const batchId = text(form, 'batch_id');
    const decision = text(form, 'decision');
    const rowIds = form.getAll('row_id').map(String).filter((id) => id !== '');
    const reason = String(form.get('reason') ?? '');

    if (rowIds.length === 0) {
      return fail(new Error('Choose at least one row.'), { requestId, action: 'imports.decide' });
    }

    await decideImportRows(ctx.db, {
      batchId,
      decisions: rowIds.map((rowId) => ({ rowId, decision, reason: reason === '' ? null : reason })),
    }, requestId);

    revalidatePath(`/app/${orgSlug}/data/imports/${batchId}`);
    return done(
      decision === 'keep'
        ? `${rowIds.length} row${rowIds.length === 1 ? '' : 's'} will be imported.`
        : `${rowIds.length} row${rowIds.length === 1 ? '' : 's'} will be skipped.`,
    );
  } catch (error) {
    return fail(error, { requestId, action: 'imports.decide' });
  }
}

export async function confirmBatchAction(
  _previous: ActionResult | null,
  form: FormData,
): Promise<ActionResult> {
  const orgSlug = text(form, 'org_slug');
  let requestId: string | undefined;
  try {
    const ctx = await getAccessContext(orgSlug);
    requestId = ctx.requestId;
    assertCan(ctx, 'imports.review');

    const batchId = text(form, 'batch_id');

    /*
     * A confirmation is not always a yes.
     *
     * `IMP-RANGE-015` SETS the declared export range rather than merely acknowledging it (ADR-047.6),
     * and the trial-balance codes set the basis and the sign — the engine reads those columns, so
     * they have to come from a human decision. Every field the form sends as `value_*` becomes part
     * of the confirmation's value, so a new code needs a field on the page and nothing here.
     */
    const value: Record<string, unknown> = {};
    for (const [key, entry] of form.entries()) {
      if (key.startsWith('value_')) value[key.slice(6)] = String(entry);
    }
    if (Object.keys(value).length === 0) value.answer = 'yes';

    await recordBatchConfirmation(ctx.db, batchId, text(form, 'code'), value, requestId);

    revalidatePath(`/app/${orgSlug}/data/imports/${batchId}`);
    return done('Noted.');
  } catch (error) {
    return fail(error, { requestId, action: 'imports.confirm' });
  }
}

/**
 * More rows than this commit on the job queue, not in the request (ADR-190). It matches the point
 * where the commit stops fitting one transaction (`LIMITS.largeRows`): past it the commit is several
 * transactions, each a round trip from the functions (US East) to the data (London), and on the live
 * site a 526-row P&L ran past the 60-second limit of a request and was cut off between chunks.
 */
const QUEUED_COMMIT_ROWS = 400;

export async function commitBatchAction(
  _previous: ActionResult | null,
  form: FormData,
): Promise<ActionResult> {
  const orgSlug = text(form, 'org_slug');
  let requestId: string | undefined;
  let landing: string;
  try {
    const ctx = await getAccessContext(orgSlug);
    requestId = ctx.requestId;
    // RBAC §2.1: `imports.review` covers "map, resolve issues, commit, roll back".
    assertCan(ctx, 'imports.review');

    const batchId = text(form, 'batch_id');
    // Only chooses where the commit runs; both ways check the same permission and the same batch.
    const rows = Number.parseInt(form.get('valid_rows')?.toString() ?? '', 10);
    const resume = form.get('resume')?.toString() === '1';

    // Only Netlify has the background worker; elsewhere (local development, tests) nothing would
    // drain the queue, so the commit runs in the request as before.
    const queued = backgroundWorkerAvailable() && (resume || (Number.isFinite(rows) && rows > QUEUED_COMMIT_ROWS));
    if (queued) {
      // The `import.commit_large` job runs the same commit in the background worker (fifteen
      // minutes), and it finishes a commit that was cut off part-way from where it stopped.
      await enqueueServerJob({ userId: ctx.userId, requestId }, {
        organizationId: ctx.orgId, jobType: 'import.commit_large', payload: { batch_id: batchId },
      });
      await startJobWorkerNow(requestId);
      revalidatePath(`/app/${orgSlug}/data/imports/${batchId}`);
      revalidatePath(`/app/${orgSlug}/data/imports`);
      landing = `/app/${orgSlug}/data/imports?importing=${Number.isFinite(rows) ? rows : 0}`;
    } else {
      const committed = (await commitImportBatch(ctx.db, batchId, requestId)).committed;
      revalidatePath(`/app/${orgSlug}/data/imports/${batchId}`);
      revalidatePath(`/app/${orgSlug}/data/imports`);
      revalidatePath(`/app/${orgSlug}/home`);
      landing = `/app/${orgSlug}/data/imports?imported=${committed}`;
    }
  } catch (error) {
    // A commit-time duplicate collision comes back as a ConflictError with the rows already
    // re-flagged (§9.3), so the reviewer lands back on a screen that shows them. So does a report
    // that would replace one already imported (IMP-COV-013, Step 0F): the page must re-render to ask.
    revalidatePath(`/app/${orgSlug}/data/imports/${text(form, 'batch_id')}`);
    return fail(error, { requestId, action: 'imports.commit' });
  }
  // ADR-189: after a commit the reviewer goes to the imports list, not back to the review page. The
  // response to a server action carries the page it lands on, and re-rendering a review page of
  // hundreds of rows in the same request as the commit made the request slower still.
  redirect(landing);
}

export async function rejectBatchAction(
  _previous: ActionResult | null,
  form: FormData,
): Promise<ActionResult> {
  const orgSlug = text(form, 'org_slug');
  let requestId: string | undefined;
  try {
    const ctx = await getAccessContext(orgSlug);
    requestId = ctx.requestId;
    assertCan(ctx, 'imports.review');

    const batchId = text(form, 'batch_id');
    await rejectImportBatch(ctx.db, batchId, text(form, 'reason'), requestId);

    revalidatePath(`/app/${orgSlug}/data/imports`);
    return done('Discarded. Nothing from that file was imported.');
  } catch (error) {
    return fail(error, { requestId, action: 'imports.reject' });
  }
}

export async function rollbackBatchAction(
  _previous: ActionResult | null,
  form: FormData,
): Promise<ActionResult> {
  const orgSlug = text(form, 'org_slug');
  let requestId: string | undefined;
  try {
    const ctx = await getAccessContext(orgSlug);
    requestId = ctx.requestId;
    assertCan(ctx, 'imports.review');

    const batchId = text(form, 'batch_id');
    const result = await rollbackImportBatch(ctx.db, batchId, text(form, 'reason'), requestId);

    revalidatePath(`/app/${orgSlug}/data/imports`);
    revalidatePath(`/app/${orgSlug}/home`);
    return done(
      `${result.rejected} row${result.rejected === 1 ? '' : 's'} removed. `
      + 'Your figures are being recalculated.',
    );
  } catch (error) {
    return fail(error, { requestId, action: 'imports.rollback' });
  }
}

/**
 * "Read with AI" (IMPORT_ENGINE.md §5.4; ADR-084; CD-35). The only path that creates a
 * `document.extract` job: a reviewer, after the consent line, on a batch the deterministic parser
 * could not read. `api_server.enqueue_job` re-checks `imports.review`; `begin_extraction` re-checks
 * the organisation's `ai_pdf_extraction` flag and the batch's state when the job runs.
 */
export async function requestAiReadingAction(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const orgSlug = text(form, 'org_slug');
  let requestId: string | undefined;
  try {
    const ctx = await getAccessContext(orgSlug);
    requestId = ctx.requestId;
    assertCan(ctx, 'imports.review');
    if (!ctx.orgId) throw new Error('No organisation.');
    if (form.get('consent') !== 'yes') {
      return fail(new Error('Please confirm you understand the text of this document will be sent to the AI provider.'), { requestId, action: 'imports.aiReading' });
    }
    const batchId = text(form, 'batch_id');
    const documentId = text(form, 'document_id');
    await enqueueServerJob({ userId: ctx.userId, requestId }, {
      organizationId: ctx.orgId, jobType: 'document.extract', payload: { document_id: documentId, batch_id: batchId },
    });
    revalidatePath(`/app/${orgSlug}/data/imports/${batchId}`);
    return done('APX is reading the document. This page will show the rows when it is done.');
  } catch (error) {
    return fail(error, { requestId, action: 'imports.aiReading' });
  }
}

/**
 * "Read receipts with AI" (ADR-150). Like statements, a reviewer asks, after a consent line — which
 * here says the FILE is sent — and names the expense account the receipts post to: the model reads
 * what is printed and never chooses an account. `begin_receipt_extraction` re-checks the account,
 * the flag, the batch and the permission when the job runs.
 */
export async function requestReceiptReadingAction(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const orgSlug = text(form, 'org_slug');
  let requestId: string | undefined;
  try {
    const ctx = await getAccessContext(orgSlug);
    requestId = ctx.requestId;
    assertCan(ctx, 'imports.review');
    if (!ctx.orgId) throw new Error('No organisation.');
    if (form.get('consent') !== 'yes') {
      return fail(new Error('Please confirm you understand the receipt file will be sent to the AI provider.'), { requestId, action: 'imports.receiptReading' });
    }
    const accountId = text(form, 'account_id');
    if (!/^[0-9a-f-]{36}$/i.test(accountId)) {
      return fail(new Error('Choose the expense account these receipts belong to.'), { requestId, action: 'imports.receiptReading' });
    }
    const batchId = text(form, 'batch_id');
    const documentId = text(form, 'document_id');
    await enqueueServerJob({ userId: ctx.userId, requestId }, {
      organizationId: ctx.orgId, jobType: 'document.extract', payload: { document_id: documentId, batch_id: batchId, account_id: accountId },
    });
    revalidatePath(`/app/${orgSlug}/data/imports/${batchId}`);
    return done('APX is reading the receipts. This page will show them when it is done.');
  } catch (error) {
    return fail(error, { requestId, action: 'imports.receiptReading' });
  }
}

/**
 * "I have compared all rows on page N" (§5.4). The page-wide tick is offered only when the page's
 * confidence was high and `IMP-PDF-002` passed; otherwise every row on the page must have been
 * decided first. Both are re-checked here, and `api.confirm_pdf_page` re-checks the permission and
 * the batch's method.
 */
export async function confirmPdfPageAction(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const orgSlug = text(form, 'org_slug');
  let requestId: string | undefined;
  try {
    const ctx = await getAccessContext(orgSlug);
    requestId = ctx.requestId;
    assertCan(ctx, 'imports.review');
    if (!ctx.orgId) throw new Error('No organisation.');
    const batchId = text(form, 'batch_id');
    const page = Number.parseInt(text(form, 'page'), 10);
    if (!Number.isInteger(page) || page < 1) throw new Error('Which page?');

    const facts = await loadPageConfirmationFacts(ctx.db, ctx.orgId, batchId, page);
    const stats = facts.extractionStats;
    const typed = { statement_opening_balance: facts.statementOpeningBalance, statement_closing_balance: facts.statementClosingBalance };
    const same = (a?: string, b?: number | string | null) => a !== undefined && b !== null && b !== undefined && parseMoney(a).equals(parseMoney(String(b)));
    const copiedFromModel = same(stats.balances_read?.opening, typed?.statement_opening_balance) && same(stats.balances_read?.closing, typed?.statement_closing_balance);
    const pageRows = facts.pageRows;
    const lineCountAgrees = pageRows.every((r) => !r.issues.some((i) => i.code === 'IMP-PDF-002'));
    const pageWide = stats.confidence?.[String(page)] === 'high' && lineCountAgrees && !copiedFromModel;
    const everyRowDecided = pageRows.every((r) => r.reviewer_decision !== 'none' || r.status === 'skipped');
    if (!pageWide && !everyRowDecided) {
      return fail(new Error(`Page ${page} cannot be confirmed as a whole; confirm each row on it first.`), { requestId, action: 'imports.confirmPage' });
    }

    await callApi(ctx.db, 'confirm_pdf_page', { p_batch: batchId, p_page: page }, requestId);
    revalidatePath(`/app/${orgSlug}/data/imports/${batchId}`);
    return done(`Page ${page} confirmed.`);
  } catch (error) {
    return fail(error, { requestId, action: 'imports.confirmPage' });
  }
}

/**
 * The printed balances, typed from the page, and the batch judged again on them (IMPORT_ENGINE.md
 * §5.3, §5.4; ADR-085). `api.set_statement_balances` records who typed them; the re-validation runs
 * the same gate the pipeline ran, over the rows that will commit.
 */
export async function statementBalancesAction(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const orgSlug = text(form, 'org_slug');
  let requestId: string | undefined;
  try {
    const ctx = await getAccessContext(orgSlug);
    requestId = ctx.requestId;
    assertCan(ctx, 'imports.review');
    const batchId = text(form, 'batch_id');
    const money = /^-?\d{1,16}(\.\d{1,2})?$/;
    const opening = text(form, 'opening').replace(/[,£\s]/g, '');
    const closing = text(form, 'closing').replace(/[,£\s]/g, '');
    if (!money.test(opening) || !money.test(closing)) {
      return fail(new Error('Enter both balances as figures, for example 1234.56.'), { requestId, action: 'imports.balances' });
    }
    const result = await setStatementBalancesAndRevalidate(ctx, { batchId, opening, closing });
    revalidatePath(`/app/${orgSlug}/data/imports/${batchId}`);
    return done(result.reconciled
      ? 'The statement reconciles to the balances you entered.'
      : result.comparison === 'matches_ai'
        ? 'Those are the balances the AI read, so they cannot vouch for its rows. Confirm each row against the page.'
        : 'Saved. The transactions do not add up to those balances; see About this file below.');
  } catch (error) {
    return fail(error, { requestId, action: 'imports.balances' });
  }
}

/**
 * Step 0F follow-up: an owner or admin confirms what an EXISTING report covers, for one import and
 * one month, after reviewing the stored file — no re-upload. The database enforces the role, the
 * month and the reason, keeps every earlier answer, audits it and queues the recalculation.
 */
export async function attestCompletenessAction(
  _previous: ActionResult | null,
  form: FormData,
): Promise<ActionResult> {
  const orgSlug = text(form, 'org_slug');
  let requestId: string | undefined;
  try {
    const ctx = await getAccessContext(orgSlug);
    requestId = ctx.requestId;
    assertCan(ctx, 'imports.review');
    const batchId = text(form, 'batch_id');
    const coverage = text(form, 'coverage');
    if (coverage !== 'complete' && coverage !== 'partial') {
      return fail(new ValidationError('Choose whether the report is complete or only part of it.'), { requestId, action: 'imports.attest' });
    }
    await attestReportCompleteness(ctx.db, {
      batchId, month: text(form, 'month'), coverage, reason: text(form, 'reason'),
    }, requestId);
    revalidatePath(`/app/${orgSlug}/data/imports/${batchId}`);
    revalidatePath(`/app/${orgSlug}/home`);
    return done('Recorded. Your figures are being recalculated.');
  } catch (error) {
    return fail(error, { requestId, action: 'imports.attest' });
  }
}
