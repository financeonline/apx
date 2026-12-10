import 'server-only';
import { userDb } from '@/core/db/user-client';
import { commitImportBatch } from '@/modules/imports';
import type { ClaimedJob, JobOutcome } from '../domain/types';

/**
 * `import.commit_large` (IMPORT_ENGINE.md §11, ADR-190).
 *
 * On Netlify a commit of more than a few hundred rows runs here, in the background worker (fifteen
 * minutes), rather than in the browser's request, which stops at 60 seconds: cut off between chunks,
 * a commit leaves the batch `committing` and the organisation locked. The same job finishes such a
 * commit — `runImportOperation` carries on from the chunk where it stopped — and it is what the
 * review page's "Finish importing" queues.
 */
export async function commitLargeBatchJob(
  job: ClaimedJob,
  _scope: { db: unknown },
): Promise<JobOutcome> {
  const batchId = typeof job.payload.batch_id === 'string' ? job.payload.batch_id : null;
  if (batchId === null) {
    return { status: 'failed', error: 'import.commit_large needs the batch it is committing' };
  }

  // ADR-190: the commit is the reviewer's act, checked as theirs (`imports.review`) and recorded as
  // theirs, so it runs as the person who pressed Import. The job's org-scoped server handle has no
  // user, and every commit through it failed "Not found".
  if (job.requestedBy === null) {
    return { status: 'failed', error: 'import.commit_large acts as the reviewer who pressed Import, and nobody did' };
  }
  const result = await commitImportBatch(userDb(job.requestedBy), batchId, job.jobId);
  return { status: 'succeeded', result: { ...result } };
}
