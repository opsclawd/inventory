import { randomUUID } from 'node:crypto';
import { OrganizationType } from '@prisma/client';
import { ZodError } from 'zod';
import { JsonPolicyConfigAdapter } from '@/core/config/policy-loader';
import {
  assertCannabisDestructionValid,
  type CtlsReportingClass,
  extractCannabisPolicyThresholds,
} from '@/core/domain/cannabis';
import type { IStoragePort, StorageAuditContext } from '@/core/ports/storage.port';
import {
  assertCapability,
  type AuthSessionContext,
  roleHasCapability,
  toTenantExecutionContext,
} from '@/modules/shared-ops/auth';
import { assertValidPrivateEvidenceKey, StorageError } from '@/modules/shared-ops/storage';
import {
  ALLOWED_DESTRUCTION_EVIDENCE_MIME_TYPES,
  assertDestructionStreamAllowedForLotStage,
  computeIssue24CommandFingerprint,
  deriveIssue24ReceiptAuditId,
  deriveScopedProductionCanonicalKey,
  type DestructionOverviewResult,
  type DestructionWitnessCandidate,
  mapDestructionLogToSummary,
  mapLotRecordToProductionSummary,
  MAX_DESTRUCTION_EVIDENCE_BYTES,
  normalizeAttestationStatement,
  parseExactBigInt,
  PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS,
  PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
  ProductionAndDestructionError,
  type ProductionAndDestructionRepository,
  type ProductionAndDestructionTx,
  type RecordDestructionCommand,
  RecordDestructionCommandSchema,
  type RecordDestructionResult,
  resolveImmutableLotCtlsCategory,
  resolveStageSubBalances,
  type StoredIssue24CommandReceipt,
  type UploadDestructionEvidenceResult,
} from './production-and-destruction.contracts';

export interface DestructionUseCaseDeps {
  readonly repository: ProductionAndDestructionRepository;
  readonly storage: Pick<IStoragePort, 'uploadPrivateEvidence'>;
  readonly clock?: { now(): Date };
  readonly idGenerator?: () => string;
}

function parseDestructionCommand(raw: unknown): RecordDestructionCommand {
  try {
    return RecordDestructionCommandSchema.parse(raw);
  } catch (err) {
    if (err instanceof ZodError) {
      throw new ProductionAndDestructionError(
        'INVALID_DESTRUCTION_INPUT',
        `Invalid record-destruction command: ${err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`,
      );
    }
    throw new ProductionAndDestructionError(
      'INVALID_DESTRUCTION_INPUT',
      'Invalid record-destruction command payload.',
    );
  }
}

export function assertDestructionReadCapability(
  session: AuthSessionContext,
): void {
  if (session.role === 'HUNTER_MECHANIC') {
    assertCapability(session, 'FR-CAN-03:witness');
    return;
  }
  assertCapability(session, 'FR-CAN-03');
}

function resolveReplayReceiptOrThrow(params: {
  readonly existingReceipt: StoredIssue24CommandReceipt | null;
  readonly hasConflictingEvent?: boolean;
  readonly expectedIdempotencyKey: string;
  readonly expectedFingerprint: string;
}): Record<string, unknown> | null {
  const { existingReceipt } = params;
  if (!existingReceipt) {
    if (params.hasConflictingEvent) {
      throw new ProductionAndDestructionError(
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key was already used by another destruction transaction.',
      );
    }
    return null;
  }
  if (
    existingReceipt.action !== 'record-destruction' ||
    existingReceipt.idempotencyKey !==
      params.expectedIdempotencyKey.toLowerCase() ||
    existingReceipt.commandFingerprint !== params.expectedFingerprint
  ) {
    throw new ProductionAndDestructionError(
      'IDEMPOTENCY_KEY_REUSED',
      'Idempotency-Key was already used with a different command action, actor, or payload.',
    );
  }
  return existingReceipt.result;
}

async function resolveDestructionPolicy(
  tx: ProductionAndDestructionTx,
  organizationId: string,
) {
  const org = await tx.readOrganizationRecord(organizationId);
  if (!org) {
    throw new ProductionAndDestructionError(
      'PRODUCTION_INTEGRITY_ERROR',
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
  const thresholds = extractCannabisPolicyThresholds(policy);

  return {
    organizationName: org.name,
    thresholds,
  };
}

async function verifyActiveWitnessUserOrThrow(
  tx: ProductionAndDestructionTx,
  organizationId: string,
  witnessUserId: string,
  primaryUserId: string,
  label: string,
): Promise<void> {
  if (witnessUserId.toLowerCase() === primaryUserId.toLowerCase()) {
    // Allow assertCannabisDestructionValid to emit deterministic DESTRUCTION_SELF_WITNESS_FORBIDDEN
    return;
  }
  const member = await tx.findActiveOrganizationMember(
    organizationId,
    witnessUserId,
  );
  if (
    !member ||
    !member.userIsActive ||
    !member.membershipIsActive ||
    !roleHasCapability(
      member.role,
      OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      'FR-CAN-03:witness',
    )
  ) {
    throw new ProductionAndDestructionError(
      'INVALID_WITNESS_USER',
      `${label} "${witnessUserId}" is not an active same-organization cannabis witness member.`,
      { witnessUserId, label },
    );
  }
}

/**
 * FR-CAN-03 Application Use Case:
 * Post-2025 `SOR/2025-45` 3-Stream Cannabis Destruction (`CULTIVATION_WASTE`,
 * `WHOLE_PLANTS`, `OTHER_CANNABIS`) with MFA `aal2` gate, active same-org witness
 * verification, stream-to-lot-stage enforcement, private R2 evidence validation,
 * exact 5-field CRA B300 deductions, and immutable `CannabisDestructionLog` +
 * `CanonicalInventoryEvent` ledger entries.
 */
export class DestructionUseCase {
  private readonly repository: ProductionAndDestructionRepository;
  private readonly storage: Pick<IStoragePort, 'uploadPrivateEvidence'>;
  private readonly clock: { now(): Date };
  private readonly idGenerator: () => string;

  public constructor(deps: DestructionUseCaseDeps) {
    this.repository = deps.repository;
    this.storage = deps.storage;
    this.clock = deps.clock ?? { now: () => new Date() };
    this.idGenerator = deps.idGenerator ?? (() => randomUUID());
  }

  public async getOverview(
    session: AuthSessionContext,
  ): Promise<DestructionOverviewResult> {
    assertDestructionReadCapability(session);
    const tenantCtx = toTenantExecutionContext(session);

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const [{ organizationName, thresholds }, logs, lots, members] =
        await Promise.all([
          resolveDestructionPolicy(tx, tenantCtx.organizationId),
          tx.listDestructionLogs(tenantCtx.organizationId),
          tx.listLots(tenantCtx.organizationId),
          tx.listActiveOrganizationMembers(tenantCtx.organizationId),
        ]);

      const lotCtlsMap = await tx.findLotEstablishedCtlsCategories(
        tenantCtx.organizationId,
        lots.map((l) => l.id),
      );

      const witnessCandidates: DestructionWitnessCandidate[] = members
        .filter(
          (m) =>
            m.userIsActive &&
            m.membershipIsActive &&
            roleHasCapability(
              m.role,
              OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
              'FR-CAN-03:witness',
            ),
        )
        .map((m) => ({
          userId: m.userId,
          fullName: m.fullName,
          role: m.role,
        }));

      return {
        organizationId: tenantCtx.organizationId,
        organizationName,
        requireSecondWitnessForExciseStampedDestruction:
          thresholds.requireSecondWitnessForExciseStampedDestruction,
        logs: logs.map(mapDestructionLogToSummary),
        lots: lots.map((lot) =>
          mapLotRecordToProductionSummary(
            lot,
            lotCtlsMap.get(lot.id) ?? null,
          ),
        ),
        witnessCandidates,
      };
    });
  }

  public async uploadDestructionEvidence(
    session: AuthSessionContext,
    input: {
      readonly evidence: Uint8Array;
      readonly contentType: string;
      readonly auditContext?: StorageAuditContext;
    },
  ): Promise<UploadDestructionEvidenceResult> {
    assertCapability(session, 'FR-CAN-03');
    const normalizedMime = input.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
    if (!ALLOWED_DESTRUCTION_EVIDENCE_MIME_TYPES.has(normalizedMime)) {
      throw new ProductionAndDestructionError(
        'INVALID_DESTRUCTION_INPUT',
        'Destruction evidence photo must be image/jpeg, image/png, image/webp, or application/pdf.',
      );
    }
    if (
      !(input.evidence instanceof Uint8Array) ||
      input.evidence.byteLength <= 0
    ) {
      throw new ProductionAndDestructionError(
        'INVALID_DESTRUCTION_INPUT',
        'Destruction evidence file must not be empty.',
      );
    }
    if (input.evidence.byteLength > MAX_DESTRUCTION_EVIDENCE_BYTES) {
      throw new ProductionAndDestructionError(
        'PAYLOAD_TOO_LARGE',
        `Destruction evidence file exceeds maximum size of ${MAX_DESTRUCTION_EVIDENCE_BYTES} bytes.`,
      );
    }

    return this.storage.uploadPrivateEvidence({
      actor: session,
      organizationId: session.activeOrganizationId,
      evidence: input.evidence,
      contentType: normalizedMime,
      auditContext: input.auditContext,
    });
  }

  public async recordDestruction(
    session: AuthSessionContext,
    rawCommand: RecordDestructionCommand,
  ): Promise<RecordDestructionResult> {
    assertCapability(session, 'FR-CAN-03');
    const command = parseDestructionCommand(rawCommand);
    if (!command.lotId && !command.lotBarcode) {
      throw new ProductionAndDestructionError(
        'INVALID_DESTRUCTION_INPUT',
        'Either lotId or lotBarcode is required.',
      );
    }

    const tenantCtx = toTenantExecutionContext(session);
    const now = this.clock.now();
    const normalizedActorUserId = tenantCtx.userId.toLowerCase();
    const normalizedWitnessUserId =
      typeof command.witnessUserId === 'string' &&
      command.witnessUserId.trim().length > 0
        ? command.witnessUserId.trim().toLowerCase()
        : null;
    const normalizedSecondWitnessUserId =
      typeof command.secondWitnessUserId === 'string' &&
      command.secondWitnessUserId.trim().length > 0
        ? command.secondWitnessUserId.trim().toLowerCase()
        : null;

    const rawPhotoKey =
      typeof command.evidencePhotoStorageKey === 'string' &&
      command.evidencePhotoStorageKey.trim().length > 0
        ? command.evidencePhotoStorageKey.trim()
        : null;

    // Unconditional private R2 evidence key validation across ALL streams whenever non-null
    if (rawPhotoKey !== null) {
      assertValidPrivateEvidenceKey(rawPhotoKey, tenantCtx.organizationId);
    } else if (
      command.evidencePhotoStorageKey !== undefined &&
      command.evidencePhotoStorageKey !== null &&
      command.evidencePhotoStorageKey.length > 0 &&
      command.evidencePhotoStorageKey.trim().length === 0
    ) {
      // Whitespace-only non-empty key fails closed as invalid private evidence key
      throw new StorageError(
        'STORAGE_KEY_FORBIDDEN',
        'Storage key cannot be whitespace-only.',
      );
    }

    const attestationStatement = normalizeAttestationStatement(
      command.attestationStatement,
    );

    const destroyedMass =
      command.destroyedNetMassTenthGrams !== undefined &&
      command.destroyedNetMassTenthGrams !== null
        ? parseExactBigInt(
            command.destroyedNetMassTenthGrams,
            'destroyedNetMassTenthGrams',
          )
        : null;
    const reqFlower =
      command.destroyedFlowerMassTenthGrams !== undefined &&
      command.destroyedFlowerMassTenthGrams !== null
        ? parseExactBigInt(
            command.destroyedFlowerMassTenthGrams,
            'destroyedFlowerMassTenthGrams',
          )
        : undefined;
    const reqNonFlower =
      command.destroyedNonFlowerMassTenthGrams !== undefined &&
      command.destroyedNonFlowerMassTenthGrams !== null
        ? parseExactBigInt(
            command.destroyedNonFlowerMassTenthGrams,
            'destroyedNonFlowerMassTenthGrams',
          )
        : undefined;
    const reqThc =
      command.destroyedTotalThcMg !== undefined
        ? command.destroyedTotalThcMg === null
          ? null
          : parseExactBigInt(
              command.destroyedTotalThcMg,
              'destroyedTotalThcMg',
            )
        : undefined;

    const receiptAuditId = deriveIssue24ReceiptAuditId(
      tenantCtx.organizationId,
      command.idempotencyKey,
    );
    const fingerprint = computeIssue24CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: normalizedActorUserId,
      action: 'record-destruction',
      payload: {
        lotId: command.lotId?.toLowerCase() ?? null,
        lotBarcode: command.lotBarcode?.toUpperCase() ?? null,
        destructionStream: command.destructionStream,
        destroyedNetMassTenthGrams: destroyedMass?.toString() ?? null,
        destroyedFlowerMassTenthGrams: reqFlower?.toString() ?? null,
        destroyedNonFlowerMassTenthGrams: reqNonFlower?.toString() ?? null,
        destroyedTotalThcMg: reqThc?.toString() ?? null,
        destroyedPlantCount: command.destroyedPlantCount ?? null,
        destroyedDiscreteUnits: command.destroyedDiscreteUnits ?? null,
        destructionReason: command.destructionReason,
        destructionMethod: command.destructionMethod,
        attestationStatement,
        evidencePhotoStorageKey: rawPhotoKey,
        witnessUserId: normalizedWitnessUserId,
        secondWitnessUserId: normalizedSecondWitnessUserId,
        isExciseStamped: command.isExciseStamped ?? false,
      },
    });
    const scopedCanonicalKey = deriveScopedProductionCanonicalKey(
      tenantCtx.organizationId,
      'DESTRUCTION',
      command.idempotencyKey,
    );

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const existingCanonical = await tx.findCanonicalEventByIdempotencyKey(
        tenantCtx.organizationId,
        scopedCanonicalKey,
      );
      const replayed = resolveReplayReceiptOrThrow({
        existingReceipt,
        hasConflictingEvent: existingCanonical !== null,
        expectedIdempotencyKey: command.idempotencyKey,
        expectedFingerprint: fingerprint,
      });
      if (replayed) {
        return {
          ...(replayed as unknown as RecordDestructionResult),
          replayed: true,
        };
      }

      const { thresholds } = await resolveDestructionPolicy(
        tx,
        tenantCtx.organizationId,
      );

      // Rank 3: Target CannabisLot FOR UPDATE lock
      const lot = await tx.findLotForUpdate(tenantCtx.organizationId, {
        lotId: command.lotId,
        lotBarcode: command.lotBarcode,
      });
      if (!lot) {
        throw new ProductionAndDestructionError(
          'ENTITY_NOT_FOUND',
          'Target CannabisLot for destruction not found.',
        );
      }

      assertDestructionStreamAllowedForLotStage(
        command.destructionStream,
        lot.lotStage,
        lot.trackingUnit,
      );

      if (normalizedWitnessUserId) {
        await verifyActiveWitnessUserOrThrow(
          tx,
          tenantCtx.organizationId,
          normalizedWitnessUserId,
          normalizedActorUserId,
          'witnessUserId',
        );
      }
      if (normalizedSecondWitnessUserId) {
        await verifyActiveWitnessUserOrThrow(
          tx,
          tenantCtx.organizationId,
          normalizedSecondWitnessUserId,
          normalizedActorUserId,
          'secondWitnessUserId',
        );
      }

      const domainResult = assertCannabisDestructionValid(
        {
          organizationId: tenantCtx.organizationId,
          lotId: lot.id,
          destructionStream: command.destructionStream,
          destroyedNetMassTenthGrams: destroyedMass,
          destroyedPlantCount: command.destroyedPlantCount ?? null,
          destructionReason: command.destructionReason,
          destructionMethod: command.destructionMethod,
          primaryUserId: normalizedActorUserId,
          primaryUserOrganizationId: tenantCtx.organizationId,
          witnessUserId: normalizedWitnessUserId,
          witnessUserOrganizationId: normalizedWitnessUserId
            ? tenantCtx.organizationId
            : undefined,
          secondWitnessUserId: normalizedSecondWitnessUserId,
          secondWitnessUserOrganizationId: normalizedSecondWitnessUserId
            ? tenantCtx.organizationId
            : undefined,
          isExciseStamped: command.isExciseStamped === true,
          evidencePhotoStorageKey: rawPhotoKey,
        },
        {
          requireEvidencePhoto: true,
          requireSecondWitnessForExciseStampedDestruction:
            thresholds.requireSecondWitnessForExciseStampedDestruction,
        },
      );

      const logId = this.idGenerator().toLowerCase();
      let updatedLot = lot;
      let canonicalEventId: string | null = null;
      let ctlsCategory: CtlsReportingClass | null = null;

      if (command.destructionStream === 'CULTIVATION_WASTE') {
        const createdLog = await tx.createDestructionLog({
          id: logId,
          organizationId: tenantCtx.organizationId,
          lotId: lot.id,
          destructionStream: 'CULTIVATION_WASTE',
          destroyedNetMassTenthGrams: null,
          destroyedPlantCount: null,
          destructionReason: command.destructionReason.trim(),
          destructionMethod: command.destructionMethod.trim(),
          attestationStatement,
          evidencePhotoStorageKey: rawPhotoKey,
          primaryUserId: normalizedActorUserId,
          witnessUserId: normalizedWitnessUserId,
          secondWitnessUserId: normalizedSecondWitnessUserId,
          destroyedAt: now,
        });

        const lotCtlsMap = await tx.findLotEstablishedCtlsCategories(
          tenantCtx.organizationId,
          [lot.id],
        );

        const result: RecordDestructionResult = {
          replayed: false,
          log: mapDestructionLogToSummary(createdLog),
          updatedLot: mapLotRecordToProductionSummary(
            updatedLot,
            lotCtlsMap.get(lot.id) ?? null,
          ),
          canonicalInventoryEventId: null,
          requiredWitnessCount: domainResult.requiredWitnessCount,
          requiresSection229Record: domainResult.requiresSection229Record,
          requiresCtlsDestructionReporting:
            domainResult.requiresCtlsDestructionReporting,
          boundaryKind: 'STATUTORY_HEALTH_CANADA_SOR_2025_45',
        };

        await tx.createAuditLog({
          id: receiptAuditId,
          organizationId: tenantCtx.organizationId,
          actorUserId: tenantCtx.userId,
          entityType: 'CannabisDestructionLog',
          entityId: createdLog.id,
          action: PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.DESTRUCTION_RECORDED,
          previousState: null,
          nextState: {
            destructionStream: 'CULTIVATION_WASTE',
            commandReceipt: {
              schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
              idempotencyKey: command.idempotencyKey.toLowerCase(),
              action: 'record-destruction',
              commandFingerprint: fingerprint,
              result,
            },
          },
        });

        return result;
      }

      if (command.destructionStream === 'WHOLE_PLANTS') {
        const deducted = resolveStageSubBalances({
          mode: 'DEDUCTION',
          lot,
          deltaMassTenthGrams: 0n,
          deltaDiscreteUnits: command.destroyedPlantCount!,
        });

        const priorCtlsMap = await tx.findLotEstablishedCtlsCategories(
          tenantCtx.organizationId,
          [lot.id],
        );
        ctlsCategory = resolveImmutableLotCtlsCategory({
          lotId: lot.id,
          lotStage: lot.lotStage,
          priorCtlsCategory: priorCtlsMap.get(lot.id) ?? null,
          flowerMassTenthGrams: 0n,
          nonFlowerMassTenthGrams: 0n,
          totalThcMg: null,
        });

        updatedLot = await tx.updateLotBalancesAndFlags({
          organizationId: tenantCtx.organizationId,
          lotId: lot.id,
          expectedVersion: lot.version,
          discreteUnits: lot.discreteUnits - deducted.discreteUnits,
          netMassTenthGrams: lot.netMassTenthGrams,
          flowerMassTenthGrams: lot.flowerMassTenthGrams,
          nonFlowerMassTenthGrams: lot.nonFlowerMassTenthGrams,
          totalThcMg: lot.totalThcMg,
          isGrownOnSite: lot.isGrownOnSite,
          roomCode: lot.roomCode,
          complianceHold: lot.complianceHold,
        });

        const createdLog = await tx.createDestructionLog({
          id: logId,
          organizationId: tenantCtx.organizationId,
          lotId: lot.id,
          destructionStream: 'WHOLE_PLANTS',
          destroyedNetMassTenthGrams: null,
          destroyedPlantCount: deducted.discreteUnits,
          destructionReason: command.destructionReason.trim(),
          destructionMethod: command.destructionMethod.trim(),
          attestationStatement,
          evidencePhotoStorageKey: rawPhotoKey,
          primaryUserId: normalizedActorUserId,
          witnessUserId: normalizedWitnessUserId!,
          secondWitnessUserId: normalizedSecondWitnessUserId,
          destroyedAt: now,
        });

        const canonicalEvent = await tx.createCanonicalInventoryEvent({
          id: this.idGenerator().toLowerCase(),
          organizationId: tenantCtx.organizationId,
          cannabisLotId: lot.id,
          productionRunId: null,
          destructionLogId: createdLog.id,
          eventType: 'DESTRUCTION_DISPOSAL',
          ctlsReportingCategory: ctlsCategory,
          netMassTenthGrams: 0n,
          flowerMassTenthGrams: 0n,
          nonFlowerMassTenthGrams: 0n,
          discreteUnits: -deducted.discreteUnits,
          totalThcMg: null,
          reversesCanonicalEventId: null,
          reasonNote: `WHOLE_PLANTS destruction (${deducted.discreteUnits} plants): ${command.destructionReason.trim()}`,
          recordedByUserId: tenantCtx.userId,
          idempotencyKey: scopedCanonicalKey,
          occurredAt: now,
        });
        canonicalEventId = canonicalEvent.id;

        const hydratedLog = {
          ...createdLog,
          canonicalEventId,
          ctlsReportingCategory: ctlsCategory,
        };

        const result: RecordDestructionResult = {
          replayed: false,
          log: mapDestructionLogToSummary(hydratedLog),
          updatedLot: mapLotRecordToProductionSummary(updatedLot, ctlsCategory),
          canonicalInventoryEventId: canonicalEventId,
          requiredWitnessCount: domainResult.requiredWitnessCount,
          requiresSection229Record: domainResult.requiresSection229Record,
          requiresCtlsDestructionReporting:
            domainResult.requiresCtlsDestructionReporting,
          boundaryKind: 'STATUTORY_HEALTH_CANADA_SOR_2025_45',
        };

        await tx.createAuditLog({
          id: receiptAuditId,
          organizationId: tenantCtx.organizationId,
          actorUserId: tenantCtx.userId,
          entityType: 'CannabisDestructionLog',
          entityId: createdLog.id,
          action: PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.DESTRUCTION_RECORDED,
          previousState: { discreteUnits: lot.discreteUnits },
          nextState: {
            destructionStream: 'WHOLE_PLANTS',
            canonicalEventId,
            commandReceipt: {
              schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
              idempotencyKey: command.idempotencyKey.toLowerCase(),
              action: 'record-destruction',
              commandFingerprint: fingerprint,
              result,
            },
          },
        });

        return result;
      }

      // OTHER_CANNABIS
      const deducted = resolveStageSubBalances({
        mode: 'DEDUCTION',
        lot,
        deltaMassTenthGrams: destroyedMass!,
        deltaFlowerMassTenthGrams: reqFlower,
        deltaNonFlowerMassTenthGrams: reqNonFlower,
        deltaTotalThcMg: reqThc,
        deltaDiscreteUnits: command.destroyedDiscreteUnits,
        requireDiscreteUnitsOnPackaged: true,
        discreteUnitsErrorCode: 'DESTRUCTION_DISCRETE_UNITS_REQUIRED',
      });

      const priorCtlsMap = await tx.findLotEstablishedCtlsCategories(
        tenantCtx.organizationId,
        [lot.id],
      );
      ctlsCategory = resolveImmutableLotCtlsCategory({
        lotId: lot.id,
        lotStage: lot.lotStage,
        priorCtlsCategory: priorCtlsMap.get(lot.id) ?? null,
        flowerMassTenthGrams: lot.flowerMassTenthGrams,
        nonFlowerMassTenthGrams: lot.nonFlowerMassTenthGrams,
        totalThcMg: lot.totalThcMg,
      });

      const nextThc =
        lot.totalThcMg !== null
          ? lot.totalThcMg - (deducted.totalThcMg ?? 0n)
          : null;

      updatedLot = await tx.updateLotBalancesAndFlags({
        organizationId: tenantCtx.organizationId,
        lotId: lot.id,
        expectedVersion: lot.version,
        discreteUnits: lot.discreteUnits - deducted.discreteUnits,
        netMassTenthGrams: lot.netMassTenthGrams - deducted.netMassTenthGrams,
        flowerMassTenthGrams:
          lot.flowerMassTenthGrams - deducted.flowerMassTenthGrams,
        nonFlowerMassTenthGrams:
          lot.nonFlowerMassTenthGrams - deducted.nonFlowerMassTenthGrams,
        totalThcMg: nextThc,
        isGrownOnSite: lot.isGrownOnSite,
        roomCode: lot.roomCode,
        complianceHold: lot.complianceHold,
      });

      const createdLog = await tx.createDestructionLog({
        id: logId,
        organizationId: tenantCtx.organizationId,
        lotId: lot.id,
        destructionStream: 'OTHER_CANNABIS',
        destroyedNetMassTenthGrams: deducted.netMassTenthGrams,
        destroyedPlantCount: null,
        destructionReason: command.destructionReason.trim(),
        destructionMethod: command.destructionMethod.trim(),
        attestationStatement,
        evidencePhotoStorageKey: rawPhotoKey,
        primaryUserId: normalizedActorUserId,
        witnessUserId: normalizedWitnessUserId!,
        secondWitnessUserId: normalizedSecondWitnessUserId,
        destroyedAt: now,
      });

      const canonicalEvent = await tx.createCanonicalInventoryEvent({
        id: this.idGenerator().toLowerCase(),
        organizationId: tenantCtx.organizationId,
        cannabisLotId: lot.id,
        productionRunId: null,
        destructionLogId: createdLog.id,
        eventType: 'DESTRUCTION_DISPOSAL',
        ctlsReportingCategory: ctlsCategory,
        netMassTenthGrams: -deducted.netMassTenthGrams,
        flowerMassTenthGrams: -deducted.flowerMassTenthGrams,
        nonFlowerMassTenthGrams: -deducted.nonFlowerMassTenthGrams,
        discreteUnits: -deducted.discreteUnits,
        totalThcMg: deducted.totalThcMg !== null ? -deducted.totalThcMg : null,
        reversesCanonicalEventId: null,
        reasonNote: `OTHER_CANNABIS destruction (${deducted.netMassTenthGrams.toString()} tenth-grams): ${command.destructionReason.trim()}`,
        recordedByUserId: tenantCtx.userId,
        idempotencyKey: scopedCanonicalKey,
        occurredAt: now,
      });
      canonicalEventId = canonicalEvent.id;

      const hydratedLog = {
        ...createdLog,
        canonicalEventId,
        ctlsReportingCategory: ctlsCategory,
      };

      const result: RecordDestructionResult = {
        replayed: false,
        log: mapDestructionLogToSummary(hydratedLog),
        updatedLot: mapLotRecordToProductionSummary(updatedLot, ctlsCategory),
        canonicalInventoryEventId: canonicalEventId,
        requiredWitnessCount: domainResult.requiredWitnessCount,
        requiresSection229Record: domainResult.requiresSection229Record,
        requiresCtlsDestructionReporting:
          domainResult.requiresCtlsDestructionReporting,
        boundaryKind: 'STATUTORY_HEALTH_CANADA_SOR_2025_45',
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'CannabisDestructionLog',
        entityId: createdLog.id,
        action: PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.DESTRUCTION_RECORDED,
        previousState: {
          netMassTenthGrams: lot.netMassTenthGrams.toString(),
          discreteUnits: lot.discreteUnits,
        },
        nextState: {
          destructionStream: 'OTHER_CANNABIS',
          canonicalEventId,
          commandReceipt: {
            schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: command.idempotencyKey.toLowerCase(),
            action: 'record-destruction',
            commandFingerprint: fingerprint,
            result,
          },
        },
      });

      return result;
    });
  }
}
