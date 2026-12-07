import {
  handleArchiveWholesaleManifestRequest,
  handleGetWholesaleManifestRequest,
} from '@/modules/cannabis-compliance/wholesale-orders';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ orderId: string }> },
): Promise<Response> {
  const { orderId } = await context.params;
  return handleGetWholesaleManifestRequest(request, orderId);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ orderId: string }> },
): Promise<Response> {
  const { orderId } = await context.params;
  return handleArchiveWholesaleManifestRequest(request, orderId);
}
