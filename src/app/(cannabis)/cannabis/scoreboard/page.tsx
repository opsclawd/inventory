import React from 'react';
import { assertScoreboardReadCapability } from '@/modules/cannabis-compliance/commercial-scoreboard';
import {
  AuthError,
  resolveAuthSessionContext,
} from '@/modules/shared-ops/auth';
import { ScoreboardClient } from './scoreboard-client';

export const dynamic = 'force-dynamic';

export default async function CannabisScoreboardPage(): Promise<React.ReactElement> {
  try {
    const session = await resolveAuthSessionContext();
    const accessMode = assertScoreboardReadCapability(session);

    const activeOrg = session.activeMemberships.find(
      (m) =>
        m.organizationId.toLowerCase() ===
        session.activeOrganizationId.toLowerCase(),
    );

    return (
      <ScoreboardClient
        organizationId={session.activeOrganizationId}
        organizationName={
          activeOrg?.organizationName ?? 'Brockville Cannabis Processing'
        }
        actorUserId={session.userId}
        actorRole={session.role}
        isSummaryOnly={accessMode === 'SUMMARY_ONLY'}
      />
    );
  } catch (error) {
    const message =
      error instanceof AuthError
        ? error.message
        : 'Authentication and FR-CAN-04 cannabis scoreboard permission are required.';

    return (
      <main
        data-testid="cannabis-scoreboard-unauthorized"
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
          Cannabis Takeover Scoreboard Access Denied
        </h1>
        <p style={{ fontWeight: 600, marginBottom: 0 }}>{message}</p>
      </main>
    );
  }
}
