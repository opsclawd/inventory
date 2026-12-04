import React from 'react';
import {
  AuthError,
  resolveAuthSessionContext,
} from '@/modules/shared-ops/auth';
import { assertProductionRunReadCapability } from '@/modules/cannabis-compliance/production-and-destruction/production-run.use-case';
import { ProductionClient } from './production-client';

export const dynamic = 'force-dynamic';

export default async function CannabisProductionPage(): Promise<React.ReactElement> {
  try {
    const session = await resolveAuthSessionContext();
    assertProductionRunReadCapability(session);

    const activeOrg = session.activeMemberships.find(
      (m) =>
        m.organizationId.toLowerCase() ===
        session.activeOrganizationId.toLowerCase(),
    );

    return (
      <ProductionClient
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
        ? error.message
        : 'Authentication and FR-CAN-02 cannabis production permission are required.';

    return (
      <main
        data-testid="cannabis-production-unauthorized"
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
          Cannabis Production Access Denied
        </h1>
        <p style={{ fontWeight: 600, marginBottom: 0 }}>{message}</p>
      </main>
    );
  }
}
