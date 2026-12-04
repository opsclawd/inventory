import React from 'react';
import {
  assertCapability,
  AuthError,
  resolveAuthSessionContext,
} from '@/modules/shared-ops/auth';
import { PropagationClient } from './propagation-client';

export const dynamic = 'force-dynamic';

export default async function CannabisPropagationPage(): Promise<React.ReactElement> {
  try {
    const session = await resolveAuthSessionContext();
    assertCapability(session, 'FR-CAN-01');

    const activeOrg = session.activeMemberships.find(
      (m) =>
        m.organizationId.toLowerCase() ===
        session.activeOrganizationId.toLowerCase(),
    );

    return (
      <PropagationClient
        organizationId={session.activeOrganizationId}
        organizationName={
          activeOrg?.organizationName ?? 'Brockville Cannabis Nursery'
        }
        actorRole={session.role}
        aal={session.aal}
      />
    );
  } catch (error) {
    const message =
      error instanceof AuthError
        ? error.message
        : 'Authentication and FR-CAN-01 cannabis nursery propagation permission are required.';

    return (
      <main
        data-testid="cannabis-propagation-unauthorized"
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
          Cannabis Propagation Access Denied
        </h1>
        <p style={{ fontWeight: 600, marginBottom: 0 }}>{message}</p>
      </main>
    );
  }
}
