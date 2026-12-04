import {
  handleCannabisCoaGet,
  handleCannabisCoaPatch,
  handleCannabisCoaPost,
} from '@/modules/cannabis-compliance/compliance-reporting/compliance-reporting-route.handlers';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  return handleCannabisCoaGet(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleCannabisCoaPost(request);
}

export async function PATCH(request: Request): Promise<Response> {
  return handleCannabisCoaPatch(request);
}
