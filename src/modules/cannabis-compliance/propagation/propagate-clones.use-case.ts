import { randomUUID } from 'node:crypto';
import type { CannabisPathogenStatus } from '@prisma/client';
import { ZodError } from 'zod';
import { JsonPolicyConfigAdapter } from '@/core/config/policy-loader';
import { DomainRuleError } from '@/core/domain';
import {
  assertCanopyWithinMicroLimit,
  assertMotherEligibleForPropagation,
  extractCannabisPolicyThresholds,
  type CanopyTierInput,
  type MotherAdvisoryCode,
} from '@/core/domain/cannabis';
import {
  GRID_PRESETS,
  type GridPreset,
  type ILabelTagPort,
  PUNCH_STYLES,
  type PunchStyle,
} from '@/core/ports/label-tag.port';
import {
  assertCapability,
  assertSessionAssurance,
  type AuthSessionContext,
  toTenantExecutionContext,
} from '@/modules/shared-ops/auth';
import { isValidUuid } from '@/modules/shared-ops/auth/auth.contracts';
import {
  LocationCustodyError,
  type LocationZoningService,
} from '@/modules/shared-ops/locations-qr/location-zoning.service';
import {
  type ActiveCanopyMeter,
  ACTIVE_CANOPY_CULTIVATION_STAGES,
  buildCanonicalCloneLotBarcode,
  buildCanonicalMotherBarcode,
  buildLotLabelBundle,
  type CannabisLotSummary,
  type CannabisStrainSummary,
  computeActiveCanopyMeter,
  computePropagationCommandFingerprint,
  type CreateStrainCommand,
  CreateStrainCommandSchema,
  type CreateStrainResult,
  deriveCommandReceiptAuditId,
  deriveScopedCanonicalEventIdempotencyKey,
  type GeneratedLotLabelResult,
  type LockedCannabisLotRecord,
  type LockedPropagationStorageLocation,
  type LotLabelBundle,
  type LotLabelSpec,
  mapLotRecordToSummary,
  type MoveLotLocationCommand,
  MoveLotLocationCommandSchema,
  type MoveLotLocationResult,
  type PathogenTestedAtSource,
  PROPAGATION_AUDIT_ACTIONS,
  PROPAGATION_RECEIPT_SCHEMA_VERSION,
  type PropagateClonesCommand,
  PropagateClonesCommandSchema,
  type PropagateClonesResult,
  type PropagationCommandAction,
  PropagationError,
  type PropagationOverviewResult,
  type PropagationRepository,
  type PropagationTx,
  type RegisterMotherCommand,
  RegisterMotherCommandSchema,
  type RegisterMotherResult,
  resolveCanonicalLotBarcodeInput,
  resolveLotRoomCode,
  resolvePathogenTestedAt,
  resolveRequestedCanopyAreaSqCm,
  type StoredPropagationCommandReceipt,
  type UpdateMotherPathogenStatusCommand,
  UpdateMotherPathogenStatusCommandSchema,
  type UpdateMotherPathogenStatusResult,
} from './propagation.contracts';

export interface PropagateClonesUseCaseDeps {
  readonly repository: PropagationRepository;
  readonly zoningService: LocationZoningService;
  readonly labelTagPort: ILabelTagPort;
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
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        `Invalid ${label}: ${err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`,
      );
    }
    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      `Invalid ${label} payload.`,
    );
  }
}

function parseDeviceTimestamp(
  raw: string | undefined,
  fallbackNow: Date,
): Date {
  if (raw === undefined) {
    return fallbackNow;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      'deviceTimestamp cannot be empty when provided.',
    );
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      'deviceTimestamp must be a valid ISO-8601 timestamp.',
    );
  }
  return parsed;
}

function assertQapOrCfoAal2ForHoldRelease(session: AuthSessionContext): void {
  if (session.role === 'CANNABIS_QAP_COMPLIANCE') {
    assertCapability(session, 'FR-CAN-01:hold-release');
    return;
  }
  if (session.role === 'ARCHITECT_CFO') {
    assertCapability(session, 'FR-CAN-01:update');
    assertSessionAssurance(session, 'aal2');
    return;
  }
  // All other roles fail closed through central RBAC matrix
  assertCapability(session, 'FR-CAN-01:hold-release');
}

function resolveReplayReceiptOrThrow(params: {
  readonly existingReceipt: StoredPropagationCommandReceipt | null;
  readonly hasConflictingCustodyEvent: boolean;
  readonly hasConflictingCanonicalEvent: boolean;
  readonly expectedAction: PropagationCommandAction;
  readonly expectedIdempotencyKey: string;
  readonly expectedFingerprint: string;
}): Record<string, unknown> | null {
  const { existingReceipt } = params;
  if (!existingReceipt) {
    if (
      params.hasConflictingCustodyEvent ||
      params.hasConflictingCanonicalEvent
    ) {
      throw new PropagationError(
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key was already used by another propagation or custody transaction.',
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
    throw new PropagationError(
      'IDEMPOTENCY_KEY_REUSED',
      'Idempotency-Key was already used with a different command action, actor, or payload.',
    );
  }

  return existingReceipt.result;
}

async function resolveOrgPolicyAndThresholds(
  tx: PropagationTx,
  organizationId: string,
) {
  const org = await tx.readOrganizationRecord(organizationId);
  if (!org) {
    throw new PropagationError(
      'PROPAGATION_INTEGRITY_ERROR',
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
  tx: PropagationTx,
  organizationId: string,
  lookup: {
    readonly storageLocationId?: string;
    readonly locationBarcode?: string;
  },
): Promise<LockedPropagationStorageLocation> {
  const normalizedBarcode = lookup.locationBarcode?.trim().toUpperCase();
  if (!lookup.storageLocationId && !normalizedBarcode) {
    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      'Either storageLocationId or locationBarcode is required.',
    );
  }

  const location = await tx.findStorageLocationForUpdate(organizationId, {
    storageLocationId: lookup.storageLocationId,
    locationBarcode: normalizedBarcode,
  });

  if (!location) {
    // Fail closed with 422 SITE_ZONING_VIOLATION without disclosing cross-tenant location existence.
    throw new LocationCustodyError(
      'SITE_ZONING_VIOLATION',
      'Destination storage location is unavailable or violates site zoning (RULE-ZONE-001).',
    );
  }

  if (
    normalizedBarcode &&
    location.fullQrBarcode.toUpperCase() !== normalizedBarcode
  ) {
    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      'Provided storageLocationId and locationBarcode refer to different locations.',
    );
  }

  return location;
}

function assertLotBarcodeMatchesIfProvided(
  actualBarcode: string,
  providedBarcode: string | undefined,
  idFieldName: string,
  barcodeFieldName: string,
): void {
  if (
    providedBarcode &&
    actualBarcode.toUpperCase() !== providedBarcode.trim().toUpperCase()
  ) {
    throw new PropagationError(
      'INVALID_PROPAGATION_INPUT',
      `Provided ${idFieldName} and ${barcodeFieldName} refer to different lots.`,
    );
  }
}

function buildCanopyTiersFromLots(
  organizationId: string,
  lots: readonly LockedCannabisLotRecord[],
): CanopyTierInput[] {
  return lots
    .filter(
      (lot) =>
        ACTIVE_CANOPY_CULTIVATION_STAGES.includes(lot.lotStage) &&
        lot.discreteUnits > 0 &&
        lot.canopyAreaSqCm !== null &&
        lot.canopyAreaSqCm > 0,
    )
    .map((lot) => ({
      tierId: lot.id,
      organizationId,
      roomCode: lot.roomCode,
      areaPerTierSqCm: lot.canopyAreaSqCm!,
      stackedTierCount: 1,
      isActive: true,
    }));
}

/**
 * FR-CAN-01 Application Use Case:
 * 3-Tap Mother/Clone Propagation, HLVd Pathogen Quarantine, QR Hang-Tag/ZPL Labels,
 * RULE-ZONE-001 Location Enforcement, and 800 m² Stacked Canopy Tracking.
 */
export class PropagateClonesUseCase {
  private readonly repository: PropagationRepository;
  private readonly zoningService: LocationZoningService;
  private readonly labelTagPort: ILabelTagPort;
  private readonly clock: { now(): Date };
  private readonly idGenerator: () => string;

  public constructor(deps: PropagateClonesUseCaseDeps) {
    this.repository = deps.repository;
    this.zoningService = deps.zoningService;
    this.labelTagPort = deps.labelTagPort;
    this.clock = deps.clock ?? { now: () => new Date() };
    this.idGenerator = deps.idGenerator ?? (() => randomUUID());
  }

  public async getOverview(
    session: AuthSessionContext,
  ): Promise<PropagationOverviewResult> {
    assertCapability(session, 'FR-CAN-01');
    const tenantCtx = toTenantExecutionContext(session);

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const { organizationName, thresholds } =
        await resolveOrgPolicyAndThresholds(tx, tenantCtx.organizationId);

      const [strains, allLots, locations] = await Promise.all([
        tx.listStrains(tenantCtx.organizationId),
        tx.listCannabisLots(tenantCtx.organizationId),
        tx.listCannabisLocations(tenantCtx.organizationId),
      ]);

      const summaries = allLots.map(mapLotRecordToSummary);
      const mothers = summaries.filter((l) => l.lotStage === 'MOTHER_PLANT');
      const activeLots = summaries.filter((l) =>
        ACTIVE_CANOPY_CULTIVATION_STAGES.includes(l.lotStage),
      );
      const canopyMeter = computeActiveCanopyMeter({
        organizationId: tenantCtx.organizationId,
        lots: allLots,
        maxCanopySqCm: thresholds.maxCanopySqCm,
      });

      return {
        organizationId: tenantCtx.organizationId,
        organizationName,
        strains,
        mothers,
        activeLots,
        locations,
        canopyMeter,
      };
    });
  }

  public async generateLotLabel(
    session: AuthSessionContext,
    input: {
      readonly lotId: string;
      readonly format?: 'pdf' | 'svg' | 'zpl';
      readonly gridPreset?: GridPreset;
      readonly punchStyle?: PunchStyle;
      readonly dpi?: 203 | 300;
    },
  ): Promise<GeneratedLotLabelResult> {
    assertCapability(session, 'FR-CAN-01');
    if (!isValidUuid(input.lotId)) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        'Query parameter "lotId" must be a valid UUID.',
      );
    }

    const format = input.format ?? 'pdf';
    if (format !== 'pdf' && format !== 'svg' && format !== 'zpl') {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        `Unsupported label format "${String(format)}". Expected pdf, svg, or zpl.`,
      );
    }

    const gridPreset = input.gridPreset ?? '12_UP_3X4';
    if (!GRID_PRESETS.includes(gridPreset)) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        `Unsupported gridPreset "${String(gridPreset)}".`,
      );
    }

    const punchStyle = input.punchStyle ?? 'SINGLE_OVAL_SLOT_15X4MM';
    if (!PUNCH_STYLES.includes(punchStyle)) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        `Unsupported punchStyle "${String(punchStyle)}".`,
      );
    }

    const dpi = input.dpi ?? 203;
    if (dpi !== 203 && dpi !== 300) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        `Unsupported ZPL dpi "${String(dpi)}". Expected 203 or 300.`,
      );
    }

    const tenantCtx = toTenantExecutionContext(session);
    const labelSpec = await this.repository.withTenantTransaction(
      tenantCtx,
      async (tx) => {
        const org = await tx.readOrganizationRecord(tenantCtx.organizationId);
        const lot = await tx.findCannabisLotById(
          tenantCtx.organizationId,
          input.lotId,
        );
        if (!lot) {
          throw new PropagationError(
            'ENTITY_NOT_FOUND',
            `Cannabis lot "${input.lotId}" not found.`,
          );
        }

        const spec: LotLabelSpec = {
          code: lot.lotBarcode,
          caption: `${lot.strainName} (${lot.lotStage})`,
          subCaption: `${lot.discreteUnits} plants | ${lot.roomCode ?? 'UNASSIGNED'}`,
          organizationLabel: org?.name,
          gridPreset,
          punchStyle,
          dpi,
        };
        return spec;
      },
    );

    const bundle = buildLotLabelBundle(this.labelTagPort, labelSpec);
    if (format === 'pdf') {
      return {
        format: 'pdf',
        code: bundle.code,
        contentType: 'application/pdf',
        filename: `${bundle.code}-tags.pdf`,
        bodyBytes: Uint8Array.from(
          Buffer.from(bundle.qrSheetPdfBase64, 'base64'),
        ),
      };
    }
    if (format === 'svg') {
      return {
        format: 'svg',
        code: bundle.code,
        contentType: 'image/svg+xml; charset=utf-8',
        filename: `${bundle.code}-tags.svg`,
        bodyText: bundle.qrSheetSvgPages[0] ?? '',
      };
    }
    return {
      format: 'zpl',
      code: bundle.code,
      contentType: 'text/plain; charset=utf-8',
      filename: `${bundle.code}.zpl`,
      bodyText: bundle.zpl,
    };
  }

  public async createStrain(
    session: AuthSessionContext,
    rawCommand: CreateStrainCommand,
  ): Promise<CreateStrainResult> {
    assertCapability(session, 'FR-CAN-01');
    const command = parseWithSchema(
      CreateStrainCommandSchema,
      rawCommand,
      'create-strain command',
    );
    const tenantCtx = toTenantExecutionContext(session);
    const normalizedKey = command.idempotencyKey.toLowerCase();
    const receiptAuditId = deriveCommandReceiptAuditId(
      tenantCtx.organizationId,
      normalizedKey,
    );
    const fingerprint = computePropagationCommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'create-strain',
      payload: {
        name: command.name,
        lineage: command.lineage ?? null,
        targetThcPct: command.targetThcPct ?? null,
        targetTerpeneProfile: command.targetTerpeneProfile ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      await tx.acquireOrganizationLock(tenantCtx.organizationId);

      const [existingReceipt, conflictingCustody, conflictingCanonical] =
        await Promise.all([
          tx.findCommandReceipt(tenantCtx.organizationId, receiptAuditId),
          tx.findCustodyEventByIdempotencyKey(
            tenantCtx.organizationId,
            normalizedKey,
          ),
          tx.findCanonicalEventByIdempotencyKey(
            tenantCtx.organizationId,
            deriveScopedCanonicalEventIdempotencyKey(
              tenantCtx.organizationId,
              normalizedKey,
            ),
          ),
        ]);

      const replay = resolveReplayReceiptOrThrow({
        existingReceipt,
        hasConflictingCustodyEvent: conflictingCustody !== null,
        hasConflictingCanonicalEvent: conflictingCanonical !== null,
        expectedAction: 'create-strain',
        expectedIdempotencyKey: normalizedKey,
        expectedFingerprint: fingerprint,
      });
      if (replay) {
        return {
          replayed: true,
          strain: replay.strain as CannabisStrainSummary,
        };
      }

      const existingByName = await tx.findStrainByName(
        tenantCtx.organizationId,
        command.name,
      );
      if (existingByName) {
        throw new PropagationError(
          'STRAIN_NAME_CONFLICT',
          `CannabisStrain "${command.name}" already exists in this organization.`,
        );
      }

      const strain = await tx.createStrain({
        id: this.idGenerator(),
        organizationId: tenantCtx.organizationId,
        name: command.name,
        lineage: command.lineage ?? null,
        targetThcPct: command.targetThcPct ?? null,
        targetTerpeneProfile: command.targetTerpeneProfile ?? null,
      });

      const compactResult = { strain };
      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'CannabisStrain',
        entityId: strain.id,
        action: PROPAGATION_AUDIT_ACTIONS.CREATE_STRAIN,
        previousState: null,
        nextState: {
          strain,
          commandReceipt: {
            schemaVersion: PROPAGATION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: normalizedKey,
            action: 'create-strain',
            commandFingerprint: fingerprint,
            result: compactResult,
          },
        },
      });

      return {
        replayed: false,
        strain,
      };
    });
  }

  public async registerMother(
    session: AuthSessionContext,
    rawCommand: RegisterMotherCommand,
  ): Promise<RegisterMotherResult> {
    assertCapability(session, 'FR-CAN-01');
    const command = parseWithSchema(
      RegisterMotherCommandSchema,
      rawCommand,
      'register-mother command',
    );

    if (
      (command.strainId && command.newStrain) ||
      (!command.strainId && !command.newStrain)
    ) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        'Provide either strainId or newStrain (not both) when registering a mother lot.',
      );
    }

    const plantCount = command.plantCount ?? 1;
    if (!Number.isSafeInteger(plantCount) || plantCount < 1) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        'plantCount must be an integer >= 1.',
      );
    }

    const pathogenStatus: CannabisPathogenStatus =
      command.pathogenStatus ?? 'UNTESTED';
    const now = this.clock.now();
    const deviceTimestamp = parseDeviceTimestamp(command.deviceTimestamp, now);
    const testedAtResolution = resolvePathogenTestedAt(
      pathogenStatus,
      command.pathogenTestedAt,
      now,
    );

    const tenantCtx = toTenantExecutionContext(session);
    const normalizedKey = command.idempotencyKey.toLowerCase();
    const receiptAuditId = deriveCommandReceiptAuditId(
      tenantCtx.organizationId,
      normalizedKey,
    );
    const scopedCanonicalKey = deriveScopedCanonicalEventIdempotencyKey(
      tenantCtx.organizationId,
      normalizedKey,
    );

    const fingerprint = computePropagationCommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'register-mother',
      payload: {
        strainId: command.strainId ?? null,
        newStrain: command.newStrain ?? null,
        lotBarcode: command.lotBarcode?.trim().toUpperCase() ?? null,
        plantCount,
        pathogenStatus,
        pathogenTestedAt: command.pathogenTestedAt ?? null,
        storageLocationId: command.storageLocationId ?? null,
        locationBarcode: command.locationBarcode?.trim().toUpperCase() ?? null,
        roomCode: command.roomCode?.trim() ?? null,
        canopyAreaSqCmSpecified: command.canopyAreaSqCm !== undefined,
        canopyAreaSqCm: command.canopyAreaSqCm ?? null,
        areaPerTierSqCm: command.areaPerTierSqCm ?? null,
        lengthCm: command.lengthCm ?? null,
        widthCm: command.widthCm ?? null,
        stackedTierCount: command.stackedTierCount ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      await tx.acquireOrganizationLock(tenantCtx.organizationId);

      const [existingReceipt, conflictingCustody, conflictingCanonical] =
        await Promise.all([
          tx.findCommandReceipt(tenantCtx.organizationId, receiptAuditId),
          tx.findCustodyEventByIdempotencyKey(
            tenantCtx.organizationId,
            normalizedKey,
          ),
          tx.findCanonicalEventByIdempotencyKey(
            tenantCtx.organizationId,
            scopedCanonicalKey,
          ),
        ]);

      const replay = resolveReplayReceiptOrThrow({
        existingReceipt,
        hasConflictingCustodyEvent: conflictingCustody !== null,
        hasConflictingCanonicalEvent: conflictingCanonical !== null,
        expectedAction: 'register-mother',
        expectedIdempotencyKey: normalizedKey,
        expectedFingerprint: fingerprint,
      });
      if (replay) {
        const labelSpec = replay.labelSpec as LotLabelSpec;
        return {
          replayed: true,
          lot: replay.lot as CannabisLotSummary,
          custodyEventId: replay.custodyEventId as string,
          canonicalInventoryEventId: replay.canonicalInventoryEventId as string,
          complianceWarnings: replay.complianceWarnings as string[],
          pathogenTestedAtSource:
            replay.pathogenTestedAtSource as PathogenTestedAtSource,
          canopyMeter: replay.canopyMeter as ActiveCanopyMeter,
          labels: buildLotLabelBundle(this.labelTagPort, labelSpec),
        };
      }

      const { organizationName, policy, thresholds } =
        await resolveOrgPolicyAndThresholds(tx, tenantCtx.organizationId);

      // 1. Resolve or create strain
      let strain: CannabisStrainSummary | null = null;
      if (command.strainId) {
        strain = await tx.findStrainById(
          tenantCtx.organizationId,
          command.strainId,
        );
        if (!strain) {
          throw new PropagationError(
            'ENTITY_NOT_FOUND',
            `CannabisStrain "${command.strainId}" not found.`,
          );
        }
      } else if (command.newStrain) {
        strain =
          (await tx.findStrainByName(
            tenantCtx.organizationId,
            command.newStrain.name,
          )) ??
          (await tx.createStrain({
            id: this.idGenerator(),
            organizationId: tenantCtx.organizationId,
            name: command.newStrain.name,
            lineage: command.newStrain.lineage ?? null,
            targetThcPct: command.newStrain.targetThcPct ?? null,
            targetTerpeneProfile: command.newStrain.targetTerpeneProfile ?? null,
          }));
      }
      if (!strain) {
        throw new PropagationError(
          'INVALID_PROPAGATION_INPUT',
          'Unable to resolve CannabisStrain.',
        );
      }

      // 2. Resolve & validate destination location (RULE-ZONE-001)
      const destination = await resolveCannabisDestinationOrFailClosed(
        tx,
        tenantCtx.organizationId,
        {
          storageLocationId: command.storageLocationId,
          locationBarcode: command.locationBarcode,
        },
      );

      const lotId = this.idGenerator();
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

      const roomCode = resolveLotRoomCode({
        mode: 'CREATE',
        requestedRoomCode: command.roomCode,
        destinationContainerCode: destination.containerCode,
      });

      // 3. Resolve optional canopy area & enforce 800 m² stacked ceiling
      const resolvedCanopyAreaSqCm = resolveRequestedCanopyAreaSqCm(
        command,
        tenantCtx.organizationId,
        lotId,
      );
      const canopyAreaSqCm =
        resolvedCanopyAreaSqCm === undefined ? null : resolvedCanopyAreaSqCm;

      const existingActiveLots = await tx.listActiveCultivationLotsForUpdate(
        tenantCtx.organizationId,
      );
      const projectedTiers = buildCanopyTiersFromLots(
        tenantCtx.organizationId,
        existingActiveLots,
      );
      if (canopyAreaSqCm !== null && canopyAreaSqCm > 0) {
        projectedTiers.push({
          tierId: lotId,
          organizationId: tenantCtx.organizationId,
          roomCode,
          areaPerTierSqCm: canopyAreaSqCm,
          stackedTierCount: 1,
          isActive: true,
        });
      }
      assertCanopyWithinMicroLimit(
        {
          organizationId: tenantCtx.organizationId,
          tiers: projectedTiers,
        },
        { maxCanopySqCm: thresholds.maxCanopySqCm },
      );

      // 4. Mint canonical multi-tenant safe barcode
      const lotBarcode = resolveCanonicalLotBarcodeInput(
        command.lotBarcode,
        buildCanonicalMotherBarcode(lotId),
      );
      const complianceHold = pathogenStatus === 'QUARANTINED_POSITIVE';

      const createdLot = await tx.createLot({
        id: lotId,
        organizationId: tenantCtx.organizationId,
        lotBarcode,
        strainId: strain.id,
        parentMotherLotId: null,
        lotStage: 'MOTHER_PLANT',
        pathogenStatus,
        pathogenTestedAt: testedAtResolution.pathogenTestedAt,
        canopyAreaSqCm,
        roomCode,
        trackingUnit: 'PLANTS',
        discreteUnits: plantCount,
        storageLocationId: destination.id,
        complianceHold,
      });

      const custodyEvent = await tx.createCustodyEvent({
        id: this.idGenerator(),
        organizationId: tenantCtx.organizationId,
        cannabisLotId: createdLot.id,
        actorUserId: tenantCtx.userId,
        idempotencyKey: normalizedKey,
        fromLocationBarcode: null,
        toLocationBarcode: destination.fullQrBarcode,
        expectedVersion: 1,
        complianceWarnings: zoningDecision.warnings,
        deviceTimestamp,
      });

      const canonicalEvent = await tx.createCanonicalInventoryEvent({
        id: this.idGenerator(),
        organizationId: tenantCtx.organizationId,
        cannabisLotId: createdLot.id,
        eventType: 'PROPAGATION_SPAWN',
        ctlsReportingCategory: 'VEGETATIVE_PLANTS',
        netMassTenthGrams: 0n,
        flowerMassTenthGrams: 0n,
        nonFlowerMassTenthGrams: 0n,
        discreteUnits: plantCount,
        totalThcMg: null,
        reasonNote: `Mother registration (${createdLot.lotBarcode})`,
        recordedByUserId: tenantCtx.userId,
        idempotencyKey: scopedCanonicalKey,
        occurredAt: deviceTimestamp,
      });

      const updatedActiveLots = [...existingActiveLots, createdLot];
      const canopyMeter = computeActiveCanopyMeter({
        organizationId: tenantCtx.organizationId,
        lots: updatedActiveLots,
        maxCanopySqCm: thresholds.maxCanopySqCm,
      });

      const lotSummary = mapLotRecordToSummary(createdLot);
      const labelSpec: LotLabelSpec = {
        code: lotSummary.lotBarcode,
        caption: `${lotSummary.strainName} (MOTHER_PLANT)`,
        subCaption: `${lotSummary.discreteUnits} plants | ${lotSummary.roomCode ?? 'UNASSIGNED'} | ${lotSummary.pathogenStatus}`,
        organizationLabel: organizationName,
        gridPreset: command.gridPreset ?? '12_UP_3X4',
        punchStyle: command.punchStyle ?? 'SINGLE_OVAL_SLOT_15X4MM',
        dpi: command.dpi ?? 203,
      };

      const compactReceiptResult = {
        lot: lotSummary,
        custodyEventId: custodyEvent.id,
        canonicalInventoryEventId: canonicalEvent.id,
        complianceWarnings: [...zoningDecision.warnings],
        pathogenTestedAtSource: testedAtResolution.source,
        canopyMeter,
        labelSpec,
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'CannabisLot',
        entityId: createdLot.id,
        action: PROPAGATION_AUDIT_ACTIONS.REGISTER_MOTHER,
        previousState: null,
        nextState: {
          lot: lotSummary,
          pathogenTestedAtSource: testedAtResolution.source,
          custodyEventId: custodyEvent.id,
          canonicalInventoryEventId: canonicalEvent.id,
          commandReceipt: {
            schemaVersion: PROPAGATION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: normalizedKey,
            action: 'register-mother',
            commandFingerprint: fingerprint,
            result: compactReceiptResult,
          },
        },
      });

      return {
        replayed: false,
        lot: lotSummary,
        custodyEventId: custodyEvent.id,
        canonicalInventoryEventId: canonicalEvent.id,
        complianceWarnings: [...zoningDecision.warnings],
        pathogenTestedAtSource: testedAtResolution.source,
        canopyMeter,
        labels: buildLotLabelBundle(this.labelTagPort, labelSpec),
      };
    });
  }

  public async propagateClones(
    session: AuthSessionContext,
    rawCommand: PropagateClonesCommand,
  ): Promise<PropagateClonesResult> {
    assertCapability(session, 'FR-CAN-01');
    const command = parseWithSchema(
      PropagateClonesCommandSchema,
      rawCommand,
      'propagate-clones command',
    );

    if (!command.parentMotherLotId && !command.parentMotherLotBarcode) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        'Either parentMotherLotId or parentMotherLotBarcode is required.',
      );
    }

    const lotStage = command.lotStage ?? 'CLONE_TRAY';
    const now = this.clock.now();
    const deviceTimestamp = parseDeviceTimestamp(command.deviceTimestamp, now);
    const tenantCtx = toTenantExecutionContext(session);
    const normalizedKey = command.idempotencyKey.toLowerCase();
    const receiptAuditId = deriveCommandReceiptAuditId(
      tenantCtx.organizationId,
      normalizedKey,
    );
    const scopedCanonicalKey = deriveScopedCanonicalEventIdempotencyKey(
      tenantCtx.organizationId,
      normalizedKey,
    );

    const fingerprint = computePropagationCommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'propagate-clones',
      payload: {
        parentMotherLotId: command.parentMotherLotId ?? null,
        parentMotherLotBarcode:
          command.parentMotherLotBarcode?.trim().toUpperCase() ?? null,
        lotStage,
        lotBarcode: command.lotBarcode?.trim().toUpperCase() ?? null,
        plantCount: command.plantCount,
        storageLocationId: command.storageLocationId ?? null,
        locationBarcode: command.locationBarcode?.trim().toUpperCase() ?? null,
        roomCode: command.roomCode?.trim() ?? null,
        canopyAreaSqCmSpecified: command.canopyAreaSqCm !== undefined,
        canopyAreaSqCm: command.canopyAreaSqCm ?? null,
        areaPerTierSqCm: command.areaPerTierSqCm ?? null,
        lengthCm: command.lengthCm ?? null,
        widthCm: command.widthCm ?? null,
        stackedTierCount: command.stackedTierCount ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      await tx.acquireOrganizationLock(tenantCtx.organizationId);

      const [existingReceipt, conflictingCustody, conflictingCanonical] =
        await Promise.all([
          tx.findCommandReceipt(tenantCtx.organizationId, receiptAuditId),
          tx.findCustodyEventByIdempotencyKey(
            tenantCtx.organizationId,
            normalizedKey,
          ),
          tx.findCanonicalEventByIdempotencyKey(
            tenantCtx.organizationId,
            scopedCanonicalKey,
          ),
        ]);

      const replay = resolveReplayReceiptOrThrow({
        existingReceipt,
        hasConflictingCustodyEvent: conflictingCustody !== null,
        hasConflictingCanonicalEvent: conflictingCanonical !== null,
        expectedAction: 'propagate-clones',
        expectedIdempotencyKey: normalizedKey,
        expectedFingerprint: fingerprint,
      });
      if (replay) {
        const labelSpec = replay.labelSpec as LotLabelSpec;
        return {
          replayed: true,
          lot: replay.lot as CannabisLotSummary,
          parentMotherLotId: replay.parentMotherLotId as string,
          parentMotherLotBarcode: replay.parentMotherLotBarcode as string,
          custodyEventId: replay.custodyEventId as string,
          canonicalInventoryEventId: replay.canonicalInventoryEventId as string,
          advisoryCodes: replay.advisoryCodes as MotherAdvisoryCode[],
          warnings: replay.warnings as string[],
          canopyMeter: replay.canopyMeter as ActiveCanopyMeter,
          labels: buildLotLabelBundle(this.labelTagPort, labelSpec),
        };
      }

      const { organizationName, policy, thresholds } =
        await resolveOrgPolicyAndThresholds(tx, tenantCtx.organizationId);

      // 1. Lock & validate parent mother lot + HLVd / complianceHold guard
      const mother = await tx.findCannabisLotForUpdate(
        tenantCtx.organizationId,
        {
          lotId: command.parentMotherLotId,
          lotBarcode: command.parentMotherLotBarcode?.trim().toUpperCase(),
        },
      );
      if (!mother) {
        throw new PropagationError(
          'ENTITY_NOT_FOUND',
          'Parent mother CannabisLot not found in active organization.',
        );
      }

      assertLotBarcodeMatchesIfProvided(
        mother.lotBarcode,
        command.parentMotherLotBarcode,
        'parentMotherLotId',
        'parentMotherLotBarcode',
      );

      const eligibility = assertMotherEligibleForPropagation({
        lotId: mother.id,
        organizationId: mother.organizationId,
        lotStage: mother.lotStage,
        pathogenStatus: mother.pathogenStatus,
        complianceHold: mother.complianceHold,
        lastPathogenTestedAt: mother.pathogenTestedAt,
      });

      // 2. Resolve & validate destination location (RULE-ZONE-001)
      const destination = await resolveCannabisDestinationOrFailClosed(
        tx,
        tenantCtx.organizationId,
        {
          storageLocationId: command.storageLocationId,
          locationBarcode: command.locationBarcode,
        },
      );

      const childLotId = this.idGenerator();
      const zoningDecision = this.zoningService.evaluateLocationZoning({
        activeOrganizationId: tenantCtx.organizationId,
        activeOrganizationType: session.activeOrganizationType,
        entity: {
          kind: 'CANNABIS_LOT',
          id: childLotId,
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

      const roomCode = resolveLotRoomCode({
        mode: 'CREATE',
        requestedRoomCode: command.roomCode,
        destinationContainerCode: destination.containerCode,
      });

      // 3. Resolve canopy area & enforce 800 m² statutory cap across active org lots
      const resolvedCanopyAreaSqCm = resolveRequestedCanopyAreaSqCm(
        command,
        tenantCtx.organizationId,
        childLotId,
      );
      const canopyAreaSqCm =
        resolvedCanopyAreaSqCm === undefined ? null : resolvedCanopyAreaSqCm;

      const existingActiveLots = await tx.listActiveCultivationLotsForUpdate(
        tenantCtx.organizationId,
      );
      const projectedTiers = buildCanopyTiersFromLots(
        tenantCtx.organizationId,
        existingActiveLots,
      );
      if (canopyAreaSqCm !== null && canopyAreaSqCm > 0) {
        projectedTiers.push({
          tierId: childLotId,
          organizationId: tenantCtx.organizationId,
          roomCode,
          areaPerTierSqCm: canopyAreaSqCm,
          stackedTierCount: 1,
          isActive: true,
        });
      }
      assertCanopyWithinMicroLimit(
        {
          organizationId: tenantCtx.organizationId,
          tiers: projectedTiers,
        },
        { maxCanopySqCm: thresholds.maxCanopySqCm },
      );

      // 4. Mint multi-tenant safe barcode & persist child lot inheriting strainId
      const lotBarcode = resolveCanonicalLotBarcodeInput(
        command.lotBarcode,
        buildCanonicalCloneLotBarcode(now.getUTCFullYear(), childLotId),
      );

      const childLot = await tx.createLot({
        id: childLotId,
        organizationId: tenantCtx.organizationId,
        lotBarcode,
        strainId: mother.strainId,
        parentMotherLotId: mother.id,
        lotStage,
        pathogenStatus: mother.pathogenStatus,
        pathogenTestedAt: mother.pathogenTestedAt,
        canopyAreaSqCm,
        roomCode,
        trackingUnit: 'PLANTS',
        discreteUnits: command.plantCount,
        storageLocationId: destination.id,
        complianceHold: false,
      });

      const combinedWarnings = [
        ...eligibility.warnings,
        ...zoningDecision.warnings,
      ];

      const custodyEvent = await tx.createCustodyEvent({
        id: this.idGenerator(),
        organizationId: tenantCtx.organizationId,
        cannabisLotId: childLot.id,
        actorUserId: tenantCtx.userId,
        idempotencyKey: normalizedKey,
        fromLocationBarcode: mother.locationBarcode,
        toLocationBarcode: destination.fullQrBarcode,
        expectedVersion: 1,
        complianceWarnings: combinedWarnings,
        deviceTimestamp,
      });

      const canonicalEvent = await tx.createCanonicalInventoryEvent({
        id: this.idGenerator(),
        organizationId: tenantCtx.organizationId,
        cannabisLotId: childLot.id,
        eventType: 'PROPAGATION_SPAWN',
        ctlsReportingCategory: 'VEGETATIVE_PLANTS',
        netMassTenthGrams: 0n,
        flowerMassTenthGrams: 0n,
        nonFlowerMassTenthGrams: 0n,
        discreteUnits: command.plantCount,
        totalThcMg: null,
        reasonNote: `Propagated ${command.plantCount} plants from mother ${mother.lotBarcode}`,
        recordedByUserId: tenantCtx.userId,
        idempotencyKey: scopedCanonicalKey,
        occurredAt: deviceTimestamp,
      });

      const updatedActiveLots = [...existingActiveLots, childLot];
      const canopyMeter = computeActiveCanopyMeter({
        organizationId: tenantCtx.organizationId,
        lots: updatedActiveLots,
        maxCanopySqCm: thresholds.maxCanopySqCm,
      });

      const lotSummary = mapLotRecordToSummary(childLot);
      const labelSpec: LotLabelSpec = {
        code: lotSummary.lotBarcode,
        caption: `${lotSummary.strainName} (${lotSummary.lotStage})`,
        subCaption: `${lotSummary.discreteUnits} plants | From ${mother.lotBarcode} | ${lotSummary.roomCode ?? 'UNASSIGNED'}`,
        organizationLabel: organizationName,
        gridPreset: command.gridPreset ?? '12_UP_3X4',
        punchStyle: command.punchStyle ?? 'SINGLE_OVAL_SLOT_15X4MM',
        dpi: command.dpi ?? 203,
      };

      const compactReceiptResult = {
        lot: lotSummary,
        parentMotherLotId: mother.id,
        parentMotherLotBarcode: mother.lotBarcode,
        custodyEventId: custodyEvent.id,
        canonicalInventoryEventId: canonicalEvent.id,
        advisoryCodes: [...eligibility.advisoryCodes],
        warnings: combinedWarnings,
        canopyMeter,
        labelSpec,
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'CannabisLot',
        entityId: childLot.id,
        action: PROPAGATION_AUDIT_ACTIONS.PROPAGATE_CLONES,
        previousState: {
          parentMotherLotId: mother.id,
          parentMotherLotBarcode: mother.lotBarcode,
          parentPathogenStatus: mother.pathogenStatus,
        },
        nextState: {
          lot: lotSummary,
          custodyEventId: custodyEvent.id,
          canonicalInventoryEventId: canonicalEvent.id,
          commandReceipt: {
            schemaVersion: PROPAGATION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: normalizedKey,
            action: 'propagate-clones',
            commandFingerprint: fingerprint,
            result: compactReceiptResult,
          },
        },
      });

      return {
        replayed: false,
        lot: lotSummary,
        parentMotherLotId: mother.id,
        parentMotherLotBarcode: mother.lotBarcode,
        custodyEventId: custodyEvent.id,
        canonicalInventoryEventId: canonicalEvent.id,
        advisoryCodes: [...eligibility.advisoryCodes],
        warnings: combinedWarnings,
        canopyMeter,
        labels: buildLotLabelBundle(this.labelTagPort, labelSpec),
      };
    });
  }

  public async updateMotherPathogenStatus(
    session: AuthSessionContext,
    rawCommand: UpdateMotherPathogenStatusCommand,
  ): Promise<UpdateMotherPathogenStatusResult> {
    assertCapability(session, 'FR-CAN-01');
    const command = parseWithSchema(
      UpdateMotherPathogenStatusCommandSchema,
      rawCommand,
      'update-pathogen-status command',
    );

    if (!command.lotId && !command.lotBarcode) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        'Either lotId or lotBarcode is required.',
      );
    }

    if (
      command.releaseComplianceHold === true &&
      command.pathogenStatus !== 'CLEAN'
    ) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        'releaseComplianceHold=true is only permitted when transitioning pathogenStatus to CLEAN.',
      );
    }

    const now = this.clock.now();
    const testedAtResolution = resolvePathogenTestedAt(
      command.pathogenStatus,
      command.pathogenTestedAt,
      now,
    );

    const tenantCtx = toTenantExecutionContext(session);
    const normalizedKey = command.idempotencyKey.toLowerCase();
    const receiptAuditId = deriveCommandReceiptAuditId(
      tenantCtx.organizationId,
      normalizedKey,
    );

    const fingerprint = computePropagationCommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'update-pathogen-status',
      payload: {
        lotId: command.lotId ?? null,
        lotBarcode: command.lotBarcode?.trim().toUpperCase() ?? null,
        pathogenStatus: command.pathogenStatus,
        pathogenTestedAt: command.pathogenTestedAt ?? null,
        releaseComplianceHold: command.releaseComplianceHold ?? null,
        reasonNote: command.reasonNote ?? null,
        expectedVersion: command.expectedVersion ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      await tx.acquireOrganizationLock(tenantCtx.organizationId);

      const [existingReceipt, conflictingCustody, conflictingCanonical] =
        await Promise.all([
          tx.findCommandReceipt(tenantCtx.organizationId, receiptAuditId),
          tx.findCustodyEventByIdempotencyKey(
            tenantCtx.organizationId,
            normalizedKey,
          ),
          tx.findCanonicalEventByIdempotencyKey(
            tenantCtx.organizationId,
            deriveScopedCanonicalEventIdempotencyKey(
              tenantCtx.organizationId,
              normalizedKey,
            ),
          ),
        ]);

      const replay = resolveReplayReceiptOrThrow({
        existingReceipt,
        hasConflictingCustodyEvent: conflictingCustody !== null,
        hasConflictingCanonicalEvent: conflictingCanonical !== null,
        expectedAction: 'update-pathogen-status',
        expectedIdempotencyKey: normalizedKey,
        expectedFingerprint: fingerprint,
      });
      if (replay) {
        return {
          replayed: true,
          lot: replay.lot as CannabisLotSummary,
          previousPathogenStatus:
            replay.previousPathogenStatus as CannabisPathogenStatus,
          pathogenTestedAtSource:
            replay.pathogenTestedAtSource as PathogenTestedAtSource,
          previousComplianceHold: replay.previousComplianceHold as boolean,
        };
      }

      const lot = await tx.findCannabisLotForUpdate(tenantCtx.organizationId, {
        lotId: command.lotId,
        lotBarcode: command.lotBarcode?.trim().toUpperCase(),
      });
      if (!lot) {
        throw new PropagationError(
          'ENTITY_NOT_FOUND',
          'Mother CannabisLot not found in active organization.',
        );
      }

      assertLotBarcodeMatchesIfProvided(
        lot.lotBarcode,
        command.lotBarcode,
        'lotId',
        'lotBarcode',
      );

      if (lot.lotStage !== 'MOTHER_PLANT') {
        throw new DomainRuleError(
          'INVALID_MOTHER_LOT_STAGE',
          `Lot "${lot.lotBarcode}" has stage "${lot.lotStage}"; pathogen status updates apply strictly to MOTHER_PLANT lots.`,
          { lotId: lot.id, lotStage: lot.lotStage },
        );
      }

      if (
        command.expectedVersion !== undefined &&
        lot.version !== command.expectedVersion
      ) {
        throw new PropagationError(
          'CONCURRENCY_CONFLICT',
          `Mother lot "${lot.lotBarcode}" version mismatch (expected ${command.expectedVersion}, found ${lot.version}).`,
        );
      }

      const exitingQuarantine =
        lot.pathogenStatus === 'QUARANTINED_POSITIVE' &&
        command.pathogenStatus !== 'QUARANTINED_POSITIVE';

      if (exitingQuarantine || command.releaseComplianceHold === true) {
        assertQapOrCfoAal2ForHoldRelease(session);
      }

      let nextComplianceHold: boolean;
      if (command.pathogenStatus === 'QUARANTINED_POSITIVE') {
        nextComplianceHold = true;
      } else if (lot.pathogenStatus === 'QUARANTINED_POSITIVE') {
        if (
          command.pathogenStatus === 'PENDING_LAB' ||
          command.pathogenStatus === 'UNTESTED'
        ) {
          nextComplianceHold = true;
        } else {
          // QUARANTINED_POSITIVE -> CLEAN (QAP/CFO aal2 verified above)
          nextComplianceHold = command.releaseComplianceHold === false;
        }
      } else if (lot.complianceHold) {
        // Independent pre-existing complianceHold: only cleared if QAP/CFO explicitly requests release on CLEAN
        nextComplianceHold = command.releaseComplianceHold === true ? false : true;
      } else {
        nextComplianceHold = false;
      }

      const updated = await tx.updateLotPathogenStatus({
        organizationId: tenantCtx.organizationId,
        lotId: lot.id,
        pathogenStatus: command.pathogenStatus,
        pathogenTestedAt: testedAtResolution.pathogenTestedAt,
        complianceHold: nextComplianceHold,
        expectedVersion: lot.version,
      });

      const lotSummary = mapLotRecordToSummary(updated);
      const compactReceiptResult = {
        lot: lotSummary,
        previousPathogenStatus: lot.pathogenStatus,
        pathogenTestedAtSource: testedAtResolution.source,
        previousComplianceHold: lot.complianceHold,
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'CannabisLot',
        entityId: updated.id,
        action: PROPAGATION_AUDIT_ACTIONS.UPDATE_PATHOGEN_STATUS,
        previousState: {
          pathogenStatus: lot.pathogenStatus,
          pathogenTestedAt: lot.pathogenTestedAt?.toISOString() ?? null,
          complianceHold: lot.complianceHold,
          version: lot.version,
        },
        nextState: {
          pathogenStatus: updated.pathogenStatus,
          pathogenTestedAt: updated.pathogenTestedAt?.toISOString() ?? null,
          pathogenTestedAtSource: testedAtResolution.source,
          complianceHold: updated.complianceHold,
          reasonNote: command.reasonNote ?? null,
          version: updated.version,
          commandReceipt: {
            schemaVersion: PROPAGATION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: normalizedKey,
            action: 'update-pathogen-status',
            commandFingerprint: fingerprint,
            result: compactReceiptResult,
          },
        },
      });

      return {
        replayed: false,
        ...compactReceiptResult,
      };
    });
  }

  public async moveLotLocation(
    session: AuthSessionContext,
    rawCommand: MoveLotLocationCommand,
  ): Promise<MoveLotLocationResult> {
    assertCapability(session, 'FR-CAN-01');
    const command = parseWithSchema(
      MoveLotLocationCommandSchema,
      rawCommand,
      'move-location command',
    );

    if (!command.lotId && !command.lotBarcode) {
      throw new PropagationError(
        'INVALID_PROPAGATION_INPUT',
        'Either lotId or lotBarcode is required.',
      );
    }

    const now = this.clock.now();
    const deviceTimestamp = parseDeviceTimestamp(command.deviceTimestamp, now);
    const tenantCtx = toTenantExecutionContext(session);
    const normalizedKey = command.idempotencyKey.toLowerCase();
    const receiptAuditId = deriveCommandReceiptAuditId(
      tenantCtx.organizationId,
      normalizedKey,
    );

    const fingerprint = computePropagationCommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'move-location',
      payload: {
        lotId: command.lotId ?? null,
        lotBarcode: command.lotBarcode?.trim().toUpperCase() ?? null,
        storageLocationId: command.storageLocationId ?? null,
        locationBarcode: command.locationBarcode?.trim().toUpperCase() ?? null,
        roomCode: command.roomCode?.trim() ?? null,
        canopyAreaSqCmSpecified: command.canopyAreaSqCm !== undefined,
        canopyAreaSqCm: command.canopyAreaSqCm ?? null,
        areaPerTierSqCm: command.areaPerTierSqCm ?? null,
        lengthCm: command.lengthCm ?? null,
        widthCm: command.widthCm ?? null,
        stackedTierCount: command.stackedTierCount ?? null,
        expectedVersion: command.expectedVersion ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      await tx.acquireOrganizationLock(tenantCtx.organizationId);

      const [existingReceipt, conflictingCustody, conflictingCanonical] =
        await Promise.all([
          tx.findCommandReceipt(tenantCtx.organizationId, receiptAuditId),
          tx.findCustodyEventByIdempotencyKey(
            tenantCtx.organizationId,
            normalizedKey,
          ),
          tx.findCanonicalEventByIdempotencyKey(
            tenantCtx.organizationId,
            deriveScopedCanonicalEventIdempotencyKey(
              tenantCtx.organizationId,
              normalizedKey,
            ),
          ),
        ]);

      const replay = resolveReplayReceiptOrThrow({
        existingReceipt,
        hasConflictingCustodyEvent: conflictingCustody !== null,
        hasConflictingCanonicalEvent: conflictingCanonical !== null,
        expectedAction: 'move-location',
        expectedIdempotencyKey: normalizedKey,
        expectedFingerprint: fingerprint,
      });
      if (replay) {
        return {
          replayed: true,
          lot: replay.lot as CannabisLotSummary,
          previousStorageLocationId:
            (replay.previousStorageLocationId as string | null) ?? null,
          previousRoomCode: (replay.previousRoomCode as string | null) ?? null,
          custodyEventId: replay.custodyEventId as string,
          complianceWarnings: replay.complianceWarnings as string[],
          canopyMeter: replay.canopyMeter as ActiveCanopyMeter,
        };
      }

      const { policy, thresholds } = await resolveOrgPolicyAndThresholds(
        tx,
        tenantCtx.organizationId,
      );

      const lot = await tx.findCannabisLotForUpdate(tenantCtx.organizationId, {
        lotId: command.lotId,
        lotBarcode: command.lotBarcode?.trim().toUpperCase(),
      });
      if (!lot) {
        throw new PropagationError(
          'ENTITY_NOT_FOUND',
          'CannabisLot not found in active organization.',
        );
      }

      assertLotBarcodeMatchesIfProvided(
        lot.lotBarcode,
        command.lotBarcode,
        'lotId',
        'lotBarcode',
      );

      if (
        command.expectedVersion !== undefined &&
        lot.version !== command.expectedVersion
      ) {
        throw new PropagationError(
          'CONCURRENCY_CONFLICT',
          `CannabisLot "${lot.lotBarcode}" version mismatch (expected ${command.expectedVersion}, found ${lot.version}).`,
        );
      }

      const destination = await resolveCannabisDestinationOrFailClosed(
        tx,
        tenantCtx.organizationId,
        {
          storageLocationId: command.storageLocationId,
          locationBarcode: command.locationBarcode,
        },
      );

      const zoningDecision = this.zoningService.evaluateLocationZoning({
        activeOrganizationId: tenantCtx.organizationId,
        activeOrganizationType: session.activeOrganizationType,
        entity: {
          kind: 'CANNABIS_LOT',
          id: lot.id,
          organizationId: tenantCtx.organizationId,
          storageLocationId: lot.storageLocationId,
        },
        location: destination,
        complianceEnforcementMode:
          policy.operationalGates.complianceEnforcementMode,
        locationCapacityGateMode:
          policy.operationalGates.locationCapacityGate.enforcementMode,
        currentDestinationActiveAssetCount: 0,
        evaluateCapacity: false,
      });

      const destinationChanged = destination.id !== lot.storageLocationId;
      const nextRoomCode = resolveLotRoomCode({
        mode: 'MOVE',
        requestedRoomCode: command.roomCode,
        destinationContainerCode: destination.containerCode,
        destinationChanged,
        existingRoomCode: lot.roomCode,
      });

      const requestedCanopyAreaSqCm = resolveRequestedCanopyAreaSqCm(
        command,
        tenantCtx.organizationId,
        lot.id,
      );
      const nextCanopyAreaSqCm =
        requestedCanopyAreaSqCm !== undefined
          ? requestedCanopyAreaSqCm
          : lot.canopyAreaSqCm;

      // Replace target lot's existing CanopyTierInput in-place by tierId === lot.id
      const activeLots = await tx.listActiveCultivationLotsForUpdate(
        tenantCtx.organizationId,
      );
      const otherActiveLots = activeLots.filter((item) => item.id !== lot.id);
      const projectedTiers = buildCanopyTiersFromLots(
        tenantCtx.organizationId,
        otherActiveLots,
      );
      const isActiveCultivationLot =
        ACTIVE_CANOPY_CULTIVATION_STAGES.includes(lot.lotStage) &&
        lot.discreteUnits > 0;
      if (
        isActiveCultivationLot &&
        nextCanopyAreaSqCm !== null &&
        nextCanopyAreaSqCm > 0
      ) {
        projectedTiers.push({
          tierId: lot.id,
          organizationId: tenantCtx.organizationId,
          roomCode: nextRoomCode,
          areaPerTierSqCm: nextCanopyAreaSqCm,
          stackedTierCount: 1,
          isActive: true,
        });
      }

      assertCanopyWithinMicroLimit(
        {
          organizationId: tenantCtx.organizationId,
          tiers: projectedTiers,
        },
        { maxCanopySqCm: thresholds.maxCanopySqCm },
      );

      const updatedLot = await tx.updateLotLocationAndCanopy({
        organizationId: tenantCtx.organizationId,
        lotId: lot.id,
        storageLocationId: destination.id,
        roomCode: nextRoomCode,
        canopyAreaSqCm: nextCanopyAreaSqCm,
        expectedVersion: lot.version,
      });

      const custodyEvent = await tx.createCustodyEvent({
        id: this.idGenerator(),
        organizationId: tenantCtx.organizationId,
        cannabisLotId: updatedLot.id,
        actorUserId: tenantCtx.userId,
        idempotencyKey: normalizedKey,
        fromLocationBarcode: lot.locationBarcode,
        toLocationBarcode: destination.fullQrBarcode,
        expectedVersion: lot.version,
        complianceWarnings: zoningDecision.warnings,
        deviceTimestamp,
      });

      const allLotsAfterMove = [
        ...otherActiveLots,
        ...(ACTIVE_CANOPY_CULTIVATION_STAGES.includes(updatedLot.lotStage)
          ? [updatedLot]
          : []),
      ];
      const canopyMeter = computeActiveCanopyMeter({
        organizationId: tenantCtx.organizationId,
        lots: allLotsAfterMove,
        maxCanopySqCm: thresholds.maxCanopySqCm,
      });

      const lotSummary = mapLotRecordToSummary(updatedLot);
      const compactReceiptResult = {
        lot: lotSummary,
        previousStorageLocationId: lot.storageLocationId,
        previousRoomCode: lot.roomCode,
        custodyEventId: custodyEvent.id,
        complianceWarnings: [...zoningDecision.warnings],
        canopyMeter,
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'CannabisLot',
        entityId: updatedLot.id,
        action: PROPAGATION_AUDIT_ACTIONS.MOVE_LOCATION,
        previousState: {
          storageLocationId: lot.storageLocationId,
          locationBarcode: lot.locationBarcode,
          roomCode: lot.roomCode,
          canopyAreaSqCm: lot.canopyAreaSqCm,
          version: lot.version,
        },
        nextState: {
          storageLocationId: updatedLot.storageLocationId,
          locationBarcode: updatedLot.locationBarcode,
          roomCode: updatedLot.roomCode,
          canopyAreaSqCm: updatedLot.canopyAreaSqCm,
          version: updatedLot.version,
          custodyEventId: custodyEvent.id,
          commandReceipt: {
            schemaVersion: PROPAGATION_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: normalizedKey,
            action: 'move-location',
            commandFingerprint: fingerprint,
            result: compactReceiptResult,
          },
        },
      });

      return {
        replayed: false,
        ...compactReceiptResult,
      };
    });
  }
}
