import { handleHealthGet } from '@/modules/shared-ops/health/health-route.handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  return handleHealthGet();
}
