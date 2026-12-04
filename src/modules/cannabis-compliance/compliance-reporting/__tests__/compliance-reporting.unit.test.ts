import { createHash, randomUUID } from 'node:crypto';
import {
  CannabisDestructionStream,
  CannabisLotStage,
  CannabisPathogenStatus,
  CannabisTrackingUnit,
  CanonicalCannabisEventType,
  OrganizationType,
  UserRole,
} from '@prisma/client';
import { describe, expect, it } from 'vitest';
import type {
  CannabisReleaseProductClass,
  CtlsReportingClass,
} from '@/core/domain/cannabis';
import type { TenantExecutionContext } from '@/infrastructure/db/tenant-transaction';
import {
  createAuthSessionContext,
  type AuthSessionContext,
} from '@/modules/shared-ops/auth/auth.contracts';
import { InMemoryStorageAdapter } from '@/modules/shared-ops/storage';
import { PHASE1A_SEED_IDS } from '../../../../../prisma/seed';
import {
  COMPLIANCE_REPORTING_AUDIT_ACTIONS,
  ComplianceReportingError,
  type ComplianceCanonicalEventRecord,
  type ComplianceLotRecord,
  type ComplianceReportingRepository,
  type ComplianceReportingTx,
  type LabCoaRecordEntity,
  type OrganizationComplianceRecord,
  createCtlsAndB300Service,
  createLabCoaAndReleaseUseCase,
  deriveIssue25ReceiptAuditId,
  escapeCsvCell,
  parseIssue25ReceiptNextState,
  resolveAuthoritativeFilingReceipt,
  type StoredIssue25CommandReceipt,
} from '../index';
import {
  handleCannabisCoaGet,
  handleCannabisCoaPatch,
  handleCannabisCoaPost,
  handleCannabisCtlsGet,
  handleCannabisCtlsPost,
} from '../compliance-reporting-route.handlers';
import { CtlsAndB300Service } from '../ctls-and-b300.service';
import { LabCoaAndReleaseUseCase } from '../lab-coa-and-release.use-case';

const ORG_CANNABIS = PHASE1A_SEED_IDS.orgs.ORG_CANNABIS_NURSERY_PROC;
const ORG_SALVAGE = PHASE1A_SEED_IDS.orgs.ORG_SALVAGE_EXPORT;
const QAP_USER = PHASE1A_SEED_IDS.users.cannabisQap;
const CFO_USER = PHASE1A_SEED_IDS.users.architectCfo;
const TECH_USER = PHASE1A_SEED_IDS.users.nurseryTech;
const HUNTER_USER = PHASE1A_SEED_IDS.users.hunterMechanic;

function makeSession(input: {
  userId?: string;
  organizationId?: string;
  organizationType?: OrganizationType;
  role: UserRole;
  aal?: 'aal1' | 'aal2';
}): AuthSessionContext {
  const organizationId = input.organizationId ?? ORG_CANNABIS;
  const organizationType =
    input.organizationType ?? OrganizationType.CANNABIS_NURSERY_AND_PROCESSING;
  return createAuthSessionContext({
    userId: input.userId ?? QAP_USER,
    activeOrganizationId: organizationId,
    role: input.role,
    activeOrganizationType: organizationType,
    activeMemberships: [
      {
        membershipId: randomUUID(),
        organizationId,
        organizationSlug:
          organizationType === OrganizationType.CANNABIS_NURSERY_AND_PROCESSING
            ? 'ORG_CANNABIS_NURSERY_PROC'
            : 'ORG_SALVAGE_EXPORT',
        organizationName:
          organizationType === OrganizationType.CANNABIS_NURSERY_AND_PROCESSING
            ? 'Brockville Cannabis Processing'
            : 'Kemptville Salvage & Export',
        organizationType,
        role: input.role,
        isDefaultWorkspace: true,
      },
    ],
    aal: input.aal ?? 'aal2',
    mfaEnrolled: true,
  });
}

interface StoredAuditRow {
  readonly id: string;
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly action: string;
  readonly previousState: Record<string, unknown> | null;
  readonly nextState: Record<string, unknown>;
  readonly createdAt: Date;
}

function createInMemoryComplianceHarness(options?: {
  organizationName?: string;
  healthCanadaLicenseNumber?: string | null;
  craBusinessNumberBn15?: string | null;
  now?: Date;
}) {
  let currentTime = options?.now ?? new Date('2026-11-15T12:00:00.000Z');
  const orgs = new Map<string, OrganizationComplianceRecord>([
    [
      ORG_CANNABIS,
      {
        organizationId: ORG_CANNABIS,
        name: options?.organizationName ?? 'Brockville Cannabis Operations Inc.',
        healthCanadaLicenseNumber:
          options?.healthCanadaLicenseNumber !== undefined
            ? options.healthCanadaLicenseNumber
            : 'LIC-BROCK-2026-01',
        craBusinessNumberBn15:
          options?.craBusinessNumberBn15 !== undefined
            ? options.craBusinessNumberBn15
            : '123456789RC0001',
        policyConfigJson: null,
      },
    ],
  ]);

  const lots = new Map<string, ComplianceLotRecord>();
  const coas = new Map<string, LabCoaRecordEntity>();
  const events: ComplianceCanonicalEventRecord[] = [];
  const audits: StoredAuditRow[] = [];

  const storage = new InMemoryStorageAdapter({
    securityRepository: {
      async verifyActiveTenantAccess() {},
      async recordPrivateEvidenceAudit(ctx, event) {
        audits.push({
          id: event.auditId.toLowerCase(),
          organizationId: ctx.organizationId.toLowerCase(),
          actorUserId: event.actorUserId.toLowerCase(),
          entityType: event.entityType,
          entityId: event.entityId,
          action: event.action,
          previousState: null,
          nextState: event.nextState as Record<string, unknown>,
          createdAt: event.createdAt,
        });
      },
    },
    clock: { now: () => currentTime },
  });

  const repository: ComplianceReportingRepository = {
    async withTenantTransaction<T>(
      ctx: TenantExecutionContext,
      fn: (tx: ComplianceReportingTx) => Promise<T>,
    ): Promise<T> {
      const orgId = ctx.organizationId.toLowerCase();
      const tx: ComplianceReportingTx = {
        async acquireExportAdvisoryLock() {},
        async readOrganizationRecord(organizationId) {
          return orgs.get(organizationId.toLowerCase()) ?? null;
        },
        async findCommandReceipt(
          organizationId,
          receiptAuditId,
        ): Promise<StoredIssue25CommandReceipt | null> {
          const found = audits.find(
            (a) =>
              a.organizationId === organizationId.toLowerCase() &&
              a.id === receiptAuditId.toLowerCase(),
          );
          return found
            ? parseIssue25ReceiptNextState(found.id, found.nextState)
            : null;
        },
        async listCanonicalEventsBefore(organizationId, endExclusiveUtc) {
          return events
            .filter(
              (ev) =>
                ev.organizationId === organizationId.toLowerCase() &&
                ev.occurredAt.getTime() < endExclusiveUtc.getTime(),
            )
            .sort(
              (a, b) =>
                a.occurredAt.getTime() - b.occurredAt.getTime() ||
                a.id.localeCompare(b.id),
            );
        },
        async listCanonicalEventsForLots(organizationId, lotIds) {
          const idSet = new Set(lotIds.map((id) => id.toLowerCase()));
          return events
            .filter(
              (ev) =>
                ev.organizationId === organizationId.toLowerCase() &&
                idSet.has(ev.cannabisLotId),
            )
            .sort(
              (a, b) =>
                a.occurredAt.getTime() - b.occurredAt.getTime() ||
                a.id.localeCompare(b.id),
            );
        },
        async listFilingReceiptsForPeriod(
          organizationId,
          action,
          reportingPeriod,
        ) {
          return audits
            .filter(
              (a) =>
                a.organizationId === organizationId.toLowerCase() &&
                a.action === action &&
                a.entityId === reportingPeriod,
            )
            .sort(
              (a, b) =>
                a.createdAt.getTime() - b.createdAt.getTime() ||
                a.id.localeCompare(b.id),
            )
            .map((a) => ({ auditLogId: a.id, nextState: a.nextState }));
        },
        async findLatestFiledPeriodBefore(
          organizationId,
          action,
          beforePeriod,
        ) {
          const matching = audits
            .filter(
              (a) =>
                a.organizationId === organizationId.toLowerCase() &&
                a.action === action &&
                a.entityId < beforePeriod,
            )
            .map((a) => a.entityId)
            .sort();
          return matching.length > 0 ? matching[matching.length - 1]! : null;
        },
        async findLatestFiledPeriodAfter(
          organizationId,
          action,
          afterPeriod,
        ) {
          const matching = audits
            .filter(
              (a) =>
                a.organizationId === organizationId.toLowerCase() &&
                a.action === action &&
                a.entityId > afterPeriod,
            )
            .map((a) => a.entityId)
            .sort();
          return matching.length > 0 ? matching[0]! : null;
        },
        async listLots(organizationId) {
          return [...lots.values()]
            .filter((l) => l.organizationId === organizationId.toLowerCase())
            .sort(
              (a, b) =>
                b.createdAt.getTime() - a.createdAt.getTime() ||
                a.lotBarcode.localeCompare(b.lotBarcode),
            );
        },
        async findLotById(organizationId, lotId) {
          const lot = lots.get(lotId.toLowerCase());
          if (!lot || lot.organizationId !== organizationId.toLowerCase()) {
            return null;
          }
          return lot;
        },
        async lockLotForUpdate(organizationId, lookup) {
          if (lookup.lotId) {
            const lot = lots.get(lookup.lotId.toLowerCase());
            return lot && lot.organizationId === organizationId.toLowerCase()
              ? lot
              : null;
          }
          if (lookup.lotBarcode) {
            return (
              [...lots.values()].find(
                (l) =>
                  l.organizationId === organizationId.toLowerCase() &&
                  l.lotBarcode === lookup.lotBarcode,
              ) ?? null
            );
          }
          return null;
        },
        async listLabCoaRecordsForOrganization(organizationId) {
          return [...coas.values()].filter(
            (c) => c.organizationId === organizationId.toLowerCase(),
          );
        },
        async listLabCoaRecordsForLot(organizationId, cannabisLotId) {
          return [...coas.values()].filter(
            (c) =>
              c.organizationId === organizationId.toLowerCase() &&
              c.cannabisLotId === cannabisLotId.toLowerCase(),
          );
        },
        async findLabCoaByIdForLot(params) {
          const rec = coas.get(params.coaRecordId.toLowerCase());
          if (
            !rec ||
            rec.organizationId !== params.organizationId.toLowerCase() ||
            rec.cannabisLotId !== params.cannabisLotId.toLowerCase()
          ) {
            return null;
          }
          return rec;
        },
        async createLabCoaRecord(input) {
          const entity: LabCoaRecordEntity = {
            ...input,
            id: input.id.toLowerCase(),
            organizationId: input.organizationId.toLowerCase(),
            cannabisLotId: input.cannabisLotId.toLowerCase(),
            recordedByUserId: input.recordedByUserId.toLowerCase(),
          };
          coas.set(entity.id, entity);
          return entity;
        },
        async updateLotComplianceFields(input) {
          const current = lots.get(input.lotId.toLowerCase());
          if (
            !current ||
            current.organizationId !== input.organizationId.toLowerCase()
          ) {
            throw new ComplianceReportingError(
              'ENTITY_NOT_FOUND',
              `CannabisLot "${input.lotId}" not found.`,
            );
          }
          if (current.version !== input.expectedVersion) {
            throw new ComplianceReportingError(
              'CONCURRENCY_CONFLICT',
              `Expected version ${input.expectedVersion}, found ${current.version}.`,
            );
          }
          const updated: ComplianceLotRecord = {
            ...current,
            labCoaStorageKey:
              input.labCoaStorageKey !== undefined
                ? input.labCoaStorageKey
                : current.labCoaStorageKey,
            nncpNoticeId:
              input.nncpNoticeId !== undefined
                ? input.nncpNoticeId
                : current.nncpNoticeId,
            nncpSubmittedAt:
              input.nncpSubmittedAt !== undefined
                ? input.nncpSubmittedAt
                : current.nncpSubmittedAt,
            pcpDocumentStorageKey:
              input.pcpDocumentStorageKey !== undefined
                ? input.pcpDocumentStorageKey
                : current.pcpDocumentStorageKey,
            pcpSha256Hash:
              input.pcpSha256Hash !== undefined
                ? input.pcpSha256Hash
                : current.pcpSha256Hash,
            releaseProductClass:
              input.releaseProductClass !== undefined
                ? input.releaseProductClass
                : current.releaseProductClass,
            complianceHold:
              input.complianceHold !== undefined
                ? input.complianceHold
                : current.complianceHold,
            qapReleasedAt:
              input.qapReleasedAt !== undefined
                ? input.qapReleasedAt
                : current.qapReleasedAt,
            qapReleasedByUserId:
              input.qapReleasedByUserId !== undefined
                ? input.qapReleasedByUserId
                : current.qapReleasedByUserId,
            version: current.version + 1,
            updatedAt: currentTime,
          };
          lots.set(updated.id, updated);
          return updated;
        },
        async createAuditLog(input) {
          const normalizedId = input.id.toLowerCase();
          if (audits.some((a) => a.id === normalizedId)) {
            throw new ComplianceReportingError(
              'IDEMPOTENCY_KEY_REUSED',
              'Duplicate AuditLog id.',
            );
          }
          audits.push({
            id: normalizedId,
            organizationId: orgId,
            actorUserId: input.actorUserId.toLowerCase(),
            entityType: input.entityType,
            entityId: input.entityId,
            action: input.action,
            previousState: input.previousState,
            nextState: input.nextState,
            createdAt: input.createdAt,
          });
          return { id: normalizedId };
        },
      };
      return fn(tx);
    },
  };

  const service = new CtlsAndB300Service({
    repository,
    clock: { now: () => currentTime },
  });
  const useCase = new LabCoaAndReleaseUseCase({
    repository,
    storage,
    clock: { now: () => currentTime },
  });

  function addLot(
    overrides: Partial<ComplianceLotRecord> & {
      id?: string;
      lotBarcode: string;
      lotStage: CannabisLotStage;
    },
  ): ComplianceLotRecord {
    const id = (overrides.id ?? randomUUID()).toLowerCase();
    const record: ComplianceLotRecord = {
      id,
      organizationId: ORG_CANNABIS,
      lotBarcode: overrides.lotBarcode,
      strainId: overrides.strainId ?? '90000000-0000-4000-8000-000000000001',
      strainName: overrides.strainName ?? 'Pink Kush',
      lotStage: overrides.lotStage,
      pathogenStatus: overrides.pathogenStatus ?? CannabisPathogenStatus.CLEAN,
      trackingUnit: overrides.trackingUnit ?? CannabisTrackingUnit.TENTH_GRAMS,
      discreteUnits: overrides.discreteUnits ?? 0,
      netMassTenthGrams: overrides.netMassTenthGrams ?? 0n,
      flowerMassTenthGrams: overrides.flowerMassTenthGrams ?? 0n,
      nonFlowerMassTenthGrams: overrides.nonFlowerMassTenthGrams ?? 0n,
      totalThcMg: overrides.totalThcMg ?? null,
      isGrownOnSite: overrides.isGrownOnSite ?? true,
      roomCode: overrides.roomCode ?? 'ROOM_124',
      complianceHold: overrides.complianceHold ?? false,
      labCoaStorageKey: overrides.labCoaStorageKey ?? null,
      nncpNoticeId: overrides.nncpNoticeId ?? null,
      nncpSubmittedAt: overrides.nncpSubmittedAt ?? null,
      pcpDocumentStorageKey: overrides.pcpDocumentStorageKey ?? null,
      pcpSha256Hash: overrides.pcpSha256Hash ?? null,
      releaseProductClass: overrides.releaseProductClass ?? null,
      qapReleasedAt: overrides.qapReleasedAt ?? null,
      qapReleasedByUserId: overrides.qapReleasedByUserId ?? null,
      version: overrides.version ?? 1,
      createdAt: overrides.createdAt ?? currentTime,
      updatedAt: overrides.updatedAt ?? currentTime,
    };
    lots.set(record.id, record);
    return record;
  }

  function addEvent(
    overrides: Partial<ComplianceCanonicalEventRecord> & {
      cannabisLotId: string;
      eventType: CanonicalCannabisEventType;
      ctlsReportingCategory: CtlsReportingClass;
      occurredAt: Date;
    },
  ): ComplianceCanonicalEventRecord {
    const rec: ComplianceCanonicalEventRecord = {
      id: (overrides.id ?? randomUUID()).toLowerCase(),
      organizationId: overrides.organizationId ?? ORG_CANNABIS,
      cannabisLotId: overrides.cannabisLotId.toLowerCase(),
      eventType: overrides.eventType,
      ctlsReportingCategory: overrides.ctlsReportingCategory,
      netMassTenthGrams: overrides.netMassTenthGrams ?? 0n,
      flowerMassTenthGrams: overrides.flowerMassTenthGrams ?? 0n,
      nonFlowerMassTenthGrams: overrides.nonFlowerMassTenthGrams ?? 0n,
      discreteUnits: overrides.discreteUnits ?? 0,
      totalThcMg: overrides.totalThcMg ?? null,
      destructionLogId: overrides.destructionLogId ?? null,
      destructionStream: overrides.destructionStream ?? null,
      occurredAt: overrides.occurredAt,
    };
    events.push(rec);
    return rec;
  }

  return {
    orgs,
    lots,
    coas,
    events,
    audits,
    storage,
    repository,
    service,
    useCase,
    addLot,
    addEvent,
    setNow: (d: Date) => {
      currentTime = d;
    },
  };
}

function buildAllZeroCtlsReportedClosing(
  overrides?: Partial<
    Record<CtlsReportingClass, { massTenthGrams: string; discreteUnits: number }>
  >,
) {
  return {
    SEEDS: { massTenthGrams: '0', discreteUnits: 0 },
    VEGETATIVE_PLANTS: { massTenthGrams: '0', discreteUnits: 0 },
    WHOLE_CANNABIS_PLANTS: { massTenthGrams: '0', discreteUnits: 0 },
    FRESH_CANNABIS: { massTenthGrams: '0', discreteUnits: 0 },
    DRIED_CANNABIS: { massTenthGrams: '0', discreteUnits: 0 },
    PURE_INTERMEDIATES: { massTenthGrams: '0', discreteUnits: 0 },
    EXTRACTS_INHALED: { massTenthGrams: '0', discreteUnits: 0 },
    EXTRACTS_INGESTED: { massTenthGrams: '0', discreteUnits: 0 },
    EXTRACTS_OTHER: { massTenthGrams: '0', discreteUnits: 0 },
    EDIBLES_SOLIDS: { massTenthGrams: '0', discreteUnits: 0 },
    EDIBLES_NON_SOLIDS: { massTenthGrams: '0', discreteUnits: 0 },
    TOPICALS: { massTenthGrams: '0', discreteUnits: 0 },
    PACKAGED_DRIED_AND_FRESH: { massTenthGrams: '0', discreteUnits: 0 },
    PACKAGED_EXTRACTS_AND_OTHER: { massTenthGrams: '0', discreteUnits: 0 },
    ...overrides,
  };
}

function findLexicographicallyOrderedKeyPair(orgId: string): {
  readonly kInitialHigher: string;
  readonly kAmendedLower: string;
  readonly kSecondAmendment: string;
} {
  // Deterministically locate UUIDs where deriveIssue25ReceiptAuditId(orgId, kAmendedLower) < deriveIssue25ReceiptAuditId(orgId, kInitialHigher)
  const candidates: Array<{ key: string; auditId: string }> = [];
  for (let i = 1; i <= 30; i += 1) {
    const key = `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`;
    candidates.push({
      key,
      auditId: deriveIssue25ReceiptAuditId(orgId, key),
    });
  }
  candidates.sort((a, b) => a.auditId.localeCompare(b.auditId));
  return {
    kAmendedLower: candidates[0]!.key,
    kSecondAmendment: candidates[1]!.key,
    kInitialHigher: candidates[candidates.length - 1]!.key,
  };
}

describe('Issue #25 (FR-CAN-04) — CTLS, CRA B300, Private R2 CoA & QAP Release Unit Suite', () => {
  it('supports multi-month CTLS continuity with compliant -2.0% Month 1 variance, CULTIVATION_WASTE exclusion, 0.0001kg precision & formula-safe CSV', async () => {
    const h = createInMemoryComplianceHarness({
      organizationName: '=SUM(A1)+Brockville Cannabis',
      now: new Date('2026-10-31T23:59:00.000Z'),
    });
    const qap = makeSession({ role: UserRole.CANNABIS_QAP_COMPLIANCE });
    const lot = h.addLot({
      lotBarcode: 'LOT-2026-FLW01',
      lotStage: CannabisLotStage.DRIED_FLOWER,
      netMassTenthGrams: 10000n,
      flowerMassTenthGrams: 10000n,
    });
    // Month 1 harvest + 10,000 tenth-grams (1.0000 kg)
    h.addEvent({
      cannabisLotId: lot.id,
      eventType: CanonicalCannabisEventType.HARVEST_INTAKE,
      ctlsReportingCategory: 'DRIED_CANNABIS',
      netMassTenthGrams: 10000n,
      flowerMassTenthGrams: 10000n,
      occurredAt: new Date('2026-10-10T12:00:00.000Z'),
    });
    // Excluded CULTIVATION_WASTE destruction
    h.addEvent({
      cannabisLotId: lot.id,
      eventType: CanonicalCannabisEventType.DESTRUCTION_DISPOSAL,
      ctlsReportingCategory: 'DRIED_CANNABIS',
      netMassTenthGrams: -2500n,
      flowerMassTenthGrams: 0n,
      destructionLogId: randomUUID(),
      destructionStream: CannabisDestructionStream.CULTIVATION_WASTE,
      occurredAt: new Date('2026-10-12T12:00:00.000Z'),
    });

    // Month 1 export with -2.0% variance (9,800 reported vs 10,000 expected = -200 bps, within +-500 bps)
    const m1 = await h.service.exportCtlsMonthlyReport(qap, {
      idempotencyKey: randomUUID(),
      reportingPeriod: '2026-10',
      format: 'csv',
      reportedClosingByClass: buildAllZeroCtlsReportedClosing({
        DRIED_CANNABIS: { massTenthGrams: '9800', discreteUnits: 0 },
      }),
    });

    expect(m1.filingReceipt.amendmentSequence).toBe(0);
    expect(m1.ctls.excludedCultivationWasteEventCount).toBe(1);
    const driedM1 = m1.ctls.rows.find((r) => r.ctlsClass === 'DRIED_CANNABIS')!;
    expect(driedM1.expectedClosingKg).toBe('1.0000');
    expect(driedM1.reportedClosingKg).toBe('0.9800');
    expect(driedM1.varianceBps).toBe(-200);
    expect(m1.csvContent).toContain("'=SUM(A1)+Brockville Cannabis");
    expect(m1.csvContent).toContain('-0.0200'); // signed numeric mass NOT prefixed with apostrophe

    // Month 2: 501 bps variance fails, exact 500 bps / 0 bps succeeds carrying forward 9,800 seamlessly
    h.setNow(new Date('2026-11-30T23:59:00.000Z'));
    const m2Preview = await h.service.getMonthlyPreview(qap, {
      reportingPeriod: '2026-11',
    });
    expect(m2Preview.ctlsOpeningByClass?.DRIED_CANNABIS.massTenthGrams).toBe(
      '9800',
    );
    expect(
      m2Preview.bookLedgerOpeningByClass?.DRIED_CANNABIS.massTenthGrams,
    ).toBe('10000');
    expect(m2Preview.priorLedgerIntegrity.verified).toBe(true);

    // 501 bps variance: 9,800 * 501 / 10000 = 490.98 -> 491 tenth-grams over/under -> 9,800 - 491 = 9,309
    await expect(
      h.service.exportCtlsMonthlyReport(qap, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-11',
        format: 'json',
        reportedClosingByClass: buildAllZeroCtlsReportedClosing({
          DRIED_CANNABIS: { massTenthGrams: '9309', discreteUnits: 0 },
        }),
      }),
    ).rejects.toMatchObject({
      code: 'CTLS_CONTINUITY_TOLERANCE_EXCEEDED',
    });

    // Exact 9,800 passes cleanly with zero PRIOR_OPENING_MISMATCH deadlock
    const m2 = await h.service.exportCtlsMonthlyReport(qap, {
      idempotencyKey: randomUUID(),
      reportingPeriod: '2026-11',
      format: 'json',
      reportedClosingByClass: buildAllZeroCtlsReportedClosing({
        DRIED_CANNABIS: { massTenthGrams: '9800', discreteUnits: 0 },
      }),
    });
    expect(m2.ctls.continuityCompliant).toBe(true);
    expect(
      m2.ctls.rows.find((r) => r.ctlsClass === 'DRIED_CANNABIS')!
        .openingMassTenthGrams,
    ).toBe('9800');

    expect(escapeCsvCell('=1+1')).toBe("'=1+1");
    expect(escapeCsvCell('-0.0200', { isNumericOrSignedMass: true })).toBe(
      '-0.0200',
    );
  });

  it('resolves same-millisecond amended CTLS and B300 filings deterministically via monotonic amendmentSequence even when amended AuditLog.id < initial AuditLog.id', async () => {
    const fixedTime = new Date('2026-10-31T23:59:59.000Z');
    const h = createInMemoryComplianceHarness({ now: fixedTime });
    const qap = makeSession({ role: UserRole.CANNABIS_QAP_COMPLIANCE });
    const { kInitialHigher, kAmendedLower, kSecondAmendment } =
      findLexicographicallyOrderedKeyPair(ORG_CANNABIS);

    expect(
      deriveIssue25ReceiptAuditId(ORG_CANNABIS, kAmendedLower) <
        deriveIssue25ReceiptAuditId(ORG_CANNABIS, kInitialHigher),
    ).toBe(true);

    const lot = h.addLot({
      lotBarcode: 'LOT-2026-AMEND',
      lotStage: CannabisLotStage.DRIED_FLOWER,
      netMassTenthGrams: 10000n,
      flowerMassTenthGrams: 10000n,
    });
    h.addEvent({
      cannabisLotId: lot.id,
      eventType: CanonicalCannabisEventType.HARVEST_INTAKE,
      ctlsReportingCategory: 'DRIED_CANNABIS',
      netMassTenthGrams: 10000n,
      flowerMassTenthGrams: 10000n,
      occurredAt: new Date('2026-10-05T12:00:00.000Z'),
    });

    // Initial CTLS export in 2026-10: 9,800 reported
    const initialCtls = await h.service.exportCtlsMonthlyReport(qap, {
      idempotencyKey: kInitialHigher,
      reportingPeriod: '2026-10',
      format: 'json',
      reportedClosingByClass: buildAllZeroCtlsReportedClosing({
        DRIED_CANNABIS: { massTenthGrams: '9800', discreteUnits: 0 },
      }),
    });
    expect(initialCtls.filingReceipt.amendmentSequence).toBe(0);

    // Duplicate non-amended export blocked with 409 REPORTING_PERIOD_ALREADY_EXPORTED
    await expect(
      h.service.exportCtlsMonthlyReport(qap, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-10',
        format: 'json',
        reportedClosingByClass: buildAllZeroCtlsReportedClosing({
          DRIED_CANNABIS: { massTenthGrams: '9900', discreteUnits: 0 },
        }),
      }),
    ).rejects.toMatchObject({
      code: 'REPORTING_PERIOD_ALREADY_EXPORTED',
      status: 409,
    });

    // Amended CTLS export committed in the EXACT SAME millisecond with smaller AuditLog.id (9,900 reported)
    const amendedCtls = await h.service.exportCtlsMonthlyReport(qap, {
      idempotencyKey: kAmendedLower,
      reportingPeriod: '2026-10',
      format: 'json',
      allowAmendedExport: true,
      amendmentReasonNote: 'Physical scale re-check corrected October closing.',
      reportedClosingByClass: buildAllZeroCtlsReportedClosing({
        DRIED_CANNABIS: { massTenthGrams: '9900', discreteUnits: 0 },
      }),
    });
    expect(amendedCtls.filingReceipt.amendmentSequence).toBe(1);
    expect(amendedCtls.filingReceipt.amendsAuditLogId).toBe(
      initialCtls.filingReceipt.auditLogId,
    );

    // Preview for 2026-10 and 2026-11 MUST resolve the amended 9,900 filing, never 9,800!
    const previewOct = await h.service.getMonthlyPreview(qap, {
      reportingPeriod: '2026-10',
    });
    expect(previewOct.currentCtlsFilingReceipt?.amendmentSequence).toBe(1);
    expect(
      previewOct.ctls.rows.find((r) => r.ctlsClass === 'DRIED_CANNABIS')!
        .reportedClosingMassTenthGrams,
    ).toBe('9900');

    const previewNov = await h.service.getMonthlyPreview(qap, {
      reportingPeriod: '2026-11',
    });
    expect(previewNov.priorCtlsFilingReceipt?.amendmentSequence).toBe(1);
    expect(previewNov.ctlsOpeningByClass?.DRIED_CANNABIS.massTenthGrams).toBe(
      '9900',
    );

    // 2nd amendment in same millisecond chains cleanly off amendmentSequence=1
    const secondAmendment = await h.service.exportCtlsMonthlyReport(qap, {
      idempotencyKey: kSecondAmendment,
      reportingPeriod: '2026-10',
      format: 'json',
      allowAmendedExport: true,
      amendmentReasonNote: 'Final QAP audit verification at 9,950 tenth-grams.',
      reportedClosingByClass: buildAllZeroCtlsReportedClosing({
        DRIED_CANNABIS: { massTenthGrams: '9950', discreteUnits: 0 },
      }),
    });
    expect(secondAmendment.filingReceipt.amendmentSequence).toBe(2);
    expect(secondAmendment.filingReceipt.amendsAuditLogId).toBe(
      amendedCtls.filingReceipt.auditLogId,
    );

    // Month 2 export carries forward 9,950; afterward, amending Month 1 is blocked (409 SUBSEQUENT_PERIOD_ALREADY_EXPORTED)
    await h.service.exportCtlsMonthlyReport(qap, {
      idempotencyKey: randomUUID(),
      reportingPeriod: '2026-11',
      format: 'json',
      reportedClosingByClass: buildAllZeroCtlsReportedClosing({
        DRIED_CANNABIS: { massTenthGrams: '9950', discreteUnits: 0 },
      }),
    });

    await expect(
      h.service.exportCtlsMonthlyReport(qap, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-10',
        format: 'json',
        allowAmendedExport: true,
        amendmentReasonNote: 'Late attempted retroactive edit.',
        reportedClosingByClass: buildAllZeroCtlsReportedClosing({
          DRIED_CANNABIS: { massTenthGrams: '9900', discreteUnits: 0 },
        }),
      }),
    ).rejects.toMatchObject({
      code: 'SUBSEQUENT_PERIOD_ALREADY_EXPORTED',
      status: 409,
    });

    // Also test same-millisecond B300 amendment resolution
    const initialB300 = await h.service.exportCraB300MonthlyReport(qap, {
      idempotencyKey: kInitialHigher.replace('aaaaaaaa', 'bbbbbbbb'),
      reportingPeriod: '2026-10',
      format: 'json',
      reportedClosingBalances: {
        floweringMassTenthGrams: '10000',
        nonFloweringMassTenthGrams: '0',
        vegetativePlants: 0,
        extractTotalThcMg: '0',
      },
    });
    const amendedB300 = await h.service.exportCraB300MonthlyReport(qap, {
      idempotencyKey: kAmendedLower.replace('aaaaaaaa', 'bbbbbbbb'),
      reportingPeriod: '2026-10',
      format: 'json',
      allowAmendedExport: true,
      amendmentReasonNote: 'B300 clerical memo revision.',
      reportedClosingBalances: {
        floweringMassTenthGrams: '10000',
        nonFloweringMassTenthGrams: '0',
        vegetativePlants: 0,
        extractTotalThcMg: '0',
      },
    });
    expect(amendedB300.filingReceipt.amendmentSequence).toBe(1);
    expect(amendedB300.filingReceipt.amendsAuditLogId).toBe(
      initialB300.filingReceipt.auditLogId,
    );
    const previewOctAfterB300 = await h.service.getMonthlyPreview(qap, {
      reportingPeriod: '2026-10',
    });
    expect(previewOctAfterB300.currentB300FilingReceipt?.amendmentSequence).toBe(
      1,
    );

    // Corrupted / forked amendment chain fails closed with 500 COMPLIANCE_INTEGRITY_ERROR
    expect(() =>
      resolveAuthoritativeFilingReceipt([
        {
          auditLogId: '00000000-0000-4000-8000-000000000001',
          reportingPeriod: '2026-10',
          amendmentSequence: 0,
          amendsAuditLogId: null,
          amendmentReasonNote: null,
          csvSha256Hash: 'abc',
          exportedAt: fixedTime.toISOString(),
          exportedByUserId: QAP_USER,
        },
        {
          auditLogId: '00000000-0000-4000-8000-000000000002',
          reportingPeriod: '2026-10',
          amendmentSequence: 1,
          amendsAuditLogId: '00000000-0000-4000-8000-000000000001',
          amendmentReasonNote: 'first',
          csvSha256Hash: 'def',
          exportedAt: fixedTime.toISOString(),
          exportedByUserId: QAP_USER,
        },
        {
          auditLogId: '00000000-0000-4000-8000-000000000003',
          reportingPeriod: '2026-10',
          amendmentSequence: 2,
          amendsAuditLogId: '00000000-0000-4000-8000-000000000001',
          amendmentReasonNote: 'forked!',
          csvSha256Hash: 'ghi',
          exportedAt: fixedTime.toISOString(),
          exportedByUserId: QAP_USER,
        },
      ]),
    ).toThrowError(ComplianceReportingError);
  });

  it('detects backdated < periodStartUtc ledger tampering and unfiled skipped periods', async () => {
    const h = createInMemoryComplianceHarness({
      now: new Date('2026-10-31T23:59:00.000Z'),
    });
    const qap = makeSession({ role: UserRole.CANNABIS_QAP_COMPLIANCE });
    const lot = h.addLot({
      lotBarcode: 'LOT-2026-TAMPER',
      lotStage: CannabisLotStage.DRIED_FLOWER,
      netMassTenthGrams: 5000n,
      flowerMassTenthGrams: 5000n,
    });
    h.addEvent({
      cannabisLotId: lot.id,
      eventType: CanonicalCannabisEventType.HARVEST_INTAKE,
      ctlsReportingCategory: 'DRIED_CANNABIS',
      netMassTenthGrams: 5000n,
      flowerMassTenthGrams: 5000n,
      occurredAt: new Date('2026-10-10T12:00:00.000Z'),
    });

    await h.service.exportCtlsMonthlyReport(qap, {
      idempotencyKey: randomUUID(),
      reportingPeriod: '2026-10',
      format: 'json',
      reportedClosingByClass: buildAllZeroCtlsReportedClosing({
        DRIED_CANNABIS: { massTenthGrams: '5000', discreteUnits: 0 },
      }),
    });

    // Skipped month 2026-11 when exporting 2026-12 -> 422 PRIOR_REPORTING_PERIOD_UNFILED
    await expect(
      h.service.exportCtlsMonthlyReport(qap, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-12',
        format: 'json',
        reportedClosingByClass: buildAllZeroCtlsReportedClosing({
          DRIED_CANNABIS: { massTenthGrams: '5000', discreteUnits: 0 },
        }),
      }),
    ).rejects.toMatchObject({
      code: 'PRIOR_REPORTING_PERIOD_UNFILED',
      status: 422,
    });

    // Backdated < 2026-11-01 event inserted after 2026-10 export -> 422 CTLS_PRIOR_PERIOD_LEDGER_TAMPERED
    h.addEvent({
      cannabisLotId: lot.id,
      eventType: CanonicalCannabisEventType.INVENTORY_ADJUSTMENT,
      ctlsReportingCategory: 'DRIED_CANNABIS',
      netMassTenthGrams: 500n,
      flowerMassTenthGrams: 500n,
      occurredAt: new Date('2026-10-20T12:00:00.000Z'),
    });

    const novPreview = await h.service.getMonthlyPreview(qap, {
      reportingPeriod: '2026-11',
    });
    expect(novPreview.priorLedgerIntegrity.verified).toBe(false);
    expect(novPreview.priorLedgerIntegrity.discrepancies[0]?.ctlsClass).toBe(
      'DRIED_CANNABIS',
    );

    await expect(
      h.service.exportCtlsMonthlyReport(qap, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-11',
        format: 'json',
        reportedClosingByClass: buildAllZeroCtlsReportedClosing({
          DRIED_CANNABIS: { massTenthGrams: '5000', discreteUnits: 0 },
        }),
      }),
    ).rejects.toMatchObject({
      code: 'CTLS_PRIOR_PERIOD_LEDGER_TAMPERED',
      status: 422,
    });
  });

  it('blocks retroactive initial export of an earlier unfiled period once a subsequent period has been exported (CTLS & CRA B300)', async () => {
    const h = createInMemoryComplianceHarness({
      now: new Date('2026-11-30T23:59:00.000Z'),
    });
    const qap = makeSession({ role: UserRole.CANNABIS_QAP_COMPLIANCE });
    const lot = h.addLot({
      lotBarcode: 'LOT-RETRO-BLOCK',
      lotStage: CannabisLotStage.DRIED_FLOWER,
      netMassTenthGrams: 1000n,
      flowerMassTenthGrams: 1000n,
    });
    h.addEvent({
      cannabisLotId: lot.id,
      eventType: CanonicalCannabisEventType.HARVEST_INTAKE,
      ctlsReportingCategory: 'DRIED_CANNABIS',
      netMassTenthGrams: 1000n,
      flowerMassTenthGrams: 1000n,
      occurredAt: new Date('2026-10-05T12:00:00.000Z'),
    });

    // Export 2026-10 first for both CTLS and CRA Form B300
    await h.service.exportCtlsMonthlyReport(qap, {
      idempotencyKey: randomUUID(),
      reportingPeriod: '2026-10',
      format: 'json',
      reportedClosingByClass: buildAllZeroCtlsReportedClosing({
        DRIED_CANNABIS: { massTenthGrams: '1000', discreteUnits: 0 },
      }),
    });
    await h.service.exportCraB300MonthlyReport(qap, {
      idempotencyKey: randomUUID(),
      reportingPeriod: '2026-10',
      format: 'json',
      reportedClosingBalances: {
        floweringMassTenthGrams: '1000',
        nonFloweringMassTenthGrams: '0',
        vegetativePlants: 0,
        extractTotalThcMg: '0',
      },
    });

    // Attempting an initial export for unfiled earlier period 2026-09 must fail closed with 409 SUBSEQUENT_PERIOD_ALREADY_EXPORTED
    await expect(
      h.service.exportCtlsMonthlyReport(qap, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-09',
        format: 'json',
        reportedClosingByClass: buildAllZeroCtlsReportedClosing(),
      }),
    ).rejects.toMatchObject({
      code: 'SUBSEQUENT_PERIOD_ALREADY_EXPORTED',
      status: 409,
    });

    await expect(
      h.service.exportCraB300MonthlyReport(qap, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-09',
        format: 'json',
        reportedClosingBalances: {
          floweringMassTenthGrams: '0',
          nonFloweringMassTenthGrams: '0',
          vegetativePlants: 0,
          extractTotalThcMg: '0',
        },
      }),
    ).rejects.toMatchObject({
      code: 'SUBSEQUENT_PERIOD_ALREADY_EXPORTED',
      status: 409,
    });
  });

  it('enforces CRA Form B300 excise rates, VEGETATIVE_PLANTS-only counting, caller prior-balance check, and zero-drift continuity', async () => {
    const h = createInMemoryComplianceHarness({
      now: new Date('2026-10-31T23:59:00.000Z'),
    });
    const qap = makeSession({ role: UserRole.CANNABIS_QAP_COMPLIANCE });

    const flowerLot = h.addLot({
      lotBarcode: 'LOT-B300-FLW',
      lotStage: CannabisLotStage.DRIED_FLOWER,
      netMassTenthGrams: 1000n,
      flowerMassTenthGrams: 1000n, // 100.0g
    });
    const trimLot = h.addLot({
      lotBarcode: 'LOT-B300-TRM',
      lotStage: CannabisLotStage.TRIM_BIOMASS,
      netMassTenthGrams: 500n,
      nonFlowerMassTenthGrams: 500n, // 50.0g
    });
    const vegLot = h.addLot({
      lotBarcode: 'LOT-B300-VEG',
      lotStage: CannabisLotStage.VEGETATIVE_BATCH,
      trackingUnit: CannabisTrackingUnit.PLANTS,
      discreteUnits: 12,
    });
    const pkgFlowerLot = h.addLot({
      lotBarcode: 'LOT-B300-PKG',
      lotStage: CannabisLotStage.PACKAGED_RETAIL_UNIT,
      trackingUnit: CannabisTrackingUnit.DISCRETE_UNITS,
      discreteUnits: 20, // MUST NOT count into B300 vegetativePlants!
      netMassTenthGrams: 700n,
      flowerMassTenthGrams: 700n,
    });
    const extractLot = h.addLot({
      lotBarcode: 'LOT-B300-EXT',
      lotStage: CannabisLotStage.LIVE_ROSIN_EXTRACT,
      netMassTenthGrams: 100n,
      totalThcMg: 8000n,
    });

    // Historical (< 2026-10-01) opening balances
    h.addEvent({
      cannabisLotId: flowerLot.id,
      eventType: CanonicalCannabisEventType.HARVEST_INTAKE,
      ctlsReportingCategory: 'DRIED_CANNABIS',
      netMassTenthGrams: 1200n,
      flowerMassTenthGrams: 1200n,
      occurredAt: new Date('2026-09-15T10:00:00.000Z'),
    });
    h.addEvent({
      cannabisLotId: trimLot.id,
      eventType: CanonicalCannabisEventType.HARVEST_INTAKE,
      ctlsReportingCategory: 'DRIED_CANNABIS',
      netMassTenthGrams: 500n,
      nonFlowerMassTenthGrams: 500n,
      occurredAt: new Date('2026-09-16T10:00:00.000Z'),
    });
    h.addEvent({
      cannabisLotId: vegLot.id,
      eventType: CanonicalCannabisEventType.PROPAGATION_SPAWN,
      ctlsReportingCategory: 'VEGETATIVE_PLANTS',
      discreteUnits: 12,
      occurredAt: new Date('2026-09-16T10:00:00.000Z'),
    });
    h.addEvent({
      cannabisLotId: pkgFlowerLot.id,
      eventType: CanonicalCannabisEventType.PRODUCTION_OUTPUT_YIELD,
      ctlsReportingCategory: 'PACKAGED_DRIED_AND_FRESH',
      discreteUnits: 20,
      netMassTenthGrams: 700n,
      flowerMassTenthGrams: 700n,
      occurredAt: new Date('2026-09-17T10:00:00.000Z'),
    });
    h.addEvent({
      cannabisLotId: extractLot.id,
      eventType: CanonicalCannabisEventType.PRODUCTION_OUTPUT_YIELD,
      ctlsReportingCategory: 'EXTRACTS_INHALED',
      netMassTenthGrams: 100n,
      totalThcMg: 8000n,
      occurredAt: new Date('2026-09-18T10:00:00.000Z'),
    });

    // In-period dutiable removals (PACKAGING_STAMPED) in 2026-10:
    // 200 tenth-grams (20.0g) flower = $20.00; 100 tenth-grams (10.0g) trim = $3.00; 500 mg THC = $5.00
    h.addEvent({
      cannabisLotId: flowerLot.id,
      eventType: CanonicalCannabisEventType.PACKAGING_STAMPED,
      ctlsReportingCategory: 'DRIED_CANNABIS',
      netMassTenthGrams: -200n,
      flowerMassTenthGrams: -200n,
      occurredAt: new Date('2026-10-12T10:00:00.000Z'),
    });
    h.addEvent({
      cannabisLotId: trimLot.id,
      eventType: CanonicalCannabisEventType.PACKAGING_STAMPED,
      ctlsReportingCategory: 'DRIED_CANNABIS',
      netMassTenthGrams: -100n,
      nonFlowerMassTenthGrams: -100n,
      occurredAt: new Date('2026-10-13T10:00:00.000Z'),
    });
    h.addEvent({
      cannabisLotId: extractLot.id,
      eventType: CanonicalCannabisEventType.PACKAGING_STAMPED,
      ctlsReportingCategory: 'EXTRACTS_INHALED',
      netMassTenthGrams: -10n,
      totalThcMg: -500n,
      occurredAt: new Date('2026-10-14T10:00:00.000Z'),
    });

    const preview = await h.service.getMonthlyPreview(qap, {
      reportingPeriod: '2026-10',
    });
    // liveLotBalances must count ONLY vegLot (12), excluding pkgFlowerLot (20)
    expect(preview.liveLotBalances?.b300.vegetativePlants).toBe(12);
    expect(preview.b300.schedules.vegetativePlants.opening).toBe('12');

    // 1 tenth-gram drift fails zero-tolerance B300 gate
    await expect(
      h.service.exportCraB300MonthlyReport(qap, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-10',
        format: 'json',
        reportedClosingBalances: {
          floweringMassTenthGrams: '1699', // 1 tenth-gram off expected 1700
          nonFloweringMassTenthGrams: '400',
          vegetativePlants: 12,
          extractTotalThcMg: '7500',
        },
      }),
    ).rejects.toMatchObject({
      code: 'B300_OPENING_BALANCE_DRIFT',
    });

    // Zero-drift export succeeds
    const exported = await h.service.exportCraB300MonthlyReport(qap, {
      idempotencyKey: randomUUID(),
      reportingPeriod: '2026-10',
      format: 'csv',
      reportedClosingBalances: {
        floweringMassTenthGrams: '1700', // (1200 + 700) - 200
        nonFloweringMassTenthGrams: '400', // 500 - 100
        vegetativePlants: 12,
        extractTotalThcMg: '7500', // 8000 - 500
      },
    });
    expect(exported.b300.zeroDriftVerified).toBe(true);
    expect(exported.b300.dutyBreakdownCadMinor.floweringDutyCadMinor).toBe(
      '2000',
    ); // $20.00
    expect(exported.b300.dutyBreakdownCadMinor.nonFloweringDutyCadMinor).toBe(
      '300',
    ); // $3.00
    expect(exported.b300.dutyBreakdownCadMinor.extractThcDutyCadMinor).toBe(
      '500',
    ); // $5.00
    expect(
      exported.b300.dutyBreakdownCadMinor.totalFederalExciseDutyCadMinor,
    ).toBe('2800'); // $28.00

    // Month 2 caller-supplied priorPeriodClosingBalances mismatching authoritative Month 1 closing -> 422 B300_OPENING_BALANCE_DRIFT
    await expect(
      h.service.exportCraB300MonthlyReport(qap, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-11',
        format: 'json',
        priorPeriodClosingBalances: {
          floweringMassTenthGrams: '1699',
          nonFloweringMassTenthGrams: '400',
          vegetativePlants: 12,
          extractTotalThcMg: '7500',
        },
        reportedClosingBalances: {
          floweringMassTenthGrams: '1700',
          nonFloweringMassTenthGrams: '400',
          vegetativePlants: 12,
          extractTotalThcMg: '7500',
        },
      }),
    ).rejects.toMatchObject({
      code: 'B300_OPENING_BALANCE_DRIFT',
    });
  });

  it('prevents PACKAGED_RETAIL_UNIT CoA bypass via VEGETATIVE_PLANTS_OR_SEEDS, handles null releaseProductClass overview, and previews multi-unit THC', async () => {
    const h = createInMemoryComplianceHarness();
    const qap = makeSession({ role: UserRole.CANNABIS_QAP_COMPLIANCE });

    const pkgFlower = h.addLot({
      lotBarcode: 'LOT-PKG-FLW',
      lotStage: CannabisLotStage.PACKAGED_RETAIL_UNIT,
      trackingUnit: CannabisTrackingUnit.DISCRETE_UNITS,
      discreteUnits: 10,
      netMassTenthGrams: 350n,
      flowerMassTenthGrams: 350n,
      releaseProductClass: null,
    });
    h.addEvent({
      cannabisLotId: pkgFlower.id,
      eventType: CanonicalCannabisEventType.PRODUCTION_OUTPUT_YIELD,
      ctlsReportingCategory: 'PACKAGED_DRIED_AND_FRESH',
      netMassTenthGrams: 350n,
      flowerMassTenthGrams: 350n,
      discreteUnits: 10,
      occurredAt: new Date('2026-10-10T10:00:00.000Z'),
    });

    const pkgExtractMulti = h.addLot({
      lotBarcode: 'LOT-PKG-EXT-MULTI',
      lotStage: CannabisLotStage.PACKAGED_RETAIL_UNIT,
      trackingUnit: CannabisTrackingUnit.DISCRETE_UNITS,
      discreteUnits: 10,
      netMassTenthGrams: 100n,
      totalThcMg: 5000n, // 500 mg per jar (<= 1,000 mg s. 101.3)
      releaseProductClass: 'CANNABIS_EXTRACT',
    });
    h.addEvent({
      cannabisLotId: pkgExtractMulti.id,
      eventType: CanonicalCannabisEventType.PRODUCTION_OUTPUT_YIELD,
      ctlsReportingCategory: 'PACKAGED_EXTRACTS_AND_OTHER',
      netMassTenthGrams: 100n,
      totalThcMg: 5000n,
      discreteUnits: 10,
      occurredAt: new Date('2026-10-10T10:00:00.000Z'),
    });

    // Overview succeeds without crashing on null releaseProductClass, and previews ceil(5000/10)=500mg
    const overview = await h.useCase.getComplianceLotsOverview(qap);
    const flwView = overview.lots.find((l) => l.id === pkgFlower.id)!;
    expect(flwView.releaseChecklist.allowed).toBe(false);
    expect(flwView.releaseChecklist.productClassRequired).toBe(true);
    expect(flwView.releaseChecklist.blockingCodes).toContain(
      'PRODUCT_CLASS_REQUIRED',
    );

    const extView = overview.lots.find((l) => l.id === pkgExtractMulti.id)!;
    expect(extView.releaseChecklist.containerTotalThcMg).toBe('500');
    expect(extView.releaseChecklist.containerThcPreviewBasis).toBe(
      'CEIL_PER_UNIT_ESTIMATE',
    );

    // Witness bypass check: PACKAGED_DRIED_AND_FRESH attempting VEGETATIVE_PLANTS_OR_SEEDS -> 422 PRODUCT_CLASS_MISMATCH
    await expect(
      h.useCase.updateRegulatoryMetadata(qap, {
        idempotencyKey: randomUUID(),
        lotId: pkgFlower.id,
        expectedVersion: 1,
        releaseProductClass: 'VEGETATIVE_PLANTS_OR_SEEDS',
      }),
    ).rejects.toMatchObject({ code: 'PRODUCT_CLASS_MISMATCH', status: 422 });

    await expect(
      h.useCase.releaseLot(qap, {
        idempotencyKey: randomUUID(),
        lotId: pkgFlower.id,
        expectedVersion: 1,
        productClass: 'VEGETATIVE_PLANTS_OR_SEEDS',
      }),
    ).rejects.toMatchObject({ code: 'PRODUCT_CLASS_MISMATCH', status: 422 });

    // PACKAGED_DRIED_AND_FRESH attempting CANNABIS_EXTRACT -> 422 PRODUCT_CLASS_MISMATCH
    await expect(
      h.useCase.updateRegulatoryMetadata(qap, {
        idempotencyKey: randomUUID(),
        lotId: pkgFlower.id,
        expectedVersion: 1,
        releaseProductClass: 'CANNABIS_EXTRACT',
      }),
    ).rejects.toMatchObject({ code: 'PRODUCT_CLASS_MISMATCH', status: 422 });

    // Zero-event, zero-balance PACKAGED_RETAIL_UNIT forbids VEGETATIVE_PLANTS_OR_SEEDS,
    // exposes isCtlsCategoryEventEstablished=false, and permits all 5 finished/consumer classes
    const zeroEventPkg = h.addLot({
      lotBarcode: 'LOT-PKG-ZERO',
      lotStage: CannabisLotStage.PACKAGED_RETAIL_UNIT,
    });
    const zeroOverview = await h.useCase.getComplianceLotsOverview(qap);
    const zeroView = zeroOverview.lots.find((l) => l.id === zeroEventPkg.id)!;
    expect(zeroView.isCtlsCategoryEventEstablished).toBe(false);

    await expect(
      h.useCase.updateRegulatoryMetadata(qap, {
        idempotencyKey: randomUUID(),
        lotId: zeroEventPkg.id,
        expectedVersion: 1,
        releaseProductClass: 'VEGETATIVE_PLANTS_OR_SEEDS',
      }),
    ).rejects.toMatchObject({ code: 'PRODUCT_CLASS_MISMATCH', status: 422 });

    const cbdExtractPreClass = await h.useCase.updateRegulatoryMetadata(qap, {
      idempotencyKey: randomUUID(),
      lotId: zeroEventPkg.id,
      expectedVersion: 1,
      releaseProductClass: 'CANNABIS_EXTRACT',
    });
    expect(cbdExtractPreClass.lot.releaseProductClass).toBe('CANNABIS_EXTRACT');

    const topicalPreClass = await h.useCase.updateRegulatoryMetadata(qap, {
      idempotencyKey: randomUUID(),
      lotId: zeroEventPkg.id,
      expectedVersion: cbdExtractPreClass.lot.version,
      releaseProductClass: 'CANNABIS_TOPICAL',
    });
    expect(topicalPreClass.lot.releaseProductClass).toBe('CANNABIS_TOPICAL');

    const ediblePreClass = await h.useCase.updateRegulatoryMetadata(qap, {
      idempotencyKey: randomUUID(),
      lotId: zeroEventPkg.id,
      expectedVersion: topicalPreClass.lot.version,
      releaseProductClass: 'EDIBLE_CANNABIS',
    });
    expect(ediblePreClass.lot.releaseProductClass).toBe('EDIBLE_CANNABIS');

    const zeroUpload = await h.useCase.uploadComplianceDocument(qap, {
      documentType: 'coa',
      bytes: new TextEncoder().encode('%PDF-1.4 zero-balance cbd topical coa'),
      contentType: 'application/pdf',
    });
    const zeroPcpUpload = await h.useCase.uploadComplianceDocument(qap, {
      documentType: 'pcp',
      bytes: new TextEncoder().encode('%PDF-1.4 zero-balance pcp'),
      contentType: 'application/pdf',
    });
    const zeroMetaKey = randomUUID();
    const zeroMeta = await h.useCase.updateRegulatoryMetadata(qap, {
      idempotencyKey: zeroMetaKey,
      lotId: zeroEventPkg.id,
      expectedVersion: ediblePreClass.lot.version,
      nncpNoticeId: 'NNCP-ZERO-01',
      nncpSubmittedAt: '2026-07-01T00:00:00.000Z',
      pcpDocumentStorageKey: zeroUpload.storageKey === '' ? null : zeroPcpUpload.storageKey,
      pcpSha256Hash: zeroPcpUpload.sha256Hash,
    });
    // Reusing the same Idempotency-Key with an omitted vs explicit null field must fail closed with 409 IDEMPOTENCY_KEY_REUSED
    await expect(
      h.useCase.updateRegulatoryMetadata(qap, {
        idempotencyKey: zeroMetaKey,
        lotId: zeroEventPkg.id,
        expectedVersion: ediblePreClass.lot.version,
        nncpNoticeId: 'NNCP-ZERO-01',
        nncpSubmittedAt: '2026-07-01T00:00:00.000Z',
        pcpDocumentStorageKey: zeroPcpUpload.storageKey,
        pcpSha256Hash: zeroPcpUpload.sha256Hash,
        releaseProductClass: null, // explicitly clearing vs omitted above
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', status: 409 });

    const zeroCoa = await h.useCase.recordLabCoa(qap, {
      idempotencyKey: randomUUID(),
      lotId: zeroEventPkg.id,
      coaStorageKey: zeroUpload.storageKey,
      coaCertificateNumber: 'COA-ZERO-01',
      labName: 'High North Labs',
      testedAt: '2026-10-15T12:00:00.000Z',
      microbialPass: true,
    });
    // Zero-event, zero-balance PACKAGED_RETAIL_UNIT lot can be QAP-released as EDIBLE_CANNABIS (or CANNABIS_EXTRACT / CANNABIS_TOPICAL)
    const zeroReleased = await h.useCase.releaseLot(qap, {
      idempotencyKey: randomUUID(),
      lotId: zeroEventPkg.id,
      expectedVersion: zeroCoa.lot.version,
      productClass: 'EDIBLE_CANNABIS',
    });
    expect(zeroReleased.lot.releaseProductClass).toBe('EDIBLE_CANNABIS');
    expect(zeroMeta.lot.nncpNoticeId).toBe('NNCP-ZERO-01');

    // Valid DRIED_CANNABIS persists releaseProductClass onto CannabisLot upon releaseLot (s. 244 exempt from NNCP/PCP)
    const upload = await h.useCase.uploadComplianceDocument(qap, {
      documentType: 'coa',
      bytes: new TextEncoder().encode('%PDF-1.4 flower coa'),
      contentType: 'application/pdf',
    });
    const rec = await h.useCase.recordLabCoa(qap, {
      idempotencyKey: randomUUID(),
      lotId: pkgFlower.id,
      coaStorageKey: upload.storageKey,
      coaSha256Hash: upload.sha256Hash,
      coaCertificateNumber: 'COA-FLW-001',
      labName: 'High North Labs',
      testedAt: '2026-10-15T12:00:00.000Z',
      thcPctBps: 2450,
      microbialPass: true,
      heavyMetalsPass: true,
      pesticidesPass: true,
    });
    const released = await h.useCase.releaseLot(qap, {
      idempotencyKey: randomUUID(),
      lotId: pkgFlower.id,
      expectedVersion: rec.lot.version,
      productClass: 'DRIED_CANNABIS',
    });
    expect(released.lot.releaseProductClass).toBe('DRIED_CANNABIS');
    expect(released.lot.qapReleasedAt).not.toBeNull();
  });

  it('enforces post-release CoA/metadata immutability, post-release failure auto-revocation, remediation, and HLVd pathogen quarantine guard', async () => {
    const h = createInMemoryComplianceHarness({
      now: new Date('2026-11-15T12:00:00.000Z'),
    });
    const qap = makeSession({ role: UserRole.CANNABIS_QAP_COMPLIANCE });
    const cfo = makeSession({
      userId: CFO_USER,
      role: UserRole.ARCHITECT_CFO,
    });

    const extractLot = h.addLot({
      lotBarcode: 'LOT-EXT-GATE',
      lotStage: CannabisLotStage.LIVE_ROSIN_EXTRACT,
      netMassTenthGrams: 500n,
      totalThcMg: 950n, // <= 1,000 mg
    });

    const coaUpload = await h.useCase.uploadComplianceDocument(qap, {
      documentType: 'coa',
      bytes: new TextEncoder().encode('%PDF-1.4 rosin coa'),
      contentType: 'application/pdf',
    });
    const pcpUpload = await h.useCase.uploadComplianceDocument(qap, {
      documentType: 'pcp',
      bytes: new TextEncoder().encode('%PDF-1.4 pcp doc'),
      contentType: 'application/pdf',
    });

    // Unpaired pcpSha256Hash or nncpSubmittedAt fails deterministically with 400 INVALID_COMPLIANCE_INPUT
    await expect(
      h.useCase.updateRegulatoryMetadata(qap, {
        idempotencyKey: randomUUID(),
        lotId: extractLot.id,
        expectedVersion: 1,
        nncpSubmittedAt: '2026-09-01T00:00:00.000Z',
        nncpNoticeId: null,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_COMPLIANCE_INPUT', status: 400 });

    // Record NNCP at 59 days ago -> blocked by 60-day NNCP gate
    const meta1 = await h.useCase.updateRegulatoryMetadata(qap, {
      idempotencyKey: randomUUID(),
      lotId: extractLot.id,
      expectedVersion: 1,
      nncpNoticeId: 'NNCP-2026-0099',
      nncpSubmittedAt: '2026-09-17T12:00:00.000Z', // 59 days before Nov 15
      pcpDocumentStorageKey: pcpUpload.storageKey,
      pcpSha256Hash: pcpUpload.sha256Hash,
    });

    const coa1 = await h.useCase.recordLabCoa(qap, {
      idempotencyKey: randomUUID(),
      lotId: extractLot.id,
      coaStorageKey: coaUpload.storageKey,
      coaSha256Hash: coaUpload.sha256Hash,
      coaCertificateNumber: 'COA-EXT-01',
      labName: 'High North Labs',
      testedAt: '2026-10-10T12:00:00.000Z',
      thcPctBps: 7600,
      microbialPass: true,
    });

    await expect(
      h.useCase.releaseLot(qap, {
        idempotencyKey: randomUUID(),
        lotId: extractLot.id,
        expectedVersion: coa1.lot.version,
      }),
    ).rejects.toMatchObject({ code: 'PRODUCT_NNCP_REQUIRED', status: 422 });

    // Advance clock 2 days (61 days elapsed) -> QAP releases successfully
    h.setNow(new Date('2026-11-17T12:00:00.000Z'));
    const released = await h.useCase.releaseLot(qap, {
      idempotencyKey: randomUUID(),
      lotId: extractLot.id,
      expectedVersion: coa1.lot.version,
    });
    expect(released.lot.qapReleasedAt).not.toBeNull();

    // Post-release metadata edit blocked (409 LOT_ALREADY_RELEASED)
    await expect(
      h.useCase.updateRegulatoryMetadata(cfo, {
        idempotencyKey: randomUUID(),
        lotId: extractLot.id,
        expectedVersion: released.lot.version,
        nncpNoticeId: 'TAMPERED',
      }),
    ).rejects.toMatchObject({ code: 'LOT_ALREADY_RELEASED', status: 409 });

    // Post-release non-failing CoA (microbialPass: null OR passing replacement by CFO) -> 409 LOT_ALREADY_RELEASED
    await expect(
      h.useCase.recordLabCoa(cfo, {
        idempotencyKey: randomUUID(),
        lotId: extractLot.id,
        coaStorageKey: coaUpload.storageKey,
        coaCertificateNumber: 'COA-EXT-SWAP',
        labName: 'Other Lab',
        testedAt: '2026-11-18T12:00:00.000Z',
        microbialPass: true,
      }),
    ).rejects.toMatchObject({ code: 'LOT_ALREADY_RELEASED', status: 409 });

    await expect(
      h.useCase.recordLabCoa(qap, {
        idempotencyKey: randomUUID(),
        lotId: extractLot.id,
        coaStorageKey: coaUpload.storageKey,
        coaCertificateNumber: 'COA-EXT-INCOMPLETE',
        labName: 'High North Labs',
        testedAt: '2026-11-18T12:00:00.000Z',
        microbialPass: null,
      }),
    ).rejects.toMatchObject({ code: 'LOT_ALREADY_RELEASED', status: 409 });

    // Backdated failing CoA (< active testedAt) -> 409 BACKDATED_COA_ON_RELEASED_LOT
    await expect(
      h.useCase.recordLabCoa(qap, {
        idempotencyKey: randomUUID(),
        lotId: extractLot.id,
        coaStorageKey: coaUpload.storageKey,
        coaCertificateNumber: 'COA-EXT-OLD-FAIL',
        labName: 'High North Labs',
        testedAt: '2026-10-01T12:00:00.000Z',
        microbialPass: false,
      }),
    ).rejects.toMatchObject({
      code: 'BACKDATED_COA_ON_RELEASED_LOT',
      status: 409,
    });

    // Post-release failing CoA (>= active testedAt) revokes qapReleasedAt and sets complianceHold = true
    const failedUpload = await h.useCase.uploadComplianceDocument(qap, {
      documentType: 'coa',
      bytes: new TextEncoder().encode('%PDF-1.4 failed retest'),
      contentType: 'application/pdf',
    });
    const failedCoa = await h.useCase.recordLabCoa(qap, {
      idempotencyKey: randomUUID(),
      lotId: extractLot.id,
      coaStorageKey: failedUpload.storageKey,
      coaCertificateNumber: 'COA-EXT-FAIL-02',
      labName: 'High North Labs',
      testedAt: '2026-11-18T12:00:00.000Z',
      microbialPass: false,
    });
    expect(failedCoa.qapReleaseRevoked).toBe(true);
    expect(failedCoa.holdTriggeredByFailedPanel).toBe(true);
    expect(failedCoa.lot.complianceHold).toBe(true);
    expect(failedCoa.lot.qapReleasedAt).toBeNull();
    expect(failedCoa.lot.labCoaStorageKey).toBe(failedUpload.storageKey);

    // Cannot lift complianceHold while latest CoA is failing
    await expect(
      h.useCase.setComplianceHold(qap, {
        idempotencyKey: randomUUID(),
        lotId: extractLot.id,
        expectedVersion: failedCoa.lot.version,
        complianceHold: false,
        reasonNote: 'Premature hold clear attempt',
      }),
    ).rejects.toMatchObject({ code: 'LAB_COA_PANEL_FAILED', status: 422 });

    // Passing remediation CoA allows clearing hold and re-releasing
    const passCoa = await h.useCase.recordLabCoa(qap, {
      idempotencyKey: randomUUID(),
      lotId: extractLot.id,
      coaStorageKey: coaUpload.storageKey,
      coaCertificateNumber: 'COA-EXT-REMED-03',
      labName: 'High North Labs',
      testedAt: '2026-11-19T12:00:00.000Z',
      microbialPass: true,
      heavyMetalsPass: true,
      pesticidesPass: true,
    });
    // Backdated CoA on unreleased lot does NOT overwrite labCoaStorageKey!
    const backdatedUnreleased = await h.useCase.recordLabCoa(qap, {
      idempotencyKey: randomUUID(),
      lotId: extractLot.id,
      coaStorageKey: failedUpload.storageKey,
      coaCertificateNumber: 'COA-EXT-BACKDATED',
      labName: 'High North Labs',
      testedAt: '2026-10-02T12:00:00.000Z',
      microbialPass: true,
    });
    expect(backdatedUnreleased.lot.labCoaStorageKey).toBe(coaUpload.storageKey);

    const cleared = await h.useCase.setComplianceHold(qap, {
      idempotencyKey: randomUUID(),
      lotId: extractLot.id,
      expectedVersion: backdatedUnreleased.lot.version,
      complianceHold: false,
      reasonNote: 'Remediation CoA passed all panels.',
    });
    const reReleased = await h.useCase.releaseLot(qap, {
      idempotencyKey: randomUUID(),
      lotId: extractLot.id,
      expectedVersion: cleared.lot.version,
    });
    expect(reReleased.lot.qapReleasedAt).not.toBeNull();

    // Auto-clear pcpSha256Hash when pcpDocumentStorageKey is cleared to null after QAP recall
    const recalled = await h.useCase.setComplianceHold(qap, {
      idempotencyKey: randomUUID(),
      lotId: extractLot.id,
      expectedVersion: reReleased.lot.version,
      complianceHold: true,
      reasonNote: 'QAP recall for PCP update.',
    });
    expect(recalled.wasPostReleaseRecall).toBe(true);
    const clearedPcp = await h.useCase.updateRegulatoryMetadata(qap, {
      idempotencyKey: randomUUID(),
      lotId: extractLot.id,
      expectedVersion: recalled.lot.version,
      pcpDocumentStorageKey: null,
    });
    expect(clearedPcp.lot.pcpDocumentStorageKey).toBeNull();
    expect(clearedPcp.lot.pcpSha256Hash).toBeNull();

    // HLVd QUARANTINED_POSITIVE mother plant guard
    const hlvdMother = h.addLot({
      lotBarcode: 'LOT-MOTHER-HLVD',
      lotStage: CannabisLotStage.MOTHER_PLANT,
      pathogenStatus: CannabisPathogenStatus.QUARANTINED_POSITIVE,
      complianceHold: true,
    });
    const overview = await h.useCase.getComplianceLotsOverview(qap);
    const motherSummary = overview.lots.find((l) => l.id === hlvdMother.id)!;
    expect(motherSummary.releaseChecklist.allowed).toBe(false);
    expect(motherSummary.releaseChecklist.blockingCodes).toContain(
      'MOTHER_PATHOGEN_QUARANTINED',
    );

    await expect(
      h.useCase.setComplianceHold(qap, {
        idempotencyKey: randomUUID(),
        lotId: hlvdMother.id,
        expectedVersion: 1,
        complianceHold: false,
        reasonNote: 'Attempt to clear HLVd quarantine hold via FR-CAN-04',
      }),
    ).rejects.toMatchObject({
      code: 'MOTHER_PATHOGEN_QUARANTINED',
      status: 422,
    });

    await expect(
      h.useCase.releaseLot(qap, {
        idempotencyKey: randomUUID(),
        lotId: hlvdMother.id,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({
      code: 'MOTHER_PATHOGEN_QUARANTINED',
      status: 422,
    });

    expect(meta1.lot.id).toBe(extractLot.id);
    expect(passCoa.lot.id).toBe(extractLot.id);
  });

  it('enforces lot-scoped presigned URLs (<= 900s), RBAC matrix, idempotency replay/reuse, and production composition root smoke', async () => {
    const h = createInMemoryComplianceHarness();
    const qap = makeSession({ role: UserRole.CANNABIS_QAP_COMPLIANCE });
    const qapAal1 = makeSession({
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
      aal: 'aal1',
    });
    const cfo = makeSession({
      userId: CFO_USER,
      role: UserRole.ARCHITECT_CFO,
    });
    const hunter = makeSession({
      userId: HUNTER_USER,
      role: UserRole.HUNTER_MECHANIC,
    });
    const tech = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
    });
    const salvageCfo = makeSession({
      userId: CFO_USER,
      organizationId: ORG_SALVAGE,
      organizationType: OrganizationType.SALVAGE_AND_EXPORT,
      role: UserRole.ARCHITECT_CFO,
    });

    const lotA = h.addLot({
      lotBarcode: 'LOT-SCOPE-A',
      lotStage: CannabisLotStage.DRIED_FLOWER,
    });
    const lotB = h.addLot({
      lotBarcode: 'LOT-SCOPE-B',
      lotStage: CannabisLotStage.DRIED_FLOWER,
    });

    const upB = await h.useCase.uploadComplianceDocument(cfo, {
      documentType: 'coa',
      bytes: new TextEncoder().encode('%PDF-1.4 lot B coa'),
      contentType: 'application/pdf',
    });
    const recB = await h.useCase.recordLabCoa(cfo, {
      idempotencyKey: randomUUID(),
      lotId: lotB.id,
      coaStorageKey: upB.storageKey,
      coaCertificateNumber: 'COA-B-1',
      labName: 'Lab B',
      testedAt: '2026-10-15T12:00:00.000Z',
      microbialPass: true,
    });

    // Cross-lot coaRecordId on same org -> 404 EVIDENCE_DOCUMENT_NOT_FOUND
    await expect(
      h.useCase.createEvidencePresignedUrl(qap, {
        lotId: lotA.id,
        documentType: 'coa',
        coaRecordId: recB.coaRecord.id,
        ttlSeconds: 900,
      }),
    ).rejects.toMatchObject({
      code: 'EVIDENCE_DOCUMENT_NOT_FOUND',
      status: 404,
    });

    // TTL > 900 rejected
    await expect(
      h.useCase.createEvidencePresignedUrl(qap, {
        lotId: lotB.id,
        documentType: 'coa',
        ttlSeconds: 901,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_COMPLIANCE_INPUT',
      status: 400,
    });

    const presigned = await h.useCase.createEvidencePresignedUrl(qap, {
      lotId: lotB.id,
      documentType: 'coa',
      coaRecordId: recB.coaRecord.id,
      ttlSeconds: 600,
    });
    expect(presigned.expiresInSeconds).toBe(600);
    expect(presigned.presignedUrl).toContain(upB.storageKey);

    // RBAC matrix checks
    // 1. ARCHITECT_CFO denied releaseLot & setComplianceHold (QAP separation of duties)
    await expect(
      h.useCase.releaseLot(cfo, {
        idempotencyKey: randomUUID(),
        lotId: lotB.id,
        expectedVersion: recB.lot.version,
      }),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });

    await expect(
      h.useCase.setComplianceHold(cfo, {
        idempotencyKey: randomUUID(),
        lotId: lotB.id,
        expectedVersion: recB.lot.version,
        complianceHold: true,
        reasonNote: 'CFO cannot hold',
      }),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });

    // 2. aal1 denied export & release
    await expect(
      h.service.exportCtlsMonthlyReport(qapAal1, {
        idempotencyKey: randomUUID(),
        reportingPeriod: '2026-10',
        format: 'json',
        reportedClosingByClass: buildAllZeroCtlsReportedClosing(),
      }),
    ).rejects.toMatchObject({ code: 'MFA_AAL2_REQUIRED', status: 403 });

    // 3. HUNTER_MECHANIC gets redacted summary only on CTLS preview, denied CoA overview
    const hunterSummary = await h.service.getMonthlyPreview(hunter, {
      reportingPeriod: '2026-10',
    });
    expect(hunterSummary.accessMode).toBe('SUMMARY_ONLY');
    expect(hunterSummary.healthCanadaLicenseNumber).toBeNull();
    expect(hunterSummary.liveLotBalances).toBeNull();

    await expect(
      h.useCase.getComplianceLotsOverview(hunter),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });

    // 4. NURSERY_CULTIVATION_TECH and salvage org denied all FR-CAN-04 routes
    await expect(
      h.service.getMonthlyPreview(tech, { reportingPeriod: '2026-10' }),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });

    await expect(
      h.service.getMonthlyPreview(salvageCfo, { reportingPeriod: '2026-10' }),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });

    // Route handler integration checks (idempotent replay & 409 reuse)
    const ctlsKey = randomUUID();
    const res1 = await handleCannabisCtlsPost(
      new Request('https://erp.local/api/cannabis/compliance/ctls', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': ctlsKey,
        },
        body: JSON.stringify({
          action: 'export-ctls',
          idempotencyKey: ctlsKey,
          reportingPeriod: '2026-10',
          format: 'csv',
          reportedClosingByClass: buildAllZeroCtlsReportedClosing(),
        }),
      }),
      { resolveSession: async () => cfo, service: h.service },
    );
    expect(res1.status).toBe(200);
    expect(res1.headers.get('content-type')).toContain('text/csv');
    expect(res1.headers.get('x-filing-replayed')).toBe('false');

    const resReplay = await handleCannabisCtlsPost(
      new Request('https://erp.local/api/cannabis/compliance/ctls', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': ctlsKey,
        },
        body: JSON.stringify({
          action: 'export-ctls',
          idempotencyKey: ctlsKey,
          reportingPeriod: '2026-10',
          format: 'csv',
          reportedClosingByClass: buildAllZeroCtlsReportedClosing(),
        }),
      }),
      { resolveSession: async () => cfo, service: h.service },
    );
    expect(resReplay.status).toBe(200);
    expect(resReplay.headers.get('x-filing-replayed')).toBe('true');

    const resReused = await handleCannabisCtlsPost(
      new Request('https://erp.local/api/cannabis/compliance/ctls', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': ctlsKey,
        },
        body: JSON.stringify({
          action: 'export-ctls',
          idempotencyKey: ctlsKey,
          reportingPeriod: '2026-11',
          format: 'csv',
          reportedClosingByClass: buildAllZeroCtlsReportedClosing(),
        }),
      }),
      { resolveSession: async () => cfo, service: h.service },
    );
    expect(resReused.status).toBe(409);

    // CoA route handlers GET/POST/PATCH smoke
    const coaGetRes = await handleCannabisCoaGet(
      new Request('https://erp.local/api/cannabis/compliance/coa?view=overview'),
      { resolveSession: async () => qap, useCase: h.useCase },
    );
    expect(coaGetRes.status).toBe(200);

    const ctlsGetBad = await handleCannabisCtlsGet(
      new Request('https://erp.local/api/cannabis/compliance/ctls?bad=1'),
      { resolveSession: async () => qap, service: h.service },
    );
    expect(ctlsGetBad.status).toBe(400);

    const releasePatch = await handleCannabisCoaPatch(
      new Request('https://erp.local/api/cannabis/compliance/coa', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': randomUUID(),
        },
        body: JSON.stringify({
          action: 'release-lot',
          lotId: lotB.id,
          expectedVersion: recB.lot.version,
        }),
      }),
      { resolveSession: async () => qap, useCase: h.useCase },
    );
    expect(releasePatch.status).toBe(200);

    const formData = new FormData();
    formData.append('documentType', 'pcp');
    formData.append(
      'file',
      new File([new TextEncoder().encode('%PDF-1.4 pcp')], 'pcp.pdf', {
        type: 'application/pdf',
      }),
    );
    const uploadPost = await handleCannabisCoaPost(
      new Request('https://erp.local/api/cannabis/compliance/coa', {
        method: 'POST',
        headers: { 'Idempotency-Key': randomUUID() },
        body: formData,
      }),
      { resolveSession: async () => qap, useCase: h.useCase },
    );
    expect(uploadPost.status).toBe(201);

    // Production composition root smoke test
    expect(
      createCtlsAndB300Service({ prisma: {} as never }),
    ).toBeInstanceOf(CtlsAndB300Service);
    expect(
      createLabCoaAndReleaseUseCase({ prisma: {} as never }),
    ).toBeInstanceOf(LabCoaAndReleaseUseCase);
  });
});
