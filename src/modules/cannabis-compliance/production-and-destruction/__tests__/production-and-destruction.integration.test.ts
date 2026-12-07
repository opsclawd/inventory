import { randomUUID } from 'node:crypto';
import {
  CannabisLotStage,
  LocationOperationalStatus,
  OrganizationType,
  PrismaClient,
  UserRole,
} from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  projectCraB300MonthlyReturn,
  projectCtlsMonthlyReconciliation,
} from '@/core/domain/cannabis';
import { withTenantTransaction } from '@/infrastructure/db/tenant-transaction';
import type { AuthSessionContext } from '@/modules/shared-ops/auth';
import { createAuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import { PHASE1A_SEED_IDS } from '../../../../../prisma/seed';
import {
  createDestructionUseCase,
  createProductionRunUseCase,
} from '../index';

const HAS_TEST_DATABASE_URL =
  typeof process.env.TEST_DATABASE_URL === 'string' &&
  process.env.TEST_DATABASE_URL.trim().length > 0;

function requireEnvUrl(name: 'TEST_DATABASE_URL' | 'DIRECT_URL'): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(
      `${name} is required when running PostgreSQL Issue #24 integration tests.`,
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
        organizationName: 'Test Brockville Cannabis Processing',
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
  'Issue #24 (FR-CAN-02 & FR-CAN-03): Live PostgreSQL erp_app_user Production Runs, Triggers, Concurrency, Destruction & RLS',
  () => {
    let runtimePrisma!: PrismaClient;
    let runtimePrismaSecond!: PrismaClient;
    let ownerPrisma!: PrismaClient;

    const tag = randomUUID().slice(0, 8).toUpperCase();
    const createdMembershipIds: string[] = [];

    beforeAll(async () => {
      runtimePrisma = new PrismaClient({
        datasources: { db: { url: requireEnvUrl('TEST_DATABASE_URL') } },
      });
      runtimePrismaSecond = new PrismaClient({
        datasources: { db: { url: requireEnvUrl('TEST_DATABASE_URL') } },
      });
      ownerPrisma = new PrismaClient({
        datasources: { db: { url: requireEnvUrl('DIRECT_URL') } },
      });
      await Promise.all([
        runtimePrisma.$connect(),
        runtimePrismaSecond.$connect(),
        ownerPrisma.$connect(),
      ]);
    });

    afterAll(async () => {
      if (ownerPrisma && createdMembershipIds.length > 0) {
        await ownerPrisma.$executeRaw`
          DELETE FROM "shared"."OrganizationMembership"
          WHERE "id" = ANY(${createdMembershipIds}::uuid[])
        `;
      }
      await Promise.allSettled([
        runtimePrisma?.$disconnect(),
        runtimePrismaSecond?.$disconnect(),
        ownerPrisma?.$disconnect(),
      ]);
    });

    async function createIsolatedCannabisOrgFixture(
      suffix: string,
      policyConfigJson?: Record<string, unknown>,
    ) {
      const orgId = randomUUID();
      const qapId = randomUUID();
      const techId = randomUUID();
      const hunterId = randomUUID();
      const qapMemId = randomUUID();
      const techMemId = randomUUID();
      const hunterMemId = randomUUID();
      const propLocId = randomUUID();
      const cureLocId = randomUUID();
      const strainId = randomUUID();

      createdMembershipIds.push(qapMemId, techMemId, hunterMemId);

      await ownerPrisma.organization.create({
        data: {
          id: orgId,
          slug: `ORG_CAN_I24_${tag}_${suffix}`,
          name: `Cannabis I24 Test Org ${suffix}`,
          legalEntityName: `Cannabis I24 Test Corp ${suffix}`,
          organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
          isActive: true,
          ...(policyConfigJson ? { policyConfigJson: policyConfigJson as object } : {}),
        },
      });
      await ownerPrisma.user.createMany({
        data: [
          {
            id: qapId,
            email: `qap-i24-${tag}-${suffix}@test.local`,
            fullName: `QAP ${suffix}`,
            role: UserRole.CANNABIS_QAP_COMPLIANCE,
            mfaEnrolled: true,
            isActive: true,
          },
          {
            id: techId,
            email: `tech-i24-${tag}-${suffix}@test.local`,
            fullName: `Tech ${suffix}`,
            role: UserRole.NURSERY_CULTIVATION_TECH,
            mfaEnrolled: true,
            isActive: true,
          },
          {
            id: hunterId,
            email: `hunter-i24-${tag}-${suffix}@test.local`,
            fullName: `Hunter ${suffix}`,
            role: UserRole.HUNTER_MECHANIC,
            mfaEnrolled: true,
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
          {
            id: hunterMemId,
            organizationId: orgId,
            userId: hunterId,
            role: UserRole.NURSERY_CULTIVATION_TECH,
            isDefaultWorkspace: false,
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
            id: cureLocId,
            organizationId: orgId,
            allowedOrgType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
            locationOperationalStatus: LocationOperationalStatus.ACTIVE,
            allowsWholeVehicleDismantling: false,
            siteCode: 'BROCK',
            zoneCode: 'ZONE_BROCKVILLE_FACILITY',
            containerCode: 'CURE',
            rackCode: 'R1',
            shelfCode: 'S1',
            binCode: 'B01',
            fullQrBarcode: `BROCK-CURE-${tag}-${suffix}`,
          },
        ],
      });
      await ownerPrisma.cannabisStrain.create({
        data: {
          id: strainId,
          organizationId: orgId,
          name: `Pink Kush ${tag}-${suffix}`,
          lineage: 'OG Kush',
        },
      });

      return {
        orgId,
        qapId,
        techId,
        hunterId,
        qapMemId,
        techMemId,
        propLocId,
        cureLocId,
        strainId,
        propBarcode: `BROCK-PROP-${tag}-${suffix}`,
        cureBarcode: `BROCK-CURE-${tag}-${suffix}`,
      };
    }

    it('verifies all 10 PRD FR-CAN-02 acceptance scenarios, SQL triggers, FOR UPDATE concurrency, and post-finalization immutability as erp_app_user', async () => {
      const orgA = await createIsolatedCannabisOrgFixture('SCENARIOS');
      const prodUseCase = createProductionRunUseCase({
        prisma: runtimePrisma,
      });
      const techSession = makeCannabisSession({
        userId: orgA.techId,
        organizationId: orgA.orgId,
        role: UserRole.NURSERY_CULTIVATION_TECH,
        aal: 'aal2',
      });
      const qapSession = makeCannabisSession({
        userId: orgA.qapId,
        organizationId: orgA.orgId,
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
        aal: 'aal2',
      });

      // Scenario 1 (1:N DRYING_CURING + Room 124 preservation + explicit startedAt)
      const chopTimestamp = new Date(
        Date.now() - 2 * 24 * 60 * 60 * 1000,
      ).toISOString();
      const fresh100k = await prodUseCase.recordHarvestIntake(techSession, {
        idempotencyKey: randomUUID(),
        strainId: orgA.strainId,
        lotStage: 'FRESH_HARVEST',
        locationBarcode: orgA.cureBarcode,
        roomCode: 'ROOM_124',
        harvestedAt: chopTimestamp,
        netMassTenthGrams: '100000',
      });

      const run1 = await prodUseCase.createProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        runType: 'DRYING_CURING',
        startedAt: chopTimestamp,
      });
      await prodUseCase.startProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run1.run.id,
      });
      // Stage output BEFORE input to confirm order-independent roomCode backfill too
      const outFlower = await prodUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run1.run.id,
        newOutputLot: {
          strainId: orgA.strainId,
          lotStage: 'DRIED_FLOWER',
          locationBarcode: orgA.cureBarcode,
        },
        yieldedMassTenthGrams: '18000',
      });
      const outTrim = await prodUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run1.run.id,
        newOutputLot: {
          strainId: orgA.strainId,
          lotStage: 'TRIM_BIOMASS',
          locationBarcode: orgA.cureBarcode,
        },
        yieldedMassTenthGrams: '5000',
      });
      const flowerLotId = outFlower.run.outputs.find(
        (o) => o.outputLotStage === 'DRIED_FLOWER',
      )!.outputLotId;
      const trimLotId = outTrim.run.outputs.find(
        (o) => o.outputLotStage === 'TRIM_BIOMASS',
      )!.outputLotId;

      await prodUseCase.addOrUpdateRunInput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run1.run.id,
        sourceLotId: fresh100k.lot.id,
        consumedMassTenthGrams: '100000',
      });

      const fin1Key = randomUUID();
      const fin1 = await prodUseCase.finalizeProductionRun(techSession, {
        idempotencyKey: fin1Key,
        productionRunId: run1.run.id,
        processLossMassTenthGrams: '76000',
        destroyedByproductMassTenthGrams: '1000',
        unaccountedVarianceTenthGrams: '0',
      });
      expect(fin1.requiresQapVarianceReview).toBe(false);
      expect(
        fin1.run.outputs.every((o) => o.outputRoomCode === 'ROOM_124'),
      ).toBe(true);

      // Scenario 10a: Idempotent retry returns replayed=true & 0 duplicate events
      const fin1Replay = await prodUseCase.finalizeProductionRun(techSession, {
        idempotencyKey: fin1Key,
        productionRunId: run1.run.id,
        processLossMassTenthGrams: '76000',
        destroyedByproductMassTenthGrams: '1000',
        unaccountedVarianceTenthGrams: '0',
      });
      expect(fin1Replay.replayed).toBe(true);

      // Scenario 2 (M:1 SOLVENTLESS_ICE_WATER_HASH)
      const fresh30k = await prodUseCase.recordHarvestIntake(techSession, {
        idempotencyKey: randomUUID(),
        strainId: orgA.strainId,
        lotStage: 'FRESH_HARVEST',
        locationBarcode: orgA.propBarcode,
        netMassTenthGrams: '30000',
      });
      const fresh20k = await prodUseCase.recordHarvestIntake(techSession, {
        idempotencyKey: randomUUID(),
        strainId: orgA.strainId,
        lotStage: 'FRESH_HARVEST',
        locationBarcode: orgA.propBarcode,
        netMassTenthGrams: '20000',
      });
      const run2 = await prodUseCase.createProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        runType: 'SOLVENTLESS_ICE_WATER_HASH',
      });
      await prodUseCase.startProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run2.run.id,
      });
      await prodUseCase.addOrUpdateRunInput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run2.run.id,
        sourceLotId: fresh30k.lot.id,
        consumedMassTenthGrams: '30000',
      });
      await prodUseCase.addOrUpdateRunInput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run2.run.id,
        sourceLotId: fresh20k.lot.id,
        consumedMassTenthGrams: '20000',
      });
      await prodUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run2.run.id,
        newOutputLot: {
          strainId: orgA.strainId,
          lotStage: 'BUBBLE_HASH_INTERMEDIATE',
          locationBarcode: orgA.cureBarcode,
        },
        yieldedMassTenthGrams: '7500',
      });
      const fin2 = await prodUseCase.finalizeProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run2.run.id,
        processLossMassTenthGrams: '1000',
        destroyedByproductMassTenthGrams: '41500',
        unaccountedVarianceTenthGrams: '0',
      });
      expect(fin2.run.totalInputMassTenthGrams).toBe('50000');

      // Scenario 3 (Partial Consumption: 20,000 of 50,000 -> 30,000 left; 30,001 rejected)
      const bulk50k = await prodUseCase.recordHarvestIntake(techSession, {
        idempotencyKey: randomUUID(),
        strainId: orgA.strainId,
        lotStage: 'DRIED_FLOWER',
        locationBarcode: orgA.cureBarcode,
        netMassTenthGrams: '50000',
      });
      const run3 = await prodUseCase.createProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        runType: 'ROSIN_PRESSING',
      });
      await prodUseCase.startProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run3.run.id,
      });
      await prodUseCase.addOrUpdateRunInput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run3.run.id,
        sourceLotId: bulk50k.lot.id,
        consumedMassTenthGrams: '20000',
      });
      await prodUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run3.run.id,
        newOutputLot: {
          strainId: orgA.strainId,
          lotStage: 'LIVE_ROSIN_EXTRACT',
          locationBarcode: orgA.cureBarcode,
        },
        yieldedMassTenthGrams: '4000',
        yieldedTotalThcMg: '100000',
      });
      await prodUseCase.finalizeProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run3.run.id,
        processLossMassTenthGrams: '1000',
        destroyedByproductMassTenthGrams: '15000',
        unaccountedVarianceTenthGrams: '0',
      });
      const run3b = await prodUseCase.createProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        runType: 'ROSIN_PRESSING',
      });
      await expect(
        prodUseCase.addOrUpdateRunInput(techSession, {
          idempotencyKey: randomUUID(),
          productionRunId: run3b.run.id,
          sourceLotId: bulk50k.lot.id,
          consumedMassTenthGrams: '30001',
        }),
      ).rejects.toMatchObject({ code: 'INSUFFICIENT_LOT_MASS', status: 422 });

      // Scenario 4 & 5 (Direct DB trigger rejection on 0 inputs / 0 outputs)
      const zeroInputRun = await prodUseCase.createProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        runType: 'PACKAGING_LABELLING',
      });
      await prodUseCase.startProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: zeroInputRun.run.id,
      });
      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: orgA.orgId,
            userId: orgA.techId,
            role: UserRole.NURSERY_CULTIVATION_TECH,
          },
          (tx) =>
            tx.productionRun.update({
              where: {
                organizationId_id: {
                  organizationId: orgA.orgId,
                  id: zeroInputRun.run.id,
                },
              },
              data: { status: 'FINALIZED' },
            }),
        ),
      ).rejects.toThrow(/at least one ProductionRunInput/i);

      await prodUseCase.addOrUpdateRunInput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: zeroInputRun.run.id,
        sourceLotId: bulk50k.lot.id,
        consumedMassTenthGrams: '1000',
      });
      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: orgA.orgId,
            userId: orgA.techId,
            role: UserRole.NURSERY_CULTIVATION_TECH,
          },
          (tx) =>
            tx.productionRun.update({
              where: {
                organizationId_id: {
                  organizationId: orgA.orgId,
                  id: zeroInputRun.run.id,
                },
              },
              data: {
                status: 'FINALIZED',
                totalInputMassTenthGrams: 1000n,
              },
            }),
        ),
      ).rejects.toThrow(/at least one ProductionRunOutput/i);

      // Scenario 6 (Child-sum mismatch at both use-case & DB trigger layers)
      await prodUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: zeroInputRun.run.id,
        newOutputLot: {
          strainId: orgA.strainId,
          lotStage: 'DRIED_FLOWER',
          locationBarcode: orgA.cureBarcode,
        },
        yieldedMassTenthGrams: '1000',
      });
      await expect(
        prodUseCase.finalizeProductionRun(techSession, {
          idempotencyKey: randomUUID(),
          productionRunId: zeroInputRun.run.id,
          processLossMassTenthGrams: 0n,
          destroyedByproductMassTenthGrams: 0n,
          unaccountedVarianceTenthGrams: 0n,
          declaredTotalInputMassTenthGrams: '999',
        }),
      ).rejects.toMatchObject({
        code: 'PRODUCTION_RUN_TOTAL_MISMATCH',
        status: 422,
      });
      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: orgA.orgId,
            userId: orgA.techId,
            role: UserRole.NURSERY_CULTIVATION_TECH,
          },
          (tx) =>
            tx.productionRun.update({
              where: {
                organizationId_id: {
                  organizationId: orgA.orgId,
                  id: zeroInputRun.run.id,
                },
              },
              data: {
                status: 'FINALIZED',
                totalInputMassTenthGrams: 999n,
                totalOutputMassTenthGrams: 1000n,
              },
            }),
        ),
      ).rejects.toThrow(/disagrees with sum of ProductionRunInput/i);

      // Scenario 7a (1.5% <= 2.0%) vs Scenario 7b (2.5% > 2.0% QAP hold & sign-off)
      const varLot = await prodUseCase.recordHarvestIntake(techSession, {
        idempotencyKey: randomUUID(),
        strainId: orgA.strainId,
        lotStage: 'DRIED_FLOWER',
        locationBarcode: orgA.cureBarcode,
        netMassTenthGrams: '30000',
      });
      const r7a = await prodUseCase.createProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        runType: 'PACKAGING_LABELLING',
      });
      await prodUseCase.startProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: r7a.run.id,
      });
      await prodUseCase.addOrUpdateRunInput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: r7a.run.id,
        sourceLotId: varLot.lot.id,
        consumedMassTenthGrams: '10000',
      });
      await prodUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: r7a.run.id,
        newOutputLot: {
          strainId: orgA.strainId,
          lotStage: 'DRIED_FLOWER',
          locationBarcode: orgA.cureBarcode,
        },
        yieldedMassTenthGrams: '9850',
      });
      const fin7a = await prodUseCase.finalizeProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: r7a.run.id,
        processLossMassTenthGrams: 0n,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: '150',
      });
      expect(fin7a.requiresQapVarianceReview).toBe(false);

      // 2.5% variance (250 / 10,000) -> blocked without hold or QAP sign-off -> succeeds with hold -> succeeds with QAP sign-off
      const r7b = await prodUseCase.createProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        runType: 'PACKAGING_LABELLING',
      });
      await prodUseCase.startProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: r7b.run.id,
      });
      await prodUseCase.addOrUpdateRunInput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: r7b.run.id,
        sourceLotId: varLot.lot.id,
        consumedMassTenthGrams: '10000',
      });
      await prodUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: r7b.run.id,
        newOutputLot: {
          strainId: orgA.strainId,
          lotStage: 'DRIED_FLOWER',
          locationBarcode: orgA.cureBarcode,
        },
        yieldedMassTenthGrams: '9750',
      });
      await expect(
        prodUseCase.finalizeProductionRun(techSession, {
          idempotencyKey: randomUUID(),
          productionRunId: r7b.run.id,
          processLossMassTenthGrams: 0n,
          destroyedByproductMassTenthGrams: 0n,
          unaccountedVarianceTenthGrams: '250',
        }),
      ).rejects.toMatchObject({
        code: 'QAP_VARIANCE_REVIEW_REQUIRED',
        status: 422,
      });

      const fin7bHold = await prodUseCase.finalizeProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: r7b.run.id,
        processLossMassTenthGrams: 0n,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: '250',
        placeOutputsOnComplianceHold: true,
      });
      expect(fin7bHold.requiresQapVarianceReview).toBe(true);
      expect(fin7bHold.allOutputsOnComplianceHold).toBe(true);

      const r7c = await prodUseCase.createProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        runType: 'PACKAGING_LABELLING',
      });
      await prodUseCase.startProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: r7c.run.id,
      });
      await prodUseCase.addOrUpdateRunInput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: r7c.run.id,
        sourceLotId: varLot.lot.id,
        consumedMassTenthGrams: '10000',
      });
      await prodUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: r7c.run.id,
        newOutputLot: {
          strainId: orgA.strainId,
          lotStage: 'DRIED_FLOWER',
          locationBarcode: orgA.cureBarcode,
        },
        yieldedMassTenthGrams: '9750',
      });
      const fin7cQap = await prodUseCase.finalizeProductionRun(qapSession, {
        idempotencyKey: randomUUID(),
        productionRunId: r7c.run.id,
        processLossMassTenthGrams: 0n,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: '250',
        qapVarianceReasonNote: 'QAP verified scale recalibration variance.',
      });
      expect(fin7cQap.run.verifiedByQapUserId).toBe(orgA.qapId);

      // Scenario 8 (Concurrent Child Mutation vs Finalization FOR UPDATE serialization — BOTH deterministic orderings)
      const concLot = await prodUseCase.recordHarvestIntake(techSession, {
        idempotencyKey: randomUUID(),
        strainId: orgA.strainId,
        lotStage: 'DRIED_FLOWER',
        locationBarcode: orgA.cureBarcode,
        netMassTenthGrams: '20000',
      });
      const extraLot = await prodUseCase.recordHarvestIntake(techSession, {
        idempotencyKey: randomUUID(),
        strainId: orgA.strainId,
        lotStage: 'DRIED_FLOWER',
        locationBarcode: orgA.cureBarcode,
        netMassTenthGrams: '5000',
      });
      const prodUseCaseSecond = createProductionRunUseCase({
        prisma: runtimePrismaSecond,
      });

      // Ordering A: Finalizer holds parent ProductionRun FOR UPDATE first -> commits FINALIZED -> blocked child mutation sees FINALIZED (PRODUCTION_RUN_IMMUTABLE)
      const concRunA = await prodUseCase.createProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        runType: 'PACKAGING_LABELLING',
      });
      await prodUseCase.startProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: concRunA.run.id,
      });
      await prodUseCase.addOrUpdateRunInput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: concRunA.run.id,
        sourceLotId: concLot.lot.id,
        consumedMassTenthGrams: '5000',
      });
      const concOutA = await prodUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: concRunA.run.id,
        newOutputLot: {
          strainId: orgA.strainId,
          lotStage: 'DRIED_FLOWER',
          locationBarcode: orgA.cureBarcode,
        },
        yieldedMassTenthGrams: '5000',
      });
      const concOutLotAId = concOutA.run.outputs[0]!.outputLotId;

      let signalFinalizerLocked!: () => void;
      const finalizerLockedPromise = new Promise<void>((resolve) => {
        signalFinalizerLocked = resolve;
      });

      const finalizerTxPromise = withTenantTransaction(
        runtimePrisma,
        {
          organizationId: orgA.orgId,
          userId: orgA.techId,
          role: UserRole.NURSERY_CULTIVATION_TECH,
        },
        async (tx) => {
          await tx.$queryRaw`
            SELECT p."id"
            FROM "cannabis"."ProductionRun" p
            WHERE p."organizationId" = ${orgA.orgId}::uuid
              AND p."id" = ${concRunA.run.id}::uuid
            FOR UPDATE
          `;
          signalFinalizerLocked();
          await new Promise((r) => setTimeout(r, 150));

          await tx.cannabisLot.update({
            where: { id: concLot.lot.id },
            data: {
              netMassTenthGrams: { decrement: 5000n },
              flowerMassTenthGrams: { decrement: 5000n },
              version: { increment: 1 },
            },
          });
          await tx.cannabisLot.update({
            where: { id: concOutLotAId },
            data: {
              netMassTenthGrams: { increment: 5000n },
              flowerMassTenthGrams: { increment: 5000n },
              version: { increment: 1 },
            },
          });
          await tx.productionRun.update({
            where: {
              organizationId_id: {
                organizationId: orgA.orgId,
                id: concRunA.run.id,
              },
            },
            data: {
              status: 'FINALIZED',
              totalInputMassTenthGrams: 5000n,
              totalOutputMassTenthGrams: 5000n,
              processLossMassTenthGrams: 0n,
              destroyedByproductMassTenthGrams: 0n,
              unaccountedVarianceTenthGrams: 0n,
              variancePercentage: '0.000',
              requiresQapVarianceReview: false,
              completedAt: new Date(),
            },
          });
        },
      );

      await finalizerLockedPromise;
      const blockedChildPromise = prodUseCaseSecond.addOrUpdateRunInput(
        techSession,
        {
          idempotencyKey: randomUUID(),
          productionRunId: concRunA.run.id,
          sourceLotId: extraLot.lot.id,
          consumedMassTenthGrams: '2000',
        },
      );
      await expect(finalizerTxPromise).resolves.toBeUndefined();
      await expect(blockedChildPromise).rejects.toMatchObject({
        code: 'PRODUCTION_RUN_IMMUTABLE',
        status: 422,
      });

      // Ordering B: Child mutation holds parent ProductionRun FOR UPDATE first -> inserts extra input -> blocked finalizer rejects stale declaredTotalInputMassTenthGrams with PRODUCTION_RUN_TOTAL_MISMATCH
      const concRunB = await prodUseCase.createProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        runType: 'PACKAGING_LABELLING',
      });
      await prodUseCase.startProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: concRunB.run.id,
      });
      await prodUseCase.addOrUpdateRunInput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: concRunB.run.id,
        sourceLotId: concLot.lot.id,
        consumedMassTenthGrams: '5000',
      });
      await prodUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: concRunB.run.id,
        newOutputLot: {
          strainId: orgA.strainId,
          lotStage: 'DRIED_FLOWER',
          locationBarcode: orgA.cureBarcode,
        },
        yieldedMassTenthGrams: '5000',
      });

      let signalChildLocked!: () => void;
      const childLockedPromise = new Promise<void>((resolve) => {
        signalChildLocked = resolve;
      });

      const childTxPromise = withTenantTransaction(
        runtimePrismaSecond,
        {
          organizationId: orgA.orgId,
          userId: orgA.techId,
          role: UserRole.NURSERY_CULTIVATION_TECH,
        },
        async (tx) => {
          await tx.$queryRaw`
            SELECT p."id"
            FROM "cannabis"."ProductionRun" p
            WHERE p."organizationId" = ${orgA.orgId}::uuid
              AND p."id" = ${concRunB.run.id}::uuid
            FOR UPDATE
          `;
          signalChildLocked();
          await new Promise((r) => setTimeout(r, 150));

          await tx.productionRunInput.create({
            data: {
              id: randomUUID(),
              organizationId: orgA.orgId,
              productionRunId: concRunB.run.id,
              sourceLotId: extraLot.lot.id,
              consumedMassTenthGrams: 2000n,
              consumedFlowerMassTenthGrams: 2000n,
              consumedNonFlowerMassTenthGrams: 0n,
              consumedDiscreteUnits: 0,
              consumedTotalThcMg: null,
            },
          });
          await tx.productionRun.update({
            where: {
              organizationId_id: {
                organizationId: orgA.orgId,
                id: concRunB.run.id,
              },
            },
            data: {
              totalInputMassTenthGrams: 7000n,
            },
          });
        },
      );

      await childLockedPromise;
      const blockedFinalizerPromise = prodUseCase.finalizeProductionRun(
        techSession,
        {
          idempotencyKey: randomUUID(),
          productionRunId: concRunB.run.id,
          processLossMassTenthGrams: 0n,
          destroyedByproductMassTenthGrams: 0n,
          unaccountedVarianceTenthGrams: 0n,
          declaredTotalInputMassTenthGrams: '5000',
        },
      );
      await expect(childTxPromise).resolves.toBeUndefined();
      await expect(blockedFinalizerPromise).rejects.toMatchObject({
        code: 'PRODUCTION_RUN_TOTAL_MISMATCH',
        status: 422,
      });

      // Scenario 9 (Post-finalization immutability on parent + child tables, including DELETE on ProductionRun and ProductionRunOutput)
      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: orgA.orgId,
            userId: orgA.techId,
            role: UserRole.NURSERY_CULTIVATION_TECH,
          },
          (tx) =>
            tx.productionRun.update({
              where: {
                organizationId_id: {
                  organizationId: orgA.orgId,
                  id: fin1.run.id,
                },
              },
              data: { processLossMassTenthGrams: 1n },
            }),
        ),
      ).rejects.toThrow(/immutable/i);

      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: orgA.orgId,
            userId: orgA.techId,
            role: UserRole.NURSERY_CULTIVATION_TECH,
          },
          (tx) =>
            tx.productionRun.delete({
              where: {
                organizationId_id: {
                  organizationId: orgA.orgId,
                  id: fin1.run.id,
                },
              },
            }),
        ),
      ).rejects.toThrow();

      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: orgA.orgId,
            userId: orgA.techId,
            role: UserRole.NURSERY_CULTIVATION_TECH,
          },
          (tx) =>
            tx.productionRunInput.deleteMany({
              where: {
                organizationId: orgA.orgId,
                productionRunId: fin1.run.id,
              },
            }),
        ),
      ).rejects.toThrow(/FINALIZED/i);

      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: orgA.orgId,
            userId: orgA.techId,
            role: UserRole.NURSERY_CULTIVATION_TECH,
          },
          (tx) =>
            tx.productionRunOutput.deleteMany({
              where: {
                organizationId: orgA.orgId,
                productionRunId: fin1.run.id,
              },
            }),
        ),
      ).rejects.toThrow(/FINALIZED/i);

      // Scenario 10b (Post-finalization QAP aal2 compensating correction)
      const flowerConsumeEvent = fin1.run.canonicalEvents.find(
        (e) => e.cannabisLotId === flowerLotId,
      )!;
      const compRes = await prodUseCase.recordCompensatingCorrection(
        qapSession,
        {
          idempotencyKey: randomUUID(),
          mode: 'CANONICAL_EVENT_REVERSAL',
          reversesCanonicalEventId: flowerConsumeEvent.id,
          overrideNetMassTenthGrams: '-500',
          overrideFlowerMassTenthGrams: '-500',
          overrideNonFlowerMassTenthGrams: '0',
          reasonNote: 'QAP post-finalization moisture tare adjustment.',
        },
      );
      expect(compRes.updatedLot?.netMassTenthGrams).toBe('17500');

      const revRun = await prodUseCase.recordCompensatingCorrection(
        qapSession,
        {
          idempotencyKey: randomUUID(),
          mode: 'REVERSAL_PRODUCTION_RUN',
          reversesProductionRunId: fin1.run.id,
          reasonNote: 'Reversal production run for mislabelled cure container.',
        },
      );
      expect(revRun.reversalRun?.reversalReasonNote).toBe(
        'Reversal production run for mislabelled cure container.',
      );

      // Verify trimLotId still has 5,000 non-flower mass
      const loadedOverview = await prodUseCase.getOverview(qapSession);
      const trimLot = loadedOverview.lots.find((l) => l.id === trimLotId)!;
      expect(trimLot.nonFlowerMassTenthGrams).toBe('5000');
    });

    it('verifies FR-CAN-03 3-stream destruction, self-witness DB constraint, CTLS/B300 live PG projection, cross-tenant RLS & revocation as erp_app_user', async () => {
      const orgA = await createIsolatedCannabisOrgFixture('DESTR', {
        cannabisCompliance: {
          requireSecondWitnessForExciseStampedDestruction: true,
        },
      });
      const orgB = await createIsolatedCannabisOrgFixture('ORGB');

      const prodA = createProductionRunUseCase({ prisma: runtimePrisma });
      const destA = createDestructionUseCase({ prisma: runtimePrisma });

      const techA = makeCannabisSession({
        userId: orgA.techId,
        organizationId: orgA.orgId,
        role: UserRole.NURSERY_CULTIVATION_TECH,
        aal: 'aal2',
      });
      const qapA = makeCannabisSession({
        userId: orgA.qapId,
        organizationId: orgA.orgId,
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
        aal: 'aal2',
      });
      const techB = makeCannabisSession({
        userId: orgB.techId,
        organizationId: orgB.orgId,
        role: UserRole.NURSERY_CULTIVATION_TECH,
        aal: 'aal2',
      });

      // Seed a plant lot via ownerPrisma for WHOLE_PLANTS & CULTIVATION_WASTE
      const vegLotId = randomUUID();
      await ownerPrisma.cannabisLot.create({
        data: {
          id: vegLotId,
          organizationId: orgA.orgId,
          lotBarcode: `VEG-${tag}`,
          strainId: orgA.strainId,
          lotStage: CannabisLotStage.VEGETATIVE_BATCH,
          trackingUnit: 'PLANTS',
          discreteUnits: 12,
          roomCode: 'ROOM_124',
          storageLocationId: orgA.propLocId,
        },
      });

      // 1. CULTIVATION_WASTE (0 witnesses, 0 events; cross-tenant optional R2 key blocked)
      await expect(
        destA.recordDestruction(techA, {
          idempotencyKey: randomUUID(),
          lotId: vegLotId,
          destructionStream: 'CULTIVATION_WASTE',
          destructionReason: 'Lower canopy leafing',
          destructionMethod: 'Compost',
          evidencePhotoStorageKey: `${orgB.orgId}/evidence/${randomUUID()}`,
        }),
      ).rejects.toMatchObject({ code: 'STORAGE_KEY_FORBIDDEN', status: 403 });

      const waste = await destA.recordDestruction(techA, {
        idempotencyKey: randomUUID(),
        lotId: vegLotId,
        destructionStream: 'CULTIVATION_WASTE',
        destructionReason: 'Lower canopy leafing',
        destructionMethod: 'Compost',
      });
      expect(waste.canonicalInventoryEventId).toBeNull();

      // 2. Upload private R2 evidence photo as erp_app_user
      const uploaded = await destA.uploadDestructionEvidence(techA, {
        evidence: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
        contentType: 'image/jpeg',
      });

      // Self-witness rejected at both use-case & direct DB CHECK constraint
      await expect(
        destA.recordDestruction(techA, {
          idempotencyKey: randomUUID(),
          lotId: vegLotId,
          destructionStream: 'WHOLE_PLANTS',
          destroyedPlantCount: 2,
          destructionReason: 'HLVd cull',
          destructionMethod: 'Grinding',
          evidencePhotoStorageKey: uploaded.storageKey,
          witnessUserId: orgA.techId,
        }),
      ).rejects.toMatchObject({
        code: 'DESTRUCTION_SELF_WITNESS_FORBIDDEN',
        status: 422,
      });

      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: orgA.orgId,
            userId: orgA.techId,
            role: UserRole.NURSERY_CULTIVATION_TECH,
          },
          (tx) =>
            tx.cannabisDestructionLog.create({
              data: {
                id: randomUUID(),
                organizationId: orgA.orgId,
                lotId: vegLotId,
                destructionStream: 'WHOLE_PLANTS',
                destroyedPlantCount: 1,
                destructionReason: 'Direct SQL check',
                destructionMethod: 'Grinding',
                primaryUserId: orgA.techId,
                witnessUserId: orgA.techId,
              },
            }),
        ),
      ).rejects.toThrow(/cannabis_destruction_stream_rules/i);

      // Valid WHOLE_PLANTS with attestationStatement
      const wholePlantRes = await destA.recordDestruction(techA, {
        idempotencyKey: randomUUID(),
        lotId: vegLotId,
        destructionStream: 'WHOLE_PLANTS',
        destroyedPlantCount: 4,
        destructionReason: 'Stunted growth cull',
        destructionMethod: 'Grinding & compost',
        attestationStatement: 'Witnessed 4 whole plants destroyed per s. 229.',
        evidencePhotoStorageKey: uploaded.storageKey,
        witnessUserId: orgA.qapId,
      });
      expect(wholePlantRes.updatedLot.discreteUnits).toBe(8);
      expect(wholePlantRes.log.attestationStatement).toBe(
        'Witnessed 4 whole plants destroyed per s. 229.',
      );

      // 3. OTHER_CANNABIS on PACKAGED_RETAIL_UNIT + excise-stamped 2nd witness policy + live CTLS/B300 projection
      const pkg = await prodA.recordHarvestIntake(techA, {
        idempotencyKey: randomUUID(),
        strainId: orgA.strainId,
        lotStage: 'PACKAGED_RETAIL_UNIT',
        locationBarcode: orgA.cureBarcode,
        netMassTenthGrams: '1750',
        flowerMassTenthGrams: '1750',
        discreteUnits: 50,
      });

      await expect(
        destA.recordDestruction(techA, {
          idempotencyKey: randomUUID(),
          lotId: pkg.lot.id,
          destructionStream: 'OTHER_CANNABIS',
          destroyedNetMassTenthGrams: '350',
          destroyedDiscreteUnits: 10,
          destructionReason: 'Excise-stamped damaged jar',
          destructionMethod: 'Rendering unusable',
          evidencePhotoStorageKey: uploaded.storageKey,
          witnessUserId: orgA.qapId,
          isExciseStamped: true,
        }),
      ).rejects.toMatchObject({
        code: 'DESTRUCTION_SECOND_WITNESS_REQUIRED',
        status: 422,
      });

      const pkgDest = await destA.recordDestruction(techA, {
        idempotencyKey: randomUUID(),
        lotId: pkg.lot.id,
        destructionStream: 'OTHER_CANNABIS',
        destroyedNetMassTenthGrams: '350',
        destroyedDiscreteUnits: 10,
        destructionReason: 'Excise-stamped damaged jar',
        destructionMethod: 'Rendering unusable',
        attestationStatement: 'Dual-witness excise-stamped destruction.',
        evidencePhotoStorageKey: uploaded.storageKey,
        witnessUserId: orgA.qapId,
        secondWitnessUserId: orgA.hunterId,
        isExciseStamped: true,
      });
      expect(pkgDest.updatedLot.discreteUnits).toBe(40);
      expect(pkgDest.updatedLot.netMassTenthGrams).toBe('1400');

      // Query persisted CanonicalInventoryEvent rows as erp_app_user & project through CTLS + B300
      const persistedEvents = await withTenantTransaction(
        runtimePrisma,
        {
          organizationId: orgA.orgId,
          userId: orgA.qapId,
          role: UserRole.CANNABIS_QAP_COMPLIANCE,
        },
        (tx) =>
          tx.canonicalInventoryEvent.findMany({
            where: { organizationId: orgA.orgId },
            include: {
              destructionLog: { select: { destructionStream: true } },
            },
            orderBy: [{ occurredAt: 'asc' }],
          }),
      );

      const ctls = projectCtlsMonthlyReconciliation({
        organizationId: orgA.orgId,
        reportingPeriod: '2027-11',
        openingByClass: {
          VEGETATIVE_PLANTS: { massTenthGrams: 0n, discreteUnits: 12 },
        },
        reportedClosingByClass: {
          VEGETATIVE_PLANTS: { massTenthGrams: 0n, discreteUnits: 8 },
          PACKAGED_DRIED_AND_FRESH: {
            massTenthGrams: 1400n,
            discreteUnits: 40,
          },
        },
        events: persistedEvents.map((e) => ({
          eventId: e.id,
          organizationId: e.organizationId,
          eventType: e.eventType,
          ctlsReportingCategory: e.ctlsReportingCategory as never,
          netMassTenthGrams: e.netMassTenthGrams,
          discreteUnits: e.discreteUnits,
          destructionLogId: e.destructionLogId,
          destructionStream: e.destructionLog?.destructionStream ?? null,
          occurredAt: e.occurredAt,
        })),
      });
      expect(ctls.violatingClasses).toEqual([]);
      expect(
        ctls.rows.find((r) => r.ctlsClass === 'VEGETATIVE_PLANTS')
          ?.closingVerificationStatus,
      ).toBe('VERIFIED_WITHIN_TOLERANCE');
      expect(
        ctls.rows.find((r) => r.ctlsClass === 'PACKAGED_DRIED_AND_FRESH')
          ?.closingVerificationStatus,
      ).toBe('VERIFIED_WITHIN_TOLERANCE');

      // CannabisDestructionLog append-only immutability (UPDATE & DELETE blocked by DB triggers/grants)
      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: orgA.orgId,
            userId: orgA.qapId,
            role: UserRole.CANNABIS_QAP_COMPLIANCE,
          },
          (tx) =>
            tx.cannabisDestructionLog.update({
              where: { id: pkgDest.log.id },
              data: { destructionReason: 'Tampered reason' },
            }),
        ),
      ).rejects.toThrow();

      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: orgA.orgId,
            userId: orgA.qapId,
            role: UserRole.CANNABIS_QAP_COMPLIANCE,
          },
          (tx) =>
            tx.cannabisDestructionLog.delete({
              where: { id: pkgDest.log.id },
            }),
        ),
      ).rejects.toThrow();

      const b300 = projectCraB300MonthlyReturn({
        organizationId: orgA.orgId,
        reportingPeriod: '2027-11',
        openingBalances: {
          floweringMassTenthGrams: 0n,
          nonFloweringMassTenthGrams: 0n,
          vegetativePlants: 12,
          extractTotalThcMg: 0n,
        },
        reportedClosingBalances: {
          floweringMassTenthGrams: 1400n,
          nonFloweringMassTenthGrams: 0n,
          vegetativePlants: 8,
          extractTotalThcMg: 0n,
        },
        events: persistedEvents.map((e) => ({
          eventId: e.id,
          organizationId: e.organizationId,
          eventType: e.eventType,
          ctlsReportingCategory: e.ctlsReportingCategory as never,
          flowerMassTenthGrams: e.flowerMassTenthGrams,
          nonFlowerMassTenthGrams: e.nonFlowerMassTenthGrams,
          discreteUnits: e.discreteUnits,
          totalThcMg: e.totalThcMg,
          destructionStream: e.destructionLog?.destructionStream ?? null,
          occurredAt: e.occurredAt,
        })),
      });
      expect(b300.zeroDriftVerified).toBe(true);

      // 4. Cross-tenant FORCE RLS isolation (Org B sees 0 Org A destruction logs or runs)
      const orgBOverview = await destA.getOverview(techB);
      expect(orgBOverview.logs).toEqual([]);
      expect(orgBOverview.lots).toEqual([]);

      // 5. Salvage vs Cannabis isolation
      const salvageSession = createAuthSessionContext({
        userId: PHASE1A_SEED_IDS.users.architectCfo,
        activeOrganizationId: PHASE1A_SEED_IDS.orgs.ORG_SALVAGE_EXPORT,
        role: UserRole.ARCHITECT_CFO,
        activeOrganizationType: OrganizationType.SALVAGE_AND_EXPORT,
        activeMemberships: [
          {
            membershipId: randomUUID(),
            organizationId: PHASE1A_SEED_IDS.orgs.ORG_SALVAGE_EXPORT,
            organizationSlug: 'ORG_SALVAGE_EXPORT',
            organizationName: 'Kemptville Salvage',
            organizationType: OrganizationType.SALVAGE_AND_EXPORT,
            role: UserRole.ARCHITECT_CFO,
            isDefaultWorkspace: true,
          },
        ],
        aal: 'aal2',
        mfaEnrolled: true,
      });
      await expect(prodA.getOverview(salvageSession)).rejects.toMatchObject({
        code: 'CAPABILITY_FORBIDDEN',
        status: 403,
      });

      // 6. Immediate OrganizationMembership.isActive = false revocation denial
      await ownerPrisma.organizationMembership.update({
        where: { id: orgA.techMemId },
        data: { isActive: false },
      });
      await expect(prodA.getOverview(techA)).rejects.toMatchObject({
        code: 'MEMBERSHIP_REVOKED_OR_INACTIVE',
        status: 403,
      });

      // QAP remains active
      const qapOv = await destA.getOverview(qapA);
      expect(qapOv.logs.length).toBe(3);
    });
  },
);
