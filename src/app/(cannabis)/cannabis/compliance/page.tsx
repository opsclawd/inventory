import React from 'react';
import { OrganizationType } from '@prisma/client';
import { assertComplianceReadCapability } from '@/modules/cannabis-compliance/compliance-reporting/ctls-and-b300.service';
import {
  AuthError,
  resolveAuthSessionContext,
  roleHasCapability,
} from '@/modules/shared-ops/auth';
import { resolveSupabasePublicEnv } from '@/modules/shared-ops/auth/auth-routes.handler';
import { ComplianceClient } from './compliance-client';

export const dynamic = 'force-dynamic';

export default async function CannabisCompliancePage(): Promise<React.ReactElement> {
  try {
    const session = await resolveAuthSessionContext();
    const accessMode = assertComplianceReadCapability(session);

    const activeOrg = session.activeMemberships.find(
      (m) =>
        m.organizationId.toLowerCase() ===
        session.activeOrganizationId.toLowerCase(),
    );

    const canExport = roleHasCapability(
      session.role,
      OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      'FR-CAN-04:export',
    );
    const canSignOff = roleHasCapability(
      session.role,
      OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      'FR-CAN-04:sign-off',
    );

    const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv();

    return (
      <ComplianceClient
        organizationId={session.activeOrganizationId}
        organizationName={
          activeOrg?.organizationName ?? 'Brockville Cannabis Processing'
        }
        actorUserId={session.userId}
        actorRole={session.role}
        aal={session.aal}
        isSummaryOnly={accessMode === 'SUMMARY_ONLY'}
        canExport={canExport}
        canSignOff={canSignOff}
        supabaseUrl={supabaseUrl}
        supabaseAnonKey={supabaseAnonKey}
      />
    );
  } catch (error) {
    const message =
      error instanceof AuthError
        ? error.code === 'MFA_AAL2_REQUIRED'
          ? 'MFA step-up (aal2) is required for FR-CAN-04 compliance export and QAP sign-off.'
          : error.message
        : 'Authentication and FR-CAN-04 cannabis compliance permission are required.';

    return (
      <main
        data-testid="cannabis-compliance-unauthorized"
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
          Cannabis Compliance Access Denied
        </h1>
        <p style={{ fontWeight: 600, marginBottom: 0 }}>{message}</p>
      </main>
    );
  }
}
