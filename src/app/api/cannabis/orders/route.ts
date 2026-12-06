import {
  handleCreateWholesaleOrderRequest,
  handleListWholesaleOrdersRequest,
} from '@/modules/cannabis-compliance/wholesale-orders';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleListWholesaleOrdersRequest(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleCreateWholesaleOrderRequest(request);
}
