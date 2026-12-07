import { randomUUID } from 'node:crypto';
import {
  AraConditionGradeEnum,
  CashCustodyState,
  CannabisLotStage,
  ClassifiedsSyncState,
  CurrencyCode,
  DomesticSaleChannel,
  EbaySyncState,
  FacilityAlertMetric,
  FacilityAlertSeverity,
  FacilityDeviceProtocol,
  FacilityDeviceType,
  InventoryAvailabilityState,
  LocationOperationalStatus,
  OrganizationType,
  PartComplianceState,
  PartCustodyState,
  PaymentSettlementState,
  PrismaClient,
  SaleMarketNode,
  SteeringSideCompatibility,
  TaxCollectionMode,
  TdgHazmatCode,
  UserRole,
} from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateLiveDatabaseCatalog } from '@/infrastructure/db/sql-constraints-manifest';
import {
  withAuthBootstrapTransaction,
  withTenantTransaction,
} from '@/infrastructure/db/tenant-transaction';
import {
  FacilityOsRepository,
  authenticateEdgeTokenRequest,
  createPrismaEdgeTokenLookupRepository,
  generateEdgeToken,
  handleEdgeAlertsPost,
  handleEdgeRollupsPost,
  IngestEdgeWebhookUseCase,
} from '@/modules/facility-os';
import { createAuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import { createPrismaAuthRepository } from '@/modules/shared-ops/auth/auth-context';
import {
  WholesaleOrdersService,
  createPrismaWholesaleOrdersRepository,
} from '@/modules/cannabis-compliance/wholesale-orders';
import {
  BuyoutScoreboardQueryService,
  createPrismaScoreboardRepository,
} from '@/modules/cannabis-compliance/commercial-scoreboard';
import { handleHealthGet } from '@/modules/shared-ops/health/health-route.handler';
import {
  createPrismaStorageSecurityRepository,
  handleStoragePresignDownloadGet,
  handleStoragePresignUploadPost,
  InMemoryStorageAdapter,
} from '@/modules/shared-ops/storage';
import { PHASE1A_SEED_IDS } from '../../../../prisma/seed';

function requirePostgresUrl(envName: 'TEST_DATABASE_URL' | 'DIRECT_URL'): string {
  const raw = process.env[envName];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(
      `${envName} is required to run PostgreSQL RLS integration tests (fail-closed policy).`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${envName} must be a valid PostgreSQL connection URL.`);
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(
      `${envName} must use postgresql:// or postgres:// protocol.`,
    );
  }
  return raw;
}

function withSingleConnectionLimit(urlString: string): string {
  const parsed = new URL(urlString);
  parsed.searchParams.set('connection_limit', '1');
  return parsed.toString();
}

const TEST_DATABASE_URL = requirePostgresUrl('TEST_DATABASE_URL');
const DIRECT_URL = requirePostgresUrl('DIRECT_URL');

const SALVAGE_ORG = PHASE1A_SEED_IDS.orgs.ORG_SALVAGE_EXPORT;
const CANNABIS_ORG = PHASE1A_SEED_IDS.orgs.ORG_CANNABIS_NURSERY_PROC;
const CFO_USER = PHASE1A_SEED_IDS.users.architectCfo;
const MECHANIC_USER = PHASE1A_SEED_IDS.users.hunterMechanic;
const STRIPPER_USER = PHASE1A_SEED_IDS.users.ontarioStripper;
const REVOKED_USER = PHASE1A_SEED_IDS.users.revokedContractor;
const CANNABIS_QAP = PHASE1A_SEED_IDS.users.cannabisQap;
const NURSERY_TECH = PHASE1A_SEED_IDS.users.nurseryTech;

let runtimePrisma!: PrismaClient;
let singleConnRuntimePrisma!: PrismaClient;
let ownerPrisma!: PrismaClient;
let ownerSecondConn!: PrismaClient;

beforeAll(async () => {
  runtimePrisma = new PrismaClient({
    datasources: { db: { url: TEST_DATABASE_URL } },
  });
  singleConnRuntimePrisma = new PrismaClient({
    datasources: { db: { url: withSingleConnectionLimit(TEST_DATABASE_URL) } },
  });
  ownerPrisma = new PrismaClient({
    datasources: { db: { url: DIRECT_URL } },
  });
  ownerSecondConn = new PrismaClient({
    datasources: { db: { url: DIRECT_URL } },
  });

  await Promise.all([
    runtimePrisma.$connect(),
    singleConnRuntimePrisma.$connect(),
    ownerPrisma.$connect(),
    ownerSecondConn.$connect(),
  ]);
});

afterAll(async () => {
  await Promise.allSettled([
    runtimePrisma?.$disconnect(),
    singleConnRuntimePrisma?.$disconnect(),
    ownerPrisma?.$disconnect(),
    ownerSecondConn?.$disconnect(),
  ]);
});

async function pollUntilWaitingOnLock(
  waitingBackendPid: number,
  blockingBackendPid: number,
  timeoutMs = 5_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await ownerPrisma.$queryRaw<
      Array<{ waitEventType: string | null; blockingPids: number[] }>
    >`
      SELECT
        sa.wait_event_type AS "waitEventType",
        pg_blocking_pids(${waitingBackendPid}::int) AS "blockingPids"
      FROM pg_stat_activity sa
      WHERE sa.pid = ${waitingBackendPid}::int
    `;
    const row = rows[0];
    if (
      row &&
      row.waitEventType === 'Lock' &&
      Array.isArray(row.blockingPids) &&
      row.blockingPids.includes(blockingBackendPid)
    ) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

describe('Live PostgreSQL erp_app_user FORCE RLS, SQL constraints & triggers', () => {
  it('1. connects strictly as least-privilege erp_app_user with NOBYPASSRLS and passes validateLiveDatabaseCatalog()', async () => {
    const roleRows = await runtimePrisma.$queryRaw<
      Array<{
        currentUser: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
        planCacheMode: string | null;
      }>
    >`
      SELECT
        current_user::text AS "currentUser",
        r.rolsuper,
        r.rolbypassrls,
        r.rolcreaterole,
        r.rolcreatedb,
        pg_catalog.current_setting('plan_cache_mode', true) AS "planCacheMode"
      FROM pg_catalog.pg_roles r
      WHERE r.rolname = current_user
    `;

    expect(roleRows[0]).toEqual({
      currentUser: 'erp_app_user',
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
      planCacheMode: 'force_custom_plan',
    });

    const catalogResult = await validateLiveDatabaseCatalog(ownerPrisma);
    expect(catalogResult.errors).toEqual([]);
    expect(catalogResult.ok).toBe(true);
  });

  it('2. fails closed on missing, invalid, non-existent, and role-spoofed tenant contexts', async () => {
    const unauthVehicles = await runtimePrisma.vehicle.findMany();
    expect(unauthVehicles).toHaveLength(0);

    const helperRows = await runtimePrisma.$queryRaw<
      Array<{ orgId: string | null; userId: string | null }>
    >`
      SELECT
        "shared"."current_org_id"()::text AS "orgId",
        "shared"."current_user_id"()::text AS "userId"
    `;
    expect(helperRows[0]).toEqual({ orgId: null, userId: null });

    await expect(
      withTenantTransaction(
        runtimePrisma,
        {
          organizationId: 'not-a-uuid',
          userId: MECHANIC_USER,
          role: UserRole.HUNTER_MECHANIC,
        },
        async () => 'never',
      ),
    ).rejects.toMatchObject({ code: 'INVALID_TENANT_CONTEXT_INPUT' });

    await expect(
      withTenantTransaction(
        runtimePrisma,
        {
          organizationId: '00000000-0000-0000-0000-000000000099',
          userId: MECHANIC_USER,
          role: UserRole.HUNTER_MECHANIC,
        },
        async () => 'never',
      ),
    ).rejects.toMatchObject({ code: 'TENANT_CONTEXT_UNAUTHORIZED' });

    // Role escalation attempt: hunterMechanic spoofing ARCHITECT_CFO
    await expect(
      withTenantTransaction(
        runtimePrisma,
        {
          organizationId: SALVAGE_ORG,
          userId: MECHANIC_USER,
          role: UserRole.ARCHITECT_CFO,
        },
        async () => 'escalated',
      ),
    ).rejects.toMatchObject({ code: 'TENANT_CONTEXT_UNAUTHORIZED' });
  });

  it('3. enforces strict cross-tenant isolation across reads, writes, and composite tenant FKs', async () => {
    const salvageData = await withTenantTransaction(
      runtimePrisma,
      {
        organizationId: SALVAGE_ORG,
        userId: MECHANIC_USER,
        role: UserRole.HUNTER_MECHANIC,
      },
      async (tx) => {
        const vehicles = await tx.vehicle.findMany();
        const locations = await tx.storageLocation.findMany();
        return { vehicles, locations };
      },
    );

    expect(salvageData.vehicles.length).toBeGreaterThanOrEqual(2);
    expect(
      salvageData.vehicles.every((v) => v.organizationId === SALVAGE_ORG),
    ).toBe(true);
    expect(
      salvageData.locations.some((l) => l.siteCode === 'BROCK'),
    ).toBe(false);

    // Cannabis nursery tech sees Brockville locations and ZERO salvage rows
    await withTenantTransaction(
      runtimePrisma,
      {
        organizationId: CANNABIS_ORG,
        userId: NURSERY_TECH,
        role: UserRole.NURSERY_CULTIVATION_TECH,
      },
      async (tx) => {
        const vehicles = await tx.vehicle.findMany();
        const parts = await tx.part.findMany();
        const locations = await tx.storageLocation.findMany();
        expect(vehicles).toHaveLength(0);
        expect(parts).toHaveLength(0);
        expect(
          locations.every((l) => l.organizationId === CANNABIS_ORG),
        ).toBe(true);
      },
    );

    // Cross-tenant write rejected by RLS WITH CHECK (separate tx to avoid 25P02 aborted-tx state)
    await expect(
      withTenantTransaction(
        runtimePrisma,
        {
          organizationId: CANNABIS_ORG,
          userId: NURSERY_TECH,
          role: UserRole.NURSERY_CULTIVATION_TECH,
        },
        async (tx) =>
          tx.part.create({
            data: {
              id: randomUUID(),
              organizationId: SALVAGE_ORG,
              qrSkuCode: `BAD-CROSS-${randomUUID().slice(0, 8)}`,
              donorVehicleId: PHASE1A_SEED_IDS.vehicles.donorCrv2018,
              strippedByUserId: MECHANIC_USER,
              custodyState: PartCustodyState.SHELVED_ORIGIN_CONTAINER,
              availabilityState: InventoryAvailabilityState.AVAILABLE,
              ebaySyncState: EbaySyncState.NOT_LISTED,
              classifiedsSyncState: ClassifiedsSyncState.NOT_POSTED,
              complianceState: PartComplianceState.CLEARED_FOR_SALE,
              partCategoryName: 'Alternator',
              steeringSideCompatibility: SteeringSideCompatibility.UNIVERSAL,
              tdgHazmatCode: TdgHazmatCode.NONE,
              oemPartNumbers: ['31100-5LA-A01'],
              interchangePartNumbers: [],
              suggestedHsCode: '8511.50',
              araGrade: AraConditionGradeEnum.GRADE_A,
              araDamageCode: '00',
              weightKg: 5,
              storageLocationId: PHASE1A_SEED_IDS.locations.KEMP_C01,
              allocatedCostBasisCadMinor: 1000,
              retailPriceCadMinor: 5000,
            },
          }),
      ),
    ).rejects.toThrow();

    // Cross-tenant composite FK rejected even if organizationId matches CANNABIS_ORG
    await expect(
      withTenantTransaction(
        runtimePrisma,
        {
          organizationId: CANNABIS_ORG,
          userId: NURSERY_TECH,
          role: UserRole.NURSERY_CULTIVATION_TECH,
        },
        async (tx) =>
          tx.part.create({
            data: {
              id: randomUUID(),
              organizationId: CANNABIS_ORG,
              qrSkuCode: `BAD-FK-${randomUUID().slice(0, 8)}`,
              donorVehicleId: PHASE1A_SEED_IDS.vehicles.donorCrv2018,
              strippedByUserId: NURSERY_TECH,
              custodyState: PartCustodyState.SHELVED_ORIGIN_CONTAINER,
              availabilityState: InventoryAvailabilityState.AVAILABLE,
              ebaySyncState: EbaySyncState.NOT_LISTED,
              classifiedsSyncState: ClassifiedsSyncState.NOT_POSTED,
              complianceState: PartComplianceState.CLEARED_FOR_SALE,
              partCategoryName: 'Alternator',
              steeringSideCompatibility: SteeringSideCompatibility.UNIVERSAL,
              tdgHazmatCode: TdgHazmatCode.NONE,
              oemPartNumbers: ['31100-5LA-A01'],
              interchangePartNumbers: [],
              suggestedHsCode: '8511.50',
              araGrade: AraConditionGradeEnum.GRADE_A,
              araDamageCode: '00',
              weightKg: 5,
              storageLocationId: PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2,
              allocatedCostBasisCadMinor: 1000,
              retailPriceCadMinor: 5000,
            },
          }),
      ),
    ).rejects.toThrow();
  });

  it('4. immediately denies seeded revoked memberships and live mid-session revocations', async () => {
    await expect(
      withTenantTransaction(
        runtimePrisma,
        {
          organizationId: SALVAGE_ORG,
          userId: REVOKED_USER,
          role: UserRole.HUNTER_MECHANIC,
        },
        async () => 'should-fail',
      ),
    ).rejects.toMatchObject({ code: 'TENANT_CONTEXT_UNAUTHORIZED' });

    const tempUserId = randomUUID();
    const tempMembershipId = randomUUID();
    await ownerPrisma.user.create({
      data: {
        id: tempUserId,
        email: `ephemeral-${tempUserId.slice(0, 8)}@seed.local`,
        fullName: 'Ephemeral Contractor',
        role: UserRole.HUNTER_MECHANIC,
        isActive: true,
      },
    });
    await ownerPrisma.organizationMembership.create({
      data: {
        id: tempMembershipId,
        organizationId: SALVAGE_ORG,
        userId: tempUserId,
        role: UserRole.HUNTER_MECHANIC,
        isActive: true,
      },
    });

    try {
      const beforeRevoke = await withTenantTransaction(
        runtimePrisma,
        {
          organizationId: SALVAGE_ORG,
          userId: tempUserId,
          role: UserRole.HUNTER_MECHANIC,
        },
        async (tx) => tx.organization.findMany({ select: { id: true } }),
      );
      expect(beforeRevoke).toHaveLength(1);

      await ownerPrisma.organizationMembership.update({
        where: { id: tempMembershipId },
        data: {
          isActive: false,
          deactivatedAt: new Date(),
          revocationReason: 'Integration test live revocation',
        },
      });

      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: SALVAGE_ORG,
            userId: tempUserId,
            role: UserRole.HUNTER_MECHANIC,
          },
          async () => 'denied-immediately',
        ),
      ).rejects.toMatchObject({ code: 'TENANT_CONTEXT_UNAUTHORIZED' });
    } finally {
      await ownerPrisma.organizationMembership.delete({
        where: { id: tempMembershipId },
      });
      await ownerPrisma.user.delete({ where: { id: tempUserId } });
    }
  });

  it('5. enforces shared.User RLS firewall and column-level least-privilege grants', async () => {
    await withTenantTransaction(
      runtimePrisma,
      {
        organizationId: SALVAGE_ORG,
        userId: MECHANIC_USER,
        role: UserRole.HUNTER_MECHANIC,
      },
      async (tx) => {
        const users = await tx.user.findMany({ select: { id: true, fullName: true } });
        const userIds = new Set(users.map((u) => u.id));
        expect(userIds.has(MECHANIC_USER)).toBe(true);
        expect(userIds.has(STRIPPER_USER)).toBe(true);
        // Historical inactive co-member in same org remains visible for FK integrity
        expect(userIds.has(REVOKED_USER)).toBe(true);
        // Cannabis-only users cannot be enumerated
        expect(userIds.has(CANNABIS_QAP)).toBe(false);
        expect(userIds.has(NURSERY_TECH)).toBe(false);
      },
    );

    const mechanicCtx = {
      organizationId: SALVAGE_ORG,
      userId: MECHANIC_USER,
      role: UserRole.HUNTER_MECHANIC,
    };

    // Cannot update another user's profile
    await expect(
      withTenantTransaction(runtimePrisma, mechanicCtx, async (tx) =>
        tx.user.update({
          where: { id: STRIPPER_USER },
          data: { fullName: 'Cross-user overwrite' },
        }),
      ),
    ).rejects.toThrow();

    // Cannot update privileged role or isActive columns on own row (42501 privilege error)
    await expect(
      withTenantTransaction(runtimePrisma, mechanicCtx, async (tx) =>
        tx.user.update({
          where: { id: MECHANIC_USER },
          data: { role: UserRole.ARCHITECT_CFO },
        }),
      ),
    ).rejects.toThrow();

    await expect(
      withTenantTransaction(runtimePrisma, mechanicCtx, async (tx) =>
        tx.user.update({
          where: { id: MECHANIC_USER },
          data: { isActive: false },
        }),
      ),
    ).rejects.toThrow();

    // Cannot INSERT or DELETE shared.User
    await expect(
      withTenantTransaction(runtimePrisma, mechanicCtx, async (tx) =>
        tx.user.create({
          data: {
            id: randomUUID(),
            email: 'forged@seed.local',
            fullName: 'Forged User',
            role: UserRole.ARCHITECT_CFO,
          },
        }),
      ),
    ).rejects.toThrow();

    // Allowed self-profile update succeeds and restores original fullName cleanly
    await withTenantTransaction(
      runtimePrisma,
      {
        organizationId: SALVAGE_ORG,
        userId: MECHANIC_USER,
        role: UserRole.HUNTER_MECHANIC,
      },
      async (tx) => {
        const updated = await tx.user.update({
          where: { id: MECHANIC_USER },
          data: { fullName: 'Seed Hunter Mechanic (Updated)' },
          select: { fullName: true },
        });
        expect(updated.fullName).toBe('Seed Hunter Mechanic (Updated)');

        await tx.user.update({
          where: { id: MECHANIC_USER },
          data: { fullName: 'Seed Hunter Mechanic' },
        });
      },
    );
  });

  it('6. runs withAuthBootstrapTransaction without 42P17 RLS recursion and enforces CFO org boundary', async () => {
    const cfoWorkspaces = await withAuthBootstrapTransaction(
      runtimePrisma,
      CFO_USER,
      async (tx) => {
        const memberships = await tx.organizationMembership.findMany({
          where: { isActive: true },
          select: { organizationId: true, role: true },
        });
        const orgs = await tx.organization.findMany({
          select: { id: true, slug: true },
        });
        // Tenant tables remain isolated with 0 rows inside bootstrap context
        const vehicles = await tx.vehicle.findMany();
        expect(vehicles).toHaveLength(0);
        return { memberships, orgs };
      },
    );

    expect(cfoWorkspaces.memberships).toHaveLength(2);
    expect(cfoWorkspaces.orgs).toHaveLength(2);

    const revokedMemberships = await withAuthBootstrapTransaction(
      runtimePrisma,
      REVOKED_USER,
      async (tx) =>
        tx.organizationMembership.findMany({ where: { isActive: true } }),
    );
    expect(revokedMemberships).toHaveLength(0);

    // CFO scoped to CANNABIS_ORG sees zero salvage vehicles
    await withTenantTransaction(
      runtimePrisma,
      {
        organizationId: CANNABIS_ORG,
        userId: CFO_USER,
        role: UserRole.ARCHITECT_CFO,
      },
      async (tx) => {
        expect(await tx.vehicle.findMany()).toHaveLength(0);
      },
    );
  });

  it('7. reuses nested Prisma.TransactionClient for identical context and rejects mismatched org/user/role', async () => {
    await withTenantTransaction(
      runtimePrisma,
      {
        organizationId: SALVAGE_ORG,
        userId: MECHANIC_USER,
        role: UserRole.HUNTER_MECHANIC,
      },
      async (tx) => {
        const nestedCount = await withTenantTransaction(
          tx,
          {
            organizationId: SALVAGE_ORG.toUpperCase(),
            userId: MECHANIC_USER.toUpperCase(),
            role: UserRole.HUNTER_MECHANIC,
          },
          async (innerTx) => innerTx.vehicle.count(),
        );
        expect(nestedCount).toBeGreaterThanOrEqual(2);

        await expect(
          withTenantTransaction(
            tx,
            {
              organizationId: CANNABIS_ORG,
              userId: MECHANIC_USER,
              role: UserRole.HUNTER_MECHANIC,
            },
            async () => 'switch-org-denied',
          ),
        ).rejects.toMatchObject({ code: 'NESTED_TENANT_CONTEXT_MISMATCH' });

        await expect(
          withTenantTransaction(
            tx,
            {
              organizationId: SALVAGE_ORG,
              userId: CFO_USER,
              role: UserRole.ARCHITECT_CFO,
            },
            async () => 'switch-user-denied',
          ),
        ).rejects.toMatchObject({ code: 'NESTED_TENANT_CONTEXT_MISMATCH' });
      },
    );
  });

  it('8. isolates pooled connections across sequential reuse, rollbacks, and concurrent requests', async () => {
    const pid1 = await withTenantTransaction(
      singleConnRuntimePrisma,
      {
        organizationId: SALVAGE_ORG,
        userId: CFO_USER,
        role: UserRole.ARCHITECT_CFO,
      },
      async (tx) => {
        const r = await tx.$queryRaw<Array<{ pid: number }>>`
          SELECT pg_backend_pid()::int AS pid
        `;
        return r[0]?.pid;
      },
    );

    // Cause deliberate rollback on single-connection pool
    await expect(
      withTenantTransaction(
        singleConnRuntimePrisma,
        {
          organizationId: SALVAGE_ORG,
          userId: CFO_USER,
          role: UserRole.ARCHITECT_CFO,
        },
        async () => {
          throw new Error('forced rollback');
        },
      ),
    ).rejects.toThrow('forced rollback');

    const postRollbackCheck = await singleConnRuntimePrisma.$queryRaw<
      Array<{ pid: number; orgId: string | null }>
    >`
      SELECT
        pg_backend_pid()::int AS pid,
        "shared"."current_org_id"()::text AS "orgId"
    `;
    expect(postRollbackCheck[0]?.pid).toBe(pid1);
    expect(postRollbackCheck[0]?.orgId).toBeNull();

    // Concurrent salvage and cannabis transactions remain strictly isolated
    const [salvageVehicles, cannabisVehicles] = await Promise.all([
      withTenantTransaction(
        runtimePrisma,
        {
          organizationId: SALVAGE_ORG,
          userId: MECHANIC_USER,
          role: UserRole.HUNTER_MECHANIC,
        },
        async (tx) => tx.vehicle.count(),
      ),
      withTenantTransaction(
        runtimePrisma,
        {
          organizationId: CANNABIS_ORG,
          userId: NURSERY_TECH,
          role: UserRole.NURSERY_CULTIVATION_TECH,
        },
        async (tx) => tx.vehicle.count(),
      ),
    ]);
    expect(salvageVehicles).toBeGreaterThanOrEqual(2);
    expect(cannabisVehicles).toBe(0);
  });

  it('9. enforces append-only immutability, CustodyEvent/CashCustodyTransfer protections, and full 7x7 SaleTransaction settlement transition matrix', async () => {
    const uniqueSuffix = randomUUID().slice(0, 8);

    // CustodyEvent, AuditLog, ScrapComponentLog immutability
    const custodyId = await withTenantTransaction(
      runtimePrisma,
      {
        organizationId: SALVAGE_ORG,
        userId: CFO_USER,
        role: UserRole.ARCHITECT_CFO,
      },
      async (tx) => {
        const custody = await tx.custodyEvent.create({
          data: {
            id: randomUUID(),
            organizationId: SALVAGE_ORG,
            partId: PHASE1A_SEED_IDS.parts.alternator,
            actorUserId: CFO_USER,
            idempotencyKey: `TEST_IMMUT_${uniqueSuffix}`,
            toLocationBarcode: PHASE1A_SEED_IDS.locations.KEMP_C01,
            expectedVersion: 1,
            deviceTimestamp: new Date(),
          },
        });
        return custody.id;
      },
    );

    await expect(
      withTenantTransaction(
        runtimePrisma,
        {
          organizationId: SALVAGE_ORG,
          userId: CFO_USER,
          role: UserRole.ARCHITECT_CFO,
        },
        async (tx) =>
          tx.custodyEvent.update({
            where: { id: custodyId },
            data: { toLocationBarcode: 'TAMPERED' },
          }),
      ),
    ).rejects.toThrow();

    await expect(
      withTenantTransaction(
        runtimePrisma,
        {
          organizationId: SALVAGE_ORG,
          userId: CFO_USER,
          role: UserRole.ARCHITECT_CFO,
        },
        async (tx) => tx.custodyEvent.delete({ where: { id: custodyId } }),
      ),
    ).rejects.toThrow();

    const states = Object.values(PaymentSettlementState);
    const allowedTransitions = new Map<
      PaymentSettlementState,
      Set<PaymentSettlementState>
    >([
      [
        PaymentSettlementState.SALE_RECORDED,
        new Set([
          PaymentSettlementState.SALE_RECORDED,
          PaymentSettlementState.PAYMENT_INITIATED,
          PaymentSettlementState.MARKETPLACE_PAYOUT_PENDING,
          PaymentSettlementState.BANK_SETTLEMENT_CONFIRMED, // only when VERIFIED_BANK_WIRE
          PaymentSettlementState.REFUNDED_OR_CHARGED_BACK,
        ]),
      ],
      [
        PaymentSettlementState.PAYMENT_INITIATED,
        new Set([
          PaymentSettlementState.PAYMENT_INITIATED,
          PaymentSettlementState.PAYMENT_CONFIRMED,
          PaymentSettlementState.BANK_SETTLEMENT_PENDING,
          PaymentSettlementState.BANK_SETTLEMENT_CONFIRMED, // only when VERIFIED_BANK_WIRE
          PaymentSettlementState.REFUNDED_OR_CHARGED_BACK,
        ]),
      ],
      [
        PaymentSettlementState.MARKETPLACE_PAYOUT_PENDING,
        new Set([
          PaymentSettlementState.MARKETPLACE_PAYOUT_PENDING,
          PaymentSettlementState.BANK_SETTLEMENT_PENDING,
          PaymentSettlementState.BANK_SETTLEMENT_CONFIRMED,
          PaymentSettlementState.REFUNDED_OR_CHARGED_BACK,
        ]),
      ],
      [
        PaymentSettlementState.PAYMENT_CONFIRMED,
        new Set([
          PaymentSettlementState.PAYMENT_CONFIRMED,
          PaymentSettlementState.BANK_SETTLEMENT_CONFIRMED, // only when prior paymentMethod == VERIFIED_BANK_WIRE
          PaymentSettlementState.REFUNDED_OR_CHARGED_BACK,
        ]),
      ],
      [
        PaymentSettlementState.BANK_SETTLEMENT_PENDING,
        new Set([
          PaymentSettlementState.BANK_SETTLEMENT_PENDING,
          PaymentSettlementState.BANK_SETTLEMENT_CONFIRMED,
          PaymentSettlementState.REFUNDED_OR_CHARGED_BACK,
        ]),
      ],
      [
        PaymentSettlementState.BANK_SETTLEMENT_CONFIRMED,
        new Set([
          PaymentSettlementState.BANK_SETTLEMENT_CONFIRMED,
          PaymentSettlementState.REFUNDED_OR_CHARGED_BACK,
        ]),
      ],
      [
        PaymentSettlementState.REFUNDED_OR_CHARGED_BACK,
        new Set([PaymentSettlementState.REFUNDED_OR_CHARGED_BACK]),
      ],
    ]);

    const createSaleFixtureForState = async (
      initialState: PaymentSettlementState,
      paymentMethod: string,
      tag: string,
    ) => {
      const saleId = randomUUID();
      const baseData = {
        id: saleId,
        organizationId: SALVAGE_ORG,
        receiptNumber: `TST-${tag}-${randomUUID().slice(0, 8)}`,
        marketNode: SaleMarketNode.DOMESTIC_ORIGIN,
        domesticChannel: DomesticSaleChannel.LOCAL_WALK_IN_CASH,
        deliveryMethod: 'IN_PERSON_PICKUP',
        destinationCountryCode: 'CA',
        destinationProvinceOrState: 'ON',
        buyerName: 'Matrix Tester',
        soldByUserId: MECHANIC_USER,
        verifiedByAdminId: CFO_USER,
        paymentCurrency: CurrencyCode.CAD,
        subtotalMinor: 10_000,
        taxCollectionMode: TaxCollectionMode.DIRECT_SELLER_COLLECTED,
        appliedTaxJurisdiction: 'CA-ON',
        appliedTaxRateBps: 1300,
        taxOrVatMinor: 1_300,
        grossCollectedMinor: 11_300,
        netRealizedCadMinor: 10_000,
        paymentMethod,
        paymentProofStorageKey: `evidence/${tag}.png`,
      };

      const stateFields =
        initialState === PaymentSettlementState.PAYMENT_CONFIRMED
          ? {
              paymentSettlementState: initialState,
              cashCustodyState: CashCustodyState.HELD_IN_OPERATOR_FLOAT,
              paymentConfirmedAt: new Date(),
            }
          : initialState === PaymentSettlementState.BANK_SETTLEMENT_CONFIRMED
            ? {
                paymentSettlementState: initialState,
                cashCustodyState: CashCustodyState.SETTLED_ORIGIN_CORP_BANK,
                paymentConfirmedAt: new Date(),
                bankSettledAt: new Date(),
                bankDepositReference: `DEP-${tag}`,
              }
            : {
                paymentSettlementState: initialState,
                cashCustodyState: CashCustodyState.PENDING_EXTERNAL_RECEIVABLE,
              };

      await withTenantTransaction(
        runtimePrisma,
        {
          organizationId: SALVAGE_ORG,
          userId: CFO_USER,
          role: UserRole.ARCHITECT_CFO,
        },
        async (tx) => {
          await tx.saleTransaction.create({
            data: { ...baseData, ...stateFields },
          });
        },
      );
      return saleId;
    };

    const buildPatchForTarget = (target: PaymentSettlementState) => {
      if (target === PaymentSettlementState.PAYMENT_CONFIRMED) {
        return {
          paymentSettlementState: target,
          cashCustodyState: CashCustodyState.HELD_IN_OPERATOR_FLOAT,
          paymentConfirmedAt: new Date(),
          bankSettledAt: null,
        };
      }
      if (target === PaymentSettlementState.BANK_SETTLEMENT_CONFIRMED) {
        return {
          paymentSettlementState: target,
          cashCustodyState: CashCustodyState.SETTLED_ORIGIN_CORP_BANK,
          paymentConfirmedAt: new Date(),
          bankSettledAt: new Date(),
          bankDepositReference: `DEP-${randomUUID().slice(0, 6)}`,
        };
      }
      if (target === PaymentSettlementState.REFUNDED_OR_CHARGED_BACK) {
        return {
          paymentSettlementState: target,
          isVoidedOrReversed: true,
          voidReason: 'Matrix refund test',
        };
      }
      return {
        paymentSettlementState: target,
        cashCustodyState: CashCustodyState.PENDING_EXTERNAL_RECEIVABLE,
        bankSettledAt: null,
      };
    };

    // Exhaustive 7x7 transition matrix checks
    for (const fromState of states) {
      if (fromState === PaymentSettlementState.REFUNDED_OR_CHARGED_BACK) {
        // Verify cannot INSERT directly into REFUNDED_OR_CHARGED_BACK
        await expect(
          withTenantTransaction(
            runtimePrisma,
            {
              organizationId: SALVAGE_ORG,
              userId: CFO_USER,
              role: UserRole.ARCHITECT_CFO,
            },
            async (tx) => {
              await tx.saleTransaction.create({
                data: {
                  id: randomUUID(),
                  organizationId: SALVAGE_ORG,
                  receiptNumber: `TST-BAD-START-${randomUUID().slice(0, 8)}`,
                  marketNode: SaleMarketNode.DOMESTIC_ORIGIN,
                  domesticChannel: DomesticSaleChannel.LOCAL_WALK_IN_CASH,
                  buyerName: 'Bad Start',
                  soldByUserId: MECHANIC_USER,
                  verifiedByAdminId: CFO_USER,
                  paymentCurrency: CurrencyCode.CAD,
                  subtotalMinor: 1000,
                  taxOrVatMinor: 130,
                  grossCollectedMinor: 1130,
                  netRealizedCadMinor: 1000,
                  paymentMethod: 'CASH',
                  paymentSettlementState:
                    PaymentSettlementState.REFUNDED_OR_CHARGED_BACK,
                  cashCustodyState: CashCustodyState.PENDING_EXTERNAL_RECEIVABLE,
                  isVoidedOrReversed: true,
                  voidReason: 'Invalid start',
                  paymentProofStorageKey: 'evidence/bad.png',
                },
              });
            },
          ),
        ).rejects.toThrow();

        // Create SALE_RECORDED -> REFUNDED_OR_CHARGED_BACK then test outgoing from terminal
        for (const toState of states) {
          if (toState === PaymentSettlementState.REFUNDED_OR_CHARGED_BACK) {
            continue;
          }
          const termId = await createSaleFixtureForState(
            PaymentSettlementState.SALE_RECORDED,
            'CASH',
            'term',
          );
          await expect(
            withTenantTransaction(
              runtimePrisma,
              {
                organizationId: SALVAGE_ORG,
                userId: CFO_USER,
                role: UserRole.ARCHITECT_CFO,
              },
              async (tx) => {
                await tx.saleTransaction.update({
                  where: { id: termId },
                  data: buildPatchForTarget(
                    PaymentSettlementState.REFUNDED_OR_CHARGED_BACK,
                  ),
                });
                await tx.saleTransaction.update({
                  where: { id: termId },
                  data: buildPatchForTarget(toState),
                });
              },
            ),
          ).rejects.toThrow();
        }
        continue;
      }

      for (const toState of states) {
        const paymentMethod =
          toState === PaymentSettlementState.BANK_SETTLEMENT_CONFIRMED &&
          (fromState === PaymentSettlementState.SALE_RECORDED ||
            fromState === PaymentSettlementState.PAYMENT_INITIATED ||
            fromState === PaymentSettlementState.PAYMENT_CONFIRMED)
            ? 'VERIFIED_BANK_WIRE'
            : fromState === PaymentSettlementState.BANK_SETTLEMENT_CONFIRMED
              ? 'VERIFIED_BANK_WIRE'
              : 'CASH';

        const saleId = await createSaleFixtureForState(
          fromState,
          paymentMethod,
          `m-${fromState.slice(0, 4)}-${toState.slice(0, 4)}`,
        );

        const isAllowed = allowedTransitions.get(fromState)?.has(toState) ?? false;
        const attempt = withTenantTransaction(
          runtimePrisma,
          {
            organizationId: SALVAGE_ORG,
            userId: CFO_USER,
            role: UserRole.ARCHITECT_CFO,
          },
          async (tx) =>
            tx.saleTransaction.update({
              where: { id: saleId },
              data: buildPatchForTarget(toState),
              select: { paymentSettlementState: true },
            }),
        );

        if (isAllowed) {
          await expect(attempt).resolves.toMatchObject({
            paymentSettlementState: toState,
          });
        } else {
          await expect(attempt).rejects.toThrow();
        }
      }
    }

    // Refund trigger automatically releases SaleTransactionPartItem.isActiveSale lock
    const partSaleId = randomUUID();
    const ephemeralPartId = randomUUID();
    await withTenantTransaction(
      runtimePrisma,
      {
        organizationId: SALVAGE_ORG,
        userId: CFO_USER,
        role: UserRole.ARCHITECT_CFO,
      },
      async (tx) => {
        await tx.part.create({
          data: {
            id: ephemeralPartId,
            organizationId: SALVAGE_ORG,
            qrSkuCode: `PART-LOCK-${randomUUID().slice(0, 8)}`,
            donorVehicleId: PHASE1A_SEED_IDS.vehicles.donorCrv2018,
            strippedByUserId: MECHANIC_USER,
            custodyState: PartCustodyState.SHELVED_ORIGIN_CONTAINER,
            availabilityState: InventoryAvailabilityState.AVAILABLE,
            ebaySyncState: EbaySyncState.NOT_LISTED,
            classifiedsSyncState: ClassifiedsSyncState.NOT_POSTED,
            complianceState: PartComplianceState.CLEARED_FOR_SALE,
            partCategoryName: 'Starter',
            steeringSideCompatibility: SteeringSideCompatibility.UNIVERSAL,
            tdgHazmatCode: TdgHazmatCode.NONE,
            oemPartNumbers: [],
            interchangePartNumbers: [],
            suggestedHsCode: '8511.40',
            araGrade: AraConditionGradeEnum.GRADE_A,
            araDamageCode: '00',
            weightKg: 4,
            storageLocationId: PHASE1A_SEED_IDS.locations.KEMP_C01,
            allocatedCostBasisCadMinor: 500,
            retailPriceCadMinor: 4000,
          },
        });
        await tx.saleTransaction.create({
          data: {
            id: partSaleId,
            organizationId: SALVAGE_ORG,
            receiptNumber: `LOCK-${randomUUID().slice(0, 8)}`,
            marketNode: SaleMarketNode.DOMESTIC_ORIGIN,
            domesticChannel: DomesticSaleChannel.LOCAL_WALK_IN_CASH,
            buyerName: 'Lock Test Buyer',
            soldByUserId: MECHANIC_USER,
            verifiedByAdminId: CFO_USER,
            paymentCurrency: CurrencyCode.CAD,
            subtotalMinor: 4000,
            taxOrVatMinor: 520,
            grossCollectedMinor: 4520,
            netRealizedCadMinor: 4000,
            paymentMethod: 'CASH',
            paymentSettlementState: PaymentSettlementState.SALE_RECORDED,
            cashCustodyState: CashCustodyState.PENDING_EXTERNAL_RECEIVABLE,
            paymentProofStorageKey: 'evidence/lock.png',
          },
        });
        const item = await tx.saleTransactionPartItem.create({
          data: {
            id: randomUUID(),
            organizationId: SALVAGE_ORG,
            saleTransactionId: partSaleId,
            partId: ephemeralPartId,
            soldPriceMinor: 4000,
            isActiveSale: true,
          },
        });
        expect(item.isActiveSale).toBe(true);

        await tx.saleTransaction.update({
          where: { id: partSaleId },
          data: {
            paymentSettlementState:
              PaymentSettlementState.REFUNDED_OR_CHARGED_BACK,
            isVoidedOrReversed: true,
            voidReason: 'Released for resale',
          },
        });

        const released = await tx.saleTransactionPartItem.findUniqueOrThrow({
          where: { id: item.id },
        });
        expect(released.isActiveSale).toBe(false);
      },
    );
  });

  it('10. enforces RULE-TAX-HST-01 marketplace facilitator, zero-rated export, and ETA s.169(4) ITC gates', async () => {
    const cfoSalvageCtx = {
      organizationId: SALVAGE_ORG,
      userId: CFO_USER,
      role: UserRole.ARCHITECT_CFO,
    };

    // eBay order with non-zero seller-collected taxOrVatMinor rejected
    await expect(
      withTenantTransaction(runtimePrisma, cfoSalvageCtx, async (tx) =>
        tx.saleTransaction.create({
          data: {
            id: randomUUID(),
            organizationId: SALVAGE_ORG,
            receiptNumber: `TAX-EBAY-${randomUUID().slice(0, 8)}`,
            marketNode: SaleMarketNode.DOMESTIC_ORIGIN,
            domesticChannel: DomesticSaleChannel.EBAY_MOTORS_SHIPPED,
            deliveryMethod: 'SELLER_SHIPPED',
            buyerName: 'eBay Buyer',
            soldByUserId: MECHANIC_USER,
            verifiedByAdminId: CFO_USER,
            paymentCurrency: CurrencyCode.CAD,
            subtotalMinor: 10_000,
            taxCollectionMode: TaxCollectionMode.DIRECT_SELLER_COLLECTED,
            taxOrVatMinor: 1_300,
            grossCollectedMinor: 11_300,
            netRealizedCadMinor: 10_000,
            paymentMethod: 'EBAY_MANAGED_PAYOUT',
            paymentSettlementState:
              PaymentSettlementState.MARKETPLACE_PAYOUT_PENDING,
            cashCustodyState: CashCustodyState.PENDING_EXTERNAL_RECEIVABLE,
            paymentProofStorageKey: 'evidence/ebay-bad.png',
          },
        }),
      ),
    ).rejects.toThrow();

    // ZERO_RATED_EXPORT inside CA rejected
    await expect(
      withTenantTransaction(runtimePrisma, cfoSalvageCtx, async (tx) =>
        tx.saleTransaction.create({
          data: {
            id: randomUUID(),
            organizationId: SALVAGE_ORG,
            receiptNumber: `TAX-EXP-${randomUUID().slice(0, 8)}`,
            marketNode: SaleMarketNode.DOMESTIC_ORIGIN,
            domesticChannel: DomesticSaleChannel.LOCAL_WALK_IN_CASH,
            deliveryMethod: 'SELLER_SHIPPED',
            destinationCountryCode: 'CA',
            exportProofStorageKey: 'proof.pdf',
            buyerName: 'Domestic Buyer',
            soldByUserId: MECHANIC_USER,
            verifiedByAdminId: CFO_USER,
            paymentCurrency: CurrencyCode.CAD,
            subtotalMinor: 10_000,
            taxCollectionMode: TaxCollectionMode.ZERO_RATED_EXPORT,
            taxOrVatMinor: 0,
            grossCollectedMinor: 10_000,
            netRealizedCadMinor: 10_000,
            paymentMethod: 'VERIFIED_BANK_WIRE',
            paymentSettlementState:
              PaymentSettlementState.BANK_SETTLEMENT_CONFIRMED,
            cashCustodyState: CashCustodyState.SETTLED_ORIGIN_CORP_BANK,
            paymentConfirmedAt: new Date(),
            bankSettledAt: new Date(),
            bankDepositReference: 'WIRE-01',
            paymentProofStorageKey: 'evidence/exp-bad.png',
          },
        }),
      ),
    ).rejects.toThrow();

    // Valid eBay order succeeds, then unverified ITC claim is rejected
    const validEbayId = randomUUID();
    await withTenantTransaction(runtimePrisma, cfoSalvageCtx, async (tx) => {
      await tx.saleTransaction.create({
        data: {
          id: validEbayId,
          organizationId: SALVAGE_ORG,
          receiptNumber: `TAX-EBAY-OK-${randomUUID().slice(0, 8)}`,
          marketNode: SaleMarketNode.DOMESTIC_ORIGIN,
          domesticChannel: DomesticSaleChannel.EBAY_MOTORS_SHIPPED,
          deliveryMethod: 'SELLER_SHIPPED',
          destinationCountryCode: 'CA',
          destinationProvinceOrState: 'NS',
          buyerName: 'Nova Scotia eBay Buyer',
          soldByUserId: MECHANIC_USER,
          verifiedByAdminId: CFO_USER,
          paymentCurrency: CurrencyCode.CAD,
          subtotalMinor: 10_000,
          taxCollectionMode:
            TaxCollectionMode.MARKETPLACE_FACILITATOR_COLLECTED,
          appliedTaxJurisdiction: 'CA-NS',
          appliedTaxRateBps: 1400,
          taxOrVatMinor: 0,
          buyerTaxRemittedByPlatformMinor: 1_400,
          estimatedPlatformFeeTaxCadMinor: 195,
          itcReceivableCadMinor: 0,
          isFeeTaxInvoiceVerified: false,
          grossCollectedMinor: 10_000,
          netRealizedCadMinor: 8_500,
          paymentMethod: 'EBAY_MANAGED_PAYOUT',
          paymentSettlementState:
            PaymentSettlementState.MARKETPLACE_PAYOUT_PENDING,
          cashCustodyState: CashCustodyState.PENDING_EXTERNAL_RECEIVABLE,
          paymentProofStorageKey: 'evidence/ebay-ok.png',
        },
      });
    });

    await expect(
      withTenantTransaction(runtimePrisma, cfoSalvageCtx, async (tx) =>
        tx.saleTransaction.update({
          where: { id: validEbayId },
          data: { itcReceivableCadMinor: 195 },
        }),
      ),
    ).rejects.toThrow();
  });

  it('11. verifies dormant cannabis.ProductionRun SQL DDL triggers (unrounded 2.0% threshold & QAP membership) and DestructionLog CHECKs', async () => {
    const tag = randomUUID().slice(0, 8);
    const strainId = randomUUID();
    const runId = randomUUID();
    const runBoundaryId = randomUUID();
    const inputLotId = randomUUID();
    const outputLotId = randomUUID();
    const boundaryInputLotId = randomUUID();
    const boundaryOutputLotId = randomUUID();
    const brockLoc = PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2;

    await ownerPrisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        INSERT INTO "cannabis"."CannabisStrain" ("id", "organizationId", "name", "createdAt", "updatedAt")
        VALUES (${strainId}::uuid, ${CANNABIS_ORG}::uuid, ${`Strain-${tag}`}, NOW(), NOW())
      `;

      await tx.$queryRaw`
        INSERT INTO "cannabis"."CannabisLot" ("id", "organizationId", "lotBarcode", "strainId", "lotStage", "netMassTenthGrams", "storageLocationId", "complianceHold", "createdAt", "updatedAt")
        VALUES
          (${inputLotId}::uuid, ${CANNABIS_ORG}::uuid, ${`LOT-IN-${tag}`}, ${strainId}::uuid, 'FRESH_HARVEST', 100000, ${brockLoc}::uuid, false, NOW(), NOW()),
          (${outputLotId}::uuid, ${CANNABIS_ORG}::uuid, ${`LOT-OUT-${tag}`}, ${strainId}::uuid, 'BUBBLE_HASH_INTERMEDIATE', 97996, ${brockLoc}::uuid, false, NOW(), NOW()),
          (${boundaryInputLotId}::uuid, ${CANNABIS_ORG}::uuid, ${`LOT-BIN-${tag}`}, ${strainId}::uuid, 'FRESH_HARVEST', 2000, ${brockLoc}::uuid, false, NOW(), NOW()),
          (${boundaryOutputLotId}::uuid, ${CANNABIS_ORG}::uuid, ${`LOT-BOUT-${tag}`}, ${strainId}::uuid, 'BUBBLE_HASH_INTERMEDIATE', 1960, ${brockLoc}::uuid, false, NOW(), NOW())
      `;

      // 2004 / 100000 = 2.004%: rounds to 2.004 (or 2.00 in 2-decimal precision), trigger MUST still enforce exact > 2.0% check
      await tx.$queryRaw`
        INSERT INTO "cannabis"."ProductionRun" (
          "id", "organizationId", "runNumber", "runType", "status",
          "totalInputMassTenthGrams", "totalOutputMassTenthGrams", "processLossMassTenthGrams", "destroyedByproductMassTenthGrams", "unaccountedVarianceTenthGrams",
          "executedByUserId", "startedAt"
        )
        VALUES (
          ${runId}::uuid, ${CANNABIS_ORG}::uuid, ${`RUN-PREC-${tag}`}, 'SOLVENTLESS_ICE_WATER_HASH', 'IN_PROGRESS',
          100000, 97996, 0, 0, 2004,
          ${NURSERY_TECH}::uuid, NOW()
        )
      `;

      await tx.$queryRaw`
        INSERT INTO "cannabis"."ProductionRunInput" ("id", "organizationId", "productionRunId", "sourceLotId", "consumedMassTenthGrams")
        VALUES (${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${runId}::uuid, ${inputLotId}::uuid, 100000)
      `;
      await tx.$queryRaw`
        INSERT INTO "cannabis"."ProductionRunOutput" ("id", "organizationId", "productionRunId", "outputLotId", "yieldedMassTenthGrams")
        VALUES (${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${runId}::uuid, ${outputLotId}::uuid, 97996)
      `;
    });

    // Attempting FINALIZED without QAP sign-off fails due to strict > 2.0% check (2004 * 100 = 200400 > 100000 * 2)
    await expect(
      ownerPrisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          UPDATE "cannabis"."ProductionRun"
             SET "status" = 'FINALIZED', "requiresQapVarianceReview" = true, "completedAt" = NOW()
           WHERE "id" = ${runId}::uuid
        `;
      }),
    ).rejects.toThrow();

    // Salvage mechanic (non-QAP, non-org) cannot sign off on >2.0% variance hold
    await expect(
      ownerPrisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          UPDATE "cannabis"."ProductionRun"
             SET "status" = 'FINALIZED',
                 "requiresQapVarianceReview" = true,
                 "verifiedByQapUserId" = ${MECHANIC_USER}::uuid,
                 "qapVarianceReasonNote" = 'Invalid salvage user sign-off test',
                 "completedAt" = NOW()
           WHERE "id" = ${runId}::uuid
        `;
      }),
    ).rejects.toThrow();

    // Exact 2.000% (40 / 2000) succeeds without QAP override; Active CANNABIS_QAP_COMPLIANCE succeeds for runId
    await ownerPrisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        INSERT INTO "cannabis"."ProductionRun" (
          "id", "organizationId", "runNumber", "runType", "status",
          "totalInputMassTenthGrams", "totalOutputMassTenthGrams", "processLossMassTenthGrams", "destroyedByproductMassTenthGrams", "unaccountedVarianceTenthGrams",
          "executedByUserId", "startedAt"
        )
        VALUES (
          ${runBoundaryId}::uuid, ${CANNABIS_ORG}::uuid, ${`RUN-BND-${tag}`}, 'SOLVENTLESS_ICE_WATER_HASH', 'IN_PROGRESS',
          2000, 1960, 0, 0, 40,
          ${NURSERY_TECH}::uuid, NOW()
        )
      `;
      await tx.$queryRaw`
        INSERT INTO "cannabis"."ProductionRunInput" ("id", "organizationId", "productionRunId", "sourceLotId", "consumedMassTenthGrams")
        VALUES (${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${runBoundaryId}::uuid, ${boundaryInputLotId}::uuid, 2000)
      `;
      await tx.$queryRaw`
        INSERT INTO "cannabis"."ProductionRunOutput" ("id", "organizationId", "productionRunId", "outputLotId", "yieldedMassTenthGrams")
        VALUES (${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${runBoundaryId}::uuid, ${boundaryOutputLotId}::uuid, 1960)
      `;

      await tx.$queryRaw`
        UPDATE "cannabis"."ProductionRun"
           SET "status" = 'FINALIZED', "requiresQapVarianceReview" = false, "completedAt" = NOW()
         WHERE "id" = ${runBoundaryId}::uuid
      `;

      await tx.$queryRaw`
        UPDATE "cannabis"."ProductionRun"
           SET "status" = 'FINALIZED',
               "requiresQapVarianceReview" = true,
               "verifiedByQapUserId" = ${CANNABIS_QAP}::uuid,
               "qapVarianceReasonNote" = 'Verified moisture evaporation variance during press',
               "completedAt" = NOW()
         WHERE "id" = ${runId}::uuid
      `;
    });

    // DestructionLog OTHER_CANNABIS stream requires witnessUserId + evidencePhotoStorageKey
    await expect(
      ownerPrisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          INSERT INTO "cannabis"."CannabisDestructionLog" (
            "id", "organizationId", "lotId", "destructionStream", "destroyedNetMassTenthGrams",
            "destructionReason", "destructionMethod", "evidencePhotoStorageKey", "primaryUserId", "witnessUserId", "destroyedAt"
          )
          VALUES (
            ${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${inputLotId}::uuid, 'OTHER_CANNABIS', 100,
            'Spent extraction puck', 'GRIND_AND_CAT_LITTER', 'evidence/dest.jpg', ${NURSERY_TECH}::uuid, NULL, NOW()
          )
        `;
      }),
    ).rejects.toThrow();

    // CanonicalInventoryEvent is strictly append-only (DELETE rejected)
    const eventId = randomUUID();
    await ownerPrisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        INSERT INTO "cannabis"."CanonicalInventoryEvent" (
          "id", "organizationId", "cannabisLotId", "eventType", "ctlsReportingCategory",
          "netMassTenthGrams", "recordedByUserId", "idempotencyKey", "occurredAt"
        )
        VALUES (
          ${eventId}::uuid, ${CANNABIS_ORG}::uuid, ${inputLotId}::uuid, 'PROCESS_LOSS', 'FRESH_CANNABIS',
          0, ${CANNABIS_QAP}::uuid, ${`IDEM-${tag}`}, NOW()
        )
      `;
    });

    await expect(
      ownerPrisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          DELETE FROM "cannabis"."CanonicalInventoryEvent" WHERE "id" = ${eventId}::uuid
        `;
      }),
    ).rejects.toThrow();
  });

  it('12. proves two-connection FOR UPDATE child/finalizer lock serialization in both lock acquisition orderings', async () => {
    const tag = randomUUID().slice(0, 8);
    const strainId = randomUUID();
    const runA = randomUUID();
    const runB = randomUUID();
    const lotA1 = randomUUID();
    const lotA2 = randomUUID();
    const lotAOut = randomUUID();
    const lotB1 = randomUUID();
    const lotB2 = randomUUID();
    const lotBOut = randomUUID();
    const brockLoc = PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2;

    await ownerPrisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        INSERT INTO "cannabis"."CannabisStrain" ("id", "organizationId", "name", "createdAt", "updatedAt")
        VALUES (${strainId}::uuid, ${CANNABIS_ORG}::uuid, ${`LockStrain-${tag}`}, NOW(), NOW())
      `;
      await tx.$queryRaw`
        INSERT INTO "cannabis"."CannabisLot" ("id", "organizationId", "lotBarcode", "strainId", "lotStage", "netMassTenthGrams", "storageLocationId", "complianceHold", "createdAt", "updatedAt")
        VALUES
          (${lotA1}::uuid, ${CANNABIS_ORG}::uuid, ${`LA1-${tag}`}, ${strainId}::uuid, 'FRESH_HARVEST', 1000, ${brockLoc}::uuid, false, NOW(), NOW()),
          (${lotA2}::uuid, ${CANNABIS_ORG}::uuid, ${`LA2-${tag}`}, ${strainId}::uuid, 'FRESH_HARVEST', 1000, ${brockLoc}::uuid, false, NOW(), NOW()),
          (${lotAOut}::uuid, ${CANNABIS_ORG}::uuid, ${`LAO-${tag}`}, ${strainId}::uuid, 'DRIED_FLOWER', 1000, ${brockLoc}::uuid, false, NOW(), NOW()),
          (${lotB1}::uuid, ${CANNABIS_ORG}::uuid, ${`LB1-${tag}`}, ${strainId}::uuid, 'FRESH_HARVEST', 1000, ${brockLoc}::uuid, false, NOW(), NOW()),
          (${lotB2}::uuid, ${CANNABIS_ORG}::uuid, ${`LB2-${tag}`}, ${strainId}::uuid, 'FRESH_HARVEST', 1000, ${brockLoc}::uuid, false, NOW(), NOW()),
          (${lotBOut}::uuid, ${CANNABIS_ORG}::uuid, ${`LBO-${tag}`}, ${strainId}::uuid, 'DRIED_FLOWER', 1000, ${brockLoc}::uuid, false, NOW(), NOW())
      `;
      await tx.$queryRaw`
        INSERT INTO "cannabis"."ProductionRun" (
          "id", "organizationId", "runNumber", "runType", "status",
          "totalInputMassTenthGrams", "totalOutputMassTenthGrams", "processLossMassTenthGrams", "destroyedByproductMassTenthGrams", "unaccountedVarianceTenthGrams",
          "executedByUserId", "startedAt"
        )
        VALUES
          (${runA}::uuid, ${CANNABIS_ORG}::uuid, ${`RUN-A-${tag}`}, 'DRYING_CURING', 'IN_PROGRESS', 1000, 1000, 0, 0, 0, ${NURSERY_TECH}::uuid, NOW()),
          (${runB}::uuid, ${CANNABIS_ORG}::uuid, ${`RUN-B-${tag}`}, 'DRYING_CURING', 'IN_PROGRESS', 1000, 1000, 0, 0, 0, ${NURSERY_TECH}::uuid, NOW())
      `;
      await tx.$queryRaw`
        INSERT INTO "cannabis"."ProductionRunInput" ("id", "organizationId", "productionRunId", "sourceLotId", "consumedMassTenthGrams")
        VALUES
          (${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${runA}::uuid, ${lotA1}::uuid, 1000),
          (${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${runB}::uuid, ${lotB1}::uuid, 1000)
      `;
      await tx.$queryRaw`
        INSERT INTO "cannabis"."ProductionRunOutput" ("id", "organizationId", "productionRunId", "outputLotId", "yieldedMassTenthGrams")
        VALUES
          (${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${runA}::uuid, ${lotAOut}::uuid, 1000),
          (${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${runB}::uuid, ${lotBOut}::uuid, 1000)
      `;
    });

    // Ordering A: Finalizer holds parent lock first -> child insert waits -> finalizer commits -> child fails with parent FINALIZED
    let releaseConn1!: () => void;
    let resolveConn1Locked!: (pid: number) => void;
    const conn1Locked = new Promise<number>((resolve) => {
      resolveConn1Locked = resolve;
    });
    const conn1TxPromise = ownerSecondConn.$transaction(async (tx2) => {
      const pidRows = await tx2.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid()::int AS pid
      `;
      await tx2.$queryRaw`
        SELECT "id" FROM "cannabis"."ProductionRun" WHERE "id" = ${runA}::uuid FOR UPDATE
      `;
      resolveConn1Locked(pidRows[0]!.pid);
      await new Promise<void>((r) => {
        releaseConn1 = r;
      });
      await tx2.$queryRaw`
        UPDATE "cannabis"."ProductionRun"
           SET "status" = 'FINALIZED', "completedAt" = NOW()
         WHERE "id" = ${runA}::uuid
      `;
    });

    const lockOwnerPidA = await conn1Locked;
    const conn2BlockedPromise = withTenantTransaction(
      singleConnRuntimePrisma,
      {
        organizationId: CANNABIS_ORG,
        userId: NURSERY_TECH,
        role: UserRole.NURSERY_CULTIVATION_TECH,
      },
      async (tx) => {
        await tx.$queryRaw`
          INSERT INTO "cannabis"."ProductionRunInput" ("id", "organizationId", "productionRunId", "sourceLotId", "consumedMassTenthGrams")
          VALUES (${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${runA}::uuid, ${lotA2}::uuid, 500)
        `;
      },
    );

    // Poll via pg_stat_activity for any backend blocked by lockOwnerPidA
    let sawWaitA = false;
    const deadlineA = Date.now() + 5_000;
    while (Date.now() < deadlineA) {
      const blocked = await ownerPrisma.$queryRaw<Array<{ pid: number }>>`
        SELECT sa.pid::int AS pid
        FROM pg_stat_activity sa
        WHERE sa.wait_event_type = 'Lock'
          AND ${lockOwnerPidA}::int = ANY(pg_blocking_pids(sa.pid))
      `;
      if (blocked.length > 0) {
        sawWaitA = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(sawWaitA).toBe(true);
    releaseConn1();
    await conn1TxPromise;
    await expect(conn2BlockedPromise).rejects.toThrow();

    // Ordering B: Child insert acquires parent FOR UPDATE lock via guard trigger first -> finalizer blocks until child commits -> finalizer rejects mismatch
    let releaseChildTx!: () => void;
    let resolveChildLocked!: (pid: number) => void;
    const childLockedPromise = new Promise<number>((res) => {
      resolveChildLocked = res;
    });

    const childTxPromise = withTenantTransaction(
      singleConnRuntimePrisma,
      {
        organizationId: CANNABIS_ORG,
        userId: NURSERY_TECH,
        role: UserRole.NURSERY_CULTIVATION_TECH,
      },
      async (tx) => {
        const pidRows = await tx.$queryRaw<Array<{ pid: number }>>`
          SELECT pg_backend_pid()::int AS pid
        `;
        await tx.$queryRaw`
          INSERT INTO "cannabis"."ProductionRunInput" ("id", "organizationId", "productionRunId", "sourceLotId", "consumedMassTenthGrams")
          VALUES (${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${runB}::uuid, ${lotB2}::uuid, 500)
        `;
        resolveChildLocked(pidRows[0]!.pid);
        await new Promise<void>((r) => {
          releaseChildTx = r;
        });
      },
    );

    const childOwnerPid = await childLockedPromise;

    const finalizerPidHolder: { pid?: number } = {};
    const finalizerBlockedPromise = ownerSecondConn.$transaction(async (tx2) => {
      const pidRows = await tx2.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid()::int AS pid
      `;
      finalizerPidHolder.pid = pidRows[0]!.pid;
      await tx2.$queryRaw`
        UPDATE "cannabis"."ProductionRun"
           SET "status" = 'FINALIZED', "completedAt" = NOW()
         WHERE "id" = ${runB}::uuid
      `;
    });

    const pidWaitDeadline = Date.now() + 2_000;
    while (finalizerPidHolder.pid === undefined && Date.now() < pidWaitDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(finalizerPidHolder.pid).toBeDefined();

    const sawWaitB = await pollUntilWaitingOnLock(
      finalizerPidHolder.pid!,
      childOwnerPid,
    );
    expect(sawWaitB).toBe(true);

    releaseChildTx();
    await childTxPromise;
    // Now total inputs = 1500 while declared totalInputMassTenthGrams = 1000 -> trigger rejects FINALIZED!
    await expect(finalizerBlockedPromise).rejects.toThrow();
  });

  it('13. Issue #27: enforces Facility OS FORCE RLS, SHA-256 FacilityEdgeToken auth, EDGE_GATEWAY containment, webhook idempotency & composite FKs', async () => {
    const tag = randomUUID().slice(0, 8);
    const brockSite = PHASE1A_SEED_IDS.locations.BROCK_SITE_FACILITY;
    const brockProp = PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2;
    const kempSite = PHASE1A_SEED_IDS.locations.KEMP_ZONE_CONTAINER_PAD;

    const brockRoom115Id = randomUUID();
    const brockRollupLocId = randomUUID();
    const kempRollupLocId = randomUUID();
    const edgeCannabisUserA = randomUUID();
    const edgeCannabisUserB = randomUUID();
    const edgeSalvageUser = randomUUID();
    const strainId = randomUUID();
    const cannabisLotId = randomUUID();
    const cannabisDeviceId = randomUUID();
    const cannabisRoom115DeviceId = randomUUID();
    const cannabisRuleId = randomUUID();
    const cannabisRule2Id = randomUUID();
    const salvageDeviceId = randomUUID();
    const salvageRuleId = randomUUID();

    await ownerPrisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        INSERT INTO "shared"."StorageLocation" (
          "id", "organizationId", "allowedOrgType", "locationOperationalStatus",
          "allowsWholeVehicleDismantling", "siteCode", "zoneCode", "containerCode",
          "rackCode", "shelfCode", "binCode", "fullQrBarcode"
        )
        VALUES (
          ${brockRoom115Id}::uuid, ${CANNABIS_ORG}::uuid, ${OrganizationType.CANNABIS_NURSERY_AND_PROCESSING}::"shared"."OrganizationType",
          ${LocationOperationalStatus.ACTIVE}::"shared"."LocationOperationalStatus", false,
          'BROCK', 'ZONE_BROCKVILLE_FACILITY', 'R115', 'R1', 'T1', 'B1', ${`BROCK-R115-${tag}`}
        ),
        (
          ${brockRollupLocId}::uuid, ${CANNABIS_ORG}::uuid, ${OrganizationType.CANNABIS_NURSERY_AND_PROCESSING}::"shared"."OrganizationType",
          ${LocationOperationalStatus.ACTIVE}::"shared"."LocationOperationalStatus", false,
          'BROCK', 'ZONE_BROCKVILLE_FACILITY', 'R124', 'R2', 'T1', 'B1', ${`BROCK-ROLLUP-${tag}`}
        ),
        (
          ${kempRollupLocId}::uuid, ${SALVAGE_ORG}::uuid, ${OrganizationType.SALVAGE_AND_EXPORT}::"shared"."OrganizationType",
          ${LocationOperationalStatus.ACTIVE}::"shared"."LocationOperationalStatus", false,
          'KEMP', 'ZONE_INBOUND_CONTAINER_PAD', 'C1', 'R1', 'S1', 'B1', ${`KEMP-ROLLUP-${tag}`}
        )
      `;

      for (const [uid, email] of [
        [edgeCannabisUserA, `edge-a-${tag}@brockville.local`],
        [edgeCannabisUserB, `edge-b-${tag}@brockville.local`],
        [edgeSalvageUser, `edge-s-${tag}@kemptville.local`],
      ] as const) {
        await tx.$queryRaw`
          INSERT INTO "shared"."User" ("id", "email", "fullName", "role", "mfaEnrolled", "isActive", "createdAt", "updatedAt")
          VALUES (${uid}::uuid, ${email}, ${`Edge Gateway ${tag}`}, 'EDGE_GATEWAY'::"shared"."UserRole", false, true, NOW(), NOW())
        `;
      }

      await tx.$queryRaw`
        INSERT INTO "shared"."OrganizationMembership" ("id", "organizationId", "userId", "role", "isDefaultWorkspace", "isActive", "createdAt", "updatedAt")
        VALUES
          (${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${edgeCannabisUserA}::uuid, 'EDGE_GATEWAY'::"shared"."UserRole", true, true, NOW(), NOW()),
          (${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${edgeCannabisUserB}::uuid, 'EDGE_GATEWAY'::"shared"."UserRole", true, true, NOW(), NOW()),
          (${randomUUID()}::uuid, ${SALVAGE_ORG}::uuid, ${edgeSalvageUser}::uuid, 'EDGE_GATEWAY'::"shared"."UserRole", true, true, NOW(), NOW())
      `;

      await tx.$queryRaw`
        INSERT INTO "cannabis"."CannabisStrain" ("id", "organizationId", "name", "createdAt", "updatedAt")
        VALUES (${strainId}::uuid, ${CANNABIS_ORG}::uuid, ${`EdgeStrain-${tag}`}, NOW(), NOW())
      `;

      await tx.$queryRaw`
        INSERT INTO "cannabis"."CannabisLot" ("id", "organizationId", "lotBarcode", "strainId", "lotStage", "netMassTenthGrams", "storageLocationId", "complianceHold", "createdAt", "updatedAt")
        VALUES (${cannabisLotId}::uuid, ${CANNABIS_ORG}::uuid, ${`EDGE-LOT-${tag}`}, ${strainId}::uuid, ${CannabisLotStage.VEGETATIVE_BATCH}::"cannabis"."CannabisLotStage", 5000, ${brockProp}::uuid, false, NOW(), NOW())
      `;

      await tx.$queryRaw`
        INSERT INTO "facility"."FacilityDevice" ("id", "organizationId", "storageLocationId", "deviceType", "protocol", "externalDeviceId", "displayName", "updatedAt")
        VALUES
          (${cannabisDeviceId}::uuid, ${CANNABIS_ORG}::uuid, ${brockProp}::uuid, ${FacilityDeviceType.CLIMATE_SENSOR}::"facility"."FacilityDeviceType", ${FacilityDeviceProtocol.LORAWAN_MQTT}::"facility"."FacilityDeviceProtocol", ${`ha-prop-${tag}`}, 'Prop Room Sensor', NOW()),
          (${cannabisRoom115DeviceId}::uuid, ${CANNABIS_ORG}::uuid, ${brockRoom115Id}::uuid, ${FacilityDeviceType.CLIMATE_SENSOR}::"facility"."FacilityDeviceType", ${FacilityDeviceProtocol.MODBUS_TCP}::"facility"."FacilityDeviceProtocol", ${`ha-r115-${tag}`}, 'Room 115 Sensor', NOW()),
          (${salvageDeviceId}::uuid, ${SALVAGE_ORG}::uuid, ${kempSite}::uuid, ${FacilityDeviceType.LEAK_SENSOR}::"facility"."FacilityDeviceType", ${FacilityDeviceProtocol.HTTP_REST}::"facility"."FacilityDeviceProtocol", ${`ha-kemp-${tag}`}, 'Kemptville Pad Leak Sensor', NOW())
      `;

      await tx.$queryRaw`
        INSERT INTO "facility"."FacilityAlertRule" ("id", "organizationId", "storageLocationId", "name", "metric", "maxMilli", "severity", "updatedAt")
        VALUES
          (${cannabisRuleId}::uuid, ${CANNABIS_ORG}::uuid, ${brockProp}::uuid, 'High Prop RH', ${FacilityAlertMetric.RH_PCT}::"facility"."FacilityAlertMetric", 78000, ${FacilityAlertSeverity.CRITICAL}::"facility"."FacilityAlertSeverity", NOW()),
          (${cannabisRule2Id}::uuid, ${CANNABIS_ORG}::uuid, ${brockProp}::uuid, 'High Prop Temp', ${FacilityAlertMetric.TEMP_C}::"facility"."FacilityAlertMetric", 30000, ${FacilityAlertSeverity.WARN}::"facility"."FacilityAlertSeverity", NOW()),
          (${salvageRuleId}::uuid, ${SALVAGE_ORG}::uuid, ${kempSite}::uuid, 'Pad Leak Alarm', ${FacilityAlertMetric.LEAK_DETECTED}::"facility"."FacilityAlertMetric", 0, ${FacilityAlertSeverity.CRITICAL}::"facility"."FacilityAlertSeverity", NOW())
      `;
    });

    const cfoCannabisCtx = {
      organizationId: CANNABIS_ORG,
      userId: CFO_USER,
      role: UserRole.ARCHITECT_CFO,
    };
    const cfoSalvageCtx = {
      organizationId: SALVAGE_ORG,
      userId: CFO_USER,
      role: UserRole.ARCHITECT_CFO,
    };
    const facilityRepo = new FacilityOsRepository({ prisma: runtimePrisma });

    // a. Trigger rejects FacilityEdgeToken linked to non-EDGE_GATEWAY user (e.g., CANNABIS_QAP)
    const badRoleToken = generateEdgeToken();
    await expect(
      withTenantTransaction(runtimePrisma, cfoCannabisCtx, async (tx) =>
        tx.facilityEdgeToken.create({
          data: {
            id: randomUUID(),
            organizationId: CANNABIS_ORG,
            siteLocationId: brockSite,
            serviceUserId: CANNABIS_QAP,
            tokenHash: badRoleToken.tokenHash,
            label: 'Invalid non-edge user token',
          },
        }),
      ),
    ).rejects.toThrow();

    // Provision valid, peer, salvage, revoked, and expired tokens via CFO tenant tx
    const tokenA = await facilityRepo.createEdgeToken(cfoCannabisCtx, {
      siteLocationId: brockSite,
      serviceUserId: edgeCannabisUserA,
      label: `Brockville Watchdog A ${tag}`,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const tokenB = await facilityRepo.createEdgeToken(cfoCannabisCtx, {
      siteLocationId: brockSite,
      serviceUserId: edgeCannabisUserB,
      label: `Brockville Watchdog B ${tag}`,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const tokenSalvage = await facilityRepo.createEdgeToken(cfoSalvageCtx, {
      siteLocationId: kempSite,
      serviceUserId: edgeSalvageUser,
      label: `Kemptville Watchdog ${tag}`,
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const revokedToken = await facilityRepo.createEdgeToken(cfoCannabisCtx, {
      siteLocationId: brockSite,
      serviceUserId: edgeCannabisUserB,
      label: `Revoked Watchdog ${tag}`,
    });
    await withTenantTransaction(runtimePrisma, cfoCannabisCtx, async (tx) =>
      tx.facilityEdgeToken.update({
        where: { id: revokedToken.tokenId },
        data: { revokedAt: new Date() },
      }),
    );

    const expiredToken = generateEdgeToken();
    await ownerPrisma.$queryRaw`
      INSERT INTO "facility"."FacilityEdgeToken" (
        "id", "organizationId", "siteLocationId", "serviceUserId", "tokenHash", "label", "expiresAt", "createdAt", "updatedAt"
      )
      VALUES (
        ${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${brockSite}::uuid, ${edgeCannabisUserB}::uuid,
        ${expiredToken.tokenHash}, ${`Expired Watchdog ${tag}`}, ${new Date(Date.now() - 60_000)},
        ${new Date(Date.now() - 120_000)}, NOW()
      )
    `;

    // b. FacilityEdgeToken SELECT scoping: NURSERY_CULTIVATION_TECH sees 0 rows; peer EDGE_GATEWAY sees only its own token; QAP & CFO see org-only
    const techTokens = await withTenantTransaction(
      runtimePrisma,
      {
        organizationId: CANNABIS_ORG,
        userId: NURSERY_TECH,
        role: UserRole.NURSERY_CULTIVATION_TECH,
      },
      async (tx) => tx.facilityEdgeToken.findMany(),
    );
    expect(techTokens).toHaveLength(0);

    const qapTokens = await withTenantTransaction(
      runtimePrisma,
      {
        organizationId: CANNABIS_ORG,
        userId: CANNABIS_QAP,
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
      },
      async (tx) => tx.facilityEdgeToken.findMany(),
    );
    expect(qapTokens.some((t) => t.id === tokenA.tokenId)).toBe(true);
    expect(qapTokens.some((t) => t.id === tokenSalvage.tokenId)).toBe(false);

    const edgeBTokens = await withTenantTransaction(
      runtimePrisma,
      {
        organizationId: CANNABIS_ORG,
        userId: edgeCannabisUserB,
        role: UserRole.EDGE_GATEWAY,
      },
      async (tx) => tx.facilityEdgeToken.findMany(),
    );
    expect(edgeBTokens.every((t) => t.serviceUserId === edgeCannabisUserB)).toBe(
      true,
    );
    expect(edgeBTokens.some((t) => t.id === tokenA.tokenId)).toBe(false);

    const cfoCannabisTokens = await withTenantTransaction(
      runtimePrisma,
      cfoCannabisCtx,
      async (tx) => tx.facilityEdgeToken.findMany(),
    );
    expect(cfoCannabisTokens.some((t) => t.id === tokenA.tokenId)).toBe(true);
    expect(cfoCannabisTokens.some((t) => t.id === tokenSalvage.tokenId)).toBe(
      false,
    );

    // c. resolve_edge_token_by_hash returns 0 rows inside withTenantTransaction and withAuthBootstrapTransaction
    const lookupRepo = createPrismaEdgeTokenLookupRepository({
      prisma: runtimePrisma,
    });
    const unauthResolved = await lookupRepo.findTokenByHash(tokenA.tokenHash);
    expect(unauthResolved?.tokenId).toBe(tokenA.tokenId);

    const insideTenantRows = await withTenantTransaction(
      runtimePrisma,
      cfoCannabisCtx,
      async (tx) =>
        tx.$queryRaw<Array<{ tokenId: string }>>`
          SELECT "tokenId"::text AS "tokenId"
          FROM "facility"."resolve_edge_token_by_hash"(${tokenA.tokenHash})
        `,
    );
    expect(insideTenantRows).toHaveLength(0);

    const insideBootstrapRows = await withAuthBootstrapTransaction(
      runtimePrisma,
      CFO_USER,
      async (tx) =>
        tx.$queryRaw<Array<{ tokenId: string }>>`
          SELECT "tokenId"::text AS "tokenId"
          FROM "facility"."resolve_edge_token_by_hash"(${tokenA.tokenHash})
        `,
    );
    expect(insideBootstrapRows).toHaveLength(0);

    // d. Cross-tenant FORCE RLS across facility.* tables
    const salvageDevices = await withTenantTransaction(
      runtimePrisma,
      cfoSalvageCtx,
      async (tx) => tx.facilityDevice.findMany(),
    );
    expect(salvageDevices.some((d) => d.id === cannabisDeviceId)).toBe(false);
    expect(salvageDevices.some((d) => d.id === salvageDeviceId)).toBe(true);

    const cannabisDevices = await withTenantTransaction(
      runtimePrisma,
      cfoCannabisCtx,
      async (tx) => tx.facilityDevice.findMany(),
    );
    expect(cannabisDevices.some((d) => d.id === salvageDeviceId)).toBe(false);
    expect(cannabisDevices.some((d) => d.id === cannabisDeviceId)).toBe(true);

    const salvageRules = await withTenantTransaction(
      runtimePrisma,
      cfoSalvageCtx,
      async (tx) => tx.facilityAlertRule.findMany(),
    );
    expect(salvageRules.some((r) => r.id === cannabisRuleId)).toBe(false);
    expect(salvageRules.some((r) => r.id === salvageRuleId)).toBe(true);

    const cannabisRules = await withTenantTransaction(
      runtimePrisma,
      cfoCannabisCtx,
      async (tx) => tx.facilityAlertRule.findMany(),
    );
    expect(cannabisRules.some((r) => r.id === salvageRuleId)).toBe(false);
    expect(cannabisRules.some((r) => r.id === cannabisRuleId)).toBe(true);

    // e. Live webhook auth, idempotency, outbox isolation & human QAP acknowledgement
    const authDeps = { repository: lookupRepo };
    const useCase = new IngestEdgeWebhookUseCase(facilityRepo);
    const sharedWebhookIdemKey = `ha-shared-alert-${tag}`;

    const cannabisAlertRes1 = await handleEdgeAlertsPost(
      new Request('https://erp.local/api/edge/alerts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA.rawToken}`,
        },
        body: JSON.stringify({
          alertRuleId: cannabisRuleId,
          deviceId: cannabisDeviceId,
          storageLocationId: brockProp,
          idempotencyKey: sharedWebhookIdemKey,
          triggeredAt: '2026-12-01T05:00:00.000Z',
          peakValueMilli: 83_250,
          notes: 'Live RLS alert test',
        }),
      }),
      { authDeps, useCase },
    );
    expect(cannabisAlertRes1.status).toBe(201);
    const cannabisAlertBody1 = (await cannabisAlertRes1.json()) as {
      created: boolean;
      incident: { id: string };
      outboxEventId: string | null;
    };
    expect(cannabisAlertBody1.created).toBe(true);
    expect(cannabisAlertBody1.outboxEventId).toBeTruthy();

    // Same webhook idempotencyKey in ORG_SALVAGE_EXPORT also succeeds (201) due to tenant-namespaced OutboxEvent key
    const salvageAlertRes = await handleEdgeAlertsPost(
      new Request('https://erp.local/api/edge/alerts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenSalvage.rawToken}`,
        },
        body: JSON.stringify({
          alertRuleId: salvageRuleId,
          deviceId: salvageDeviceId,
          storageLocationId: kempSite,
          idempotencyKey: sharedWebhookIdemKey,
          triggeredAt: '2026-12-01T05:01:00.000Z',
          peakValueMilli: 1_000,
          notes: 'Kemptville pad leak alert',
        }),
      }),
      { authDeps, useCase },
    );
    expect(salvageAlertRes.status).toBe(201);
    const salvageAlertBody = (await salvageAlertRes.json()) as {
      incident: { id: string };
    };

    // Duplicate retry in CANNABIS_ORG -> 200 deduplicated (zero duplicate incident/outbox)
    const cannabisAlertRes2 = await handleEdgeAlertsPost(
      new Request('https://erp.local/api/edge/alerts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA.rawToken}`,
        },
        body: JSON.stringify({
          alertRuleId: cannabisRuleId,
          deviceId: cannabisDeviceId,
          storageLocationId: brockProp,
          idempotencyKey: sharedWebhookIdemKey,
          triggeredAt: '2026-12-01T05:00:00.000Z',
          peakValueMilli: 83_250,
          notes: 'Live RLS alert test',
        }),
      }),
      { authDeps, useCase },
    );
    expect(cannabisAlertRes2.status).toBe(200);
    const cannabisAlertBody2 = (await cannabisAlertRes2.json()) as {
      created: boolean;
      incident: { id: string };
      outboxEventId: string | null;
    };
    expect(cannabisAlertBody2.created).toBe(false);
    expect(cannabisAlertBody2.incident.id).toBe(cannabisAlertBody1.incident.id);
    expect(cannabisAlertBody2.outboxEventId).toBeNull();

    // Same idempotencyKey with different rule -> 409 IDEMPOTENCY_KEY_CONFLICT
    const alertConflictRes = await handleEdgeAlertsPost(
      new Request('https://erp.local/api/edge/alerts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA.rawToken}`,
        },
        body: JSON.stringify({
          alertRuleId: cannabisRule2Id,
          deviceId: cannabisDeviceId,
          storageLocationId: brockProp,
          idempotencyKey: sharedWebhookIdemKey,
          triggeredAt: '2026-12-01T05:00:00.000Z',
          peakValueMilli: 31_000,
        }),
      }),
      { authDeps, useCase },
    );
    expect(alertConflictRes.status).toBe(409);

    // Cross-room rule/device mismatch -> 422
    const roomMismatchRes = await handleEdgeAlertsPost(
      new Request('https://erp.local/api/edge/alerts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA.rawToken}`,
        },
        body: JSON.stringify({
          alertRuleId: cannabisRuleId,
          deviceId: cannabisRoom115DeviceId,
          storageLocationId: brockProp,
          idempotencyKey: `ha-room-mismatch-${tag}`,
          triggeredAt: '2026-12-01T05:02:00.000Z',
          peakValueMilli: 81_000,
        }),
      }),
      { authDeps, useCase },
    );
    expect(roomMismatchRes.status).toBe(422);

    // Human QAP operator acknowledges/resolves incident cleanly without 42501
    const ackedIncident = await withTenantTransaction(
      runtimePrisma,
      {
        organizationId: CANNABIS_ORG,
        userId: CANNABIS_QAP,
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
      },
      async (tx) =>
        tx.facilityAlertIncident.update({
          where: { id: cannabisAlertBody1.incident.id },
          data: {
            acknowledgedByUserId: CANNABIS_QAP,
            resolvedAt: new Date('2026-12-01T05:10:00.000Z'),
            notes: 'Dehumidifier circuit reset',
          },
        }),
    );
    expect(ackedIncident.acknowledgedByUserId).toBe(CANNABIS_QAP);

    // Telemetry rollup ingestion with nullable maxLightsOffRhMilliPct + CannabisLot + retry deduplication + 409 conflict
    const rollupPayload = {
      storageLocationId: brockRollupLocId,
      cannabisLotId,
      idempotencyKey: `rollup-key-${tag}`,
      periodStart: '2026-12-01T00:00:00.000Z',
      periodEnd: '2026-12-02T00:00:00.000Z',
      avgTempMilliC: 24_500,
      maxLightsOffRhMilliPct: null,
      avgLeafVpdMilliKpa: 950,
      avgCo2Ppm: 800,
      excursionCount: 1,
      totalWhConsumed: 15_000,
    };
    const rollupRes1 = await handleEdgeRollupsPost(
      new Request('https://erp.local/api/edge/rollups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA.rawToken}`,
        },
        body: JSON.stringify(rollupPayload),
      }),
      { authDeps, useCase },
    );
    expect(rollupRes1.status).toBe(201);
    const cannabisRollupBody = (await rollupRes1.json()) as {
      rollup: { id: string };
    };

    const salvageRollupRes = await handleEdgeRollupsPost(
      new Request('https://erp.local/api/edge/rollups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenSalvage.rawToken}`,
        },
        body: JSON.stringify({
          storageLocationId: kempRollupLocId,
          cannabisLotId: null,
          idempotencyKey: `salvage-rollup-key-${tag}`,
          periodStart: '2026-12-01T00:00:00.000Z',
          periodEnd: '2026-12-02T00:00:00.000Z',
          avgTempMilliC: 18_000,
          maxLightsOffRhMilliPct: null,
          avgLeafVpdMilliKpa: 800,
          avgCo2Ppm: null,
          excursionCount: 0,
          totalWhConsumed: 4_200,
        }),
      }),
      { authDeps, useCase },
    );
    expect(salvageRollupRes.status).toBe(201);
    const salvageRollupBody = (await salvageRollupRes.json()) as {
      rollup: { id: string };
    };

    const [
      salvageIncidents,
      cannabisIncidents,
      salvageRollups,
      cannabisRollups,
    ] = await Promise.all([
      withTenantTransaction(runtimePrisma, cfoSalvageCtx, async (tx) =>
        tx.facilityAlertIncident.findMany(),
      ),
      withTenantTransaction(runtimePrisma, cfoCannabisCtx, async (tx) =>
        tx.facilityAlertIncident.findMany(),
      ),
      withTenantTransaction(runtimePrisma, cfoSalvageCtx, async (tx) =>
        tx.facilityTelemetryRollup.findMany(),
      ),
      withTenantTransaction(runtimePrisma, cfoCannabisCtx, async (tx) =>
        tx.facilityTelemetryRollup.findMany(),
      ),
    ]);
    expect(
      salvageIncidents.some((i) => i.id === cannabisAlertBody1.incident.id),
    ).toBe(false);
    expect(
      salvageIncidents.some((i) => i.id === salvageAlertBody.incident.id),
    ).toBe(true);
    expect(
      cannabisIncidents.some((i) => i.id === salvageAlertBody.incident.id),
    ).toBe(false);
    expect(
      cannabisIncidents.some((i) => i.id === cannabisAlertBody1.incident.id),
    ).toBe(true);
    expect(
      salvageRollups.some((r) => r.id === cannabisRollupBody.rollup.id),
    ).toBe(false);
    expect(
      salvageRollups.some((r) => r.id === salvageRollupBody.rollup.id),
    ).toBe(true);
    expect(
      cannabisRollups.some((r) => r.id === salvageRollupBody.rollup.id),
    ).toBe(false);
    expect(
      cannabisRollups.some((r) => r.id === cannabisRollupBody.rollup.id),
    ).toBe(true);

    const rollupRes2 = await handleEdgeRollupsPost(
      new Request('https://erp.local/api/edge/rollups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA.rawToken}`,
        },
        body: JSON.stringify(rollupPayload),
      }),
      { authDeps, useCase },
    );
    expect(rollupRes2.status).toBe(200);

    const rollupConflictRes = await handleEdgeRollupsPost(
      new Request('https://erp.local/api/edge/rollups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA.rawToken}`,
        },
        body: JSON.stringify({
          ...rollupPayload,
          storageLocationId: brockRoom115Id,
          cannabisLotId: null,
        }),
      }),
      { authDeps, useCase },
    );
    expect(rollupConflictRes.status).toBe(409);

    // f. Revoked, expired, deactivated-membership & non-/api/edge/* rejections
    const revokedRes = await handleEdgeRollupsPost(
      new Request('https://erp.local/api/edge/rollups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${revokedToken.rawToken}`,
        },
        body: JSON.stringify(rollupPayload),
      }),
      { authDeps, useCase },
    );
    expect(revokedRes.status).toBe(401);

    const expiredRes = await handleEdgeRollupsPost(
      new Request('https://erp.local/api/edge/rollups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${expiredToken.rawToken}`,
        },
        body: JSON.stringify(rollupPayload),
      }),
      { authDeps, useCase },
    );
    expect(expiredRes.status).toBe(401);

    await expect(
      authenticateEdgeTokenRequest(
        new Request('https://erp.local/api/salvage/parts', {
          method: 'GET',
          headers: { Authorization: `Bearer ${tokenA.rawToken}` },
        }),
        authDeps,
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: 'EDGE_GATEWAY_ROUTE_FORBIDDEN',
    });

    // PrismaAuthRepository.hasEdgeTokenHash detects active edge token hash cleanly
    const prismaAuthRepo = createPrismaAuthRepository({
      prisma: runtimePrisma,
    });
    expect(await prismaAuthRepo.hasEdgeTokenHash?.(tokenA.tokenHash)).toBe(
      true,
    );

    // Deactivating edgeCannabisUserA membership immediately rejects tokenA -> 403
    await ownerPrisma.$queryRaw`
      UPDATE "shared"."OrganizationMembership"
         SET "isActive" = false, "deactivatedAt" = NOW(), "revocationReason" = 'Edge rotation test'
       WHERE "organizationId" = ${CANNABIS_ORG}::uuid
         AND "userId" = ${edgeCannabisUserA}::uuid
    `;
    const deactivatedRes = await handleEdgeRollupsPost(
      new Request('https://erp.local/api/edge/rollups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA.rawToken}`,
        },
        body: JSON.stringify(rollupPayload),
      }),
      { authDeps, useCase },
    );
    expect(deactivatedRes.status).toBe(403);

    // g. Database-layer EDGE_GATEWAY blast-radius containment (AS RESTRICTIVE)
    const edgeBContext = {
      organizationId: CANNABIS_ORG,
      userId: edgeCannabisUserB,
      role: UserRole.EDGE_GATEWAY,
    };
    await withTenantTransaction(runtimePrisma, edgeBContext, async (tx) => {
      expect(await tx.cannabisStrain.findMany()).toHaveLength(0);
      expect(await tx.labCoaRecord.findMany()).toHaveLength(0);
      expect(await tx.canonicalInventoryEvent.findMany()).toHaveLength(0);
      expect(await tx.productionRun.findMany()).toHaveLength(0);
      expect(await tx.part.findMany()).toHaveLength(0);
      expect(await tx.expense.findMany()).toHaveLength(0);
    });

    const salvagePartsAsCfo = await withTenantTransaction(
      runtimePrisma,
      cfoSalvageCtx,
      async (tx) => tx.part.findMany(),
    );
    expect(salvagePartsAsCfo.length).toBeGreaterThan(0);

    const edgeSalvageContext = {
      organizationId: SALVAGE_ORG,
      userId: edgeSalvageUser,
      role: UserRole.EDGE_GATEWAY,
    };
    await withTenantTransaction(runtimePrisma, edgeSalvageContext, async (tx) => {
      expect(await tx.part.findMany()).toHaveLength(0);
      expect(await tx.expense.findMany()).toHaveLength(0);
    });

    await expect(
      withTenantTransaction(runtimePrisma, edgeBContext, async (tx) =>
        tx.cannabisLot.update({
          where: { id: cannabisLotId },
          data: { roomCode: 'TAMPERED' },
        }),
      ),
    ).rejects.toThrow();

    await expect(
      withTenantTransaction(runtimePrisma, edgeBContext, async (tx) =>
        tx.facilityAlertIncident.update({
          where: { id: cannabisAlertBody1.incident.id },
          data: { notes: 'Edge gateway cannot ack' },
        }),
      ),
    ).rejects.toThrow();

    await expect(
      withTenantTransaction(runtimePrisma, edgeBContext, async (tx) =>
        tx.user.update({
          where: { id: edgeCannabisUserB },
          data: { fullName: 'Tampered Edge User' },
        }),
      ),
    ).rejects.toThrow();

    await expect(
      withTenantTransaction(runtimePrisma, cfoCannabisCtx, async (tx) =>
        tx.facilityAlertIncident.delete({
          where: { id: cannabisAlertBody1.incident.id },
        }),
      ),
    ).rejects.toThrow();

    // h. Cross-tenant composite FK rejections at DB layer
    await expect(
      ownerPrisma.$queryRaw`
        INSERT INTO "facility"."FacilityTelemetryRollup" (
          "id", "organizationId", "storageLocationId", "cannabisLotId",
          "periodStart", "periodEnd", "avgTempMilliC", "avgLeafVpdMilliKpa", "createdAt"
        )
        VALUES (
          ${randomUUID()}::uuid, ${CANNABIS_ORG}::uuid, ${kempSite}::uuid, NULL,
          '2026-12-03T00:00:00.000Z', '2026-12-04T00:00:00.000Z', 22000, 900, NOW()
        )
      `,
    ).rejects.toThrow();

    await expect(
      ownerPrisma.$queryRaw`
        INSERT INTO "facility"."FacilityTelemetryRollup" (
          "id", "organizationId", "storageLocationId", "cannabisLotId",
          "periodStart", "periodEnd", "avgTempMilliC", "avgLeafVpdMilliKpa", "createdAt"
        )
        VALUES (
          ${randomUUID()}::uuid, ${SALVAGE_ORG}::uuid, ${kempSite}::uuid, ${cannabisLotId}::uuid,
          '2026-12-03T00:00:00.000Z', '2026-12-04T00:00:00.000Z', 22000, 900, NOW()
        )
      `,
    ).rejects.toThrow();

    await expect(
      withTenantTransaction(runtimePrisma, cfoCannabisCtx, async (tx) =>
        tx.facilityAlertIncident.update({
          where: { id: cannabisAlertBody1.incident.id },
          data: { acknowledgedByUserId: MECHANIC_USER },
        }),
      ),
    ).rejects.toThrow();
  });

  it('15. Issue #18: GET /api/health executes bare SELECT 1 as erp_app_user without setting tenant GUCs or touching tenant tables', async () => {
    const res = await handleHealthGet({ prisma: singleConnRuntimePrisma });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store, max-age=0');
    expect(await res.json()).toEqual({ status: 'ok', db: 'connected' });

    const gucCheck = await singleConnRuntimePrisma.$queryRaw<
      Array<{ currentUser: string; orgId: string | null }>
    >`
      SELECT
        current_user::text AS "currentUser",
        "shared"."current_org_id"()::text AS "orgId"
    `;
    expect(gucCheck[0]?.currentUser).toBe('erp_app_user');
    expect(gucCheck[0]?.orgId).toBeNull();
  });

  it('16. Issue #38: enforces erp_app_user RLS cross-tenant upload/download presign rejection, per-record ownership, and immediate revocation denial', async () => {
    const securityRepo = createPrismaStorageSecurityRepository({
      prisma: runtimePrisma,
    });
    const storage = new InMemoryStorageAdapter({
      securityRepository: securityRepo,
    });

    const cfoCannabisSession = createAuthSessionContext({
      userId: CFO_USER,
      activeOrganizationId: CANNABIS_ORG,
      activeOrganizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      role: UserRole.ARCHITECT_CFO,
      activeMemberships: [
        {
          membershipId: randomUUID(),
          organizationId: CANNABIS_ORG,
          organizationSlug: 'ORG_CANNABIS_NURSERY_PROC',
          organizationName: 'Cannabis Nursery',
          organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
          role: UserRole.ARCHITECT_CFO,
          isDefaultWorkspace: false,
        },
      ],
      aal: 'aal2',
      mfaEnrolled: true,
    });

    const cfoSalvageSession = createAuthSessionContext({
      userId: CFO_USER,
      activeOrganizationId: SALVAGE_ORG,
      activeOrganizationType: OrganizationType.SALVAGE_AND_EXPORT,
      role: UserRole.ARCHITECT_CFO,
      activeMemberships: [
        {
          membershipId: randomUUID(),
          organizationId: SALVAGE_ORG,
          organizationSlug: 'ORG_SALVAGE_EXPORT',
          organizationName: 'Salvage Export',
          organizationType: OrganizationType.SALVAGE_AND_EXPORT,
          role: UserRole.ARCHITECT_CFO,
          isDefaultWorkspace: true,
        },
      ],
      aal: 'aal2',
      mfaEnrolled: true,
    });

    // 1. Seed a CannabisStrain + CannabisLot in CANNABIS_ORG
    const strainId = randomUUID();
    const cannabisLotId = randomUUID();
    await withTenantTransaction(
      runtimePrisma,
      {
        organizationId: CANNABIS_ORG,
        userId: CFO_USER,
        role: UserRole.ARCHITECT_CFO,
      },
      async (tx) => {
        await tx.cannabisStrain.create({
          data: {
            id: strainId,
            organizationId: CANNABIS_ORG,
            name: `R2 Strain ${strainId.slice(0, 8)}`,
          },
        });
        await tx.cannabisLot.create({
          data: {
            id: cannabisLotId,
            organizationId: CANNABIS_ORG,
            lotBarcode: `R2-LOT-${cannabisLotId.slice(0, 8)}`,
            strainId,
            lotStage: CannabisLotStage.DRIED_FLOWER,
            netMassTenthGrams: 5000,
          },
        });
      },
    );

    // 2. Presign + PUT + Confirm CoA in CANNABIS_ORG persists PRIVATE_EVIDENCE_UPLOADED under RLS
    const presignRes = await handleStoragePresignUploadPost(
      new Request('https://erp.example.com/api/storage/presign-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'presign',
          domain: 'coa',
          entityId: cannabisLotId,
          contentType: 'application/pdf',
          contentLength: 16,
        }),
      }),
      {
        resolveSession: async () => cfoCannabisSession,
        storage,
        prisma: runtimePrisma,
      },
    );
    expect(presignRes.status).toBe(200);
    const presignJson = (await presignRes.json()) as { storageKey: string };

    storage.simulatePresignedPut(
      presignJson.storageKey,
      new TextEncoder().encode('%PDF-1.4\nrls-test'),
      'application/pdf',
      'PRIVATE_EVIDENCE',
    );

    // Before confirm, download fails closed with 403 STORAGE_KEY_FORBIDDEN
    const unconfirmedDownload = await handleStoragePresignDownloadGet(
      new Request(
        `https://erp.example.com/api/storage/presign-download?key=${encodeURIComponent(presignJson.storageKey)}`,
      ),
      {
        resolveSession: async () => cfoCannabisSession,
        storage,
        prisma: runtimePrisma,
      },
    );
    expect(unconfirmedDownload.status).toBe(403);

    const confirmRes = await handleStoragePresignUploadPost(
      new Request('https://erp.example.com/api/storage/presign-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'confirm',
          domain: 'coa',
          entityId: cannabisLotId,
          storageKey: presignJson.storageKey,
        }),
      }),
      {
        resolveSession: async () => cfoCannabisSession,
        storage,
        prisma: runtimePrisma,
      },
    );
    expect(confirmRes.status).toBe(200);

    // 3. Same-org download succeeds after confirm
    const sameOrgDownload = await handleStoragePresignDownloadGet(
      new Request(
        `https://erp.example.com/api/storage/presign-download?key=${encodeURIComponent(presignJson.storageKey)}`,
      ),
      {
        resolveSession: async () => cfoCannabisSession,
        storage,
        prisma: runtimePrisma,
      },
    );
    expect(sameOrgDownload.status).toBe(200);

    // 4. Cross-tenant (SALVAGE_ORG) download with CANNABIS_ORG key is rejected with 403
    const crossOrgDownload = await handleStoragePresignDownloadGet(
      new Request(
        `https://erp.example.com/api/storage/presign-download?key=${encodeURIComponent(presignJson.storageKey)}`,
      ),
      {
        resolveSession: async () => cfoSalvageSession,
        storage,
        prisma: runtimePrisma,
      },
    );
    expect(crossOrgDownload.status).toBe(403);

    // 5. Revoked membership is immediately denied
    const revokedUserId = randomUUID();
    const revokedMembershipId = randomUUID();
    await ownerPrisma.user.create({
      data: {
        id: revokedUserId,
        email: `revoked-r2-${revokedUserId.slice(0, 8)}@example.com`,
        fullName: 'Revoked R2 User',
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
        isActive: true,
        mfaEnrolled: true,
      },
    });
    await ownerPrisma.organizationMembership.create({
      data: {
        id: revokedMembershipId,
        organizationId: CANNABIS_ORG,
        userId: revokedUserId,
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
        isDefaultWorkspace: true,
        isActive: false,
        deactivatedAt: new Date(),
        revocationReason: 'Issue #38 RLS revocation test',
      },
    });
    const revokedSession = createAuthSessionContext({
      userId: revokedUserId,
      activeOrganizationId: CANNABIS_ORG,
      activeOrganizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
      activeMemberships: [
        {
          membershipId: revokedMembershipId,
          organizationId: CANNABIS_ORG,
          organizationSlug: 'ORG_CANNABIS_NURSERY_PROC',
          organizationName: 'Cannabis Nursery',
          organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
          role: UserRole.CANNABIS_QAP_COMPLIANCE,
          isDefaultWorkspace: true,
        },
      ],
      aal: 'aal2',
      mfaEnrolled: true,
    });

    const revokedDownload = await handleStoragePresignDownloadGet(
      new Request(
        `https://erp.example.com/api/storage/presign-download?key=${encodeURIComponent(presignJson.storageKey)}`,
      ),
      {
        resolveSession: async () => revokedSession,
        storage,
        prisma: runtimePrisma,
      },
    );
    expect(revokedDownload.status).toBe(403);

    await ownerPrisma.organizationMembership.delete({
      where: { id: revokedMembershipId },
    });
  });

  it('Issue #39: enforces FORCE RLS user isolation, server-verified MFA sync, CFO-only onboarding, and immediate revocation denial under erp_app_user', async () => {
    const {
      createPrismaAuthRepository,
    } = await import('@/modules/shared-ops/auth/auth-context');
    const authRepo = createPrismaAuthRepository({ prisma: runtimePrisma });

    const tag = randomUUID().slice(0, 8);
    const salvageOnlyUserId = randomUUID();
    const salvageOnlyEmail = `salvage-only-${tag}@example.ca`;
    const cannabisNewUserId = randomUUID();
    const cannabisNewEmail = `cannabis-new-${tag}@example.ca`;

    // 1. Seed a salvage-only user via ownerPrisma (simulating another org's user)
    await ownerPrisma.user.create({
      data: {
        id: salvageOnlyUserId,
        email: salvageOnlyEmail,
        fullName: `Salvage Only ${tag}`,
        role: UserRole.ONTARIO_STRIPPER,
        mfaEnrolled: false,
        isActive: true,
      },
    });
    const salvageMembership = await ownerPrisma.organizationMembership.create({
      data: {
        id: randomUUID(),
        organizationId: SALVAGE_ORG,
        userId: salvageOnlyUserId,
        role: UserRole.ONTARIO_STRIPPER,
        isActive: true,
      },
    });

    // 2. Cross-org user enumeration against shared."User" from CANNABIS_ORG CFO returns 0 rows
    const cannabisCfoCtx = {
      organizationId: CANNABIS_ORG,
      userId: CFO_USER,
      role: UserRole.ARCHITECT_CFO,
    };

    const enumeratedUsers = await withTenantTransaction(
      runtimePrisma,
      cannabisCfoCtx,
      async (tx) =>
        tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id"::text AS "id"
          FROM "shared"."User"
          WHERE "email" = ${salvageOnlyEmail}
             OR "email" ILIKE ${`%${tag}%`}
        `,
    );
    expect(enumeratedUsers).toHaveLength(0);

    // 3. Direct UPDATE of shared."User"."mfaEnrolled" by erp_app_user is strictly blocked
    await expect(
      withTenantTransaction(runtimePrisma, cannabisCfoCtx, async (tx) =>
        tx.$queryRaw`
          UPDATE "shared"."User"
          SET "mfaEnrolled" = true
          WHERE "id" = ${CFO_USER}::uuid
        `,
      ),
    ).rejects.toThrow();

    // 4. shared.onboard_user_to_current_org creates User + OrganizationMembership + AuditLog for active org
    const onboarded = await authRepo.onboardOrganizationMember!({
      actorContext: cannabisCfoCtx,
      provisionedUserId: cannabisNewUserId,
      email: cannabisNewEmail,
      fullName: `Cannabis Tech ${tag}`,
      role: UserRole.NURSERY_CULTIVATION_TECH,
      occurredAt: new Date('2026-12-01T12:00:00.000Z'),
      auditId: randomUUID(),
    });
    expect(onboarded.userId).toBe(cannabisNewUserId.toLowerCase());
    expect(onboarded.organizationId).toBe(CANNABIS_ORG.toLowerCase());
    expect(onboarded.mfaEnrolled).toBe(false);
    expect(onboarded.createdUser).toBe(true);

    // Duplicate onboarding in same org fails with MEMBERSHIP_ALREADY_EXISTS
    await expect(
      authRepo.onboardOrganizationMember!({
        actorContext: cannabisCfoCtx,
        provisionedUserId: null,
        email: cannabisNewEmail,
        fullName: `Cannabis Tech ${tag}`,
        role: UserRole.NURSERY_CULTIVATION_TECH,
        occurredAt: new Date('2026-12-01T12:01:00.000Z'),
        auditId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'MEMBERSHIP_ALREADY_EXISTS' });

    // Non-CFO caller cannot onboard
    await expect(
      authRepo.onboardOrganizationMember!({
        actorContext: {
          organizationId: CANNABIS_ORG,
          userId: cannabisNewUserId,
          role: UserRole.NURSERY_CULTIVATION_TECH,
        },
        provisionedUserId: randomUUID(),
        email: `blocked-${tag}@example.ca`,
        fullName: 'Blocked',
        role: UserRole.NURSERY_CULTIVATION_TECH,
        occurredAt: new Date('2026-12-01T12:02:00.000Z'),
        auditId: randomUUID(),
      }),
    ).rejects.toThrow();

    // 5. shared.sync_user_mfa_enrolled updates only current_user_id()
    const syncedTrue = await authRepo.syncUserMfaEnrolled!(
      cannabisNewUserId,
      true,
    );
    expect(syncedTrue).toBe(true);
    const updatedUser = await ownerPrisma.user.findUniqueOrThrow({
      where: { id: cannabisNewUserId },
    });
    expect(updatedUser.mfaEnrolled).toBe(true);

    // 6. Revoking membership immediately denies withTenantTransaction
    const deactivated = await authRepo.deactivateOrganizationMembership({
      actorContext: cannabisCfoCtx,
      membershipId: onboarded.membershipId,
      reason: 'RLS revocation test',
      occurredAt: new Date('2026-12-01T12:05:00.000Z'),
      auditId: randomUUID(),
    });
    expect(deactivated.membership.isActive).toBe(false);
    expect(deactivated.membership.deactivatedAt).not.toBeNull();
    expect(deactivated.membership.revocationReason).toBe('RLS revocation test');

    await expect(
      withTenantTransaction(
        runtimePrisma,
        {
          organizationId: CANNABIS_ORG,
          userId: cannabisNewUserId,
          role: UserRole.NURSERY_CULTIVATION_TECH,
        },
        async (tx) => tx.organizationMembership.findMany(),
      ),
    ).rejects.toMatchObject({ code: 'TENANT_CONTEXT_UNAUTHORIZED' });

    // Cleanup mutable memberships only (never DELETE from append-only AuditLog)
    await ownerPrisma.organizationMembership.delete({
      where: { id: salvageMembership.id },
    });
    await ownerPrisma.organizationMembership.delete({
      where: { id: onboarded.membershipId },
    });
  });

  it('Issue #40: enforces cross-org FacilityEdgeToken & FacilityAlertIncident FORCE RLS isolation, 401 revoked token rejection on /api/edge/rollups and /api/edge/alerts, and incident acknowledgment integrity', async () => {
    const {
      createPrismaFacilityAdminRepository,
      createPrismaEdgeTokenLookupRepository,
      FacilityOsRepository,
      OutboxAlertDispatchAdapter,
      IngestEdgeWebhookUseCase,
      handleEdgeAlertsPost,
      handleEdgeRollupsPost,
    } = await import('@/modules/facility-os');

    const adminRepo = createPrismaFacilityAdminRepository({
      prisma: runtimePrisma,
    });
    const tag = randomUUID().slice(0, 8);

    // Ensure QAP and CFO have mfaEnrolled=true for ensure_org_edge_gateway_service_user
    await ownerPrisma.user.updateMany({
      where: { id: { in: [CANNABIS_QAP, CFO_USER] } },
      data: { mfaEnrolled: true },
    });

    const qapCtx = {
      organizationId: CANNABIS_ORG,
      userId: CANNABIS_QAP,
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
    };
    const salvageCfoCtx = {
      organizationId: SALVAGE_ORG,
      userId: CFO_USER,
      role: UserRole.ARCHITECT_CFO,
    };

    // 1. Mint token in CANNABIS_ORG via runtimePrisma (erp_app_user + SECURITY DEFINER service user provisioning)
    const mintedCannabis = await adminRepo.mintEdgeToken(qapCtx, {
      label: `Brockville Mini PC ${tag}`,
      siteLocationId: PHASE1A_SEED_IDS.locations.BROCK_SITE_FACILITY,
      expiresAt: null,
    });
    expect(mintedCannabis.rawToken).toMatch(/^fos_edge_[0-9a-f]{64}$/);
    expect(mintedCannabis.token.status).toBe('ACTIVE');

    // Mint token in SALVAGE_ORG
    const mintedSalvage = await adminRepo.mintEdgeToken(salvageCfoCtx, {
      label: `Kemptville Mini PC ${tag}`,
      siteLocationId: PHASE1A_SEED_IDS.locations.KEMP_ZONE_CONTAINER_PAD,
      expiresAt: null,
    });

    // Cross-org FORCE RLS isolation on FacilityEdgeToken
    const cannabisList = await adminRepo.listEdgeTokensAndLocations(qapCtx);
    expect(
      cannabisList.tokens.some((t) => t.id === mintedCannabis.token.id),
    ).toBe(true);
    expect(
      cannabisList.tokens.some((t) => t.id === mintedSalvage.token.id),
    ).toBe(false);

    // Seed FacilityDevice & FacilityAlertRule in CANNABIS_ORG for webhook ingestion
    const deviceId = randomUUID();
    const ruleId = randomUUID();
    await withTenantTransaction(runtimePrisma, qapCtx, async (tx) => {
      await tx.facilityDevice.create({
        data: {
          id: deviceId,
          organizationId: CANNABIS_ORG,
          storageLocationId: PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2,
          deviceType: 'CLIMATE_SENSOR',
          protocol: 'HTTP_REST',
          externalDeviceId: `ha-sensor-${tag}`,
          displayName: `Sensor ${tag}`,
        },
      });
      await tx.facilityAlertRule.create({
        data: {
          id: ruleId,
          organizationId: CANNABIS_ORG,
          storageLocationId: PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2,
          name: `High Temp ${tag}`,
          metric: 'TEMP_C',
          severity: 'CRITICAL',
          maxMilli: 28000,
          isEnabled: true,
        },
      });
    });

    const authDeps = {
      repository: createPrismaEdgeTokenLookupRepository({
        prisma: runtimePrisma,
      }),
    };
    const useCase = new IngestEdgeWebhookUseCase(
      new FacilityOsRepository({
        prisma: runtimePrisma,
        alertDispatcher: new OutboxAlertDispatchAdapter(),
      }),
    );

    // Active minted token succeeds on /api/edge/alerts (201)
    const alertRes1 = await handleEdgeAlertsPost(
      new Request('https://erp.local/api/edge/alerts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mintedCannabis.rawToken}`,
        },
        body: JSON.stringify({
          alertRuleId: ruleId,
          deviceId,
          storageLocationId: PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2,
          idempotencyKey: `issue40-alert-1-${tag}`,
          triggeredAt: '2026-12-06T12:00:00.000Z',
          peakValueMilli: 30500,
        }),
      }),
      { authDeps, useCase },
    );
    expect(alertRes1.status).toBe(201);
    const alertBody1 = await alertRes1.json();

    // 2. Rotate token -> old token immediately rejected with 401 on /api/edge/rollups and /api/edge/alerts
    const rotated = await adminRepo.rotateEdgeToken(qapCtx, {
      tokenId: mintedCannabis.token.id,
    });
    expect(rotated.revokedToken.status).toBe('REVOKED');
    expect(rotated.newToken.status).toBe('ACTIVE');

    const oldRollupRes = await handleEdgeRollupsPost(
      new Request('https://erp.local/api/edge/rollups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mintedCannabis.rawToken}`,
        },
        body: JSON.stringify({
          storageLocationId: PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2,
          idempotencyKey: `issue40-rollup-old-${tag}`,
          periodStart: '2026-12-06T10:00:00.000Z',
          periodEnd: '2026-12-06T11:00:00.000Z',
          avgTempMilliC: 24000,
          avgLeafVpdMilliKpa: 950,
        }),
      }),
      { authDeps, useCase },
    );
    expect(oldRollupRes.status).toBe(401);

    const oldAlertRes = await handleEdgeAlertsPost(
      new Request('https://erp.local/api/edge/alerts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mintedCannabis.rawToken}`,
        },
        body: JSON.stringify({
          alertRuleId: ruleId,
          deviceId,
          storageLocationId: PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2,
          idempotencyKey: `issue40-alert-old-${tag}`,
          triggeredAt: '2026-12-06T12:05:00.000Z',
          peakValueMilli: 30600,
        }),
      }),
      { authDeps, useCase },
    );
    expect(oldAlertRes.status).toBe(401);

    // Rotated replacement token succeeds on /api/edge/rollups (201)
    // Use a unique per-run [periodStart, periodEnd) window so repeated runs on a
    // persistent database do not collide with the append-only unique constraint.
    const rollupStart = new Date(
      Date.now() + (Number.parseInt(tag, 16) % 1_000_000) * 1000,
    );
    const rollupEnd = new Date(rollupStart.getTime() + 3_600_000);
    const newRollupRes = await handleEdgeRollupsPost(
      new Request('https://erp.local/api/edge/rollups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rotated.rawToken}`,
        },
        body: JSON.stringify({
          storageLocationId: PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2,
          idempotencyKey: `issue40-rollup-new-${tag}`,
          periodStart: rollupStart.toISOString(),
          periodEnd: rollupEnd.toISOString(),
          avgTempMilliC: 24200,
          avgLeafVpdMilliKpa: 960,
        }),
      }),
      { authDeps, useCase },
    );
    expect(newRollupRes.status).toBe(201);

    // 3. Revoke replacement token -> immediately rejected with 401 on /api/edge/rollups and /api/edge/alerts
    const revoked = await adminRepo.revokeEdgeToken(qapCtx, {
      tokenId: rotated.newToken.id,
      reason: 'RLS revocation check',
    });
    expect(revoked.changed).toBe(true);

    const revokedRollupRes = await handleEdgeRollupsPost(
      new Request('https://erp.local/api/edge/rollups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rotated.rawToken}`,
        },
        body: JSON.stringify({
          storageLocationId: PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2,
          idempotencyKey: `issue40-rollup-revoked-${tag}`,
          periodStart: rollupEnd.toISOString(),
          periodEnd: new Date(rollupEnd.getTime() + 3_600_000).toISOString(),
          avgTempMilliC: 24200,
          avgLeafVpdMilliKpa: 960,
        }),
      }),
      { authDeps, useCase },
    );
    expect(revokedRollupRes.status).toBe(401);

    const revokedAlertRes = await handleEdgeAlertsPost(
      new Request('https://erp.local/api/edge/alerts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rotated.rawToken}`,
        },
        body: JSON.stringify({
          alertRuleId: ruleId,
          deviceId,
          storageLocationId: PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2,
          idempotencyKey: `issue40-alert-revoked-${tag}`,
          triggeredAt: '2026-12-06T12:10:00.000Z',
          peakValueMilli: 30700,
        }),
      }),
      { authDeps, useCase },
    );
    expect(revokedAlertRes.status).toBe(401);

    // 4. Cross-org FacilityAlertIncident isolation + acknowledgment with membershipId & AuditLog
    const salvageIncidents = await adminRepo.listAlertIncidents(salvageCfoCtx, {
      status: 'all',
      limit: 50,
    });
    expect(
      salvageIncidents.some((i) => i.id === alertBody1.incident.id),
    ).toBe(false);

    await expect(
      adminRepo.acknowledgeAlertIncident(salvageCfoCtx, {
        incidentId: alertBody1.incident.id,
      }),
    ).rejects.toMatchObject({ code: 'FACILITY_RESOURCE_NOT_FOUND' });

    const acked = await adminRepo.acknowledgeAlertIncident(qapCtx, {
      incidentId: alertBody1.incident.id,
      notes: 'Verified cooling fan on',
    });
    expect(acked.changed).toBe(true);
    expect(acked.incident.acknowledgedAt).not.toBeNull();
    expect(acked.incident.acknowledgedByMembershipId).not.toBeNull();
    expect(acked.incident.acknowledgedByUserId).toBe(CANNABIS_QAP);

    // CHECK constraint rejects half-acknowledged state (acknowledgedAt set without acknowledgedByMembershipId)
    await expect(
      withTenantTransaction(runtimePrisma, qapCtx, async (tx) => {
        await tx.$executeRaw`
          UPDATE "facility"."FacilityAlertIncident"
          SET "acknowledgedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3),
              "acknowledgedByMembershipId" = NULL
          WHERE "id" = ${alertBody1.incident.id}::uuid
        `;
      }),
    ).rejects.toThrow(/FacilityAlertIncident_ack_pairing_check/i);
  });

  it('Issue #41: enforces FORCE RLS, immutability triggers, atomic lot deduction + CTLS event on shippedAt, post-allocation hold block, and scoreboard pre-tax rollup as erp_app_user', async () => {
    const strainId = randomUUID();
    const flowerLotId = randomUUID();
    const holdLotId = randomUUID();
    const now = new Date();
    const tag = randomUUID().slice(0, 8);

    const qapCtx = {
      organizationId: CANNABIS_ORG,
      userId: CANNABIS_QAP,
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
    };
    const salvageCfoCtx = {
      organizationId: SALVAGE_ORG,
      userId: CFO_USER,
      role: UserRole.ARCHITECT_CFO,
    };

    const qapSession = createAuthSessionContext({
      userId: CANNABIS_QAP,
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
      activeOrganizationId: CANNABIS_ORG,
      activeOrganizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      aal: 'aal2',
      mfaEnrolled: true,
      activeMemberships: [
        {
          membershipId: randomUUID(),
          organizationId: CANNABIS_ORG,
          organizationSlug: 'ORG_CANNABIS_NURSERY_PROC',
          organizationName: 'Brockville Cannabis',
          organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
          role: UserRole.CANNABIS_QAP_COMPLIANCE,
          isDefaultWorkspace: true,
        },
      ],
    });

    // Seed isolated flower lots in CANNABIS_ORG via ownerPrisma (respecting UTC-safe casts)
    await ownerPrisma.cannabisStrain.create({
      data: {
        id: strainId,
        organizationId: CANNABIS_ORG,
        name: `Issue41-Strain-${tag}`,
      },
    });
    await ownerPrisma.cannabisLot.createMany({
      data: [
        {
          id: flowerLotId,
          organizationId: CANNABIS_ORG,
          lotBarcode: `LOT-I41-FLW-${tag}`,
          strainId,
          lotStage: CannabisLotStage.DRIED_FLOWER,
          pathogenStatus: 'CLEAN',
          complianceHold: false,
          qapReleasedAt: now,
          qapReleasedByUserId: CANNABIS_QAP,
          releaseProductClass: 'DRIED_CANNABIS',
          labCoaStorageKey: `${CANNABIS_ORG}/evidence/coa-issue41-flw-${tag}.pdf`,
          netMassTenthGrams: 10_000n,
          flowerMassTenthGrams: 9_000n,
          nonFlowerMassTenthGrams: 1_000n,
          discreteUnits: 0,
        },
        {
          id: holdLotId,
          organizationId: CANNABIS_ORG,
          lotBarcode: `LOT-I41-HLD-${tag}`,
          strainId,
          lotStage: CannabisLotStage.DRIED_FLOWER,
          pathogenStatus: 'CLEAN',
          complianceHold: false,
          qapReleasedAt: now,
          qapReleasedByUserId: CANNABIS_QAP,
          releaseProductClass: 'DRIED_CANNABIS',
          labCoaStorageKey: `${CANNABIS_ORG}/evidence/coa-issue41-hld-${tag}.pdf`,
          netMassTenthGrams: 5_000n,
          flowerMassTenthGrams: 5_000n,
          nonFlowerMassTenthGrams: 0n,
          discreteUnits: 0,
        },
      ],
    });

    const wholesaleService = new WholesaleOrdersService({
      repository: createPrismaWholesaleOrdersRepository({
        prisma: runtimePrisma,
      }),
      storage: new InMemoryStorageAdapter(),
    });

    // 1. Create order -> atomic lot deduction
    const created = await wholesaleService.createOrder(qapSession, {
      buyerName: `Ontario Buyer ${tag}`,
      buyerLicenseNumber: `LIC-ON-${tag}`,
      buyerJurisdiction: 'ON',
      issueInvoiceImmediately: true,
      lines: [
        {
          cannabisLotId: flowerLotId,
          lineItemKind: 'BULK_FLOWER',
          quantityTenthGrams: 2_000n, // 200.0 g @ $2.50/g = $500.00 (50,000 cents)
          unitPriceCents: 250n,
        },
      ],
    });

    const deductedLot = await ownerPrisma.cannabisLot.findUniqueOrThrow({
      where: { id: flowerLotId },
    });
    expect(deductedLot.netMassTenthGrams).toBe(8_000n);

    // 2. Cross-tenant FORCE RLS isolation from ORG_SALVAGE
    const crossOrgRows = await withTenantTransaction(
      runtimePrisma,
      salvageCfoCtx,
      async (tx) =>
        tx.cannabisWholesaleOrder.findMany({
          where: { id: created.order.id },
        }),
    );
    expect(crossOrgRows).toHaveLength(0);

    // 3. Immutability triggers block DELETE on order and UPDATE/DELETE on lines
    await expect(
      withTenantTransaction(runtimePrisma, qapCtx, async (tx) => {
        await tx.$executeRaw`
          DELETE FROM "cannabis"."CannabisWholesaleOrder"
          WHERE "id" = ${created.order.id}::uuid
        `;
      }),
    ).rejects.toThrow();

    await expect(
      withTenantTransaction(runtimePrisma, qapCtx, async (tx) => {
        await tx.$executeRaw`
          UPDATE "cannabis"."CannabisWholesaleOrderLine"
          SET "unitPriceCents" = 1
          WHERE "wholesaleOrderId" = ${created.order.id}::uuid
        `;
      }),
    ).rejects.toThrow();

    // 4. Mark shipped -> appends immutable B2B_WHOLESALE_TRANSFER CanonicalInventoryEvent
    const shipped = await wholesaleService.transitionOrderLifecycle(
      qapSession,
      created.order.id,
      { action: 'MARK_SHIPPED' },
    );
    expect(shipped.shippedAt).not.toBeNull();

    const ctlsEvents = await ownerPrisma.canonicalInventoryEvent.findMany({
      where: {
        organizationId: CANNABIS_ORG,
        wholesaleOrderId: created.order.id,
      },
    });
    expect(ctlsEvents).toHaveLength(1);
    expect(ctlsEvents[0]?.eventType).toBe('B2B_WHOLESALE_TRANSFER');
    expect(ctlsEvents[0]?.netMassTenthGrams).toBe(-2_000n);

    // 5. Record 50% payment -> PARTIAL -> verify buyout-scoreboard.query.ts pre-tax rollup
    const totalCents = BigInt(created.order.totalCents);
    const halfPaidCents = totalCents / 2n;
    await wholesaleService.recordPayment(qapSession, created.order.id, {
      amountCents: halfPaidCents,
      paymentMethod: 'EFT_WIRE',
      referenceNumber: `EFT-${tag}`,
      idempotencyKey: `i41-pay-${tag}`,
    });

    const scoreboardService = new BuyoutScoreboardQueryService({
      repository: createPrismaScoreboardRepository({ prisma: runtimePrisma }),
    });
    const cfoScoreboardSession = createAuthSessionContext({
      userId: PHASE1A_SEED_IDS.users.architectCfo,
      activeOrganizationId: PHASE1A_SEED_IDS.orgs.ORG_CANNABIS_NURSERY_PROC,
      activeOrganizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      role: UserRole.ARCHITECT_CFO,
      aal: 'aal2',
      mfaEnrolled: true,
      activeMemberships: [
        {
          membershipId: PHASE1A_SEED_IDS.memberships.cfoCannabis,
          organizationId: PHASE1A_SEED_IDS.orgs.ORG_CANNABIS_NURSERY_PROC,
          organizationName: 'Brockville Cannabis Nursery',
          organizationSlug: 'brockville-cannabis-nursery',
          organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
          role: UserRole.ARCHITECT_CFO,
          isDefaultWorkspace: false,
        },
      ],
    });
    await expect(
      scoreboardService.getScoreboardSnapshot(qapSession),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });
    const scoreboard = await scoreboardService.getScoreboardSnapshot(
      cfoScoreboardSession,
    );
    expect(scoreboard.actualB2bRevenue.billedPreTaxCadMinor).toBeGreaterThanOrEqual(
      50_000,
    );
    expect(scoreboard.actualB2bRevenue.settledPreTaxCadMinor).toBeGreaterThanOrEqual(
      25_000,
    );

    // 6. Post-allocation compliance hold blocks MARK_SHIPPED
    const heldOrder = await wholesaleService.createOrder(qapSession, {
      buyerName: `Hold Buyer ${tag}`,
      buyerLicenseNumber: `LIC-HLD-${tag}`,
      buyerJurisdiction: 'ON',
      issueInvoiceImmediately: true,
      lines: [
        {
          cannabisLotId: holdLotId,
          lineItemKind: 'BULK_FLOWER',
          quantityTenthGrams: 1_000n,
          unitPriceCents: 200n,
        },
      ],
    });
    await ownerPrisma.cannabisLot.update({
      where: { id: holdLotId },
      data: { complianceHold: true },
    });
    await expect(
      wholesaleService.transitionOrderLifecycle(
        qapSession,
        heldOrder.order.id,
        { action: 'MARK_SHIPPED' },
      ),
    ).rejects.toThrow();
  });
});
