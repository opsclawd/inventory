import {
  handleCannabisPropagationGet,
  handleCannabisPropagationPatch,
  handleCannabisPropagationPost,
} from '@/modules/cannabis-compliance/propagation/propagation-route.handler';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  return handleCannabisPropagationGet(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleCannabisPropagationPost(request);
}

export async function PATCH(request: Request): Promise<Response> {
  return handleCannabisPropagationPatch(request);
}
