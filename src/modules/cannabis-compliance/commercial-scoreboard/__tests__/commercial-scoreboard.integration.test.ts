import { randomUUID } from 'node:crypto';
import {
  CannabisLotStage,
  CannabisPathogenStatus,
  CannabisProductionRunStatus,
  CannabisRunType,
  CannabisTrackingUnit,
  CanonicalCannabisEventType,
  CurrencyCode,
  ExpenseCategory,
  OrganizationType,
  PrismaClient,
  ReceiptVerificationState,
  UserRole,
} from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTransaction } from '@/infrastructure/db/tenant-transaction';
import {
  AuthError,
  type AuthSessionContext,
} from '@/modules/shared-ops/auth';
import { createAuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import { PHASE1A_SEED_IDS } from '../../../../../prisma/seed';
import {
  CommercialScoreboardError,
  createBuyoutScoreboardQueryService,
  createLotSpecSheetService,
} from '../index';

const HAS_TEST_DATABASE_URL =
  typeof process.env.TEST_DATABASE_URL === 'string' &&
  process.env.TEST_DATABASE_URL.trim().length > 0;

function requireEnvUrl(name: 'TEST_DATABASE_URL' | 'DIRECT_URL'): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(
      `${name} is required when running PostgreSQL Issue #26 integration tests.`,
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
        organizationName: 'Test Brockville Cannabis',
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
  'Issue #26: Live PostgreSQL erp_app_user Scoreboard, Expense Join, Spec Sheet PDF & RLS Integration',
  () => {
    let runtimePrisma!: PrismaClient;
    let ownerPrisma!: PrismaClient;

    const tag = randomUUID().slice(0, 8).toUpperCase();
    const orgAId = randomUUID();
    const orgBId = randomUUID();
    const orgSalvageId = randomUUID();
    const qapUserId = PHASE1A_SEED_IDS.users.cannabisQap;
    const cfoUserId = PHASE1A_SEED_IDS.users.architectCfo;

    const createdMembershipIds: string[] = [];

    beforeAll(async () => {
      runtimePrisma = new PrismaClient({
        datasources: { db: { url: requireEnvUrl('TEST_DATABASE_URL') } },
      });
      ownerPrisma = new PrismaClient({
        datasources: { db: { url: requireEnvUrl('DIRECT_URL') } },
      });
      await Promise.all([runtimePrisma.$connect(), ownerPrisma.$connect()]);

      await ownerPrisma.organization.createMany({
        data: [
          {
            id: orgAId,
            slug: `ORG_CAN_A_${tag}`,
            name: `Brockville Test A ${tag}`,
            legalEntityName: `Brockville A ${tag} Inc.`,
            organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
            healthCanadaLicenseNumber: `LIC-A-${tag}`,
            policyConfigJson: {
              domesticTaxPolicy: {
                isGstHstRegistered: false,
                isOntarioEntityHstRegistered: false,
                isOntarioHstRegistered: false,
              },
              cannabisCompliance: {
                commercialScoreboard: {
                  rooms: {
                    ROOM_124: { fixtureCount: 48 },
                  },
                },
              },
            },
          },
          {
            id: orgBId,
            slug: `ORG_CAN_B_${tag}`,
            name: `Brockville Test B ${tag}`,
            legalEntityName: `Brockville B ${tag} Inc.`,
            organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
            healthCanadaLicenseNumber: `LIC-B-${tag}`,
          },
          {
            id: orgSalvageId,
            slug: `ORG_SAL_ISO_${tag}`,
            name: `Salvage Isolation ${tag}`,
            legalEntityName: `Salvage Iso ${tag} Inc.`,
            organizationType: OrganizationType.SALVAGE_AND_EXPORT,
          },
        ],
      });

      const mA1 = randomUUID();
      const mA2 = randomUUID();
      const mB1 = randomUUID();
      const mB2 = randomUUID();
      createdMembershipIds.push(mA1, mA2, mB1, mB2);

      await ownerPrisma.organizationMembership.createMany({
        data: [
          {
            id: mA1,
            organizationId: orgAId,
            userId: qapUserId,
            role: UserRole.CANNABIS_QAP_COMPLIANCE,
            isActive: true,
          },
          {
            id: mA2,
            organizationId: orgAId,
            userId: cfoUserId,
            role: UserRole.ARCHITECT_CFO,
            isActive: true,
          },
          {
            id: mB1,
            organizationId: orgBId,
            userId: qapUserId,
            role: UserRole.CANNABIS_QAP_COMPLIANCE,
            isActive: true,
          },
          {
            id: mB2,
            organizationId: orgBId,
            userId: cfoUserId,
            role: UserRole.ARCHITECT_CFO,
            isActive: true,
          },
        ],
      });
    });

    afterAll(async () => {
      try {
        if (ownerPrisma && createdMembershipIds.length > 0) {
          await ownerPrisma.$executeRaw`
            DELETE FROM "shared"."OrganizationMembership"
            WHERE "id" = ANY(${createdMembershipIds}::uuid[])
          `;
        }
      } finally {
        await Promise.all([
          runtimePrisma?.$disconnect(),
          ownerPrisma?.$disconnect(),
        ]);
      }
    });

    it('aggregates 3 rooms, nets cross-cutoff shared.Expense rows under FORCE RLS, generates %PDF-1.4 spec sheet, and enforces revocation & cross-tenant isolation', async () => {
      const strainId = randomUUID();
      const fresh124Id = randomUUID();
      const fresh115Id = randomUUID();
      const freshCId = randomUUID();
      const dry124Id = randomUUID();
      const dry115Id = randomUUID();
      const dryCId = randomUUID();
      const heldLotId = randomUUID();
      const run124Id = randomUUID();
      const run115Id = randomUUID();
      const runCId = randomUUID();
      const expOrigId = randomUUID();
      const expRevId = randomUUID();
      const expCapexId = randomUUID();
      const expOpexId = randomUUID();

      await ownerPrisma.cannabisStrain.create({
        data: {
          id: strainId,
          organizationId: orgAId,
          name: `Brockville Gelato ${tag}`,
          lineage: 'Sunset Sherbet x Thin Mint GSC',
        },
      });

      const validPhotoUrl = `https://cdn.example.com/${orgAId}/media/${randomUUID()}.webp`;

      await ownerPrisma.cannabisLot.createMany({
        data: [
          {
            id: fresh124Id,
            organizationId: orgAId,
            lotBarcode: `LOT-${tag}-F124`,
            strainId,
            lotStage: CannabisLotStage.FRESH_HARVEST,
            pathogenStatus: CannabisPathogenStatus.CLEAN,
            roomCode: 'ROOM_124',
            trackingUnit: CannabisTrackingUnit.TENTH_GRAMS,
            netMassTenthGrams: 0n,
          },
          {
            id: fresh115Id,
            organizationId: orgAId,
            lotBarcode: `LOT-${tag}-F115`,
            strainId,
            lotStage: CannabisLotStage.FRESH_HARVEST,
            pathogenStatus: CannabisPathogenStatus.CLEAN,
            roomCode: 'ROOM_115',
            trackingUnit: CannabisTrackingUnit.TENTH_GRAMS,
            netMassTenthGrams: 0n,
          },
          {
            id: freshCId,
            organizationId: orgAId,
            lotBarcode: `LOT-${tag}-FC`,
            strainId,
            lotStage: CannabisLotStage.FRESH_HARVEST,
            pathogenStatus: CannabisPathogenStatus.CLEAN,
            roomCode: 'ROOM_C',
            trackingUnit: CannabisTrackingUnit.TENTH_GRAMS,
            netMassTenthGrams: 0n,
          },
          {
            id: dry124Id,
            organizationId: orgAId,
            lotBarcode: `LOT-${tag}-124`,
            strainId,
            lotStage: CannabisLotStage.DRIED_FLOWER,
            pathogenStatus: CannabisPathogenStatus.CLEAN,
            roomCode: 'ROOM_124',
            trackingUnit: CannabisTrackingUnit.TENTH_GRAMS,
            netMassTenthGrams: 480_000n,
            flowerMassTenthGrams: 480_000n,
            complianceHold: false,
            labCoaStorageKey: `${orgAId}/evidence/coa-124.pdf`,
            macroPhotoUrls: [validPhotoUrl],
            releaseProductClass: 'DRIED_CANNABIS',
            qapReleasedAt: new Date('2027-06-15T12:00:00.000Z'),
            qapReleasedByUserId: qapUserId,
          },
          {
            id: dry115Id,
            organizationId: orgAId,
            lotBarcode: `LOT-${tag}-115`,
            strainId,
            lotStage: CannabisLotStage.DRIED_FLOWER,
            pathogenStatus: CannabisPathogenStatus.CLEAN,
            roomCode: 'ROOM_115',
            trackingUnit: CannabisTrackingUnit.TENTH_GRAMS,
            netMassTenthGrams: 360_000n,
            flowerMassTenthGrams: 360_000n,
            complianceHold: false,
          },
          {
            id: dryCId,
            organizationId: orgAId,
            lotBarcode: `LOT-${tag}-C`,
            strainId,
            lotStage: CannabisLotStage.DRIED_FLOWER,
            pathogenStatus: CannabisPathogenStatus.CLEAN,
            roomCode: 'ROOM_C',
            trackingUnit: CannabisTrackingUnit.TENTH_GRAMS,
            netMassTenthGrams: 240_000n,
            flowerMassTenthGrams: 240_000n,
            complianceHold: false,
          },
          {
            id: heldLotId,
            organizationId: orgAId,
            lotBarcode: `LOT-${tag}-HELD`,
            strainId,
            lotStage: CannabisLotStage.DRIED_FLOWER,
            pathogenStatus: CannabisPathogenStatus.CLEAN,
            roomCode: 'ROOM_C',
            trackingUnit: CannabisTrackingUnit.TENTH_GRAMS,
            netMassTenthGrams: 100_000n,
            flowerMassTenthGrams: 100_000n,
            complianceHold: true,
          },
        ],
      });

      await ownerPrisma.productionRun.createMany({
        data: [
          {
            id: run124Id,
            organizationId: orgAId,
            runNumber: `RUN-${tag}-124`,
            runType: CannabisRunType.DRYING_CURING,
            status: CannabisProductionRunStatus.IN_PROGRESS,
            totalInputMassTenthGrams: 1_920_000n,
            totalOutputMassTenthGrams: 480_000n,
            processLossMassTenthGrams: 1_440_000n,
            executedByUserId: qapUserId,
            verifiedByQapUserId: qapUserId,
            startedAt: new Date('2027-05-01T10:00:00.000Z'),
            completedAt: new Date('2027-05-12T10:00:00.000Z'),
          },
          {
            id: run115Id,
            organizationId: orgAId,
            runNumber: `RUN-${tag}-115`,
            runType: CannabisRunType.DRYING_CURING,
            status: CannabisProductionRunStatus.IN_PROGRESS,
            totalInputMassTenthGrams: 1_440_000n,
            totalOutputMassTenthGrams: 360_000n,
            processLossMassTenthGrams: 1_080_000n,
            executedByUserId: qapUserId,
            verifiedByQapUserId: qapUserId,
            startedAt: new Date('2027-11-05T10:00:00.000Z'), // post-cutoff
            completedAt: new Date('2027-11-16T10:00:00.000Z'),
          },
          {
            id: runCId,
            organizationId: orgAId,
            runNumber: `RUN-${tag}-C`,
            runType: CannabisRunType.DRYING_CURING,
            status: CannabisProductionRunStatus.IN_PROGRESS,
            totalInputMassTenthGrams: 960_000n,
            totalOutputMassTenthGrams: 240_000n,
            processLossMassTenthGrams: 720_000n,
            executedByUserId: qapUserId,
            verifiedByQapUserId: qapUserId,
            startedAt: new Date('2027-06-01T10:00:00.000Z'),
            completedAt: new Date('2027-06-12T10:00:00.000Z'),
          },
        ],
      });

      await ownerPrisma.productionRunInput.createMany({
        data: [
          {
            id: randomUUID(),
            organizationId: orgAId,
            productionRunId: run124Id,
            sourceLotId: fresh124Id,
            consumedMassTenthGrams: 1_920_000n,
          },
          {
            id: randomUUID(),
            organizationId: orgAId,
            productionRunId: run115Id,
            sourceLotId: fresh115Id,
            consumedMassTenthGrams: 1_440_000n,
          },
          {
            id: randomUUID(),
            organizationId: orgAId,
            productionRunId: runCId,
            sourceLotId: freshCId,
            consumedMassTenthGrams: 960_000n,
          },
        ],
      });

      await ownerPrisma.productionRunOutput.createMany({
        data: [
          {
            id: randomUUID(),
            organizationId: orgAId,
            productionRunId: run124Id,
            outputLotId: dry124Id,
            yieldedMassTenthGrams: 480_000n,
            yieldedFlowerMassTenthGrams: 480_000n,
          },
          {
            id: randomUUID(),
            organizationId: orgAId,
            productionRunId: run115Id,
            outputLotId: dry115Id,
            yieldedMassTenthGrams: 360_000n,
            yieldedFlowerMassTenthGrams: 360_000n,
          },
          {
            id: randomUUID(),
            organizationId: orgAId,
            productionRunId: runCId,
            outputLotId: dryCId,
            yieldedMassTenthGrams: 240_000n,
            yieldedFlowerMassTenthGrams: 240_000n,
          },
        ],
      });

      await ownerPrisma.productionRun.updateMany({
        where: { id: { in: [run124Id, run115Id, runCId] } },
        data: { status: CannabisProductionRunStatus.FINALIZED },
      });

      await ownerPrisma.labCoaRecord.create({
        data: {
          id: randomUUID(),
          organizationId: orgAId,
          cannabisLotId: dry124Id,
          coaStorageKey: `${orgAId}/evidence/coa-124.pdf`,
          coaCertificateNumber: `CERT-${tag}-124`,
          labName: 'Anandia Labs',
          thcPctBps: 2680,
          terpenePctBps: 305,
          moisturePctBps: 1150,
          microbialPass: true,
          heavyMetalsPass: true,
          pesticidesPass: true,
          testedAt: new Date('2027-06-10T10:00:00.000Z'),
          recordedByUserId: qapUserId,
        },
      });

      await ownerPrisma.expense.createMany({
        data: [
          {
            id: expOrigId,
            organizationId: orgAId,
            loggedByUserId: cfoUserId,
            category: ExpenseCategory.NUTRIENTS_AND_GROW_MEDIA,
            vendorName: 'Nutrients Co',
            description: 'Wrong nutrient batch',
            amountOriginalMinor: 500_000,
            currencyOriginal: CurrencyCode.CAD,
            amountCadMinor: 500_000,
            receiptVerificationState: ReceiptVerificationState.VERIFIED_RECEIPT,
            receiptStorageKey: `${orgAId}/evidence/exp-1.pdf`,
            incurredAt: new Date('2027-10-30T10:00:00.000Z'),
          },
          {
            id: expRevId,
            organizationId: orgAId,
            loggedByUserId: cfoUserId,
            category: ExpenseCategory.NUTRIENTS_AND_GROW_MEDIA,
            vendorName: 'Nutrients Co',
            description: 'Credit reversal',
            amountOriginalMinor: 500_000,
            currencyOriginal: CurrencyCode.CAD,
            amountCadMinor: 500_000,
            isReversalEntry: true,
            reversesExpenseId: expOrigId,
            receiptVerificationState: ReceiptVerificationState.VERIFIED_RECEIPT,
            receiptStorageKey: `${orgAId}/evidence/exp-2.pdf`,
            incurredAt: new Date('2027-11-02T10:00:00.000Z'),
          },
          {
            id: expOpexId,
            organizationId: orgAId,
            cannabisLotId: dry124Id,
            loggedByUserId: cfoUserId,
            category: ExpenseCategory.LAB_COA_TESTING_FEE,
            vendorName: 'Anandia Labs',
            description: 'Microbial & potency CoA',
            amountOriginalMinor: 7_200_000, // $72,000 / 72,000g = $1.00/g
            currencyOriginal: CurrencyCode.CAD,
            amountCadMinor: 7_200_000,
            itcReceivableCadMinor: 936_000, // must be 0 when unregistered
            receiptVerificationState: ReceiptVerificationState.VERIFIED_RECEIPT,
            receiptStorageKey: `${orgAId}/evidence/exp-3.pdf`,
            incurredAt: new Date('2027-06-11T10:00:00.000Z'),
          },
          {
            id: expCapexId,
            organizationId: orgAId,
            loggedByUserId: cfoUserId,
            category: ExpenseCategory.FACILITY_RETROFIT_CAPEX,
            vendorName: 'Brockville HVAC',
            description: 'Room 124 retrofit',
            amountOriginalMinor: 3_600_000, // $36,000 / 72,000g = $0.50/g
            currencyOriginal: CurrencyCode.CAD,
            amountCadMinor: 3_600_000,
            receiptVerificationState: ReceiptVerificationState.VERIFIED_RECEIPT,
            receiptStorageKey: `${orgAId}/evidence/exp-4.pdf`,
            incurredAt: new Date('2027-03-01T10:00:00.000Z'),
          },
          {
            id: randomUUID(),
            organizationId: orgSalvageId,
            loggedByUserId: cfoUserId,
            category: ExpenseCategory.TOWING_AND_RECOVERY,
            vendorName: 'Salvage Towing',
            description: 'Salvage org expense must remain invisible under RLS',
            amountOriginalMinor: 9_999_900,
            currencyOriginal: CurrencyCode.CAD,
            amountCadMinor: 9_999_900,
            receiptVerificationState: ReceiptVerificationState.VERIFIED_RECEIPT,
            receiptStorageKey: `${orgSalvageId}/evidence/sal-exp.pdf`,
            incurredAt: new Date('2027-06-01T10:00:00.000Z'),
          },
        ],
      });

      const queryService = createBuyoutScoreboardQueryService({
        prisma: runtimePrisma,
      });
      const specService = createLotSpecSheetService({
        prisma: runtimePrisma,
      });

      const sessionA = makeCannabisSession({
        userId: cfoUserId,
        organizationId: orgAId,
        role: UserRole.ARCHITECT_CFO,
      });
      const sessionB = makeCannabisSession({
        userId: cfoUserId,
        organizationId: orgBId,
        role: UserRole.ARCHITECT_CFO,
      });
      const qapSessionA = makeCannabisSession({
        userId: qapUserId,
        organizationId: orgAId,
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
      });
      await expect(
        queryService.getScoreboardSnapshot(qapSessionA),
      ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });

      const snapshotA = await queryService.getScoreboardSnapshot(sessionA);
      const card124 = snapshotA.primaryRooms.find(
        (r) => r.roomCode === 'ROOM_124',
      )!;
      const card115 = snapshotA.primaryRooms.find(
        (r) => r.roomCode === 'ROOM_115',
      )!;
      const cardC = snapshotA.primaryRooms.find((r) => r.roomCode === 'ROOM_C')!;

      expect(card124.fixtureCount).toBe(48); // per-org policyConfigJson override applied!
      expect(card124.eligibleDryFlowerKg).toBe('48.0000');
      expect(card124.avgGramsPerLightTenths).toBe('10000'); // 48,000g / 48 lights
      expect(card115.eligibleCycleCount).toBe(0);
      expect(card115.postCutoffDryFlowerKg).toBe('36.0000');
      expect(cardC.eligibleDryFlowerKg).toBe('24.0000');
      expect(snapshotA.portfolioTotals.eligibleDryFlowerKg).toBe('72.0000');

      expect(snapshotA.costLedger.crossCutoffReversalCount).toBe(1);
      expect(snapshotA.costLedger.eligibleOpexCadMinor).toBe(7_200_000);
      expect(snapshotA.costLedger.eligibleCapexCadMinor).toBe(3_600_000);
      expect(snapshotA.costLedger.verifiedItcReceivableCadMinor).toBe(0);
      expect(snapshotA.costLedger.operatingOpexPerGramCadMinor).toBe(100);
      expect(snapshotA.costLedger.retrofitCapexPerGramCadMinor).toBe(50);

      // Spec sheet PDF generation for released lot
      const specSheet = await specService.generateForLot(sessionA, {
        lotId: dry124Id,
      });
      expect(
        Buffer.from(specSheet.pdfBytes.slice(0, 8)).toString('latin1'),
      ).toBe('%PDF-1.4');
      expect(specSheet.releaseStatus).toBe('RELEASED');

      // Held lot blocked with 422 LOT_SPEC_SHEET_NOT_RELEASED
      await expect(
        specService.generateForLot(sessionA, { lotId: heldLotId }),
      ).rejects.toThrowError(CommercialScoreboardError);

      // Cross-tenant isolation: Org B cannot see Org A's lot or data under FORCE RLS
      const snapshotB = await queryService.getScoreboardSnapshot(sessionB);
      expect(snapshotB.eligibleCycles).toHaveLength(0);
      expect(snapshotB.costLedger.eligibleOpexCadMinor).toBe(0);
      await expect(
        specService.generateForLot(sessionB, { lotId: dry124Id }),
      ).rejects.toThrowError(CommercialScoreboardError);

      // Live OrganizationMembership.isActive = false revocation enforcement
      await ownerPrisma.organizationMembership.updateMany({
        where: { organizationId: orgAId, userId: { in: [cfoUserId, qapUserId] } },
        data: { isActive: false },
      });

      await expect(
        queryService.getScoreboardSnapshot(sessionA),
      ).rejects.toThrowError(AuthError);

      // Verify clean withTenantTransaction check on Org A also fails for revoked member
      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: orgAId,
            userId: qapUserId,
            role: UserRole.CANNABIS_QAP_COMPLIANCE,
          },
          async () => 'should-fail',
        ),
      ).rejects.toThrow();
    });
  },
);
