import React from 'react';
import { redirect } from 'next/navigation';
import { OrganizationType } from '@prisma/client';
import {
  createPrismaFacilityAdminRepository,
  listFacilityAlertIncidents,
  listFacilityEdgeTokens,
} from '@/modules/facility-os';
import {
  AuthError,
  assertCapability,
  resolveAuthSessionContext,
  roleHasCapability,
} from '@/modules/shared-ops/auth';
import { resolveSupabasePublicEnv } from '@/modules/shared-ops/auth/auth-routes.handler';
import { FacilityAdminClient } from './facility-admin-client';

export const dynamic = 'force-dynamic';

export default async function CannabisFacilityPage(): Promise<React.ReactElement> {
  try {
    const session = await resolveAuthSessionContext();
    const activeOrg = session.activeMemberships.find(
      (m) =>
        m.organizationId.toLowerCase() ===
        session.activeOrganizationId.toLowerCase(),
    );

    if (
      activeOrg?.organizationType !==
      OrganizationType.CANNABIS_NURSERY_AND_PROCESSING
    ) {
      throw new AuthError(
        'CAPABILITY_FORBIDDEN',
        'Facility Edge Token & Alert Incident administration is restricted to CANNABIS_NURSERY_AND_PROCESSING workspaces.',
      );
    }

    assertCapability(session, 'FACILITY-EDGE:incidents-read');

    const canManageTokens = roleHasCapability(
      session.role,
      OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      'FACILITY-EDGE:tokens-manage',
    );
    const canAcknowledgeIncidents = roleHasCapability(
      session.role,
      OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      'FACILITY-EDGE:incidents-acknowledge',
    );

    const repository = createPrismaFacilityAdminRepository();
    const [initialIncidents, tokenData] = await Promise.all([
      listFacilityAlertIncidents(session, repository, {
        status: 'all',
        limit: 50,
      }),
      canManageTokens
        ? listFacilityEdgeTokens(session, repository)
        : Promise.resolve({ tokens: [], siteLocations: [] }),
    ]);

    const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv();

    return (
      <FacilityAdminClient
        organizationId={session.activeOrganizationId}
        organizationName={
          activeOrg?.organizationName ?? 'Brockville Cannabis Processing'
        }
        actorRole={session.role}
        initialAal={session.aal}
        canManageTokens={canManageTokens}
        canAcknowledgeIncidents={canAcknowledgeIncidents}
        initialTokens={[...tokenData.tokens]}
        initialSiteLocations={[...tokenData.siteLocations]}
        initialIncidents={[...initialIncidents]}
        supabaseUrl={supabaseUrl}
        supabaseAnonKey={supabaseAnonKey}
      />
    );
  } catch (error) {
    if (error instanceof AuthError && error.code === 'UNAUTHENTICATED') {
      redirect('/login?next=/cannabis/facility');
    }

    const message =
      error instanceof AuthError
        ? error.message
        : 'Authentication and Facility OS permissions are required.';

    return (
      <main
        data-testid="cannabis-facility-unauthorized"
        style={{
          maxWidth: '640px',
          margin: '24px auto',
          padding: '16px',
          backgroundColor: '#FEF2F2',
          border: '2px solid #991B1B',
          borderRadius: '10px',
          color: '#991B1B',
          fontFamily: 'system-ui, -apple-system, sans-serif',
        }}
      >
        <h1 style={{ fontSize: '20px', fontWeight: 800, marginTop: 0 }}>
          Facility OS Access Denied
        </h1>
        <p style={{ fontWeight: 600, marginBottom: 0 }}>{message}</p>
      </main>
    );
  }
}
