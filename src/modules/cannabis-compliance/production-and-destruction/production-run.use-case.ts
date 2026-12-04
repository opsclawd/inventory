import { randomUUID } from 'node:crypto';
import type { CannabisLotStage } from '@prisma/client';
import { ZodError } from 'zod';
import { JsonPolicyConfigAdapter } from '@/core/config/policy-loader';
import { DomainRuleError } from '@/core/domain';
import {
  assertMicroProcessingWithinCap,
  assertProductionRunFinalizable,
  assertProductionRunMutable,
  type CtlsReportingClass,
  evaluateMicroProcessingAnnualCap,
  extractCannabisPolicyThresholds,
  formatTenthGramsAsKg,
  type MicroProcessingLedgerEntry,
  type QapSignOffInput,
  validateProductionRunTransition,
} from '@/core/domain/cannabis';
import {
  assertCapability,
  type AuthSessionContext,
  toTenantExecutionContext,
} from '@/modules/shared-ops/auth';
import {
  LocationCustodyError,
  type LocationZoningService,
} from '@/modules/shared-ops/locations-qr/location-zoning.service';
import {
  buildCanonicalLotBarcode,
  buildCanonicalRunNumber,
  CanonicalEventReversalCommandSchema,
  COMPENSATING_REASON_MIN_LENGTH,
  type CompensatingCorrectionResult,
  computeIssue24CommandFingerprint,
  computeSchedule3DriedEquivTenthGrams,
  type CreateProductionRunCommand,
  CreateProductionRunCommandSchema,
  type CreateProductionRunResult,
  deriveCommonInputRoomCode,
  deriveIssue24ReceiptAuditId,
  deriveScopedProductionCanonicalKey,
  EXTRACT_LOT_STAGES,
  type FinalizeProductionRunCommand,
  FinalizeProductionRunCommandSchema,
  type FinalizeProductionRunResult,
  type LockedProductionLotRecord,
  type LockedProductionStorageLocation,
  mapCanonicalEventToSummary,
  mapLotRecordToProductionSummary,
  mapProductionRunRecordToSummary,
  type MicroProcessingCapMeterSummary,
  type MutateProductionRunResult,
  parseExactBigInt,
  parseIsoTimestampOrThrow,
  PLANT_TRACKED_LOT_STAGES,
  PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS,
  PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
  ProductionAndDestructionError,
  type ProductionAndDestructionRepository,
  type ProductionAndDestructionTx,
  type ProductionOverviewResult,
  type ProductionRunRecord,
  type RecordCompensatingCorrectionCommand,
  RecordCompensatingCorrectionCommandSchema,
  type RecordHarvestIntakeCommand,
  RecordHarvestIntakeCommandSchema,
  type RecordHarvestIntakeResult,
  type RemoveRunInputCommand,
  RemoveRunInputCommandSchema,
  type RemoveRunOutputCommand,
  RemoveRunOutputCommandSchema,
  resolveHarvestIntakeRoomCode,
  resolveImmutableLotCtlsCategory,
  resolveProductionOutputRoomCode,
  resolveStageSubBalances,
  ReversalProductionRunCommandSchema,
  RUN_OUTPUT_ALLOWED_STAGES,
  type StageFiveFieldBalances,
  type StartProductionRunCommand,
  StartProductionRunCommandSchema,
  type StoredIssue24CommandReceipt,
  type TimestampProvenanceSource,
  type UpsertRunInputCommand,
  UpsertRunInputCommandSchema,
  type UpsertRunOutputCommand,
  UpsertRunOutputCommandSchema,
  type VoidProductionRunCommand,
  VoidProductionRunCommandSchema,
} from './production-and-destruction.contracts';

export interface ProductionRunUseCaseDeps {
  readonly repository: ProductionAndDestructionRepository;
  readonly zoningService: LocationZoningService;
  readonly clock?: { now(): Date };
  readonly idGenerator?: () => string;
}

function parseWithSchema<T>(
  schema: { parse(input: unknown): T },
  raw: unknown,
  label: string,
): T {
  try {
    return schema.parse(raw);
  } catch (err) {
    if (err instanceof ZodError) {
      throw new ProductionAndDestructionError(
        'INVALID_PRODUCTION_INPUT',
        `Invalid ${label}: ${err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`,
      );
    }
    throw new ProductionAndDestructionError(
      'INVALID_PRODUCTION_INPUT',
      `Invalid ${label} payload.`,
    );
  }
}

export function assertProductionRunReadCapability(
  session: AuthSessionContext,
): void {
  if (
    session.role === 'ARCHITECT_CFO' ||
    session.role === 'CANNABIS_QAP_COMPLIANCE'
  ) {
    assertCapability(session, 'FR-CAN-02:read');
    return;
  }
  assertCapability(session, 'FR-CAN-02');
}

export function assertProductionRunExecuteCapability(
  session: AuthSessionContext,
  verb: 'create' | 'update',
): void {
  if (
    session.role === 'ARCHITECT_CFO' ||
    session.role === 'CANNABIS_QAP_COMPLIANCE'
  ) {
    assertCapability(
      session,
      verb === 'create' ? 'FR-CAN-02:create' : 'FR-CAN-02:update',
    );
    return;
  }
  assertCapability(session, 'FR-CAN-02');
}

export function assertProductionRunQapOrCfoAuthority(
  session: AuthSessionContext,
): void {
  if (session.role === 'CANNABIS_QAP_COMPLIANCE') {
    assertCapability(session, 'FR-CAN-02:verify-variance');
    return;
  }
  if (session.role === 'ARCHITECT_CFO') {
    assertCapability(session, 'FR-CAN-02:audit');
    return;
  }
  assertCapability(session, 'FR-CAN-02:verify-variance');
}

function resolveReplayReceiptOrThrow(params: {
  readonly existingReceipt: StoredIssue24CommandReceipt | null;
  readonly hasConflictingEvent?: boolean;
  readonly expectedAction: StoredIssue24CommandReceipt['action'];
  readonly expectedIdempotencyKey: string;
  readonly expectedFingerprint: string;
}): Record<string, unknown> | null {
  const { existingReceipt } = params;
  if (!existingReceipt) {
    if (params.hasConflictingEvent) {
      throw new ProductionAndDestructionError(
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key was already used by another transaction.',
      );
    }
    return null;
  }
  if (
    existingReceipt.action !== params.expectedAction ||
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

async function resolveOrgPolicyAndThresholds(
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
    policy,
    thresholds,
  };
}

async function resolveCannabisDestinationOrFailClosed(
  tx: ProductionAndDestructionTx,
  organizationId: string,
  lookup: {
    readonly storageLocationId?: string;
    readonly locationBarcode?: string;
  },
): Promise<LockedProductionStorageLocation> {
  const normalizedBarcode = lookup.locationBarcode?.trim().toUpperCase();
  if (!lookup.storageLocationId && !normalizedBarcode) {
    throw new ProductionAndDestructionError(
      'INVALID_PRODUCTION_INPUT',
      'Either storageLocationId or locationBarcode is required.',
    );
  }

  const location = await tx.findStorageLocationForUpdate(organizationId, {
    storageLocationId: lookup.storageLocationId,
    locationBarcode: normalizedBarcode,
  });

  if (!location) {
    throw new LocationCustodyError(
      'SITE_ZONING_VIOLATION',
      'Destination storage location is unavailable or violates site zoning (RULE-ZONE-001).',
    );
  }

  if (
    normalizedBarcode &&
    location.fullQrBarcode.toUpperCase() !== normalizedBarcode
  ) {
    throw new ProductionAndDestructionError(
      'INVALID_PRODUCTION_INPUT',
      'Provided storageLocationId and locationBarcode refer to different locations.',
    );
  }

  return location;
}

function buildMicroProcessingEntriesForRun(params: {
  readonly run: ProductionRunRecord;
  readonly calendarYear: number;
  readonly lotCtlsMap: ReadonlyMap<string, CtlsReportingClass>;
  readonly lockedLotOverrides?: ReadonlyMap<string, LockedProductionLotRecord>;
}): MicroProcessingLedgerEntry[] {
  return params.run.inputs.map((input) => {
    const lockedLot = params.lockedLotOverrides?.get(input.sourceLotId);
    const lotStage = lockedLot?.lotStage ?? input.sourceLotStage;
    const isGrownOnSite = lockedLot?.isGrownOnSite ?? input.sourceIsGrownOnSite;
    const lotTotalThcMg =
      lockedLot !== undefined ? lockedLot.totalThcMg : input.sourceLotTotalThcMg;
    const ctlsCategory = params.lotCtlsMap.get(input.sourceLotId) ?? null;

    const driedEquiv = computeSchedule3DriedEquivTenthGrams({
      lotStage,
      consumedMassTenthGrams: input.consumedMassTenthGrams,
      consumedTotalThcMg: input.consumedTotalThcMg,
      lotTotalThcMg,
      ctlsReportingCategory: ctlsCategory,
    });

    return {
      entryId: `${params.run.id}:${input.sourceLotId}`,
      organizationId: params.run.organizationId,
      calendarYear: params.calendarYear,
      driedEquivalentMassTenthGrams: driedEquiv.driedEquivalentMassTenthGrams,
      isGrownOnSite,
      isNonPlantNonSeed: driedEquiv.isNonPlantNonSeed,
    };
  });
}

function toCapMeterSummary(
  evalResult: ReturnType<typeof evaluateMicroProcessingAnnualCap>,
): MicroProcessingCapMeterSummary {
  return {
    organizationId: evalResult.organizationId,
    calendarYear: evalResult.calendarYear,
    timestampBasis: 'UTC_COMPLETED_AT',
    annualCapTenthGrams: evalResult.annualCapTenthGrams.toString(),
    annualCapKg: formatTenthGramsAsKg(evalResult.annualCapTenthGrams),
    onSiteGrownTenthGrams: evalResult.onSiteGrownTenthGrams.toString(),
    externalSourcedTenthGrams: evalResult.externalSourcedTenthGrams.toString(),
    totalDriedEquivTenthGrams: evalResult.totalDriedEquivTenthGrams.toString(),
    totalDriedEquivKg: formatTenthGramsAsKg(
      evalResult.totalDriedEquivTenthGrams,
    ),
    remainingCapTenthGrams:
      evalResult.remainingCapTenthGrams !== null
        ? evalResult.remainingCapTenthGrams.toString()
        : null,
    remainingCapKg:
      evalResult.remainingCapTenthGrams !== null
        ? formatTenthGramsAsKg(evalResult.remainingCapTenthGrams)
        : null,
    externalEntryCount: evalResult.externalEntryCount,
    s21_3ExemptionApplies: evalResult.s21_3ExemptionApplies,
    exceedsCap: evalResult.exceedsCap,
  };
}

function collectRunLotIds(runs: readonly ProductionRunRecord[]): string[] {
  const ids = new Set<string>();
  for (const run of runs) {
    for (const input of run.inputs) {
      ids.add(input.sourceLotId);
    }
    for (const output of run.outputs) {
      ids.add(output.outputLotId);
    }
  }
  return [...ids];
}

function assertExistingOutputLotCreditCompatible(params: {
  readonly outputLot: LockedProductionLotRecord;
  readonly added: StageFiveFieldBalances;
  readonly priorCtlsCategory: CtlsReportingClass | null;
  readonly requestedCtlsCategory?: CtlsReportingClass | null;
}): CtlsReportingClass {
  const { outputLot, added, priorCtlsCategory, requestedCtlsCategory } = params;

  if (
    !RUN_OUTPUT_ALLOWED_STAGES.includes(
      outputLot.lotStage as (typeof RUN_OUTPUT_ALLOWED_STAGES)[number],
    )
  ) {
    throw new ProductionAndDestructionError(
      'INVALID_PRODUCTION_INPUT',
      `Lot "${outputLot.lotBarcode}" has stage "${outputLot.lotStage}" which cannot be used as a production run output.`,
      { lotId: outputLot.id, lotStage: outputLot.lotStage },
    );
  }

  const combinedNet = outputLot.netMassTenthGrams + added.netMassTenthGrams;
  const combinedFlower =
    outputLot.flowerMassTenthGrams + added.flowerMassTenthGrams;
  const combinedNonFlower =
    outputLot.nonFlowerMassTenthGrams + added.nonFlowerMassTenthGrams;
  const combinedUnits = outputLot.discreteUnits + added.discreteUnits;
  const combinedThc =
    added.totalThcMg !== null
      ? (outputLot.totalThcMg ?? 0n) + added.totalThcMg
      : outputLot.totalThcMg;

  resolveStageSubBalances({
    mode: 'ADDITION',
    lotStage: outputLot.lotStage,
    netMassTenthGrams: combinedNet,
    flowerMassTenthGrams: combinedFlower,
    nonFlowerMassTenthGrams: combinedNonFlower,
    totalThcMg: combinedThc,
    discreteUnits: combinedUnits,
    requirePositiveYield: true,
  });

  return resolveImmutableLotCtlsCategory({
    lotId: outputLot.id,
    lotStage: outputLot.lotStage,
    priorCtlsCategory,
    flowerMassTenthGrams: added.flowerMassTenthGrams,
    nonFlowerMassTenthGrams: added.nonFlowerMassTenthGrams,
    totalThcMg: added.totalThcMg,
    requestedCategory: requestedCtlsCategory,
    isCreditAddition: true,
  });
}

/**
 * FR-CAN-02 Application Use Case:
 * M:N Production Runs (Wet-to-Dry Curing, Hash Washing, Rosin Pressing,
 * Pre-Roll & Packaging), exact BigInt tenth-gram mass conservation,
 * configurable 2.0% QAP hold/sign-off gate, 2,400 kg/yr micro-processing cap +
 * s. 21(3) on-site exemption, lossless Room/CTLS/B300 continuity, and
 * QAP/CFO aal2 post-finalization compensating corrections.
 */
export class ProductionRunUseCase {
  private readonly repository: ProductionAndDestructionRepository;
  private readonly zoningService: LocationZoningService;
  private readonly clock: { now(): Date };
  private readonly idGenerator: () => string;

  public constructor(deps: ProductionRunUseCaseDeps) {
    this.repository = deps.repository;
    this.zoningService = deps.zoningService;
    this.clock = deps.clock ?? { now: () => new Date() };
    this.idGenerator = deps.idGenerator ?? (() => randomUUID());
  }

  public async getOverview(
    session: AuthSessionContext,
    query?: { readonly calendarYear?: number },
  ): Promise<ProductionOverviewResult> {
    assertProductionRunReadCapability(session);
    const tenantCtx = toTenantExecutionContext(session);
    const now = this.clock.now();
    const calendarYear = query?.calendarYear ?? now.getUTCFullYear();
    if (
      !Number.isSafeInteger(calendarYear) ||
      calendarYear < 2000 ||
      calendarYear > 2100
    ) {
      throw new ProductionAndDestructionError(
        'INVALID_PRODUCTION_INPUT',
        `calendarYear must be a 4-digit year between 2000 and 2100 (got ${String(calendarYear)}).`,
      );
    }

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const { organizationName, thresholds } =
        await resolveOrgPolicyAndThresholds(tx, tenantCtx.organizationId);
      const [runs, lots, strains, locations, finalizedInYear] =
        await Promise.all([
          tx.listProductionRuns(tenantCtx.organizationId),
          tx.listLots(tenantCtx.organizationId),
          tx.listStrains(tenantCtx.organizationId),
          tx.listCannabisLocations(tenantCtx.organizationId),
          tx.listFinalizedRunsInCalendarYear(
            tenantCtx.organizationId,
            calendarYear,
          ),
        ]);

      const allLotIds = [
        ...new Set([
          ...lots.map((l) => l.id),
          ...collectRunLotIds(runs),
          ...collectRunLotIds(finalizedInYear),
        ]),
      ];
      const reversalRunIds = runs
        .filter((r) => r.reversesProductionRunId !== null)
        .map((r) => r.id);

      const [lotCtlsMap, reversalReasonMap] = await Promise.all([
        tx.findLotEstablishedCtlsCategories(
          tenantCtx.organizationId,
          allLotIds,
        ),
        tx.findReversalRunReasonNotes(tenantCtx.organizationId, reversalRunIds),
      ]);

      const capEntries = finalizedInYear.flatMap((run) =>
        buildMicroProcessingEntriesForRun({
          run,
          calendarYear,
          lotCtlsMap,
        }),
      );
      const capEvaluation = evaluateMicroProcessingAnnualCap(
        {
          organizationId: tenantCtx.organizationId,
          calendarYear,
          entries: capEntries,
        },
        { annualCapTenthGrams: thresholds.annualMicroProcessingCapTenthGrams },
      );

      return {
        organizationId: tenantCtx.organizationId,
        organizationName,
        calendarYear,
        qapVarianceThresholdBps: thresholds.qapVarianceThresholdBps,
        curingMoistureLossMinBps: thresholds.curingMoistureLossMinBps,
        curingMoistureLossMaxBps: thresholds.curingMoistureLossMaxBps,
        runs: runs.map((run) =>
          mapProductionRunRecordToSummary(
            run,
            lotCtlsMap,
            reversalReasonMap.get(run.id) ?? null,
          ),
        ),
        lots: lots.map((lot) =>
          mapLotRecordToProductionSummary(
            lot,
            lotCtlsMap.get(lot.id) ?? null,
          ),
        ),
        strains,
        locations,
        microProcessingCapStatus: toCapMeterSummary(capEvaluation),
      };
    });
  }

  public async recordHarvestIntake(
    session: AuthSessionContext,
    rawCommand: RecordHarvestIntakeCommand,
  ): Promise<RecordHarvestIntakeResult> {
    assertProductionRunExecuteCapability(session, 'create');
    const command = parseWithSchema(
      RecordHarvestIntakeCommandSchema,
      rawCommand,
      'record-harvest-intake command',
    );
    const tenantCtx = toTenantExecutionContext(session);
    const now = this.clock.now();
    const harvestedAtSource: TimestampProvenanceSource =
      command.harvestedAt !== undefined && command.harvestedAt !== null
        ? 'EXPLICIT_CHOP_TIMESTAMP'
        : 'SERVER_CLOCK_FALLBACK';
    const harvestedAt =
      command.harvestedAt !== undefined && command.harvestedAt !== null
        ? parseIsoTimestampOrThrow(command.harvestedAt, 'harvestedAt')
        : now;

    const netMass = parseExactBigInt(
      command.netMassTenthGrams,
      'netMassTenthGrams',
    );
    const reqFlower =
      command.flowerMassTenthGrams !== undefined
        ? parseExactBigInt(
            command.flowerMassTenthGrams,
            'flowerMassTenthGrams',
          )
        : undefined;
    const reqNonFlower =
      command.nonFlowerMassTenthGrams !== undefined
        ? parseExactBigInt(
            command.nonFlowerMassTenthGrams,
            'nonFlowerMassTenthGrams',
          )
        : undefined;
    const reqThc =
      command.totalThcMg !== undefined
        ? command.totalThcMg === null
          ? null
          : parseExactBigInt(command.totalThcMg, 'totalThcMg')
        : undefined;

    const balances = resolveStageSubBalances({
      mode: 'ADDITION',
      lotStage: command.lotStage,
      netMassTenthGrams: netMass,
      flowerMassTenthGrams: reqFlower,
      nonFlowerMassTenthGrams: reqNonFlower,
      totalThcMg: reqThc,
      discreteUnits: command.discreteUnits ?? 0,
      requirePositiveYield: true,
    });

    const ctlsCategory = resolveImmutableLotCtlsCategory({
      lotId: 'new-harvest-lot',
      lotStage: command.lotStage,
      priorCtlsCategory: null,
      flowerMassTenthGrams: balances.flowerMassTenthGrams,
      nonFlowerMassTenthGrams: balances.nonFlowerMassTenthGrams,
      totalThcMg: balances.totalThcMg,
      requestedCategory: command.ctlsReportingCategory,
    });

    const receiptAuditId = deriveIssue24ReceiptAuditId(
      tenantCtx.organizationId,
      command.idempotencyKey,
    );
    const fingerprint = computeIssue24CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'record-harvest-intake',
      payload: {
        strainId: command.strainId.toLowerCase(),
        parentLotId: command.parentLotId?.toLowerCase() ?? null,
        lotBarcode: command.lotBarcode?.toUpperCase() ?? null,
        lotStage: command.lotStage,
        storageLocationId: command.storageLocationId?.toLowerCase() ?? null,
        locationBarcode: command.locationBarcode?.toUpperCase() ?? null,
        roomCode: command.roomCode ?? null,
        harvestedAt: command.harvestedAt ?? null,
        netMassTenthGrams: balances.netMassTenthGrams.toString(),
        flowerMassTenthGrams: balances.flowerMassTenthGrams.toString(),
        nonFlowerMassTenthGrams: balances.nonFlowerMassTenthGrams.toString(),
        totalThcMg: balances.totalThcMg?.toString() ?? null,
        discreteUnits: balances.discreteUnits,
        isGrownOnSite: command.isGrownOnSite ?? true,
        ctlsReportingCategory: ctlsCategory,
      },
    });
    const scopedCanonicalKey = deriveScopedProductionCanonicalKey(
      tenantCtx.organizationId,
      'HARVEST_INTAKE',
      command.idempotencyKey,
    );
    const scopedCustodyKey = deriveScopedProductionCanonicalKey(
      tenantCtx.organizationId,
      'HARVEST_CUSTODY',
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
        expectedAction: 'record-harvest-intake',
        expectedIdempotencyKey: command.idempotencyKey,
        expectedFingerprint: fingerprint,
      });
      if (replayed) {
        return {
          ...(replayed as unknown as RecordHarvestIntakeResult),
          replayed: true,
        };
      }

      const { policy } = await resolveOrgPolicyAndThresholds(
        tx,
        tenantCtx.organizationId,
      );
      const strain = await tx.findStrainById(
        tenantCtx.organizationId,
        command.strainId,
      );
      if (!strain) {
        throw new ProductionAndDestructionError(
          'ENTITY_NOT_FOUND',
          `CannabisStrain "${command.strainId}" not found.`,
        );
      }

      let parentLotRoomCode: string | null = null;
      if (command.parentLotId) {
        const parentLot = await tx.findLotById(
          tenantCtx.organizationId,
          command.parentLotId,
        );
        if (!parentLot) {
          throw new ProductionAndDestructionError(
            'ENTITY_NOT_FOUND',
            `Parent CannabisLot "${command.parentLotId}" not found.`,
          );
        }
        parentLotRoomCode = parentLot.roomCode;
      }

      const destination = await resolveCannabisDestinationOrFailClosed(
        tx,
        tenantCtx.organizationId,
        {
          storageLocationId: command.storageLocationId,
          locationBarcode: command.locationBarcode,
        },
      );

      const lotId = this.idGenerator().toLowerCase();
      const zoningDecision = this.zoningService.evaluateLocationZoning({
        activeOrganizationId: tenantCtx.organizationId,
        activeOrganizationType: session.activeOrganizationType,
        entity: {
          kind: 'CANNABIS_LOT',
          id: lotId,
          organizationId: tenantCtx.organizationId,
          storageLocationId: null,
        },
        location: destination,
        complianceEnforcementMode:
          policy.operationalGates.complianceEnforcementMode,
        locationCapacityGateMode:
          policy.operationalGates.locationCapacityGate.enforcementMode,
        currentDestinationActiveAssetCount: 0,
        evaluateCapacity: false,
      });

      const { roomCode, source: roomCodeSource } = resolveHarvestIntakeRoomCode(
        {
          requestedRoomCode: command.roomCode,
          parentLotRoomCode,
          destinationContainerCode: destination.containerCode,
        },
      );

      const lotBarcode =
        command.lotBarcode?.trim().toUpperCase() ??
        buildCanonicalLotBarcode(harvestedAt.getUTCFullYear(), lotId);

      const createdLot = await tx.createLot({
        id: lotId,
        organizationId: tenantCtx.organizationId,
        lotBarcode,
        strainId: strain.id,
        parentMotherLotId: command.parentLotId?.toLowerCase() ?? null,
        lotStage: command.lotStage,
        roomCode,
        trackingUnit:
          command.lotStage === 'PACKAGED_RETAIL_UNIT'
            ? 'DISCRETE_UNITS'
            : 'TENTH_GRAMS',
        discreteUnits: balances.discreteUnits,
        netMassTenthGrams: balances.netMassTenthGrams,
        flowerMassTenthGrams: balances.flowerMassTenthGrams,
        nonFlowerMassTenthGrams: balances.nonFlowerMassTenthGrams,
        totalThcMg: balances.totalThcMg,
        isGrownOnSite: command.isGrownOnSite ?? true,
        nncpNoticeId: null,
        storageLocationId: destination.id,
        complianceHold: false,
      });

      const canonicalEvent = await tx.createCanonicalInventoryEvent({
        id: this.idGenerator().toLowerCase(),
        organizationId: tenantCtx.organizationId,
        cannabisLotId: createdLot.id,
        productionRunId: null,
        destructionLogId: null,
        eventType: 'HARVEST_INTAKE',
        ctlsReportingCategory: ctlsCategory,
        netMassTenthGrams: balances.netMassTenthGrams,
        flowerMassTenthGrams: balances.flowerMassTenthGrams,
        nonFlowerMassTenthGrams: balances.nonFlowerMassTenthGrams,
        discreteUnits: balances.discreteUnits,
        totalThcMg: balances.totalThcMg,
        reversesCanonicalEventId: null,
        reasonNote:
          command.reasonNote?.trim() ||
          `Harvest/intake recorded (${roomCode}, ${harvestedAtSource}).`,
        recordedByUserId: tenantCtx.userId,
        idempotencyKey: scopedCanonicalKey,
        occurredAt: harvestedAt,
      });

      const custodyEvent = await tx.createCustodyEvent({
        id: this.idGenerator().toLowerCase(),
        organizationId: tenantCtx.organizationId,
        cannabisLotId: createdLot.id,
        actorUserId: tenantCtx.userId,
        idempotencyKey: scopedCustodyKey,
        fromLocationBarcode: null,
        toLocationBarcode: destination.fullQrBarcode,
        expectedVersion: 1,
        complianceWarnings: zoningDecision.warnings,
        deviceTimestamp: harvestedAt,
      });

      const result: RecordHarvestIntakeResult = {
        replayed: false,
        lot: mapLotRecordToProductionSummary(createdLot, ctlsCategory),
        canonicalInventoryEventId: canonicalEvent.id,
        custodyEventId: custodyEvent.id,
        ctlsReportingCategory: ctlsCategory,
        harvestedAtSource,
        roomCodeSource,
        warnings: [...zoningDecision.warnings],
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'CannabisLot',
        entityId: createdLot.id,
        action: PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.HARVEST_INTAKE,
        previousState: null,
        nextState: {
          commandReceipt: {
            schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: command.idempotencyKey.toLowerCase(),
            action: 'record-harvest-intake',
            commandFingerprint: fingerprint,
            result,
          },
        },
      });

      return result;
    });
  }

  public async createProductionRun(
    session: AuthSessionContext,
    rawCommand: CreateProductionRunCommand,
  ): Promise<CreateProductionRunResult> {
    assertProductionRunExecuteCapability(session, 'create');
    const command = parseWithSchema(
      CreateProductionRunCommandSchema,
      rawCommand,
      'create-run command',
    );
    const tenantCtx = toTenantExecutionContext(session);
    const now = this.clock.now();
    const startedAtSource: TimestampProvenanceSource =
      command.startedAt !== undefined && command.startedAt !== null
        ? 'EXPLICIT_CHOP_TIMESTAMP'
        : 'SERVER_CLOCK_FALLBACK';
    const startedAt =
      command.startedAt !== undefined && command.startedAt !== null
        ? parseIsoTimestampOrThrow(command.startedAt, 'startedAt')
        : now;

    const receiptAuditId = deriveIssue24ReceiptAuditId(
      tenantCtx.organizationId,
      command.idempotencyKey,
    );
    const fingerprint = computeIssue24CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'create-run',
      payload: {
        runNumber: command.runNumber ?? null,
        runType: command.runType,
        startedAt: command.startedAt ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replayed = resolveReplayReceiptOrThrow({
        existingReceipt,
        expectedAction: 'create-run',
        expectedIdempotencyKey: command.idempotencyKey,
        expectedFingerprint: fingerprint,
      });
      if (replayed) {
        return {
          ...(replayed as unknown as CreateProductionRunResult),
          replayed: true,
        };
      }

      const runId = this.idGenerator().toLowerCase();
      const runNumber =
        command.runNumber?.trim().toUpperCase() ??
        buildCanonicalRunNumber(startedAt.getUTCFullYear(), runId);

      const created = await tx.createProductionRun({
        id: runId,
        organizationId: tenantCtx.organizationId,
        runNumber,
        runType: command.runType,
        executedByUserId: tenantCtx.userId,
        reversesProductionRunId: null,
        startedAt,
      });

      const result: CreateProductionRunResult = {
        replayed: false,
        run: mapProductionRunRecordToSummary(created, new Map(), null),
        startedAtSource,
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'ProductionRun',
        entityId: created.id,
        action: PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.CREATE_RUN,
        previousState: null,
        nextState: {
          commandReceipt: {
            schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: command.idempotencyKey.toLowerCase(),
            action: 'create-run',
            commandFingerprint: fingerprint,
            result,
          },
        },
      });

      return result;
    });
  }

  public async startProductionRun(
    session: AuthSessionContext,
    rawCommand: StartProductionRunCommand,
  ): Promise<MutateProductionRunResult> {
    assertProductionRunExecuteCapability(session, 'update');
    const command = parseWithSchema(
      StartProductionRunCommandSchema,
      rawCommand,
      'start-run command',
    );
    const tenantCtx = toTenantExecutionContext(session);
    const requestedStartedAt =
      command.startedAt !== undefined && command.startedAt !== null
        ? parseIsoTimestampOrThrow(command.startedAt, 'startedAt')
        : null;

    const receiptAuditId = deriveIssue24ReceiptAuditId(
      tenantCtx.organizationId,
      command.idempotencyKey,
    );
    const fingerprint = computeIssue24CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'start-run',
      payload: {
        productionRunId: command.productionRunId.toLowerCase(),
        startedAt: command.startedAt ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replayed = resolveReplayReceiptOrThrow({
        existingReceipt,
        expectedAction: 'start-run',
        expectedIdempotencyKey: command.idempotencyKey,
        expectedFingerprint: fingerprint,
      });
      if (replayed) {
        return {
          ...(replayed as unknown as MutateProductionRunResult),
          replayed: true,
        };
      }

      const run = await tx.findProductionRunForUpdate(
        tenantCtx.organizationId,
        command.productionRunId,
      );
      if (!run) {
        throw new ProductionAndDestructionError(
          'ENTITY_NOT_FOUND',
          `ProductionRun "${command.productionRunId}" not found.`,
        );
      }

      validateProductionRunTransition(run.status, 'IN_PROGRESS');

      const updated = await tx.startProductionRun({
        organizationId: tenantCtx.organizationId,
        productionRunId: run.id,
        startedAt: requestedStartedAt ?? run.startedAt,
      });

      const [lotCtlsMap, reversalReasonMap] = await Promise.all([
        tx.findLotEstablishedCtlsCategories(
          tenantCtx.organizationId,
          collectRunLotIds([updated]),
        ),
        updated.reversesProductionRunId
          ? tx.findReversalRunReasonNotes(tenantCtx.organizationId, [
              updated.id,
            ])
          : Promise.resolve(new Map<string, string>()),
      ]);

      const result: MutateProductionRunResult = {
        replayed: false,
        run: mapProductionRunRecordToSummary(
          updated,
          lotCtlsMap,
          reversalReasonMap.get(updated.id) ?? null,
        ),
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'ProductionRun',
        entityId: updated.id,
        action: PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.START_RUN,
        previousState: { status: run.status },
        nextState: {
          status: updated.status,
          commandReceipt: {
            schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: command.idempotencyKey.toLowerCase(),
            action: 'start-run',
            commandFingerprint: fingerprint,
            result,
          },
        },
      });

      return result;
    });
  }

  public async addOrUpdateRunInput(
    session: AuthSessionContext,
    rawCommand: UpsertRunInputCommand,
  ): Promise<MutateProductionRunResult> {
    assertProductionRunExecuteCapability(session, 'update');
    const command = parseWithSchema(
      UpsertRunInputCommandSchema,
      rawCommand,
      'upsert-input command',
    );
    if (!command.sourceLotId && !command.sourceLotBarcode) {
      throw new ProductionAndDestructionError(
        'INVALID_PRODUCTION_INPUT',
        'Either sourceLotId or sourceLotBarcode is required.',
      );
    }

    const tenantCtx = toTenantExecutionContext(session);
    const consumedMass = parseExactBigInt(
      command.consumedMassTenthGrams,
      'consumedMassTenthGrams',
    );
    const reqFlower =
      command.consumedFlowerMassTenthGrams !== undefined
        ? parseExactBigInt(
            command.consumedFlowerMassTenthGrams,
            'consumedFlowerMassTenthGrams',
          )
        : undefined;
    const reqNonFlower =
      command.consumedNonFlowerMassTenthGrams !== undefined
        ? parseExactBigInt(
            command.consumedNonFlowerMassTenthGrams,
            'consumedNonFlowerMassTenthGrams',
          )
        : undefined;
    const reqThc =
      command.consumedTotalThcMg !== undefined
        ? command.consumedTotalThcMg === null
          ? null
          : parseExactBigInt(command.consumedTotalThcMg, 'consumedTotalThcMg')
        : undefined;

    const receiptAuditId = deriveIssue24ReceiptAuditId(
      tenantCtx.organizationId,
      command.idempotencyKey,
    );
    const fingerprint = computeIssue24CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'upsert-input',
      payload: {
        productionRunId: command.productionRunId.toLowerCase(),
        sourceLotId: command.sourceLotId?.toLowerCase() ?? null,
        sourceLotBarcode: command.sourceLotBarcode?.toUpperCase() ?? null,
        consumedMassTenthGrams: consumedMass.toString(),
        consumedFlowerMassTenthGrams: reqFlower?.toString() ?? null,
        consumedNonFlowerMassTenthGrams: reqNonFlower?.toString() ?? null,
        consumedDiscreteUnits: command.consumedDiscreteUnits ?? null,
        consumedTotalThcMg: reqThc?.toString() ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replayed = resolveReplayReceiptOrThrow({
        existingReceipt,
        expectedAction: 'upsert-input',
        expectedIdempotencyKey: command.idempotencyKey,
        expectedFingerprint: fingerprint,
      });
      if (replayed) {
        return {
          ...(replayed as unknown as MutateProductionRunResult),
          replayed: true,
        };
      }

      // Rank 1: Parent ProductionRun FOR UPDATE lock
      const run = await tx.findProductionRunForUpdate(
        tenantCtx.organizationId,
        command.productionRunId,
      );
      if (!run) {
        throw new ProductionAndDestructionError(
          'ENTITY_NOT_FOUND',
          `ProductionRun "${command.productionRunId}" not found.`,
        );
      }
      assertProductionRunMutable(run.status);

      const sourceLot = await tx.findLotForUpdate(tenantCtx.organizationId, {
        lotId: command.sourceLotId,
        lotBarcode: command.sourceLotBarcode,
      });
      if (!sourceLot) {
        throw new ProductionAndDestructionError(
          'ENTITY_NOT_FOUND',
          'Source CannabisLot not found.',
        );
      }

      if (run.outputs.some((o) => o.outputLotId === sourceLot.id)) {
        throw new DomainRuleError(
          'PRODUCTION_RUN_DUPLICATE_LOT',
          `Lot "${sourceLot.lotBarcode}" is already staged as an output of ProductionRun "${run.runNumber}".`,
          { productionRunId: run.id, lotId: sourceLot.id },
        );
      }

      const deducted = resolveStageSubBalances({
        mode: 'DEDUCTION',
        lot: sourceLot,
        deltaMassTenthGrams: consumedMass,
        deltaFlowerMassTenthGrams: reqFlower,
        deltaNonFlowerMassTenthGrams: reqNonFlower,
        deltaTotalThcMg: reqThc,
        deltaDiscreteUnits: command.consumedDiscreteUnits,
        requireDiscreteUnitsOnPackaged: true,
        discreteUnitsErrorCode: 'B300_SUBBALANCE_REQUIRED',
      });

      await tx.upsertProductionRunInput({
        id: this.idGenerator().toLowerCase(),
        organizationId: tenantCtx.organizationId,
        productionRunId: run.id,
        sourceLotId: sourceLot.id,
        consumedMassTenthGrams: deducted.netMassTenthGrams,
        consumedFlowerMassTenthGrams: deducted.flowerMassTenthGrams,
        consumedNonFlowerMassTenthGrams: deducted.nonFlowerMassTenthGrams,
        consumedDiscreteUnits: deducted.discreteUnits,
        consumedTotalThcMg: deducted.totalThcMg,
      });

      const reloaded = await tx.findProductionRunById(
        tenantCtx.organizationId,
        run.id,
      );
      if (!reloaded) {
        throw new ProductionAndDestructionError(
          'PRODUCTION_INTEGRITY_ERROR',
          `Failed to reload ProductionRun "${run.id}" after input upsert.`,
        );
      }

      const newTotalInput = reloaded.inputs.reduce(
        (sum, line) => sum + line.consumedMassTenthGrams,
        0n,
      );
      const newTotalOutput = reloaded.outputs.reduce(
        (sum, line) => sum + line.yieldedMassTenthGrams,
        0n,
      );
      await tx.updateProductionRunCachedTotals({
        organizationId: tenantCtx.organizationId,
        productionRunId: run.id,
        totalInputMassTenthGrams: newTotalInput,
        totalOutputMassTenthGrams: newTotalOutput,
      });

      const finalRun = await tx.findProductionRunById(
        tenantCtx.organizationId,
        run.id,
      );
      if (!finalRun) {
        throw new ProductionAndDestructionError(
          'PRODUCTION_INTEGRITY_ERROR',
          `Failed to reload ProductionRun "${run.id}".`,
        );
      }

      const [lotCtlsMap, reversalReasonMap] = await Promise.all([
        tx.findLotEstablishedCtlsCategories(
          tenantCtx.organizationId,
          collectRunLotIds([finalRun]),
        ),
        finalRun.reversesProductionRunId
          ? tx.findReversalRunReasonNotes(tenantCtx.organizationId, [
              finalRun.id,
            ])
          : Promise.resolve(new Map<string, string>()),
      ]);

      const result: MutateProductionRunResult = {
        replayed: false,
        run: mapProductionRunRecordToSummary(
          finalRun,
          lotCtlsMap,
          reversalReasonMap.get(finalRun.id) ?? null,
        ),
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'ProductionRun',
        entityId: run.id,
        action: PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.UPSERT_INPUT,
        previousState: null,
        nextState: {
          commandReceipt: {
            schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: command.idempotencyKey.toLowerCase(),
            action: 'upsert-input',
            commandFingerprint: fingerprint,
            result,
          },
        },
      });

      return result;
    });
  }

  public async removeRunInput(
    session: AuthSessionContext,
    rawCommand: RemoveRunInputCommand,
  ): Promise<MutateProductionRunResult> {
    assertProductionRunExecuteCapability(session, 'update');
    const command = parseWithSchema(
      RemoveRunInputCommandSchema,
      rawCommand,
      'remove-input command',
    );
    const tenantCtx = toTenantExecutionContext(session);
    const receiptAuditId = deriveIssue24ReceiptAuditId(
      tenantCtx.organizationId,
      command.idempotencyKey,
    );
    const fingerprint = computeIssue24CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'remove-input',
      payload: {
        productionRunId: command.productionRunId.toLowerCase(),
        sourceLotId: command.sourceLotId.toLowerCase(),
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replayed = resolveReplayReceiptOrThrow({
        existingReceipt,
        expectedAction: 'remove-input',
        expectedIdempotencyKey: command.idempotencyKey,
        expectedFingerprint: fingerprint,
      });
      if (replayed) {
        return {
          ...(replayed as unknown as MutateProductionRunResult),
          replayed: true,
        };
      }

      const run = await tx.findProductionRunForUpdate(
        tenantCtx.organizationId,
        command.productionRunId,
      );
      if (!run) {
        throw new ProductionAndDestructionError(
          'ENTITY_NOT_FOUND',
          `ProductionRun "${command.productionRunId}" not found.`,
        );
      }
      assertProductionRunMutable(run.status);

      const deleted = await tx.deleteProductionRunInput({
        organizationId: tenantCtx.organizationId,
        productionRunId: run.id,
        sourceLotId: command.sourceLotId,
      });
      if (!deleted) {
        throw new ProductionAndDestructionError(
          'ENTITY_NOT_FOUND',
          `Input lot "${command.sourceLotId}" not attached to ProductionRun "${run.id}".`,
        );
      }

      const reloaded = await tx.findProductionRunById(
        tenantCtx.organizationId,
        run.id,
      );
      if (!reloaded) {
        throw new ProductionAndDestructionError(
          'PRODUCTION_INTEGRITY_ERROR',
          `Failed to reload ProductionRun "${run.id}".`,
        );
      }

      await tx.updateProductionRunCachedTotals({
        organizationId: tenantCtx.organizationId,
        productionRunId: run.id,
        totalInputMassTenthGrams: reloaded.inputs.reduce(
          (sum, line) => sum + line.consumedMassTenthGrams,
          0n,
        ),
        totalOutputMassTenthGrams: reloaded.outputs.reduce(
          (sum, line) => sum + line.yieldedMassTenthGrams,
          0n,
        ),
      });

      const finalRun = await tx.findProductionRunById(
        tenantCtx.organizationId,
        run.id,
      );
      if (!finalRun) {
        throw new ProductionAndDestructionError(
          'PRODUCTION_INTEGRITY_ERROR',
          `Failed to reload ProductionRun "${run.id}".`,
        );
      }

      const [lotCtlsMap, reversalReasonMap] = await Promise.all([
        tx.findLotEstablishedCtlsCategories(
          tenantCtx.organizationId,
          collectRunLotIds([finalRun]),
        ),
        finalRun.reversesProductionRunId
          ? tx.findReversalRunReasonNotes(tenantCtx.organizationId, [
              finalRun.id,
            ])
          : Promise.resolve(new Map<string, string>()),
      ]);

      const result: MutateProductionRunResult = {
        replayed: false,
        run: mapProductionRunRecordToSummary(
          finalRun,
          lotCtlsMap,
          reversalReasonMap.get(finalRun.id) ?? null,
        ),
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'ProductionRun',
        entityId: run.id,
        action: PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.REMOVE_INPUT,
        previousState: null,
        nextState: {
          commandReceipt: {
            schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: command.idempotencyKey.toLowerCase(),
            action: 'remove-input',
            commandFingerprint: fingerprint,
            result,
          },
        },
      });

      return result;
    });
  }

  public async addOrUpdateRunOutput(
    session: AuthSessionContext,
    rawCommand: UpsertRunOutputCommand,
  ): Promise<MutateProductionRunResult> {
    assertProductionRunExecuteCapability(session, 'update');
    const command = parseWithSchema(
      UpsertRunOutputCommandSchema,
      rawCommand,
      'upsert-output command',
    );
    const hasExistingTarget = Boolean(
      command.outputLotId || command.outputLotBarcode,
    );
    if (!hasExistingTarget && !command.newOutputLot) {
      throw new ProductionAndDestructionError(
        'INVALID_PRODUCTION_INPUT',
        'Provide either outputLotId/outputLotBarcode or newOutputLot specification.',
      );
    }
    if (hasExistingTarget && command.newOutputLot) {
      throw new ProductionAndDestructionError(
        'INVALID_PRODUCTION_INPUT',
        'Cannot specify both existing outputLotId/outputLotBarcode and newOutputLot.',
      );
    }

    const tenantCtx = toTenantExecutionContext(session);
    const now = this.clock.now();
    const yieldedMass = parseExactBigInt(
      command.yieldedMassTenthGrams,
      'yieldedMassTenthGrams',
    );
    const reqFlower =
      command.yieldedFlowerMassTenthGrams !== undefined
        ? parseExactBigInt(
            command.yieldedFlowerMassTenthGrams,
            'yieldedFlowerMassTenthGrams',
          )
        : undefined;
    const reqNonFlower =
      command.yieldedNonFlowerMassTenthGrams !== undefined
        ? parseExactBigInt(
            command.yieldedNonFlowerMassTenthGrams,
            'yieldedNonFlowerMassTenthGrams',
          )
        : undefined;
    const reqThc =
      command.yieldedTotalThcMg !== undefined
        ? command.yieldedTotalThcMg === null
          ? null
          : parseExactBigInt(command.yieldedTotalThcMg, 'yieldedTotalThcMg')
        : undefined;

    const receiptAuditId = deriveIssue24ReceiptAuditId(
      tenantCtx.organizationId,
      command.idempotencyKey,
    );
    const fingerprint = computeIssue24CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'upsert-output',
      payload: {
        productionRunId: command.productionRunId.toLowerCase(),
        outputLotId: command.outputLotId?.toLowerCase() ?? null,
        outputLotBarcode: command.outputLotBarcode?.toUpperCase() ?? null,
        newOutputLot: command.newOutputLot ?? null,
        yieldedMassTenthGrams: yieldedMass.toString(),
        yieldedFlowerMassTenthGrams: reqFlower?.toString() ?? null,
        yieldedNonFlowerMassTenthGrams: reqNonFlower?.toString() ?? null,
        yieldedDiscreteUnits: command.yieldedDiscreteUnits ?? 0,
        yieldedTotalThcMg: reqThc?.toString() ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replayed = resolveReplayReceiptOrThrow({
        existingReceipt,
        expectedAction: 'upsert-output',
        expectedIdempotencyKey: command.idempotencyKey,
        expectedFingerprint: fingerprint,
      });
      if (replayed) {
        return {
          ...(replayed as unknown as MutateProductionRunResult),
          replayed: true,
        };
      }

      // Rank 1: Parent ProductionRun FOR UPDATE lock
      const run = await tx.findProductionRunForUpdate(
        tenantCtx.organizationId,
        command.productionRunId,
      );
      if (!run) {
        throw new ProductionAndDestructionError(
          'ENTITY_NOT_FOUND',
          `ProductionRun "${command.productionRunId}" not found.`,
        );
      }
      assertProductionRunMutable(run.status);

      let targetLot: LockedProductionLotRecord;
      if (command.newOutputLot) {
        const spec = command.newOutputLot;
        const { policy } = await resolveOrgPolicyAndThresholds(
          tx,
          tenantCtx.organizationId,
        );
        const strain = await tx.findStrainById(
          tenantCtx.organizationId,
          spec.strainId,
        );
        if (!strain) {
          throw new ProductionAndDestructionError(
            'ENTITY_NOT_FOUND',
            `CannabisStrain "${spec.strainId}" not found.`,
          );
        }

        const destination = await resolveCannabisDestinationOrFailClosed(
          tx,
          tenantCtx.organizationId,
          {
            storageLocationId: spec.storageLocationId,
            locationBarcode: spec.locationBarcode,
          },
        );

        const newLotId = this.idGenerator().toLowerCase();
        this.zoningService.evaluateLocationZoning({
          activeOrganizationId: tenantCtx.organizationId,
          activeOrganizationType: session.activeOrganizationType,
          entity: {
            kind: 'CANNABIS_LOT',
            id: newLotId,
            organizationId: tenantCtx.organizationId,
            storageLocationId: null,
          },
          location: destination,
          complianceEnforcementMode:
            policy.operationalGates.complianceEnforcementMode,
          locationCapacityGateMode:
            policy.operationalGates.locationCapacityGate.enforcementMode,
          currentDestinationActiveAssetCount: 0,
          evaluateCapacity: false,
        });

        const { roomCode } = resolveProductionOutputRoomCode({
          requestedRoomCode: spec.roomCode,
          inputRoomCodes: run.inputs.map((i) => i.sourceRoomCode),
        });

        const lotBarcode =
          spec.lotBarcode?.trim().toUpperCase() ??
          buildCanonicalLotBarcode(now.getUTCFullYear(), newLotId);

        const provisionalOnSite =
          run.inputs.length > 0
            ? run.inputs.every((i) => i.sourceIsGrownOnSite)
            : true;

        targetLot = await tx.createLot({
          id: newLotId,
          organizationId: tenantCtx.organizationId,
          lotBarcode,
          strainId: strain.id,
          parentMotherLotId: null,
          lotStage: spec.lotStage,
          roomCode,
          trackingUnit:
            spec.lotStage === 'PACKAGED_RETAIL_UNIT'
              ? 'DISCRETE_UNITS'
              : 'TENTH_GRAMS',
          discreteUnits: 0,
          netMassTenthGrams: 0n,
          flowerMassTenthGrams: 0n,
          nonFlowerMassTenthGrams: 0n,
          totalThcMg: null,
          isGrownOnSite: provisionalOnSite,
          nncpNoticeId: spec.nncpNoticeId ?? null,
          storageLocationId: destination.id,
          complianceHold: false,
        });
      } else {
        const existingLot = await tx.findLotForUpdate(
          tenantCtx.organizationId,
          {
            lotId: command.outputLotId,
            lotBarcode: command.outputLotBarcode,
          },
        );
        if (!existingLot) {
          throw new ProductionAndDestructionError(
            'ENTITY_NOT_FOUND',
            'Output CannabisLot not found.',
          );
        }
        targetLot = existingLot;
      }

      if (
        !RUN_OUTPUT_ALLOWED_STAGES.includes(
          targetLot.lotStage as (typeof RUN_OUTPUT_ALLOWED_STAGES)[number],
        )
      ) {
        throw new ProductionAndDestructionError(
          'INVALID_PRODUCTION_INPUT',
          `Lot "${targetLot.lotBarcode}" has stage "${targetLot.lotStage}" which cannot be staged as a production run output.`,
          { lotId: targetLot.id, lotStage: targetLot.lotStage },
        );
      }

      if (run.inputs.some((i) => i.sourceLotId === targetLot.id)) {
        throw new DomainRuleError(
          'PRODUCTION_RUN_DUPLICATE_LOT',
          `Lot "${targetLot.lotBarcode}" is already staged as an input of ProductionRun "${run.runNumber}".`,
          { productionRunId: run.id, lotId: targetLot.id },
        );
      }

      const resolvedOutput = resolveStageSubBalances({
        mode: 'ADDITION',
        lotStage: targetLot.lotStage,
        netMassTenthGrams: yieldedMass,
        flowerMassTenthGrams: reqFlower,
        nonFlowerMassTenthGrams: reqNonFlower,
        totalThcMg: reqThc,
        discreteUnits: command.yieldedDiscreteUnits ?? 0,
        requirePositiveYield: true,
      });

      if (!command.newOutputLot) {
        const priorCtlsMap = await tx.findLotEstablishedCtlsCategories(
          tenantCtx.organizationId,
          [targetLot.id],
        );
        assertExistingOutputLotCreditCompatible({
          outputLot: targetLot,
          added: resolvedOutput,
          priorCtlsCategory: priorCtlsMap.get(targetLot.id) ?? null,
        });
      }

      await tx.upsertProductionRunOutput({
        id: this.idGenerator().toLowerCase(),
        organizationId: tenantCtx.organizationId,
        productionRunId: run.id,
        outputLotId: targetLot.id,
        yieldedMassTenthGrams: resolvedOutput.netMassTenthGrams,
        yieldedFlowerMassTenthGrams: resolvedOutput.flowerMassTenthGrams,
        yieldedNonFlowerMassTenthGrams: resolvedOutput.nonFlowerMassTenthGrams,
        yieldedDiscreteUnits: resolvedOutput.discreteUnits,
        yieldedTotalThcMg: resolvedOutput.totalThcMg,
      });

      const reloaded = await tx.findProductionRunById(
        tenantCtx.organizationId,
        run.id,
      );
      if (!reloaded) {
        throw new ProductionAndDestructionError(
          'PRODUCTION_INTEGRITY_ERROR',
          `Failed to reload ProductionRun "${run.id}" after output upsert.`,
        );
      }

      await tx.updateProductionRunCachedTotals({
        organizationId: tenantCtx.organizationId,
        productionRunId: run.id,
        totalInputMassTenthGrams: reloaded.inputs.reduce(
          (sum, line) => sum + line.consumedMassTenthGrams,
          0n,
        ),
        totalOutputMassTenthGrams: reloaded.outputs.reduce(
          (sum, line) => sum + line.yieldedMassTenthGrams,
          0n,
        ),
      });

      const finalRun = await tx.findProductionRunById(
        tenantCtx.organizationId,
        run.id,
      );
      if (!finalRun) {
        throw new ProductionAndDestructionError(
          'PRODUCTION_INTEGRITY_ERROR',
          `Failed to reload ProductionRun "${run.id}".`,
        );
      }

      const [lotCtlsMap, reversalReasonMap] = await Promise.all([
        tx.findLotEstablishedCtlsCategories(
          tenantCtx.organizationId,
          collectRunLotIds([finalRun]),
        ),
        finalRun.reversesProductionRunId
          ? tx.findReversalRunReasonNotes(tenantCtx.organizationId, [
              finalRun.id,
            ])
          : Promise.resolve(new Map<string, string>()),
      ]);

      const result: MutateProductionRunResult = {
        replayed: false,
        run: mapProductionRunRecordToSummary(
          finalRun,
          lotCtlsMap,
          reversalReasonMap.get(finalRun.id) ?? null,
        ),
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'ProductionRun',
        entityId: run.id,
        action: PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.UPSERT_OUTPUT,
        previousState: null,
        nextState: {
          commandReceipt: {
            schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: command.idempotencyKey.toLowerCase(),
            action: 'upsert-output',
            commandFingerprint: fingerprint,
            result,
          },
        },
      });

      return result;
    });
  }

  public async removeRunOutput(
    session: AuthSessionContext,
    rawCommand: RemoveRunOutputCommand,
  ): Promise<MutateProductionRunResult> {
    assertProductionRunExecuteCapability(session, 'update');
    const command = parseWithSchema(
      RemoveRunOutputCommandSchema,
      rawCommand,
      'remove-output command',
    );
    const tenantCtx = toTenantExecutionContext(session);
    const receiptAuditId = deriveIssue24ReceiptAuditId(
      tenantCtx.organizationId,
      command.idempotencyKey,
    );
    const fingerprint = computeIssue24CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'remove-output',
      payload: {
        productionRunId: command.productionRunId.toLowerCase(),
        outputLotId: command.outputLotId.toLowerCase(),
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replayed = resolveReplayReceiptOrThrow({
        existingReceipt,
        expectedAction: 'remove-output',
        expectedIdempotencyKey: command.idempotencyKey,
        expectedFingerprint: fingerprint,
      });
      if (replayed) {
        return {
          ...(replayed as unknown as MutateProductionRunResult),
          replayed: true,
        };
      }

      const run = await tx.findProductionRunForUpdate(
        tenantCtx.organizationId,
        command.productionRunId,
      );
      if (!run) {
        throw new ProductionAndDestructionError(
          'ENTITY_NOT_FOUND',
          `ProductionRun "${command.productionRunId}" not found.`,
        );
      }
      assertProductionRunMutable(run.status);

      const deleted = await tx.deleteProductionRunOutput({
        organizationId: tenantCtx.organizationId,
        productionRunId: run.id,
        outputLotId: command.outputLotId,
      });
      if (!deleted) {
        throw new ProductionAndDestructionError(
          'ENTITY_NOT_FOUND',
          `Output lot "${command.outputLotId}" not attached to ProductionRun "${run.id}".`,
        );
      }

      const reloaded = await tx.findProductionRunById(
        tenantCtx.organizationId,
        run.id,
      );
      if (!reloaded) {
        throw new ProductionAndDestructionError(
          'PRODUCTION_INTEGRITY_ERROR',
          `Failed to reload ProductionRun "${run.id}".`,
        );
      }

      await tx.updateProductionRunCachedTotals({
        organizationId: tenantCtx.organizationId,
        productionRunId: run.id,
        totalInputMassTenthGrams: reloaded.inputs.reduce(
          (sum, line) => sum + line.consumedMassTenthGrams,
          0n,
        ),
        totalOutputMassTenthGrams: reloaded.outputs.reduce(
          (sum, line) => sum + line.yieldedMassTenthGrams,
          0n,
        ),
      });

      const finalRun = await tx.findProductionRunById(
        tenantCtx.organizationId,
        run.id,
      );
      if (!finalRun) {
        throw new ProductionAndDestructionError(
          'PRODUCTION_INTEGRITY_ERROR',
          `Failed to reload ProductionRun "${run.id}".`,
        );
      }

      const [lotCtlsMap, reversalReasonMap] = await Promise.all([
        tx.findLotEstablishedCtlsCategories(
          tenantCtx.organizationId,
          collectRunLotIds([finalRun]),
        ),
        finalRun.reversesProductionRunId
          ? tx.findReversalRunReasonNotes(tenantCtx.organizationId, [
              finalRun.id,
            ])
          : Promise.resolve(new Map<string, string>()),
      ]);

      const result: MutateProductionRunResult = {
        replayed: false,
        run: mapProductionRunRecordToSummary(
          finalRun,
          lotCtlsMap,
          reversalReasonMap.get(finalRun.id) ?? null,
        ),
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'ProductionRun',
        entityId: run.id,
        action: PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.REMOVE_OUTPUT,
        previousState: null,
        nextState: {
          commandReceipt: {
            schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: command.idempotencyKey.toLowerCase(),
            action: 'remove-output',
            commandFingerprint: fingerprint,
            result,
          },
        },
      });

      return result;
    });
  }

  public async voidProductionRun(
    session: AuthSessionContext,
    rawCommand: VoidProductionRunCommand,
  ): Promise<MutateProductionRunResult> {
    assertProductionRunExecuteCapability(session, 'update');
    const command = parseWithSchema(
      VoidProductionRunCommandSchema,
      rawCommand,
      'void-run command',
    );
    const tenantCtx = toTenantExecutionContext(session);
    const now = this.clock.now();
    const receiptAuditId = deriveIssue24ReceiptAuditId(
      tenantCtx.organizationId,
      command.idempotencyKey,
    );
    const fingerprint = computeIssue24CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'void-run',
      payload: {
        productionRunId: command.productionRunId.toLowerCase(),
        voidReason: command.voidReason,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replayed = resolveReplayReceiptOrThrow({
        existingReceipt,
        expectedAction: 'void-run',
        expectedIdempotencyKey: command.idempotencyKey,
        expectedFingerprint: fingerprint,
      });
      if (replayed) {
        return {
          ...(replayed as unknown as MutateProductionRunResult),
          replayed: true,
        };
      }

      const run = await tx.findProductionRunForUpdate(
        tenantCtx.organizationId,
        command.productionRunId,
      );
      if (!run) {
        throw new ProductionAndDestructionError(
          'ENTITY_NOT_FOUND',
          `ProductionRun "${command.productionRunId}" not found.`,
        );
      }

      const transition = validateProductionRunTransition(run.status, 'VOIDED', {
        voidReason: command.voidReason,
      });

      const voided = await tx.voidProductionRun({
        organizationId: tenantCtx.organizationId,
        productionRunId: run.id,
        voidReason: transition.voidReason!,
        voidedAt: now,
      });

      const [lotCtlsMap, reversalReasonMap] = await Promise.all([
        tx.findLotEstablishedCtlsCategories(
          tenantCtx.organizationId,
          collectRunLotIds([voided]),
        ),
        voided.reversesProductionRunId
          ? tx.findReversalRunReasonNotes(tenantCtx.organizationId, [voided.id])
          : Promise.resolve(new Map<string, string>()),
      ]);

      const result: MutateProductionRunResult = {
        replayed: false,
        run: mapProductionRunRecordToSummary(
          voided,
          lotCtlsMap,
          reversalReasonMap.get(voided.id) ?? null,
        ),
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'ProductionRun',
        entityId: run.id,
        action: PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.VOID_RUN,
        previousState: { status: run.status },
        nextState: {
          status: voided.status,
          voidReason: voided.voidReason,
          commandReceipt: {
            schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: command.idempotencyKey.toLowerCase(),
            action: 'void-run',
            commandFingerprint: fingerprint,
            result,
          },
        },
      });

      return result;
    });
  }

  public async finalizeProductionRun(
    session: AuthSessionContext,
    rawCommand: FinalizeProductionRunCommand,
  ): Promise<FinalizeProductionRunResult> {
    assertProductionRunExecuteCapability(session, 'update');
    const command = parseWithSchema(
      FinalizeProductionRunCommandSchema,
      rawCommand,
      'finalize-run command',
    );
    const tenantCtx = toTenantExecutionContext(session);
    const now = this.clock.now();

    const processLoss = parseExactBigInt(
      command.processLossMassTenthGrams,
      'processLossMassTenthGrams',
    );
    const destroyedByproduct = parseExactBigInt(
      command.destroyedByproductMassTenthGrams,
      'destroyedByproductMassTenthGrams',
    );
    const unaccountedVariance = parseExactBigInt(
      command.unaccountedVarianceTenthGrams,
      'unaccountedVarianceTenthGrams',
    );
    const declaredInput =
      command.declaredTotalInputMassTenthGrams !== undefined
        ? parseExactBigInt(
            command.declaredTotalInputMassTenthGrams,
            'declaredTotalInputMassTenthGrams',
          )
        : undefined;
    const declaredOutput =
      command.declaredTotalOutputMassTenthGrams !== undefined
        ? parseExactBigInt(
            command.declaredTotalOutputMassTenthGrams,
            'declaredTotalOutputMassTenthGrams',
          )
        : undefined;

    // Anti-spoofing guard: QAP variance sign-off requires authenticated QAP/CFO aal2 session matching verifiedByQapUserId
    const qapSignOffRequested =
      command.verifiedByQapUserId !== undefined ||
      (typeof command.qapVarianceReasonNote === 'string' &&
        command.qapVarianceReasonNote.trim().length > 0);

    let qapSignOff: QapSignOffInput | null = null;
    if (qapSignOffRequested) {
      assertProductionRunQapOrCfoAuthority(session);
      if (
        command.verifiedByQapUserId !== undefined &&
        command.verifiedByQapUserId.toLowerCase() !==
          session.userId.toLowerCase()
      ) {
        throw new DomainRuleError(
          'QAP_SIGNOFF_UNAUTHORIZED',
          'QAP variance sign-off verifiedByQapUserId must match the authenticated QAP/CFO user.',
          {
            authenticatedUserId: session.userId,
            suppliedUserId: command.verifiedByQapUserId,
          },
        );
      }
      qapSignOff = {
        verifiedByQapUserId: session.userId,
        verifierRole: session.role,
        organizationId: tenantCtx.organizationId,
        isActiveMember: true,
        qapVarianceReasonNote: command.qapVarianceReasonNote?.trim() ?? '',
      };
    }

    let normalizedOutputCtlsCategories:
      | Record<string, CtlsReportingClass>
      | undefined;
    if (command.outputCtlsCategories !== undefined) {
      normalizedOutputCtlsCategories = {};
      for (const [rawLotId, cls] of Object.entries(
        command.outputCtlsCategories,
      )) {
        const lowerLotId = rawLotId.toLowerCase();
        if (lowerLotId in normalizedOutputCtlsCategories) {
          throw new ProductionAndDestructionError(
            'INVALID_PRODUCTION_INPUT',
            `Duplicate outputCtlsCategories key "${rawLotId}".`,
          );
        }
        normalizedOutputCtlsCategories[lowerLotId] = cls;
      }
    }

    const receiptAuditId = deriveIssue24ReceiptAuditId(
      tenantCtx.organizationId,
      command.idempotencyKey,
    );
    const fingerprint = computeIssue24CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'finalize-run',
      payload: {
        productionRunId: command.productionRunId.toLowerCase(),
        processLossMassTenthGrams: processLoss.toString(),
        destroyedByproductMassTenthGrams: destroyedByproduct.toString(),
        unaccountedVarianceTenthGrams: unaccountedVariance.toString(),
        declaredTotalInputMassTenthGrams: declaredInput?.toString() ?? null,
        declaredTotalOutputMassTenthGrams: declaredOutput?.toString() ?? null,
        declaredRequiresQapVarianceReview:
          command.declaredRequiresQapVarianceReview ?? null,
        placeOutputsOnComplianceHold:
          command.placeOutputsOnComplianceHold ?? false,
        qapVarianceReasonNote: command.qapVarianceReasonNote?.trim() ?? null,
        verifiedByQapUserId: qapSignOff?.verifiedByQapUserId ?? null,
        outputCtlsCategories: normalizedOutputCtlsCategories ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replayed = resolveReplayReceiptOrThrow({
        existingReceipt,
        expectedAction: 'finalize-run',
        expectedIdempotencyKey: command.idempotencyKey,
        expectedFingerprint: fingerprint,
      });
      if (replayed) {
        return {
          ...(replayed as unknown as FinalizeProductionRunResult),
          replayed: true,
        };
      }

      // Rank 1: Parent ProductionRun FOR UPDATE lock
      const run = await tx.findProductionRunForUpdate(
        tenantCtx.organizationId,
        command.productionRunId,
      );
      if (!run) {
        throw new ProductionAndDestructionError(
          'ENTITY_NOT_FOUND',
          `ProductionRun "${command.productionRunId}" not found.`,
        );
      }

      assertProductionRunMutable(run.status);
      if (run.status !== 'IN_PROGRESS') {
        throw new DomainRuleError(
          'INVALID_PRODUCTION_RUN_TRANSITION',
          `ProductionRun "${run.id}" must be IN_PROGRESS before finalization (got "${run.status}").`,
          { productionRunId: run.id, currentStatus: run.status },
        );
      }

      if (normalizedOutputCtlsCategories) {
        const runOutputLotIds = new Set(run.outputs.map((o) => o.outputLotId));
        for (const lotId of Object.keys(normalizedOutputCtlsCategories)) {
          if (!runOutputLotIds.has(lotId)) {
            throw new ProductionAndDestructionError(
              'INVALID_PRODUCTION_INPUT',
              `outputCtlsCategories key "${lotId}" does not match any output lot on ProductionRun "${run.id}".`,
            );
          }
        }
      }

      if (now.getTime() < run.startedAt.getTime()) {
        throw new DomainRuleError(
          'INVALID_TIMESTAMP',
          `ProductionRun "${run.id}" completedAt (${now.toISOString()}) cannot precede startedAt (${run.startedAt.toISOString()}).`,
          {
            productionRunId: run.id,
            startedAt: run.startedAt.toISOString(),
            completedAt: now.toISOString(),
          },
        );
      }

      // Rank 2: Org-scoped finalization advisory lock (serializes 2,400 kg/yr cap + multi-lot updates)
      await tx.acquireFinalizationAdvisoryLock(tenantCtx.organizationId);

      // Rank 3: Sorted CannabisLot FOR UPDATE locks across all referenced input + output lots
      const allLotIds = [
        ...new Set([
          ...run.inputs.map((i) => i.sourceLotId),
          ...run.outputs.map((o) => o.outputLotId),
        ]),
      ].sort((a, b) => a.localeCompare(b));

      const lockedLots = await tx.lockLotsForUpdateByIds(
        tenantCtx.organizationId,
        allLotIds,
      );
      const lotById = new Map(lockedLots.map((l) => [l.id, l]));

      for (const lotId of allLotIds) {
        if (!lotById.has(lotId)) {
          throw new ProductionAndDestructionError(
            'PRODUCTION_INTEGRITY_ERROR',
            `Locked CannabisLot "${lotId}" missing in organization "${tenantCtx.organizationId}".`,
          );
        }
      }

      const { thresholds } = await resolveOrgPolicyAndThresholds(
        tx,
        tenantCtx.organizationId,
      );

      // Re-validate all input & output 5-field B300 sub-balances against live locked lots
      const resolvedInputs = run.inputs.map((input) => {
        const sourceLot = lotById.get(input.sourceLotId)!;
        const deducted = resolveStageSubBalances({
          mode: 'DEDUCTION',
          lot: sourceLot,
          deltaMassTenthGrams: input.consumedMassTenthGrams,
          deltaFlowerMassTenthGrams: input.consumedFlowerMassTenthGrams,
          deltaNonFlowerMassTenthGrams: input.consumedNonFlowerMassTenthGrams,
          deltaTotalThcMg: input.consumedTotalThcMg,
          deltaDiscreteUnits: input.consumedDiscreteUnits,
          requireDiscreteUnitsOnPackaged: true,
          discreteUnitsErrorCode: 'B300_SUBBALANCE_REQUIRED',
        });
        return { input, sourceLot, deducted };
      });

      const resolvedOutputs = run.outputs.map((output) => {
        const outputLot = lotById.get(output.outputLotId)!;
        const added = resolveStageSubBalances({
          mode: 'ADDITION',
          lotStage: outputLot.lotStage,
          netMassTenthGrams: output.yieldedMassTenthGrams,
          flowerMassTenthGrams: output.yieldedFlowerMassTenthGrams,
          nonFlowerMassTenthGrams: output.yieldedNonFlowerMassTenthGrams,
          totalThcMg: output.yieldedTotalThcMg,
          discreteUnits: output.yieldedDiscreteUnits,
          requirePositiveYield: true,
        });
        return { output, outputLot, added };
      });

      const placeOutputsOnHold = command.placeOutputsOnComplianceHold === true;

      const evalResult = assertProductionRunFinalizable(
        {
          productionRunId: run.id,
          organizationId: tenantCtx.organizationId,
          runType: run.runType,
          currentStatus: run.status,
          inputs: resolvedInputs.map(({ input, sourceLot }) => ({
            sourceLotId: input.sourceLotId,
            organizationId: sourceLot.organizationId,
            consumedMassTenthGrams: input.consumedMassTenthGrams,
            availableLotMassTenthGrams: sourceLot.netMassTenthGrams,
            consumedDiscreteUnits: input.consumedDiscreteUnits,
          })),
          outputs: resolvedOutputs.map(({ output, outputLot }) => ({
            outputLotId: output.outputLotId,
            organizationId: outputLot.organizationId,
            yieldedMassTenthGrams: output.yieldedMassTenthGrams,
            yieldedDiscreteUnits: output.yieldedDiscreteUnits,
            complianceHold: outputLot.complianceHold || placeOutputsOnHold,
          })),
          processLossMassTenthGrams: processLoss,
          destroyedByproductMassTenthGrams: destroyedByproduct,
          unaccountedVarianceTenthGrams: unaccountedVariance,
          declaredTotalInputMassTenthGrams: declaredInput,
          declaredTotalOutputMassTenthGrams: declaredOutput,
          declaredRequiresQapVarianceReview:
            command.declaredRequiresQapVarianceReview,
          qapSignOff,
        },
        {
          qapVarianceThresholdBps: thresholds.qapVarianceThresholdBps,
          curingMoistureLossMinBps: thresholds.curingMoistureLossMinBps,
          curingMoistureLossMaxBps: thresholds.curingMoistureLossMaxBps,
        },
      );

      // Evaluate Micro-Processing 2,400 kg/yr cap & s. 21(3) in UTC completedAt year
      const calendarYear = now.getUTCFullYear();
      const priorFinalizedRuns = await tx.listFinalizedRunsInCalendarYear(
        tenantCtx.organizationId,
        calendarYear,
      );
      const capLotIds = [
        ...new Set([...allLotIds, ...collectRunLotIds(priorFinalizedRuns)]),
      ];
      const priorLotCtlsMap = await tx.findLotEstablishedCtlsCategories(
        tenantCtx.organizationId,
        capLotIds,
      );

      // Resolve authoritative immutable CTLS categories for all inputs and outputs
      const inputCtlsByLotId = new Map<string, CtlsReportingClass>();
      for (const { sourceLot } of resolvedInputs) {
        const established = priorLotCtlsMap.get(sourceLot.id) ?? null;
        const resolved = resolveImmutableLotCtlsCategory({
          lotId: sourceLot.id,
          lotStage: sourceLot.lotStage,
          priorCtlsCategory: established,
          flowerMassTenthGrams: sourceLot.flowerMassTenthGrams,
          nonFlowerMassTenthGrams: sourceLot.nonFlowerMassTenthGrams,
          totalThcMg: sourceLot.totalThcMg,
        });
        inputCtlsByLotId.set(sourceLot.id, resolved);
      }

      const outputCtlsByLotId = new Map<string, CtlsReportingClass>();
      for (const { outputLot, added } of resolvedOutputs) {
        const established = priorLotCtlsMap.get(outputLot.id) ?? null;
        const requested = normalizedOutputCtlsCategories?.[outputLot.id] ?? null;
        const resolved = assertExistingOutputLotCreditCompatible({
          outputLot,
          added,
          priorCtlsCategory: established,
          requestedCtlsCategory: requested,
        });
        outputCtlsByLotId.set(outputLot.id, resolved);
      }

      const combinedCtlsMap = new Map<string, CtlsReportingClass>(
        priorLotCtlsMap,
      );
      for (const [k, v] of inputCtlsByLotId) {
        combinedCtlsMap.set(k, v);
      }
      for (const [k, v] of outputCtlsByLotId) {
        combinedCtlsMap.set(k, v);
      }

      const priorEntries = priorFinalizedRuns.flatMap((priorRun) =>
        buildMicroProcessingEntriesForRun({
          run: priorRun,
          calendarYear,
          lotCtlsMap: combinedCtlsMap,
        }),
      );
      const incomingEntries = buildMicroProcessingEntriesForRun({
        run,
        calendarYear,
        lotCtlsMap: combinedCtlsMap,
        lockedLotOverrides: lotById,
      });

      const capResult = assertMicroProcessingWithinCap(
        {
          organizationId: tenantCtx.organizationId,
          calendarYear,
          entries: [...priorEntries, ...incomingEntries],
          incomingEntry: null,
        },
        { annualCapTenthGrams: thresholds.annualMicroProcessingCapTenthGrams },
      );

      // Order-independent monotonic taint + harvest-origin roomCode propagation BEFORE FINALIZED UPDATE
      const allInputsGrownOnSite = resolvedInputs.every(
        ({ sourceLot }) => sourceLot.isGrownOnSite === true,
      );
      const commonInputRoomCode = deriveCommonInputRoomCode(
        resolvedInputs.map(({ sourceLot }) => sourceLot.roomCode),
      );
      const shouldApplyHoldToOutputs =
        evalResult.requiresQapVarianceReview && placeOutputsOnHold;

      // 1. Deduct input lots
      for (const { sourceLot, deducted } of resolvedInputs) {
        const nextThc =
          sourceLot.totalThcMg !== null
            ? sourceLot.totalThcMg - (deducted.totalThcMg ?? 0n)
            : null;
        await tx.updateLotBalancesAndFlags({
          organizationId: tenantCtx.organizationId,
          lotId: sourceLot.id,
          expectedVersion: sourceLot.version,
          discreteUnits: sourceLot.discreteUnits - deducted.discreteUnits,
          netMassTenthGrams:
            sourceLot.netMassTenthGrams - deducted.netMassTenthGrams,
          flowerMassTenthGrams:
            sourceLot.flowerMassTenthGrams - deducted.flowerMassTenthGrams,
          nonFlowerMassTenthGrams:
            sourceLot.nonFlowerMassTenthGrams -
            deducted.nonFlowerMassTenthGrams,
          totalThcMg: nextThc,
          isGrownOnSite: sourceLot.isGrownOnSite,
          roomCode: sourceLot.roomCode,
          complianceHold: sourceLot.complianceHold,
        });
      }

      // 2. Credit output lots (must occur BEFORE UPDATE ProductionRun SET status = 'FINALIZED' for DB trigger)
      for (const { outputLot, added } of resolvedOutputs) {
        let nextThc: bigint | null = outputLot.totalThcMg;
        if (added.totalThcMg !== null) {
          nextThc = (outputLot.totalThcMg ?? 0n) + added.totalThcMg;
        }
        await tx.updateLotBalancesAndFlags({
          organizationId: tenantCtx.organizationId,
          lotId: outputLot.id,
          expectedVersion: outputLot.version,
          discreteUnits: outputLot.discreteUnits + added.discreteUnits,
          netMassTenthGrams:
            outputLot.netMassTenthGrams + added.netMassTenthGrams,
          flowerMassTenthGrams:
            outputLot.flowerMassTenthGrams + added.flowerMassTenthGrams,
          nonFlowerMassTenthGrams:
            outputLot.nonFlowerMassTenthGrams + added.nonFlowerMassTenthGrams,
          totalThcMg: nextThc,
          isGrownOnSite: outputLot.isGrownOnSite && allInputsGrownOnSite,
          roomCode: outputLot.roomCode ?? commonInputRoomCode,
          complianceHold:
            outputLot.complianceHold || shouldApplyHoldToOutputs,
        });
      }

      // 3. Finalize ProductionRun (fires DB trigger enforce_production_run_lifecycle_and_finalization)
      await tx.finalizeProductionRun({
        organizationId: tenantCtx.organizationId,
        productionRunId: run.id,
        totalInputMassTenthGrams: evalResult.totalInputMassTenthGrams,
        totalOutputMassTenthGrams: evalResult.totalOutputMassTenthGrams,
        processLossMassTenthGrams: evalResult.processLossMassTenthGrams,
        destroyedByproductMassTenthGrams:
          evalResult.destroyedByproductMassTenthGrams,
        unaccountedVarianceTenthGrams: evalResult.unaccountedVarianceTenthGrams,
        variancePercentage: evalResult.variancePctString,
        requiresQapVarianceReview: evalResult.requiresQapVarianceReview,
        qapVarianceReasonNote: evalResult.qapSignOffValid
          ? evalResult.qapVarianceReasonNote
          : null,
        verifiedByQapUserId: evalResult.qapSignOffValid
          ? evalResult.verifiedByQapUserId
          : null,
        completedAt: now,
      });

      // Lookup reversal provenance note if this is a compensating reversal ProductionRun
      let reversalReasonNote: string | null = null;
      let reversalBanner = '';
      if (run.reversesProductionRunId) {
        const [reasonMap, reversedRun] = await Promise.all([
          tx.findReversalRunReasonNotes(tenantCtx.organizationId, [run.id]),
          tx.findProductionRunById(
            tenantCtx.organizationId,
            run.reversesProductionRunId,
          ),
        ]);
        reversalReasonNote = reasonMap.get(run.id) ?? null;
        const reversedLabel = reversedRun?.runNumber ?? run.reversesProductionRunId;
        reversalBanner = ` [Reversal of ${reversedLabel}: ${reversalReasonNote ?? 'QAP/CFO authorized reversal'}]`;
      }

      // 4. Append immutable CanonicalInventoryEvent rows (signed 5-field deltas + zero-delta audit memos)
      const canonicalEventIds: string[] = [];

      for (const { sourceLot, deducted } of resolvedInputs) {
        const inputEvent = await tx.createCanonicalInventoryEvent({
          id: this.idGenerator().toLowerCase(),
          organizationId: tenantCtx.organizationId,
          cannabisLotId: sourceLot.id,
          productionRunId: run.id,
          destructionLogId: null,
          eventType: 'PRODUCTION_INPUT_CONSUME',
          ctlsReportingCategory: inputCtlsByLotId.get(sourceLot.id)!,
          netMassTenthGrams: -deducted.netMassTenthGrams,
          flowerMassTenthGrams: -deducted.flowerMassTenthGrams,
          nonFlowerMassTenthGrams: -deducted.nonFlowerMassTenthGrams,
          discreteUnits: -deducted.discreteUnits,
          totalThcMg:
            deducted.totalThcMg !== null ? -deducted.totalThcMg : null,
          reversesCanonicalEventId: null,
          reasonNote: `ProductionRun ${run.runNumber} input consumption.${reversalBanner}`,
          recordedByUserId: tenantCtx.userId,
          idempotencyKey: deriveScopedProductionCanonicalKey(
            tenantCtx.organizationId,
            'PROD_FINALIZE',
            command.idempotencyKey,
            `IN:${sourceLot.id}`,
          ),
          occurredAt: now,
        });
        canonicalEventIds.push(inputEvent.id);
      }

      for (const { outputLot, added } of resolvedOutputs) {
        const outputEvent = await tx.createCanonicalInventoryEvent({
          id: this.idGenerator().toLowerCase(),
          organizationId: tenantCtx.organizationId,
          cannabisLotId: outputLot.id,
          productionRunId: run.id,
          destructionLogId: null,
          eventType: 'PRODUCTION_OUTPUT_YIELD',
          ctlsReportingCategory: outputCtlsByLotId.get(outputLot.id)!,
          netMassTenthGrams: added.netMassTenthGrams,
          flowerMassTenthGrams: added.flowerMassTenthGrams,
          nonFlowerMassTenthGrams: added.nonFlowerMassTenthGrams,
          discreteUnits: added.discreteUnits,
          totalThcMg: added.totalThcMg,
          reversesCanonicalEventId: null,
          reasonNote: `ProductionRun ${run.runNumber} output yield.${reversalBanner}`,
          recordedByUserId: tenantCtx.userId,
          idempotencyKey: deriveScopedProductionCanonicalKey(
            tenantCtx.organizationId,
            'PROD_FINALIZE',
            command.idempotencyKey,
            `OUT:${outputLot.id}`,
          ),
          occurredAt: now,
        });
        canonicalEventIds.push(outputEvent.id);
      }

      const primaryInputLot = resolvedInputs[0]!.sourceLot;
      const primaryInputCtls = inputCtlsByLotId.get(primaryInputLot.id)!;

      if (evalResult.processLossMassTenthGrams > 0n) {
        const lossMemoEvent = await tx.createCanonicalInventoryEvent({
          id: this.idGenerator().toLowerCase(),
          organizationId: tenantCtx.organizationId,
          cannabisLotId: primaryInputLot.id,
          productionRunId: run.id,
          destructionLogId: null,
          eventType: 'PROCESS_LOSS',
          ctlsReportingCategory: primaryInputCtls,
          netMassTenthGrams: 0n,
          flowerMassTenthGrams: 0n,
          nonFlowerMassTenthGrams: 0n,
          discreteUnits: 0,
          totalThcMg: null,
          reversesCanonicalEventId: null,
          reasonNote: `Audit memo (zero balance delta): processLossMassTenthGrams=${evalResult.processLossMassTenthGrams.toString()}, destroyedByproductMassTenthGrams=${evalResult.destroyedByproductMassTenthGrams.toString()} on ${run.runNumber}.${reversalBanner}`,
          recordedByUserId: tenantCtx.userId,
          idempotencyKey: deriveScopedProductionCanonicalKey(
            tenantCtx.organizationId,
            'PROD_FINALIZE',
            command.idempotencyKey,
            'MEMO:PROCESS_LOSS',
          ),
          occurredAt: now,
        });
        canonicalEventIds.push(lossMemoEvent.id);
      }

      if (evalResult.unaccountedVarianceTenthGrams !== 0n) {
        const varianceMemoEvent = await tx.createCanonicalInventoryEvent({
          id: this.idGenerator().toLowerCase(),
          organizationId: tenantCtx.organizationId,
          cannabisLotId: primaryInputLot.id,
          productionRunId: run.id,
          destructionLogId: null,
          eventType: 'INVENTORY_ADJUSTMENT',
          ctlsReportingCategory: primaryInputCtls,
          netMassTenthGrams: 0n,
          flowerMassTenthGrams: 0n,
          nonFlowerMassTenthGrams: 0n,
          discreteUnits: 0,
          totalThcMg: null,
          reversesCanonicalEventId: null,
          reasonNote: `Audit memo (zero balance delta): unaccountedVarianceTenthGrams=${evalResult.unaccountedVarianceTenthGrams.toString()} (${evalResult.variancePctString}%), requiresQapVarianceReview=${String(evalResult.requiresQapVarianceReview)} on ${run.runNumber}.${reversalBanner}`,
          recordedByUserId: tenantCtx.userId,
          idempotencyKey: deriveScopedProductionCanonicalKey(
            tenantCtx.organizationId,
            'PROD_FINALIZE',
            command.idempotencyKey,
            'MEMO:VARIANCE',
          ),
          occurredAt: now,
        });
        canonicalEventIds.push(varianceMemoEvent.id);
      }

      const reloadedFinal = await tx.findProductionRunById(
        tenantCtx.organizationId,
        run.id,
      );
      if (!reloadedFinal) {
        throw new ProductionAndDestructionError(
          'PRODUCTION_INTEGRITY_ERROR',
          `Failed to reload finalized ProductionRun "${run.id}".`,
        );
      }

      const allOutputsOnComplianceHold =
        reloadedFinal.outputs.length > 0 &&
        reloadedFinal.outputs.every((o) => o.outputComplianceHold);

      const result: FinalizeProductionRunResult = {
        replayed: false,
        run: mapProductionRunRecordToSummary(
          reloadedFinal,
          combinedCtlsMap,
          reversalReasonNote,
        ),
        canonicalEventIds,
        microProcessingCapStatus: toCapMeterSummary(capResult),
        requiresQapVarianceReview: evalResult.requiresQapVarianceReview,
        allOutputsOnComplianceHold,
        boundaryKind: 'INTERNAL_QAP_POLICY',
        isStatutoryAllowance: false,
        warnings: [...evalResult.warnings],
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'ProductionRun',
        entityId: run.id,
        action: PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.FINALIZE_RUN,
        previousState: { status: run.status },
        nextState: {
          status: reloadedFinal.status,
          canonicalEventIds,
          commandReceipt: {
            schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: command.idempotencyKey.toLowerCase(),
            action: 'finalize-run',
            commandFingerprint: fingerprint,
            result,
          },
        },
      });

      return result;
    });
  }

  public async recordCompensatingCorrection(
    session: AuthSessionContext,
    rawCommand: RecordCompensatingCorrectionCommand,
  ): Promise<CompensatingCorrectionResult> {
    assertProductionRunQapOrCfoAuthority(session);
    const command = parseWithSchema(
      RecordCompensatingCorrectionCommandSchema,
      rawCommand,
      'record-compensating-correction command',
    );

    const trimmedReason = command.reasonNote.trim();
    if (trimmedReason.length < COMPENSATING_REASON_MIN_LENGTH) {
      throw new ProductionAndDestructionError(
        'COMPENSATING_REASON_REQUIRED',
        `Compensating corrections require a reasonNote of at least ${COMPENSATING_REASON_MIN_LENGTH} characters.`,
        { reasonLength: trimmedReason.length },
      );
    }

    const tenantCtx = toTenantExecutionContext(session);
    const now = this.clock.now();
    const receiptAuditId = deriveIssue24ReceiptAuditId(
      tenantCtx.organizationId,
      command.idempotencyKey,
    );

    if (command.mode === 'CANONICAL_EVENT_REVERSAL') {
      const parsedCmd = parseWithSchema(
        CanonicalEventReversalCommandSchema,
        rawCommand,
        'CANONICAL_EVENT_REVERSAL command',
      );
      const overrideNet =
        parsedCmd.overrideNetMassTenthGrams !== undefined
          ? parseExactBigInt(
              parsedCmd.overrideNetMassTenthGrams,
              'overrideNetMassTenthGrams',
            )
          : undefined;
      const overrideFlower =
        parsedCmd.overrideFlowerMassTenthGrams !== undefined
          ? parseExactBigInt(
              parsedCmd.overrideFlowerMassTenthGrams,
              'overrideFlowerMassTenthGrams',
            )
          : undefined;
      const overrideNonFlower =
        parsedCmd.overrideNonFlowerMassTenthGrams !== undefined
          ? parseExactBigInt(
              parsedCmd.overrideNonFlowerMassTenthGrams,
              'overrideNonFlowerMassTenthGrams',
            )
          : undefined;
      const overrideThc =
        parsedCmd.overrideTotalThcMg !== undefined
          ? parsedCmd.overrideTotalThcMg === null
            ? null
            : parseExactBigInt(
                parsedCmd.overrideTotalThcMg,
                'overrideTotalThcMg',
              )
          : undefined;

      const fingerprint = computeIssue24CommandFingerprint({
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        action: 'record-compensating-correction',
        payload: {
          mode: 'CANONICAL_EVENT_REVERSAL',
          reversesCanonicalEventId:
            parsedCmd.reversesCanonicalEventId.toLowerCase(),
          reasonNote: trimmedReason,
          overrideNetMassTenthGrams: overrideNet?.toString() ?? null,
          overrideFlowerMassTenthGrams: overrideFlower?.toString() ?? null,
          overrideNonFlowerMassTenthGrams: overrideNonFlower?.toString() ?? null,
          overrideDiscreteUnits: parsedCmd.overrideDiscreteUnits ?? null,
          overrideTotalThcMg:
            overrideThc === undefined
              ? undefined
              : overrideThc === null
                ? null
                : overrideThc.toString(),
        },
      });
      const scopedCanonicalKey = deriveScopedProductionCanonicalKey(
        tenantCtx.organizationId,
        'COMPENSATE',
        parsedCmd.idempotencyKey,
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
          expectedAction: 'record-compensating-correction',
          expectedIdempotencyKey: parsedCmd.idempotencyKey,
          expectedFingerprint: fingerprint,
        });
        if (replayed) {
          return {
            ...(replayed as unknown as CompensatingCorrectionResult),
            replayed: true,
          };
        }

        const originalEvent = await tx.findCanonicalEventById(
          tenantCtx.organizationId,
          parsedCmd.reversesCanonicalEventId,
        );
        if (!originalEvent) {
          throw new ProductionAndDestructionError(
            'ENTITY_NOT_FOUND',
            `CanonicalInventoryEvent "${parsedCmd.reversesCanonicalEventId}" not found.`,
          );
        }

        const lot = await tx.findLotForUpdate(tenantCtx.organizationId, {
          lotId: originalEvent.cannabisLotId,
        });
        if (!lot) {
          throw new ProductionAndDestructionError(
            'PRODUCTION_INTEGRITY_ERROR',
            `Target CannabisLot "${originalEvent.cannabisLotId}" not found.`,
          );
        }

        const deltaNet = overrideNet ?? -originalEvent.netMassTenthGrams;
        const deltaFlower =
          overrideFlower ?? -originalEvent.flowerMassTenthGrams;
        const deltaNonFlower =
          overrideNonFlower ?? -originalEvent.nonFlowerMassTenthGrams;
        const deltaUnits =
          parsedCmd.overrideDiscreteUnits ?? -originalEvent.discreteUnits;
        const deltaThc =
          overrideThc !== undefined
            ? overrideThc
            : originalEvent.totalThcMg !== null
              ? -originalEvent.totalThcMg
              : null;

        if (
          deltaThc !== null &&
          deltaThc !== 0n &&
          (deltaFlower !== 0n || deltaNonFlower !== 0n)
        ) {
          throw new DomainRuleError(
            'B300_AMBIGUOUS_DUTY_BASIS',
            'Compensating adjustment cannot mix extract totalThcMg with anatomical flower/non-flower mass.',
          );
        }

        const nextNet = lot.netMassTenthGrams + deltaNet;
        const nextFlower = lot.flowerMassTenthGrams + deltaFlower;
        const nextNonFlower = lot.nonFlowerMassTenthGrams + deltaNonFlower;
        const nextUnits = lot.discreteUnits + deltaUnits;
        const nextThc =
          deltaThc !== null
            ? (lot.totalThcMg ?? 0n) + deltaThc
            : lot.totalThcMg;

        if (nextNet < 0n) {
          throw new DomainRuleError(
            'INSUFFICIENT_LOT_MASS',
            `Compensating adjustment would leave negative netMassTenthGrams (${nextNet.toString()}) on lot "${lot.lotBarcode}".`,
          );
        }
        if (
          nextFlower < 0n ||
          nextNonFlower < 0n ||
          nextUnits < 0 ||
          (nextThc !== null && nextThc < 0n)
        ) {
          throw new ProductionAndDestructionError(
            'INSUFFICIENT_LOT_SUBBALANCE',
            `Compensating adjustment would leave negative B300 sub-balance or discreteUnits on lot "${lot.lotBarcode}".`,
          );
        }

        const isPlantStage = PLANT_TRACKED_LOT_STAGES.includes(lot.lotStage);
        const isExtractStage = EXTRACT_LOT_STAGES.has(lot.lotStage);
        const isPackagedExtract =
          lot.lotStage === 'PACKAGED_RETAIL_UNIT' &&
          originalEvent.ctlsReportingCategory === 'PACKAGED_EXTRACTS_AND_OTHER';
        const isExtractOrPackagedExtract = isExtractStage || isPackagedExtract;

        if (isPlantStage) {
          if (
            deltaNet !== 0n ||
            deltaFlower !== 0n ||
            deltaNonFlower !== 0n ||
            (deltaThc !== null && deltaThc !== 0n) ||
            nextNet !== 0n ||
            nextFlower !== 0n ||
            nextNonFlower !== 0n ||
            (nextThc !== null && nextThc !== 0n)
          ) {
            throw new ProductionAndDestructionError(
              'INVALID_PRODUCTION_INPUT',
              `Plant-tracked lot "${lot.lotBarcode}" (${lot.lotStage}) cannot carry gram mass or THC mg balances.`,
            );
          }
        } else if (isExtractOrPackagedExtract) {
          if (
            deltaFlower !== 0n ||
            deltaNonFlower !== 0n ||
            nextFlower !== 0n ||
            nextNonFlower !== 0n
          ) {
            throw new DomainRuleError(
              'B300_AMBIGUOUS_DUTY_BASIS',
              `Extract/THC lot "${lot.lotBarcode}" (${originalEvent.ctlsReportingCategory}) cannot carry anatomical flower or non-flower mass.`,
            );
          }
          if (isExtractStage && (deltaUnits !== 0 || nextUnits !== 0)) {
            throw new ProductionAndDestructionError(
              'INVALID_PRODUCTION_INPUT',
              `Mass-tracked extract lot "${lot.lotBarcode}" (${lot.lotStage}) cannot carry discreteUnits.`,
            );
          }
          if (nextNet === 0n && nextThc !== null && nextThc !== 0n) {
            throw new ProductionAndDestructionError(
              'B300_ORPHAN_SUBBALANCE',
              `Compensating adjustment leaving netMass=0 would orphan non-zero totalThcMg on lot "${lot.lotBarcode}".`,
            );
          }
          if (lot.lotStage === 'PACKAGED_RETAIL_UNIT') {
            if ((nextNet === 0n) !== (nextUnits === 0)) {
              throw new ProductionAndDestructionError(
                'B300_ORPHAN_SUBBALANCE',
                `PACKAGED_RETAIL_UNIT lot "${lot.lotBarcode}" must maintain lockstep mass and discreteUnits after compensating adjustment.`,
              );
            }
            if (nextNet > 0n && (nextThc === null || nextThc <= 0n)) {
              throw new ProductionAndDestructionError(
                'B300_THC_DELTA_REQUIRED',
                `PACKAGED_EXTRACTS_AND_OTHER lot "${lot.lotBarcode}" with positive netMass requires positive resulting totalThcMg.`,
              );
            }
          }
        } else {
          // Anatomical stages: FRESH_HARVEST, DRIED_FLOWER, TRIM_BIOMASS, PACKAGED_DRIED_AND_FRESH
          if (
            (deltaThc !== null && deltaThc !== 0n) ||
            (nextThc !== null && nextThc !== 0n)
          ) {
            throw new DomainRuleError(
              'B300_AMBIGUOUS_DUTY_BASIS',
              `Anatomical lot "${lot.lotBarcode}" (${lot.lotStage}) cannot carry extract totalThcMg.`,
            );
          }
          if (
            lot.lotStage === 'DRIED_FLOWER' &&
            (deltaNonFlower !== 0n || nextNonFlower !== 0n || nextFlower !== nextNet)
          ) {
            throw new ProductionAndDestructionError(
              'B300_SUBBALANCE_REQUIRED',
              `DRIED_FLOWER lot "${lot.lotBarcode}" requires resulting flowerMass === netMass (${nextNet.toString()}) and nonFlowerMass === 0.`,
            );
          }
          if (
            lot.lotStage === 'TRIM_BIOMASS' &&
            (deltaFlower !== 0n || nextFlower !== 0n || nextNonFlower !== nextNet)
          ) {
            throw new ProductionAndDestructionError(
              'B300_SUBBALANCE_REQUIRED',
              `TRIM_BIOMASS lot "${lot.lotBarcode}" requires resulting nonFlowerMass === netMass (${nextNet.toString()}) and flowerMass === 0.`,
            );
          }
          if (nextFlower + nextNonFlower !== nextNet) {
            throw new ProductionAndDestructionError(
              'B300_SUBBALANCE_REQUIRED',
              `Anatomical compensating adjustment requires resulting flower (${nextFlower.toString()}) + nonFlower (${nextNonFlower.toString()}) === netMass (${nextNet.toString()}).`,
            );
          }
          if (
            lot.lotStage !== 'PACKAGED_RETAIL_UNIT' &&
            (deltaUnits !== 0 || nextUnits !== 0)
          ) {
            throw new ProductionAndDestructionError(
              'INVALID_PRODUCTION_INPUT',
              `Mass-tracked anatomical lot "${lot.lotBarcode}" (${lot.lotStage}) cannot carry discreteUnits.`,
            );
          }
          if (
            lot.lotStage === 'PACKAGED_RETAIL_UNIT' &&
            (nextNet === 0n) !== (nextUnits === 0)
          ) {
            throw new ProductionAndDestructionError(
              'B300_ORPHAN_SUBBALANCE',
              `PACKAGED_RETAIL_UNIT lot "${lot.lotBarcode}" must maintain lockstep mass and discreteUnits after compensating adjustment.`,
            );
          }
          if (nextNet === 0n && (nextFlower !== 0n || nextNonFlower !== 0n)) {
            throw new ProductionAndDestructionError(
              'B300_ORPHAN_SUBBALANCE',
              `Compensating adjustment leaving netMass=0 would orphan non-zero B300 sub-balances on lot "${lot.lotBarcode}".`,
            );
          }
        }

        const updatedLot = await tx.updateLotBalancesAndFlags({
          organizationId: tenantCtx.organizationId,
          lotId: lot.id,
          expectedVersion: lot.version,
          discreteUnits: nextUnits,
          netMassTenthGrams: nextNet,
          flowerMassTenthGrams: nextFlower,
          nonFlowerMassTenthGrams: nextNonFlower,
          totalThcMg: nextThc,
          isGrownOnSite: lot.isGrownOnSite,
          roomCode: lot.roomCode,
          complianceHold: lot.complianceHold,
        });

        const compensatingEvent = await tx.createCanonicalInventoryEvent({
          id: this.idGenerator().toLowerCase(),
          organizationId: tenantCtx.organizationId,
          cannabisLotId: lot.id,
          productionRunId: originalEvent.productionRunId,
          destructionLogId: originalEvent.destructionLogId,
          eventType: 'INVENTORY_ADJUSTMENT',
          ctlsReportingCategory: originalEvent.ctlsReportingCategory,
          netMassTenthGrams: deltaNet,
          flowerMassTenthGrams: deltaFlower,
          nonFlowerMassTenthGrams: deltaNonFlower,
          discreteUnits: deltaUnits,
          totalThcMg: deltaThc,
          reversesCanonicalEventId: originalEvent.id,
          reasonNote: trimmedReason,
          recordedByUserId: tenantCtx.userId,
          idempotencyKey: scopedCanonicalKey,
          occurredAt: now,
        });

        const result: CompensatingCorrectionResult = {
          replayed: false,
          mode: 'CANONICAL_EVENT_REVERSAL',
          canonicalEvent: mapCanonicalEventToSummary(compensatingEvent),
          updatedLot: mapLotRecordToProductionSummary(
            updatedLot,
            originalEvent.ctlsReportingCategory,
          ),
        };

        await tx.createAuditLog({
          id: receiptAuditId,
          organizationId: tenantCtx.organizationId,
          actorUserId: tenantCtx.userId,
          entityType: 'CanonicalInventoryEvent',
          entityId: compensatingEvent.id,
          action:
            PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.CANONICAL_EVENT_REVERSED,
          previousState: {
            reversesCanonicalEventId: originalEvent.id,
            lotNetMassTenthGrams: lot.netMassTenthGrams.toString(),
          },
          nextState: {
            reasonNote: trimmedReason,
            authorizedByUserId: session.userId,
            authorizedByRole: session.role,
            commandReceipt: {
              schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
              idempotencyKey: parsedCmd.idempotencyKey.toLowerCase(),
              action: 'record-compensating-correction',
              commandFingerprint: fingerprint,
              result,
            },
          },
        });

        return result;
      });
    }

    // REVERSAL_PRODUCTION_RUN mode
    const parsedCmd = parseWithSchema(
      ReversalProductionRunCommandSchema,
      rawCommand,
      'REVERSAL_PRODUCTION_RUN command',
    );
    const startedAt =
      parsedCmd.startedAt !== undefined && parsedCmd.startedAt !== null
        ? parseIsoTimestampOrThrow(parsedCmd.startedAt, 'startedAt')
        : now;

    const fingerprint = computeIssue24CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'record-compensating-correction',
      payload: {
        mode: 'REVERSAL_PRODUCTION_RUN',
        reversesProductionRunId:
          parsedCmd.reversesProductionRunId.toLowerCase(),
        runNumber: parsedCmd.runNumber ?? null,
        runType: parsedCmd.runType ?? null,
        startedAt: parsedCmd.startedAt ?? null,
        reasonNote: trimmedReason,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replayed = resolveReplayReceiptOrThrow({
        existingReceipt,
        expectedAction: 'record-compensating-correction',
        expectedIdempotencyKey: parsedCmd.idempotencyKey,
        expectedFingerprint: fingerprint,
      });
      if (replayed) {
        return {
          ...(replayed as unknown as CompensatingCorrectionResult),
          replayed: true,
        };
      }

      const targetRun = await tx.findProductionRunById(
        tenantCtx.organizationId,
        parsedCmd.reversesProductionRunId,
      );
      if (!targetRun) {
        throw new ProductionAndDestructionError(
          'ENTITY_NOT_FOUND',
          `ProductionRun "${parsedCmd.reversesProductionRunId}" not found.`,
        );
      }
      if (targetRun.status !== 'FINALIZED') {
        throw new ProductionAndDestructionError(
          'INVALID_REVERSAL_TARGET',
          `Only FINALIZED ProductionRuns can be reversed via a reversal run (got "${targetRun.status}").`,
          { targetRunId: targetRun.id, targetStatus: targetRun.status },
        );
      }

      const reversalRunId = this.idGenerator().toLowerCase();
      const runNumber =
        parsedCmd.runNumber?.trim().toUpperCase() ??
        buildCanonicalRunNumber(startedAt.getUTCFullYear(), reversalRunId);

      const createdReversal = await tx.createProductionRun({
        id: reversalRunId,
        organizationId: tenantCtx.organizationId,
        runNumber,
        runType: parsedCmd.runType ?? targetRun.runType,
        executedByUserId: tenantCtx.userId,
        reversesProductionRunId: targetRun.id,
        startedAt,
      });

      const result: CompensatingCorrectionResult = {
        replayed: false,
        mode: 'REVERSAL_PRODUCTION_RUN',
        reversalRun: mapProductionRunRecordToSummary(
          createdReversal,
          new Map(),
          trimmedReason,
        ),
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'ProductionRun',
        entityId: createdReversal.id,
        action: PRODUCTION_AND_DESTRUCTION_AUDIT_ACTIONS.REVERSAL_RUN_CREATED,
        previousState: {
          reversesProductionRunId: targetRun.id,
          reversedRunNumber: targetRun.runNumber,
        },
        nextState: {
          reversesProductionRunId: targetRun.id,
          reversedRunNumber: targetRun.runNumber,
          reasonNote: trimmedReason,
          authorizedByUserId: session.userId,
          authorizedByRole: session.role,
          commandReceipt: {
            schemaVersion: PRODUCTION_AND_DESTRUCTION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: parsedCmd.idempotencyKey.toLowerCase(),
            action: 'record-compensating-correction',
            commandFingerprint: fingerprint,
            result,
          },
        },
      });

      return result;
    });
  }
}
