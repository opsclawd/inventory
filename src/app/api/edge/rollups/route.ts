import { handleEdgeRollupsPost } from '@/modules/facility-os';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  return handleEdgeRollupsPost(request);
}
