import {
  handleGetWholesaleOrderRequest,
  handleTransitionWholesaleOrderRequest,
} from '@/modules/cannabis-compliance/wholesale-orders';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ orderId: string }> },
): Promise<Response> {
  const { orderId } = await context.params;
  return handleGetWholesaleOrderRequest(request, orderId);
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ orderId: string }> },
): Promise<Response> {
  const { orderId } = await context.params;
  return handleTransitionWholesaleOrderRequest(request, orderId);
}
