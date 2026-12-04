import type {
  CannabisDestructionStream,
  CanonicalCannabisEventType,
} from '@prisma/client';
import {
  type ComplianceBoundaryKind,
  type DomainRuleErrorCode,
  DomainRuleError,
  absBigInt,
  assertBigInt,
  assertNonEmptyTrimmedString,
  assertNonNegativeBigInt,
  assertNonNegativeSafeInt,
  assertSafeInt,
  bigIntToSafeNumber,
  divideBigIntHalfUp,
  parseUtcDate,
} from '../domain-primitives';
import { CANNABIS_DESTRUCTION_STREAMS } from './destruction-and-release';
import { TENTH_GRAMS_PER_KG } from './production-mass-balance';

export const CTLS_REPORTING_CLASSES = [
  'SEEDS',
  'VEGETATIVE_PLANTS',
  'WHOLE_CANNABIS_PLANTS',
  'FRESH_CANNABIS',
  'DRIED_CANNABIS',
  'PURE_INTERMEDIATES',
  'EXTRACTS_INHALED',
  'EXTRACTS_INGESTED',
  'EXTRACTS_OTHER',
  'EDIBLES_SOLIDS',
  'EDIBLES_NON_SOLIDS',
  'TOPICALS',
  'PACKAGED_DRIED_AND_FRESH',
  'PACKAGED_EXTRACTS_AND_OTHER',
] as const;

export type CtlsReportingClass = (typeof CTLS_REPORTING_CLASSES)[number];

export type CtlsAuthoritativeUnit = 'DISCRETE_UNITS' | 'TENTH_GRAMS';

export interface CtlsClassMetadata {
  readonly authoritativeUnit: CtlsAuthoritativeUnit;
  readonly tracksCompanionMass: boolean;
}

export const CTLS_CLASS_METADATA: Readonly<
  Record<CtlsReportingClass, CtlsClassMetadata>
> = {
  SEEDS: { authoritativeUnit: 'DISCRETE_UNITS', tracksCompanionMass: false },
  VEGETATIVE_PLANTS: {
    authoritativeUnit: 'DISCRETE_UNITS',
    tracksCompanionMass: false,
  },
  WHOLE_CANNABIS_PLANTS: {
    authoritativeUnit: 'DISCRETE_UNITS',
    tracksCompanionMass: false,
  },
  FRESH_CANNABIS: {
    authoritativeUnit: 'TENTH_GRAMS',
    tracksCompanionMass: false,
  },
  DRIED_CANNABIS: {
    authoritativeUnit: 'TENTH_GRAMS',
    tracksCompanionMass: false,
  },
  PURE_INTERMEDIATES: {
    authoritativeUnit: 'TENTH_GRAMS',
    tracksCompanionMass: false,
  },
  EXTRACTS_INHALED: {
    authoritativeUnit: 'TENTH_GRAMS',
    tracksCompanionMass: false,
  },
  EXTRACTS_INGESTED: {
    authoritativeUnit: 'TENTH_GRAMS',
    tracksCompanionMass: false,
  },
  EXTRACTS_OTHER: {
    authoritativeUnit: 'TENTH_GRAMS',
    tracksCompanionMass: false,
  },
  EDIBLES_SOLIDS: {
    authoritativeUnit: 'TENTH_GRAMS',
    tracksCompanionMass: false,
  },
  EDIBLES_NON_SOLIDS: {
    authoritativeUnit: 'TENTH_GRAMS',
    tracksCompanionMass: false,
  },
  TOPICALS: { authoritativeUnit: 'TENTH_GRAMS', tracksCompanionMass: false },
  PACKAGED_DRIED_AND_FRESH: {
    authoritativeUnit: 'DISCRETE_UNITS',
    tracksCompanionMass: true,
  },
  PACKAGED_EXTRACTS_AND_OTHER: {
    authoritativeUnit: 'DISCRETE_UNITS',
    tracksCompanionMass: true,
  },
};

export const STATUTORY_CTLS_CONTINUITY_TOLERANCE_BPS = 500;

export const CRA_B300_FLOWERING_RATE_CAD_MINOR_PER_TENTH_GRAM = 10n;
export const CRA_B300_NON_FLOWERING_RATE_CAD_MINOR_PER_TENTH_GRAM = 3n;
export const CRA_B300_EXTRACT_THC_RATE_CAD_MINOR_PER_MG = 1n;
export const STATUTORY_B300_CONTINUITY_TOLERANCE_TENTH_GRAMS = 0n;

function isCtlsReportingClass(value: unknown): value is CtlsReportingClass {
  return (
    typeof value === 'string' &&
    (CTLS_REPORTING_CLASSES as readonly string[]).includes(value)
  );
}

function isDestructionStream(value: unknown): value is CannabisDestructionStream {
  return (
    typeof value === 'string' &&
    (CANNABIS_DESTRUCTION_STREAMS as readonly string[]).includes(value)
  );
}

function assertCtlsReportingClass(
  value: unknown,
  fieldName: string,
): CtlsReportingClass {
  if (!isCtlsReportingClass(value)) {
    throw new DomainRuleError(
      'INVALID_CTLS_CLASS',
      `${fieldName} must be one of the 14 canonical Health Canada CTLS classes (got "${String(value)}").`,
      { fieldName, value },
    );
  }
  return value;
}

/**
 * Formats integer tenth-grams (`0.1 g` = `0.0001 kg`) as an exact 4-decimal
 * kilogram string without floating-point arithmetic.
 */
export function formatTenthGramsAsKg(massTenthGrams: bigint): string {
  const checked = assertBigInt(massTenthGrams, 'massTenthGrams');
  const sign = checked < 0n ? '-' : '';
  const abs = checked < 0n ? -checked : checked;
  const whole = abs / TENTH_GRAMS_PER_KG;
  const frac = abs % TENTH_GRAMS_PER_KG;
  return `${sign}${whole.toString()}.${frac.toString().padStart(4, '0')}`;
}

export interface CtlsClassQuantity {
  readonly massTenthGrams: bigint;
  readonly discreteUnits: number;
}

export function createZeroCtlsBalances(): Record<
  CtlsReportingClass,
  CtlsClassQuantity
> {
  const balances = {} as Record<CtlsReportingClass, CtlsClassQuantity>;
  for (const ctlsClass of CTLS_REPORTING_CLASSES) {
    balances[ctlsClass] = { massTenthGrams: 0n, discreteUnits: 0 };
  }
  return balances;
}

export interface CtlsInventoryEventInput {
  readonly eventId: string;
  readonly organizationId: string;
  readonly eventType: CanonicalCannabisEventType;
  readonly ctlsReportingCategory: CtlsReportingClass;
  readonly netMassTenthGrams: bigint;
  readonly discreteUnits: number;
  readonly destructionLogId?: string | null;
  readonly destructionStream?: CannabisDestructionStream | null;
  readonly occurredAt: Date | string;
}

export interface CtlsMonthlyReconciliationInput {
  readonly organizationId: string;
  readonly reportingPeriod: string;
  readonly openingByClass: Partial<
    Record<CtlsReportingClass, CtlsClassQuantity | null>
  >;
  readonly priorPeriodClosingByClass?: Partial<
    Record<CtlsReportingClass, CtlsClassQuantity | null>
  > | null;
  readonly reportedClosingByClass?: Partial<
    Record<CtlsReportingClass, CtlsClassQuantity | null>
  > | null;
  readonly events: readonly CtlsInventoryEventInput[];
}

export type CtlsClosingVerificationStatus =
  | 'VERIFIED_WITHIN_TOLERANCE'
  | 'UNVERIFIED_BOOK_PROJECTION'
  | 'VARIANCE_EXCEEDS_TOLERANCE'
  | 'NEGATIVE_CLOSING_BALANCE'
  | 'PRIOR_OPENING_MISMATCH';

export interface CtlsClassReconciliationRow {
  readonly ctlsClass: CtlsReportingClass;
  readonly authoritativeUnit: CtlsAuthoritativeUnit;
  readonly tracksCompanionMass: boolean;
  readonly openingMassTenthGrams: bigint;
  readonly openingDiscreteUnits: number;
  readonly additionsMassTenthGrams: bigint;
  readonly additionsDiscreteUnits: number;
  readonly reductionsMassTenthGrams: bigint;
  readonly reductionsDiscreteUnits: number;
  readonly expectedClosingMassTenthGrams: bigint;
  readonly expectedClosingDiscreteUnits: number;
  readonly expectedClosingKg: string;
  readonly reportedClosingMassTenthGrams: bigint | null;
  readonly reportedClosingDiscreteUnits: number | null;
  readonly reportedClosingKg: string | null;
  readonly varianceMassTenthGrams: bigint | null;
  readonly varianceDiscreteUnits: number | null;
  readonly varianceBps: number | null;
  readonly companionMassVarianceBps: number | null;
  readonly closingVerificationStatus: CtlsClosingVerificationStatus;
  readonly continuityVerified: boolean;
}

export interface CtlsMonthlyReconciliationResult {
  readonly organizationId: string;
  readonly reportingPeriod: string;
  readonly toleranceBps: typeof STATUTORY_CTLS_CONTINUITY_TOLERANCE_BPS;
  readonly boundaryKind: ComplianceBoundaryKind;
  readonly rows: readonly CtlsClassReconciliationRow[];
  readonly excludedCultivationWasteEventCount: number;
  readonly excludedCultivationWasteEventIds: readonly string[];
  readonly unverifiedClasses: readonly CtlsReportingClass[];
  readonly violatingClasses: readonly CtlsReportingClass[];
  readonly continuityCompliant: boolean;
  readonly blockingCodes: readonly DomainRuleErrorCode[];
}

function validateClassMapKeys(
  map:
    | Partial<Record<CtlsReportingClass, CtlsClassQuantity | null>>
    | null
    | undefined,
  mapName: string,
): void {
  if (!map) {
    return;
  }
  for (const key of Object.keys(map)) {
    assertCtlsReportingClass(key, `${mapName}[${key}]`);
  }
}

function normalizeOptionalBalance(
  value: CtlsClassQuantity | null | undefined,
  fieldName: string,
): CtlsClassQuantity | null {
  if (value === undefined || value === null) {
    return null;
  }
  return {
    massTenthGrams: assertNonNegativeBigInt(
      value.massTenthGrams,
      `${fieldName}.massTenthGrams`,
    ),
    discreteUnits: assertNonNegativeSafeInt(
      value.discreteUnits,
      `${fieldName}.discreteUnits`,
    ),
  };
}

function computeSignedBpsOrNull(
  delta: bigint,
  basis: bigint,
  fieldName: string,
): number | null {
  if (basis === 0n) {
    return delta === 0n ? 0 : null;
  }
  return bigIntToSafeNumber(
    divideBigIntHalfUp(delta * 10_000n, basis),
    fieldName,
  );
}

function isWithinCtlsTolerance(delta: bigint, basis: bigint): boolean {
  if (basis === 0n) {
    return delta === 0n;
  }
  return (
    absBigInt(delta) * 10_000n <=
    basis * BigInt(STATUTORY_CTLS_CONTINUITY_TOLERANCE_BPS)
  );
}

/**
 * Projects the 14-class Health Canada CTLS monthly mass & unit continuity
 * report (`0.0001 kg` precision, statutory `±5.0%` tolerance).
 *
 * Excludes `SOR/2025-45` `CULTIVATION_WASTE` destructions, rejects duplicate
 * `eventId` entries, and never fabricates `reportedClosing` from book projections.
 */
export function projectCtlsMonthlyReconciliation(
  input: CtlsMonthlyReconciliationInput,
): CtlsMonthlyReconciliationResult {
  const organizationId = assertNonEmptyTrimmedString(
    input.organizationId,
    'INVALID_INPUT',
    'organizationId is required.',
  );
  const reportingPeriod = assertNonEmptyTrimmedString(
    input.reportingPeriod,
    'INVALID_INPUT',
    'reportingPeriod is required.',
  );

  validateClassMapKeys(input.openingByClass, 'openingByClass');
  validateClassMapKeys(
    input.priorPeriodClosingByClass,
    'priorPeriodClosingByClass',
  );
  validateClassMapKeys(input.reportedClosingByClass, 'reportedClosingByClass');

  const additionsMass = new Map<CtlsReportingClass, bigint>();
  const additionsUnits = new Map<CtlsReportingClass, number>();
  const reductionsMass = new Map<CtlsReportingClass, bigint>();
  const reductionsUnits = new Map<CtlsReportingClass, number>();
  for (const cls of CTLS_REPORTING_CLASSES) {
    additionsMass.set(cls, 0n);
    additionsUnits.set(cls, 0);
    reductionsMass.set(cls, 0n);
    reductionsUnits.set(cls, 0);
  }

  const seenEventIds = new Set<string>();
  const excludedCultivationWasteEventIds: string[] = [];

  for (let i = 0; i < input.events.length; i += 1) {
    const event = input.events[i]!;
    const eventId = assertNonEmptyTrimmedString(
      event.eventId,
      'INVALID_INPUT',
      `events[${i}].eventId is required.`,
    );
    if (seenEventIds.has(eventId)) {
      throw new DomainRuleError(
        'DUPLICATE_ENTITY_ID',
        `Duplicate CanonicalInventoryEvent eventId "${eventId}" in CTLS reconciliation.`,
        { eventId },
      );
    }
    seenEventIds.add(eventId);

    if (event.organizationId !== organizationId) {
      throw new DomainRuleError(
        'ORGANIZATION_MISMATCH',
        `Event "${eventId}" belongs to "${event.organizationId}", expected "${organizationId}".`,
        { eventId, eventOrganizationId: event.organizationId, organizationId },
      );
    }

    const ctlsClass = assertCtlsReportingClass(
      event.ctlsReportingCategory,
      `events[${eventId}].ctlsReportingCategory`,
    );
    parseUtcDate(event.occurredAt, `events[${eventId}].occurredAt`);
    const netMass = assertBigInt(
      event.netMassTenthGrams,
      `events[${eventId}].netMassTenthGrams`,
    );
    const discreteUnits = assertSafeInt(
      event.discreteUnits,
      `events[${eventId}].discreteUnits`,
    );

    if (event.eventType === 'DESTRUCTION_DISPOSAL') {
      if (!isDestructionStream(event.destructionStream)) {
        throw new DomainRuleError(
          'DESTRUCTION_STREAM_REQUIRED',
          `DESTRUCTION_DISPOSAL event "${eventId}" must include joined destructionStream.`,
          { eventId },
        );
      }
      if (event.destructionStream === 'CULTIVATION_WASTE') {
        excludedCultivationWasteEventIds.push(eventId);
        continue;
      }
    }

    if (netMass > 0n) {
      additionsMass.set(ctlsClass, additionsMass.get(ctlsClass)! + netMass);
    } else if (netMass < 0n) {
      reductionsMass.set(ctlsClass, reductionsMass.get(ctlsClass)! + -netMass);
    }

    if (discreteUnits > 0) {
      additionsUnits.set(
        ctlsClass,
        additionsUnits.get(ctlsClass)! + discreteUnits,
      );
    } else if (discreteUnits < 0) {
      reductionsUnits.set(
        ctlsClass,
        reductionsUnits.get(ctlsClass)! + -discreteUnits,
      );
    }
  }

  const rows: CtlsClassReconciliationRow[] = [];
  const unverifiedClasses: CtlsReportingClass[] = [];
  const violatingClasses: CtlsReportingClass[] = [];

  for (const ctlsClass of CTLS_REPORTING_CLASSES) {
    const meta = CTLS_CLASS_METADATA[ctlsClass];
    const opening = normalizeOptionalBalance(
      input.openingByClass[ctlsClass],
      `openingByClass.${ctlsClass}`,
    ) ?? { massTenthGrams: 0n, discreteUnits: 0 };

    const priorClosing = normalizeOptionalBalance(
      input.priorPeriodClosingByClass?.[ctlsClass],
      `priorPeriodClosingByClass.${ctlsClass}`,
    );
    const reportedClosing = normalizeOptionalBalance(
      input.reportedClosingByClass?.[ctlsClass],
      `reportedClosingByClass.${ctlsClass}`,
    );

    const addMass = additionsMass.get(ctlsClass)!;
    const addUnits = additionsUnits.get(ctlsClass)!;
    const redMass = reductionsMass.get(ctlsClass)!;
    const redUnits = reductionsUnits.get(ctlsClass)!;

    const expectedClosingMass = opening.massTenthGrams + addMass - redMass;
    const expectedClosingUnits = opening.discreteUnits + addUnits - redUnits;

    let varianceMass: bigint | null = null;
    let varianceUnits: number | null = null;
    let varianceBps: number | null = null;
    let companionMassVarianceBps: number | null = null;
    let closingVerificationStatus: CtlsClosingVerificationStatus;

    const hasPriorMismatch =
      priorClosing !== null &&
      (priorClosing.massTenthGrams !== opening.massTenthGrams ||
        priorClosing.discreteUnits !== opening.discreteUnits);

    const hasNegativeClosing =
      expectedClosingMass < 0n ||
      expectedClosingUnits < 0 ||
      (reportedClosing !== null &&
        (reportedClosing.massTenthGrams < 0n ||
          reportedClosing.discreteUnits < 0));

    if (hasPriorMismatch) {
      closingVerificationStatus = 'PRIOR_OPENING_MISMATCH';
      violatingClasses.push(ctlsClass);
    } else if (hasNegativeClosing) {
      closingVerificationStatus = 'NEGATIVE_CLOSING_BALANCE';
      violatingClasses.push(ctlsClass);
    } else if (reportedClosing === null) {
      closingVerificationStatus = 'UNVERIFIED_BOOK_PROJECTION';
      unverifiedClasses.push(ctlsClass);
    } else {
      varianceMass = reportedClosing.massTenthGrams - expectedClosingMass;
      varianceUnits = reportedClosing.discreteUnits - expectedClosingUnits;

      const massBasis = opening.massTenthGrams + addMass;
      const unitBasis = BigInt(opening.discreteUnits) + BigInt(addUnits);

      if (meta.authoritativeUnit === 'DISCRETE_UNITS') {
        const unitDelta = BigInt(varianceUnits);
        varianceBps = computeSignedBpsOrNull(
          unitDelta,
          unitBasis,
          `ctls[${ctlsClass}].varianceBps`,
        );
        const unitCompliant = isWithinCtlsTolerance(unitDelta, unitBasis);

        let companionCompliant = true;
        const tracksNonZeroMass =
          meta.tracksCompanionMass &&
          (opening.massTenthGrams > 0n ||
            addMass > 0n ||
            reportedClosing.massTenthGrams > 0n);

        if (tracksNonZeroMass) {
          companionMassVarianceBps = computeSignedBpsOrNull(
            varianceMass,
            massBasis,
            `ctls[${ctlsClass}].companionMassVarianceBps`,
          );
          companionCompliant = isWithinCtlsTolerance(varianceMass, massBasis);
        }

        if (unitCompliant && companionCompliant) {
          closingVerificationStatus = 'VERIFIED_WITHIN_TOLERANCE';
        } else {
          closingVerificationStatus = 'VARIANCE_EXCEEDS_TOLERANCE';
          violatingClasses.push(ctlsClass);
        }
      } else {
        varianceBps = computeSignedBpsOrNull(
          varianceMass,
          massBasis,
          `ctls[${ctlsClass}].varianceBps`,
        );
        if (isWithinCtlsTolerance(varianceMass, massBasis)) {
          closingVerificationStatus = 'VERIFIED_WITHIN_TOLERANCE';
        } else {
          closingVerificationStatus = 'VARIANCE_EXCEEDS_TOLERANCE';
          violatingClasses.push(ctlsClass);
        }
      }
    }

    rows.push({
      ctlsClass,
      authoritativeUnit: meta.authoritativeUnit,
      tracksCompanionMass: meta.tracksCompanionMass,
      openingMassTenthGrams: opening.massTenthGrams,
      openingDiscreteUnits: opening.discreteUnits,
      additionsMassTenthGrams: addMass,
      additionsDiscreteUnits: addUnits,
      reductionsMassTenthGrams: redMass,
      reductionsDiscreteUnits: redUnits,
      expectedClosingMassTenthGrams: expectedClosingMass,
      expectedClosingDiscreteUnits: expectedClosingUnits,
      expectedClosingKg: formatTenthGramsAsKg(expectedClosingMass),
      reportedClosingMassTenthGrams: reportedClosing?.massTenthGrams ?? null,
      reportedClosingDiscreteUnits: reportedClosing?.discreteUnits ?? null,
      reportedClosingKg: reportedClosing
        ? formatTenthGramsAsKg(reportedClosing.massTenthGrams)
        : null,
      varianceMassTenthGrams: varianceMass,
      varianceDiscreteUnits: varianceUnits,
      varianceBps,
      companionMassVarianceBps,
      closingVerificationStatus,
      continuityVerified:
        closingVerificationStatus === 'VERIFIED_WITHIN_TOLERANCE',
    });
  }

  const blockingCodes: DomainRuleErrorCode[] = [];
  if (violatingClasses.length > 0) {
    blockingCodes.push('CTLS_CONTINUITY_TOLERANCE_EXCEEDED');
  }
  if (unverifiedClasses.length > 0) {
    blockingCodes.push('CTLS_OBSERVED_CLOSING_REQUIRED');
  }

  return {
    organizationId,
    reportingPeriod,
    toleranceBps: STATUTORY_CTLS_CONTINUITY_TOLERANCE_BPS,
    boundaryKind: 'STATUTORY_HEALTH_CANADA_CTLS',
    rows,
    excludedCultivationWasteEventCount: excludedCultivationWasteEventIds.length,
    excludedCultivationWasteEventIds,
    unverifiedClasses,
    violatingClasses,
    continuityCompliant:
      violatingClasses.length === 0 && unverifiedClasses.length === 0,
    blockingCodes,
  };
}

/**
 * Asserts full 14-class CTLS observed closing presence and statutory `±5.0%`
 * opening-to-closing continuity compliance.
 */
export function assertCtlsContinuityCompliant(
  input: CtlsMonthlyReconciliationInput,
): CtlsMonthlyReconciliationResult {
  const result = projectCtlsMonthlyReconciliation(input);
  if (result.violatingClasses.length > 0) {
    throw new DomainRuleError(
      'CTLS_CONTINUITY_TOLERANCE_EXCEEDED',
      `CTLS monthly continuity failed statutory ±5.0% check for classes: ${result.violatingClasses.join(', ')}.`,
      {
        organizationId: result.organizationId,
        reportingPeriod: result.reportingPeriod,
        violatingClasses: result.violatingClasses,
      },
    );
  }
  if (result.unverifiedClasses.length > 0) {
    throw new DomainRuleError(
      'CTLS_OBSERVED_CLOSING_REQUIRED',
      `CTLS monthly continuity requires observed reportedClosing balances for classes: ${result.unverifiedClasses.join(', ')}.`,
      {
        organizationId: result.organizationId,
        reportingPeriod: result.reportingPeriod,
        unverifiedClasses: result.unverifiedClasses,
      },
    );
  }
  return result;
}

export type CraB300ScheduleKey =
  | 'FLOWERING_MATERIAL'
  | 'NON_FLOWERING_MATERIAL'
  | 'VEGETATIVE_PLANTS'
  | 'EXTRACT_TOTAL_THC';

export interface CraB300InventoryEventInput {
  readonly eventId: string;
  readonly organizationId: string;
  readonly eventType: CanonicalCannabisEventType;
  readonly ctlsReportingCategory: CtlsReportingClass;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly discreteUnits: number;
  readonly totalThcMg?: bigint | null;
  readonly destructionStream?: CannabisDestructionStream | null;
  readonly isDutiableRemoval?: boolean;
  readonly occurredAt: Date | string;
}

export interface CraB300ScheduleBalances {
  readonly floweringMassTenthGrams: bigint;
  readonly nonFloweringMassTenthGrams: bigint;
  readonly vegetativePlants: number;
  readonly extractTotalThcMg: bigint;
}

export interface CraB300MonthlyReturnInput {
  readonly organizationId: string;
  readonly reportingPeriod: string;
  readonly openingBalances: CraB300ScheduleBalances;
  readonly priorPeriodClosingBalances?: CraB300ScheduleBalances | null;
  readonly reportedClosingBalances?: CraB300ScheduleBalances | null;
  readonly events: readonly CraB300InventoryEventInput[];
}

export type CraB300VerificationStatus =
  | 'VERIFIED_ZERO_DRIFT'
  | 'UNVERIFIED_BOOK_PROJECTION'
  | 'DRIFT_DETECTED'
  | 'NEGATIVE_CLOSING_BALANCE';

export interface CraB300BigIntScheduleLine {
  readonly schedule: Exclude<CraB300ScheduleKey, 'VEGETATIVE_PLANTS'>;
  readonly opening: bigint;
  readonly additions: bigint;
  readonly dutiableRemovals: bigint;
  readonly nonDutiableReductions: bigint;
  readonly totalReductions: bigint;
  readonly expectedClosing: bigint;
  readonly reportedClosing: bigint | null;
  readonly priorPeriodClosingDrift: bigint | null;
  readonly closingDrift: bigint | null;
  readonly dutyRateCadMinorPerUnit: bigint;
  readonly federalExciseDutyCadMinor: bigint;
  readonly verificationStatus: CraB300VerificationStatus;
  readonly zeroDriftVerified: boolean;
}

export interface CraB300VegetativePlantsScheduleLine {
  readonly schedule: 'VEGETATIVE_PLANTS';
  readonly opening: number;
  readonly additions: number;
  readonly dutiableRemovals: number;
  readonly nonDutiableReductions: number;
  readonly totalReductions: number;
  readonly expectedClosing: number;
  readonly reportedClosing: number | null;
  readonly priorPeriodClosingDrift: number | null;
  readonly closingDrift: number | null;
  readonly dutyRateCadMinorPerUnit: 0n;
  readonly federalExciseDutyCadMinor: 0n;
  readonly verificationStatus: CraB300VerificationStatus;
  readonly zeroDriftVerified: boolean;
}

export interface CraB300MonthlyReturnResult {
  readonly organizationId: string;
  readonly reportingPeriod: string;
  readonly continuityToleranceTenthGrams: typeof STATUTORY_B300_CONTINUITY_TOLERANCE_TENTH_GRAMS;
  readonly boundaryKind: ComplianceBoundaryKind;
  readonly schedules: {
    readonly floweringMaterial: CraB300BigIntScheduleLine;
    readonly nonFloweringMaterial: CraB300BigIntScheduleLine;
    readonly vegetativePlants: CraB300VegetativePlantsScheduleLine;
    readonly extractTotalThc: CraB300BigIntScheduleLine;
  };
  readonly dutyBreakdownCadMinor: {
    readonly floweringDutyCadMinor: bigint;
    readonly nonFloweringDutyCadMinor: bigint;
    readonly extractThcDutyCadMinor: bigint;
    readonly totalFederalExciseDutyCadMinor: bigint;
  };
  readonly excludedCultivationWasteEventCount: number;
  readonly excludedCultivationWasteEventIds: readonly string[];
  readonly driftSchedules: readonly CraB300ScheduleKey[];
  readonly unverifiedSchedules: readonly CraB300ScheduleKey[];
  readonly zeroDriftVerified: boolean;
  readonly blockingCodes: readonly DomainRuleErrorCode[];
}

function validateB300Balances(
  balances: CraB300ScheduleBalances,
  fieldName: string,
): CraB300ScheduleBalances {
  return {
    floweringMassTenthGrams: assertNonNegativeBigInt(
      balances.floweringMassTenthGrams,
      `${fieldName}.floweringMassTenthGrams`,
    ),
    nonFloweringMassTenthGrams: assertNonNegativeBigInt(
      balances.nonFloweringMassTenthGrams,
      `${fieldName}.nonFloweringMassTenthGrams`,
    ),
    vegetativePlants: assertNonNegativeSafeInt(
      balances.vegetativePlants,
      `${fieldName}.vegetativePlants`,
    ),
    extractTotalThcMg: assertNonNegativeBigInt(
      balances.extractTotalThcMg,
      `${fieldName}.extractTotalThcMg`,
    ),
  };
}

function resolveEventDutiability(
  event: CraB300InventoryEventInput,
  eventId: string,
): boolean {
  if (event.eventType === 'PACKAGING_STAMPED') {
    if (event.isDutiableRemoval === false) {
      throw new DomainRuleError(
        'INVALID_INPUT',
        `PACKAGING_STAMPED event "${eventId}" cannot disable dutiable excise removal.`,
        { eventId },
      );
    }
    return true;
  }

  if (event.eventType === 'INVENTORY_ADJUSTMENT') {
    return event.isDutiableRemoval === true;
  }

  if (event.isDutiableRemoval === true) {
    throw new DomainRuleError(
      'INVALID_INPUT',
      `Event type "${event.eventType}" on "${eventId}" cannot be flagged as isDutiableRemoval.`,
      { eventId, eventType: event.eventType },
    );
  }
  return false;
}

function buildBigIntScheduleLine(params: {
  schedule: Exclude<CraB300ScheduleKey, 'VEGETATIVE_PLANTS'>;
  opening: bigint;
  additions: bigint;
  dutiableRemovals: bigint;
  nonDutiableReductions: bigint;
  priorClosing: bigint | null;
  reportedClosing: bigint | null;
  dutyRateCadMinorPerUnit: bigint;
}): CraB300BigIntScheduleLine {
  const totalReductions =
    params.dutiableRemovals + params.nonDutiableReductions;
  const expectedClosing =
    params.opening + params.additions - totalReductions;
  const priorPeriodClosingDrift =
    params.priorClosing !== null ? params.opening - params.priorClosing : null;
  const closingDrift =
    params.reportedClosing !== null
      ? params.reportedClosing - expectedClosing
      : null;

  let verificationStatus: CraB300VerificationStatus;
  if (
    expectedClosing < 0n ||
    (params.reportedClosing !== null && params.reportedClosing < 0n)
  ) {
    verificationStatus = 'NEGATIVE_CLOSING_BALANCE';
  } else if (
    priorPeriodClosingDrift !== null &&
    priorPeriodClosingDrift !== 0n
  ) {
    verificationStatus = 'DRIFT_DETECTED';
  } else if (params.reportedClosing === null) {
    verificationStatus = 'UNVERIFIED_BOOK_PROJECTION';
  } else if (closingDrift !== 0n) {
    verificationStatus = 'DRIFT_DETECTED';
  } else {
    verificationStatus = 'VERIFIED_ZERO_DRIFT';
  }

  return {
    schedule: params.schedule,
    opening: params.opening,
    additions: params.additions,
    dutiableRemovals: params.dutiableRemovals,
    nonDutiableReductions: params.nonDutiableReductions,
    totalReductions,
    expectedClosing,
    reportedClosing: params.reportedClosing,
    priorPeriodClosingDrift,
    closingDrift,
    dutyRateCadMinorPerUnit: params.dutyRateCadMinorPerUnit,
    federalExciseDutyCadMinor:
      params.dutiableRemovals * params.dutyRateCadMinorPerUnit,
    verificationStatus,
    zeroDriftVerified: verificationStatus === 'VERIFIED_ZERO_DRIFT',
  };
}

function buildVegetativePlantsLine(params: {
  opening: number;
  additions: number;
  dutiableRemovals: number;
  nonDutiableReductions: number;
  priorClosing: number | null;
  reportedClosing: number | null;
}): CraB300VegetativePlantsScheduleLine {
  const totalReductions =
    params.dutiableRemovals + params.nonDutiableReductions;
  const expectedClosing =
    params.opening + params.additions - totalReductions;
  const priorPeriodClosingDrift =
    params.priorClosing !== null ? params.opening - params.priorClosing : null;
  const closingDrift =
    params.reportedClosing !== null
      ? params.reportedClosing - expectedClosing
      : null;

  let verificationStatus: CraB300VerificationStatus;
  if (
    expectedClosing < 0 ||
    (params.reportedClosing !== null && params.reportedClosing < 0)
  ) {
    verificationStatus = 'NEGATIVE_CLOSING_BALANCE';
  } else if (
    priorPeriodClosingDrift !== null &&
    priorPeriodClosingDrift !== 0
  ) {
    verificationStatus = 'DRIFT_DETECTED';
  } else if (params.reportedClosing === null) {
    verificationStatus = 'UNVERIFIED_BOOK_PROJECTION';
  } else if (closingDrift !== 0) {
    verificationStatus = 'DRIFT_DETECTED';
  } else {
    verificationStatus = 'VERIFIED_ZERO_DRIFT';
  }

  return {
    schedule: 'VEGETATIVE_PLANTS',
    opening: params.opening,
    additions: params.additions,
    dutiableRemovals: params.dutiableRemovals,
    nonDutiableReductions: params.nonDutiableReductions,
    totalReductions,
    expectedClosing,
    reportedClosing: params.reportedClosing,
    priorPeriodClosingDrift,
    closingDrift,
    dutyRateCadMinorPerUnit: 0n,
    federalExciseDutyCadMinor: 0n,
    verificationStatus,
    zeroDriftVerified: verificationStatus === 'VERIFIED_ZERO_DRIFT',
  };
}

/**
 * Projects CRA Form B300 monthly excise duty (`$1.00/g` flowering, `$0.30/g`
 * non-flowering, `$0.01/mg` extract Total THC) strictly on dutiable removals
 * and enforces zero-tolerance (`0` drift) opening-to-closing continuity.
 *
 * Polymorphic `discreteUnits` are projected onto `VEGETATIVE_PLANTS` exclusively
 * when `ctlsReportingCategory === 'VEGETATIVE_PLANTS'`. Mixed extract +
 * flower/non-flower events fail closed with `422 B300_AMBIGUOUS_DUTY_BASIS`.
 */
export function projectCraB300MonthlyReturn(
  input: CraB300MonthlyReturnInput,
): CraB300MonthlyReturnResult {
  const organizationId = assertNonEmptyTrimmedString(
    input.organizationId,
    'INVALID_INPUT',
    'organizationId is required.',
  );
  const reportingPeriod = assertNonEmptyTrimmedString(
    input.reportingPeriod,
    'INVALID_INPUT',
    'reportingPeriod is required.',
  );

  const opening = validateB300Balances(input.openingBalances, 'openingBalances');
  const priorClosing = input.priorPeriodClosingBalances
    ? validateB300Balances(
        input.priorPeriodClosingBalances,
        'priorPeriodClosingBalances',
      )
    : null;
  const reportedClosing = input.reportedClosingBalances
    ? validateB300Balances(
        input.reportedClosingBalances,
        'reportedClosingBalances',
      )
    : null;

  let flowerAdd = 0n;
  let flowerDutiable = 0n;
  let flowerNonDutiable = 0n;

  let nonFlowerAdd = 0n;
  let nonFlowerDutiable = 0n;
  let nonFlowerNonDutiable = 0n;

  let vegAdd = 0;
  let vegDutiable = 0;
  let vegNonDutiable = 0;

  let thcAdd = 0n;
  let thcDutiable = 0n;
  let thcNonDutiable = 0n;

  const seenEventIds = new Set<string>();
  const excludedCultivationWasteEventIds: string[] = [];

  for (let i = 0; i < input.events.length; i += 1) {
    const event = input.events[i]!;
    const eventId = assertNonEmptyTrimmedString(
      event.eventId,
      'INVALID_INPUT',
      `events[${i}].eventId is required.`,
    );
    if (seenEventIds.has(eventId)) {
      throw new DomainRuleError(
        'DUPLICATE_ENTITY_ID',
        `Duplicate CanonicalInventoryEvent eventId "${eventId}" in CRA B300 projection.`,
        { eventId },
      );
    }
    seenEventIds.add(eventId);

    if (event.organizationId !== organizationId) {
      throw new DomainRuleError(
        'ORGANIZATION_MISMATCH',
        `Event "${eventId}" belongs to "${event.organizationId}", expected "${organizationId}".`,
        { eventId, eventOrganizationId: event.organizationId, organizationId },
      );
    }

    const ctlsCategory = assertCtlsReportingClass(
      event.ctlsReportingCategory,
      `events[${eventId}].ctlsReportingCategory`,
    );
    parseUtcDate(event.occurredAt, `events[${eventId}].occurredAt`);

    const flowerMass = assertBigInt(
      event.flowerMassTenthGrams,
      `events[${eventId}].flowerMassTenthGrams`,
    );
    const nonFlowerMass = assertBigInt(
      event.nonFlowerMassTenthGrams,
      `events[${eventId}].nonFlowerMassTenthGrams`,
    );
    const rawDiscreteUnits = assertSafeInt(
      event.discreteUnits,
      `events[${eventId}].discreteUnits`,
    );
    const totalThc =
      event.totalThcMg !== undefined && event.totalThcMg !== null
        ? assertBigInt(event.totalThcMg, `events[${eventId}].totalThcMg`)
        : 0n;

    if (totalThc !== 0n && (flowerMass !== 0n || nonFlowerMass !== 0n)) {
      throw new DomainRuleError(
        'B300_AMBIGUOUS_DUTY_BASIS',
        `Event "${eventId}" mixes extract totalThcMg (${totalThc.toString()}) with anatomical flower/non-flower mass on a single B300 ledger entry.`,
        {
          eventId,
          totalThcMg: totalThc.toString(),
          flowerMassTenthGrams: flowerMass.toString(),
          nonFlowerMassTenthGrams: nonFlowerMass.toString(),
        },
      );
    }

    const isDutiable = resolveEventDutiability(event, eventId);

    if (event.eventType === 'DESTRUCTION_DISPOSAL') {
      if (!isDestructionStream(event.destructionStream)) {
        throw new DomainRuleError(
          'DESTRUCTION_STREAM_REQUIRED',
          `DESTRUCTION_DISPOSAL event "${eventId}" must include joined destructionStream.`,
          { eventId },
        );
      }
      if (event.destructionStream === 'CULTIVATION_WASTE') {
        excludedCultivationWasteEventIds.push(eventId);
        continue;
      }
    }

    const vegetativePlantDelta =
      ctlsCategory === 'VEGETATIVE_PLANTS' ? rawDiscreteUnits : 0;

    if (
      isDutiable &&
      (flowerMass > 0n ||
        nonFlowerMass > 0n ||
        totalThc > 0n ||
        vegetativePlantDelta > 0)
    ) {
      throw new DomainRuleError(
        'INVALID_INPUT',
        `Dutiable removal event "${eventId}" cannot record positive B300 schedule additions.`,
        { eventId, eventType: event.eventType },
      );
    }

    if (flowerMass > 0n) {
      flowerAdd += flowerMass;
    } else if (flowerMass < 0n) {
      if (isDutiable) {
        flowerDutiable += -flowerMass;
      } else {
        flowerNonDutiable += -flowerMass;
      }
    }

    if (nonFlowerMass > 0n) {
      nonFlowerAdd += nonFlowerMass;
    } else if (nonFlowerMass < 0n) {
      if (isDutiable) {
        nonFlowerDutiable += -nonFlowerMass;
      } else {
        nonFlowerNonDutiable += -nonFlowerMass;
      }
    }

    if (vegetativePlantDelta > 0) {
      vegAdd += vegetativePlantDelta;
    } else if (vegetativePlantDelta < 0) {
      if (isDutiable) {
        vegDutiable += -vegetativePlantDelta;
      } else {
        vegNonDutiable += -vegetativePlantDelta;
      }
    }

    if (totalThc > 0n) {
      thcAdd += totalThc;
    } else if (totalThc < 0n) {
      if (isDutiable) {
        thcDutiable += -totalThc;
      } else {
        thcNonDutiable += -totalThc;
      }
    }
  }

  const floweringMaterial = buildBigIntScheduleLine({
    schedule: 'FLOWERING_MATERIAL',
    opening: opening.floweringMassTenthGrams,
    additions: flowerAdd,
    dutiableRemovals: flowerDutiable,
    nonDutiableReductions: flowerNonDutiable,
    priorClosing: priorClosing?.floweringMassTenthGrams ?? null,
    reportedClosing: reportedClosing?.floweringMassTenthGrams ?? null,
    dutyRateCadMinorPerUnit: CRA_B300_FLOWERING_RATE_CAD_MINOR_PER_TENTH_GRAM,
  });

  const nonFloweringMaterial = buildBigIntScheduleLine({
    schedule: 'NON_FLOWERING_MATERIAL',
    opening: opening.nonFloweringMassTenthGrams,
    additions: nonFlowerAdd,
    dutiableRemovals: nonFlowerDutiable,
    nonDutiableReductions: nonFlowerNonDutiable,
    priorClosing: priorClosing?.nonFloweringMassTenthGrams ?? null,
    reportedClosing: reportedClosing?.nonFloweringMassTenthGrams ?? null,
    dutyRateCadMinorPerUnit:
      CRA_B300_NON_FLOWERING_RATE_CAD_MINOR_PER_TENTH_GRAM,
  });

  const vegetativePlants = buildVegetativePlantsLine({
    opening: opening.vegetativePlants,
    additions: vegAdd,
    dutiableRemovals: vegDutiable,
    nonDutiableReductions: vegNonDutiable,
    priorClosing: priorClosing?.vegetativePlants ?? null,
    reportedClosing: reportedClosing?.vegetativePlants ?? null,
  });

  const extractTotalThc = buildBigIntScheduleLine({
    schedule: 'EXTRACT_TOTAL_THC',
    opening: opening.extractTotalThcMg,
    additions: thcAdd,
    dutiableRemovals: thcDutiable,
    nonDutiableReductions: thcNonDutiable,
    priorClosing: priorClosing?.extractTotalThcMg ?? null,
    reportedClosing: reportedClosing?.extractTotalThcMg ?? null,
    dutyRateCadMinorPerUnit: CRA_B300_EXTRACT_THC_RATE_CAD_MINOR_PER_MG,
  });

  const allSchedules = [
    floweringMaterial,
    nonFloweringMaterial,
    vegetativePlants,
    extractTotalThc,
  ] as const;

  const driftSchedules: CraB300ScheduleKey[] = [];
  const unverifiedSchedules: CraB300ScheduleKey[] = [];

  for (const line of allSchedules) {
    if (
      line.verificationStatus === 'DRIFT_DETECTED' ||
      line.verificationStatus === 'NEGATIVE_CLOSING_BALANCE'
    ) {
      driftSchedules.push(line.schedule);
    } else if (line.verificationStatus === 'UNVERIFIED_BOOK_PROJECTION') {
      unverifiedSchedules.push(line.schedule);
    }
  }

  const blockingCodes: DomainRuleErrorCode[] = [];
  if (driftSchedules.length > 0) {
    blockingCodes.push('B300_OPENING_BALANCE_DRIFT');
  }
  if (unverifiedSchedules.length > 0) {
    blockingCodes.push('B300_OBSERVED_CLOSING_REQUIRED');
  }

  const floweringDutyCadMinor = floweringMaterial.federalExciseDutyCadMinor;
  const nonFloweringDutyCadMinor =
    nonFloweringMaterial.federalExciseDutyCadMinor;
  const extractThcDutyCadMinor = extractTotalThc.federalExciseDutyCadMinor;
  const totalFederalExciseDutyCadMinor =
    floweringDutyCadMinor + nonFloweringDutyCadMinor + extractThcDutyCadMinor;

  return {
    organizationId,
    reportingPeriod,
    continuityToleranceTenthGrams:
      STATUTORY_B300_CONTINUITY_TOLERANCE_TENTH_GRAMS,
    boundaryKind: 'STATUTORY_CRA_B300',
    schedules: {
      floweringMaterial,
      nonFloweringMaterial,
      vegetativePlants,
      extractTotalThc,
    },
    dutyBreakdownCadMinor: {
      floweringDutyCadMinor,
      nonFloweringDutyCadMinor,
      extractThcDutyCadMinor,
      totalFederalExciseDutyCadMinor,
    },
    excludedCultivationWasteEventCount: excludedCultivationWasteEventIds.length,
    excludedCultivationWasteEventIds,
    driftSchedules,
    unverifiedSchedules,
    zeroDriftVerified:
      driftSchedules.length === 0 && unverifiedSchedules.length === 0,
    blockingCodes,
  };
}

/**
 * Asserts zero-tolerance CRA Form B300 continuity across all 4 schedules and
 * verified observed closing balances.
 */
export function assertCraB300ZeroDrift(
  input: CraB300MonthlyReturnInput,
): CraB300MonthlyReturnResult {
  const result = projectCraB300MonthlyReturn(input);
  if (result.driftSchedules.length > 0) {
    throw new DomainRuleError(
      'B300_OPENING_BALANCE_DRIFT',
      `CRA Form B300 zero-tolerance continuity drift detected on schedules: ${result.driftSchedules.join(', ')}.`,
      {
        organizationId: result.organizationId,
        reportingPeriod: result.reportingPeriod,
        driftSchedules: result.driftSchedules,
      },
    );
  }
  if (result.unverifiedSchedules.length > 0) {
    throw new DomainRuleError(
      'B300_OBSERVED_CLOSING_REQUIRED',
      `CRA Form B300 verification requires observed reportedClosingBalances for schedules: ${result.unverifiedSchedules.join(', ')}.`,
      {
        organizationId: result.organizationId,
        reportingPeriod: result.reportingPeriod,
        unverifiedSchedules: result.unverifiedSchedules,
      },
    );
  }
  return result;
}
