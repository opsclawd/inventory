import { randomUUID } from 'node:crypto';
import {
  LocationOperationalStatus,
  OrganizationType,
  PrismaClient,
  UserRole,
} from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTransaction } from '@/infrastructure/db/tenant-transaction';
import type { AuthSessionContext } from '@/modules/shared-ops/auth';
import { createAuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import { PHASE1A_SEED_IDS } from '../../../../../prisma/seed';
import { createProductionPropagationUseCase } from '../index';

const HAS_TEST_DATABASE_URL =
  typeof process.env.TEST_DATABASE_URL === 'string' &&
  process.env.TEST_DATABASE_URL.trim().length > 0;

function requireEnvUrl(name: 'TEST_DATABASE_URL' | 'DIRECT_URL'): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(
      `${name} is required when running PostgreSQL propagation integration tests.`,
    );
  }
  return value;
}

function makeCannabisSession(input: {
  userId: string;
  organizationId: string;
  role: UserRole;
  aal?: 'aal1' | 'aal2';
}): AuthSessionContext {
  return createAuthSessionContext({
    userId: input.userId,
    activeOrganizationId: input.organizationId,
    role: input.role,
    activeOrganizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
    activeMemberships: [
      {
        membershipId: randomUUID(),
        organizationId: input.organizationId,
        organizationSlug: 'ORG_CANNABIS_TEST',
        organizationName: 'Test Brockville Cannabis Nursery',
        organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
        role: input.role,
        isDefaultWorkspace: true,
      },
    ],
    aal: input.aal ?? 'aal2',
    mfaEnrolled: true,
  });
}

describe.runIf(HAS_TEST_DATABASE_URL)(
  'Issue #23 (FR-CAN-01): Live PostgreSQL erp_app_user Propagation, RLS, Canopy & Concurrency Integration',
  () => {
    let runtimePrisma!: PrismaClient;
    let ownerPrisma!: PrismaClient;

    const tag = randomUUID().slice(0, 8).toUpperCase();
    const createdOrgIds: string[] = [];
    const createdUserIds: string[] = [];
    const createdMembershipIds: string[] = [];
    const createdLocationIds: string[] = [];

    beforeAll(async () => {
      runtimePrisma = new PrismaClient({
        datasources: { db: { url: requireEnvUrl('TEST_DATABASE_URL') } },
      });
      ownerPrisma = new PrismaClient({
        datasources: { db: { url: requireEnvUrl('DIRECT_URL') } },
      });
      await Promise.all([runtimePrisma.$connect(), ownerPrisma.$connect()]);
    });

    afterAll(async () => {
      if (ownerPrisma) {
        if (createdOrgIds.length > 0) {
          await ownerPrisma.$executeRaw`
            DELETE FROM "cannabis"."CanonicalInventoryEvent"
            WHERE "organizationId" = ANY(${createdOrgIds}::uuid[])
          `;
          await ownerPrisma.$executeRaw`
            DELETE FROM "shared"."CustodyEvent"
            WHERE "organizationId" = ANY(${createdOrgIds}::uuid[])
          `;
          await ownerPrisma.$executeRaw`
            DELETE FROM "shared"."AuditLog"
            WHERE "organizationId" = ANY(${createdOrgIds}::uuid[])
          `;
          await ownerPrisma.$executeRaw`
            DELETE FROM "cannabis"."CannabisLot"
            WHERE "organizationId" = ANY(${createdOrgIds}::uuid[])
          `;
          await ownerPrisma.$executeRaw`
            DELETE FROM "cannabis"."CannabisStrain"
            WHERE "organizationId" = ANY(${createdOrgIds}::uuid[])
          `;
        }
        if (createdMembershipIds.length > 0) {
          await ownerPrisma.$executeRaw`
            DELETE FROM "shared"."OrganizationMembership"
            WHERE "id" = ANY(${createdMembershipIds}::uuid[])
          `;
        }
        if (createdLocationIds.length > 0) {
          await ownerPrisma.$executeRaw`
            DELETE FROM "shared"."StorageLocation"
            WHERE "id" = ANY(${createdLocationIds}::uuid[])
          `;
        }
        if (createdUserIds.length > 0) {
          await ownerPrisma.$executeRaw`
            DELETE FROM "shared"."User"
            WHERE "id" = ANY(${createdUserIds}::uuid[])
          `;
        }
        if (createdOrgIds.length > 0) {
          await ownerPrisma.$executeRaw`
            DELETE FROM "shared"."Organization"
            WHERE "id" = ANY(${createdOrgIds}::uuid[])
          `;
        }
      }
      await Promise.allSettled([
        runtimePrisma?.$disconnect(),
        ownerPrisma?.$disconnect(),
      ]);
    });

    async function createIsolatedCannabisOrgFixture(suffix: string) {
      const orgId = randomUUID();
      const qapId = randomUUID();
      const techId = randomUUID();
      const qapMemId = randomUUID();
      const techMemId = randomUUID();
      const propLocId = randomUUID();
      const vegLocId = randomUUID();

      createdOrgIds.push(orgId);
      createdUserIds.push(qapId, techId);
      createdMembershipIds.push(qapMemId, techMemId);
      createdLocationIds.push(propLocId, vegLocId);

      await ownerPrisma.organization.create({
        data: {
          id: orgId,
          slug: `ORG_CANNABIS_${tag}_${suffix}`,
          name: `Cannabis Test Org ${suffix}`,
          legalEntityName: `Cannabis Test Corp ${suffix}`,
          organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
          isActive: true,
        },
      });
      await ownerPrisma.user.createMany({
        data: [
          {
            id: qapId,
            email: `qap-${tag}-${suffix}@test.local`,
            fullName: `QAP ${suffix}`,
            role: UserRole.CANNABIS_QAP_COMPLIANCE,
            mfaEnrolled: true,
            isActive: true,
          },
          {
            id: techId,
            email: `tech-${tag}-${suffix}@test.local`,
            fullName: `Tech ${suffix}`,
            role: UserRole.NURSERY_CULTIVATION_TECH,
            mfaEnrolled: false,
            isActive: true,
          },
        ],
      });
      await ownerPrisma.organizationMembership.createMany({
        data: [
          {
            id: qapMemId,
            organizationId: orgId,
            userId: qapId,
            role: UserRole.CANNABIS_QAP_COMPLIANCE,
            isDefaultWorkspace: true,
            isActive: true,
          },
          {
            id: techMemId,
            organizationId: orgId,
            userId: techId,
            role: UserRole.NURSERY_CULTIVATION_TECH,
            isDefaultWorkspace: true,
            isActive: true,
          },
        ],
      });
      await ownerPrisma.storageLocation.createMany({
        data: [
          {
            id: propLocId,
            organizationId: orgId,
            allowedOrgType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
            locationOperationalStatus: LocationOperationalStatus.ACTIVE,
            allowsWholeVehicleDismantling: false,
            siteCode: 'BROCK',
            zoneCode: 'ZONE_BROCKVILLE_FACILITY',
            containerCode: 'PROP',
            rackCode: 'R1',
            shelfCode: 'T1',
            binCode: 'B01',
            fullQrBarcode: `BROCK-PROP-${tag}-${suffix}`,
          },
          {
            id: vegLocId,
            organizationId: orgId,
            allowedOrgType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
            locationOperationalStatus: LocationOperationalStatus.ACTIVE,
            allowsWholeVehicleDismantling: false,
            siteCode: 'BROCK',
            zoneCode: 'ZONE_BROCKVILLE_FACILITY',
            containerCode: 'VEG',
            rackCode: 'R1',
            shelfCode: 'T2',
            binCode: 'B01',
            fullQrBarcode: `BROCK-VEG-${tag}-${suffix}`,
          },
        ],
      });

      return {
        orgId,
        qapId,
        techId,
        qapMemId,
        techMemId,
        propBarcode: `BROCK-PROP-${tag}-${suffix}`,
        vegBarcode: `BROCK-VEG-${tag}-${suffix}`,
      };
    }

    it('enforces HLVd quarantine/QAP release, 800 m² concurrent cap, RULE-ZONE-001, roomCode sync, idempotency, multi-tenant isolation & revocation as erp_app_user', async () => {
      const orgA = await createIsolatedCannabisOrgFixture('A');
      const orgB = await createIsolatedCannabisOrgFixture('B');
      const useCase = createProductionPropagationUseCase({
        prisma: runtimePrisma,
      });

      const techASession = makeCannabisSession({
        userId: orgA.techId,
        organizationId: orgA.orgId,
        role: UserRole.NURSERY_CULTIVATION_TECH,
        aal: 'aal1',
      });
      const qapASession = makeCannabisSession({
        userId: orgA.qapId,
        organizationId: orgA.orgId,
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
        aal: 'aal2',
      });
      const techBSession = makeCannabisSession({
        userId: orgB.techId,
        organizationId: orgB.orgId,
        role: UserRole.NURSERY_CULTIVATION_TECH,
        aal: 'aal1',
      });

      // 1. Register mother in Org A + quarantine -> hard-block -> QAP aal2 release -> propagate
      const motherA = await useCase.registerMother(techASession, {
        idempotencyKey: randomUUID(),
        newStrain: { name: `Pink Kush ${tag}` },
        locationBarcode: orgA.propBarcode,
        pathogenStatus: 'CLEAN',
        canopyAreaSqCm: 3_000_000, // 300 m²
      });

      await useCase.updateMotherPathogenStatus(techASession, {
        idempotencyKey: randomUUID(),
        lotId: motherA.lot.id,
        pathogenStatus: 'QUARANTINED_POSITIVE',
      });

      await expect(
        useCase.propagateClones(techASession, {
          idempotencyKey: randomUUID(),
          parentMotherLotId: motherA.lot.id,
          plantCount: 20,
          locationBarcode: orgA.propBarcode,
        }),
      ).rejects.toMatchObject({ code: 'MOTHER_PATHOGEN_QUARANTINED', status: 422 });

      await useCase.updateMotherPathogenStatus(qapASession, {
        idempotencyKey: randomUUID(),
        lotId: motherA.lot.id,
        pathogenStatus: 'CLEAN',
      });

      const cloneKey = randomUUID();
      const cloneA = await useCase.propagateClones(techASession, {
        idempotencyKey: cloneKey,
        parentMotherLotId: motherA.lot.id,
        lotStage: 'CLONE_TRAY',
        plantCount: 30,
        locationBarcode: orgA.propBarcode,
        canopyAreaSqCm: 2_000_000, // total 500 m²
      });
      expect(cloneA.lot.roomCode).toBe('PROP');

      // Idempotent replay produces 0 duplicate CanonicalInventoryEvent rows
      const cloneReplay = await useCase.propagateClones(techASession, {
        idempotencyKey: cloneKey,
        parentMotherLotId: motherA.lot.id,
        lotStage: 'CLONE_TRAY',
        plantCount: 30,
        locationBarcode: orgA.propBarcode,
        canopyAreaSqCm: 2_000_000,
      });
      expect(cloneReplay.replayed).toBe(true);

      // 2. Relocate cloneA to VEG location without explicit roomCode -> roomCode syncs to 'VEG' + in-place resize
      const moved = await useCase.moveLotLocation(techASession, {
        idempotencyKey: randomUUID(),
        lotId: cloneA.lot.id,
        locationBarcode: orgA.vegBarcode,
        canopyAreaSqCm: 2_500_000, // total 550 m²
        expectedVersion: cloneA.lot.version,
      });
      expect(moved.lot.roomCode).toBe('VEG');
      expect(moved.canopyMeter.totalActiveAreaSqCm).toBe(5_500_000);

      // 3. Concurrent propagation against remaining 250 m² (only 1 of 2 x 200 m² requests can succeed)
      const [c1, c2] = await Promise.allSettled([
        useCase.propagateClones(techASession, {
          idempotencyKey: randomUUID(),
          parentMotherLotId: motherA.lot.id,
          plantCount: 10,
          locationBarcode: orgA.vegBarcode,
          canopyAreaSqCm: 2_000_000,
        }),
        useCase.propagateClones(techASession, {
          idempotencyKey: randomUUID(),
          parentMotherLotId: motherA.lot.id,
          plantCount: 10,
          locationBarcode: orgA.vegBarcode,
          canopyAreaSqCm: 2_000_000,
        }),
      ]);
      const fulfilled = [c1, c2].filter((r) => r.status === 'fulfilled');
      const rejected = [c1, c2].filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toMatchObject({
        code: 'CANOPY_LIMIT_EXCEEDED',
        status: 422,
      });

      // 4. Cross-tenant salvage location KEMP blocked with 422 SITE_ZONING_VIOLATION
      await expect(
        useCase.propagateClones(techASession, {
          idempotencyKey: randomUUID(),
          parentMotherLotId: motherA.lot.id,
          plantCount: 5,
          locationBarcode: 'KEMP-C01-R01-S01-B01',
        }),
      ).rejects.toMatchObject({ code: 'SITE_ZONING_VIOLATION', status: 422 });

      // 5. Witness 2: Second independent cannabis tenant Org B auto-mints barcodes under FORCE RLS with zero collision & zero cross-tenant visibility
      const motherB = await useCase.registerMother(techBSession, {
        idempotencyKey: randomUUID(),
        newStrain: { name: `Sour Diesel ${tag}` },
        locationBarcode: orgB.propBarcode,
        pathogenStatus: 'CLEAN',
        canopyAreaSqCm: 1_000_000,
      });
      const cloneB = await useCase.propagateClones(techBSession, {
        idempotencyKey: randomUUID(),
        parentMotherLotId: motherB.lot.id,
        plantCount: 12,
        locationBarcode: orgB.vegBarcode,
      });
      expect(motherB.lot.lotBarcode).not.toBe(motherA.lot.lotBarcode);
      expect(cloneB.lot.lotBarcode).not.toBe(cloneA.lot.lotBarcode);

      const overviewB = await useCase.getOverview(techBSession);
      expect(overviewB.activeLots.every((l) => l.organizationId === orgB.orgId)).toBe(
        true,
      );
      expect(overviewB.canopyMeter.totalActiveAreaSqCm).toBe(1_000_000);

      // 6. PostgreSQL CHECK constraint rejects negative or > 8,000,000 canopyAreaSqCm
      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: orgB.orgId,
            userId: orgB.techId,
            role: UserRole.NURSERY_CULTIVATION_TECH,
          },
          async (tx) => {
            await tx.$executeRaw`
              UPDATE "cannabis"."CannabisLot"
              SET "canopyAreaSqCm" = 8000001
              WHERE "id" = ${motherB.lot.id}::uuid
            `;
          },
        ),
      ).rejects.toThrow(/cannabis_lot_canopy_area_non_negative/i);

      // 7. Immediate revocation denial (OrganizationMembership.isActive = false)
      await ownerPrisma.organizationMembership.update({
        where: { id: orgB.techMemId },
        data: { isActive: false, deactivatedAt: new Date() },
      });
      await expect(useCase.getOverview(techBSession)).rejects.toMatchObject({
        code: 'MEMBERSHIP_REVOKED_OR_INACTIVE',
        status: 403,
      });
    });
  },
);
