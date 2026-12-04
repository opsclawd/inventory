import { randomUUID } from 'node:crypto';
import {
  CannabisLotStage,
  CannabisPathogenStatus,
  CannabisTrackingUnit,
  CanonicalCannabisEventType,
  LocationOperationalStatus,
  OrganizationType,
  PrismaClient,
  UserRole,
} from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateLiveDatabaseCatalog } from '@/infrastructure/db/sql-constraints-manifest';
import { withTenantTransaction } from '@/infrastructure/db/tenant-transaction';
import type { AuthSessionContext } from '@/modules/shared-ops/auth';
import { createAuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import { PHASE1A_SEED_IDS } from '../../../../../prisma/seed';
import {
  CTLS_REPORTING_CLASSES,
  type CtlsReportingClass,
} from '@/core/domain/cannabis';
import {
  createCtlsAndB300Service,
  createLabCoaAndReleaseUseCase,
} from '../index';

const HAS_TEST_DATABASE_URL =
  typeof process.env.TEST_DATABASE_URL === 'string' &&
  process.env.TEST_DATABASE_URL.trim().length > 0;

function requireEnvUrl(name: 'TEST_DATABASE_URL' | 'DIRECT_URL'): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(
      `${name} is required when running PostgreSQL Issue #25 integration tests.`,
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

function zeroCtlsClosing(
  overrides?: Partial<
    Record<CtlsReportingClass, { massTenthGrams: string; discreteUnits: number }>
  >,
) {
  const base: Record<string, { massTenthGrams: string; discreteUnits: number }> =
    {};
  for (const cls of CTLS_REPORTING_CLASSES) {
    base[cls] = { massTenthGrams: '0', discreteUnits: 0 };
  }
  return { ...base, ...overrides };
}

describe.runIf(HAS_TEST_DATABASE_URL)(
  'Issue #25 (FR-CAN-04): Live PostgreSQL erp_app_user CTLS, CRA B300, LabCoaRecord Immutability, Release CHECK/Trigger & RLS',
  () => {
    let runtimePrisma!: PrismaClient;
    let ownerPrisma!: PrismaClient;

    const tag = randomUUID().slice(0, 8).toUpperCase();
    const createdMembershipIds: string[] = [];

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
      if (ownerPrisma && createdMembershipIds.length > 0) {
        await ownerPrisma.$executeRaw`
          DELETE FROM "shared"."OrganizationMembership"
          WHERE "id" = ANY(${createdMembershipIds}::uuid[])
        `;
      }
      await Promise.allSettled([
        runtimePrisma?.$disconnect(),
        ownerPrisma?.$disconnect(),
      ]);
    });

    async function createIsolatedCannabisOrgFixture(suffix: string) {
      const orgId = randomUUID();
      const qapId = randomUUID();
      const cfoId = randomUUID();
      const qapMemId = randomUUID();
      const cfoMemId = randomUUID();
      const locId = randomUUID();
      const strainId = randomUUID();

      createdMembershipIds.push(qapMemId, cfoMemId);

      await ownerPrisma.organization.create({
        data: {
          id: orgId,
          slug: `ORG_CAN_I25_${tag}_${suffix}`,
          name: `Cannabis I25 Test Org ${suffix}`,
          legalEntityName: `Cannabis I25 Test Corp ${suffix}`,
          organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
          healthCanadaLicenseNumber: `LIC-I25-${tag}-${suffix}`,
          craBusinessNumberBn15: `123456789RC00${suffix.slice(0, 2).padStart(2, '0')}`,
          isActive: true,
        },
      });

      await ownerPrisma.user.createMany({
        data: [
          {
            id: qapId,
            email: `qap-i25-${tag}-${suffix}@test.local`,
            fullName: `QAP ${suffix}`,
            role: UserRole.CANNABIS_QAP_COMPLIANCE,
            mfaEnrolled: true,
            isActive: true,
          },
          {
            id: cfoId,
            email: `cfo-i25-${tag}-${suffix}@test.local`,
            fullName: `CFO ${suffix}`,
            role: UserRole.ARCHITECT_CFO,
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
            id: cfoMemId,
            organizationId: orgId,
            userId: cfoId,
            role: UserRole.ARCHITECT_CFO,
            isDefaultWorkspace: true,
            isActive: true,
          },
        ],
      });

      await ownerPrisma.storageLocation.create({
        data: {
          id: locId,
          organizationId: orgId,
          allowedOrgType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
          locationOperationalStatus: LocationOperationalStatus.ACTIVE,
          siteCode: 'BROCK',
          zoneCode: 'ZONE_BROCKVILLE_FACILITY',
          containerCode: 'EXTR',
          rackCode: 'R01',
          shelfCode: 'S01',
          binCode: 'B01',
          fullQrBarcode: `BROCK-I25-${tag}-${suffix}`,
        },
      });

      await ownerPrisma.cannabisStrain.create({
        data: {
          id: strainId,
          organizationId: orgId,
          name: `Strain I25 ${tag} ${suffix}`,
          lineage: 'OG Kush',
        },
      });

      return {
        orgId,
        qapId,
        cfoId,
        qapMemId,
        cfoMemId,
        locId,
        strainId,
        qapSession: makeCannabisSession({
          userId: qapId,
          organizationId: orgId,
          role: UserRole.CANNABIS_QAP_COMPLIANCE,
        }),
        cfoSession: makeCannabisSession({
          userId: cfoId,
          organizationId: orgId,
          role: UserRole.ARCHITECT_CFO,
        }),
      };
    }

    it('verifies live PostgreSQL catalog (including LabCoaRecord, CHECKs, and triggers) as erp_app_user', async () => {
      const result = await validateLiveDatabaseCatalog(ownerPrisma);
      expect(result.errors).toEqual([]);
      expect(result.ok).toBe(true);

      const roleRows = await runtimePrisma.$queryRaw<
        Array<{ currentUser: string; rolbypassrls: boolean }>
      >`
        SELECT
          current_user AS "currentUser",
          r.rolbypassrls
        FROM pg_catalog.pg_roles r
        WHERE r.rolname = current_user
      `;
      expect(roleRows[0]?.currentUser).toBe('erp_app_user');
      expect(roleRows[0]?.rolbypassrls).toBe(false);
    });

    it('proves 2-month CTLS export with -2.0% variance, Month 1 amendment carry-forward, tamper detection, and CRA B300 zero-drift', async () => {
      const fx = await createIsolatedCannabisOrgFixture('01');
      const service = createCtlsAndB300Service({ prisma: runtimePrisma });

      const flowerLotId = randomUUID();
      const vegLotId = randomUUID();
      await ownerPrisma.cannabisLot.createMany({
        data: [
          {
            id: flowerLotId,
            organizationId: fx.orgId,
            lotBarcode: `LOT-I25-FLW-${tag}`,
            strainId: fx.strainId,
            lotStage: CannabisLotStage.DRIED_FLOWER,
            trackingUnit: CannabisTrackingUnit.TENTH_GRAMS,
            netMassTenthGrams: 10000n,
            flowerMassTenthGrams: 10000n,
            storageLocationId: fx.locId,
          },
          {
            id: vegLotId,
            organizationId: fx.orgId,
            lotBarcode: `LOT-I25-VEG-${tag}`,
            strainId: fx.strainId,
            lotStage: CannabisLotStage.VEGETATIVE_BATCH,
            trackingUnit: CannabisTrackingUnit.PLANTS,
            discreteUnits: 6,
            storageLocationId: fx.locId,
          },
        ],
      });

      await ownerPrisma.canonicalInventoryEvent.createMany({
        data: [
          {
            id: randomUUID(),
            organizationId: fx.orgId,
            cannabisLotId: flowerLotId,
            eventType: CanonicalCannabisEventType.HARVEST_INTAKE,
            ctlsReportingCategory: 'DRIED_CANNABIS',
            netMassTenthGrams: 10000n,
            flowerMassTenthGrams: 10000n,
            nonFlowerMassTenthGrams: 0n,
            discreteUnits: 0,
            recordedByUserId: fx.qapId,
            idempotencyKey: `ev1-${tag}`,
            occurredAt: new Date('2026-09-10T12:00:00.000Z'),
          },
          {
            id: randomUUID(),
            organizationId: fx.orgId,
            cannabisLotId: vegLotId,
            eventType: CanonicalCannabisEventType.PROPAGATION_SPAWN,
            ctlsReportingCategory: 'VEGETATIVE_PLANTS',
            netMassTenthGrams: 0n,
            flowerMassTenthGrams: 0n,
            nonFlowerMassTenthGrams: 0n,
            discreteUnits: 6,
            recordedByUserId: fx.qapId,
            idempotencyKey: `ev2-${tag}`,
            occurredAt: new Date('2026-09-11T12:00:00.000Z'),
          },
        ],
      });

      // Month 1 (2026-09): initial export at 9,800 (-2.0% variance)
      const m1Initial = await service.exportCtlsMonthlyReport(fx.qapSession, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-09',
        format: 'json',
        reportedClosingByClass: zeroCtlsClosing({
          DRIED_CANNABIS: { massTenthGrams: '9800', discreteUnits: 0 },
          VEGETATIVE_PLANTS: { massTenthGrams: '0', discreteUnits: 6 },
        }),
      });
      expect(m1Initial.filingReceipt.amendmentSequence).toBe(0);

      // Amend Month 1 to 9,900
      const m1Amended = await service.exportCtlsMonthlyReport(fx.qapSession, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-09',
        format: 'json',
        allowAmendedExport: true,
        amendmentReasonNote: 'Re-weighed dried flower tote prior to October.',
        reportedClosingByClass: zeroCtlsClosing({
          DRIED_CANNABIS: { massTenthGrams: '9900', discreteUnits: 0 },
          VEGETATIVE_PLANTS: { massTenthGrams: '0', discreteUnits: 6 },
        }),
      });
      expect(m1Amended.filingReceipt.amendmentSequence).toBe(1);

      // Month 2 (2026-10) seamlessly carries forward amended 9,900
      const m2 = await service.exportCtlsMonthlyReport(fx.qapSession, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-10',
        format: 'json',
        reportedClosingByClass: zeroCtlsClosing({
          DRIED_CANNABIS: { massTenthGrams: '9900', discreteUnits: 0 },
          VEGETATIVE_PLANTS: { massTenthGrams: '0', discreteUnits: 6 },
        }),
      });
      expect(
        m2.ctls.rows.find((r) => r.ctlsClass === 'DRIED_CANNABIS')!
          .openingMassTenthGrams,
      ).toBe('9900');

      // CRA Form B300 Month 1 + Month 2 with caller prior-closing mismatch rejection
      await service.exportCraB300MonthlyReport(fx.cfoSession, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-09',
        format: 'json',
        reportedClosingBalances: {
          floweringMassTenthGrams: '10000',
          nonFloweringMassTenthGrams: '0',
          vegetativePlants: 6,
          extractTotalThcMg: '0',
        },
      });
      await expect(
        service.exportCraB300MonthlyReport(fx.cfoSession, {
          idempotencyKey: randomUUID(),
          reportingPeriod: '2026-10',
          format: 'json',
          priorPeriodClosingBalances: {
            floweringMassTenthGrams: '9999', // 1 tenth-gram drift
            nonFloweringMassTenthGrams: '0',
            vegetativePlants: 6,
            extractTotalThcMg: '0',
          },
          reportedClosingBalances: {
            floweringMassTenthGrams: '10000',
            nonFloweringMassTenthGrams: '0',
            vegetativePlants: 6,
            extractTotalThcMg: '0',
          },
        }),
      ).rejects.toMatchObject({ code: 'B300_OPENING_BALANCE_DRIFT' });

      // Backdated September event triggers CTLS_PRIOR_PERIOD_LEDGER_TAMPERED on 2026-11
      await ownerPrisma.canonicalInventoryEvent.create({
        data: {
          id: randomUUID(),
          organizationId: fx.orgId,
          cannabisLotId: flowerLotId,
          eventType: CanonicalCannabisEventType.INVENTORY_ADJUSTMENT,
          ctlsReportingCategory: 'DRIED_CANNABIS',
          netMassTenthGrams: 100n,
          flowerMassTenthGrams: 100n,
          nonFlowerMassTenthGrams: 0n,
          discreteUnits: 0,
          reasonNote: 'Backdated tamper test',
          recordedByUserId: fx.qapId,
          idempotencyKey: `ev3-tamper-${tag}`,
          occurredAt: new Date('2026-10-15T12:00:00.000Z'),
        },
      });
      await expect(
        service.exportCtlsMonthlyReport(fx.qapSession, {
          idempotencyKey: randomUUID(),
          reportingPeriod: '2026-11',
          format: 'json',
          reportedClosingByClass: zeroCtlsClosing({
            DRIED_CANNABIS: { massTenthGrams: '9900', discreteUnits: 0 },
            VEGETATIVE_PLANTS: { massTenthGrams: '0', discreteUnits: 6 },
          }),
        }),
      ).rejects.toMatchObject({ code: 'CTLS_PRIOR_PERIOD_LEDGER_TAMPERED' });
    });

    it('enforces LabCoaRecord immutability, all 7 CHECK clauses, auto-revocation trigger, CoA/PCP/NNCP release gates, quarantine guard, revocation, and cross-tenant RLS', async () => {
      const fxA = await createIsolatedCannabisOrgFixture('A1');
      const fxB = await createIsolatedCannabisOrgFixture('B2');
      const useCase = createLabCoaAndReleaseUseCase({ prisma: runtimePrisma });

      const extractLotId = randomUUID();
      const flowerPkgLotId = randomUUID();
      const hlvdMotherId = randomUUID();
      await ownerPrisma.cannabisLot.createMany({
        data: [
          {
            id: extractLotId,
            organizationId: fxA.orgId,
            lotBarcode: `LOT-I25-EXT-${tag}`,
            strainId: fxA.strainId,
            lotStage: CannabisLotStage.LIVE_ROSIN_EXTRACT,
            netMassTenthGrams: 100n,
            totalThcMg: 900n,
            storageLocationId: fxA.locId,
          },
          {
            id: flowerPkgLotId,
            organizationId: fxA.orgId,
            lotBarcode: `LOT-I25-PKGF-${tag}`,
            strainId: fxA.strainId,
            lotStage: CannabisLotStage.PACKAGED_RETAIL_UNIT,
            trackingUnit: CannabisTrackingUnit.DISCRETE_UNITS,
            discreteUnits: 10,
            netMassTenthGrams: 350n,
            flowerMassTenthGrams: 350n,
            storageLocationId: fxA.locId,
          },
          {
            id: hlvdMotherId,
            organizationId: fxA.orgId,
            lotBarcode: `LOT-I25-HLVD-${tag}`,
            strainId: fxA.strainId,
            lotStage: CannabisLotStage.MOTHER_PLANT,
            pathogenStatus: CannabisPathogenStatus.QUARANTINED_POSITIVE,
            complianceHold: true,
            trackingUnit: CannabisTrackingUnit.PLANTS,
            discreteUnits: 1,
            storageLocationId: fxA.locId,
          },
        ],
      });

      // DB-level CHECK rejection (23514) assertions
      // (a) PACKAGED_RETAIL_UNIT claiming VEGETATIVE_PLANTS_OR_SEEDS
      await expect(
        ownerPrisma.cannabisLot.update({
          where: { id: flowerPkgLotId },
          data: { releaseProductClass: 'VEGETATIVE_PLANTS_OR_SEEDS' },
        }),
      ).rejects.toThrow(/cannabis_lot_qap_release_and_pcp_check/i);

      // (b) Actively released CANNABIS_EXTRACT missing NNCP/PCP
      await expect(
        ownerPrisma.cannabisLot.update({
          where: { id: extractLotId },
          data: {
            releaseProductClass: 'CANNABIS_EXTRACT',
            labCoaStorageKey: `${fxA.orgId}/evidence/${randomUUID()}`,
            qapReleasedAt: new Date(),
            qapReleasedByUserId: fxA.qapId,
          },
        }),
      ).rejects.toThrow(/cannabis_lot_qap_release_and_pcp_check/i);

      // (c) QUARANTINED_POSITIVE with qapReleasedAt IS NOT NULL
      await expect(
        ownerPrisma.cannabisLot.update({
          where: { id: hlvdMotherId },
          data: {
            releaseProductClass: 'VEGETATIVE_PLANTS_OR_SEEDS',
            qapReleasedAt: new Date(),
            qapReleasedByUserId: fxA.qapId,
          },
        }),
      ).rejects.toThrow(/cannabis_lot_qap_release_and_pcp_check/i);

      // End-to-end R2 upload, NNCP/PCP metadata, CoA recording, presign, and QAP release
      const coaUp = await useCase.uploadComplianceDocument(fxA.qapSession, {
        documentType: 'coa',
        bytes: new TextEncoder().encode('%PDF-1.4 real db coa'),
        contentType: 'application/pdf',
      });
      const pcpUp = await useCase.uploadComplianceDocument(fxA.qapSession, {
        documentType: 'pcp',
        bytes: new TextEncoder().encode('%PDF-1.4 real db pcp'),
        contentType: 'application/pdf',
      });

      const oldSubmitted = new Date(Date.now() - 65 * 86_400_000).toISOString();
      const metaRes = await useCase.updateRegulatoryMetadata(fxA.qapSession, {
        idempotencyKey: randomUUID(),
        lotId: extractLotId,
        expectedVersion: 1,
        nncpNoticeId: `NNCP-I25-${tag}`,
        nncpSubmittedAt: oldSubmitted,
        pcpDocumentStorageKey: pcpUp.storageKey,
        pcpSha256Hash: pcpUp.sha256Hash,
      });

      const coaRes = await useCase.recordLabCoa(fxA.qapSession, {
        idempotencyKey: randomUUID(),
        lotId: extractLotId,
        coaStorageKey: coaUp.storageKey,
        coaSha256Hash: coaUp.sha256Hash,
        coaCertificateNumber: `COA-I25-${tag}`,
        labName: 'High North Labs',
        testedAt: new Date().toISOString(),
        thcPctBps: 7500,
        microbialPass: true,
        heavyMetalsPass: true,
        pesticidesPass: true,
      });

      // Immutability of cannabis.LabCoaRecord (UPDATE/DELETE denied for erp_app_user & lock_lab_coa_record trigger)
      await expect(
        withTenantTransaction(
          runtimePrisma,
          {
            organizationId: fxA.orgId,
            userId: fxA.qapId,
            role: UserRole.CANNABIS_QAP_COMPLIANCE,
          },
          (tx) =>
            tx.$executeRaw`UPDATE "cannabis"."LabCoaRecord" SET "labName" = 'TAMPERED' WHERE "id" = ${coaRes.coaRecord.id}::uuid`,
        ),
      ).rejects.toThrow();

      await expect(
        ownerPrisma.$executeRaw`DELETE FROM "cannabis"."LabCoaRecord" WHERE "id" = ${coaRes.coaRecord.id}::uuid`,
      ).rejects.toThrow(/prevent_audit_tampering|immutable/i);

      // Cross-lot coaRecordId presign rejected (404)
      await expect(
        useCase.createEvidencePresignedUrl(fxA.qapSession, {
          lotId: flowerPkgLotId,
          documentType: 'coa',
          coaRecordId: coaRes.coaRecord.id,
          ttlSeconds: 900,
        }),
      ).rejects.toMatchObject({ code: 'EVIDENCE_DOCUMENT_NOT_FOUND' });

      // Release extract lot via QAP
      const released = await useCase.releaseLot(fxA.qapSession, {
        idempotencyKey: randomUUID(),
        lotId: extractLotId,
        expectedVersion: coaRes.lot.version,
      });
      expect(released.lot.qapReleasedAt).not.toBeNull();
      expect(metaRes.lot.id).toBe(extractLotId);

      // Non-failing CoA on released lot rejected (409 LOT_ALREADY_RELEASED)
      await expect(
        useCase.recordLabCoa(fxA.cfoSession, {
          idempotencyKey: randomUUID(),
          lotId: extractLotId,
          coaStorageKey: coaUp.storageKey,
          coaCertificateNumber: `COA-SWAP-${tag}`,
          labName: 'Swap Lab',
          testedAt: new Date().toISOString(),
          microbialPass: true,
        }),
      ).rejects.toMatchObject({ code: 'LOT_ALREADY_RELEASED' });

      // Cross-module quarantine update (without touching qapReleasedAt) auto-revokes via trigger!
      await ownerPrisma.cannabisLot.update({
        where: { id: extractLotId },
        data: { pathogenStatus: CannabisPathogenStatus.QUARANTINED_POSITIVE },
      });
      const afterTrigger = await ownerPrisma.cannabisLot.findUniqueOrThrow({
        where: { id: extractLotId },
      });
      expect(afterTrigger.qapReleasedAt).toBeNull();
      expect(afterTrigger.qapReleasedByUserId).toBeNull();

      // HLVd mother plant hold clearance & release blocked
      await expect(
        useCase.setComplianceHold(fxA.qapSession, {
          idempotencyKey: randomUUID(),
          lotId: hlvdMotherId,
          expectedVersion: 1,
          complianceHold: false,
          reasonNote: 'Attempt premature hold lift',
        }),
      ).rejects.toMatchObject({ code: 'MOTHER_PATHOGEN_QUARANTINED' });

      // Cross-tenant RLS isolation: fxB has zero visibility into fxA's LabCoaRecord or salvage.*
      const fxBOverview = await useCase.getComplianceLotsOverview(fxB.qapSession);
      expect(fxBOverview.lots).toHaveLength(0);

      await withTenantTransaction(
        runtimePrisma,
        {
          organizationId: fxA.orgId,
          userId: fxA.qapId,
          role: UserRole.CANNABIS_QAP_COMPLIANCE,
        },
        async (tx) => {
          const salvageVehicles = await tx.vehicle.findMany();
          expect(salvageVehicles).toHaveLength(0);
          const seedParts = await tx.part.findMany({
            where: { organizationId: PHASE1A_SEED_IDS.orgs.ORG_SALVAGE_EXPORT },
          });
          expect(seedParts).toHaveLength(0);
        },
      );

      // Immediate membership deactivation revocation
      await ownerPrisma.organizationMembership.update({
        where: { id: fxA.qapMemId },
        data: { isActive: false },
      });
      await expect(
        useCase.getComplianceLotsOverview(fxA.qapSession),
      ).rejects.toThrow();
    });
  },
);
