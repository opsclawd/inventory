import React from 'react';
import { redirect } from 'next/navigation';
import { UserRole } from '@prisma/client';
import {
  AuthError,
  listOrganizationMembers,
  type OrganizationMemberSummary,
  resolveAuthSessionContext,
} from '@/modules/shared-ops/auth';
import { resolveSupabasePublicEnv } from '@/modules/shared-ops/auth/auth-routes.handler';
import { AdminUsersClient } from './admin-users-client';

export const dynamic = 'force-dynamic';

export default async function AdminUsersPage(): Promise<React.ReactElement> {
  let session;
  try {
    session = await resolveAuthSessionContext();
  } catch (error) {
    if (error instanceof AuthError && error.code === 'UNAUTHENTICATED') {
      redirect('/login?next=/admin/users');
    }
    const message =
      error instanceof AuthError
        ? error.message
        : 'Authentication is required to access user administration.';
    return (
      <main
        data-testid="admin-users-unauthorized"
        style={{
          maxWidth: '640px',
          margin: '32px auto',
          padding: '24px',
          backgroundColor: '#FEF2F2',
          border: '2px solid #991B1B',
          borderRadius: '12px',
          color: '#991B1B',
        }}
      >
        <h1 style={{ fontSize: '20px', fontWeight: 800, marginTop: 0 }}>
          User Administration Access Denied
        </h1>
        <p style={{ fontSize: '15px', fontWeight: 600, marginBottom: 0 }}>
          {message}
        </p>
      </main>
    );
  }

  if (session.role !== UserRole.ARCHITECT_CFO) {
    return (
      <main
        data-testid="admin-users-unauthorized"
        style={{
          maxWidth: '640px',
          margin: '32px auto',
          padding: '24px',
          backgroundColor: '#FEF2F2',
          border: '2px solid #991B1B',
          borderRadius: '12px',
          color: '#991B1B',
        }}
      >
        <h1 style={{ fontSize: '20px', fontWeight: 800, marginTop: 0 }}>
          User Administration Access Denied
        </h1>
        <p style={{ fontSize: '15px', fontWeight: 600, marginBottom: 0 }}>
          Only ARCHITECT_CFO may administer organization users and roles.
        </p>
      </main>
    );
  }

  const activeOrg = session.activeMemberships.find(
    (m) =>
      m.organizationId.toLowerCase() ===
      session.activeOrganizationId.toLowerCase(),
  );

  let initialMembers: readonly OrganizationMemberSummary[] = [];
  if (session.aal === 'aal2') {
    try {
      initialMembers = await listOrganizationMembers(session);
    } catch {
      initialMembers = [];
    }
  }

  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv();

  return (
    <AdminUsersClient
      key={session.activeOrganizationId}
      organizationId={session.activeOrganizationId}
      organizationName={
        activeOrg?.organizationName ?? session.activeOrganizationId
      }
      organizationType={session.activeOrganizationType}
      actorUserId={session.userId}
      initialAal={session.aal}
      initialMembers={initialMembers}
      supabaseUrl={supabaseUrl}
      supabaseAnonKey={supabaseAnonKey}
    />
  );
}
