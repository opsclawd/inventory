import { handleAdminUserMembershipPatch } from '@/modules/shared-ops/auth';

export const dynamic = 'force-dynamic';

export async function PATCH(
  request: Request,
  context: { readonly params: Promise<{ readonly membershipId: string }> },
): Promise<Response> {
  const { membershipId } = await context.params;
  return handleAdminUserMembershipPatch(request, membershipId);
}
