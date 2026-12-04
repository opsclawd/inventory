import {
  handleCannabisProductionGet,
  handleCannabisProductionPatch,
  handleCannabisProductionPost,
} from '@/modules/cannabis-compliance/production-and-destruction/production-and-destruction-route.handlers';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  return handleCannabisProductionGet(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleCannabisProductionPost(request);
}

export async function PATCH(request: Request): Promise<Response> {
  return handleCannabisProductionPatch(request);
}
