'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  CannabisPathogenStatus,
  UserRole,
} from '@prisma/client';
import { QrScannerInput } from '@/app/components/QrScannerInput';
import type {
  ActiveCanopyMeter,
  CannabisLotSummary,
  CannabisStrainSummary,
  ClonePropagationStage,
  LotLabelBundle,
  PropagationLocationSummary,
  PropagationOverviewResult,
} from '@/modules/cannabis-compliance/propagation/propagation.contracts';

export interface PropagationClientProps {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly actorRole: UserRole;
  readonly aal: 'aal1' | 'aal2';
  readonly initialOverview?: PropagationOverviewResult;
}

const PATHOGEN_BADGE_STYLES: Readonly<
  Record<
    CannabisPathogenStatus,
    {
      readonly label: string;
      readonly icon: string;
      readonly bg: string;
      readonly border: string;
      readonly text: string;
    }
  >
> = {
  CLEAN: {
    label: 'CLEAN (HLVd Negative)',
    icon: '✓',
    bg: '#F0FDF4',
    border: '#166534',
    text: '#14532D',
  },
  UNTESTED: {
    label: 'UNTESTED',
    icon: '!',
    bg: '#FEFCE8',
    border: '#A16207',
    text: '#713F12',
  },
  PENDING_LAB: {
    label: 'PENDING_LAB',
    icon: '◷',
    bg: '#EFF6FF',
    border: '#1D4ED8',
    text: '#1E3A8A',
  },
  QUARANTINED_POSITIVE: {
    label: 'QUARANTINED_POSITIVE (HLVd)',
    icon: '✕',
    bg: '#FEF2F2',
    border: '#991B1B',
    text: '#7F1D1D',
  },
};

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
  textDecoration: 'none',
};

function generateClientUuid(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-000000000001';
}

function emptyCanopyMeter(organizationId: string): ActiveCanopyMeter {
  return {
    organizationId,
    totalActiveAreaSqCm: 0,
    totalActiveAreaSqm: 0,
    totalActiveAreaSqmFormatted: '0.0000',
    maxCanopySqCm: 8_000_000,
    maxCanopySqm: 800,
    remainingAreaSqCm: 8_000_000,
    remainingAreaSqm: 800,
    utilizationBps: 0,
    utilizationPct: 0,
    activeLotCount: 0,
    activePlantCount: 0,
    roomBreakdown: [],
  };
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

function parsePositiveIntOrUndefined(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return undefined;
  }
  return num;
}

export function PropagationClient({
  organizationId,
  organizationName,
  actorRole,
  aal,
  initialOverview,
}: PropagationClientProps): React.ReactElement {
  const [strains, setStrains] = useState<readonly CannabisStrainSummary[]>(
    initialOverview?.strains ?? [],
  );
  const [mothers, setMothers] = useState<readonly CannabisLotSummary[]>(
    initialOverview?.mothers ?? [],
  );
  const [activeLots, setActiveLots] = useState<readonly CannabisLotSummary[]>(
    initialOverview?.activeLots ?? [],
  );
  const [locations, setLocations] = useState<
    readonly PropagationLocationSummary[]
  >(initialOverview?.locations ?? []);
  const [canopyMeter, setCanopyMeter] = useState<ActiveCanopyMeter>(
    initialOverview?.canopyMeter ?? emptyCanopyMeter(organizationId),
  );

  const [loading, setLoading] = useState(!initialOverview);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    readonly tone: 'SUCCESS' | 'ERROR' | 'WARNING';
    readonly message: string;
  } | null>(null);

  // Tap 1: Mother selection
  const [selectedMotherId, setSelectedMotherId] = useState<string>(
    initialOverview?.mothers[0]?.id ?? '',
  );

  // Tap 2: Clone batch & canopy form
  const [cloneStage, setCloneStage] =
    useState<ClonePropagationStage>('CLONE_TRAY');
  const [clonePlantCount, setClonePlantCount] = useState('24');
  const [cloneLocationBarcode, setCloneLocationBarcode] = useState(
    initialOverview?.locations[0]?.fullQrBarcode ?? '',
  );
  const [cloneRoomCode, setCloneRoomCode] = useState('');
  const [canopyInputMode, setCanopyInputMode] = useState<'DIRECT' | 'STACKED'>(
    'DIRECT',
  );
  const [cloneCanopySqCm, setCloneCanopySqCm] = useState('20000');
  const [cloneLengthCm, setCloneLengthCm] = useState('200');
  const [cloneWidthCm, setCloneWidthCm] = useState('100');
  const [cloneStackedTiers, setCloneStackedTiers] = useState('2');

  // Last generated label bundle (from spawn or quick preview)
  const [lastLabelBundle, setLastLabelBundle] = useState<LotLabelBundle | null>(
    null,
  );
  const [lastSpawnedLotId, setLastSpawnedLotId] = useState<string | null>(null);

  // Mother registration form
  const [motherStrainMode, setMotherStrainMode] = useState<'EXISTING' | 'NEW'>(
    initialOverview && initialOverview.strains.length > 0 ? 'EXISTING' : 'NEW',
  );
  const [motherStrainId, setMotherStrainId] = useState(
    initialOverview?.strains[0]?.id ?? '',
  );
  const [newStrainName, setNewStrainName] = useState('');
  const [newStrainLineage, setNewStrainLineage] = useState('');
  const [motherPlantCount, setMotherPlantCount] = useState('1');
  const [motherPathogenStatus, setMotherPathogenStatus] =
    useState<CannabisPathogenStatus>('CLEAN');
  const [motherLocationBarcode, setMotherLocationBarcode] = useState(
    initialOverview?.locations[0]?.fullQrBarcode ?? '',
  );
  const [motherCanopySqCm, setMotherCanopySqCm] = useState('10000');

  // Relocate lot form
  const [relocateLotId, setRelocateLotId] = useState(
    initialOverview?.activeLots[0]?.id ?? '',
  );
  const [relocateLocationBarcode, setRelocateLocationBarcode] = useState(
    initialOverview?.locations[0]?.fullQrBarcode ?? '',
  );

  const selectedMother = useMemo(
    () => mothers.find((m) => m.id === selectedMotherId) ?? null,
    [mothers, selectedMotherId],
  );

  const applyOverview = useCallback((overview: PropagationOverviewResult) => {
    setStrains(overview.strains);
    setMothers(overview.mothers);
    setActiveLots(overview.activeLots);
    setLocations(overview.locations);
    setCanopyMeter(overview.canopyMeter);

    setSelectedMotherId((prev) =>
      prev && overview.mothers.some((m) => m.id === prev)
        ? prev
        : (overview.mothers[0]?.id ?? ''),
    );
    setMotherStrainId((prev) =>
      prev && overview.strains.some((s) => s.id === prev)
        ? prev
        : (overview.strains[0]?.id ?? ''),
    );
    if (overview.strains.length > 0) {
      setMotherStrainMode((prev) => (prev === 'NEW' ? prev : 'EXISTING'));
    }
    setCloneLocationBarcode((prev) =>
      prev.trim().length > 0
        ? prev
        : (overview.locations[0]?.fullQrBarcode ?? ''),
    );
    setMotherLocationBarcode((prev) =>
      prev.trim().length > 0
        ? prev
        : (overview.locations[0]?.fullQrBarcode ?? ''),
    );
    setRelocateLotId((prev) =>
      prev && overview.activeLots.some((l) => l.id === prev)
        ? prev
        : (overview.activeLots[0]?.id ?? ''),
    );
    setRelocateLocationBarcode((prev) =>
      prev.trim().length > 0
        ? prev
        : (overview.locations[0]?.fullQrBarcode ?? ''),
    );
  }, []);

  const refreshOverview = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch('/api/cannabis/propagation?view=overview', {
        method: 'GET',
        cache: 'no-store',
      });
      const json = (await response.json()) as PropagationOverviewResult & {
        error?: { code?: string; message?: string };
      };
      if (!response.ok) {
        setFeedback({
          tone: 'ERROR',
          message: extractApiErrorMessage(
            json,
            'Failed to load nursery propagation overview.',
          ),
        });
        return;
      }
      applyOverview(json);
    } catch {
      setFeedback({
        tone: 'ERROR',
        message: 'Network error loading nursery propagation overview.',
      });
    } finally {
      setLoading(false);
    }
  }, [applyOverview]);

  useEffect(() => {
    if (!initialOverview) {
      void refreshOverview();
    }
  }, [initialOverview, refreshOverview]);

  const handleMotherBarcodeScan = useCallback(
    async ({ code }: { code: string }) => {
      const normalized = code.trim().toUpperCase();
      const match = mothers.find(
        (m) => m.lotBarcode.toUpperCase() === normalized,
      );
      if (!match) {
        const message = `No MOTHER_PLANT lot found matching barcode "${normalized}".`;
        setFeedback({ tone: 'ERROR', message });
        throw new Error(message);
      }
      setSelectedMotherId(match.id);
      if (match.pathogenStatus === 'QUARANTINED_POSITIVE') {
        setFeedback({
          tone: 'ERROR',
          message: `MOTHER_PATHOGEN_QUARANTINED: Mother ${match.lotBarcode} is QUARANTINED_POSITIVE and blocked from propagation.`,
        });
      } else {
        setFeedback({
          tone: 'SUCCESS',
          message: `Selected mother ${match.lotBarcode} (${match.strainName}).`,
        });
      }
    },
    [mothers],
  );

  const handlePropagateClones = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!selectedMother) {
        setFeedback({
          tone: 'ERROR',
          message: 'Tap 1: Scan or select a mother plant lot first.',
        });
        return;
      }
      const plantCount = parsePositiveIntOrUndefined(clonePlantCount);
      if (!plantCount) {
        setFeedback({
          tone: 'ERROR',
          message: 'Plant count must be a positive integer.',
        });
        return;
      }
      const locationBarcode = cloneLocationBarcode.trim().toUpperCase();
      if (!locationBarcode) {
        setFeedback({
          tone: 'ERROR',
          message: 'Destination BROCK-* location barcode is required.',
        });
        return;
      }

      const canopyPayload =
        canopyInputMode === 'DIRECT'
          ? {
              canopyAreaSqCm: parsePositiveIntOrUndefined(cloneCanopySqCm),
            }
          : {
              lengthCm: parsePositiveIntOrUndefined(cloneLengthCm),
              widthCm: parsePositiveIntOrUndefined(cloneWidthCm),
              stackedTierCount: parsePositiveIntOrUndefined(cloneStackedTiers),
            };

      setBusy(true);
      setFeedback(null);
      try {
        const response = await fetch('/api/cannabis/propagation', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': generateClientUuid(),
          },
          body: JSON.stringify({
            action: 'propagate-clones',
            parentMotherLotId: selectedMother.id,
            lotStage: cloneStage,
            plantCount,
            locationBarcode,
            roomCode: cloneRoomCode.trim() || undefined,
            ...canopyPayload,
          }),
        });
        const json = await response.json();
        if (!response.ok) {
          setFeedback({
            tone: 'ERROR',
            message: extractApiErrorMessage(json, 'Clone propagation failed.'),
          });
          return;
        }

        setLastLabelBundle(json.labels ?? null);
        setLastSpawnedLotId(json.lot?.id ?? null);
        if (json.canopyMeter) {
          setCanopyMeter(json.canopyMeter);
        }
        const warningNote =
          Array.isArray(json.warnings) && json.warnings.length > 0
            ? ` Advisories: ${json.warnings.join(' | ')}`
            : '';
        setFeedback({
          tone:
            Array.isArray(json.warnings) && json.warnings.length > 0
              ? 'WARNING'
              : 'SUCCESS',
          message: `Propagated ${json.lot.discreteUnits} ${json.lot.lotStage} plants as ${json.lot.lotBarcode}.${warningNote}`,
        });
        await refreshOverview();
      } catch {
        setFeedback({
          tone: 'ERROR',
          message: 'Network error submitting clone propagation.',
        });
      } finally {
        setBusy(false);
      }
    },
    [
      canopyInputMode,
      cloneCanopySqCm,
      cloneLengthCm,
      cloneLocationBarcode,
      clonePlantCount,
      cloneRoomCode,
      cloneStackedTiers,
      cloneStage,
      cloneWidthCm,
      refreshOverview,
      selectedMother,
    ],
  );

  const handleRegisterMother = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const plantCount = parsePositiveIntOrUndefined(motherPlantCount) ?? 1;
      const locationBarcode = motherLocationBarcode.trim().toUpperCase();
      if (!locationBarcode) {
        setFeedback({
          tone: 'ERROR',
          message: 'Mother registration requires a BROCK-* location barcode.',
        });
        return;
      }

      const strainPart =
        motherStrainMode === 'EXISTING'
          ? { strainId: motherStrainId }
          : {
              newStrain: {
                name: newStrainName.trim(),
                lineage: newStrainLineage.trim() || undefined,
              },
            };

      if (motherStrainMode === 'EXISTING' && !motherStrainId) {
        setFeedback({
          tone: 'ERROR',
          message: 'Select a strain or switch to New Strain.',
        });
        return;
      }
      if (motherStrainMode === 'NEW' && newStrainName.trim().length === 0) {
        setFeedback({
          tone: 'ERROR',
          message: 'New strain name is required.',
        });
        return;
      }

      setBusy(true);
      setFeedback(null);
      try {
        const response = await fetch('/api/cannabis/propagation', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': generateClientUuid(),
          },
          body: JSON.stringify({
            action: 'register-mother',
            ...strainPart,
            plantCount,
            pathogenStatus: motherPathogenStatus,
            locationBarcode,
            canopyAreaSqCm: parsePositiveIntOrUndefined(motherCanopySqCm),
          }),
        });
        const json = await response.json();
        if (!response.ok) {
          setFeedback({
            tone: 'ERROR',
            message: extractApiErrorMessage(json, 'Mother registration failed.'),
          });
          return;
        }
        setLastLabelBundle(json.labels ?? null);
        setLastSpawnedLotId(json.lot?.id ?? null);
        setSelectedMotherId(json.lot?.id ?? '');
        setNewStrainName('');
        setNewStrainLineage('');
        setFeedback({
          tone: 'SUCCESS',
          message: `Registered mother ${json.lot.lotBarcode} (${json.lot.strainName}).`,
        });
        await refreshOverview();
      } catch {
        setFeedback({
          tone: 'ERROR',
          message: 'Network error registering mother lot.',
        });
      } finally {
        setBusy(false);
      }
    },
    [
      motherCanopySqCm,
      motherLocationBarcode,
      motherPathogenStatus,
      motherPlantCount,
      motherStrainId,
      motherStrainMode,
      newStrainLineage,
      newStrainName,
      refreshOverview,
    ],
  );

  const handleUpdateMotherPathogenStatus = useCallback(
    async (targetMother: CannabisLotSummary, nextStatus: CannabisPathogenStatus) => {
      setBusy(true);
      setFeedback(null);
      try {
        const response = await fetch('/api/cannabis/propagation', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': generateClientUuid(),
          },
          body: JSON.stringify({
            action: 'update-pathogen-status',
            lotId: targetMother.id,
            pathogenStatus: nextStatus,
            expectedVersion: targetMother.version,
          }),
        });
        const json = await response.json();
        if (!response.ok) {
          setFeedback({
            tone: 'ERROR',
            message: extractApiErrorMessage(
              json,
              'Failed to update mother pathogen status.',
            ),
          });
          return;
        }
        setFeedback({
          tone: 'SUCCESS',
          message: `Updated ${targetMother.lotBarcode} pathogen status to ${nextStatus}.`,
        });
        await refreshOverview();
      } catch {
        setFeedback({
          tone: 'ERROR',
          message: 'Network error updating pathogen status.',
        });
      } finally {
        setBusy(false);
      }
    },
    [refreshOverview],
  );

  const handleRelocateLot = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const targetLot = activeLots.find((l) => l.id === relocateLotId);
      if (!targetLot) {
        setFeedback({
          tone: 'ERROR',
          message: 'Select a lot to relocate.',
        });
        return;
      }
      const locationBarcode = relocateLocationBarcode.trim().toUpperCase();
      if (!locationBarcode) {
        setFeedback({
          tone: 'ERROR',
          message: 'Destination location barcode is required.',
        });
        return;
      }
      setBusy(true);
      setFeedback(null);
      try {
        const response = await fetch('/api/cannabis/propagation', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': generateClientUuid(),
          },
          body: JSON.stringify({
            action: 'move-location',
            lotId: targetLot.id,
            locationBarcode,
            expectedVersion: targetLot.version,
          }),
        });
        const json = await response.json();
        if (!response.ok) {
          setFeedback({
            tone: 'ERROR',
            message: extractApiErrorMessage(json, 'Lot relocation failed.'),
          });
          return;
        }
        setFeedback({
          tone: 'SUCCESS',
          message: `Moved ${targetLot.lotBarcode} to ${json.lot.locationBarcode} (room ${json.lot.roomCode ?? 'UNASSIGNED'}).`,
        });
        await refreshOverview();
      } catch {
        setFeedback({
          tone: 'ERROR',
          message: 'Network error relocating lot.',
        });
      } finally {
        setBusy(false);
      }
    },
    [activeLots, refreshOverview, relocateLocationBarcode, relocateLotId],
  );

  const isSelectedMotherQuarantined =
    selectedMother?.pathogenStatus === 'QUARANTINED_POSITIVE';

  const canReleaseQuarantine =
    (actorRole === 'CANNABIS_QAP_COMPLIANCE' || actorRole === 'ARCHITECT_CFO') &&
    aal === 'aal2';

  const canopyBarFillPct = Math.min(100, Math.max(0, canopyMeter.utilizationPct));

  return (
    <main
      data-testid="cannabis-propagation-root"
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
          FR-CAN-01 · {organizationName} · Role: {actorRole} ({aal})
        </p>
        <h1 style={{ margin: 0, fontSize: '24px', fontWeight: 800 }}>
          3-Tap Mother &amp; Clone Propagation
        </h1>
      </header>

      {/* Live 800 m² Canopy Meter */}
      <section
        aria-label="800 m² Active Canopy Meter"
        data-testid="canopy-meter-section"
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
            alignItems: 'baseline',
            gap: '12px',
            marginBottom: '10px',
          }}
        >
          <h2 style={{ margin: 0, fontSize: '18px', fontWeight: 800 }}>
            Live Micro-Cultivation Canopy ({canopyMeter.maxCanopySqm} m² Cap)
          </h2>
          <span
            data-testid="canopy-meter-summary"
            style={{ fontSize: '16px', fontWeight: 800, color: '#0F172A' }}
          >
            {canopyMeter.totalActiveAreaSqmFormatted} m² /{' '}
            {canopyMeter.maxCanopySqm.toFixed(4)} m² (
            {canopyMeter.utilizationPct.toFixed(2)}%)
          </span>
        </div>

        <div
          role="progressbar"
          data-testid="canopy-utilization-bar"
          aria-label="Active canopy utilization"
          aria-valuemin={0}
          aria-valuemax={canopyMeter.maxCanopySqm}
          aria-valuenow={canopyMeter.totalActiveAreaSqm}
          style={{
            width: '100%',
            height: '24px',
            backgroundColor: '#E2E8F0',
            border: '2px solid #0F172A',
            borderRadius: '999px',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              width: `${canopyBarFillPct}%`,
              height: '100%',
              backgroundColor:
                canopyBarFillPct >= 90 ? '#991B1B' : '#166534',
              transition: 'width 150ms ease-out',
            }}
          />
        </div>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '16px',
            marginTop: '10px',
            fontSize: '14px',
            fontWeight: 700,
            color: '#334155',
          }}
        >
          <span>
            Remaining: {canopyMeter.remainingAreaSqm.toFixed(4)} m² (
            {canopyMeter.remainingAreaSqCm.toLocaleString()} cm²)
          </span>
          <span>Active Lots: {canopyMeter.activeLotCount}</span>
          <span>Active Plants: {canopyMeter.activePlantCount}</span>
        </div>

        {canopyMeter.roomBreakdown.length > 0 && (
          <div
            data-testid="room-canopy-breakdown"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '8px',
              marginTop: '10px',
            }}
          >
            {canopyMeter.roomBreakdown.map((room) => (
              <span
                key={room.roomCode}
                style={{
                  padding: '6px 10px',
                  backgroundColor: '#F8FAFC',
                  border: '1px solid #475569',
                  borderRadius: '6px',
                  fontSize: '13px',
                  fontWeight: 700,
                }}
              >
                {room.roomCode}: {room.totalAreaSqmFormatted} m² (
                {room.totalPlantCount} plants)
              </span>
            ))}
          </div>
        )}
      </section>

      {feedback && (
        <div
          role={feedback.tone === 'ERROR' ? 'alert' : 'status'}
          data-testid="propagation-feedback"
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

      {/* 3-Tap Clone Propagation Workflow */}
      <section
        aria-label="3-Tap Clone Propagation"
        style={{
          padding: '20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #0F172A',
          borderRadius: '12px',
          marginBottom: '20px',
        }}
      >
        <h2 style={{ marginTop: 0, fontSize: '20px', fontWeight: 800 }}>
          3-Tap Clone Tray / Veg Batch Propagation
        </h2>

        {/* Tap 1: Scan or tap mother */}
        <div style={{ marginBottom: '16px' }}>
          <QrScannerInput
            label="Tap 1: Scan Mother QR Hang Tag"
            placeholder="MOM-XXXXXXXX or LOT-2026-0001"
            disabled={busy || loading}
            onScan={handleMotherBarcodeScan}
          />
        </div>

        <div style={{ marginBottom: '16px' }}>
          <p style={{ margin: '0 0 8px', fontWeight: 800, fontSize: '15px' }}>
            Or Tap a Mother Plant ({mothers.length}):
          </p>
          {mothers.length === 0 ? (
            <p style={{ margin: 0, color: '#475569', fontWeight: 600 }}>
              No mother plants registered yet. Register a mother plant below first.
            </p>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
                gap: '10px',
              }}
            >
              {mothers.map((mother) => {
                const badge = PATHOGEN_BADGE_STYLES[mother.pathogenStatus];
                const isSelected = mother.id === selectedMotherId;
                return (
                  <div
                    key={mother.id}
                    style={{
                      padding: '12px',
                      borderRadius: '10px',
                      border: isSelected
                        ? '3px solid #14532D'
                        : '2px solid #334155',
                      backgroundColor: isSelected ? '#F0FDF4' : '#FFFFFF',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                    }}
                  >
                    <button
                      type="button"
                      data-testid={`mother-card-${mother.lotBarcode}`}
                      onClick={() => setSelectedMotherId(mother.id)}
                      style={{
                        minHeight: '56px',
                        minWidth: '56px',
                        padding: '10px 12px',
                        textAlign: 'left',
                        backgroundColor: isSelected ? '#14532D' : '#0F172A',
                        color: '#FFFFFF',
                        border: 'none',
                        borderRadius: '8px',
                        cursor: 'pointer',
                        fontWeight: 800,
                        fontSize: '15px',
                      }}
                    >
                      {isSelected ? '✓ Selected: ' : 'Select: '}
                      {mother.lotBarcode} — {mother.strainName}
                    </button>

                    <div
                      data-testid={`pathogen-badge-${mother.lotBarcode}`}
                      style={{
                        padding: '6px 10px',
                        borderRadius: '6px',
                        border: `2px solid ${badge.border}`,
                        backgroundColor: badge.bg,
                        color: badge.text,
                        fontSize: '13px',
                        fontWeight: 800,
                      }}
                    >
                      {badge.icon} {badge.label}
                    </div>

                    <div style={{ fontSize: '13px', fontWeight: 700 }}>
                      {mother.discreteUnits} plants · Room{' '}
                      {mother.roomCode ?? 'UNASSIGNED'} · v{mother.version}
                    </div>

                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                      {mother.pathogenStatus !== 'QUARANTINED_POSITIVE' && (
                        <button
                          type="button"
                          disabled={busy}
                          data-testid={`quarantine-btn-${mother.lotBarcode}`}
                          onClick={() => {
                            void handleUpdateMotherPathogenStatus(
                              mother,
                              'QUARANTINED_POSITIVE',
                            );
                          }}
                          style={{
                            minHeight: '56px',
                            minWidth: '56px',
                            padding: '8px 12px',
                            backgroundColor: '#991B1B',
                            color: '#FFFFFF',
                            border: '2px solid #7F1D1D',
                            borderRadius: '8px',
                            fontWeight: 700,
                            cursor: 'pointer',
                          }}
                        >
                          Quarantine HLVd+
                        </button>
                      )}
                      {mother.pathogenStatus !== 'CLEAN' && (
                        <button
                          type="button"
                          disabled={
                            busy ||
                            (mother.pathogenStatus === 'QUARANTINED_POSITIVE' &&
                              !canReleaseQuarantine)
                          }
                          data-testid={`mark-clean-btn-${mother.lotBarcode}`}
                          onClick={() => {
                            void handleUpdateMotherPathogenStatus(
                              mother,
                              'CLEAN',
                            );
                          }}
                          style={{
                            minHeight: '56px',
                            minWidth: '56px',
                            padding: '8px 12px',
                            backgroundColor: '#166534',
                            color: '#FFFFFF',
                            border: '2px solid #14532D',
                            borderRadius: '8px',
                            fontWeight: 700,
                            cursor:
                              mother.pathogenStatus ===
                                'QUARANTINED_POSITIVE' && !canReleaseQuarantine
                                ? 'not-allowed'
                                : 'pointer',
                            opacity:
                              mother.pathogenStatus ===
                                'QUARANTINED_POSITIVE' && !canReleaseQuarantine
                                ? 0.55
                                : 1,
                          }}
                        >
                          Mark CLEAN
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {isSelectedMotherQuarantined && selectedMother && (
          <div
            role="alert"
            data-testid="quarantine-block-banner"
            style={{
              padding: '14px 16px',
              marginBottom: '16px',
              backgroundColor: '#FEF2F2',
              border: '2px solid #991B1B',
              borderRadius: '8px',
              color: '#7F1D1D',
              fontWeight: 800,
            }}
          >
            ✕ MOTHER_PATHOGEN_QUARANTINED: {selectedMother.lotBarcode} is
            QUARANTINED_POSITIVE for HLVd. Clone propagation is blocked until
            released to CLEAN by QAP/CFO (aal2).
          </div>
        )}

        {selectedMother &&
          (selectedMother.pathogenStatus === 'UNTESTED' ||
            selectedMother.pathogenStatus === 'PENDING_LAB') && (
            <div
              data-testid="pathogen-advisory-banner"
              style={{
                padding: '12px 16px',
                marginBottom: '16px',
                backgroundColor: '#FEFCE8',
                border: '2px solid #A16207',
                borderRadius: '8px',
                color: '#713F12',
                fontWeight: 700,
              }}
            >
              ! Advisory: Selected mother {selectedMother.lotBarcode} is{' '}
              {selectedMother.pathogenStatus}. Schedule HLVd screening.
            </div>
          )}

        {/* Tap 2 & Tap 3: Clone batch inputs + Submit */}
        <form
          onSubmit={(e) => {
            void handlePropagateClones(e);
          }}
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '12px',
          }}
        >
          <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span style={{ fontWeight: 700 }}>Tap 2: Clone Lot Stage</span>
            <select
              aria-label="Clone Lot Stage"
              data-testid="clone-stage-select"
              value={cloneStage}
              onChange={(e) =>
                setCloneStage(e.target.value as ClonePropagationStage)
              }
              style={TOUCH_INPUT_STYLE}
            >
              <option value="CLONE_TRAY">CLONE_TRAY</option>
              <option value="VEGETATIVE_BATCH">VEGETATIVE_BATCH</option>
            </select>
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span style={{ fontWeight: 700 }}>Plant Count (PLANTS)</span>
            <input
              type="number"
              min={1}
              aria-label="Clone Plant Count"
              data-testid="clone-plant-count-input"
              value={clonePlantCount}
              onChange={(e) => setClonePlantCount(e.target.value)}
              style={TOUCH_INPUT_STYLE}
            />
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span style={{ fontWeight: 700 }}>Destination BROCK Location</span>
            <input
              type="text"
              aria-label="Clone Destination Location"
              data-testid="clone-location-input"
              list="brock-locations-datalist"
              value={cloneLocationBarcode}
              onChange={(e) => setCloneLocationBarcode(e.target.value)}
              placeholder="BROCK-PROP-R1-T2"
              style={TOUCH_INPUT_STYLE}
            />
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span style={{ fontWeight: 700 }}>Room Code (Optional)</span>
            <input
              type="text"
              aria-label="Clone Room Code"
              data-testid="clone-room-input"
              value={cloneRoomCode}
              onChange={(e) => setCloneRoomCode(e.target.value)}
              placeholder="Auto from location"
              style={TOUCH_INPUT_STYLE}
            />
          </label>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span style={{ fontWeight: 700 }}>Canopy Input Mode</span>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="button"
                onClick={() => setCanopyInputMode('DIRECT')}
                style={{
                  ...TOUCH_BUTTON_SECONDARY,
                  flex: 1,
                  backgroundColor:
                    canopyInputMode === 'DIRECT' ? '#1E40AF' : '#FFFFFF',
                  color: canopyInputMode === 'DIRECT' ? '#FFFFFF' : '#0F172A',
                }}
              >
                Direct cm²
              </button>
              <button
                type="button"
                onClick={() => setCanopyInputMode('STACKED')}
                style={{
                  ...TOUCH_BUTTON_SECONDARY,
                  flex: 1,
                  backgroundColor:
                    canopyInputMode === 'STACKED' ? '#1E40AF' : '#FFFFFF',
                  color: canopyInputMode === 'STACKED' ? '#FFFFFF' : '#0F172A',
                }}
              >
                Stacked Tiers
              </button>
            </div>
          </div>

          {canopyInputMode === 'DIRECT' ? (
            <label
              style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}
            >
              <span style={{ fontWeight: 700 }}>Canopy Area (cm²)</span>
              <input
                type="number"
                min={0}
                aria-label="Clone Canopy Area SqCm"
                data-testid="clone-canopy-sqcm-input"
                value={cloneCanopySqCm}
                onChange={(e) => setCloneCanopySqCm(e.target.value)}
                style={TOUCH_INPUT_STYLE}
              />
            </label>
          ) : (
            <>
              <label
                style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}
              >
                <span style={{ fontWeight: 700 }}>Length (cm)</span>
                <input
                  type="number"
                  min={1}
                  value={cloneLengthCm}
                  onChange={(e) => setCloneLengthCm(e.target.value)}
                  style={TOUCH_INPUT_STYLE}
                />
              </label>
              <label
                style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}
              >
                <span style={{ fontWeight: 700 }}>Width (cm)</span>
                <input
                  type="number"
                  min={1}
                  value={cloneWidthCm}
                  onChange={(e) => setCloneWidthCm(e.target.value)}
                  style={TOUCH_INPUT_STYLE}
                />
              </label>
              <label
                style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}
              >
                <span style={{ fontWeight: 700 }}>Stacked Tiers</span>
                <input
                  type="number"
                  min={1}
                  value={cloneStackedTiers}
                  onChange={(e) => setCloneStackedTiers(e.target.value)}
                  style={TOUCH_INPUT_STYLE}
                />
              </label>
            </>
          )}

          <div
            style={{
              gridColumn: '1 / -1',
              display: 'flex',
              flexWrap: 'wrap',
              gap: '12px',
              marginTop: '6px',
            }}
          >
            <button
              type="submit"
              data-testid="propagate-clones-submit"
              disabled={busy || !selectedMother || isSelectedMotherQuarantined}
              style={{
                ...TOUCH_BUTTON_PRIMARY,
                opacity:
                  busy || !selectedMother || isSelectedMotherQuarantined
                    ? 0.55
                    : 1,
                cursor:
                  busy || !selectedMother || isSelectedMotherQuarantined
                    ? 'not-allowed'
                    : 'pointer',
              }}
            >
              {busy ? 'Propagating...' : 'Tap 3: Spawn Clone Tray & Mint QR'}
            </button>

            {lastLabelBundle && lastSpawnedLotId && (
              <>
                <a
                  href={`/api/cannabis/propagation?view=label&lotId=${encodeURIComponent(lastSpawnedLotId)}&format=pdf`}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="print-qr-pdf-btn"
                  style={TOUCH_BUTTON_SECONDARY}
                >
                  Print QR Tag Sheet (PDF)
                </a>
                <a
                  href={`/api/cannabis/propagation?view=label&lotId=${encodeURIComponent(lastSpawnedLotId)}&format=zpl`}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="print-zpl-btn"
                  style={TOUCH_BUTTON_SECONDARY}
                >
                  Download Zebra ZPL
                </a>
              </>
            )}
          </div>
        </form>

        {lastLabelBundle && (
          <div
            data-testid="label-bundle-preview"
            style={{
              marginTop: '14px',
              padding: '12px',
              backgroundColor: '#F8FAFC',
              border: '2px solid #334155',
              borderRadius: '8px',
            }}
          >
            <p style={{ margin: '0 0 6px', fontWeight: 800 }}>
              Generated Label Ready: {lastLabelBundle.code} (
              {lastLabelBundle.gridPreset} · {lastLabelBundle.punchStyle})
            </p>
            <pre
              data-testid="zpl-preview-text"
              style={{
                margin: 0,
                fontSize: '12px',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-all',
              }}
            >
              {lastLabelBundle.zpl}
            </pre>
          </div>
        )}
      </section>

      {/* Register Mother Plant */}
      <section
        aria-label="Register Mother Plant"
        style={{
          padding: '20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #0F172A',
          borderRadius: '12px',
          marginBottom: '20px',
        }}
      >
        <h2 style={{ marginTop: 0, fontSize: '20px', fontWeight: 800 }}>
          Register Mother Plant Lot
        </h2>

        <form
          onSubmit={(e) => {
            void handleRegisterMother(e);
          }}
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '12px',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span style={{ fontWeight: 700 }}>Strain Source</span>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="button"
                onClick={() => setMotherStrainMode('EXISTING')}
                style={{
                  ...TOUCH_BUTTON_SECONDARY,
                  flex: 1,
                  backgroundColor:
                    motherStrainMode === 'EXISTING' ? '#1E40AF' : '#FFFFFF',
                  color: motherStrainMode === 'EXISTING' ? '#FFFFFF' : '#0F172A',
                }}
              >
                Existing
              </button>
              <button
                type="button"
                onClick={() => setMotherStrainMode('NEW')}
                style={{
                  ...TOUCH_BUTTON_SECONDARY,
                  flex: 1,
                  backgroundColor:
                    motherStrainMode === 'NEW' ? '#1E40AF' : '#FFFFFF',
                  color: motherStrainMode === 'NEW' ? '#FFFFFF' : '#0F172A',
                }}
              >
                New Strain
              </button>
            </div>
          </div>

          {motherStrainMode === 'EXISTING' ? (
            <label
              style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}
            >
              <span style={{ fontWeight: 700 }}>Cultivar / Strain</span>
              <select
                aria-label="Existing Strain"
                data-testid="mother-strain-select"
                value={motherStrainId}
                onChange={(e) => setMotherStrainId(e.target.value)}
                style={TOUCH_INPUT_STYLE}
              >
                <option value="">-- Select strain --</option>
                {strains.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <>
              <label
                style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}
              >
                <span style={{ fontWeight: 700 }}>New Strain Name</span>
                <input
                  type="text"
                  aria-label="New Strain Name"
                  data-testid="new-strain-name-input"
                  value={newStrainName}
                  onChange={(e) => setNewStrainName(e.target.value)}
                  placeholder="e.g. Pink Kush"
                  style={TOUCH_INPUT_STYLE}
                />
              </label>
              <label
                style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}
              >
                <span style={{ fontWeight: 700 }}>Lineage (Optional)</span>
                <input
                  type="text"
                  aria-label="New Strain Lineage"
                  value={newStrainLineage}
                  onChange={(e) => setNewStrainLineage(e.target.value)}
                  placeholder="OG Kush Phenotype"
                  style={TOUCH_INPUT_STYLE}
                />
              </label>
            </>
          )}

          <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span style={{ fontWeight: 700 }}>Mother Plant Count</span>
            <input
              type="number"
              min={1}
              aria-label="Mother Plant Count"
              value={motherPlantCount}
              onChange={(e) => setMotherPlantCount(e.target.value)}
              style={TOUCH_INPUT_STYLE}
            />
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span style={{ fontWeight: 700 }}>Initial Pathogen Status</span>
            <select
              aria-label="Initial Pathogen Status"
              data-testid="mother-pathogen-select"
              value={motherPathogenStatus}
              onChange={(e) =>
                setMotherPathogenStatus(
                  e.target.value as CannabisPathogenStatus,
                )
              }
              style={TOUCH_INPUT_STYLE}
            >
              <option value="CLEAN">CLEAN</option>
              <option value="UNTESTED">UNTESTED</option>
              <option value="PENDING_LAB">PENDING_LAB</option>
              <option value="QUARANTINED_POSITIVE">QUARANTINED_POSITIVE</option>
            </select>
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span style={{ fontWeight: 700 }}>Mother Location Barcode</span>
            <input
              type="text"
              aria-label="Mother Location Barcode"
              data-testid="mother-location-input"
              list="brock-locations-datalist"
              value={motherLocationBarcode}
              onChange={(e) => setMotherLocationBarcode(e.target.value)}
              placeholder="BROCK-PROP-R1-T2"
              style={TOUCH_INPUT_STYLE}
            />
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <span style={{ fontWeight: 700 }}>Canopy Area (cm²)</span>
            <input
              type="number"
              min={0}
              aria-label="Mother Canopy Area SqCm"
              value={motherCanopySqCm}
              onChange={(e) => setMotherCanopySqCm(e.target.value)}
              style={TOUCH_INPUT_STYLE}
            />
          </label>

          <div style={{ gridColumn: '1 / -1' }}>
            <button
              type="submit"
              data-testid="register-mother-submit"
              disabled={busy}
              style={TOUCH_BUTTON_PRIMARY}
            >
              Register Mother Plant
            </button>
          </div>
        </form>
      </section>

      {/* Active Lots & Relocate */}
      <section
        aria-label="Active Cultivation Lots"
        style={{
          padding: '20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #0F172A',
          borderRadius: '12px',
        }}
      >
        <h2 style={{ marginTop: 0, fontSize: '20px', fontWeight: 800 }}>
          Active Nursery Lots ({activeLots.length})
        </h2>

        {activeLots.length > 0 && (
          <form
            onSubmit={(e) => {
              void handleRelocateLot(e);
            }}
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
              gap: '12px',
              marginBottom: '16px',
              padding: '12px',
              backgroundColor: '#F8FAFC',
              borderRadius: '8px',
              border: '1px solid #CBD5E1',
            }}
          >
            <label
              style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}
            >
              <span style={{ fontWeight: 700 }}>Lot to Relocate</span>
              <select
                aria-label="Lot to Relocate"
                value={relocateLotId}
                onChange={(e) => setRelocateLotId(e.target.value)}
                style={TOUCH_INPUT_STYLE}
              >
                {activeLots.map((lot) => (
                  <option key={lot.id} value={lot.id}>
                    {lot.lotBarcode} ({lot.lotStage} · {lot.roomCode ?? 'N/A'})
                  </option>
                ))}
              </select>
            </label>

            <label
              style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}
            >
              <span style={{ fontWeight: 700 }}>New BROCK Location</span>
              <input
                type="text"
                aria-label="Relocate Destination Barcode"
                list="brock-locations-datalist"
                value={relocateLocationBarcode}
                onChange={(e) => setRelocateLocationBarcode(e.target.value)}
                style={TOUCH_INPUT_STYLE}
              />
            </label>

            <div style={{ display: 'flex', alignItems: 'flex-end' }}>
              <button
                type="submit"
                disabled={busy}
                data-testid="move-location-submit"
                style={{ ...TOUCH_BUTTON_SECONDARY, width: '100%' }}
              >
                Move Lot Location
              </button>
            </div>
          </form>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {activeLots.map((lot) => (
            <div
              key={lot.id}
              data-testid={`active-lot-row-${lot.lotBarcode}`}
              style={{
                padding: '12px',
                border: '2px solid #334155',
                borderRadius: '8px',
                display: 'flex',
                flexWrap: 'wrap',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '10px',
              }}
            >
              <div>
                <strong>{lot.lotBarcode}</strong> · {lot.strainName} ·{' '}
                {lot.lotStage} · {lot.discreteUnits} plants · Room{' '}
                {lot.roomCode ?? 'UNASSIGNED'} ·{' '}
                {lot.canopyAreaSqmFormatted
                  ? `${lot.canopyAreaSqmFormatted} m²`
                  : '0.0000 m²'}
                {lot.parentMotherLotBarcode && (
                  <span> · Mother: {lot.parentMotherLotBarcode}</span>
                )}
              </div>

              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <a
                  href={`/api/cannabis/propagation?view=label&lotId=${encodeURIComponent(lot.id)}&format=pdf`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={TOUCH_BUTTON_SECONDARY}
                >
                  QR PDF
                </a>
                <a
                  href={`/api/cannabis/propagation?view=label&lotId=${encodeURIComponent(lot.id)}&format=zpl`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={TOUCH_BUTTON_SECONDARY}
                >
                  ZPL
                </a>
              </div>
            </div>
          ))}
        </div>
      </section>

      <datalist id="brock-locations-datalist">
        {locations.map((loc) => (
          <option key={loc.id} value={loc.fullQrBarcode} />
        ))}
      </datalist>
    </main>
  );
}
