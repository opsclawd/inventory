import { handleAlertIncidentAcknowledgePost } from '@/modules/facility-os';

export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { readonly params: Promise<{ readonly incidentId: string }> },
): Promise<Response> {
  const { incidentId } = await context.params;
  return handleAlertIncidentAcknowledgePost(request, incidentId);
}
