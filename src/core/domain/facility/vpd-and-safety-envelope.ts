import type { FacilityAlertMetric } from '@prisma/client';
import { DomainRuleError } from '../domain-primitives';

export type FacilityTelemetryMetric = `${FacilityAlertMetric}`;

export const FACILITY_TELEMETRY_METRICS = [
  'TEMP_C',
  'RH_PCT',
  'LEAF_VPD_KPA',
  'CO2_PPM',
  'LEAK_DETECTED',
  'VWC_PCT',
] as const satisfies readonly FacilityTelemetryMetric[];

/**
 * Default LED canopy leaf-temperature offset: -2 deg F = -1.111... deg C = -1111 milli-degC.
 */
export const DEFAULT_LEAF_TEMP_OFFSET_MILLI_C = -1_111 as const;

export interface MetricBounds {
  readonly minMilli: number;
  readonly maxMilli: number;
  readonly unit: string;
}

/**
 * Physical sensor plausibility bounds (ingest sanity protection).
 * Wide enough to capture genuine environmental excursion incidents while rejecting corrupt payloads.
 */
export const PHYSICAL_PLAUSIBILITY_BOUNDS: Readonly<
  Record<FacilityTelemetryMetric, MetricBounds>
> = {
  TEMP_C: { minMilli: -50_000, maxMilli: 100_000, unit: 'milli-degC' },
  RH_PCT: { minMilli: 0, maxMilli: 100_000, unit: 'milli-%' },
  LEAF_VPD_KPA: { minMilli: 0, maxMilli: 15_000, unit: 'milli-kPa' },
  CO2_PPM: { minMilli: 0, maxMilli: 50_000_000, unit: 'milli-ppm' },
  LEAK_DETECTED: { minMilli: 0, maxMilli: 1_000, unit: 'milli-boolean' },
  VWC_PCT: { minMilli: 0, maxMilli: 100_000, unit: 'milli-%' },
};

/**
 * Hard operational safety clamps protecting cultivation crops and future Phase 2/3 actuation setpoints.
 */
export const OPERATIONAL_SAFETY_CLAMPS: Readonly<
  Record<FacilityTelemetryMetric, MetricBounds>
> = {
  TEMP_C: { minMilli: 10_000, maxMilli: 38_000, unit: 'milli-degC' },
  RH_PCT: { minMilli: 25_000, maxMilli: 85_000, unit: 'milli-%' },
  LEAF_VPD_KPA: { minMilli: 200, maxMilli: 2_500, unit: 'milli-kPa' },
  CO2_PPM: { minMilli: 350_000, maxMilli: 2_000_000, unit: 'milli-ppm' },
  LEAK_DETECTED: { minMilli: 0, maxMilli: 0, unit: 'milli-boolean' },
  VWC_PCT: { minMilli: 15_000, maxMilli: 85_000, unit: 'milli-%' },
};

export interface CalculateLeafVpdInput {
  readonly airTempMilliC: number;
  readonly relativeHumidityMilliPct: number;
  readonly leafTempOffsetMilliC?: number;
}

export interface LeafVpdCalculationResult {
  readonly leafVpdMilliKpa: number;
  readonly airVpdMilliKpa: number;
  readonly leafTempMilliC: number;
  readonly leafSvpMilliKpa: number;
  readonly airAvpMilliKpa: number;
  readonly condensationRisk: boolean;
}

export interface SetpointValidationResult {
  readonly valid: boolean;
  readonly clampedMilli: number;
  readonly minMilli: number;
  readonly maxMilli: number;
  readonly violationReason: string | null;
}

export interface RollupTelemetryBoundsInput {
  readonly periodStart: Date;
  readonly periodEnd: Date;
  readonly avgTempMilliC: number;
  readonly maxLightsOffRhMilliPct: number | null;
  readonly avgLeafVpdMilliKpa: number;
  readonly avgCo2Ppm: number | null;
  readonly excursionCount: number;
  readonly totalWhConsumed: number | null;
}

function assertTelemetrySafeInt(value: unknown, fieldName: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isSafeInteger(value)
  ) {
    throw new DomainRuleError(
      'INVALID_FACILITY_TELEMETRY_INPUT',
      `${fieldName} must be a finite safe integer in milli-units.`,
      { fieldName, value: String(value) },
    );
  }
  return value === 0 ? 0 : value;
}

function computeTetensSvpKpa(tempCelsius: number): number {
  return 0.61078 * Math.exp((17.27 * tempCelsius) / (tempCelsius + 237.3));
}

/**
 * Converts a Fahrenheit temperature delta (e.g., -2 deg F leaf offset) to integer milli-degC.
 */
export function fahrenheitDeltaToMilliC(deltaF: number): number {
  if (
    typeof deltaF !== 'number' ||
    !Number.isFinite(deltaF) ||
    deltaF < -50 ||
    deltaF > 50
  ) {
    throw new DomainRuleError(
      'INVALID_FACILITY_TELEMETRY_INPUT',
      'Fahrenheit delta must be a finite number between -50 and 50.',
      { deltaF },
    );
  }
  const rounded = Math.round((deltaF * 5 * 1000) / 9);
  return rounded === 0 ? 0 : rounded;
}

/**
 * Computes integer milli-kPa Leaf VPD using the Tetens/Magnus saturation vapor pressure curve
 * with a configurable leaf-temperature offset (defaulting to -2 deg F = -1111 milli-degC).
 */
export function calculateLeafVpdMilliKpa(
  input: CalculateLeafVpdInput,
): LeafVpdCalculationResult {
  const airTempMilliC = SafetyEnvelopeValidator.validateReading(
    'TEMP_C',
    input.airTempMilliC,
    'airTempMilliC',
  );
  const rhMilliPct = SafetyEnvelopeValidator.validateReading(
    'RH_PCT',
    input.relativeHumidityMilliPct,
    'relativeHumidityMilliPct',
  );
  const leafOffset =
    input.leafTempOffsetMilliC !== undefined
      ? assertTelemetrySafeInt(
          input.leafTempOffsetMilliC,
          'leafTempOffsetMilliC',
        )
      : DEFAULT_LEAF_TEMP_OFFSET_MILLI_C;

  if (leafOffset < -20_000 || leafOffset > 20_000) {
    throw new DomainRuleError(
      'INVALID_FACILITY_TELEMETRY_INPUT',
      'leafTempOffsetMilliC must be between -20000 and 20000 milli-degC.',
      { leafTempOffsetMilliC: leafOffset },
    );
  }

  const leafTempMilliC = airTempMilliC + leafOffset;
  if (leafTempMilliC < -50_000 || leafTempMilliC > 100_000) {
    throw new DomainRuleError(
      'INVALID_FACILITY_TELEMETRY_INPUT',
      'Effective leafTempMilliC exceeds physical sensor bounds.',
      { leafTempMilliC },
    );
  }

  const airSvpKpa = computeTetensSvpKpa(airTempMilliC / 1000);
  const leafSvpKpa = computeTetensSvpKpa(leafTempMilliC / 1000);
  const airAvpKpa = airSvpKpa * (rhMilliPct / 100_000);
  const rawLeafVpdKpa = leafSvpKpa - airAvpKpa;
  const condensationRisk = leafSvpKpa <= airAvpKpa;

  const normalizeZero = (n: number): number => (n === 0 ? 0 : n);

  return {
    leafVpdMilliKpa: normalizeZero(Math.max(0, Math.round(rawLeafVpdKpa * 1000))),
    airVpdMilliKpa: normalizeZero(
      Math.max(0, Math.round((airSvpKpa - airAvpKpa) * 1000)),
    ),
    leafTempMilliC: normalizeZero(leafTempMilliC),
    leafSvpMilliKpa: normalizeZero(Math.round(leafSvpKpa * 1000)),
    airAvpMilliKpa: normalizeZero(Math.round(airAvpKpa * 1000)),
    condensationRisk,
  };
}

function getMetricBounds(
  table: Readonly<Record<FacilityTelemetryMetric, MetricBounds>>,
  metric: FacilityTelemetryMetric,
): MetricBounds {
  if (!Object.hasOwn(table, metric)) {
    throw new DomainRuleError(
      'INVALID_FACILITY_TELEMETRY_INPUT',
      `Unsupported facility telemetry metric: ${String(metric)}.`,
      { metric },
    );
  }
  return table[metric];
}

/**
 * Pure domain validator enforcing sensor plausibility bounds on telemetry ingestion
 * and hard operational safety clamps on cultivation setpoints / control envelopes.
 */
export class SafetyEnvelopeValidator {
  public static validateReading(
    metric: FacilityTelemetryMetric,
    valueMilli: number,
    fieldName = 'valueMilli',
  ): number {
    const intVal = assertTelemetrySafeInt(valueMilli, fieldName);
    const bounds = getMetricBounds(PHYSICAL_PLAUSIBILITY_BOUNDS, metric);
    if (intVal < bounds.minMilli || intVal > bounds.maxMilli) {
      throw new DomainRuleError(
        'INVALID_FACILITY_TELEMETRY_INPUT',
        `${fieldName} (${intVal} ${bounds.unit}) for ${metric} is outside physical plausibility bounds [${bounds.minMilli}, ${bounds.maxMilli}].`,
        {
          metric,
          fieldName,
          valueMilli: intVal,
          minMilli: bounds.minMilli,
          maxMilli: bounds.maxMilli,
        },
      );
    }
    return intVal;
  }

  public static validateSetpoint(
    metric: FacilityTelemetryMetric,
    valueMilli: number,
    fieldName = 'targetValueMilli',
  ): SetpointValidationResult {
    const intVal = assertTelemetrySafeInt(valueMilli, fieldName);
    const bounds = getMetricBounds(OPERATIONAL_SAFETY_CLAMPS, metric);
    const clampedMilli = Math.min(
      bounds.maxMilli,
      Math.max(bounds.minMilli, intVal),
    );
    const normalizedClamped = clampedMilli === 0 ? 0 : clampedMilli;

    if (intVal < bounds.minMilli || intVal > bounds.maxMilli) {
      return {
        valid: false,
        clampedMilli: normalizedClamped,
        minMilli: bounds.minMilli,
        maxMilli: bounds.maxMilli,
        violationReason: `${fieldName} (${intVal} ${bounds.unit}) for ${metric} breaches safety clamp [${bounds.minMilli}, ${bounds.maxMilli}].`,
      };
    }

    return {
      valid: true,
      clampedMilli: normalizedClamped,
      minMilli: bounds.minMilli,
      maxMilli: bounds.maxMilli,
      violationReason: null,
    };
  }

  public static assertWithinSafetyEnvelope(
    metric: FacilityTelemetryMetric,
    valueMilli: number,
    fieldName = 'targetValueMilli',
  ): number {
    const result = SafetyEnvelopeValidator.validateSetpoint(
      metric,
      valueMilli,
      fieldName,
    );
    if (!result.valid) {
      throw new DomainRuleError(
        'FACILITY_SAFETY_ENVELOPE_VIOLATION',
        result.violationReason ??
          `${fieldName} breaches operational safety envelope for ${metric}.`,
        {
          metric,
          fieldName,
          valueMilli,
          minMilli: result.minMilli,
          maxMilli: result.maxMilli,
        },
      );
    }
    return result.clampedMilli;
  }

  public static clampToEnvelope(
    metric: FacilityTelemetryMetric,
    valueMilli: number,
    fieldName = 'targetValueMilli',
  ): number {
    return SafetyEnvelopeValidator.validateSetpoint(metric, valueMilli, fieldName)
      .clampedMilli;
  }

  public static validateAlertRuleBounds(
    metric: FacilityTelemetryMetric,
    minMilli: number | null,
    maxMilli: number | null,
  ): { readonly minMilli: number | null; readonly maxMilli: number | null } {
    if (minMilli === null && maxMilli === null) {
      throw new DomainRuleError(
        'INVALID_FACILITY_TELEMETRY_INPUT',
        'FacilityAlertRule requires at least one of minMilli or maxMilli.',
      );
    }
    const checkedMin =
      minMilli !== null
        ? SafetyEnvelopeValidator.validateReading(metric, minMilli, 'minMilli')
        : null;
    const checkedMax =
      maxMilli !== null
        ? SafetyEnvelopeValidator.validateReading(metric, maxMilli, 'maxMilli')
        : null;
    if (checkedMin !== null && checkedMax !== null && checkedMin > checkedMax) {
      throw new DomainRuleError(
        'INVALID_FACILITY_TELEMETRY_INPUT',
        'FacilityAlertRule minMilli cannot exceed maxMilli.',
        { metric, minMilli: checkedMin, maxMilli: checkedMax },
      );
    }
    return { minMilli: checkedMin, maxMilli: checkedMax };
  }

  public static validateRollupMetrics(input: RollupTelemetryBoundsInput): void {
    if (
      !(input.periodStart instanceof Date) ||
      Number.isNaN(input.periodStart.getTime()) ||
      !(input.periodEnd instanceof Date) ||
      Number.isNaN(input.periodEnd.getTime()) ||
      input.periodEnd.getTime() <= input.periodStart.getTime()
    ) {
      throw new DomainRuleError(
        'INVALID_FACILITY_TELEMETRY_INPUT',
        'Rollup periodEnd must be strictly after periodStart.',
      );
    }

    SafetyEnvelopeValidator.validateReading(
      'TEMP_C',
      input.avgTempMilliC,
      'avgTempMilliC',
    );
    if (input.maxLightsOffRhMilliPct !== null) {
      SafetyEnvelopeValidator.validateReading(
        'RH_PCT',
        input.maxLightsOffRhMilliPct,
        'maxLightsOffRhMilliPct',
      );
    }
    SafetyEnvelopeValidator.validateReading(
      'LEAF_VPD_KPA',
      input.avgLeafVpdMilliKpa,
      'avgLeafVpdMilliKpa',
    );

    if (input.avgCo2Ppm !== null) {
      const co2 = assertTelemetrySafeInt(input.avgCo2Ppm, 'avgCo2Ppm');
      if (co2 < 0 || co2 > 50_000) {
        throw new DomainRuleError(
          'INVALID_FACILITY_TELEMETRY_INPUT',
          'avgCo2Ppm must be between 0 and 50000 ppm.',
          { avgCo2Ppm: co2 },
        );
      }
    }

    const excursions = assertTelemetrySafeInt(
      input.excursionCount,
      'excursionCount',
    );
    if (excursions < 0 || excursions > 1_000_000) {
      throw new DomainRuleError(
        'INVALID_FACILITY_TELEMETRY_INPUT',
        'excursionCount must be between 0 and 1000000.',
        { excursionCount: excursions },
      );
    }

    if (input.totalWhConsumed !== null) {
      const wh = assertTelemetrySafeInt(
        input.totalWhConsumed,
        'totalWhConsumed',
      );
      if (wh < 0 || wh > 100_000_000) {
        throw new DomainRuleError(
          'INVALID_FACILITY_TELEMETRY_INPUT',
          'totalWhConsumed must be between 0 and 100000000 Wh.',
          { totalWhConsumed: wh },
        );
      }
    }
  }
}
