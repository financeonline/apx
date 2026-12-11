'use client';

import { useEffect } from 'react';
import { useLinkStatus } from 'next/link';

/**
 * Feedback the moment a sidebar item or section tab is clicked (ADR-195).
 *
 * The tenant pages are dynamic and have no `loading.tsx` — a streamed fallback would fix the
 * response at 200 before a page can call `notFound()`, and the uniform 404 (SECURITY_MODEL.md §14)
 * must stay a real 404. So a click waits for the server, and without this the screen did not change
 * until the next page arrived. While the clicked link is pending this shows a moving bar on it and
 * dims the page being left, so the click is visibly under way.
 *
 * Must be rendered inside the `<Link>` it reports on (`useLinkStatus`). The bar is always rendered and
 * only its opacity changes, so nothing shifts.
 */
export function LinkPending() {
  const { pending } = useLinkStatus();

  useEffect(() => {
    if (!pending) return;
    const root = document.documentElement;
    root.classList.add('nav-pending');
    return () => root.classList.remove('nav-pending');
  }, [pending]);

  return <span aria-hidden="true" data-pending={pending ? 'true' : undefined} className="link-pending" />;
}
