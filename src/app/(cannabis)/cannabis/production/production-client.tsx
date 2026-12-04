'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  CannabisLotStage,
  CannabisRunType,
  UserRole,
} from '@prisma/client';
import { QrScannerInput } from '@/app/components/QrScannerInput';
import type { CtlsReportingClass } from '@/core/domain/cannabis';
import type {
  MicroProcessingCapMeterSummary,
  ProductionLocationSummary,
  ProductionLotSummary,
  ProductionOverviewResult,
  ProductionRunSummary,
  ProductionStrainSummary,
} from '@/modules/cannabis-compliance/production-and-destruction/production-and-destruction.contracts';

export interface ProductionClientProps {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly actorUserId: string;
  readonly actorRole: UserRole;
  readonly aal: 'aal1' | 'aal2';
  readonly initialOverview?: ProductionOverviewResult;
}

const TOUCH_INPUT_STYLE: React.CSSProperties = {
  minHeight: '56px',
  minWidth: '56px',
  padding: '12px 14px',
  fontSize: '16px',
  fontWeight: 600,
  backgroundColor: '#FFFFFF',
  color: '#0F172A',
  border: '2px solid #0F172A',
  borderRadius: '8px',
  boxSizing: 'border-box',
  width: '100%',
};

const TOUCH_BUTTON_PRIMARY: React.CSSProperties = {
  minHeight: '56px',
  minWidth: '56px',
  padding: '12px 20px',
  fontSize: '16px',
  fontWeight: 800,
  backgroundColor: '#14532D',
  color: '#FFFFFF',
  border: '2px solid #052E16',
  borderRadius: '8px',
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '8px',
};

const TOUCH_BUTTON_SECONDARY: React.CSSProperties = {
  minHeight: '56px',
  minWidth: '56px',
  padding: '12px 18px',
  fontSize: '15px',
  fontWeight: 700,
  backgroundColor: '#0F172A',
  color: '#FFFFFF',
  border: '2px solid #0F172A',
  borderRadius: '8px',
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '8px',
};

const TOUCH_BUTTON_DANGER: React.CSSProperties = {
  ...TOUCH_BUTTON_SECONDARY,
  backgroundColor: '#991B1B',
  border: '2px solid #7F1D1D',
};

const RUN_TYPE_OPTIONS: readonly CannabisRunType[] = [
  'DRYING_CURING',
  'SOLVENTLESS_ICE_WATER_HASH',
  'ROSIN_PRESSING',
  'INFUSED_PREROLL_ASSEMBLY',
  'PACKAGING_LABELLING',
];

const HARVEST_STAGE_OPTIONS: readonly CannabisLotStage[] = [
  'FRESH_HARVEST',
  'DRIED_FLOWER',
  'TRIM_BIOMASS',
  'BUBBLE_HASH_INTERMEDIATE',
  'LIVE_ROSIN_EXTRACT',
  'CRUDE_EXTRACT',
  'DISTILLATE_OR_ISOLATE',
  'PACKAGED_RETAIL_UNIT',
];

const OUTPUT_STAGE_OPTIONS: readonly CannabisLotStage[] = [
  'DRIED_FLOWER',
  'TRIM_BIOMASS',
  'BUBBLE_HASH_INTERMEDIATE',
  'LIVE_ROSIN_EXTRACT',
  'CRUDE_EXTRACT',
  'DISTILLATE_OR_ISOLATE',
  'PACKAGED_RETAIL_UNIT',
  'FRESH_HARVEST',
];

const EXTRACT_CTLS_OPTIONS: readonly CtlsReportingClass[] = [
  'PURE_INTERMEDIATES',
  'EXTRACTS_INHALED',
  'EXTRACTS_INGESTED',
  'EXTRACTS_OTHER',
  'EDIBLES_SOLIDS',
  'EDIBLES_NON_SOLIDS',
  'TOPICALS',
];

function generateClientUuid(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-000000000001';
}

function parseSafeBigInt(raw: string): bigint {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return 0n;
  }
  return BigInt(trimmed);
}

function formatTenthGramsDisplay(val: bigint): string {
  const sign = val < 0n ? '-' : '';
  const abs = val < 0n ? -val : val;
  const wholeKg = abs / 10_000n;
  const fracKg = abs % 10_000n;
  return `${val.toString()} (0.1g) [${sign}${wholeKg.toString()}.${fracKg.toString().padStart(4, '0')} kg]`;
}

function extractApiErrorMessage(body: unknown, fallback: string): string {
  if (
    body &&
    typeof body === 'object' &&
    'error' in body &&
    body.error &&
    typeof body.error === 'object'
  ) {
    const err = body.error as { code?: unknown; message?: unknown };
    const code = typeof err.code === 'string' ? err.code : '';
    const msg = typeof err.message === 'string' ? err.message : fallback;
    return code ? `${code}: ${msg}` : msg;
  }
  return fallback;
}

function emptyCapMeter(organizationId: string): MicroProcessingCapMeterSummary {
  return {
    organizationId,
    calendarYear: new Date().getUTCFullYear(),
    timestampBasis: 'UTC_COMPLETED_AT',
    annualCapTenthGrams: '24000000',
    annualCapKg: '2400.0000',
    onSiteGrownTenthGrams: '0',
    externalSourcedTenthGrams: '0',
    totalDriedEquivTenthGrams: '0',
    totalDriedEquivKg: '0.0000',
    remainingCapTenthGrams: null,
    remainingCapKg: null,
    externalEntryCount: 0,
    s21_3ExemptionApplies: true,
    exceedsCap: false,
  };
}

export function ProductionClient({
  organizationId,
  organizationName,
  actorRole,
  aal,
  initialOverview,
}: ProductionClientProps): React.ReactElement {
  const [runs, setRuns] = useState<readonly ProductionRunSummary[]>(
    initialOverview?.runs ?? [],
  );
  const [lots, setLots] = useState<readonly ProductionLotSummary[]>(
    initialOverview?.lots ?? [],
  );
  const [strains, setStrains] = useState<readonly ProductionStrainSummary[]>(
    initialOverview?.strains ?? [],
  );
  const [locations, setLocations] = useState<
    readonly ProductionLocationSummary[]
  >(initialOverview?.locations ?? []);
  const [capMeter, setCapMeter] = useState<MicroProcessingCapMeterSummary>(
    initialOverview?.microProcessingCapStatus ?? emptyCapMeter(organizationId),
  );
  const [qapThresholdBps, setQapThresholdBps] = useState<number>(
    initialOverview?.qapVarianceThresholdBps ?? 200,
  );

  const [loading, setLoading] = useState(!initialOverview);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    readonly tone: 'SUCCESS' | 'ERROR' | 'WARNING';
    readonly message: string;
  } | null>(null);

  // Selected Run
  const [selectedRunId, setSelectedRunId] = useState<string>(
    initialOverview?.runs[0]?.id ?? '',
  );

  // Harvest Intake state
  const [harvestStrainId, setHarvestStrainId] = useState<string>(
    initialOverview?.strains[0]?.id ?? '',
  );
  const [harvestStage, setHarvestStage] =
    useState<CannabisLotStage>('FRESH_HARVEST');
  const [harvestLocationBarcode, setHarvestLocationBarcode] = useState<string>(
    initialOverview?.locations[0]?.fullQrBarcode ?? '',
  );
  const [harvestParentLotId, setHarvestParentLotId] = useState<string>('');
  const [harvestRoomPreset, setHarvestRoomPreset] = useState<
    'ROOM_124' | 'ROOM_115' | 'ROOM_C' | 'CUSTOM'
  >('ROOM_124');
  const [harvestCustomRoomCode, setHarvestCustomRoomCode] =
    useState<string>('');
  const [harvestedAt, setHarvestedAt] = useState<string>('');
  const [harvestNetMass, setHarvestNetMass] = useState<string>('100000');
  const [harvestFlowerMass, setHarvestFlowerMass] = useState<string>('');
  const [harvestNonFlowerMass, setHarvestNonFlowerMass] = useState<string>('');
  const [harvestIsGrownOnSite, setHarvestIsGrownOnSite] =
    useState<boolean>(true);

  // Create Run state
  const [newRunType, setNewRunType] =
    useState<CannabisRunType>('DRYING_CURING');
  const [newRunStartedAt, setNewRunStartedAt] = useState<string>('');

  // Input Staging state
  const [inputLotId, setInputLotId] = useState<string>(
    initialOverview?.lots[0]?.id ?? '',
  );
  const [inputConsumedMass, setInputConsumedMass] = useState<string>('100000');
  const [inputConsumedThc, setInputConsumedThc] = useState<string>('');
  const [inputConsumedUnits, setInputConsumedUnits] = useState<string>('');

  // Output Staging state
  const [outputStrainId, setOutputStrainId] = useState<string>(
    initialOverview?.strains[0]?.id ?? '',
  );
  const [outputStage, setOutputStage] =
    useState<CannabisLotStage>('DRIED_FLOWER');
  const [outputLocationBarcode, setOutputLocationBarcode] = useState<string>(
    initialOverview?.locations[0]?.fullQrBarcode ?? '',
  );
  const [outputRoomCode, setOutputRoomCode] = useState<string>('');
  const [outputYieldedMass, setOutputYieldedMass] = useState<string>('18000');
  const [outputYieldedUnits, setOutputYieldedUnits] = useState<string>('0');
  const [outputYieldedThc, setOutputYieldedThc] = useState<string>('');
  const [outputCtlsOverrides, setOutputCtlsOverrides] = useState<
    Record<string, CtlsReportingClass | ''>
  >({});

  // Finalization / Variance / Void state
  const [processLossMass, setProcessLossMass] = useState<string>('76000');
  const [destroyedByproductMass, setDestroyedByproductMass] =
    useState<string>('1000');
  const [unaccountedVarianceMass, setUnaccountedVarianceMass] =
    useState<string>('0');
  const [placeOutputsOnHold, setPlaceOutputsOnHold] = useState<boolean>(false);
  const [qapVarianceReasonNote, setQapVarianceReasonNote] =
    useState<string>('');
  const [voidReason, setVoidReason] = useState<string>('');

  // Compensating Correction state (QAP / CFO aal2)
  const [correctionMode, setCorrectionMode] = useState<
    'CANONICAL_EVENT_REVERSAL' | 'REVERSAL_PRODUCTION_RUN'
  >('CANONICAL_EVENT_REVERSAL');
  const [targetCanonicalEventId, setTargetCanonicalEventId] =
    useState<string>('');
  const [targetReversalRunId, setTargetReversalRunId] = useState<string>('');
  const [correctionReasonNote, setCorrectionReasonNote] = useState<string>('');

  const canQapSignOffOrReverse =
    (actorRole === 'CANNABIS_QAP_COMPLIANCE' || actorRole === 'ARCHITECT_CFO') &&
    aal === 'aal2';

  const refreshOverview = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch('/api/cannabis/production', {
        method: 'GET',
        cache: 'no-store',
      });
      const json = (await response.json()) as ProductionOverviewResult;
      if (!response.ok) {
        setFeedback({
          tone: 'ERROR',
          message: extractApiErrorMessage(
            json,
            'Failed to load cannabis production overview.',
          ),
        });
        return;
      }
      setRuns(json.runs);
      setLots(json.lots);
      setStrains(json.strains);
      setLocations(json.locations);
      setCapMeter(json.microProcessingCapStatus);
      setQapThresholdBps(json.qapVarianceThresholdBps);

      setSelectedRunId((prev) => prev || json.runs[0]?.id || '');
      setHarvestStrainId((prev) => prev || json.strains[0]?.id || '');
      setOutputStrainId((prev) => prev || json.strains[0]?.id || '');
      setHarvestLocationBarcode(
        (prev) => prev || json.locations[0]?.fullQrBarcode || '',
      );
      setOutputLocationBarcode(
        (prev) => prev || json.locations[0]?.fullQrBarcode || '',
      );
      setInputLotId((prev) => prev || json.lots[0]?.id || '');
    } catch {
      setFeedback({
        tone: 'ERROR',
        message: 'Network error loading cannabis production overview.',
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!initialOverview) {
      void refreshOverview();
    }
  }, [initialOverview, refreshOverview]);

  const selectedRun = useMemo(
    () => runs.find((r) => r.id === selectedRunId) ?? runs[0] ?? null,
    [runs, selectedRunId],
  );

  const liveBalanceSummary = useMemo(() => {
    const inputSum = selectedRun
      ? BigInt(selectedRun.totalInputMassTenthGrams)
      : 0n;
    const outputSum = selectedRun
      ? BigInt(selectedRun.totalOutputMassTenthGrams)
      : 0n;
    const pLoss = parseSafeBigInt(processLossMass);
    const dByproduct = parseSafeBigInt(destroyedByproductMass);
    const uVar = parseSafeBigInt(unaccountedVarianceMass);
    const rhs = outputSum + pLoss + dByproduct + uVar;
    const balanced = inputSum > 0n && inputSum === rhs;
    const absVar = uVar < 0n ? -uVar : uVar;
    const exceedsThreshold =
      inputSum > 0n && absVar * 10_000n > inputSum * BigInt(qapThresholdBps);
    const variancePctDisplay =
      inputSum > 0n
        ? ((Number(absVar * 10_000n) / Number(inputSum)) / 100).toFixed(3)
        : '0.000';

    return {
      inputSum,
      outputSum,
      pLoss,
      dByproduct,
      uVar,
      rhs,
      balanced,
      exceedsThreshold,
      variancePctDisplay,
    };
  }, [
    destroyedByproductMass,
    processLossMass,
    qapThresholdBps,
    selectedRun,
    unaccountedVarianceMass,
  ]);

  const sendApiMutation = useCallback(
    async (
      method: 'POST' | 'PATCH',
      payload: Record<string, unknown>,
      successMsg: string,
    ) => {
      setBusy(true);
      setFeedback(null);
      try {
        const key = generateClientUuid();
        const response = await fetch('/api/cannabis/production', {
          method,
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': key,
          },
          body: JSON.stringify({
            ...payload,
            idempotencyKey: key,
          }),
        });
        const json = await response.json();
        if (!response.ok) {
          setFeedback({
            tone: 'ERROR',
            message: extractApiErrorMessage(json, 'Production operation failed.'),
          });
          return null;
        }
        setFeedback({ tone: 'SUCCESS', message: successMsg });
        await refreshOverview();
        return json;
      } catch {
        setFeedback({
          tone: 'ERROR',
          message: 'Network error executing cannabis production command.',
        });
        return null;
      } finally {
        setBusy(false);
      }
    },
    [refreshOverview],
  );

  const effectiveHarvestRoomCode =
    harvestRoomPreset === 'CUSTOM'
      ? harvestCustomRoomCode.trim()
      : harvestRoomPreset;

  const handleScanHarvestBarcode = useCallback(
    (payload: { readonly code: string }) => {
      const normalized = payload.code.trim().toUpperCase();
      const matchedLoc = locations.find(
        (loc) => loc.fullQrBarcode.toUpperCase() === normalized,
      );
      if (matchedLoc) {
        setHarvestLocationBarcode(matchedLoc.fullQrBarcode);
        setFeedback({
          tone: 'SUCCESS',
          message: `Selected harvest destination location ${matchedLoc.fullQrBarcode}.`,
        });
        return;
      }

      const matchedLot = lots.find(
        (l) => l.lotBarcode.toUpperCase() === normalized,
      );
      if (matchedLot) {
        setHarvestParentLotId(matchedLot.id);
        if (
          matchedLot.roomCode === 'ROOM_124' ||
          matchedLot.roomCode === 'ROOM_115' ||
          matchedLot.roomCode === 'ROOM_C'
        ) {
          setHarvestRoomPreset(matchedLot.roomCode);
        } else if (matchedLot.roomCode) {
          setHarvestRoomPreset('CUSTOM');
          setHarvestCustomRoomCode(matchedLot.roomCode);
        }
        setFeedback({
          tone: 'SUCCESS',
          message: `Selected parent harvest lot ${matchedLot.lotBarcode}.`,
        });
        return;
      }

      setFeedback({
        tone: 'WARNING',
        message: `Scanned location or parent lot "${normalized}" not found.`,
      });
    },
    [locations, lots],
  );

  const handleHarvestIntake = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      await sendApiMutation(
        'POST',
        {
          action: 'record-harvest-intake',
          strainId: harvestStrainId,
          ...(harvestParentLotId ? { parentLotId: harvestParentLotId } : {}),
          lotStage: harvestStage,
          locationBarcode: harvestLocationBarcode,
          roomCode: effectiveHarvestRoomCode || undefined,
          harvestedAt: harvestedAt.trim() || undefined,
          netMassTenthGrams: harvestNetMass.trim(),
          ...(harvestFlowerMass.trim()
            ? { flowerMassTenthGrams: harvestFlowerMass.trim() }
            : {}),
          ...(harvestNonFlowerMass.trim()
            ? { nonFlowerMassTenthGrams: harvestNonFlowerMass.trim() }
            : {}),
          isGrownOnSite: harvestIsGrownOnSite,
        },
        'Harvest/opening lot intake recorded.',
      );
    },
    [
      effectiveHarvestRoomCode,
      harvestFlowerMass,
      harvestIsGrownOnSite,
      harvestLocationBarcode,
      harvestNetMass,
      harvestNonFlowerMass,
      harvestParentLotId,
      harvestStage,
      harvestStrainId,
      harvestedAt,
      sendApiMutation,
    ],
  );

  const handleCreateRun = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const res = (await sendApiMutation(
        'POST',
        {
          action: 'create-run',
          runType: newRunType,
          startedAt: newRunStartedAt.trim() || undefined,
        },
        'Production run created in DRAFT.',
      )) as { run?: ProductionRunSummary } | null;
      if (res?.run?.id) {
        setSelectedRunId(res.run.id);
      }
    },
    [newRunStartedAt, newRunType, sendApiMutation],
  );

  const handleScanInputBarcode = useCallback(
    (payload: { readonly code: string }) => {
      const normalized = payload.code.trim().toUpperCase();
      const matched = lots.find(
        (l) => l.lotBarcode.toUpperCase() === normalized,
      );
      if (!matched) {
        setFeedback({
          tone: 'WARNING',
          message: `Scanned lot "${normalized}" not found in active inventory.`,
        });
        return;
      }
      setInputLotId(matched.id);
      setFeedback({
        tone: 'SUCCESS',
        message: `Selected input lot ${matched.lotBarcode} (${matched.netMassTenthGrams} tenth-grams).`,
      });
    },
    [lots],
  );

  const handleAddInput = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!selectedRun) return;
      await sendApiMutation(
        'PATCH',
        {
          action: 'upsert-input',
          productionRunId: selectedRun.id,
          sourceLotId: inputLotId,
          consumedMassTenthGrams: inputConsumedMass.trim(),
          ...(inputConsumedThc.trim()
            ? { consumedTotalThcMg: inputConsumedThc.trim() }
            : {}),
          ...(inputConsumedUnits.trim()
            ? {
                consumedDiscreteUnits: Number.parseInt(
                  inputConsumedUnits.trim(),
                  10,
                ),
              }
            : {}),
        },
        'Input lot staged onto production run.',
      );
    },
    [
      inputConsumedMass,
      inputConsumedThc,
      inputConsumedUnits,
      inputLotId,
      selectedRun,
      sendApiMutation,
    ],
  );

  const handleAddOutput = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!selectedRun) return;
      await sendApiMutation(
        'PATCH',
        {
          action: 'upsert-output',
          productionRunId: selectedRun.id,
          newOutputLot: {
            strainId: outputStrainId,
            lotStage: outputStage,
            locationBarcode: outputLocationBarcode,
            ...(outputRoomCode.trim()
              ? { roomCode: outputRoomCode.trim() }
              : {}),
          },
          yieldedMassTenthGrams: outputYieldedMass.trim(),
          yieldedDiscreteUnits:
            Number.parseInt(outputYieldedUnits.trim() || '0', 10) || 0,
          ...(outputYieldedThc.trim()
            ? { yieldedTotalThcMg: outputYieldedThc.trim() }
            : {}),
        },
        'Output lot staged onto production run.',
      );
    },
    [
      outputLocationBarcode,
      outputRoomCode,
      outputStage,
      outputStrainId,
      outputYieldedMass,
      outputYieldedThc,
      outputYieldedUnits,
      selectedRun,
      sendApiMutation,
    ],
  );

  const handleFinalizeRun = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!selectedRun) return;
      const filteredCtls: Record<string, CtlsReportingClass> = {};
      for (const [lotId, val] of Object.entries(outputCtlsOverrides)) {
        if (val) {
          filteredCtls[lotId] = val;
        }
      }
      await sendApiMutation(
        'PATCH',
        {
          action: 'finalize-run',
          productionRunId: selectedRun.id,
          processLossMassTenthGrams: processLossMass.trim(),
          destroyedByproductMassTenthGrams: destroyedByproductMass.trim(),
          unaccountedVarianceTenthGrams: unaccountedVarianceMass.trim(),
          declaredTotalInputMassTenthGrams:
            selectedRun.totalInputMassTenthGrams,
          declaredTotalOutputMassTenthGrams:
            selectedRun.totalOutputMassTenthGrams,
          placeOutputsOnComplianceHold: placeOutputsOnHold,
          ...(qapVarianceReasonNote.trim()
            ? { qapVarianceReasonNote: qapVarianceReasonNote.trim() }
            : {}),
          ...(Object.keys(filteredCtls).length > 0
            ? { outputCtlsCategories: filteredCtls }
            : {}),
        },
        `ProductionRun ${selectedRun.runNumber} finalized.`,
      );
    },
    [
      destroyedByproductMass,
      outputCtlsOverrides,
      placeOutputsOnHold,
      processLossMass,
      qapVarianceReasonNote,
      selectedRun,
      sendApiMutation,
      unaccountedVarianceMass,
    ],
  );

  const handleVoidRun = useCallback(async () => {
    if (!selectedRun) return;
    await sendApiMutation(
      'PATCH',
      {
        action: 'void-run',
        productionRunId: selectedRun.id,
        voidReason: voidReason.trim(),
      },
      `ProductionRun ${selectedRun.runNumber} voided.`,
    );
  }, [selectedRun, sendApiMutation, voidReason]);

  const handleCompensatingCorrection = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (correctionMode === 'CANONICAL_EVENT_REVERSAL') {
        await sendApiMutation(
          'POST',
          {
            action: 'record-compensating-correction',
            mode: 'CANONICAL_EVENT_REVERSAL',
            reversesCanonicalEventId: targetCanonicalEventId.trim(),
            reasonNote: correctionReasonNote.trim(),
          },
          'Compensating CanonicalInventoryEvent recorded.',
        );
      } else {
        await sendApiMutation(
          'POST',
          {
            action: 'record-compensating-correction',
            mode: 'REVERSAL_PRODUCTION_RUN',
            reversesProductionRunId: targetReversalRunId.trim(),
            reasonNote: correctionReasonNote.trim(),
          },
          'Compensating reversal ProductionRun created.',
        );
      }
    },
    [
      correctionMode,
      correctionReasonNote,
      sendApiMutation,
      targetCanonicalEventId,
      targetReversalRunId,
    ],
  );

  return (
    <main
      data-testid="cannabis-production-root"
      style={{
        maxWidth: '1120px',
        margin: '0 auto',
        padding: '20px 16px 48px',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        color: '#0F172A',
      }}
    >
      <header
        style={{
          padding: '18px 20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #0F172A',
          borderRadius: '12px',
          marginBottom: '18px',
        }}
      >
        <p
          style={{
            margin: '0 0 4px',
            fontSize: '13px',
            fontWeight: 800,
            textTransform: 'uppercase',
            color: '#14532D',
          }}
        >
          FR-CAN-02 · {organizationName} · Role: {actorRole} ({aal})
        </p>
        <h1 style={{ margin: 0, fontSize: '24px', fontWeight: 800 }}>
          M:N Cannabis Production Runs &amp; Tenth-Gram Ledger
        </h1>
      </header>

      {/* Micro-Processing 2,400 kg/yr Cap & s. 21(3) Meter */}
      <section
        aria-label="2,400 kg Micro-Processing Annual Cap Meter"
        data-testid="micro-cap-meter"
        style={{
          padding: '18px 20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #0F172A',
          borderRadius: '12px',
          marginBottom: '18px',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '12px',
          }}
        >
          <h2 style={{ margin: 0, fontSize: '18px', fontWeight: 800 }}>
            Micro-Processing Annual Cap ({capMeter.calendarYear} UTC ·{' '}
            {capMeter.annualCapKg} kg)
          </h2>
          <span
            data-testid="s21-3-exemption-badge"
            style={{
              padding: '6px 12px',
              borderRadius: '999px',
              border: '2px solid',
              fontSize: '13px',
              fontWeight: 800,
              backgroundColor: capMeter.s21_3ExemptionApplies
                ? '#F0FDF4'
                : '#FEFCE8',
              borderColor: capMeter.s21_3ExemptionApplies
                ? '#166534'
                : '#A16207',
              color: capMeter.s21_3ExemptionApplies ? '#14532D' : '#713F12',
            }}
          >
            {capMeter.s21_3ExemptionApplies
              ? 's. 21(3) 100% On-Site Exemption ACTIVE'
              : `External Sourced (${capMeter.externalEntryCount} input lot(s)) — Cap Enforced`}
          </span>
        </div>
        <p style={{ margin: '10px 0 0', fontWeight: 700, fontSize: '15px' }}>
          Dried-Equiv Total: {capMeter.totalDriedEquivKg} kg (
          {capMeter.totalDriedEquivTenthGrams} tenth-grams) · Remaining Cap:{' '}
          {capMeter.remainingCapKg !== null
            ? `${capMeter.remainingCapKg} kg`
            : 'Unlimited (s. 21(3))'}
        </p>
      </section>

      {feedback && (
        <div
          role={feedback.tone === 'ERROR' ? 'alert' : 'status'}
          data-testid="production-feedback"
          style={{
            padding: '14px 16px',
            marginBottom: '18px',
            borderRadius: '10px',
            border: '2px solid',
            fontWeight: 700,
            backgroundColor:
              feedback.tone === 'ERROR'
                ? '#FEF2F2'
                : feedback.tone === 'WARNING'
                  ? '#FEFCE8'
                  : '#F0FDF4',
            borderColor:
              feedback.tone === 'ERROR'
                ? '#991B1B'
                : feedback.tone === 'WARNING'
                  ? '#A16207'
                  : '#166534',
            color:
              feedback.tone === 'ERROR'
                ? '#7F1D1D'
                : feedback.tone === 'WARNING'
                  ? '#713F12'
                  : '#14532D',
          }}
        >
          {feedback.message}
        </div>
      )}

      {/* Harvest / Opening Lot Intake */}
      <section
        aria-label="Harvest and Opening Lot Intake"
        data-testid="harvest-intake-section"
        style={{
          padding: '20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #0F172A',
          borderRadius: '12px',
          marginBottom: '18px',
        }}
      >
        <h2 style={{ marginTop: 0, fontSize: '18px', fontWeight: 800 }}>
          Harvest &amp; Opening Lot Intake
        </h2>
        <div
          data-testid="harvest-qr-scanner"
          style={{ marginBottom: '12px' }}
        >
          <QrScannerInput
            label="Scan Harvest Destination or Parent Lot QR"
            placeholder="BROCK-CURE-R1-S1-B1 or MOM-VEG001"
            disabled={busy || loading}
            onScan={handleScanHarvestBarcode}
          />
        </div>
        <form
          onSubmit={handleHarvestIntake}
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '12px',
          }}
        >
          <label style={{ fontWeight: 700 }}>
            Strain
            <select
              value={harvestStrainId}
              onChange={(e) => setHarvestStrainId(e.target.value)}
              style={TOUCH_INPUT_STYLE}
            >
              {strains.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label style={{ fontWeight: 700 }}>
            Lot Stage
            <select
              value={harvestStage}
              onChange={(e) =>
                setHarvestStage(e.target.value as CannabisLotStage)
              }
              style={TOUCH_INPUT_STYLE}
            >
              {HARVEST_STAGE_OPTIONS.map((st) => (
                <option key={st} value={st}>
                  {st}
                </option>
              ))}
            </select>
          </label>
          <label style={{ fontWeight: 700 }}>
            Destination Location
            <select
              value={harvestLocationBarcode}
              onChange={(e) => setHarvestLocationBarcode(e.target.value)}
              style={TOUCH_INPUT_STYLE}
            >
              {locations.map((loc) => (
                <option key={loc.id} value={loc.fullQrBarcode}>
                  {loc.fullQrBarcode}
                </option>
              ))}
            </select>
          </label>
          <label style={{ fontWeight: 700 }}>
            Grow Room Code
            <select
              data-testid="harvest-room-code-input"
              value={harvestRoomPreset}
              onChange={(e) =>
                setHarvestRoomPreset(
                  e.target.value as
                    | 'ROOM_124'
                    | 'ROOM_115'
                    | 'ROOM_C'
                    | 'CUSTOM',
                )
              }
              style={TOUCH_INPUT_STYLE}
            >
              <option value="ROOM_124">ROOM_124</option>
              <option value="ROOM_115">ROOM_115</option>
              <option value="ROOM_C">ROOM_C</option>
              <option value="CUSTOM">CUSTOM</option>
            </select>
          </label>
          {harvestRoomPreset === 'CUSTOM' && (
            <label style={{ fontWeight: 700 }}>
              Custom Grow Room Code
              <input
                type="text"
                data-testid="harvest-room-code-custom-input"
                value={harvestCustomRoomCode}
                onChange={(e) => setHarvestCustomRoomCode(e.target.value)}
                placeholder="ROOM_CUSTOM"
                style={TOUCH_INPUT_STYLE}
              />
            </label>
          )}
          <label style={{ fontWeight: 700 }}>
            Chop / Harvest Timestamp (ISO-8601)
            <input
              type="text"
              data-testid="harvest-timestamp-input"
              value={harvestedAt}
              onChange={(e) => setHarvestedAt(e.target.value)}
              placeholder="2027-10-30T14:00:00Z"
              style={TOUCH_INPUT_STYLE}
            />
          </label>
          <label style={{ fontWeight: 700 }}>
            Net Mass (tenth-grams, 0.1g)
            <input
              type="text"
              value={harvestNetMass}
              onChange={(e) => setHarvestNetMass(e.target.value)}
              style={TOUCH_INPUT_STYLE}
            />
          </label>
          <label style={{ fontWeight: 700 }}>
            Flower Mass (0.1g, optional)
            <input
              type="text"
              value={harvestFlowerMass}
              onChange={(e) => setHarvestFlowerMass(e.target.value)}
              style={TOUCH_INPUT_STYLE}
            />
          </label>
          <label style={{ fontWeight: 700 }}>
            Non-Flower Trim Mass (0.1g, optional)
            <input
              type="text"
              value={harvestNonFlowerMass}
              onChange={(e) => setHarvestNonFlowerMass(e.target.value)}
              style={TOUCH_INPUT_STYLE}
            />
          </label>
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              fontWeight: 700,
              minHeight: '56px',
            }}
          >
            <input
              type="checkbox"
              checked={harvestIsGrownOnSite}
              onChange={(e) => setHarvestIsGrownOnSite(e.target.checked)}
              style={{ width: '24px', height: '24px' }}
            />
            Grown On-Site (s. 21(3))
          </label>
          <div style={{ display: 'flex', alignItems: 'flex-end' }}>
            <button
              type="submit"
              data-testid="harvest-intake-submit"
              disabled={busy || loading || !harvestStrainId}
              style={TOUCH_BUTTON_PRIMARY}
            >
              Record Harvest Intake
            </button>
          </div>
        </form>
      </section>

      {/* Create New Production Run */}
      <section
        aria-label="Create Production Run"
        style={{
          padding: '20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #0F172A',
          borderRadius: '12px',
          marginBottom: '18px',
        }}
      >
        <h2 style={{ marginTop: 0, fontSize: '18px', fontWeight: 800 }}>
          Create M:N Production Run (DRAFT)
        </h2>
        <form
          onSubmit={handleCreateRun}
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '12px',
          }}
        >
          <label style={{ fontWeight: 700 }}>
            Run Type
            <select
              value={newRunType}
              onChange={(e) => setNewRunType(e.target.value as CannabisRunType)}
              style={TOUCH_INPUT_STYLE}
            >
              {RUN_TYPE_OPTIONS.map((rt) => (
                <option key={rt} value={rt}>
                  {rt}
                </option>
              ))}
            </select>
          </label>
          <label style={{ fontWeight: 700 }}>
            Explicit Chop / Start Timestamp (ISO-8601)
            <input
              type="text"
              data-testid="create-run-started-at"
              value={newRunStartedAt}
              onChange={(e) => setNewRunStartedAt(e.target.value)}
              placeholder="2027-10-30T14:00:00Z"
              style={TOUCH_INPUT_STYLE}
            />
          </label>
          <div style={{ display: 'flex', alignItems: 'flex-end' }}>
            <button
              type="submit"
              data-testid="create-run-submit"
              disabled={busy || loading}
              style={TOUCH_BUTTON_PRIMARY}
            >
              Create DRAFT Run
            </button>
          </div>
        </form>
      </section>

      {/* Production Run Selector & Active Run Workbench */}
      <section
        aria-label="Production Run Workbench"
        style={{
          padding: '20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #0F172A',
          borderRadius: '12px',
          marginBottom: '18px',
        }}
      >
        <h2 style={{ marginTop: 0, fontSize: '18px', fontWeight: 800 }}>
          Production Runs ({runs.length})
        </h2>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '10px',
            marginBottom: '16px',
          }}
        >
          {runs.map((run) => {
            const active = selectedRun?.id === run.id;
            return (
              <button
                key={run.id}
                type="button"
                data-testid={`run-card-${run.runNumber}`}
                onClick={() => setSelectedRunId(run.id)}
                style={{
                  minHeight: '56px',
                  minWidth: '56px',
                  padding: '10px 14px',
                  borderRadius: '8px',
                  border: active ? '3px solid #14532D' : '2px solid #334155',
                  backgroundColor: active ? '#14532D' : '#F8FAFC',
                  color: active ? '#FFFFFF' : '#0F172A',
                  fontWeight: 800,
                  cursor: 'pointer',
                }}
              >
                {run.runNumber} · {run.runType} [{run.status}]
              </button>
            );
          })}
        </div>

        {selectedRun && (
          <div data-testid="active-run-panel">
            <div
              style={{
                padding: '14px',
                backgroundColor: '#F8FAFC',
                border: '2px solid #334155',
                borderRadius: '10px',
                marginBottom: '16px',
              }}
            >
              <p style={{ margin: '0 0 6px', fontWeight: 800 }}>
                {selectedRun.runNumber} · Status: {selectedRun.status} · Origin
                Room: {selectedRun.derivedOriginRoomCode ?? 'UNASSIGNED'}
              </p>
              <p style={{ margin: '0 0 6px', fontSize: '14px', fontWeight: 600 }}>
                Started: {selectedRun.startedAt}
                {selectedRun.completedAt
                  ? ` · Completed: ${selectedRun.completedAt}`
                  : ''}
              </p>
              {selectedRun.reversesProductionRunId && (
                <p
                  data-testid="reversal-run-banner"
                  style={{ margin: 0, fontWeight: 700, color: '#7F1D1D' }}
                >
                  Reversal of Run {selectedRun.reversesProductionRunId}:{' '}
                  {selectedRun.reversalReasonNote ?? 'No reason note'}
                </p>
              )}

              {selectedRun.status === 'DRAFT' && (
                <div style={{ marginTop: '12px' }}>
                  <button
                    type="button"
                    data-testid="start-run-btn"
                    disabled={busy}
                    onClick={() =>
                      void sendApiMutation(
                        'PATCH',
                        {
                          action: 'start-run',
                          productionRunId: selectedRun.id,
                        },
                        `Started ${selectedRun.runNumber}.`,
                      )
                    }
                    style={TOUCH_BUTTON_PRIMARY}
                  >
                    Start Production Run (IN_PROGRESS)
                  </button>
                </div>
              )}
            </div>

            {(selectedRun.status === 'DRAFT' ||
              selectedRun.status === 'IN_PROGRESS') && (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
                  gap: '16px',
                  marginBottom: '18px',
                }}
              >
                {/* Add Input Card */}
                <div
                  style={{
                    padding: '16px',
                    border: '2px solid #334155',
                    borderRadius: '10px',
                  }}
                >
                  <h3 style={{ marginTop: 0, fontWeight: 800 }}>
                    Stage Source Input Lot
                  </h3>
                  <div style={{ marginBottom: '10px' }}>
                    <QrScannerInput
                      label="Scan Input Lot QR"
                      placeholder="LOT-2026-XXXXXXXX"
                      disabled={busy}
                      onScan={handleScanInputBarcode}
                    />
                  </div>
                  <form onSubmit={handleAddInput}>
                  <label style={{ display: 'block', fontWeight: 700, marginBottom: '10px' }}>
                    Source Lot
                    <select
                      value={inputLotId}
                      onChange={(e) => setInputLotId(e.target.value)}
                      style={TOUCH_INPUT_STYLE}
                    >
                      {lots.map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.lotBarcode} ({l.lotStage}, {l.netMassTenthGrams}{' '}
                          0.1g, {l.roomCode ?? 'NO_ROOM'})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ display: 'block', fontWeight: 700, marginBottom: '10px' }}>
                    Consumed Mass (tenth-grams, 0.1g)
                    <input
                      type="text"
                      value={inputConsumedMass}
                      onChange={(e) => setInputConsumedMass(e.target.value)}
                      style={TOUCH_INPUT_STYLE}
                    />
                  </label>
                  <label style={{ display: 'block', fontWeight: 700, marginBottom: '10px' }}>
                    Consumed Total THC (mg, extract partial only)
                    <input
                      type="text"
                      value={inputConsumedThc}
                      onChange={(e) => setInputConsumedThc(e.target.value)}
                      style={TOUCH_INPUT_STYLE}
                    />
                  </label>
                  <label style={{ display: 'block', fontWeight: 700, marginBottom: '10px' }}>
                    Consumed Discrete Units (packaged only)
                    <input
                      type="text"
                      value={inputConsumedUnits}
                      onChange={(e) => setInputConsumedUnits(e.target.value)}
                      style={TOUCH_INPUT_STYLE}
                    />
                  </label>
                    <button
                      type="submit"
                      data-testid="add-input-submit"
                      disabled={busy || !inputLotId}
                      style={TOUCH_BUTTON_SECONDARY}
                    >
                      Add / Update Input
                    </button>
                  </form>
                </div>

                {/* Add Output Form */}
                <form
                  onSubmit={handleAddOutput}
                  style={{
                    padding: '16px',
                    border: '2px solid #334155',
                    borderRadius: '10px',
                  }}
                >
                  <h3 style={{ marginTop: 0, fontWeight: 800 }}>
                    Stage Output Lot
                  </h3>
                  <label style={{ display: 'block', fontWeight: 700, marginBottom: '10px' }}>
                    Output Strain
                    <select
                      value={outputStrainId}
                      onChange={(e) => setOutputStrainId(e.target.value)}
                      style={TOUCH_INPUT_STYLE}
                    >
                      {strains.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ display: 'block', fontWeight: 700, marginBottom: '10px' }}>
                    Output Stage
                    <select
                      value={outputStage}
                      onChange={(e) =>
                        setOutputStage(e.target.value as CannabisLotStage)
                      }
                      style={TOUCH_INPUT_STYLE}
                    >
                      {OUTPUT_STAGE_OPTIONS.map((st) => (
                        <option key={st} value={st}>
                          {st}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ display: 'block', fontWeight: 700, marginBottom: '10px' }}>
                    Destination Location
                    <select
                      value={outputLocationBarcode}
                      onChange={(e) => setOutputLocationBarcode(e.target.value)}
                      style={TOUCH_INPUT_STYLE}
                    >
                      {locations.map((loc) => (
                        <option key={loc.id} value={loc.fullQrBarcode}>
                          {loc.fullQrBarcode}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ display: 'block', fontWeight: 700, marginBottom: '10px' }}>
                    Origin Room Override (optional)
                    <input
                      type="text"
                      value={outputRoomCode}
                      onChange={(e) => setOutputRoomCode(e.target.value)}
                      placeholder="Inherit from inputs"
                      style={TOUCH_INPUT_STYLE}
                    />
                  </label>
                  <label style={{ display: 'block', fontWeight: 700, marginBottom: '10px' }}>
                    Yielded Mass (tenth-grams, 0.1g)
                    <input
                      type="text"
                      value={outputYieldedMass}
                      onChange={(e) => setOutputYieldedMass(e.target.value)}
                      style={TOUCH_INPUT_STYLE}
                    />
                  </label>
                  <label style={{ display: 'block', fontWeight: 700, marginBottom: '10px' }}>
                    Yielded Total THC (mg, extracts)
                    <input
                      type="text"
                      value={outputYieldedThc}
                      onChange={(e) => setOutputYieldedThc(e.target.value)}
                      style={TOUCH_INPUT_STYLE}
                    />
                  </label>
                  <label style={{ display: 'block', fontWeight: 700, marginBottom: '10px' }}>
                    Yielded Discrete Units (packaged)
                    <input
                      type="text"
                      value={outputYieldedUnits}
                      onChange={(e) => setOutputYieldedUnits(e.target.value)}
                      style={TOUCH_INPUT_STYLE}
                    />
                  </label>
                  <button
                    type="submit"
                    data-testid="add-output-submit"
                    disabled={busy || !outputStrainId}
                    style={TOUCH_BUTTON_SECONDARY}
                  >
                    Add / Update Output
                  </button>
                </form>
              </div>
            )}

            {/* Staged Inputs & Outputs Summary */}
            <div style={{ marginBottom: '16px' }}>
              <p style={{ fontWeight: 800, marginBottom: '6px' }}>
                Inputs ({selectedRun.inputs.length}) · Total:{' '}
                {selectedRun.totalInputMassTenthGrams} tenth-grams (
                {selectedRun.totalInputMassKg} kg)
              </p>
              <p style={{ fontWeight: 800, marginBottom: '6px' }}>
                Outputs ({selectedRun.outputs.length}) · Total:{' '}
                {selectedRun.totalOutputMassTenthGrams} tenth-grams (
                {selectedRun.totalOutputMassKg} kg)
              </p>
              {selectedRun.outputs.map((o) => (
                <div
                  key={o.id}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '10px',
                    alignItems: 'center',
                    marginBottom: '6px',
                  }}
                >
                  <span style={{ fontWeight: 600 }}>
                    {o.outputLotBarcode} ({o.outputLotStage}) ·{' '}
                    {o.yieldedMassTenthGrams} 0.1g · Room:{' '}
                    {o.outputRoomCode ?? 'PENDING_FINALIZE'}
                  </span>
                  {selectedRun.status === 'IN_PROGRESS' && (
                    <select
                      aria-label={`CTLS category for ${o.outputLotBarcode}`}
                      value={outputCtlsOverrides[o.outputLotId] ?? ''}
                      onChange={(e) =>
                        setOutputCtlsOverrides((prev) => ({
                          ...prev,
                          [o.outputLotId]: e.target.value as
                            | CtlsReportingClass
                            | '',
                        }))
                      }
                      style={{
                        ...TOUCH_INPUT_STYLE,
                        width: 'auto',
                        minWidth: '220px',
                      }}
                    >
                      <option value="">Default Stage CTLS Class</option>
                      {EXTRACT_CTLS_OPTIONS.map((cls) => (
                        <option key={cls} value={cls}>
                          {cls}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              ))}
            </div>

            {/* Live Mass-Balance Equation Bar & Finalization */}
            {selectedRun.status === 'IN_PROGRESS' && (
              <form
                onSubmit={handleFinalizeRun}
                style={{
                  padding: '16px',
                  border: '2px solid #0F172A',
                  borderRadius: '10px',
                  marginBottom: '16px',
                }}
              >
                <h3 style={{ marginTop: 0, fontWeight: 800 }}>
                  Mass-Balance Reconciliation &amp; Finalization
                </h3>

                <div
                  data-testid="mass-balance-equation-bar"
                  style={{
                    padding: '12px',
                    borderRadius: '8px',
                    border: '2px solid',
                    marginBottom: '12px',
                    backgroundColor: liveBalanceSummary.balanced
                      ? '#F0FDF4'
                      : '#FEF2F2',
                    borderColor: liveBalanceSummary.balanced
                      ? '#166534'
                      : '#991B1B',
                    color: liveBalanceSummary.balanced ? '#14532D' : '#7F1D1D',
                    fontWeight: 800,
                  }}
                >
                  Input {formatTenthGramsDisplay(liveBalanceSummary.inputSum)} =
                  Output {liveBalanceSummary.outputSum.toString()} + Process
                  Loss {liveBalanceSummary.pLoss.toString()} + Destroyed{' '}
                  {liveBalanceSummary.dByproduct.toString()} + Variance{' '}
                  {liveBalanceSummary.uVar.toString()} (RHS:{' '}
                  {liveBalanceSummary.rhs.toString()}) · |Variance|:{' '}
                  {liveBalanceSummary.variancePctDisplay}%
                </div>

                {liveBalanceSummary.exceedsThreshold && (
                  <div
                    data-testid="qap-variance-gate-banner"
                    style={{
                      padding: '12px',
                      borderRadius: '8px',
                      border: '2px solid #A16207',
                      backgroundColor: '#FEFCE8',
                      color: '#713F12',
                      fontWeight: 700,
                      marginBottom: '12px',
                    }}
                  >
                    Internal QAP Policy ({(qapThresholdBps / 100).toFixed(2)}%
                    threshold) triggered: place outputs on complianceHold OR
                    provide active QAP/CFO (aal2) sign-off.
                  </div>
                )}

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                    gap: '12px',
                    marginBottom: '12px',
                  }}
                >
                  <label style={{ fontWeight: 700 }}>
                    Process Loss (0.1g)
                    <input
                      type="text"
                      data-testid="process-loss-input"
                      value={processLossMass}
                      onChange={(e) => setProcessLossMass(e.target.value)}
                      style={TOUCH_INPUT_STYLE}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    Destroyed Byproduct (0.1g)
                    <input
                      type="text"
                      data-testid="destroyed-byproduct-input"
                      value={destroyedByproductMass}
                      onChange={(e) =>
                        setDestroyedByproductMass(e.target.value)
                      }
                      style={TOUCH_INPUT_STYLE}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    Unaccounted Variance (0.1g)
                    <input
                      type="text"
                      data-testid="unaccounted-variance-input"
                      value={unaccountedVarianceMass}
                      onChange={(e) =>
                        setUnaccountedVarianceMass(e.target.value)
                      }
                      style={TOUCH_INPUT_STYLE}
                    />
                  </label>
                </div>

                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    fontWeight: 800,
                    minHeight: '56px',
                    marginBottom: '10px',
                  }}
                >
                  <input
                    type="checkbox"
                    data-testid="place-outputs-hold-toggle"
                    checked={placeOutputsOnHold}
                    onChange={(e) => setPlaceOutputsOnHold(e.target.checked)}
                    style={{ width: '24px', height: '24px' }}
                  />
                  Place Outputs on Compliance Hold (Quarantine on &gt;2.0%
                  Variance)
                </label>

                {canQapSignOffOrReverse && (
                  <label
                    style={{
                      display: 'block',
                      fontWeight: 700,
                      marginBottom: '12px',
                    }}
                  >
                    QAP / CFO (aal2) Variance Sign-Off Reason (&gt;= 10 chars)
                    <input
                      type="text"
                      data-testid="qap-signoff-reason-input"
                      value={qapVarianceReasonNote}
                      onChange={(e) => setQapVarianceReasonNote(e.target.value)}
                      placeholder="Verified drying moisture deviation..."
                      style={TOUCH_INPUT_STYLE}
                    />
                  </label>
                )}

                <button
                  type="submit"
                  data-testid="finalize-run-submit"
                  disabled={busy}
                  style={TOUCH_BUTTON_PRIMARY}
                >
                  Finalize Production Run (ACID)
                </button>
              </form>
            )}

            {/* Void Run */}
            {(selectedRun.status === 'DRAFT' ||
              selectedRun.status === 'IN_PROGRESS') && (
              <div
                style={{
                  padding: '16px',
                  border: '2px solid #991B1B',
                  borderRadius: '10px',
                  marginBottom: '16px',
                }}
              >
                <h3 style={{ marginTop: 0, fontWeight: 800, color: '#7F1D1D' }}>
                  Void Pre-Finalization Run
                </h3>
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '10px',
                    alignItems: 'center',
                  }}
                >
                  <input
                    type="text"
                    data-testid="void-reason-input"
                    value={voidReason}
                    onChange={(e) => setVoidReason(e.target.value)}
                    placeholder="Void reason (>= 5 chars)"
                    style={{ ...TOUCH_INPUT_STYLE, flex: '1 1 260px' }}
                  />
                  <button
                    type="button"
                    data-testid="void-run-submit"
                    disabled={busy}
                    onClick={() => void handleVoidRun()}
                    style={TOUCH_BUTTON_DANGER}
                  >
                    Void Production Run
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Post-Finalization Compensating Corrections (QAP / CFO aal2) */}
      <section
        aria-label="Post-Finalization Compensating Corrections"
        data-testid="compensating-correction-panel"
        style={{
          padding: '20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #0F172A',
          borderRadius: '12px',
        }}
      >
        <h2 style={{ marginTop: 0, fontSize: '18px', fontWeight: 800 }}>
          Post-Finalization Compensating Corrections (QAP / CFO aal2 Only)
        </h2>
        {!canQapSignOffOrReverse && (
          <p style={{ fontWeight: 700, color: '#713F12' }}>
            Requires CANNABIS_QAP_COMPLIANCE or ARCHITECT_CFO with MFA aal2.
          </p>
        )}
        <form
          onSubmit={handleCompensatingCorrection}
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
            gap: '12px',
          }}
        >
          <label style={{ fontWeight: 700 }}>
            Correction Mode
            <select
              value={correctionMode}
              onChange={(e) =>
                setCorrectionMode(
                  e.target.value as
                    | 'CANONICAL_EVENT_REVERSAL'
                    | 'REVERSAL_PRODUCTION_RUN',
                )
              }
              style={TOUCH_INPUT_STYLE}
            >
              <option value="CANONICAL_EVENT_REVERSAL">
                CANONICAL_EVENT_REVERSAL
              </option>
              <option value="REVERSAL_PRODUCTION_RUN">
                REVERSAL_PRODUCTION_RUN
              </option>
            </select>
          </label>
          {correctionMode === 'CANONICAL_EVENT_REVERSAL' ? (
            <label style={{ fontWeight: 700 }}>
              Target CanonicalInventoryEvent UUID
              <input
                type="text"
                value={targetCanonicalEventId}
                onChange={(e) => setTargetCanonicalEventId(e.target.value)}
                style={TOUCH_INPUT_STYLE}
              />
            </label>
          ) : (
            <label style={{ fontWeight: 700 }}>
              Target Finalized ProductionRun UUID
              <input
                type="text"
                value={targetReversalRunId}
                onChange={(e) => setTargetReversalRunId(e.target.value)}
                style={TOUCH_INPUT_STYLE}
              />
            </label>
          )}
          <label style={{ fontWeight: 700 }}>
            Audit Reason Note (&gt;= 10 chars)
            <input
              type="text"
              value={correctionReasonNote}
              onChange={(e) => setCorrectionReasonNote(e.target.value)}
              style={TOUCH_INPUT_STYLE}
            />
          </label>
          <div style={{ display: 'flex', alignItems: 'flex-end' }}>
            <button
              type="submit"
              data-testid="compensating-correction-submit"
              disabled={busy || !canQapSignOffOrReverse}
              style={TOUCH_BUTTON_PRIMARY}
            >
              Record Compensating Correction
            </button>
          </div>
        </form>
      </section>
    </main>
  );
}
