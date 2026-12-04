import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import { JsonPolicyConfigAdapter } from '@/core/config/policy-loader';
import { DomainRuleError } from '@/core/domain';
import {
  assertProductEligibleForRelease,
  type CannabisReleaseProductClass,
  type CtlsReportingClass,
  evaluateProductReleaseGates,
  extractCannabisPolicyThresholds,
  formatTenthGramsAsKg,
  type LabCoaAssessment,
  type LabCoaEvidenceInput,
  type LabCoaPanelName,
  mapLotStageToReleaseProductClass,
} from '@/core/domain/cannabis';
import type { IStoragePort, StorageAuditContext } from '@/core/ports/storage.port';
import {
  assertCapability,
  type AuthSessionContext,
  toTenantExecutionContext,
} from '@/modules/shared-ops/auth';
import { assertValidPrivateEvidenceKey } from '@/modules/shared-ops/storage';
import {
  ALLOWED_COMPLIANCE_EVIDENCE_MIME_TYPES,
  assertStageAndCtlsProductClassCompatible,
  compareLabCoaChronologicalDesc,
  COMPLIANCE_REPORTING_AUDIT_ACTIONS,
  COMPLIANCE_REPORTING_RECEIPT_SCHEMA_VERSION,
  type ComplianceCanonicalEventRecord,
  type ComplianceLotOverviewSummary,
  type ComplianceLotRecord,
  type ComplianceLotsOverviewResult,
  ComplianceReportingError,
  type ComplianceReportingRepository,
  type ComplianceReportingTx,
  computeIssue25CommandFingerprint,
  computeMultiUnitPreviewContainerThcMg,
  DEFAULT_PRESIGNED_TTL_SECONDS,
  deriveIssue25ReceiptAuditId,
  type EvidencePresignedUrlResult,
  hasExplicitCoaPanelFailure,
  type LabCoaRecordEntity,
  mapLabCoaRecordToSummary,
  MAX_COMPLIANCE_EVIDENCE_BYTES,
  MAX_PRESIGNED_TTL_SECONDS,
  MIN_PRESIGNED_TTL_SECONDS,
  parseExactBigInt,
  parseIsoTimestampOrThrow,
  type RecordLabCoaCommand,
  RecordLabCoaCommandSchema,
  type RecordLabCoaResult,
  type ReleaseChecklistSummary,
  type ReleaseLotCommand,
  ReleaseLotCommandSchema,
  type ReleaseLotResult,
  resolveLotEstablishedCtlsCategory,
  resolveMergedRegulatoryMetadata,
  type SetComplianceHoldCommand,
  SetComplianceHoldCommandSchema,
  type SetComplianceHoldResult,
  type StoredIssue25CommandReceipt,
  type UpdateRegulatoryMetadataCommand,
  UpdateRegulatoryMetadataCommandSchema,
  type UpdateRegulatoryMetadataResult,
  type UploadComplianceDocumentResult,
} from './compliance-reporting.contracts';

export interface LabCoaAndReleaseUseCaseDeps {
  readonly repository: ComplianceReportingRepository;
  readonly storage: Pick<
    IStoragePort,
    'uploadPrivateEvidence' | 'createPrivateEvidencePresignedUrl'
  >;
  readonly clock?: { now(): Date };
  readonly idGenerator?: () => string;
}

function parseRecordLabCoaCommand(raw: unknown): RecordLabCoaCommand {
  try {
    return RecordLabCoaCommandSchema.parse(raw);
  } catch (err) {
    if (err instanceof ZodError) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        `Invalid record-coa command: ${err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`,
      );
    }
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'Invalid record-coa command payload.',
    );
  }
}

function parseUpdateRegulatoryMetadataCommand(
  raw: unknown,
): UpdateRegulatoryMetadataCommand {
  try {
    return UpdateRegulatoryMetadataCommandSchema.parse(raw);
  } catch (err) {
    if (err instanceof ZodError) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        `Invalid update-regulatory-metadata command: ${err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`,
      );
    }
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'Invalid update-regulatory-metadata command payload.',
    );
  }
}

function parseSetComplianceHoldCommand(raw: unknown): SetComplianceHoldCommand {
  try {
    return SetComplianceHoldCommandSchema.parse(raw);
  } catch (err) {
    if (err instanceof ZodError) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        `Invalid set-compliance-hold command: ${err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`,
      );
    }
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'Invalid set-compliance-hold command payload.',
    );
  }
}

function parseReleaseLotCommand(raw: unknown): ReleaseLotCommand {
  try {
    return ReleaseLotCommandSchema.parse(raw);
  } catch (err) {
    if (err instanceof ZodError) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        `Invalid release-lot command: ${err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`,
      );
    }
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'Invalid release-lot command payload.',
    );
  }
}

function resolveReplayReceipt<TResult>(params: {
  readonly existingReceipt: StoredIssue25CommandReceipt | null;
  readonly expectedAction:
    | 'record-coa'
    | 'update-regulatory-metadata'
    | 'set-compliance-hold'
    | 'release-lot';
  readonly expectedIdempotencyKey: string;
  readonly expectedFingerprint: string;
}): TResult | null {
  const { existingReceipt } = params;
  if (!existingReceipt) {
    return null;
  }
  if (
    existingReceipt.action !== params.expectedAction ||
    existingReceipt.idempotencyKey !==
      params.expectedIdempotencyKey.toLowerCase() ||
    existingReceipt.commandFingerprint !== params.expectedFingerprint
  ) {
    throw new ComplianceReportingError(
      'IDEMPOTENCY_KEY_REUSED',
      'Idempotency-Key was already used with a different compliance action, actor, or payload.',
    );
  }
  return existingReceipt.result as unknown as TResult;
}

async function resolveCannabisPolicyThresholds(
  tx: ComplianceReportingTx,
  organizationId: string,
) {
  const org = await tx.readOrganizationRecord(organizationId);
  if (!org) {
    throw new ComplianceReportingError(
      'COMPLIANCE_INTEGRITY_ERROR',
      `Active organization "${organizationId}" not found inside tenant transaction.`,
    );
  }
  const adapter = new JsonPolicyConfigAdapter({
    readOrganizationPolicy: async (reqOrgId) => ({
      organizationId: reqOrgId,
      policyConfigJson: org.policyConfigJson,
    }),
  });
  const policy = await adapter.getPolicyForOrg(organizationId);
  return {
    organizationName: org.name,
    thresholds: extractCannabisPolicyThresholds(policy),
  };
}

function toCoaEvidenceInput(
  lot: ComplianceLotRecord,
  latestCoa: LabCoaRecordEntity | null,
): LabCoaEvidenceInput | null {
  if (latestCoa) {
    return {
      labCoaStorageKey: latestCoa.coaStorageKey,
      coaCertificateNumber: latestCoa.coaCertificateNumber,
      labName: latestCoa.labName,
      testedAt: latestCoa.testedAt,
      thcPctBps: latestCoa.thcPctBps,
      terpenePctBps: latestCoa.terpenePctBps,
      moisturePctBps: latestCoa.moisturePctBps,
      microbialPass: latestCoa.microbialPass,
      heavyMetalsPass: latestCoa.heavyMetalsPass,
      pesticidesPass: latestCoa.pesticidesPass,
    };
  }
  if (lot.labCoaStorageKey && lot.labCoaStorageKey.trim().length > 0) {
    return {
      labCoaStorageKey: lot.labCoaStorageKey,
    };
  }
  return null;
}

function buildMissingProductClassChecklist(params: {
  readonly lot: ComplianceLotRecord;
  readonly latestCoa: LabCoaRecordEntity | null;
  readonly maxContainerThcMg: bigint;
  readonly previewContainerTotalThcMg: bigint | null;
  readonly previewBasis: 'CEIL_PER_UNIT_ESTIMATE' | 'LOT_TOTAL_EXACT';
}): ReleaseChecklistSummary {
  const { lot, latestCoa } = params;
  const hasStorageKey = Boolean(
    (latestCoa?.coaStorageKey && latestCoa.coaStorageKey.trim().length > 0) ||
      (lot.labCoaStorageKey && lot.labCoaStorageKey.trim().length > 0),
  );
  const failedPanels: LabCoaPanelName[] = [];
  if (latestCoa?.microbialPass === false) {
    failedPanels.push('microbialPass');
  }
  if (latestCoa?.heavyMetalsPass === false) {
    failedPanels.push('heavyMetalsPass');
  }
  if (latestCoa?.pesticidesPass === false) {
    failedPanels.push('pesticidesPass');
  }

  const missingPanels: ('microbialPass' | 'heavyMetalsPass' | 'pesticidesPass')[] =
    [];
  if (typeof latestCoa?.microbialPass !== 'boolean') {
    missingPanels.push('microbialPass');
  }
  if (typeof latestCoa?.heavyMetalsPass !== 'boolean') {
    missingPanels.push('heavyMetalsPass');
  }
  if (typeof latestCoa?.pesticidesPass !== 'boolean') {
    missingPanels.push('pesticidesPass');
  }

  const coaPassed =
    failedPanels.length === 0 &&
    hasStorageKey &&
    latestCoa?.microbialPass === true;

  const coaAssessment: LabCoaAssessment = {
    required: true,
    hasStorageKey,
    failedPanels,
    missingPanels,
    passed: coaPassed,
    provenance: missingPanels.length < 3 ? 'STRUCTURED_PANELS' : 'MISSING',
  };

  const blockingCodes: string[] = ['PRODUCT_CLASS_REQUIRED'];
  if (lot.complianceHold) {
    blockingCodes.push('LOT_COMPLIANCE_HOLD_ACTIVE');
  }
  if (lot.pathogenStatus === 'QUARANTINED_POSITIVE') {
    blockingCodes.push('MOTHER_PATHOGEN_QUARANTINED');
  }
  if (failedPanels.length > 0) {
    blockingCodes.push('LAB_COA_PANEL_FAILED');
  } else if (!coaPassed) {
    blockingCodes.push('LAB_COA_REQUIRED');
  }

  return {
    allowed: false,
    productClass: null,
    productClassRequired: true,
    nncpExemptUnderS244: false,
    nncpRequired: false,
    nncpElapsedDays: null,
    nncpWaitSatisfied: false,
    pcpRequired: false,
    pcpSatisfied: Boolean(
      lot.pcpDocumentStorageKey && lot.pcpDocumentStorageKey.trim().length > 0,
    ),
    extractNonDiscreteThcCapApplies: false,
    maxContainerThcMg: params.maxContainerThcMg.toString(),
    containerTotalThcMg:
      params.previewContainerTotalThcMg !== null
        ? params.previewContainerTotalThcMg.toString()
        : null,
    containerThcPreviewBasis: params.previewBasis,
    coaAssessment,
    blockingCodes,
    warnings: [],
  };
}

function toTriStateFingerprintValue<T>(
  value: T | null | undefined,
): { readonly omitted: true } | { readonly omitted: false; readonly value: T | null } {
  return value === undefined ? { omitted: true } : { omitted: false, value };
}

function buildComplianceLotOverviewSummary(params: {
  readonly lot: ComplianceLotRecord;
  readonly coaHistoryDesc: readonly LabCoaRecordEntity[];
  readonly establishedCtlsCategory: CtlsReportingClass;
  readonly isCtlsCategoryEventEstablished: boolean;
  readonly maxContainerThcMg: bigint;
  readonly evaluatedAt: Date;
}): ComplianceLotOverviewSummary {
  const {
    lot,
    coaHistoryDesc,
    establishedCtlsCategory,
    isCtlsCategoryEventEstablished,
    maxContainerThcMg,
  } = params;
  const latestCoa = coaHistoryDesc[0] ?? null;
  const { previewContainerTotalThcMg, previewBasis } =
    computeMultiUnitPreviewContainerThcMg({
      lotStage: lot.lotStage,
      discreteUnits: lot.discreteUnits,
      totalThcMg: lot.totalThcMg,
    });

  let releaseChecklist: ReleaseChecklistSummary;
  if (
    lot.lotStage === 'PACKAGED_RETAIL_UNIT' &&
    lot.releaseProductClass === null
  ) {
    releaseChecklist = buildMissingProductClassChecklist({
      lot,
      latestCoa,
      maxContainerThcMg,
      previewContainerTotalThcMg,
      previewBasis,
    });
  } else {
    const gateResult = evaluateProductReleaseGates(
      {
        organizationId: lot.organizationId,
        lotId: lot.id,
        lotStage: lot.lotStage,
        productClass: lot.releaseProductClass,
        complianceHold: lot.complianceHold,
        evaluatedAt: params.evaluatedAt,
        nncpNoticeId: lot.nncpNoticeId,
        nncpSubmittedAt: lot.nncpSubmittedAt,
        pcpDocumentReference: lot.pcpDocumentStorageKey,
        isNonDiscreteContainer: true,
        containerTotalThcMg: previewContainerTotalThcMg,
        coa: toCoaEvidenceInput(lot, latestCoa),
      },
      { maxContainerThcMg },
    );

    const blockingCodes = [...gateResult.blockingCodes];
    if (
      lot.pathogenStatus === 'QUARANTINED_POSITIVE' &&
      !blockingCodes.includes('MOTHER_PATHOGEN_QUARANTINED')
    ) {
      blockingCodes.unshift('MOTHER_PATHOGEN_QUARANTINED');
    }

    const warnings = [...gateResult.warnings];
    if (
      gateResult.extractNonDiscreteThcCapApplies &&
      previewBasis === 'CEIL_PER_UNIT_ESTIMATE'
    ) {
      warnings.push(
        `Preview estimates per-container THC via ceiling division across ${lot.discreteUnits} packaged units; QAP must confirm exact per-container THC on sign-off.`,
      );
    }

    releaseChecklist = {
      allowed: blockingCodes.length === 0,
      productClass: gateResult.productClass,
      productClassRequired: false,
      nncpExemptUnderS244: gateResult.nncpExemptUnderS244,
      nncpRequired: gateResult.nncpRequired,
      nncpElapsedDays: gateResult.nncpElapsedDays,
      nncpWaitSatisfied: gateResult.nncpWaitSatisfied,
      pcpRequired: gateResult.pcpRequired,
      pcpSatisfied: gateResult.pcpSatisfied,
      extractNonDiscreteThcCapApplies:
        gateResult.extractNonDiscreteThcCapApplies,
      maxContainerThcMg: gateResult.maxContainerThcMg.toString(),
      containerTotalThcMg:
        gateResult.containerTotalThcMg !== null
          ? gateResult.containerTotalThcMg.toString()
          : null,
      containerThcPreviewBasis: previewBasis,
      coaAssessment: gateResult.coaAssessment,
      blockingCodes,
      warnings,
    };
  }

  return {
    id: lot.id,
    organizationId: lot.organizationId,
    lotBarcode: lot.lotBarcode,
    strainName: lot.strainName,
    lotStage: lot.lotStage,
    pathogenStatus: lot.pathogenStatus,
    trackingUnit: lot.trackingUnit,
    discreteUnits: lot.discreteUnits,
    netMassTenthGrams: lot.netMassTenthGrams.toString(),
    netMassKg: formatTenthGramsAsKg(lot.netMassTenthGrams),
    flowerMassTenthGrams: lot.flowerMassTenthGrams.toString(),
    nonFlowerMassTenthGrams: lot.nonFlowerMassTenthGrams.toString(),
    totalThcMg: lot.totalThcMg !== null ? lot.totalThcMg.toString() : null,
    roomCode: lot.roomCode,
    establishedCtlsCategory,
    isCtlsCategoryEventEstablished,
    complianceHold: lot.complianceHold,
    labCoaStorageKey: lot.labCoaStorageKey,
    nncpNoticeId: lot.nncpNoticeId,
    nncpSubmittedAt: lot.nncpSubmittedAt
      ? lot.nncpSubmittedAt.toISOString()
      : null,
    pcpDocumentStorageKey: lot.pcpDocumentStorageKey,
    pcpSha256Hash: lot.pcpSha256Hash,
    releaseProductClass: lot.releaseProductClass,
    qapReleasedAt: lot.qapReleasedAt ? lot.qapReleasedAt.toISOString() : null,
    qapReleasedByUserId: lot.qapReleasedByUserId,
    version: lot.version,
    latestCoa: latestCoa ? mapLabCoaRecordToSummary(latestCoa) : null,
    coaHistory: coaHistoryDesc.map(mapLabCoaRecordToSummary),
    releaseChecklist,
  };
}

/**
 * FR-CAN-04 Lab CoA, Private R2 Evidence, PCP/NNCP & QAP Release Use Case:
 * - Private R2 uploads (`R2_PRIVATE_EVIDENCE_BUCKET`) & audited `<= 900s` presigned URLs
 *   executed strictly outside open DB transactions.
 * - Append-only `cannabis.LabCoaRecord` with strict post-release immutability.
 * - QAP-only (`CANNABIS_QAP_COMPLIANCE` + `aal2`) release sign-off (`ss. 19, 88.94, 101.3, 244`)
 *   and Issue #23 HLVd pathogen quarantine protection.
 */
export class LabCoaAndReleaseUseCase {
  private readonly repository: ComplianceReportingRepository;
  private readonly storage: Pick<
    IStoragePort,
    'uploadPrivateEvidence' | 'createPrivateEvidencePresignedUrl'
  >;
  private readonly clock: { now(): Date };
  private readonly idGenerator: () => string;

  public constructor(deps: LabCoaAndReleaseUseCaseDeps) {
    this.repository = deps.repository;
    this.storage = deps.storage;
    this.clock = deps.clock ?? { now: () => new Date() };
    this.idGenerator = deps.idGenerator ?? (() => randomUUID());
  }

  public async getComplianceLotsOverview(
    session: AuthSessionContext,
  ): Promise<ComplianceLotsOverviewResult> {
    assertCapability(session, 'FR-CAN-04:read');
    const tenantCtx = toTenantExecutionContext(session);
    const evaluatedAt = this.clock.now();

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const [{ organizationName, thresholds }, lots, coaRecords] =
        await Promise.all([
          resolveCannabisPolicyThresholds(tx, tenantCtx.organizationId),
          tx.listLots(tenantCtx.organizationId),
          tx.listLabCoaRecordsForOrganization(tenantCtx.organizationId),
        ]);

      const events = await tx.listCanonicalEventsForLots(
        tenantCtx.organizationId,
        lots.map((l) => l.id),
      );
      const eventsByLotId = new Map<string, ComplianceCanonicalEventRecord[]>();
      for (const ev of events) {
        const list = eventsByLotId.get(ev.cannabisLotId) ?? [];
        list.push(ev);
        eventsByLotId.set(ev.cannabisLotId, list);
      }

      const coasByLotId = new Map<string, LabCoaRecordEntity[]>();
      for (const rec of coaRecords) {
        const list = coasByLotId.get(rec.cannabisLotId) ?? [];
        list.push(rec);
        coasByLotId.set(rec.cannabisLotId, list);
      }

      const lotSummaries = lots.map((lot) => {
        const lotCoas = (coasByLotId.get(lot.id) ?? []).sort(
          compareLabCoaChronologicalDesc,
        );
        const lotEvents = eventsByLotId.get(lot.id) ?? [];
        const establishedCtlsCategory = resolveLotEstablishedCtlsCategory({
          lot,
          events: lotEvents,
        });
        return buildComplianceLotOverviewSummary({
          lot,
          coaHistoryDesc: lotCoas,
          establishedCtlsCategory,
          isCtlsCategoryEventEstablished: lotEvents.length > 0,
          maxContainerThcMg: thresholds.extractNonDiscreteContainerMaxThcMg,
          evaluatedAt,
        });
      });

      return {
        organizationId: tenantCtx.organizationId,
        organizationName,
        extractNonDiscreteContainerMaxThcMg:
          thresholds.extractNonDiscreteContainerMaxThcMg.toString(),
        lots: lotSummaries,
      };
    });
  }

  public async uploadComplianceDocument(
    session: AuthSessionContext,
    input: {
      readonly documentType: 'coa' | 'pcp';
      readonly bytes: Uint8Array;
      readonly contentType: string;
      readonly auditContext?: StorageAuditContext;
    },
  ): Promise<UploadComplianceDocumentResult> {
    assertCapability(session, 'FR-CAN-04:create');

    if (input.documentType !== 'coa' && input.documentType !== 'pcp') {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        'documentType must be "coa" or "pcp".',
      );
    }

    const normalizedContentType = input.contentType
      .split(';')[0]
      ?.trim()
      .toLowerCase();
    if (
      !normalizedContentType ||
      !ALLOWED_COMPLIANCE_EVIDENCE_MIME_TYPES.has(normalizedContentType)
    ) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        `Unsupported compliance document MIME type "${input.contentType}". Allowed: application/pdf, image/jpeg, image/png, image/webp.`,
      );
    }
    if (input.bytes.byteLength <= 0) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        'Compliance document must not be empty.',
      );
    }
    if (input.bytes.byteLength > MAX_COMPLIANCE_EVIDENCE_BYTES) {
      throw new ComplianceReportingError(
        'PAYLOAD_TOO_LARGE',
        `Compliance document exceeds maximum size of ${MAX_COMPLIANCE_EVIDENCE_BYTES} bytes.`,
      );
    }

    const uploaded = await this.storage.uploadPrivateEvidence({
      actor: session,
      organizationId: session.activeOrganizationId,
      evidence: input.bytes,
      contentType: normalizedContentType,
      auditContext: input.auditContext,
    });

    return {
      storageKey: uploaded.storageKey,
      sha256Hash: uploaded.sha256Hash,
      contentType: normalizedContentType,
      sizeBytes: input.bytes.byteLength,
      documentType: input.documentType,
    };
  }

  public async createEvidencePresignedUrl(
    session: AuthSessionContext,
    input: {
      readonly lotId: string;
      readonly documentType: 'coa' | 'pcp';
      readonly coaRecordId?: string | null;
      readonly ttlSeconds?: number;
      readonly auditContext?: StorageAuditContext;
    },
  ): Promise<EvidencePresignedUrlResult> {
    assertCapability(session, 'FR-CAN-04:read');
    const tenantCtx = toTenantExecutionContext(session);

    if (input.documentType !== 'coa' && input.documentType !== 'pcp') {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        'documentType must be "coa" or "pcp".',
      );
    }

    const ttlSeconds = input.ttlSeconds ?? DEFAULT_PRESIGNED_TTL_SECONDS;
    if (
      typeof ttlSeconds !== 'number' ||
      !Number.isSafeInteger(ttlSeconds) ||
      ttlSeconds < MIN_PRESIGNED_TTL_SECONDS ||
      ttlSeconds > MAX_PRESIGNED_TTL_SECONDS
    ) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        `ttlSeconds must be an integer between ${MIN_PRESIGNED_TTL_SECONDS} and ${MAX_PRESIGNED_TTL_SECONDS}.`,
      );
    }

    const resolved = await this.repository.withTenantTransaction(
      tenantCtx,
      async (tx) => {
        const lot = await tx.findLotById(tenantCtx.organizationId, input.lotId);
        if (!lot) {
          throw new ComplianceReportingError(
            'ENTITY_NOT_FOUND',
            `CannabisLot "${input.lotId}" not found.`,
          );
        }

        if (input.documentType === 'pcp') {
          if (
            !lot.pcpDocumentStorageKey ||
            lot.pcpDocumentStorageKey.trim().length === 0
          ) {
            throw new ComplianceReportingError(
              'EVIDENCE_DOCUMENT_NOT_FOUND',
              `Lot "${lot.id}" does not have a PCP document attached.`,
            );
          }
          return {
            lotId: lot.id,
            storageKey: lot.pcpDocumentStorageKey,
            coaRecordId: null as string | null,
          };
        }

        if (input.coaRecordId) {
          const coaRecord = await tx.findLabCoaByIdForLot({
            organizationId: tenantCtx.organizationId,
            cannabisLotId: lot.id,
            coaRecordId: input.coaRecordId,
          });
          if (!coaRecord) {
            throw new ComplianceReportingError(
              'EVIDENCE_DOCUMENT_NOT_FOUND',
              `LabCoaRecord "${input.coaRecordId}" not found for lot "${lot.id}".`,
            );
          }
          return {
            lotId: lot.id,
            storageKey: coaRecord.coaStorageKey,
            coaRecordId: coaRecord.id,
          };
        }

        const lotCoas = [
          ...(await tx.listLabCoaRecordsForLot(tenantCtx.organizationId, lot.id)),
        ].sort(compareLabCoaChronologicalDesc);
        const latest = lotCoas[0] ?? null;
        const storageKey = latest?.coaStorageKey ?? lot.labCoaStorageKey;
        if (!storageKey || storageKey.trim().length === 0) {
          throw new ComplianceReportingError(
            'EVIDENCE_DOCUMENT_NOT_FOUND',
            `Lot "${lot.id}" does not have a Lab CoA document attached.`,
          );
        }
        return {
          lotId: lot.id,
          storageKey,
          coaRecordId: latest?.id ?? null,
        };
      },
    );

    assertValidPrivateEvidenceKey(resolved.storageKey, tenantCtx.organizationId);

    const presignedUrl = await this.storage.createPrivateEvidencePresignedUrl({
      actor: session,
      organizationId: session.activeOrganizationId,
      storageKey: resolved.storageKey,
      ttlSeconds,
      auditContext: input.auditContext,
    });

    return {
      lotId: resolved.lotId,
      documentType: input.documentType,
      coaRecordId: resolved.coaRecordId,
      storageKey: resolved.storageKey,
      presignedUrl,
      expiresInSeconds: ttlSeconds,
    };
  }

  public async recordLabCoa(
    session: AuthSessionContext,
    rawCommand: unknown,
  ): Promise<RecordLabCoaResult> {
    assertCapability(session, 'FR-CAN-04:create');
    const command = parseRecordLabCoaCommand(rawCommand);
    const tenantCtx = toTenantExecutionContext(session);
    const normalizedKey = command.idempotencyKey.toLowerCase();
    const testedAt = parseIsoTimestampOrThrow(command.testedAt, 'testedAt');

    const validatedCoaStorageKey = assertValidPrivateEvidenceKey(
      command.coaStorageKey,
      tenantCtx.organizationId,
    );

    const receiptAuditId = deriveIssue25ReceiptAuditId(
      tenantCtx.organizationId,
      normalizedKey,
    );
    const commandFingerprint = computeIssue25CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'record-coa',
      payload: {
        lotId: command.lotId?.toLowerCase() ?? null,
        lotBarcode: command.lotBarcode?.trim() ?? null,
        coaStorageKey: validatedCoaStorageKey,
        coaSha256Hash: command.coaSha256Hash?.trim() ?? null,
        coaCertificateNumber: command.coaCertificateNumber.trim(),
        labName: command.labName.trim(),
        testedAt: testedAt.toISOString(),
        thcPctBps: command.thcPctBps ?? null,
        terpenePctBps: command.terpenePctBps ?? null,
        moisturePctBps: command.moisturePctBps ?? null,
        microbialPass: command.microbialPass ?? null,
        heavyMetalsPass: command.heavyMetalsPass ?? null,
        pesticidesPass: command.pesticidesPass ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replay = resolveReplayReceipt<RecordLabCoaResult>({
        existingReceipt,
        expectedAction: 'record-coa',
        expectedIdempotencyKey: normalizedKey,
        expectedFingerprint: commandFingerprint,
      });
      if (replay) {
        return {
          ...replay,
          replayed: true,
        };
      }

      const lot = await tx.lockLotForUpdate(tenantCtx.organizationId, {
        lotId: command.lotId,
        lotBarcode: command.lotBarcode,
      });
      if (!lot) {
        throw new ComplianceReportingError(
          'ENTITY_NOT_FOUND',
          'Target CannabisLot not found.',
        );
      }

      const existingCoas = [
        ...(await tx.listLabCoaRecordsForLot(tenantCtx.organizationId, lot.id)),
      ].sort(compareLabCoaChronologicalDesc);
      const latestExisting = existingCoas[0] ?? null;

      const incomingHasFailure = hasExplicitCoaPanelFailure({
        microbialPass: command.microbialPass,
        heavyMetalsPass: command.heavyMetalsPass,
        pesticidesPass: command.pesticidesPass,
      });

      if (lot.qapReleasedAt !== null) {
        if (!incomingHasFailure) {
          throw new ComplianceReportingError(
            'LOT_ALREADY_RELEASED',
            `Lot "${lot.lotBarcode}" is already QAP-released. Only post-release contaminant failures may be recorded directly; to replace a CoA, execute an audited QAP recall (setComplianceHold=true) first.`,
            { lotId: lot.id, qapReleasedAt: lot.qapReleasedAt.toISOString() },
          );
        }
        if (
          latestExisting !== null &&
          testedAt.getTime() < latestExisting.testedAt.getTime()
        ) {
          throw new ComplianceReportingError(
            'BACKDATED_COA_ON_RELEASED_LOT',
            `Cannot record a backdated failing Lab CoA (${testedAt.toISOString()}) older than the active released CoA (${latestExisting.testedAt.toISOString()}).`,
            {
              lotId: lot.id,
              testedAt: testedAt.toISOString(),
              activeCoaTestedAt: latestExisting.testedAt.toISOString(),
            },
          );
        }
      }

      const now = this.clock.now();
      const createdCoa = await tx.createLabCoaRecord({
        id: this.idGenerator(),
        organizationId: tenantCtx.organizationId,
        cannabisLotId: lot.id,
        coaStorageKey: validatedCoaStorageKey,
        coaSha256Hash: command.coaSha256Hash?.trim() ?? null,
        coaCertificateNumber: command.coaCertificateNumber.trim(),
        labName: command.labName.trim(),
        thcPctBps: command.thcPctBps ?? null,
        terpenePctBps: command.terpenePctBps ?? null,
        moisturePctBps: command.moisturePctBps ?? null,
        microbialPass: command.microbialPass ?? null,
        heavyMetalsPass: command.heavyMetalsPass ?? null,
        pesticidesPass: command.pesticidesPass ?? null,
        testedAt,
        recordedByUserId: tenantCtx.userId,
        createdAt: now,
      });

      const allCoas = [createdCoa, ...existingCoas].sort(
        compareLabCoaChronologicalDesc,
      );
      const chronologicallyLatest = allCoas[0]!;
      const holdTriggeredByFailedPanel =
        incomingHasFailure || hasExplicitCoaPanelFailure(chronologicallyLatest);
      const qapReleaseRevoked = lot.qapReleasedAt !== null && incomingHasFailure;

      const updatedLot = await tx.updateLotComplianceFields({
        organizationId: tenantCtx.organizationId,
        lotId: lot.id,
        expectedVersion: lot.version,
        labCoaStorageKey: chronologicallyLatest.coaStorageKey,
        complianceHold: holdTriggeredByFailedPanel ? true : lot.complianceHold,
        ...(qapReleaseRevoked
          ? { qapReleasedAt: null, qapReleasedByUserId: null }
          : {}),
      });

      const [{ thresholds }, lotEvents] = await Promise.all([
        resolveCannabisPolicyThresholds(tx, tenantCtx.organizationId),
        tx.listCanonicalEventsForLots(tenantCtx.organizationId, [lot.id]),
      ]);

      const establishedCtlsCategory = resolveLotEstablishedCtlsCategory({
        lot: updatedLot,
        events: lotEvents,
      });

      const lotSummary = buildComplianceLotOverviewSummary({
        lot: updatedLot,
        coaHistoryDesc: allCoas,
        establishedCtlsCategory,
        isCtlsCategoryEventEstablished: lotEvents.length > 0,
        maxContainerThcMg: thresholds.extractNonDiscreteContainerMaxThcMg,
        evaluatedAt: now,
      });

      const coaSummary = mapLabCoaRecordToSummary(createdCoa);
      const result: RecordLabCoaResult = {
        replayed: false,
        lot: lotSummary,
        coaRecord: coaSummary,
        holdTriggeredByFailedPanel,
        qapReleaseRevoked,
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'CannabisLot',
        entityId: lot.id,
        action: COMPLIANCE_REPORTING_AUDIT_ACTIONS.LAB_COA_RECORDED,
        previousState: {
          labCoaStorageKey: lot.labCoaStorageKey,
          complianceHold: lot.complianceHold,
          qapReleasedAt: lot.qapReleasedAt
            ? lot.qapReleasedAt.toISOString()
            : null,
          qapReleasedByUserId: lot.qapReleasedByUserId,
          version: lot.version,
        },
        nextState: {
          commandReceipt: {
            schemaVersion: COMPLIANCE_REPORTING_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: normalizedKey,
            action: 'record-coa',
            commandFingerprint,
            result,
          },
          coaRecord: coaSummary,
          holdTriggeredByFailedPanel,
          qapReleaseRevoked,
          revocationReason: qapReleaseRevoked
            ? 'POST_RELEASE_COA_PANEL_FAILURE'
            : null,
        },
        createdAt: now,
      });

      return result;
    });
  }

  public async updateRegulatoryMetadata(
    session: AuthSessionContext,
    rawCommand: unknown,
  ): Promise<UpdateRegulatoryMetadataResult> {
    assertCapability(session, 'FR-CAN-04:update');
    const command = parseUpdateRegulatoryMetadataCommand(rawCommand);
    const tenantCtx = toTenantExecutionContext(session);
    const normalizedKey = command.idempotencyKey.toLowerCase();

    let validatedPcpKey: string | null | undefined = command.pcpDocumentStorageKey;
    if (
      typeof command.pcpDocumentStorageKey === 'string' &&
      command.pcpDocumentStorageKey.trim().length > 0
    ) {
      validatedPcpKey = assertValidPrivateEvidenceKey(
        command.pcpDocumentStorageKey.trim(),
        tenantCtx.organizationId,
      );
    } else if (
      typeof command.pcpDocumentStorageKey === 'string' &&
      command.pcpDocumentStorageKey.trim().length === 0
    ) {
      validatedPcpKey = null;
    }

    const receiptAuditId = deriveIssue25ReceiptAuditId(
      tenantCtx.organizationId,
      normalizedKey,
    );
    const commandFingerprint = computeIssue25CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'update-regulatory-metadata',
      payload: {
        lotId: command.lotId.toLowerCase(),
        expectedVersion: command.expectedVersion,
        nncpNoticeId: toTriStateFingerprintValue(command.nncpNoticeId),
        nncpSubmittedAt: toTriStateFingerprintValue(command.nncpSubmittedAt),
        pcpDocumentStorageKey: toTriStateFingerprintValue(validatedPcpKey),
        pcpSha256Hash: toTriStateFingerprintValue(command.pcpSha256Hash),
        releaseProductClass: toTriStateFingerprintValue(
          command.releaseProductClass,
        ),
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replay = resolveReplayReceipt<UpdateRegulatoryMetadataResult>({
        existingReceipt,
        expectedAction: 'update-regulatory-metadata',
        expectedIdempotencyKey: normalizedKey,
        expectedFingerprint: commandFingerprint,
      });
      if (replay) {
        return {
          ...replay,
          replayed: true,
        };
      }

      const lot = await tx.lockLotForUpdate(tenantCtx.organizationId, {
        lotId: command.lotId,
      });
      if (!lot) {
        throw new ComplianceReportingError(
          'ENTITY_NOT_FOUND',
          `CannabisLot "${command.lotId}" not found.`,
        );
      }

      if (lot.qapReleasedAt !== null) {
        throw new ComplianceReportingError(
          'LOT_ALREADY_RELEASED',
          `Lot "${lot.lotBarcode}" is already QAP-released and its regulatory metadata cannot be altered without an audited QAP recall (setComplianceHold=true).`,
          { lotId: lot.id, qapReleasedAt: lot.qapReleasedAt.toISOString() },
        );
      }

      if (lot.version !== command.expectedVersion) {
        throw new ComplianceReportingError(
          'CONCURRENCY_CONFLICT',
          `Expected version ${command.expectedVersion}, found ${lot.version} on lot "${lot.lotBarcode}".`,
        );
      }

      const merged = resolveMergedRegulatoryMetadata({
        current: lot,
        incoming: {
          nncpNoticeId: command.nncpNoticeId,
          nncpSubmittedAt: command.nncpSubmittedAt,
          pcpDocumentStorageKey: validatedPcpKey,
          pcpSha256Hash: command.pcpSha256Hash,
          releaseProductClass: command.releaseProductClass,
        },
      });

      const [{ thresholds }, lotEvents, lotCoas] = await Promise.all([
        resolveCannabisPolicyThresholds(tx, tenantCtx.organizationId),
        tx.listCanonicalEventsForLots(tenantCtx.organizationId, [lot.id]),
        tx.listLabCoaRecordsForLot(tenantCtx.organizationId, lot.id),
      ]);

      const establishedCtlsCategory = resolveLotEstablishedCtlsCategory({
        lot,
        events: lotEvents,
      });

      if (merged.releaseProductClass !== null) {
        assertStageAndCtlsProductClassCompatible({
          lotId: lot.id,
          lotStage: lot.lotStage,
          establishedCtlsCategory:
            lotEvents.length > 0 ? establishedCtlsCategory : null,
          flowerMassTenthGrams: lot.flowerMassTenthGrams,
          nonFlowerMassTenthGrams: lot.nonFlowerMassTenthGrams,
          totalThcMg: lot.totalThcMg,
          productClass: merged.releaseProductClass,
        });
      }

      const updatedLot = await tx.updateLotComplianceFields({
        organizationId: tenantCtx.organizationId,
        lotId: lot.id,
        expectedVersion: lot.version,
        nncpNoticeId: merged.nncpNoticeId,
        nncpSubmittedAt: merged.nncpSubmittedAt,
        pcpDocumentStorageKey: merged.pcpDocumentStorageKey,
        pcpSha256Hash: merged.pcpSha256Hash,
        releaseProductClass: merged.releaseProductClass,
      });

      const now = this.clock.now();
      const sortedCoas = [...lotCoas].sort(compareLabCoaChronologicalDesc);
      const lotSummary = buildComplianceLotOverviewSummary({
        lot: updatedLot,
        coaHistoryDesc: sortedCoas,
        establishedCtlsCategory,
        isCtlsCategoryEventEstablished: lotEvents.length > 0,
        maxContainerThcMg: thresholds.extractNonDiscreteContainerMaxThcMg,
        evaluatedAt: now,
      });

      const result: UpdateRegulatoryMetadataResult = {
        replayed: false,
        lot: lotSummary,
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'CannabisLot',
        entityId: lot.id,
        action: COMPLIANCE_REPORTING_AUDIT_ACTIONS.REGULATORY_METADATA_UPDATED,
        previousState: {
          nncpNoticeId: lot.nncpNoticeId,
          nncpSubmittedAt: lot.nncpSubmittedAt
            ? lot.nncpSubmittedAt.toISOString()
            : null,
          pcpDocumentStorageKey: lot.pcpDocumentStorageKey,
          pcpSha256Hash: lot.pcpSha256Hash,
          releaseProductClass: lot.releaseProductClass,
          version: lot.version,
        },
        nextState: {
          commandReceipt: {
            schemaVersion: COMPLIANCE_REPORTING_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: normalizedKey,
            action: 'update-regulatory-metadata',
            commandFingerprint,
            result,
          },
          nncpNoticeId: updatedLot.nncpNoticeId,
          nncpSubmittedAt: updatedLot.nncpSubmittedAt
            ? updatedLot.nncpSubmittedAt.toISOString()
            : null,
          pcpDocumentStorageKey: updatedLot.pcpDocumentStorageKey,
          pcpSha256Hash: updatedLot.pcpSha256Hash,
          releaseProductClass: updatedLot.releaseProductClass,
          version: updatedLot.version,
        },
        createdAt: now,
      });

      return result;
    });
  }

  public async setComplianceHold(
    session: AuthSessionContext,
    rawCommand: unknown,
  ): Promise<SetComplianceHoldResult> {
    assertCapability(session, 'FR-CAN-04:sign-off');
    const command = parseSetComplianceHoldCommand(rawCommand);
    const tenantCtx = toTenantExecutionContext(session);
    const normalizedKey = command.idempotencyKey.toLowerCase();

    const receiptAuditId = deriveIssue25ReceiptAuditId(
      tenantCtx.organizationId,
      normalizedKey,
    );
    const commandFingerprint = computeIssue25CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'set-compliance-hold',
      payload: {
        lotId: command.lotId.toLowerCase(),
        expectedVersion: command.expectedVersion,
        complianceHold: command.complianceHold,
        reasonNote: command.reasonNote.trim(),
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replay = resolveReplayReceipt<SetComplianceHoldResult>({
        existingReceipt,
        expectedAction: 'set-compliance-hold',
        expectedIdempotencyKey: normalizedKey,
        expectedFingerprint: commandFingerprint,
      });
      if (replay) {
        return {
          ...replay,
          replayed: true,
        };
      }

      const lot = await tx.lockLotForUpdate(tenantCtx.organizationId, {
        lotId: command.lotId,
      });
      if (!lot) {
        throw new ComplianceReportingError(
          'ENTITY_NOT_FOUND',
          `CannabisLot "${command.lotId}" not found.`,
        );
      }

      if (lot.version !== command.expectedVersion) {
        throw new ComplianceReportingError(
          'CONCURRENCY_CONFLICT',
          `Expected version ${command.expectedVersion}, found ${lot.version} on lot "${lot.lotBarcode}".`,
        );
      }

      const sortedCoas = [
        ...(await tx.listLabCoaRecordsForLot(tenantCtx.organizationId, lot.id)),
      ].sort(compareLabCoaChronologicalDesc);
      const latestCoa = sortedCoas[0] ?? null;

      if (command.complianceHold === false) {
        if (lot.pathogenStatus === 'QUARANTINED_POSITIVE') {
          throw new DomainRuleError(
            'MOTHER_PATHOGEN_QUARANTINED',
            `Lot "${lot.lotBarcode}" is pathogen-quarantined (QUARANTINED_POSITIVE). Clear pathogen screening via FR-CAN-01 before lifting complianceHold.`,
            { lotId: lot.id, pathogenStatus: lot.pathogenStatus },
          );
        }
        if (latestCoa !== null && hasExplicitCoaPanelFailure(latestCoa)) {
          throw new DomainRuleError(
            'LAB_COA_PANEL_FAILED',
            `Cannot lift complianceHold on lot "${lot.lotBarcode}": chronologically latest Lab CoA (${latestCoa.coaCertificateNumber}) has a failed contaminant panel. Record a passing remediation CoA first.`,
            { lotId: lot.id, coaRecordId: latestCoa.id },
          );
        }
      }

      const wasPostReleaseRecall =
        command.complianceHold === true && lot.qapReleasedAt !== null;

      const updatedLot = await tx.updateLotComplianceFields({
        organizationId: tenantCtx.organizationId,
        lotId: lot.id,
        expectedVersion: lot.version,
        complianceHold: command.complianceHold,
        ...(command.complianceHold === true
          ? { qapReleasedAt: null, qapReleasedByUserId: null }
          : {}),
      });

      const [{ thresholds }, lotEvents] = await Promise.all([
        resolveCannabisPolicyThresholds(tx, tenantCtx.organizationId),
        tx.listCanonicalEventsForLots(tenantCtx.organizationId, [lot.id]),
      ]);
      const establishedCtlsCategory = resolveLotEstablishedCtlsCategory({
        lot: updatedLot,
        events: lotEvents,
      });

      const now = this.clock.now();
      const lotSummary = buildComplianceLotOverviewSummary({
        lot: updatedLot,
        coaHistoryDesc: sortedCoas,
        establishedCtlsCategory,
        isCtlsCategoryEventEstablished: lotEvents.length > 0,
        maxContainerThcMg: thresholds.extractNonDiscreteContainerMaxThcMg,
        evaluatedAt: now,
      });

      const result: SetComplianceHoldResult = {
        replayed: false,
        lot: lotSummary,
        wasPostReleaseRecall,
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'CannabisLot',
        entityId: lot.id,
        action: COMPLIANCE_REPORTING_AUDIT_ACTIONS.COMPLIANCE_HOLD_UPDATED,
        previousState: {
          complianceHold: lot.complianceHold,
          qapReleasedAt: lot.qapReleasedAt
            ? lot.qapReleasedAt.toISOString()
            : null,
          qapReleasedByUserId: lot.qapReleasedByUserId,
          version: lot.version,
        },
        nextState: {
          commandReceipt: {
            schemaVersion: COMPLIANCE_REPORTING_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: normalizedKey,
            action: 'set-compliance-hold',
            commandFingerprint,
            result,
          },
          complianceHold: updatedLot.complianceHold,
          wasPostReleaseRecall,
          previousQapReleasedAt: lot.qapReleasedAt
            ? lot.qapReleasedAt.toISOString()
            : null,
          previousQapReleasedByUserId: lot.qapReleasedByUserId,
          reasonNote: command.reasonNote.trim(),
        },
        createdAt: now,
      });

      return result;
    });
  }

  public async releaseLot(
    session: AuthSessionContext,
    rawCommand: unknown,
  ): Promise<ReleaseLotResult> {
    assertCapability(session, 'FR-CAN-04:sign-off');
    const command = parseReleaseLotCommand(rawCommand);
    const tenantCtx = toTenantExecutionContext(session);
    const normalizedKey = command.idempotencyKey.toLowerCase();

    const receiptAuditId = deriveIssue25ReceiptAuditId(
      tenantCtx.organizationId,
      normalizedKey,
    );
    const commandFingerprint = computeIssue25CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'release-lot',
      payload: {
        lotId: command.lotId.toLowerCase(),
        expectedVersion: command.expectedVersion,
        productClass: command.productClass ?? null,
        isNonDiscreteContainer: command.isNonDiscreteContainer ?? true,
        containerTotalThcMg:
          command.containerTotalThcMg !== undefined &&
          command.containerTotalThcMg !== null
            ? parseExactBigInt(
                command.containerTotalThcMg,
                'containerTotalThcMg',
              ).toString()
            : null,
        requireAllContaminantPanels: command.requireAllContaminantPanels === true,
        releaseNote: command.releaseNote?.trim() ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replay = resolveReplayReceipt<ReleaseLotResult>({
        existingReceipt,
        expectedAction: 'release-lot',
        expectedIdempotencyKey: normalizedKey,
        expectedFingerprint: commandFingerprint,
      });
      if (replay) {
        return {
          ...replay,
          replayed: true,
        };
      }

      const lot = await tx.lockLotForUpdate(tenantCtx.organizationId, {
        lotId: command.lotId,
      });
      if (!lot) {
        throw new ComplianceReportingError(
          'ENTITY_NOT_FOUND',
          `CannabisLot "${command.lotId}" not found.`,
        );
      }

      if (lot.version !== command.expectedVersion) {
        throw new ComplianceReportingError(
          'CONCURRENCY_CONFLICT',
          `Expected version ${command.expectedVersion}, found ${lot.version} on lot "${lot.lotBarcode}".`,
        );
      }

      if (lot.qapReleasedAt !== null) {
        throw new ComplianceReportingError(
          'LOT_ALREADY_RELEASED',
          `Lot "${lot.lotBarcode}" was already QAP-released at ${lot.qapReleasedAt.toISOString()}.`,
          { lotId: lot.id, qapReleasedAt: lot.qapReleasedAt.toISOString() },
        );
      }

      if (lot.pathogenStatus === 'QUARANTINED_POSITIVE') {
        throw new DomainRuleError(
          'MOTHER_PATHOGEN_QUARANTINED',
          `Lot "${lot.lotBarcode}" is quarantined (pathogenStatus = QUARANTINED_POSITIVE) and cannot be QAP-released.`,
          { lotId: lot.id, pathogenStatus: lot.pathogenStatus },
        );
      }

      if (
        lot.releaseProductClass !== null &&
        command.productClass !== undefined &&
        command.productClass !== null &&
        lot.releaseProductClass !== command.productClass
      ) {
        throw new ComplianceReportingError(
          'PRODUCT_CLASS_MISMATCH',
          `Lot "${lot.lotBarcode}" has stored releaseProductClass "${lot.releaseProductClass}", conflicting with requested "${command.productClass}".`,
        );
      }

      const effectiveProductClass: CannabisReleaseProductClass | null =
        command.productClass ??
        lot.releaseProductClass ??
        mapLotStageToReleaseProductClass(lot.lotStage);

      if (effectiveProductClass === null) {
        throw new ComplianceReportingError(
          'PRODUCT_CLASS_REQUIRED',
          `Lot "${lot.lotBarcode}" in stage PACKAGED_RETAIL_UNIT requires an explicit releaseProductClass before QAP release.`,
          { lotId: lot.id, lotStage: lot.lotStage },
        );
      }

      const [{ thresholds }, lotEvents, lotCoas] = await Promise.all([
        resolveCannabisPolicyThresholds(tx, tenantCtx.organizationId),
        tx.listCanonicalEventsForLots(tenantCtx.organizationId, [lot.id]),
        tx.listLabCoaRecordsForLot(tenantCtx.organizationId, lot.id),
      ]);

      const establishedCtlsCategory = resolveLotEstablishedCtlsCategory({
        lot,
        events: lotEvents,
      });

      assertStageAndCtlsProductClassCompatible({
        lotId: lot.id,
        lotStage: lot.lotStage,
        establishedCtlsCategory:
          lotEvents.length > 0 ? establishedCtlsCategory : null,
        flowerMassTenthGrams: lot.flowerMassTenthGrams,
        nonFlowerMassTenthGrams: lot.nonFlowerMassTenthGrams,
        totalThcMg: lot.totalThcMg,
        productClass: effectiveProductClass,
      });

      let containerTotalThcMg: bigint | null;
      if (
        command.containerTotalThcMg !== undefined &&
        command.containerTotalThcMg !== null
      ) {
        containerTotalThcMg = parseExactBigInt(
          command.containerTotalThcMg,
          'containerTotalThcMg',
        );
        if (
          effectiveProductClass === 'CANNABIS_EXTRACT' &&
          lot.totalThcMg !== null
        ) {
          if (
            lot.lotStage === 'PACKAGED_RETAIL_UNIT' &&
            lot.discreteUnits > 1
          ) {
            if (
              containerTotalThcMg * BigInt(lot.discreteUnits) <
              lot.totalThcMg
            ) {
              throw new ComplianceReportingError(
                'INVALID_COMPLIANCE_INPUT',
                `Declared containerTotalThcMg (${containerTotalThcMg.toString()} mg) * discreteUnits (${lot.discreteUnits}) cannot be less than lot totalThcMg (${lot.totalThcMg.toString()} mg).`,
              );
            }
          } else if (containerTotalThcMg < lot.totalThcMg) {
            throw new ComplianceReportingError(
              'INVALID_COMPLIANCE_INPUT',
              `Declared containerTotalThcMg (${containerTotalThcMg.toString()} mg) cannot be less than lot totalThcMg (${lot.totalThcMg.toString()} mg).`,
            );
          }
        }
      } else {
        containerTotalThcMg = lot.totalThcMg;
      }

      const sortedCoas = [...lotCoas].sort(compareLabCoaChronologicalDesc);
      const latestCoa = sortedCoas[0] ?? null;
      const now = this.clock.now();

      assertProductEligibleForRelease(
        {
          organizationId: tenantCtx.organizationId,
          lotId: lot.id,
          lotStage: lot.lotStage,
          productClass: effectiveProductClass,
          complianceHold: lot.complianceHold,
          evaluatedAt: now,
          nncpNoticeId: lot.nncpNoticeId,
          nncpSubmittedAt: lot.nncpSubmittedAt,
          pcpDocumentReference: lot.pcpDocumentStorageKey,
          isNonDiscreteContainer: command.isNonDiscreteContainer ?? true,
          containerTotalThcMg,
          coa: toCoaEvidenceInput(lot, latestCoa),
        },
        {
          maxContainerThcMg: thresholds.extractNonDiscreteContainerMaxThcMg,
          requireAllContaminantPanels:
            command.requireAllContaminantPanels === true,
        },
      );

      const updatedLot = await tx.updateLotComplianceFields({
        organizationId: tenantCtx.organizationId,
        lotId: lot.id,
        expectedVersion: lot.version,
        releaseProductClass: effectiveProductClass,
        qapReleasedAt: now,
        qapReleasedByUserId: tenantCtx.userId,
      });

      const lotSummary = buildComplianceLotOverviewSummary({
        lot: updatedLot,
        coaHistoryDesc: sortedCoas,
        establishedCtlsCategory,
        isCtlsCategoryEventEstablished: lotEvents.length > 0,
        maxContainerThcMg: thresholds.extractNonDiscreteContainerMaxThcMg,
        evaluatedAt: now,
      });

      const result: ReleaseLotResult = {
        replayed: false,
        lot: lotSummary,
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'CannabisLot',
        entityId: lot.id,
        action: COMPLIANCE_REPORTING_AUDIT_ACTIONS.QAP_LOT_RELEASED,
        previousState: {
          releaseProductClass: lot.releaseProductClass,
          qapReleasedAt: null,
          qapReleasedByUserId: null,
          version: lot.version,
        },
        nextState: {
          commandReceipt: {
            schemaVersion: COMPLIANCE_REPORTING_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: normalizedKey,
            action: 'release-lot',
            commandFingerprint,
            result,
          },
          releaseProductClass: updatedLot.releaseProductClass,
          qapReleasedAt: now.toISOString(),
          qapReleasedByUserId: tenantCtx.userId,
          latestCoaId: latestCoa?.id ?? null,
          releaseNote: command.releaseNote?.trim() ?? null,
        },
        createdAt: now,
      });

      return result;
    });
  }
}
