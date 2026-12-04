import { handleAuthCallbackGet } from '@/modules/shared-ops/auth/auth-routes.handler';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  return handleAuthCallbackGet(request);
}
