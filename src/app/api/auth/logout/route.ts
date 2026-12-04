import { handleAuthLogoutPost } from '@/modules/shared-ops/auth/auth-routes.handler';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  return handleAuthLogoutPost(request);
}
