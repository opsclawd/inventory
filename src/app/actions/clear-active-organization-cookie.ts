'use server';

import { executeClearActiveOrganizationCookie } from '@/modules/shared-ops/auth/auth-routes.handler';

/**
 * Next.js 15 Server Action expiring any stale `httpOnly` active organization
 * cookie immediately after browser `signInWithPassword` succeeds.
 */
export async function clearActiveOrganizationCookieAction(): Promise<{
  readonly ok: true;
}> {
  return executeClearActiveOrganizationCookie();
}
