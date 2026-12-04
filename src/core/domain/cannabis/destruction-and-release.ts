import type {
  CannabisDestructionStream,
  CannabisLotStage,
} from '@prisma/client';
import {
  type ComplianceBoundaryKind,
  type DomainRuleErrorCode,
  DomainRuleError,
  assertNonEmptyTrimmedString,
  assertNonNegativeBigInt,
  assertPositiveBigInt,
  isNonEmptyTrimmedString,
  parseUtcDate,
} from '../domain-primitives';

export const CANNABIS_DESTRUCTION_STREAMS = [
  'CULTIVATION_WASTE',
  'WHOLE_PLANTS',
  'OTHER_CANNABIS',
] as const satisfies readonly CannabisDestructionStream[];

export const CANNABIS_RELEASE_PRODUCT_CLASSES = [
  'DRIED_CANNABIS',
  'FRESH_CANNABIS',
  'CANNABIS_EXTRACT',
  'CANNABIS_TOPICAL',
  'EDIBLE_CANNABIS',
  'VEGETATIVE_PLANTS_OR_SEEDS',
] as const;

export type CannabisReleaseProductClass =
  (typeof CANNABIS_RELEASE_PRODUCT_CLASSES)[number];

export const STATUTORY_EXTRACT_NON_DISCRETE_MAX_THC_MG = 1_000n;
export const STATUTORY_NNCP_WAITING_DAYS = 60;
const MS_PER_DAY = 86_400_000;
export const STATUTORY_NNCP_WAITING_MS = STATUTORY_NNCP_WAITING_DAYS * MS_PER_DAY;

export interface CannabisDestructionInput {
  readonly organizationId: string;
  readonly lotId: string;
  readonly destructionStream: CannabisDestructionStream;
  readonly destroyedNetMassTenthGrams?: bigint | null;
  readonly destroyedPlantCount?: number | null;
  readonly destructionReason: string;
  readonly destructionMethod: string;
  readonly primaryUserId: string;
  readonly primaryUserOrganizationId?: string;
  readonly witnessUserId?: string | null;
  readonly witnessUserOrganizationId?: string;
  readonly secondWitnessUserId?: string | null;
  readonly secondWitnessUserOrganizationId?: string;
  readonly isExciseStamped?: boolean;
  readonly evidencePhotoStorageKey?: string | null;
}

export interface CannabisDestructionOptions {
  readonly requireSecondWitnessForExciseStampedDestruction?: boolean;
  readonly requireEvidencePhoto?: boolean;
}

export type DestructionAdvisoryCode = 'DESTRUCTION_EVIDENCE_PHOTO_MISSING';

export interface CannabisDestructionResult {
  readonly allowed: boolean;
  readonly organizationId: string;
  readonly lotId: string;
  readonly destructionStream: CannabisDestructionStream;
  readonly requiredWitnessCount: 0 | 1 | 2;
  readonly requiresSection229Record: boolean;
  readonly requiresCtlsDestructionReporting: boolean;
  readonly isExciseStamped: boolean;
  readonly blockingCodes: readonly DomainRuleErrorCode[];
  readonly advisoryCodes: readonly DestructionAdvisoryCode[];
  readonly warnings: readonly string[];
  readonly boundaryKind: ComplianceBoundaryKind;
}

function isCannabisDestructionStream(
  value: unknown,
): value is CannabisDestructionStream {
  return (
    typeof value === 'string' &&
    (CANNABIS_DESTRUCTION_STREAMS as readonly string[]).includes(value)
  );
}

/**
 * Evaluates post-2025 `SOR/2025-45` 3-stream cannabis destruction compliance (`FR-CAN-03`):
 * - `CULTIVATION_WASTE`: 0 witnesses, 0 s. 229 records, 0 CTLS reporting.
 * - `WHOLE_PLANTS`: 1 distinct employee witness + `destroyedPlantCount > 0`.
 * - `OTHER_CANNABIS`: 1 distinct employee witness + `destroyedNetMassTenthGrams > 0n`
 *   (plus optional 2nd distinct witness toggle for excise-stamped goods).
 */
export function evaluateCannabisDestruction(
  input: CannabisDestructionInput,
  options?: CannabisDestructionOptions,
): CannabisDestructionResult {
  const organizationId = assertNonEmptyTrimmedString(
    input.organizationId,
    'INVALID_INPUT',
    'organizationId is required.',
  );
  const lotId = assertNonEmptyTrimmedString(
    input.lotId,
    'INVALID_INPUT',
    'lotId is required.',
  );
  const primaryUserId = assertNonEmptyTrimmedString(
    input.primaryUserId,
    'INVALID_INPUT',
    'primaryUserId is required.',
  );

  if (!isCannabisDestructionStream(input.destructionStream)) {
    throw new DomainRuleError(
      'DESTRUCTION_STREAM_REQUIRED',
      `Valid destructionStream is required (got "${String(input.destructionStream)}").`,
      { lotId, destructionStream: input.destructionStream },
    );
  }

  if (
    input.primaryUserOrganizationId !== undefined &&
    input.primaryUserOrganizationId !== organizationId
  ) {
    throw new DomainRuleError(
      'ORGANIZATION_MISMATCH',
      `Primary destruction user "${primaryUserId}" belongs to "${input.primaryUserOrganizationId}", expected "${organizationId}".`,
    );
  }
  if (
    input.witnessUserOrganizationId !== undefined &&
    input.witnessUserOrganizationId !== organizationId
  ) {
    throw new DomainRuleError(
      'ORGANIZATION_MISMATCH',
      `Witness user belongs to "${input.witnessUserOrganizationId}", expected "${organizationId}".`,
    );
  }
  if (
    input.secondWitnessUserOrganizationId !== undefined &&
    input.secondWitnessUserOrganizationId !== organizationId
  ) {
    throw new DomainRuleError(
      'ORGANIZATION_MISMATCH',
      `Second witness user belongs to "${input.secondWitnessUserOrganizationId}", expected "${organizationId}".`,
    );
  }

  if (
    input.destroyedNetMassTenthGrams !== undefined &&
    input.destroyedNetMassTenthGrams !== null
  ) {
    assertNonNegativeBigInt(
      input.destroyedNetMassTenthGrams,
      'destroyedNetMassTenthGrams',
    );
  }

  if (
    input.destroyedPlantCount !== undefined &&
    input.destroyedPlantCount !== null &&
    (typeof input.destroyedPlantCount !== 'number' ||
      !Number.isSafeInteger(input.destroyedPlantCount) ||
      input.destroyedPlantCount < 0)
  ) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      'destroyedPlantCount must be a non-negative safe integer.',
      { destroyedPlantCount: input.destroyedPlantCount },
    );
  }

  const blockingCodes: DomainRuleErrorCode[] = [];
  const advisoryCodes: DestructionAdvisoryCode[] = [];
  const warnings: string[] = [];

  if (
    !isNonEmptyTrimmedString(input.destructionReason) ||
    !isNonEmptyTrimmedString(input.destructionMethod)
  ) {
    blockingCodes.push('DESTRUCTION_REASON_OR_METHOD_REQUIRED');
  }

  const witnessUserId = isNonEmptyTrimmedString(input.witnessUserId)
    ? input.witnessUserId.trim()
    : null;
  const secondWitnessUserId = isNonEmptyTrimmedString(input.secondWitnessUserId)
    ? input.secondWitnessUserId.trim()
    : null;

  if (witnessUserId !== null && witnessUserId === primaryUserId) {
    blockingCodes.push('DESTRUCTION_SELF_WITNESS_FORBIDDEN');
  }

  if (
    secondWitnessUserId !== null &&
    (secondWitnessUserId === primaryUserId ||
      secondWitnessUserId === witnessUserId)
  ) {
    if (!blockingCodes.includes('DESTRUCTION_SELF_WITNESS_FORBIDDEN')) {
      blockingCodes.push('DESTRUCTION_SELF_WITNESS_FORBIDDEN');
    }
  }

  const isExciseStamped = input.isExciseStamped === true;
  let requiredWitnessCount: 0 | 1 | 2 = 0;
  let requiresSection229Record = false;
  let requiresCtlsDestructionReporting = false;

  if (input.destructionStream === 'WHOLE_PLANTS') {
    requiredWitnessCount = 1;
    requiresSection229Record = true;
    requiresCtlsDestructionReporting = true;

    if (witnessUserId === null) {
      blockingCodes.push('DESTRUCTION_WITNESS_REQUIRED');
    }
    if (
      input.destroyedPlantCount === undefined ||
      input.destroyedPlantCount === null ||
      input.destroyedPlantCount <= 0
    ) {
      blockingCodes.push('DESTRUCTION_PLANT_COUNT_REQUIRED');
    }
  } else if (input.destructionStream === 'OTHER_CANNABIS') {
    const needsSecondWitness =
      isExciseStamped &&
      options?.requireSecondWitnessForExciseStampedDestruction === true;
    requiredWitnessCount = needsSecondWitness ? 2 : 1;
    requiresSection229Record = true;
    requiresCtlsDestructionReporting = true;

    if (witnessUserId === null) {
      blockingCodes.push('DESTRUCTION_WITNESS_REQUIRED');
    }
    if (needsSecondWitness && secondWitnessUserId === null) {
      blockingCodes.push('DESTRUCTION_SECOND_WITNESS_REQUIRED');
    }
    if (
      input.destroyedNetMassTenthGrams === undefined ||
      input.destroyedNetMassTenthGrams === null ||
      input.destroyedNetMassTenthGrams <= 0n
    ) {
      blockingCodes.push('DESTRUCTION_NET_MASS_REQUIRED');
    }
  }

  if (
    requiresSection229Record &&
    !isNonEmptyTrimmedString(input.evidencePhotoStorageKey)
  ) {
    if (options?.requireEvidencePhoto === true) {
      blockingCodes.push('DESTRUCTION_EVIDENCE_PHOTO_REQUIRED');
    } else {
      advisoryCodes.push('DESTRUCTION_EVIDENCE_PHOTO_MISSING');
      warnings.push(
        `Destruction stream "${input.destructionStream}" on lot "${lotId}" has no evidencePhotoStorageKey attached.`,
      );
    }
  }

  return {
    allowed: blockingCodes.length === 0,
    organizationId,
    lotId,
    destructionStream: input.destructionStream,
    requiredWitnessCount,
    requiresSection229Record,
    requiresCtlsDestructionReporting,
    isExciseStamped,
    blockingCodes,
    advisoryCodes,
    warnings,
    boundaryKind: 'STATUTORY_HEALTH_CANADA_SOR_2025_45',
  };
}

/**
 * Asserts that a cannabis destruction event satisfies `SOR/2025-45` 3-stream rules.
 */
export function assertCannabisDestructionValid(
  input: CannabisDestructionInput,
  options?: CannabisDestructionOptions,
): CannabisDestructionResult {
  const result = evaluateCannabisDestruction(input, options);
  if (!result.allowed) {
    const primaryCode = result.blockingCodes[0] ?? 'DESTRUCTION_STREAM_REQUIRED';
    throw new DomainRuleError(
      primaryCode,
      `Cannabis destruction on lot "${result.lotId}" (${result.destructionStream}) failed compliance validation: ${result.blockingCodes.join(', ')}.`,
      {
        organizationId: result.organizationId,
        lotId: result.lotId,
        destructionStream: result.destructionStream,
        blockingCodes: result.blockingCodes,
      },
    );
  }
  return result;
}

/**
 * Maps a `CannabisLotStage` to its canonical post-2025 release product class.
 * Returns `null` for `PACKAGED_RETAIL_UNIT`, which MUST declare `productClass`
 * explicitly so finished edibles, topicals, extracts, and dried retail SKUs
 * never silently bypass `ss. 88.94, 101.3, 244`.
 */
export function mapLotStageToReleaseProductClass(
  lotStage: CannabisLotStage,
): CannabisReleaseProductClass | null {
  switch (lotStage) {
    case 'MOTHER_PLANT':
    case 'CLONE_TRAY':
    case 'VEGETATIVE_BATCH':
      return 'VEGETATIVE_PLANTS_OR_SEEDS';
    case 'FRESH_HARVEST':
      return 'FRESH_CANNABIS';
    case 'DRIED_FLOWER':
    case 'TRIM_BIOMASS':
      return 'DRIED_CANNABIS';
    case 'BUBBLE_HASH_INTERMEDIATE':
    case 'LIVE_ROSIN_EXTRACT':
    case 'CRUDE_EXTRACT':
    case 'DISTILLATE_OR_ISOLATE':
      return 'CANNABIS_EXTRACT';
    case 'PACKAGED_RETAIL_UNIT':
      return null;
  }
}

export interface LabCoaEvidenceInput {
  readonly labCoaStorageKey?: string | null;
  readonly coaCertificateNumber?: string | null;
  readonly labName?: string | null;
  readonly testedAt?: Date | string | null;
  readonly thcPctBps?: number | null;
  readonly terpenePctBps?: number | null;
  readonly moisturePctBps?: number | null;
  readonly microbialPass?: boolean | null;
  readonly heavyMetalsPass?: boolean | null;
  readonly pesticidesPass?: boolean | null;
  readonly isLabCoaPassing?: boolean | null;
}

export type LabCoaPanelName =
  | 'microbialPass'
  | 'heavyMetalsPass'
  | 'pesticidesPass'
  | 'isLabCoaPassing';

export interface LabCoaAssessment {
  readonly required: boolean;
  readonly hasStorageKey: boolean;
  readonly failedPanels: readonly LabCoaPanelName[];
  readonly missingPanels: readonly (
    | 'microbialPass'
    | 'heavyMetalsPass'
    | 'pesticidesPass'
  )[];
  readonly passed: boolean;
  readonly provenance: 'STRUCTURED_PANELS' | 'SUMMARY_FLAG' | 'MISSING';
}

export interface ProductReleaseGateInput {
  readonly organizationId: string;
  readonly lotId: string;
  readonly lotStage: CannabisLotStage;
  readonly productClass?: CannabisReleaseProductClass | null;
  readonly complianceHold: boolean;
  readonly evaluatedAt: Date | string;
  readonly nncpNoticeId?: string | null;
  readonly nncpSubmittedAt?: Date | string | null;
  readonly pcpDocumentReference?: string | null;
  readonly isNonDiscreteContainer?: boolean | null;
  readonly containerTotalThcMg?: bigint | null;
  readonly coa?: LabCoaEvidenceInput | null;
}

export interface ProductReleaseGateOptions {
  readonly maxContainerThcMg?: bigint;
  readonly requireAllContaminantPanels?: boolean;
}

export interface ProductReleaseGateResult {
  readonly allowed: boolean;
  readonly organizationId: string;
  readonly lotId: string;
  readonly lotStage: CannabisLotStage;
  readonly productClass: CannabisReleaseProductClass;
  readonly nncpExemptUnderS244: boolean;
  readonly nncpRequired: boolean;
  readonly nncpElapsedDays: number | null;
  readonly nncpWaitSatisfied: boolean;
  readonly pcpRequired: boolean;
  readonly pcpSatisfied: boolean;
  readonly extractNonDiscreteThcCapApplies: boolean;
  readonly maxContainerThcMg: bigint;
  readonly containerTotalThcMg: bigint | null;
  readonly coaAssessment: LabCoaAssessment;
  readonly blockingCodes: readonly DomainRuleErrorCode[];
  readonly warnings: readonly string[];
  readonly boundaryKind: ComplianceBoundaryKind;
}

function isReleaseProductClass(
  value: unknown,
): value is CannabisReleaseProductClass {
  return (
    typeof value === 'string' &&
    (CANNABIS_RELEASE_PRODUCT_CLASSES as readonly string[]).includes(value)
  );
}

function validateOptionalBps(
  value: number | null | undefined,
  fieldName: string,
): void {
  if (value === undefined || value === null) {
    return;
  }
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 10_000
  ) {
    throw new DomainRuleError(
      'INVALID_BASIS_POINTS',
      `${fieldName} must be an integer basis-point value between 0 and 10000.`,
      { fieldName, value },
    );
  }
}

function assessLabCoa(
  coa: LabCoaEvidenceInput | null | undefined,
  coaRequired: boolean,
  requireAllContaminantPanels: boolean,
): LabCoaAssessment {
  if (coa) {
    validateOptionalBps(coa.thcPctBps, 'coa.thcPctBps');
    validateOptionalBps(coa.terpenePctBps, 'coa.terpenePctBps');
    validateOptionalBps(coa.moisturePctBps, 'coa.moisturePctBps');
    if (coa.testedAt !== undefined && coa.testedAt !== null) {
      parseUtcDate(coa.testedAt, 'coa.testedAt');
    }
  }

  const hasStorageKey = isNonEmptyTrimmedString(coa?.labCoaStorageKey);
  const failedPanels: LabCoaPanelName[] = [];
  if (coa?.microbialPass === false) {
    failedPanels.push('microbialPass');
  }
  if (coa?.heavyMetalsPass === false) {
    failedPanels.push('heavyMetalsPass');
  }
  if (coa?.pesticidesPass === false) {
    failedPanels.push('pesticidesPass');
  }
  if (coa?.isLabCoaPassing === false) {
    failedPanels.push('isLabCoaPassing');
  }

  const missingPanels: ('microbialPass' | 'heavyMetalsPass' | 'pesticidesPass')[] =
    [];
  if (typeof coa?.microbialPass !== 'boolean') {
    missingPanels.push('microbialPass');
  }
  if (typeof coa?.heavyMetalsPass !== 'boolean') {
    missingPanels.push('heavyMetalsPass');
  }
  if (typeof coa?.pesticidesPass !== 'boolean') {
    missingPanels.push('pesticidesPass');
  }

  const hasAnyStructuredBoolean = missingPanels.length < 3;
  const provenance: LabCoaAssessment['provenance'] = hasAnyStructuredBoolean
    ? 'STRUCTURED_PANELS'
    : typeof coa?.isLabCoaPassing === 'boolean'
      ? 'SUMMARY_FLAG'
      : 'MISSING';

  let passed = false;
  if (failedPanels.length === 0) {
    if (!coaRequired) {
      passed = true;
    } else if (hasStorageKey) {
      if (requireAllContaminantPanels) {
        passed =
          coa?.microbialPass === true &&
          coa?.heavyMetalsPass === true &&
          coa?.pesticidesPass === true;
      } else {
        passed =
          coa?.microbialPass === true || coa?.isLabCoaPassing === true;
      }
    }
  }

  return {
    required: coaRequired,
    hasStorageKey,
    failedPanels,
    missingPanels,
    passed,
    provenance,
  };
}

/**
 * Evaluates post-2025 `Cannabis Regulations` product-class release gates (`ss. 88.94, 101.3, 244`):
 * - `DRIED_CANNABIS`, `FRESH_CANNABIS`, `VEGETATIVE_PLANTS_OR_SEEDS`: exempt from 60-day NNCP & written PCP.
 * - `CANNABIS_EXTRACT`, `CANNABIS_TOPICAL`, `EDIBLE_CANNABIS`: require 60-day NNCP (`s. 244`) + written PCP (`s. 88.94`).
 * - `CANNABIS_EXTRACT` non-discrete containers: fail-closed on missing `containerTotalThcMg` and hard-cap `<= 1,000 mg` (`s. 101.3`).
 * - All 5 consumer/finished classes require verified passing Lab CoA (`labCoaStorageKey` + zero failed contaminant panels) and `complianceHold === false`.
 */
export function evaluateProductReleaseGates(
  input: ProductReleaseGateInput,
  options?: ProductReleaseGateOptions,
): ProductReleaseGateResult {
  const organizationId = assertNonEmptyTrimmedString(
    input.organizationId,
    'INVALID_INPUT',
    'organizationId is required.',
  );
  const lotId = assertNonEmptyTrimmedString(
    input.lotId,
    'INVALID_INPUT',
    'lotId is required.',
  );
  const evaluatedAtDate = parseUtcDate(input.evaluatedAt, 'evaluatedAt');

  let productClass: CannabisReleaseProductClass;
  if (input.productClass !== undefined && input.productClass !== null) {
    if (!isReleaseProductClass(input.productClass)) {
      throw new DomainRuleError(
        'INVALID_INPUT',
        `Invalid productClass "${String(input.productClass)}".`,
        { lotId, productClass: input.productClass },
      );
    }
    productClass = input.productClass;
  } else {
    const mapped = mapLotStageToReleaseProductClass(input.lotStage);
    if (mapped === null) {
      throw new DomainRuleError(
        'INVALID_INPUT',
        `Lot "${lotId}" in stage PACKAGED_RETAIL_UNIT must specify an explicit productClass.`,
        { lotId, lotStage: input.lotStage },
      );
    }
    productClass = mapped;
  }

  const maxContainerThcMg =
    options?.maxContainerThcMg !== undefined
      ? assertPositiveBigInt(
          options.maxContainerThcMg,
          'options.maxContainerThcMg',
        )
      : STATUTORY_EXTRACT_NON_DISCRETE_MAX_THC_MG;

  if (maxContainerThcMg > STATUTORY_EXTRACT_NON_DISCRETE_MAX_THC_MG) {
    throw new DomainRuleError(
      'EXTRACT_THC_CONTAINER_CAP_EXCEEDED',
      `options.maxContainerThcMg (${maxContainerThcMg.toString()}) cannot exceed statutory s. 101.3 ceiling (${STATUTORY_EXTRACT_NON_DISCRETE_MAX_THC_MG.toString()} mg).`,
      {
        maxContainerThcMg: maxContainerThcMg.toString(),
        statutoryMaxContainerThcMg:
          STATUTORY_EXTRACT_NON_DISCRETE_MAX_THC_MG.toString(),
      },
    );
  }

  let containerTotalThcMg: bigint | null = null;
  if (
    input.containerTotalThcMg !== undefined &&
    input.containerTotalThcMg !== null
  ) {
    containerTotalThcMg = assertNonNegativeBigInt(
      input.containerTotalThcMg,
      'containerTotalThcMg',
    );
  }

  const blockingCodes: DomainRuleErrorCode[] = [];
  const warnings: string[] = [];

  if (input.complianceHold === true) {
    blockingCodes.push('LOT_COMPLIANCE_HOLD_ACTIVE');
  }

  const nncpExemptUnderS244 =
    productClass === 'DRIED_CANNABIS' ||
    productClass === 'FRESH_CANNABIS' ||
    productClass === 'VEGETATIVE_PLANTS_OR_SEEDS';
  const nncpRequired = !nncpExemptUnderS244;
  const pcpRequired = nncpRequired;

  let nncpElapsedDays: number | null = null;
  let nncpWaitSatisfied = !nncpRequired;

  if (nncpRequired) {
    const hasNoticeId = isNonEmptyTrimmedString(input.nncpNoticeId);
    let waitMsSatisfied = false;
    if (input.nncpSubmittedAt !== undefined && input.nncpSubmittedAt !== null) {
      const submittedAtDate = parseUtcDate(
        input.nncpSubmittedAt,
        'nncpSubmittedAt',
      );
      const elapsedMs = evaluatedAtDate.getTime() - submittedAtDate.getTime();
      const rawDays =
        elapsedMs >= 0
          ? Math.floor(elapsedMs / MS_PER_DAY)
          : Math.ceil(elapsedMs / MS_PER_DAY);
      nncpElapsedDays = rawDays === 0 ? 0 : rawDays;
      waitMsSatisfied = elapsedMs >= STATUTORY_NNCP_WAITING_MS;
    }

    nncpWaitSatisfied = hasNoticeId && waitMsSatisfied;
    if (!nncpWaitSatisfied) {
      blockingCodes.push('PRODUCT_NNCP_REQUIRED');
    }
  }

  const pcpSatisfied = pcpRequired
    ? isNonEmptyTrimmedString(input.pcpDocumentReference)
    : true;
  if (pcpRequired && !pcpSatisfied) {
    blockingCodes.push('PRODUCT_PCP_REQUIRED');
  }

  const extractNonDiscreteThcCapApplies =
    productClass === 'CANNABIS_EXTRACT' &&
    input.isNonDiscreteContainer !== false;

  if (extractNonDiscreteThcCapApplies) {
    if (containerTotalThcMg === null) {
      blockingCodes.push('EXTRACT_THC_MEASUREMENT_REQUIRED');
    } else if (containerTotalThcMg > maxContainerThcMg) {
      blockingCodes.push('EXTRACT_THC_CONTAINER_CAP_EXCEEDED');
    }
  }

  const coaRequired = productClass !== 'VEGETATIVE_PLANTS_OR_SEEDS';
  const coaAssessment = assessLabCoa(
    input.coa,
    coaRequired,
    options?.requireAllContaminantPanels === true,
  );

  if (coaAssessment.failedPanels.length > 0) {
    blockingCodes.push('LAB_COA_PANEL_FAILED');
  } else if (!coaAssessment.passed) {
    blockingCodes.push('LAB_COA_REQUIRED');
  }

  if (coaRequired && coaAssessment.passed && coaAssessment.missingPanels.length > 0) {
    warnings.push(
      `Lot "${lotId}" passed release CoA check with unpopulated optional contaminant panels: ${coaAssessment.missingPanels.join(', ')}.`,
    );
  }

  return {
    allowed: blockingCodes.length === 0,
    organizationId,
    lotId,
    lotStage: input.lotStage,
    productClass,
    nncpExemptUnderS244,
    nncpRequired,
    nncpElapsedDays,
    nncpWaitSatisfied,
    pcpRequired,
    pcpSatisfied,
    extractNonDiscreteThcCapApplies,
    maxContainerThcMg,
    containerTotalThcMg,
    coaAssessment,
    blockingCodes,
    warnings,
    boundaryKind: 'STATUTORY_HEALTH_CANADA_SOR_2025_45',
  };
}

/**
 * Asserts that a cannabis lot satisfies all post-2025 product-class release gates.
 */
export function assertProductEligibleForRelease(
  input: ProductReleaseGateInput,
  options?: ProductReleaseGateOptions,
): ProductReleaseGateResult {
  const result = evaluateProductReleaseGates(input, options);
  if (!result.allowed) {
    const primaryCode = result.blockingCodes[0] ?? 'LOT_COMPLIANCE_HOLD_ACTIVE';
    throw new DomainRuleError(
      primaryCode,
      `Cannabis lot "${result.lotId}" (${result.productClass}) failed release gates: ${result.blockingCodes.join(', ')}.`,
      {
        organizationId: result.organizationId,
        lotId: result.lotId,
        productClass: result.productClass,
        blockingCodes: result.blockingCodes,
        failedCoaPanels: result.coaAssessment.failedPanels,
      },
    );
  }
  return result;
}
