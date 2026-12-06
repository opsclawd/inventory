import React from 'react';
import { OrganizationType } from '@prisma/client';
import {
  createPrismaWholesaleOrdersRepository,
  WholesaleOrdersService,
} from '@/modules/cannabis-compliance/wholesale-orders';
import {
  AuthError,
  assertCapability,
  resolveAuthSessionContext,
  roleHasCapability,
} from '@/modules/shared-ops/auth';
import { resolveSupabasePublicEnv } from '@/modules/shared-ops/auth/auth-routes.handler';
import { createStorageService } from '@/modules/shared-ops/storage';
import { WholesaleOrdersClient } from './wholesale-orders-client';

export const dynamic = 'force-dynamic';

export default async function CannabisWholesaleOrdersPage(): Promise<React.ReactElement> {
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
        'Cannabis B2B wholesale orders are restricted to CANNABIS_NURSERY_AND_PROCESSING workspaces.',
      );
    }

    assertCapability(session, 'CANNABIS-B2B:read');

    const service = new WholesaleOrdersService({
      repository: createPrismaWholesaleOrdersRepository(),
      storage: createStorageService(),
    });
    const initialData = await service.listOrdersAndEligibleLots(session);
    const publicEnv = resolveSupabasePublicEnv();

    const canManageOrders = roleHasCapability(
      session.role,
      OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      'CANNABIS-B2B:manage',
    );
    const canRecordPayments = roleHasCapability(
      session.role,
      OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      'CANNABIS-B2B:record-payment',
    );

    return (
      <WholesaleOrdersClient
        organizationId={session.activeOrganizationId}
        organizationName={
          activeOrg?.organizationName ?? 'Brockville Cannabis Processing'
        }
        actorRole={session.role}
        canManageOrders={canManageOrders}
        canRecordPayments={canRecordPayments}
        initialAal={session.aal ?? 'aal1'}
        supabaseUrl={publicEnv?.supabaseUrl ?? ''}
        supabaseAnonKey={publicEnv?.supabaseAnonKey ?? ''}
        initialOrders={initialData.orders}
        initialEligibleLots={initialData.eligibleLots}
        appliedGstHstRegistered={initialData.appliedGstHstRegistered}
      />
    );
  } catch (error) {
    const message =
      error instanceof AuthError
        ? error.message
        : 'Authentication and CANNABIS-B2B:read permission are required.';

    return (
      <main
        data-testid="cannabis-orders-unauthorized"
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
          Cannabis B2B Wholesale Orders Access Denied
        </h1>
        <p style={{ fontWeight: 600, marginBottom: 0 }}>{message}</p>
      </main>
    );
  }
}
