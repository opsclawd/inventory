import { handleStoragePresignDownloadGet } from '@/modules/shared-ops/storage/storage-route.handlers';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  return handleStoragePresignDownloadGet(request);
}
