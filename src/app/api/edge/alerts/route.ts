import { handleEdgeAlertsPost } from '@/modules/facility-os';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  return handleEdgeAlertsPost(request);
}
