import { describe, expect, it } from 'vitest';
import { DomainRuleError } from '@/core/domain';
import {
  DEFAULT_LEAF_TEMP_OFFSET_MILLI_C,
  FACILITY_TELEMETRY_METRICS,
  OPERATIONAL_SAFETY_CLAMPS,
  PHYSICAL_PLAUSIBILITY_BOUNDS,
  SafetyEnvelopeValidator,
  calculateLeafVpdMilliKpa,
  fahrenheitDeltaToMilliC,
} from '@/core/domain/facility';
import { ReadOnlyNoOpAdapter } from '@/core/ports/telemetry-and-edge.port';

describe('Issue #27: Pure Domain Facility Leaf VPD & SafetyEnvelopeValidator (Offline)', () => {
  it('converts Fahrenheit leaf-offset deltas to integer milli-degC deterministically', () => {
    expect(DEFAULT_LEAF_TEMP_OFFSET_MILLI_C).toBe(-1_111);
    expect(fahrenheitDeltaToMilliC(-2)).toBe(-1_111);
    expect(fahrenheitDeltaToMilliC(0)).toBe(0);
    expect(fahrenheitDeltaToMilliC(1.8)).toBe(1_000);
    expect(() => fahrenheitDeltaToMilliC(Number.NaN)).toThrow(DomainRuleError);
    expect(() => fahrenheitDeltaToMilliC(99)).toThrow(DomainRuleError);
  });

  it('calculates integer milli-kPa Leaf VPD with default -2F offset and custom offsets', () => {
    // 25.000 C air, 60.000% RH, -1.111 C leaf offset -> leaf = 23.889 C
    const result = calculateLeafVpdMilliKpa({
      airTempMilliC: 25_000,
      relativeHumidityMilliPct: 60_000,
    });

    expect(result.leafTempMilliC).toBe(23_889);
    expect(Number.isSafeInteger(result.leafVpdMilliKpa)).toBe(true);
    expect(Number.isSafeInteger(result.airVpdMilliKpa)).toBe(true);
    expect(result.leafVpdMilliKpa).toBeGreaterThan(950);
    expect(result.leafVpdMilliKpa).toBeLessThan(1_150);
    expect(result.airVpdMilliKpa).toBeGreaterThan(result.leafVpdMilliKpa);
    expect(result.condensationRisk).toBe(false);

    // Zero offset: leaf VPD equals air VPD
    const zeroOffset = calculateLeafVpdMilliKpa({
      airTempMilliC: 25_000,
      relativeHumidityMilliPct: 60_000,
      leafTempOffsetMilliC: 0,
    });
    expect(zeroOffset.leafTempMilliC).toBe(25_000);
    expect(zeroOffset.leafVpdMilliKpa).toBe(zeroOffset.airVpdMilliKpa);

    // Dewpoint / condensation risk boundary: 100% RH with cooler leaf -> 0 kPa + condensationRisk = true
    const saturated = calculateLeafVpdMilliKpa({
      airTempMilliC: 22_000,
      relativeHumidityMilliPct: 100_000,
    });
    expect(saturated.leafVpdMilliKpa).toBe(0);
    expect(saturated.condensationRisk).toBe(true);
  });

  it('rejects floats, NaN, and out-of-range inputs in Leaf VPD calculator', () => {
    expect(() =>
      calculateLeafVpdMilliKpa({
        airTempMilliC: 25.5,
        relativeHumidityMilliPct: 60_000,
      }),
    ).toThrowError(
      expect.objectContaining({
        status: 422,
        code: 'INVALID_FACILITY_TELEMETRY_INPUT',
      }),
    );

    expect(() =>
      calculateLeafVpdMilliKpa({
        airTempMilliC: 25_000,
        relativeHumidityMilliPct: 105_000,
      }),
    ).toThrowError(
      expect.objectContaining({
        status: 422,
        code: 'INVALID_FACILITY_TELEMETRY_INPUT',
      }),
    );

    expect(() =>
      calculateLeafVpdMilliKpa({
        airTempMilliC: 25_000,
        relativeHumidityMilliPct: 60_000,
        leafTempOffsetMilliC: -1.5,
      }),
    ).toThrowError(
      expect.objectContaining({
        status: 422,
        code: 'INVALID_FACILITY_TELEMETRY_INPUT',
      }),
    );
  });

  it('validates sensor readings against physical plausibility bounds while rejecting corrupt telemetry', () => {
    for (const metric of FACILITY_TELEMETRY_METRICS) {
      const bounds = PHYSICAL_PLAUSIBILITY_BOUNDS[metric];
      expect(
        SafetyEnvelopeValidator.validateReading(metric, bounds.minMilli),
      ).toBe(bounds.minMilli);
      expect(
        SafetyEnvelopeValidator.validateReading(metric, bounds.maxMilli),
      ).toBe(bounds.maxMilli);

      expect(() =>
        SafetyEnvelopeValidator.validateReading(metric, bounds.minMilli - 1),
      ).toThrowError(
        expect.objectContaining({
          status: 422,
          code: 'INVALID_FACILITY_TELEMETRY_INPUT',
        }),
      );
      expect(() =>
        SafetyEnvelopeValidator.validateReading(metric, bounds.maxMilli + 1),
      ).toThrowError(
        expect.objectContaining({
          status: 422,
          code: 'INVALID_FACILITY_TELEMETRY_INPUT',
        }),
      );
      expect(() =>
        SafetyEnvelopeValidator.validateReading(metric, 12.34),
      ).toThrowError(
        expect.objectContaining({
          status: 422,
          code: 'INVALID_FACILITY_TELEMETRY_INPUT',
        }),
      );
    }

    // Genuine excursion alarm (e.g. 94% RH or 42C heat spike) is valid telemetry even though outside operational clamp
    expect(SafetyEnvelopeValidator.validateReading('RH_PCT', 94_000)).toBe(
      94_000,
    );
    expect(SafetyEnvelopeValidator.validateReading('TEMP_C', 42_000)).toBe(
      42_000,
    );
  });

  it('enforces hard operational safety clamps across all 6 metrics and ReadOnlyNoOpAdapter', async () => {
    for (const metric of FACILITY_TELEMETRY_METRICS) {
      const clamp = OPERATIONAL_SAFETY_CLAMPS[metric];
      expect(
        SafetyEnvelopeValidator.assertWithinSafetyEnvelope(
          metric,
          clamp.minMilli,
        ),
      ).toBe(clamp.minMilli);
      expect(
        SafetyEnvelopeValidator.assertWithinSafetyEnvelope(
          metric,
          clamp.maxMilli,
        ),
      ).toBe(clamp.maxMilli);
      expect(
        SafetyEnvelopeValidator.clampToEnvelope(metric, clamp.minMilli - 500),
      ).toBe(clamp.minMilli);
      expect(
        SafetyEnvelopeValidator.clampToEnvelope(metric, clamp.maxMilli + 500),
      ).toBe(clamp.maxMilli);

      expect(() =>
        SafetyEnvelopeValidator.assertWithinSafetyEnvelope(
          metric,
          clamp.maxMilli + 1,
        ),
      ).toThrowError(
        expect.objectContaining({
          status: 422,
          code: 'FACILITY_SAFETY_ENVELOPE_VIOLATION',
        }),
      );
    }

    // Alert rule bounds validation
    expect(
      SafetyEnvelopeValidator.validateAlertRuleBounds('RH_PCT', null, 65_000),
    ).toEqual({ minMilli: null, maxMilli: 65_000 });
    expect(() =>
      SafetyEnvelopeValidator.validateAlertRuleBounds('RH_PCT', null, null),
    ).toThrow(DomainRuleError);
    expect(() =>
      SafetyEnvelopeValidator.validateAlertRuleBounds('TEMP_C', 30_000, 20_000),
    ).toThrow(DomainRuleError);

    // Phase 1 IEdgeControlPort ReadOnlyNoOpAdapter validates setpoints without ever executing actuation
    const adapter = new ReadOnlyNoOpAdapter();
    expect(adapter.mode).toBe('READ_ONLY');

    const safeDecision = await adapter.requestSetpointAdjustment({
      organizationId: '10000000-0000-4000-8000-000000000002',
      storageLocationId: '40000000-0000-4000-8000-000000000009',
      deviceId: '55555555-5555-4555-8555-555555555555',
      metric: 'TEMP_C',
      targetValueMilli: 24_500,
      requestedByUserId: '20000000-0000-4000-8000-000000000001',
      reason: 'Phase 1 dry-run setpoint validation',
    });
    expect(safeDecision).toEqual({
      accepted: false,
      executed: false,
      mode: 'READ_ONLY',
      reasonCode: 'PHASE1_READ_ONLY_MODE',
      envelopeWithinBounds: true,
      validatedSetpointMilli: 24_500,
      clampBounds: { minMilli: 10_000, maxMilli: 38_000 },
    });

    const unsafeDecision = await adapter.requestSetpointAdjustment({
      organizationId: '10000000-0000-4000-8000-000000000002',
      storageLocationId: '40000000-0000-4000-8000-000000000009',
      deviceId: '55555555-5555-4555-8555-555555555555',
      metric: 'CO2_PPM',
      targetValueMilli: 5_000_000,
      requestedByUserId: '20000000-0000-4000-8000-000000000001',
      reason: 'Unsafe CO2 clamp test',
    });
    expect(unsafeDecision).toEqual({
      accepted: false,
      executed: false,
      mode: 'READ_ONLY',
      reasonCode: 'PHASE1_READ_ONLY_MODE',
      envelopeWithinBounds: false,
      validatedSetpointMilli: 2_000_000,
      clampBounds: { minMilli: 350_000, maxMilli: 2_000_000 },
    });
  });
});
