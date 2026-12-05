import {
  handleAdminUsersGet,
  handleAdminUsersPost,
} from '@/modules/shared-ops/auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handleAdminUsersGet(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleAdminUsersPost(request);
}
