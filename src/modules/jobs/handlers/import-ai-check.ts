import 'server-only';
import type { Db } from '@/db/types';
import { orgCollection, orgRow } from '@/db/schema';
import { beginAiTableReading, chargeExtractionPage, enqueueServerJob, failImportBatch, recordAiCheck } from '@/core/db';
import { userDb } from '@/core/db/user-client';
import { isMotionError } from '@/core/errors';
import { log } from '@/core/logging';
import { getObject, SOURCE_DOCUMENTS_BUCKET } from '@/core/storage/signer';
import { decodeCsvBytes } from '@/modules/documents';
import {
  CONTEXT_LINES, isProviderOutage, TEXT_PART_LINES, transcribeTable, type ModelTransport, type TranscribeInput,
} from '@/modules/ai';
import {
  compareFigures, figuresOf, mergeFigures, readUploadedTable, validateAiTable, worksheetLines,
  type ImportType, type ParsedTable, type TableLike,
} from '@/modules/imports';
import { AI_ROW_ISSUE } from './document-extract';
import type { ClaimedJob, JobOutcome } from '../domain/types';

/**
 * `import.ai_check` (ADR-191): every upload APX reads is also read by the model, and every figure
 * is compared.
 *
 * Enqueued by the upload itself — the organisation's owner chose automatic sending — and gated by
 * the organisation's AI-reading flag, the daily page budget and the monthly ceiling, exactly as the
 * reviewer-asked readings are. The check informs; it never changes a row, a status or a figure. Its
 * outcome lives on the batch as `ai_check`, which the review screen shows.
 *
 * The queue keeps one queued job per type and organisation, so a job does not carry its batch: it
 * checks every batch of the organisation whose check is queued, each as the person who uploaded it.
 */

/** The one seam a test uses: the model transport. Production leaves it unset and gets the live one. */
export const aiCheckDeps: { transport: ModelTransport | undefined } = { transport: undefined };

/** Batches checked in one run; more are left queued for the job this run enqueues. */
const BATCHES_PER_RUN = 5;
/** Attempts for a part whose answer did not fit the contract. */
const PART_ATTEMPTS = 2;

interface CheckedBatch {
  id: string; source_document_id: string; ai_check?: { status?: string; mode?: string; requested_by?: string } | null;
  import_type: string; period_start: string; period_end: string; bank_account_id?: string | null;
}

export async function runImportAiCheckJob(job: ClaimedJob, scope: { db: unknown }): Promise<JobOutcome> {
  const orgId = job.organizationId;
  if (orgId === null) return { status: 'failed', error: 'import.ai_check has no organization to scope to' };
  const db = scope.db as Db;
  const col = orgCollection(db.fs, orgId, 'import_batches');
  const queued = (await col.where('ai_check.status', '==', 'queued').get()).docs
    .map((d) => ({ id: d.id, ...(d.data() as Omit<CheckedBatch, 'id'>) }));
  let checked = 0;
  for (const batch of queued.slice(0, BATCHES_PER_RUN)) {
    await checkBatch(db, orgId, batch, job.jobId);
    checked += 1;
  }
  if (queued.length > BATCHES_PER_RUN && job.requestedBy !== null) {
    await enqueueServerJob({ userId: job.requestedBy, requestId: job.jobId }, { organizationId: orgId, jobType: 'import.ai_check' });
  }
  return { status: 'succeeded', result: { checked, left: Math.max(0, queued.length - BATCHES_PER_RUN) } };
}

type Source =
  | { kind: 'text'; lines: string[] }
  | { kind: 'file'; mediaType: 'image/jpeg' | 'image/png' | 'application/pdf' };

function sourceOf(filename: string, mime: string | null): 'xlsx' | 'pdf' | 'png' | 'jpeg' | 'csv' {
  const name = filename.toLowerCase();
  if (name.endsWith('.xlsx') || name.endsWith('.xlsm')) return 'xlsx';
  if (name.endsWith('.pdf') || mime === 'application/pdf') return 'pdf';
  if (name.endsWith('.png') || mime === 'image/png') return 'png';
  if (/\.(jpe?g)$/u.test(name) || mime === 'image/jpeg') return 'jpeg';
  return 'csv';
}

/** One batch, start to finish; every outcome is recorded on the batch, none is thrown. */
async function checkBatch(db: Db, orgId: string, batch: CheckedBatch, requestId: string): Promise<void> {
  const userId = batch.ai_check?.requested_by;
  if (!userId) return;
  const actor = { userId, requestId };
  const base = { requested_by: userId };
  const record = (check: Record<string, unknown>, sending = false) => recordAiCheck(actor, orgId, batch.id, { ...base, ...check }, sending);
  if (batch.ai_check?.mode === 'read') return readBatch(db, orgId, batch, actor);
  try {
    const doc = (await orgRow(db.fs, orgId, 'source_documents', batch.source_document_id).get()).data() as {
      storage_bucket?: string | null; storage_path: string; original_filename?: string | null; mime_type?: string | null; deleted_at?: string | null;
    } | undefined;
    if (!doc || doc.deleted_at) {
      await record({ status: 'failed', reason: 'The file is no longer stored, so it could not be checked.' });
      return;
    }
    const filename = doc.original_filename ?? 'upload';
    const bytes = await getObject({ orgId, userId }, doc.storage_bucket ?? SOURCE_DOCUMENTS_BUCKET, doc.storage_path);
    const fileTable = await readUploadedTable(filename, bytes);
    if (fileTable === null) {
      await record({ status: 'failed', reason: 'APX read no table from this file, so there is nothing to compare.' });
      return;
    }

    const kind = sourceOf(filename, doc.mime_type ?? null);
    let source: Source;
    if (kind === 'xlsx') {
      const sheet = /^sheet:(.*)!row:\d+$/u.exec(fileTable.rows[0]?.sourceRef ?? '')?.[1];
      source = { kind: 'text', lines: await worksheetLines(bytes, sheet) };
    } else if (kind === 'csv') {
      const decoded = decodeCsvBytes(bytes);
      source = { kind: 'text', lines: decoded.ok ? decoded.text.split(/\r?\n/u).filter((l) => l.trim() !== '') : [] };
    } else {
      source = { kind: 'file', mediaType: kind === 'pdf' ? 'application/pdf' : kind === 'png' ? 'image/png' : 'image/jpeg' };
    }

    try {
      // The audit and the flag check, BEFORE anything is sent.
      await record({ status: 'running' }, true);
    } catch (cause) {
      if (isMotionError(cause) && /not enabled/u.test(cause.message)) {
        await record({ status: 'off', reason: 'AI reading is turned off for this organisation, so the file was not sent.' });
        return;
      }
      throw cause;
    }

    const inputs: TranscribeInput[] = source.kind === 'file'
      ? [{ kind: 'file', mediaType: source.mediaType, bytes }]
      : partsOf(source.lines).map((p) => ({ kind: 'text' as const, ...p }));
    // A PDF or a photo prints its own headers, which APX's statement grammar names differently: there
    // the figures are compared by row alone.
    const byRowOnly = source.kind === 'file';

    const aiParts: ReturnType<typeof figuresOf>[] = [];
    let fileColumns: readonly string[] | null = null;
    let tokensIn = 0;
    let tokensOut = 0;
    let model = '';
    for (const input of inputs) {
      let done = false;
      let reason = 'no attempt';
      for (let attempt = 1; attempt <= PART_ATTEMPTS && !done; attempt += 1) {
        await chargeExtractionPage(actor, orgId, batch.source_document_id);
        const result = await transcribeTable({ ...input, ...(aiCheckDeps.transport ? { transport: aiCheckDeps.transport } : {}) });
        tokensIn += result.inputTokens;
        tokensOut += result.outputTokens;
        model = result.model;
        if (result.ok) {
          // APX names a headerless file's columns itself (`col_3`); the model's names read better.
          if (fileColumns === null) fileColumns = namedColumns(fileTable.columns, result.table.columns);
          const columns = alignColumns(result.table.columns, fileColumns);
          aiParts.push(figuresOf(byRowOnly ? withoutColumns({ columns, rows: result.table.rows }) : { columns, rows: result.table.rows }));
          done = true;
        } else {
          reason = result.reason;
        }
      }
      if (!done) {
        await record({ status: 'failed', reason: `The AI could not read part of the file (${reason}).`, tokens_in: tokensIn, tokens_out: tokensOut, model });
        return;
      }
    }

    const fileRows: TableLike = { columns: fileColumns ?? fileTable.columns, rows: fileTable.rows.filter((r) => r.nonTabular !== true).map((r) => r.cells) };
    const result = compareFigures(figuresOf(byRowOnly ? withoutColumns(fileRows) : fileRows), mergeFigures(aiParts));
    await record({
      status: 'done', compared: result.compared, matched: result.matched,
      difference_count: result.differenceCount, differences: result.differences,
      parts: inputs.length, tokens_in: tokensIn, tokens_out: tokensOut, model,
    });
    log.info('upload cross-checked by AI', { organizationId: orgId, batchId: batch.id, compared: result.compared, differences: result.differenceCount });
  } catch (cause) {
    const reason = isProviderOutage(cause)
      ? 'The AI service could not be reached, so the file was not checked.'
      : isMotionError(cause) ? cause.message : 'The AI check stopped unexpectedly.';
    log.warn('an upload could not be cross-checked by AI', { organizationId: orgId, batchId: batch.id, error: String(cause) });
    await record({ status: 'failed', reason }).catch(() => undefined);
  }
}

/**
 * ADR-191: a file APX has no reader for (a PDF report, a scan, a photo), read by the model into a
 * table and validated as an upload is. Every row is marked as read by AI, and the batch is AI-read,
 * so its pages must be confirmed by a person before it can commit. Every outcome is on the batch.
 */
async function readBatch(db: Db, orgId: string, batch: CheckedBatch, actor: { userId: string; requestId: string }): Promise<void> {
  const record = (check: Record<string, unknown>) => recordAiCheck(actor, orgId, batch.id, { mode: 'read', requested_by: actor.userId, ...check });
  const fail = async (reason: string, check: Record<string, unknown> = {}) => {
    await failImportBatch(actor, orgId, batch.id, 'extracting', reason).catch(() => undefined);
    await record({ status: 'failed', reason, ...check }).catch(() => undefined);
  };
  try {
    const doc = (await orgRow(db.fs, orgId, 'source_documents', batch.source_document_id).get()).data() as {
      storage_bucket?: string | null; storage_path: string; original_filename?: string | null; mime_type?: string | null; deleted_at?: string | null;
    } | undefined;
    if (!doc || doc.deleted_at) return fail('The file is no longer stored, so it could not be read.');
    const kind = sourceOf(doc.original_filename ?? 'upload', doc.mime_type ?? null);
    if (kind !== 'pdf' && kind !== 'png' && kind !== 'jpeg') return fail('AI reads PDF, JPEG and PNG files only.');
    const mediaType = kind === 'pdf' ? 'application/pdf' as const : kind === 'png' ? 'image/png' as const : 'image/jpeg' as const;
    const bytes = await getObject({ orgId, userId: actor.userId }, doc.storage_bucket ?? SOURCE_DOCUMENTS_BUCKET, doc.storage_path);

    try {
      // The flag, the permission and the audit, BEFORE anything is sent.
      await beginAiTableReading(actor, orgId, { batchId: batch.id, documentId: batch.source_document_id });
    } catch (cause) {
      if (isMotionError(cause) && /not enabled/u.test(cause.message)) {
        const reason = 'AI reading is turned off for this organisation, so APX cannot read this file. Upload it as CSV or Excel instead.';
        await failImportBatch(actor, orgId, batch.id, 'parsing', reason).catch(() => undefined);
        await record({ status: 'off', reason });
        return;
      }
      throw cause;
    }
    await record({ status: 'running' });

    let tokensIn = 0;
    let tokensOut = 0;
    let model = '';
    let reason = 'no attempt';
    for (let attempt = 1; attempt <= PART_ATTEMPTS; attempt += 1) {
      await chargeExtractionPage(actor, orgId, batch.source_document_id);
      const result = await transcribeTable({
        kind: 'file', mediaType, bytes, ...(aiCheckDeps.transport ? { transport: aiCheckDeps.transport } : {}),
      });
      tokensIn += result.inputTokens;
      tokensOut += result.outputTokens;
      model = result.model;
      if (!result.ok) { reason = result.reason; continue; }
      if (result.table.rows.length === 0) return fail('The AI found no table in this file.', { tokens_in: tokensIn, tokens_out: tokensOut, model });

      const table = aiTable(result.table.columns, result.table.rows, result.table.pages);
      const counts = (await validateAiTable({
        db: userDb(actor.userId), organizationId: orgId, actor, batchId: batch.id,
        importType: batch.import_type as ImportType, table,
        periodStart: batch.period_start, periodEnd: batch.period_end, bankAccountId: batch.bank_account_id ?? null,
        annotateRow: (row) => [{
          code: AI_ROW_ISSUE, severity: 'warning' as const,
          message: `Read by AI — confirm against page ${row.sourcePage ?? 1} of the file.`,
          suggestion: 'Compare this row with the file before it is imported.',
        }],
      })).counts;
      await record({ status: 'done', rows: table.rows.length, tokens_in: tokensIn, tokens_out: tokensOut, model, notes: result.table.notes });
      log.info('upload read by AI', { organizationId: orgId, batchId: batch.id, rows: table.rows.length, counts });
      return;
    }
    return fail(`The AI could not read this file (${reason}). Upload it as CSV or Excel instead.`, { tokens_in: tokensIn, tokens_out: tokensOut, model });
  } catch (cause) {
    log.warn('an upload could not be read by AI', { organizationId: orgId, batchId: batch.id, error: String(cause) });
    return fail(isProviderOutage(cause)
      ? 'The AI service could not be reached, so this file was not read. Upload it again later, or as CSV or Excel.'
      : isMotionError(cause) ? cause.message : 'The AI reading stopped unexpectedly. Upload the file again, or as CSV or Excel.');
  }
}

/** The model's table as the pipeline's: named, unique columns, padded rows, and each row's page. */
export function aiTable(columns: readonly string[], rows: readonly (readonly string[])[], pages?: readonly number[]): ParsedTable {
  const width = Math.max(columns.length, ...rows.map((r) => r.length));
  const seen = new Map<string, number>();
  const names = Array.from({ length: width }, (_v, i) => {
    const base = (columns[i] ?? '').trim() || `col_${i + 1}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} (${n})`;
  });
  const pageOf = (i: number) => (pages !== undefined && pages.length === rows.length ? pages[i] ?? 1 : 1);
  return {
    columns: names,
    rows: rows.map((cells, i) => ({
      rowNumber: i + 1,
      sourceRef: `page:${pageOf(i)};line:${i + 1}`,
      sourcePage: pageOf(i),
      cells: Array.from({ length: width }, (_v, c) => {
        const cell = (cells[c] ?? '').trim();
        return cell === '' ? null : cell;
      }),
    })),
    warnings: [],
  };
}

/** A long text file in parts, each after the file's first lines as context. */
export function partsOf(lines: readonly string[]): { lines: string[]; context?: string[] }[] {
  const parts: { lines: string[]; context?: string[] }[] = [];
  for (let from = 0; from < lines.length; from += TEXT_PART_LINES) {
    const part = lines.slice(from, from + TEXT_PART_LINES);
    parts.push(from === 0 ? { lines: part } : { lines: part, context: lines.slice(0, CONTEXT_LINES) });
  }
  return parts;
}

const normHeader = (s: string) => s.replace(/\s+/gu, ' ').trim().toLowerCase();

/**
 * The model's header, or APX's when the two share no name but have as many columns — APX names a
 * headerless file's columns itself (`col_3`), and the model cannot know those names.
 */
export function alignColumns(ai: readonly string[], file: readonly string[]): readonly string[] {
  const names = new Set(file.map(normHeader));
  const shared = ai.some((c) => c.trim() !== '' && names.has(normHeader(c)));
  return !shared && ai.length === file.length ? file : ai;
}

/** APX's column names, with the ones it made up for a headerless file replaced by the model's. */
export function namedColumns(file: readonly string[], ai: readonly string[]): readonly string[] {
  if (ai.length !== file.length) return file;
  return file.map((c, i) => (/^col_\d+$/u.test(c) && (ai[i] ?? '').trim() !== '' ? ai[i]!.trim() : c));
}

function withoutColumns(table: TableLike): TableLike {
  return { columns: table.columns.map(() => ''), rows: table.rows };
}
