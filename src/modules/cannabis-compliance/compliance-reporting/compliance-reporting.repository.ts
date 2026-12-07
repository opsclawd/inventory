import { createHash } from 'node:crypto';
import type {
  CannabisDestructionStream,
  CannabisLotStage,
  CannabisPathogenStatus,
  CannabisTrackingUnit,
  CanonicalCannabisEventType,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import type { CannabisReleaseProductClass, CtlsReportingClass } from '@/core/domain/cannabis';
import type { IStoragePort } from '@/core/ports/storage.port';
import {
  type TenantExecutionContext,
  withTenantTransaction,
} from '@/infrastructure/db/tenant-transaction';
import { translateTenantContextError } from '@/modules/shared-ops/auth';
import {
  createLazyStorageService,
  createPrismaStorageSecurityRepository,
} from '@/modules/shared-ops/storage';
import {
  type ComplianceCanonicalEventRecord,
  type ComplianceLotRecord,
  ComplianceReportingError,
  type ComplianceReportingRepository,
  type ComplianceReportingTx,
  type LabCoaRecordEntity,
  type OrganizationComplianceRecord,
  parseIssue25ReceiptNextState,
  type StoredIssue25CommandReceipt,
} from './compliance-reporting.contracts';
import { CtlsAndB300Service } from './ctls-and-b300.service';
import { LabCoaAndReleaseUseCase } from './lab-coa-and-release.use-case';

function exportAdvisoryLockKeys(
  organizationId: string,
  reportKind: 'CTLS' | 'B300',
): [number, number] {
  const digest = createHash('sha256')
    .update(`ISSUE25_EXPORT:${organizationId.toLowerCase()}:${reportKind}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

async function resolveRuntimePrisma(
  explicitPrisma?: PrismaClient,
): Promise<PrismaClient> {
  if (explicitPrisma) {
    return explicitPrisma;
  }
  const mod = await import('@/infrastructure/db/prisma');
  return mod.prisma;
}

function getErrorHaystack(error: unknown): {
  readonly code: string;
  readonly message: string;
  readonly metaTarget: string;
} {
  if (!error || typeof error !== 'object') {
    return { code: '', message: '', metaTarget: '' };
  }
  const obj = error as {
    code?: unknown;
    message?: unknown;
    meta?: unknown;
  };
  return {
    code: typeof obj.code === 'string' ? obj.code : '',
    message: typeof obj.message === 'string' ? obj.message : '',
    metaTarget:
      obj.meta && typeof obj.meta === 'object' ? JSON.stringify(obj.meta) : '',
  };
}

function isUniqueConstraintError(
  error: unknown,
  tokens: readonly string[],
): boolean {
  const { code, message, metaTarget } = getErrorHaystack(error);
  if (
    code !== 'P2002' &&
    code !== '23505' &&
    !message.includes('23505') &&
    !message.toLowerCase().includes('unique constraint')
  ) {
    return false;
  }
  const haystack = `${metaTarget} ${message}`.toLowerCase();
  return tokens.some((t) => haystack.includes(t.toLowerCase()));
}

function translateComplianceDbError(error: unknown): never {
  const { message } = getErrorHaystack(error);
  const lower = message.toLowerCase();

  if (lower.includes('cannabis_lot_qap_release_and_pcp_check')) {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'CannabisLot QAP release / NNCP / PCP / vegetative-stage database CHECK invariant violated.',
    );
  }
  if (lower.includes('cannabis_lab_coa_bps_and_key_check')) {
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'LabCoaRecord basis points or evidence key database CHECK invariant violated.',
    );
  }
  throw error;
}

const LOT_INCLUDE = {
  strain: { select: { name: true } },
} as const;

type PrismaLotRow = Prisma.CannabisLotGetPayload<{
  include: typeof LOT_INCLUDE;
}>;

function mapLotRow(row: PrismaLotRow): ComplianceLotRecord {
  return {
    id: row.id.toLowerCase(),
    organizationId: row.organizationId.toLowerCase(),
    lotBarcode: row.lotBarcode,
    strainId: row.strainId.toLowerCase(),
    strainName: row.strain.name,
    lotStage: row.lotStage,
    pathogenStatus: row.pathogenStatus,
    trackingUnit: row.trackingUnit,
    discreteUnits: row.discreteUnits,
    netMassTenthGrams: row.netMassTenthGrams,
    flowerMassTenthGrams: row.flowerMassTenthGrams,
    nonFlowerMassTenthGrams: row.nonFlowerMassTenthGrams,
    totalThcMg: row.totalThcMg,
    isGrownOnSite: row.isGrownOnSite,
    roomCode: row.roomCode,
    complianceHold: row.complianceHold,
    labCoaStorageKey: row.labCoaStorageKey,
    nncpNoticeId: row.nncpNoticeId,
    nncpSubmittedAt: row.nncpSubmittedAt,
    pcpDocumentStorageKey: row.pcpDocumentStorageKey,
    pcpSha256Hash: row.pcpSha256Hash,
    releaseProductClass:
      (row.releaseProductClass as CannabisReleaseProductClass | null) ?? null,
    qapReleasedAt: row.qapReleasedAt,
    qapReleasedByUserId: row.qapReleasedByUserId
      ? row.qapReleasedByUserId.toLowerCase()
      : null,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

interface RawLockedLotRow {
  id: string;
  organizationId: string;
  lotBarcode: string;
  strainId: string;
  strainName: string;
  lotStage: CannabisLotStage;
  pathogenStatus: CannabisPathogenStatus;
  trackingUnit: CannabisTrackingUnit;
  discreteUnits: number;
  netMassTenthGrams: bigint;
  flowerMassTenthGrams: bigint;
  nonFlowerMassTenthGrams: bigint;
  totalThcMg: bigint | null;
  isGrownOnSite: boolean;
  roomCode: string | null;
  complianceHold: boolean;
  labCoaStorageKey: string | null;
  nncpNoticeId: string | null;
  nncpSubmittedAt: Date | null;
  pcpDocumentStorageKey: string | null;
  pcpSha256Hash: string | null;
  releaseProductClass: string | null;
  qapReleasedAt: Date | null;
  qapReleasedByUserId: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

function mapLockedLotRow(row: RawLockedLotRow): ComplianceLotRecord {
  return {
    id: row.id.toLowerCase(),
    organizationId: row.organizationId.toLowerCase(),
    lotBarcode: row.lotBarcode,
    strainId: row.strainId.toLowerCase(),
    strainName: row.strainName,
    lotStage: row.lotStage,
    pathogenStatus: row.pathogenStatus,
    trackingUnit: row.trackingUnit,
    discreteUnits: Number(row.discreteUnits),
    netMassTenthGrams: BigInt(row.netMassTenthGrams),
    flowerMassTenthGrams: BigInt(row.flowerMassTenthGrams),
    nonFlowerMassTenthGrams: BigInt(row.nonFlowerMassTenthGrams),
    totalThcMg: row.totalThcMg !== null ? BigInt(row.totalThcMg) : null,
    isGrownOnSite: Boolean(row.isGrownOnSite),
    roomCode: row.roomCode,
    complianceHold: Boolean(row.complianceHold),
    labCoaStorageKey: row.labCoaStorageKey,
    nncpNoticeId: row.nncpNoticeId,
    nncpSubmittedAt: row.nncpSubmittedAt,
    pcpDocumentStorageKey: row.pcpDocumentStorageKey,
    pcpSha256Hash: row.pcpSha256Hash,
    releaseProductClass:
      (row.releaseProductClass as CannabisReleaseProductClass | null) ?? null,
    qapReleasedAt: row.qapReleasedAt,
    qapReleasedByUserId: row.qapReleasedByUserId
      ? row.qapReleasedByUserId.toLowerCase()
      : null,
    version: Number(row.version),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapLabCoaRow(
  row: Prisma.LabCoaRecordGetPayload<Record<string, never>>,
): LabCoaRecordEntity {
  return {
    id: row.id.toLowerCase(),
    organizationId: row.organizationId.toLowerCase(),
    cannabisLotId: row.cannabisLotId.toLowerCase(),
    coaStorageKey: row.coaStorageKey,
    coaSha256Hash: row.coaSha256Hash,
    coaCertificateNumber: row.coaCertificateNumber,
    labName: row.labName,
    thcPctBps: row.thcPctBps,
    terpenePctBps: row.terpenePctBps,
    moisturePctBps: row.moisturePctBps,
    microbialPass: row.microbialPass,
    heavyMetalsPass: row.heavyMetalsPass,
    pesticidesPass: row.pesticidesPass,
    testedAt: row.testedAt,
    recordedByUserId: row.recordedByUserId.toLowerCase(),
    createdAt: row.createdAt,
  };
}

function mapCanonicalEventRow(row: {
  id: string;
  organizationId: string;
  cannabisLotId: string;
  eventType: CanonicalCannabisEventType;
  ctlsReportingCategory: string;
  netMassTenthGrams: bigint;
  flowerMassTenthGrams: bigint;
  nonFlowerMassTenthGrams: bigint;
  discreteUnits: number;
  totalThcMg: bigint | null;
  destructionLogId: string | null;
  destructionLog: { destructionStream: CannabisDestructionStream } | null;
  occurredAt: Date;
}): ComplianceCanonicalEventRecord {
  return {
    id: row.id.toLowerCase(),
    organizationId: row.organizationId.toLowerCase(),
    cannabisLotId: row.cannabisLotId.toLowerCase(),
    eventType: row.eventType,
    ctlsReportingCategory: row.ctlsReportingCategory as CtlsReportingClass,
    netMassTenthGrams: row.netMassTenthGrams,
    flowerMassTenthGrams: row.flowerMassTenthGrams,
    nonFlowerMassTenthGrams: row.nonFlowerMassTenthGrams,
    discreteUnits: row.discreteUnits,
    totalThcMg: row.totalThcMg,
    destructionLogId: row.destructionLogId
      ? row.destructionLogId.toLowerCase()
      : null,
    destructionStream: row.destructionLog?.destructionStream ?? null,
    occurredAt: row.occurredAt,
  };
}

/**
 * Production `ComplianceReportingRepository` backed strictly by
 * `withTenantTransaction` (`FORCE ROW LEVEL SECURITY` as `erp_app_user`)
 * with parameterized `tx.$queryRaw` row locks (`FOR UPDATE OF cl`) and
 * export serialization advisory locks (`pg_advisory_xact_lock`).
 */
export function createPrismaComplianceReportingRepository(options?: {
  readonly prisma?: PrismaClient;
}): ComplianceReportingRepository {
  const explicitPrisma = options?.prisma;

  return {
    async withTenantTransaction<T>(
      ctx: TenantExecutionContext,
      fn: (tx: ComplianceReportingTx) => Promise<T>,
    ): Promise<T> {
      const prismaClient = await resolveRuntimePrisma(explicitPrisma);

      try {
        return await withTenantTransaction(prismaClient, ctx, async (tx) => {
          const txAdapter: ComplianceReportingTx = {
            async acquireExportAdvisoryLock(
              organizationId: string,
              reportKind: 'CTLS' | 'B300',
            ): Promise<void> {
              const [k1, k2] = exportAdvisoryLockKeys(
                organizationId,
                reportKind,
              );
              await tx.$queryRaw<Array<{ locked: string }>>`
                SELECT pg_advisory_xact_lock(${k1}::int, ${k2}::int)::text AS "locked"
              `;
            },

            async readOrganizationRecord(
              organizationId: string,
            ): Promise<OrganizationComplianceRecord | null> {
              const org = await tx.organization.findUnique({
                where: { id: organizationId },
                select: {
                  id: true,
                  name: true,
                  healthCanadaLicenseNumber: true,
                  craBusinessNumberBn15: true,
                  policyConfigJson: true,
                },
              });
              if (!org) {
                return null;
              }
              return {
                organizationId: org.id.toLowerCase(),
                name: org.name,
                healthCanadaLicenseNumber: org.healthCanadaLicenseNumber,
                craBusinessNumberBn15: org.craBusinessNumberBn15,
                policyConfigJson: org.policyConfigJson,
              };
            },

            async findCommandReceipt(
              organizationId: string,
              receiptAuditId: string,
            ): Promise<StoredIssue25CommandReceipt | null> {
              const audit = await tx.auditLog.findFirst({
                where: { organizationId, id: receiptAuditId },
                select: { id: true, nextState: true },
              });
              if (!audit) {
                return null;
              }
              return parseIssue25ReceiptNextState(audit.id, audit.nextState);
            },

            async listCanonicalEventsBefore(
              organizationId: string,
              endExclusiveUtc: Date,
            ): Promise<readonly ComplianceCanonicalEventRecord[]> {
              const rows = await tx.canonicalInventoryEvent.findMany({
                where: {
                  organizationId,
                  occurredAt: { lt: endExclusiveUtc },
                },
                include: {
                  destructionLog: { select: { destructionStream: true } },
                },
                orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
              });
              return rows.map(mapCanonicalEventRow);
            },

            async listCanonicalEventsForLots(
              organizationId: string,
              lotIds: readonly string[],
            ): Promise<readonly ComplianceCanonicalEventRecord[]> {
              if (lotIds.length === 0) {
                return [];
              }
              const rows = await tx.canonicalInventoryEvent.findMany({
                where: {
                  organizationId,
                  cannabisLotId: { in: [...new Set(lotIds)] },
                },
                include: {
                  destructionLog: { select: { destructionStream: true } },
                },
                orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
              });
              return rows.map(mapCanonicalEventRow);
            },

            async listFilingReceiptsForPeriod(
              organizationId: string,
              action,
              reportingPeriod: string,
            ) {
              const rows = await tx.auditLog.findMany({
                where: {
                  organizationId,
                  action,
                  entityId: reportingPeriod,
                },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                select: { id: true, nextState: true },
              });
              return rows.map((r) => ({
                auditLogId: r.id.toLowerCase(),
                nextState: r.nextState,
              }));
            },

            async findLatestFiledPeriodBefore(
              organizationId: string,
              action,
              beforePeriod: string,
            ): Promise<string | null> {
              const row = await tx.auditLog.findFirst({
                where: {
                  organizationId,
                  action,
                  entityId: { lt: beforePeriod },
                },
                orderBy: [{ entityId: 'desc' }],
                select: { entityId: true },
              });
              return row?.entityId ?? null;
            },

            async findLatestFiledPeriodAfter(
              organizationId: string,
              action,
              afterPeriod: string,
            ): Promise<string | null> {
              const row = await tx.auditLog.findFirst({
                where: {
                  organizationId,
                  action,
                  entityId: { gt: afterPeriod },
                },
                orderBy: [{ entityId: 'asc' }],
                select: { entityId: true },
              });
              return row?.entityId ?? null;
            },

            async listLots(
              organizationId: string,
            ): Promise<readonly ComplianceLotRecord[]> {
              const rows = await tx.cannabisLot.findMany({
                where: { organizationId },
                include: LOT_INCLUDE,
                orderBy: [{ createdAt: 'desc' }, { lotBarcode: 'asc' }],
              });
              return rows.map(mapLotRow);
            },

            async findLotById(
              organizationId: string,
              lotId: string,
            ): Promise<ComplianceLotRecord | null> {
              const row = await tx.cannabisLot.findFirst({
                where: { organizationId, id: lotId },
                include: LOT_INCLUDE,
              });
              return row ? mapLotRow(row) : null;
            },

            async lockLotForUpdate(
              organizationId: string,
              lookup: { readonly lotId?: string; readonly lotBarcode?: string },
            ): Promise<ComplianceLotRecord | null> {
              let rows: RawLockedLotRow[];
              if (lookup.lotId) {
                rows = await tx.$queryRaw<RawLockedLotRow[]>`
                  SELECT
                    cl."id"::text AS "id",
                    cl."organizationId"::text AS "organizationId",
                    cl."lotBarcode" AS "lotBarcode",
                    cl."strainId"::text AS "strainId",
                    cs."name" AS "strainName",
                    cl."lotStage"::text AS "lotStage",
                    cl."pathogenStatus"::text AS "pathogenStatus",
                    cl."trackingUnit"::text AS "trackingUnit",
                    cl."discreteUnits" AS "discreteUnits",
                    cl."netMassTenthGrams" AS "netMassTenthGrams",
                    cl."flowerMassTenthGrams" AS "flowerMassTenthGrams",
                    cl."nonFlowerMassTenthGrams" AS "nonFlowerMassTenthGrams",
                    cl."totalThcMg" AS "totalThcMg",
                    cl."isGrownOnSite" AS "isGrownOnSite",
                    cl."roomCode" AS "roomCode",
                    cl."complianceHold" AS "complianceHold",
                    cl."labCoaStorageKey" AS "labCoaStorageKey",
                    cl."nncpNoticeId" AS "nncpNoticeId",
                    cl."nncpSubmittedAt" AS "nncpSubmittedAt",
                    cl."pcpDocumentStorageKey" AS "pcpDocumentStorageKey",
                    cl."pcpSha256Hash" AS "pcpSha256Hash",
                    cl."releaseProductClass" AS "releaseProductClass",
                    cl."qapReleasedAt" AS "qapReleasedAt",
                    cl."qapReleasedByUserId"::text AS "qapReleasedByUserId",
                    cl."version" AS "version",
                    cl."createdAt" AS "createdAt",
                    cl."updatedAt" AS "updatedAt"
                  FROM "cannabis"."CannabisLot" cl
                  INNER JOIN "cannabis"."CannabisStrain" cs
                    ON cs."organizationId" = cl."organizationId"
                   AND cs."id" = cl."strainId"
                  WHERE cl."organizationId" = ${organizationId}::uuid
                    AND cl."id" = ${lookup.lotId}::uuid
                  FOR UPDATE OF cl
                `;
              } else if (lookup.lotBarcode) {
                rows = await tx.$queryRaw<RawLockedLotRow[]>`
                  SELECT
                    cl."id"::text AS "id",
                    cl."organizationId"::text AS "organizationId",
                    cl."lotBarcode" AS "lotBarcode",
                    cl."strainId"::text AS "strainId",
                    cs."name" AS "strainName",
                    cl."lotStage"::text AS "lotStage",
                    cl."pathogenStatus"::text AS "pathogenStatus",
                    cl."trackingUnit"::text AS "trackingUnit",
                    cl."discreteUnits" AS "discreteUnits",
                    cl."netMassTenthGrams" AS "netMassTenthGrams",
                    cl."flowerMassTenthGrams" AS "flowerMassTenthGrams",
                    cl."nonFlowerMassTenthGrams" AS "nonFlowerMassTenthGrams",
                    cl."totalThcMg" AS "totalThcMg",
                    cl."isGrownOnSite" AS "isGrownOnSite",
                    cl."roomCode" AS "roomCode",
                    cl."complianceHold" AS "complianceHold",
                    cl."labCoaStorageKey" AS "labCoaStorageKey",
                    cl."nncpNoticeId" AS "nncpNoticeId",
                    cl."nncpSubmittedAt" AS "nncpSubmittedAt",
                    cl."pcpDocumentStorageKey" AS "pcpDocumentStorageKey",
                    cl."pcpSha256Hash" AS "pcpSha256Hash",
                    cl."releaseProductClass" AS "releaseProductClass",
                    cl."qapReleasedAt" AS "qapReleasedAt",
                    cl."qapReleasedByUserId"::text AS "qapReleasedByUserId",
                    cl."version" AS "version",
                    cl."createdAt" AS "createdAt",
                    cl."updatedAt" AS "updatedAt"
                  FROM "cannabis"."CannabisLot" cl
                  INNER JOIN "cannabis"."CannabisStrain" cs
                    ON cs."organizationId" = cl."organizationId"
                   AND cs."id" = cl."strainId"
                  WHERE cl."organizationId" = ${organizationId}::uuid
                    AND cl."lotBarcode" = ${lookup.lotBarcode}
                  FOR UPDATE OF cl
                `;
              } else {
                return null;
              }
              return rows[0] ? mapLockedLotRow(rows[0]) : null;
            },

            async listLabCoaRecordsForOrganization(
              organizationId: string,
            ): Promise<readonly LabCoaRecordEntity[]> {
              const rows = await tx.labCoaRecord.findMany({
                where: { organizationId },
                orderBy: [
                  { testedAt: 'desc' },
                  { createdAt: 'desc' },
                  { id: 'desc' },
                ],
              });
              return rows.map(mapLabCoaRow);
            },

            async listLabCoaRecordsForLot(
              organizationId: string,
              cannabisLotId: string,
            ): Promise<readonly LabCoaRecordEntity[]> {
              const rows = await tx.labCoaRecord.findMany({
                where: { organizationId, cannabisLotId },
                orderBy: [
                  { testedAt: 'desc' },
                  { createdAt: 'desc' },
                  { id: 'desc' },
                ],
              });
              return rows.map(mapLabCoaRow);
            },

            async findLabCoaByIdForLot(params): Promise<LabCoaRecordEntity | null> {
              const row = await tx.labCoaRecord.findFirst({
                where: {
                  organizationId: params.organizationId,
                  id: params.coaRecordId,
                  cannabisLotId: params.cannabisLotId,
                },
              });
              return row ? mapLabCoaRow(row) : null;
            },

            async createLabCoaRecord(input): Promise<LabCoaRecordEntity> {
              try {
                const created = await tx.labCoaRecord.create({
                  data: {
                    id: input.id,
                    organizationId: input.organizationId,
                    cannabisLotId: input.cannabisLotId,
                    coaStorageKey: input.coaStorageKey,
                    coaSha256Hash: input.coaSha256Hash,
                    coaCertificateNumber: input.coaCertificateNumber,
                    labName: input.labName,
                    thcPctBps: input.thcPctBps,
                    terpenePctBps: input.terpenePctBps,
                    moisturePctBps: input.moisturePctBps,
                    microbialPass: input.microbialPass,
                    heavyMetalsPass: input.heavyMetalsPass,
                    pesticidesPass: input.pesticidesPass,
                    testedAt: input.testedAt,
                    recordedByUserId: input.recordedByUserId,
                    createdAt: input.createdAt,
                  },
                });
                return mapLabCoaRow(created);
              } catch (err) {
                translateComplianceDbError(err);
              }
            },

            async updateLotComplianceFields(
              input,
            ): Promise<ComplianceLotRecord> {
              try {
                const data: Prisma.CannabisLotUncheckedUpdateManyInput = {
                  version: { increment: 1 },
                };
                if (input.labCoaStorageKey !== undefined) {
                  data.labCoaStorageKey = input.labCoaStorageKey;
                }
                if (input.nncpNoticeId !== undefined) {
                  data.nncpNoticeId = input.nncpNoticeId;
                }
                if (input.nncpSubmittedAt !== undefined) {
                  data.nncpSubmittedAt = input.nncpSubmittedAt;
                }
                if (input.pcpDocumentStorageKey !== undefined) {
                  data.pcpDocumentStorageKey = input.pcpDocumentStorageKey;
                }
                if (input.pcpSha256Hash !== undefined) {
                  data.pcpSha256Hash = input.pcpSha256Hash;
                }
                if (input.releaseProductClass !== undefined) {
                  data.releaseProductClass = input.releaseProductClass;
                }
                if (input.complianceHold !== undefined) {
                  data.complianceHold = input.complianceHold;
                }
                if (input.qapReleasedAt !== undefined) {
                  data.qapReleasedAt = input.qapReleasedAt;
                }
                if (input.qapReleasedByUserId !== undefined) {
                  data.qapReleasedByUserId = input.qapReleasedByUserId;
                }

                const res = await tx.cannabisLot.updateMany({
                  where: {
                    organizationId: input.organizationId,
                    id: input.lotId,
                    version: input.expectedVersion,
                  },
                  data,
                });

                if (res.count !== 1) {
                  throw new ComplianceReportingError(
                    'CONCURRENCY_CONFLICT',
                    `Concurrent update detected on CannabisLot "${input.lotId}" (expected version ${input.expectedVersion}).`,
                  );
                }

                const updated = await tx.cannabisLot.findFirst({
                  where: {
                    organizationId: input.organizationId,
                    id: input.lotId,
                  },
                  include: LOT_INCLUDE,
                });
                if (!updated) {
                  throw new ComplianceReportingError(
                    'ENTITY_NOT_FOUND',
                    `CannabisLot "${input.lotId}" disappeared after update.`,
                  );
                }
                return mapLotRow(updated);
              } catch (err) {
                if (err instanceof ComplianceReportingError) {
                  throw err;
                }
                translateComplianceDbError(err);
              }
            },

            async createAuditLog(input): Promise<{ readonly id: string }> {
              try {
                const created = await tx.auditLog.create({
                  data: {
                    id: input.id,
                    organizationId: input.organizationId,
                    actorUserId: input.actorUserId,
                    entityType: input.entityType,
                    entityId: input.entityId,
                    action: input.action,
                    previousState:
                      (input.previousState as Prisma.InputJsonValue | null) ??
                      undefined,
                    nextState: input.nextState as Prisma.InputJsonValue,
                    createdAt: input.createdAt,
                  },
                  select: { id: true },
                });
                return { id: created.id.toLowerCase() };
              } catch (err) {
                if (isUniqueConstraintError(err, ['AuditLog_pkey', 'id'])) {
                  throw new ComplianceReportingError(
                    'IDEMPOTENCY_KEY_REUSED',
                    'AuditLog idempotency receipt already exists.',
                  );
                }
                throw err;
              }
            },
          };

          return fn(txAdapter);
        });
      } catch (error) {
        translateTenantContextError(error);
      }
    },
  };
}

/**
 * Production composition root for FR-CAN-04 Health Canada CTLS & CRA Form B300
 * monthly statutory reporting.
 */
export function createCtlsAndB300Service(options?: {
  readonly prisma?: PrismaClient;
}): CtlsAndB300Service {
  return new CtlsAndB300Service({
    repository: createPrismaComplianceReportingRepository(options),
  });
}

/**
 * Production composition root for FR-CAN-04 Private R2 Lab CoA / PCP management
 * and QAP release gates.
 */
export function createLabCoaAndReleaseUseCase(options?: {
  readonly prisma?: PrismaClient;
  readonly storage?: Pick<
    IStoragePort,
    'uploadPrivateEvidence' | 'createPrivateEvidencePresignedUrl'
  >;
}): LabCoaAndReleaseUseCase {
  const storage =
    options?.storage ??
    createLazyStorageService({
      securityRepository: createPrismaStorageSecurityRepository({
        prisma: options?.prisma,
      }),
    });

  return new LabCoaAndReleaseUseCase({
    repository: createPrismaComplianceReportingRepository({
      prisma: options?.prisma,
    }),
    storage,
  });
}
