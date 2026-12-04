import { handleCannabisLotSpecSheetGet } from '@/modules/cannabis-compliance/commercial-scoreboard';

export const runtime = 'nodejs';

export async function GET(
  request: Request,
  context: { params: Promise<{ lotId: string }> },
): Promise<Response> {
  const { lotId } = await context.params;
  return handleCannabisLotSpecSheetGet(request, lotId);
}
