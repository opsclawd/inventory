import { handleEdgeTokenRotatePost } from '@/modules/facility-os';

export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { readonly params: Promise<{ readonly tokenId: string }> },
): Promise<Response> {
  const { tokenId } = await context.params;
  return handleEdgeTokenRotatePost(request, tokenId);
}
