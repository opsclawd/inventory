import {
  handleCannabisDestructionGet,
  handleCannabisDestructionPost,
} from '@/modules/cannabis-compliance/production-and-destruction/production-and-destruction-route.handlers';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  return handleCannabisDestructionGet(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleCannabisDestructionPost(request);
}
