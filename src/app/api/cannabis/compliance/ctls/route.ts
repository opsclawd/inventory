import {
  handleCannabisCtlsGet,
  handleCannabisCtlsPost,
} from '@/modules/cannabis-compliance/compliance-reporting/compliance-reporting-route.handlers';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  return handleCannabisCtlsGet(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleCannabisCtlsPost(request);
}
