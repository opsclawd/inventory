import React from 'react';
import {
  AuthError,
  resolveAuthSessionContext,
} from '@/modules/shared-ops/auth';
import { assertDestructionReadCapability } from '@/modules/cannabis-compliance/production-and-destruction/destruction.use-case';
import { DestructionClient } from './destruction-client';

export const dynamic = 'force-dynamic';

export default async function CannabisDestructionPage(): Promise<React.ReactElement> {
  try {
    const session = await resolveAuthSessionContext();
    assertDestructionReadCapability(session);

    const activeOrg = session.activeMemberships.find(
      (m) =>
        m.organizationId.toLowerCase() ===
        session.activeOrganizationId.toLowerCase(),
    );

    return (
      <DestructionClient
        organizationId={session.activeOrganizationId}
        organizationName={
          activeOrg?.organizationName ?? 'Brockville Cannabis Processing'
        }
        actorUserId={session.userId}
        actorRole={session.role}
        aal={session.aal}
      />
    );
  } catch (error) {
    const message =
      error instanceof AuthError
        ? error.code === 'MFA_AAL2_REQUIRED'
          ? 'MFA step-up (aal2) is strictly required for FR-CAN-03 cannabis destruction operations.'
          : error.message
        : 'Authentication, MFA aal2, and FR-CAN-03 cannabis destruction permission are required.';

    return (
      <main
        data-testid="cannabis-destruction-unauthorized"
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
          Cannabis Destruction Access Denied
        </h1>
        <p style={{ fontWeight: 600, marginBottom: 0 }}>{message}</p>
      </main>
    );
  }
}
