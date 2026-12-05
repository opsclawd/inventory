'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { CannabisDestructionStream, UserRole } from '@prisma/client';
import { QrScannerInput } from '@/app/components/QrScannerInput';
import { R2PresignedUploader } from '@/app/components/R2PresignedUploader';
import type {
  CannabisDestructionLogSummary,
  DestructionOverviewResult,
  DestructionWitnessCandidate,
  ProductionLotSummary,
} from '@/modules/cannabis-compliance/production-and-destruction/production-and-destruction.contracts';

export interface DestructionClientProps {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly actorUserId: string;
  readonly actorRole: UserRole;
  readonly aal: 'aal1' | 'aal2';
  readonly initialOverview?: DestructionOverviewResult;
}

const STREAM_DESCRIPTIONS: Readonly<
  Record<
    CannabisDestructionStream,
    { readonly title: string; readonly ruleSummary: string }
  >
> = {
  CULTIVATION_WASTE: {
    title: 'CULTIVATION_WASTE (Leaves / Shoots / Stems)',
    ruleSummary: '0 witnesses · 0 s. 229 records · 0 CTLS reporting',
  },
  WHOLE_PLANTS: {
    title: 'WHOLE_PLANTS (Mother / Clone / Vegetative)',
    ruleSummary:
      '1 distinct witness · Plant count > 0 · Private R2 evidence photo',
  },
  OTHER_CANNABIS: {
    title: 'OTHER_CANNABIS (Flower / Trim / Extracts / Packaged)',
    ruleSummary:
      '1 distinct witness · Net mass (0.1g) > 0 · Private R2 evidence photo (+ optional 2nd witness if excise-stamped)',
  },
};

const PLANT_STAGE_SET = new Set([
  'MOTHER_PLANT',
  'CLONE_TRAY',
  'VEGETATIVE_BATCH',
]);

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

function generateClientUuid(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-000000000001';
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

export function DestructionClient({
  organizationName,
  actorUserId,
  actorRole,
  aal,
  initialOverview,
}: DestructionClientProps): React.ReactElement {
  const [stream, setStream] =
    useState<CannabisDestructionStream>('CULTIVATION_WASTE');
  const [logs, setLogs] = useState<readonly CannabisDestructionLogSummary[]>(
    initialOverview?.logs ?? [],
  );
  const [lots, setLots] = useState<readonly ProductionLotSummary[]>(
    initialOverview?.lots ?? [],
  );
  const [witnessCandidates, setWitnessCandidates] = useState<
    readonly DestructionWitnessCandidate[]
  >(initialOverview?.witnessCandidates ?? []);
  const [requireSecondWitnessOnExcise, setRequireSecondWitnessOnExcise] =
    useState<boolean>(
      initialOverview?.requireSecondWitnessForExciseStampedDestruction ??
        false,
    );

  const [selectedLotId, setSelectedLotId] = useState<string>(
    initialOverview?.lots[0]?.id ?? '',
  );
  const [destroyedPlantCount, setDestroyedPlantCount] = useState<string>('1');
  const [destroyedNetMass, setDestroyedNetMass] = useState<string>('1000');
  const [destroyedFlowerMass, setDestroyedFlowerMass] = useState<string>('');
  const [destroyedNonFlowerMass, setDestroyedNonFlowerMass] =
    useState<string>('');
  const [destroyedThcMg, setDestroyedThcMg] = useState<string>('');
  const [destroyedDiscreteUnits, setDestroyedDiscreteUnits] =
    useState<string>('');
  const [destructionReason, setDestructionReason] = useState<string>('');
  const [destructionMethod, setDestructionMethod] = useState<string>(
    'Compost / Grinding & Rendering Unusable',
  );
  const [attestationStatement, setAttestationStatement] = useState<string>('');
  const [witnessUserId, setWitnessUserId] = useState<string>('');
  const [secondWitnessUserId, setSecondWitnessUserId] = useState<string>('');
  const [isExciseStamped, setIsExciseStamped] = useState<boolean>(false);
  const [evidencePhotoStorageKey, setEvidencePhotoStorageKey] =
    useState<string>('');

  const [loading, setLoading] = useState(!initialOverview);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    readonly tone: 'SUCCESS' | 'ERROR' | 'WARNING';
    readonly message: string;
  } | null>(null);

  const refreshOverview = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch('/api/cannabis/destruction', {
        method: 'GET',
        cache: 'no-store',
      });
      const json = (await response.json()) as DestructionOverviewResult;
      if (!response.ok) {
        setFeedback({
          tone: 'ERROR',
          message: extractApiErrorMessage(
            json,
            'Failed to load cannabis destruction overview.',
          ),
        });
        return;
      }
      setLogs(json.logs);
      setLots(json.lots);
      setWitnessCandidates(json.witnessCandidates);
      setRequireSecondWitnessOnExcise(
        json.requireSecondWitnessForExciseStampedDestruction,
      );
      setSelectedLotId((prev) => prev || json.lots[0]?.id || '');
    } catch {
      setFeedback({
        tone: 'ERROR',
        message: 'Network error loading destruction overview.',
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

  const eligibleLots = useMemo(() => {
    if (stream === 'WHOLE_PLANTS') {
      return lots.filter(
        (l) => PLANT_STAGE_SET.has(l.lotStage) && l.trackingUnit === 'PLANTS',
      );
    }
    if (stream === 'OTHER_CANNABIS') {
      return lots.filter(
        (l) =>
          !(PLANT_STAGE_SET.has(l.lotStage) && l.trackingUnit === 'PLANTS'),
      );
    }
    return lots;
  }, [lots, stream]);

  const selectedLot = useMemo(
    () =>
      eligibleLots.find((l) => l.id === selectedLotId) ??
      eligibleLots[0] ??
      null,
    [eligibleLots, selectedLotId],
  );

  const distinctWitnessOptions = useMemo(
    () =>
      witnessCandidates.filter(
        (w) => w.userId.toLowerCase() !== actorUserId.toLowerCase(),
      ),
    [actorUserId, witnessCandidates],
  );

  const handleLotScan = useCallback(
    (payload: { readonly code: string }) => {
      const normalized = payload.code.trim().toUpperCase();
      const match = lots.find(
        (l) => l.lotBarcode.toUpperCase() === normalized,
      );
      if (!match) {
        setFeedback({
          tone: 'WARNING',
          message: `Scanned lot "${normalized}" not found.`,
        });
        return;
      }
      setSelectedLotId(match.id);
      setFeedback({
        tone: 'SUCCESS',
        message: `Selected lot ${match.lotBarcode} (${match.lotStage}).`,
      });
    },
    [lots],
  );

  const handleViewWitnessPhoto = useCallback(async (storageKey: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      const params = new URLSearchParams({
        key: storageKey,
        ttlSeconds: '900',
      });
      const response = await fetch(
        `/api/storage/presign-download?${params.toString()}`,
        { method: 'GET', cache: 'no-store' },
      );
      const json = await response.json();
      if (!response.ok) {
        setFeedback({
          tone: 'ERROR',
          message: extractApiErrorMessage(
            json,
            'Failed to generate presigned witness photo URL.',
          ),
        });
        return;
      }
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(json.presignedUrl, '_blank', 'noopener,noreferrer');
      }
      setFeedback({
        tone: 'SUCCESS',
        message: `Issued audited ${json.expiresInSeconds}s presigned URL for witness photo.`,
      });
    } catch {
      setFeedback({
        tone: 'ERROR',
        message: 'Network error generating presigned witness photo URL.',
      });
    } finally {
      setBusy(false);
    }
  }, []);

  const handleSubmitDestruction = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!selectedLot) return;
      setBusy(true);
      setFeedback(null);
      try {
        const key = generateClientUuid();
        const payload: Record<string, unknown> = {
          action: 'record-destruction',
          idempotencyKey: key,
          lotId: selectedLot.id,
          destructionStream: stream,
          destructionReason: destructionReason.trim(),
          destructionMethod: destructionMethod.trim(),
          ...(evidencePhotoStorageKey.trim()
            ? { evidencePhotoStorageKey: evidencePhotoStorageKey.trim() }
            : {}),
        };

        if (stream === 'WHOLE_PLANTS') {
          payload.destroyedPlantCount = Number.parseInt(
            destroyedPlantCount.trim() || '0',
            10,
          );
          payload.witnessUserId = witnessUserId || null;
          if (attestationStatement.trim()) {
            payload.attestationStatement = attestationStatement.trim();
          }
        } else if (stream === 'OTHER_CANNABIS') {
          payload.destroyedNetMassTenthGrams = destroyedNetMass.trim();
          if (destroyedFlowerMass.trim()) {
            payload.destroyedFlowerMassTenthGrams = destroyedFlowerMass.trim();
          }
          if (destroyedNonFlowerMass.trim()) {
            payload.destroyedNonFlowerMassTenthGrams =
              destroyedNonFlowerMass.trim();
          }
          if (destroyedThcMg.trim()) {
            payload.destroyedTotalThcMg = destroyedThcMg.trim();
          }
          if (destroyedDiscreteUnits.trim()) {
            payload.destroyedDiscreteUnits = Number.parseInt(
              destroyedDiscreteUnits.trim(),
              10,
            );
          }
          payload.witnessUserId = witnessUserId || null;
          payload.isExciseStamped = isExciseStamped;
          if (secondWitnessUserId) {
            payload.secondWitnessUserId = secondWitnessUserId;
          }
          if (attestationStatement.trim()) {
            payload.attestationStatement = attestationStatement.trim();
          }
        }

        const response = await fetch('/api/cannabis/destruction', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': key,
          },
          body: JSON.stringify(payload),
        });
        const json = await response.json();
        if (!response.ok) {
          setFeedback({
            tone: 'ERROR',
            message: extractApiErrorMessage(
              json,
              'Failed to record cannabis destruction.',
            ),
          });
          return;
        }
        setFeedback({
          tone: 'SUCCESS',
          message: `Recorded ${stream} destruction log for ${selectedLot.lotBarcode}.`,
        });
        await refreshOverview();
      } catch {
        setFeedback({
          tone: 'ERROR',
          message: 'Network error recording cannabis destruction.',
        });
      } finally {
        setBusy(false);
      }
    },
    [
      attestationStatement,
      destroyedDiscreteUnits,
      destroyedFlowerMass,
      destroyedNetMass,
      destroyedNonFlowerMass,
      destroyedPlantCount,
      destroyedThcMg,
      destructionMethod,
      destructionReason,
      evidencePhotoStorageKey,
      isExciseStamped,
      refreshOverview,
      secondWitnessUserId,
      selectedLot,
      stream,
      witnessUserId,
    ],
  );

  return (
    <main
      data-testid="cannabis-destruction-root"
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
          FR-CAN-03 · SOR/2025-45 · {organizationName} · Role: {actorRole} ({aal}
          )
        </p>
        <h1 style={{ margin: 0, fontSize: '24px', fontWeight: 800 }}>
          Post-2025 3-Stream Cannabis Destruction Ledger
        </h1>
      </header>

      {feedback && (
        <div
          role={feedback.tone === 'ERROR' ? 'alert' : 'status'}
          data-testid="destruction-feedback"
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

      {/* Stream Selector Pills */}
      <section
        aria-label="SOR/2025-45 3-Stream Selector"
        style={{
          padding: '20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #0F172A',
          borderRadius: '12px',
          marginBottom: '18px',
        }}
      >
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
            gap: '10px',
            marginBottom: '16px',
          }}
        >
          {(
            [
              'CULTIVATION_WASTE',
              'WHOLE_PLANTS',
              'OTHER_CANNABIS',
            ] as const
          ).map((s) => {
            const active = stream === s;
            return (
              <button
                key={s}
                type="button"
                data-testid={`stream-pill-${s}`}
                onClick={() => setStream(s)}
                style={{
                  minHeight: '56px',
                  minWidth: '56px',
                  padding: '12px',
                  textAlign: 'left',
                  borderRadius: '10px',
                  border: active ? '3px solid #14532D' : '2px solid #334155',
                  backgroundColor: active ? '#14532D' : '#F8FAFC',
                  color: active ? '#FFFFFF' : '#0F172A',
                  cursor: 'pointer',
                }}
              >
                <div style={{ fontWeight: 800, fontSize: '15px' }}>
                  {STREAM_DESCRIPTIONS[s].title}
                </div>
                <div style={{ fontSize: '13px', fontWeight: 600 }}>
                  {STREAM_DESCRIPTIONS[s].ruleSummary}
                </div>
              </button>
            );
          })}
        </div>

        <div style={{ marginBottom: '14px' }}>
          <QrScannerInput
            label="Scan Target Lot QR"
            placeholder="LOT-2026-XXXXXXXX"
            disabled={busy || loading}
            onScan={handleLotScan}
          />
        </div>

        <form onSubmit={handleSubmitDestruction}>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
              gap: '12px',
              marginBottom: '14px',
            }}
          >
            <label style={{ fontWeight: 700 }}>
              Target Lot ({eligibleLots.length} eligible)
              <select
                data-testid="destruction-lot-select"
                value={selectedLot?.id ?? ''}
                onChange={(e) => setSelectedLotId(e.target.value)}
                style={TOUCH_INPUT_STYLE}
              >
                {eligibleLots.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.lotBarcode} ({l.lotStage},{' '}
                    {l.trackingUnit === 'PLANTS'
                      ? `${l.discreteUnits} plants`
                      : `${l.netMassTenthGrams} 0.1g / ${l.discreteUnits} units`}
                    )
                  </option>
                ))}
              </select>
            </label>

            {stream === 'WHOLE_PLANTS' && (
              <label style={{ fontWeight: 700 }}>
                Destroyed Plant Count (&gt; 0)
                <input
                  type="number"
                  min={1}
                  data-testid="destruction-plant-count-input"
                  value={destroyedPlantCount}
                  onChange={(e) => setDestroyedPlantCount(e.target.value)}
                  style={TOUCH_INPUT_STYLE}
                />
              </label>
            )}

            {stream === 'OTHER_CANNABIS' && (
              <>
                <label style={{ fontWeight: 700 }}>
                  Destroyed Net Mass (tenth-grams, 0.1g)
                  <input
                    type="text"
                    data-testid="destruction-net-mass-input"
                    value={destroyedNetMass}
                    onChange={(e) => setDestroyedNetMass(e.target.value)}
                    style={TOUCH_INPUT_STYLE}
                  />
                </label>
                {selectedLot?.lotStage === 'PACKAGED_RETAIL_UNIT' && (
                  <label style={{ fontWeight: 700 }}>
                    Destroyed Packaged Discrete Units (required &gt; 0)
                    <input
                      type="number"
                      min={1}
                      data-testid="destruction-discrete-units-input"
                      value={destroyedDiscreteUnits}
                      onChange={(e) =>
                        setDestroyedDiscreteUnits(e.target.value)
                      }
                      style={TOUCH_INPUT_STYLE}
                    />
                  </label>
                )}
                <label style={{ fontWeight: 700 }}>
                  Destroyed Flower Mass (0.1g, optional)
                  <input
                    type="text"
                    value={destroyedFlowerMass}
                    onChange={(e) => setDestroyedFlowerMass(e.target.value)}
                    style={TOUCH_INPUT_STYLE}
                  />
                </label>
                <label style={{ fontWeight: 700 }}>
                  Destroyed Non-Flower Mass (0.1g, optional)
                  <input
                    type="text"
                    value={destroyedNonFlowerMass}
                    onChange={(e) => setDestroyedNonFlowerMass(e.target.value)}
                    style={TOUCH_INPUT_STYLE}
                  />
                </label>
                <label style={{ fontWeight: 700 }}>
                  Destroyed Total THC (mg, extract partial)
                  <input
                    type="text"
                    value={destroyedThcMg}
                    onChange={(e) => setDestroyedThcMg(e.target.value)}
                    style={TOUCH_INPUT_STYLE}
                  />
                </label>
              </>
            )}

            {stream !== 'CULTIVATION_WASTE' && (
              <label style={{ fontWeight: 700 }}>
                Employee Witness (distinct from actor)
                <select
                  data-testid="destruction-witness-select"
                  value={witnessUserId}
                  onChange={(e) => setWitnessUserId(e.target.value)}
                  style={TOUCH_INPUT_STYLE}
                >
                  <option value="">Select distinct witness...</option>
                  {distinctWitnessOptions.map((w) => (
                    <option key={w.userId} value={w.userId}>
                      {w.fullName} ({w.role})
                    </option>
                  ))}
                </select>
              </label>
            )}

            {stream === 'OTHER_CANNABIS' && (
              <>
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
                    checked={isExciseStamped}
                    onChange={(e) => setIsExciseStamped(e.target.checked)}
                    style={{ width: '24px', height: '24px' }}
                  />
                  Excise-Stamped Goods
                  {requireSecondWitnessOnExcise
                    ? ' (2nd Witness Required)'
                    : ''}
                </label>
                {isExciseStamped && (
                  <label style={{ fontWeight: 700 }}>
                    Second Witness (optional/policy)
                    <select
                      value={secondWitnessUserId}
                      onChange={(e) => setSecondWitnessUserId(e.target.value)}
                      style={TOUCH_INPUT_STYLE}
                    >
                      <option value="">None</option>
                      {distinctWitnessOptions
                        .filter((w) => w.userId !== witnessUserId)
                        .map((w) => (
                          <option key={w.userId} value={w.userId}>
                            {w.fullName} ({w.role})
                          </option>
                        ))}
                    </select>
                  </label>
                )}
              </>
            )}

            <label style={{ fontWeight: 700 }}>
              Destruction Reason
              <input
                type="text"
                data-testid="destruction-reason-input"
                value={destructionReason}
                onChange={(e) => setDestructionReason(e.target.value)}
                placeholder="e.g., HLVd positive cull / spent rosin puck"
                style={TOUCH_INPUT_STYLE}
              />
            </label>
            <label style={{ fontWeight: 700 }}>
              Destruction Method
              <input
                type="text"
                data-testid="destruction-method-input"
                value={destructionMethod}
                onChange={(e) => setDestructionMethod(e.target.value)}
                style={TOUCH_INPUT_STYLE}
              />
            </label>
          </div>

          {stream !== 'CULTIVATION_WASTE' && (
            <div style={{ marginBottom: '14px' }}>
              <label
                style={{
                  display: 'block',
                  fontWeight: 700,
                  marginBottom: '10px',
                }}
              >
                s. 229 Witness Attestation Statement (optional, max 1,000 chars)
                <textarea
                  data-testid="destruction-attestation-input"
                  value={attestationStatement}
                  onChange={(e) => setAttestationStatement(e.target.value)}
                  rows={2}
                  style={{ ...TOUCH_INPUT_STYLE, minHeight: '80px' }}
                />
              </label>

              {selectedLot ? (
                <R2PresignedUploader
                  domain="destruction"
                  entityId={selectedLot.id}
                  label="Private R2 Evidence Photo (Required for WHOLE_PLANTS & OTHER_CANNABIS)"
                  disabled={busy}
                  testId="destruction-photo-input"
                  onUploadComplete={(result) => {
                    setEvidencePhotoStorageKey(result.storageKey);
                    setFeedback({
                      tone: 'SUCCESS',
                      message: `Evidence photo uploaded to private R2 (${result.storageKey}).`,
                    });
                  }}
                  onUploadError={(message) =>
                    setFeedback({ tone: 'ERROR', message })
                  }
                />
              ) : null}
              {evidencePhotoStorageKey && (
                <p
                  data-testid="uploaded-photo-key"
                  style={{ margin: '6px 0 0', fontWeight: 700, color: '#14532D' }}
                >
                  Attached R2 Key: {evidencePhotoStorageKey}
                </p>
              )}
            </div>
          )}

          <button
            type="submit"
            data-testid="record-destruction-submit"
            disabled={busy || loading || !selectedLot}
            style={TOUCH_BUTTON_PRIMARY}
          >
            Record Immutable {stream} Destruction
          </button>
        </form>
      </section>

      {/* Immutable Destruction Log Ledger */}
      <section
        aria-label="Immutable Destruction Log Ledger"
        style={{
          padding: '20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #0F172A',
          borderRadius: '12px',
        }}
      >
        <h2 style={{ marginTop: 0, fontSize: '18px', fontWeight: 800 }}>
          Immutable Destruction Log Ledger ({logs.length})
        </h2>
        {logs.length === 0 ? (
          <p style={{ fontWeight: 600, color: '#475569' }}>
            No cannabis destruction logs recorded yet.
          </p>
        ) : (
          <div style={{ display: 'grid', gap: '10px' }}>
            {logs.map((log) => (
              <div
                key={log.id}
                data-testid={`destruction-log-${log.id}`}
                style={{
                  padding: '12px',
                  border: '2px solid #334155',
                  borderRadius: '8px',
                  backgroundColor: '#F8FAFC',
                }}
              >
                <p style={{ margin: '0 0 4px', fontWeight: 800 }}>
                  {log.destructionStream} · {log.lotBarcode} ({log.lotStage}) ·{' '}
                  {log.destroyedAt}
                </p>
                <p style={{ margin: '0 0 4px', fontSize: '14px', fontWeight: 600 }}>
                  Reason: {log.destructionReason} · Method:{' '}
                  {log.destructionMethod}
                  {log.destroyedPlantCount !== null
                    ? ` · Plants: ${log.destroyedPlantCount}`
                    : ''}
                  {log.destroyedNetMassTenthGrams !== null
                    ? ` · Net Mass: ${log.destroyedNetMassTenthGrams} 0.1g (${log.destroyedNetMassKg} kg)`
                    : ''}
                </p>
                {log.attestationStatement && (
                  <p
                    style={{
                      margin: 0,
                      fontSize: '13px',
                      fontWeight: 700,
                      color: '#14532D',
                    }}
                  >
                    s. 229 Attestation: {log.attestationStatement}
                  </p>
                )}
                {log.evidencePhotoStorageKey && (
                  <div style={{ marginTop: '8px' }}>
                    <button
                      type="button"
                      data-testid={`view-witness-photo-${log.id}`}
                      onClick={() =>
                        void handleViewWitnessPhoto(
                          log.evidencePhotoStorageKey!,
                        )
                      }
                      disabled={busy}
                      style={{
                        minHeight: '44px',
                        padding: '8px 14px',
                        fontSize: '14px',
                        fontWeight: 700,
                        backgroundColor: '#FFFFFF',
                        color: '#0F172A',
                        border: '2px solid #0F172A',
                        borderRadius: '8px',
                        cursor: 'pointer',
                      }}
                    >
                      View Witness Photo (900s Presigned)
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}
