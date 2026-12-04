import { handleCannabisScoreboardGet } from '@/modules/cannabis-compliance/commercial-scoreboard';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  return handleCannabisScoreboardGet(request);
}
