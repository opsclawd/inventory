import { handleAlertIncidentsGet } from '@/modules/facility-os';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleAlertIncidentsGet(request);
}
