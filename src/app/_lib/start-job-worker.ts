import 'server-only';
import { log } from '@/core/logging';

/**
 * Starts the job worker now instead of at the next five-minute tick (ADR-190).
 *
 * On Netlify the queue is drained by the background function `jobs-worker-background` (ADR-183),
 * which answers 202 at once and then has fifteen minutes. `jobs-tick` starts it every five minutes;
 * a reviewer who has just pressed Import should not wait for that, so the action starts it too, with
 * the same shared secret. Anything that goes wrong here is only logged: the tick is the fallback, and
 * the job is already safely on the queue. Elsewhere (local development, tests) nothing is started.
 */
export async function startJobWorkerNow(requestId?: string): Promise<void> {
  const base = process.env.URL;
  const secret = process.env.CRON_SECRET;
  if (!process.env.NETLIFY || !base || !secret) return;
  try {
    const res = await fetch(`${base}/.netlify/functions/jobs-worker-background`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
    });
    if (res.status !== 202) log.warn('job worker not started', { requestId, status: res.status });
  } catch (error) {
    log.warn('job worker not started', { requestId, error: error instanceof Error ? error.message : String(error) });
  }
}
