import {
  handleLabelSheetGet,
  handleLabelSheetPost,
} from '@/modules/shared-ops/locations-qr/label-sheet-route.handler';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  return handleLabelSheetGet(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleLabelSheetPost(request);
}
