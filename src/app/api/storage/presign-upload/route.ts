import { handleStoragePresignUploadPost } from '@/modules/shared-ops/storage/storage-route.handlers';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  return handleStoragePresignUploadPost(request);
}
