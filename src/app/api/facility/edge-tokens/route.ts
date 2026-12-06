import {
  handleEdgeTokensGet,
  handleEdgeTokensPost,
} from '@/modules/facility-os';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleEdgeTokensGet(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleEdgeTokensPost(request);
}
