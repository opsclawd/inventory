import { handleMfaSyncPost } from '@/modules/shared-ops/auth';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return handleMfaSyncPost(request);
}
