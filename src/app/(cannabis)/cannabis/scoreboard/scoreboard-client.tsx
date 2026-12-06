'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { UserRole } from '@prisma/client';
import { R2PresignedUploader } from '@/app/components/R2PresignedUploader';
import type {
  BuyoutScoreboardSnapshot,
  Gate2Recommendation,
  RoomScoreboardCard,
} from '@/modules/cannabis-compliance/commercial-scoreboard/scoreboard.contracts';
import {
  formatBpsPct,
  formatCadMinor,
  formatCostPerGramCad,
} from '@/modules/cannabis-compliance/commercial-scoreboard/scoreboard.formatters';

export interface ScoreboardClientProps {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly actorUserId: string;
  readonly actorRole: UserRole;
  readonly isSummaryOnly: boolean;
  readonly initialSnapshot?: BuyoutScoreboardSnapshot;
  readonly endpointUrl?: string;
  readonly fetchFn?: typeof fetch;
}

const TOUCH_INPUT_STYLE: React.CSSProperties = {
  minHeight: '56px',
  minWidth: '56px',
  padding: '12px 14px',
  fontSize: '16px',
  fontWeight: 700,
  backgroundColor: '#FFFFFF',
  color: '#0F172A',
  border: '2px solid #0F172A',
  borderRadius: '8px',
  boxSizing: 'border-box',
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
  textDecoration: 'none',
  gap: '8px',
};

const TOUCH_BUTTON_SECONDARY: React.CSSProperties = {
  minHeight: '56px',
  minWidth: '56px',
  padding: '12px 18px',
  fontSize: '15px',
  fontWeight: 700,
  backgroundColor: '#FFFFFF',
  color: '#0F172A',
  border: '2px solid #0F172A',
  borderRadius: '8px',
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  textDecoration: 'none',
  gap: '8px',
};

const TOUCH_BUTTON_DISABLED: React.CSSProperties = {
  minHeight: '56px',
  minWidth: '56px',
  padding: '12px 18px',
  fontSize: '14px',
  fontWeight: 700,
  backgroundColor: '#E2E8F0',
  color: '#475569',
  border: '2px solid #94A3B8',
  borderRadius: '8px',
  cursor: 'not-allowed',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '8px',
};

function formatGramsPerUnitTenths(tenthsStr: string | null, unit: string): string {
  if (tenthsStr === null) {
    return 'N/A';
  }
  const tenths = Number(tenthsStr);
  if (!Number.isFinite(tenths)) {
    return 'N/A';
  }
  return `${(tenths / 10).toFixed(1)} ${unit}`;
}

function getRecommendationBadgeStyle(rec: Gate2Recommendation): {
  readonly bg: string;
  readonly fg: string;
  readonly border: string;
  readonly label: string;
} {
  switch (rec) {
    case 'GO':
      return {
        bg: '#DCFCE7',
        fg: '#14532D',
        border: '#166534',
        label: 'GATE-2: GO',
      };
    case 'CONDITIONAL_REVIEW':
      return {
        bg: '#FEF3C7',
        fg: '#78350F',
        border: '#B45309',
        label: 'GATE-2: CONDITIONAL REVIEW',
      };
    case 'NO_GO':
      return {
        bg: '#FEE2E2',
        fg: '#7F1D1D',
        border: '#991B1B',
        label: 'GATE-2: NO-GO',
      };
    default:
      return {
        bg: '#F1F5F9',
        fg: '#334155',
        border: '#64748B',
        label: 'GATE-2: INSUFFICIENT DATA',
      };
  }
}

function extractApiError(body: unknown, fallback: string): string {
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

function RoomCard({
  room,
  targetMoisturePctBps,
}: {
  readonly room: RoomScoreboardCard;
  readonly targetMoisturePctBps: number;
}): React.ReactElement {
  return (
    <article
      data-testid={`room-card-${room.roomCode}`}
      style={{
        backgroundColor: '#FFFFFF',
        border: '2px solid #0F172A',
        borderRadius: '12px',
        padding: '16px',
        display: 'grid',
        gap: '10px',
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '8px',
          flexWrap: 'wrap',
        }}
      >
        <div>
          <h3 style={{ margin: 0, fontSize: '19px', fontWeight: 900, color: '#0F172A' }}>
            {room.displayName} ({room.roomCode})
          </h3>
          <div style={{ fontSize: '13px', fontWeight: 700, color: '#334155' }}>
            {room.fixtureCount > 0 ? `${room.fixtureCount} Lights` : 'No Light Spec'} |{' '}
            {room.canopySqFt !== null ? `${room.canopySqFt} sq ft` : 'Canopy N/A'} |{' '}
            {room.eligibleCycleCount}/{room.plannedCyclesBeforeCutoff} Pre-Cutoff Cycles
          </div>
        </div>
        <span
          style={{
            padding: '4px 10px',
            borderRadius: '999px',
            fontSize: '12px',
            fontWeight: 800,
            backgroundColor: room.eligibleCycleCount > 0 ? '#DCFCE7' : '#F1F5F9',
            color: room.eligibleCycleCount > 0 ? '#14532D' : '#334155',
            border: '1px solid #0F172A',
          }}
        >
          {room.eligibleDryFlowerKg} kg Dry
        </span>
      </div>

      <dl
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
          gap: '8px',
          margin: 0,
          fontSize: '14px',
        }}
      >
        <div>
          <dt style={{ color: '#475569', fontWeight: 700 }}>Avg Dry kg / Cycle</dt>
          <dd style={{ margin: 0, fontWeight: 900, color: '#0F172A' }}>
            {room.avgDryKgPerCycle !== null ? `${room.avgDryKgPerCycle} kg` : 'N/A'}
          </dd>
        </div>
        <div>
          <dt style={{ color: '#475569', fontWeight: 700 }}>Grams / Light</dt>
          <dd style={{ margin: 0, fontWeight: 900, color: '#0F172A' }}>
            {formatGramsPerUnitTenths(room.avgGramsPerLightTenths, 'g/light')}
          </dd>
        </div>
        <div>
          <dt style={{ color: '#475569', fontWeight: 700 }}>Grams / Sq Ft</dt>
          <dd style={{ margin: 0, fontWeight: 900, color: '#0F172A' }}>
            {formatGramsPerUnitTenths(room.avgGramsPerSqFtTenths, 'g/sq ft')}
          </dd>
        </div>
        <div>
          <dt style={{ color: '#475569', fontWeight: 700 }}>1st-Pass Microbial</dt>
          <dd style={{ margin: 0, fontWeight: 900, color: '#0F172A' }}>
            {formatBpsPct(room.firstPassMicrobialPassRateBps)} (
            {room.firstPassMicrobialPassCount}/{room.firstPassMicrobialSampleCount})
          </dd>
        </div>
        <div>
          <dt style={{ color: '#475569', fontWeight: 700 }}>Avg THC / Terps</dt>
          <dd style={{ margin: 0, fontWeight: 900, color: '#0F172A' }}>
            {formatBpsPct(room.avgThcPctBps)} / {formatBpsPct(room.avgTerpenePctBps)}
          </dd>
        </div>
        <div>
          <dt style={{ color: '#475569', fontWeight: 700 }}>
            Cure Moisture (Target {formatBpsPct(targetMoisturePctBps)})
          </dt>
          <dd
            style={{
              margin: 0,
              fontWeight: 900,
              color:
                room.isMoistureWithinTargetBand === false
                  ? '#991B1B'
                  : room.isMoistureWithinTargetBand === true
                    ? '#14532D'
                    : '#0F172A',
            }}
          >
            {formatBpsPct(room.avgMoisturePctBps)}
          </dd>
        </div>
      </dl>

      {room.postCutoffCycleCount > 0 || room.inProgressCycleCount > 0 ? (
        <div style={{ fontSize: '12px', fontWeight: 700, color: '#475569' }}>
          Post-Cutoff Projected: {room.postCutoffCycleCount} cycle(s) ({room.postCutoffDryFlowerKg} kg) |
          In-Progress: {room.inProgressCycleCount}
        </div>
      ) : null}
    </article>
  );
}

export function ScoreboardClient(
  props: ScoreboardClientProps,
): React.ReactElement {
  const {
    organizationId,
    organizationName,
    actorRole,
    isSummaryOnly,
    initialSnapshot,
    endpointUrl = '/api/cannabis/scoreboard',
    fetchFn,
  } = props;

  const [snapshot, setSnapshot] = useState<BuyoutScoreboardSnapshot | null>(
    initialSnapshot ?? null,
  );
  const [cutoffInput, setCutoffInput] = useState<string>(
    initialSnapshot?.takeoverCutoffDate ?? '2027-10-31',
  );
  const [loading, setLoading] = useState<boolean>(!initialSnapshot);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef<number>(0);

  const loadScoreboard = useCallback(
    async (requestedCutoff?: string) => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setLoading(true);
      setErrorMsg(null);

      try {
        const doFetch = fetchFn ?? fetch;
        const query = requestedCutoff
          ? `?cutoffDate=${encodeURIComponent(requestedCutoff)}`
          : '';
        const res = await doFetch(`${endpointUrl}${query}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        const body = await res.json();
        if (requestSeqRef.current !== seq) {
          return;
        }
        if (!res.ok) {
          setErrorMsg(extractApiError(body, 'Failed to load scoreboard snapshot.'));
          setLoading(false);
          return;
        }
        const loaded = body as BuyoutScoreboardSnapshot;
        setSnapshot(loaded);
        setCutoffInput(loaded.takeoverCutoffDate);
        setLoading(false);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        if (requestSeqRef.current !== seq) {
          return;
        }
        setErrorMsg(
          err instanceof Error ? err.message : 'Network error loading scoreboard.',
        );
        setLoading(false);
      }
    },
    [endpointUrl, fetchFn],
  );

  useEffect(() => {
    if (!initialSnapshot) {
      void loadScoreboard();
    }
    return () => {
      abortRef.current?.abort();
    };
  }, [initialSnapshot, loadScoreboard, organizationId]);

  const handleApplyCutoff = (e: React.FormEvent) => {
    e.preventDefault();
    void loadScoreboard(cutoffInput.trim());
  };

  const recBadge = getRecommendationBadgeStyle(
    snapshot?.buyoutUnderwriting.gate2Recommendation ?? 'INSUFFICIENT_DATA',
  );

  return (
    <main
      data-testid="cannabis-scoreboard-page"
      style={{
        maxWidth: '1200px',
        margin: '0 auto',
        padding: '20px 16px 48px',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        color: '#0F172A',
        display: 'grid',
        gap: '20px',
      }}
    >
      <header
        style={{
          backgroundColor: '#0F172A',
          color: '#FFFFFF',
          borderRadius: '12px',
          padding: '20px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '16px',
          flexWrap: 'wrap',
        }}
      >
        <div>
          <div style={{ fontSize: '13px', fontWeight: 700, color: '#94A3B8' }}>
            {organizationName} | Role: {actorRole} ({isSummaryOnly ? 'SUMMARY' : 'FULL'})
          </div>
          <h1 style={{ margin: '4px 0', fontSize: '26px', fontWeight: 900 }}>
            Brockville 3-Room 11-Month Takeover &amp; $600k Buyout Scoreboard
          </h1>
          <div style={{ fontSize: '14px', color: '#E2E8F0' }}>
            Rooms 124 / 115 / C | Takeover Chop Cutoff:{' '}
            <strong>{snapshot?.takeoverCutoffDate ?? cutoffInput}</strong> | Licence:{' '}
            <strong>{snapshot?.healthCanadaLicenseNumber ?? 'Pending'}</strong>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <span
            data-testid="gate2-recommendation-badge"
            style={{
              padding: '10px 16px',
              borderRadius: '10px',
              backgroundColor: recBadge.bg,
              color: recBadge.fg,
              border: `2px solid ${recBadge.border}`,
              fontWeight: 900,
              fontSize: '15px',
            }}
          >
            {recBadge.label}
          </span>
        </div>
      </header>

      <section
        aria-label="Cutoff Filter Controls"
        style={{
          backgroundColor: '#F8FAFC',
          border: '2px solid #0F172A',
          borderRadius: '12px',
          padding: '16px',
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'space-between',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <form
          onSubmit={handleApplyCutoff}
          style={{ display: 'flex', alignItems: 'flex-end', gap: '12px', flexWrap: 'wrap' }}
        >
          <label style={{ display: 'grid', gap: '4px', fontWeight: 800, fontSize: '14px' }}>
            Takeover Chop Cutoff Date (UTC)
            <input
              type="date"
              data-testid="input-cutoff-date"
              value={cutoffInput}
              onChange={(e) => setCutoffInput(e.target.value)}
              style={TOUCH_INPUT_STYLE}
            />
          </label>
          <button
            type="submit"
            data-testid="btn-apply-cutoff"
            style={TOUCH_BUTTON_PRIMARY}
          >
            {loading ? 'Refreshing...' : 'Apply Cutoff Date'}
          </button>
        </form>

        <button
          type="button"
          data-testid="btn-refresh-scoreboard"
          onClick={() => void loadScoreboard(cutoffInput.trim())}
          disabled={loading}
          style={TOUCH_BUTTON_SECONDARY}
        >
          Refresh Scoreboard
        </button>
      </section>

      {errorMsg && (
        <div
          role="alert"
          data-testid="scoreboard-error-banner"
          style={{
            backgroundColor: '#FEF2F2',
            border: '2px solid #991B1B',
            color: '#991B1B',
            padding: '14px 16px',
            borderRadius: '10px',
            fontWeight: 800,
          }}
        >
          {errorMsg}
        </div>
      )}

      {snapshot && (
        <>
          {/* 1. $600k Buyout Underwriting Summary */}
          <section
            data-testid="buyout-underwriting-section"
            style={{
              backgroundColor: '#FFFFFF',
              border: '2px solid #0F172A',
              borderRadius: '12px',
              padding: '18px',
              display: 'grid',
              gap: '14px',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
              <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 900 }}>
                $600k Buyout Underwriting &amp; Gate-2 Go/No-Go
              </h2>
              <span style={{ fontSize: '13px', fontWeight: 700, color: '#475569' }}>
                Revenue Basis: {snapshot.buyoutUnderwriting.revenueBasis} (
                {formatCadMinor(snapshot.buyoutUnderwriting.assumedWholesalePricePerGramCadMinor)}/g)
              </span>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                gap: '12px',
              }}
            >
              <div style={{ padding: '12px', backgroundColor: '#F8FAFC', borderRadius: '8px', border: '1px solid #CBD5E1' }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: '#475569' }}>
                  Cumulative Eligible Dry Flower
                </div>
                <div data-testid="kpi-cumulative-dry-kg" style={{ fontSize: '22px', fontWeight: 900 }}>
                  {snapshot.buyoutUnderwriting.cumulativeEligibleDryFlowerKg} kg
                </div>
              </div>

              <div style={{ padding: '12px', backgroundColor: '#F8FAFC', borderRadius: '8px', border: '1px solid #CBD5E1' }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: '#475569' }}>
                  Realized Operating EBITDA (Excl. CapEx)
                </div>
                <div data-testid="kpi-operating-ebitda" style={{ fontSize: '22px', fontWeight: 900 }}>
                  {formatCadMinor(snapshot.buyoutUnderwriting.realizedEligibleOperatingEbitdaCadMinor)}
                </div>
              </div>

              <div style={{ padding: '12px', backgroundColor: '#F8FAFC', borderRadius: '8px', border: '1px solid #CBD5E1' }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: '#475569' }}>
                  Buyout Credit Accumulated / $600k
                </div>
                <div data-testid="kpi-buyout-credit" style={{ fontSize: '22px', fontWeight: 900 }}>
                  {formatCadMinor(snapshot.buyoutUnderwriting.buyoutCreditAccumulatedCadMinor)} (
                  {formatBpsPct(snapshot.buyoutUnderwriting.buyoutCoverageBps)})
                </div>
              </div>

              <div style={{ padding: '12px', backgroundColor: '#F8FAFC', borderRadius: '8px', border: '1px solid #CBD5E1' }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: '#475569' }}>
                  Projected Pre-Cutoff Operating EBITDA
                </div>
                <div style={{ fontSize: '22px', fontWeight: 900 }}>
                  {formatCadMinor(snapshot.buyoutUnderwriting.projectedTotalPreCutoffOperatingEbitdaCadMinor)}
                </div>
              </div>
            </div>

            <div
              style={{
                padding: '12px',
                backgroundColor: '#F0FDF4',
                borderRadius: '8px',
                border: '1px solid #86EFAC',
                display: 'grid',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                <div style={{ fontSize: '13px', fontWeight: 800, color: '#14532D' }}>
                  Actual B2B Wholesale Revenue Loop (Net Pre-Tax, Excl. HST)
                </div>
                <a
                  href="/cannabis/orders"
                  style={{
                    fontSize: '12px',
                    fontWeight: 800,
                    color: '#14532D',
                    textDecoration: 'underline',
                  }}
                >
                  Open B2B Wholesale Orders &rarr;
                </a>
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))',
                  gap: '10px',
                }}
              >
                <div style={{ padding: '10px', backgroundColor: '#FFFFFF', borderRadius: '6px', border: '1px solid #BBF7D0' }}>
                  <div style={{ fontSize: '11px', fontWeight: 700, color: '#475569' }}>
                    Actual Billed Pre-Tax ({snapshot.actualB2bRevenue.orderCount} orders)
                  </div>
                  <div data-testid="kpi-actual-b2b-billed" style={{ fontSize: '18px', fontWeight: 900, color: '#14532D' }}>
                    {formatCadMinor(snapshot.actualB2bRevenue.billedPreTaxCadMinor)}
                  </div>
                </div>
                <div style={{ padding: '10px', backgroundColor: '#FFFFFF', borderRadius: '6px', border: '1px solid #BBF7D0' }}>
                  <div style={{ fontSize: '11px', fontWeight: 700, color: '#475569' }}>
                    Actual Settled Cash (Pro-Rata Pre-Tax)
                  </div>
                  <div data-testid="kpi-actual-b2b-settled" style={{ fontSize: '18px', fontWeight: 900, color: '#14532D' }}>
                    {formatCadMinor(snapshot.actualB2bRevenue.settledPreTaxCadMinor)}
                  </div>
                </div>
                <div style={{ padding: '10px', backgroundColor: '#FFFFFF', borderRadius: '6px', border: '1px solid #BBF7D0' }}>
                  <div style={{ fontSize: '11px', fontWeight: 700, color: '#475569' }}>
                    Outstanding Pre-Tax A/R
                  </div>
                  <div data-testid="kpi-actual-b2b-outstanding" style={{ fontSize: '18px', fontWeight: 900, color: '#0F172A' }}>
                    {formatCadMinor(snapshot.actualB2bRevenue.outstandingPreTaxCadMinor)}
                  </div>
                </div>
                <div style={{ padding: '10px', backgroundColor: '#FFFFFF', borderRadius: '6px', border: '1px solid #BBF7D0' }}>
                  <div style={{ fontSize: '11px', fontWeight: 700, color: '#475569' }}>
                    Flower vs. Clone Split (Pre-Tax)
                  </div>
                  <div style={{ fontSize: '13px', fontWeight: 800, color: '#0F172A' }}>
                    {formatCadMinor(snapshot.actualB2bRevenue.flowerBilledPreTaxCadMinor)} /{' '}
                    {formatCadMinor(snapshot.actualB2bRevenue.cloneBilledPreTaxCadMinor)}
                  </div>
                </div>
              </div>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
                gap: '10px',
              }}
            >
              {snapshot.buyoutUnderwriting.gate2Criteria.map((criterion) => (
                <div
                  key={criterion.criterionCode}
                  data-testid={`gate2-criterion-${criterion.criterionCode}`}
                  style={{
                    padding: '10px 12px',
                    borderRadius: '8px',
                    border: `2px solid ${criterion.passed ? '#166534' : '#94A3B8'}`,
                    backgroundColor: criterion.passed ? '#F0FDF4' : '#F8FAFC',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '8px',
                  }}
                >
                  <div>
                    <div style={{ fontSize: '13px', fontWeight: 800 }}>{criterion.label}</div>
                    <div style={{ fontSize: '12px', color: '#475569' }}>
                      Actual: <strong>{criterion.actualDisplay}</strong> | Target: {criterion.targetDisplay}
                    </div>
                  </div>
                  <span
                    style={{
                      fontSize: '12px',
                      fontWeight: 900,
                      color: criterion.passed ? '#14532D' : '#991B1B',
                    }}
                  >
                    {criterion.passed ? 'PASS' : criterion.evaluated ? 'FAIL' : 'N/A'}
                  </span>
                </div>
              ))}
            </div>
          </section>

          {/* 2. 3-Room Yield & Efficiency Cards */}
          <section data-testid="three-room-section" style={{ display: 'grid', gap: '12px' }}>
            <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 900 }}>
              3-Room Yield, Efficiency &amp; CoA Quality (Room 124, Room 115, Room C)
            </h2>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
                gap: '14px',
              }}
            >
              {snapshot.primaryRooms.map((room) => (
                <RoomCard
                  key={room.roomCode}
                  room={room}
                  targetMoisturePctBps={snapshot.targetCureMoisturePctBps}
                />
              ))}
              {snapshot.unattributedRooms.map((room) => (
                <RoomCard
                  key={room.roomCode}
                  room={room}
                  targetMoisturePctBps={snapshot.targetCureMoisturePctBps}
                />
              ))}
            </div>
          </section>

          {/* 3. True $/g OpEx vs CapEx Cost Ledger */}
          <section
            data-testid="cost-ledger-section"
            style={{
              backgroundColor: '#FFFFFF',
              border: '2px solid #0F172A',
              borderRadius: '12px',
              padding: '18px',
              display: 'grid',
              gap: '12px',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
              <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 900 }}>
                True $/g OpEx vs. CapEx Cost Ledger (shared.Expense)
              </h2>
              <span style={{ fontSize: '13px', fontWeight: 700, color: '#334155' }}>
                GST/HST Registered: {snapshot.costLedger.isGstHstRegistered ? 'YES' : 'NO'} |
                Cross-Cutoff Reversals Netted: {snapshot.costLedger.crossCutoffReversalCount}
              </span>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                gap: '12px',
              }}
            >
              <div style={{ padding: '12px', backgroundColor: '#F0FDF4', borderRadius: '8px', border: '1px solid #166534' }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: '#14532D' }}>
                  Operating OpEx $/g
                </div>
                <div data-testid="kpi-opex-per-gram" style={{ fontSize: '22px', fontWeight: 900 }}>
                  {formatCostPerGramCad(snapshot.costLedger.operatingOpexPerGramCadMinor)}
                </div>
                <div style={{ fontSize: '12px', color: '#334155' }}>
                  Total OpEx: {formatCadMinor(snapshot.costLedger.eligibleOpexCadMinor)}
                </div>
              </div>

              <div style={{ padding: '12px', backgroundColor: '#FEF3C7', borderRadius: '8px', border: '1px solid #B45309' }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: '#78350F' }}>
                  Retrofit CapEx $/g
                </div>
                <div data-testid="kpi-capex-per-gram" style={{ fontSize: '22px', fontWeight: 900 }}>
                  {formatCostPerGramCad(snapshot.costLedger.retrofitCapexPerGramCadMinor)}
                </div>
                <div style={{ fontSize: '12px', color: '#334155' }}>
                  Total CapEx: {formatCadMinor(snapshot.costLedger.eligibleCapexCadMinor)}
                </div>
              </div>

              <div style={{ padding: '12px', backgroundColor: '#F8FAFC', borderRadius: '8px', border: '1px solid #CBD5E1' }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: '#475569' }}>
                  All-In $/g (OpEx + CapEx)
                </div>
                <div data-testid="kpi-allin-per-gram" style={{ fontSize: '22px', fontWeight: 900 }}>
                  {formatCostPerGramCad(snapshot.costLedger.allInCostPerGramCadMinor)}
                </div>
                <div style={{ fontSize: '12px', color: '#334155' }}>
                  Net-of-ITC Operating: {formatCostPerGramCad(snapshot.costLedger.netOfItcOperatingOpexPerGramCadMinor)}
                </div>
              </div>

              <div style={{ padding: '12px', backgroundColor: '#F8FAFC', borderRadius: '8px', border: '1px solid #CBD5E1' }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: '#475569' }}>
                  Verified ITCs / Post-Cutoff
                </div>
                <div style={{ fontSize: '18px', fontWeight: 900 }}>
                  ITC: {formatCadMinor(snapshot.costLedger.verifiedItcReceivableCadMinor)}
                </div>
                <div style={{ fontSize: '12px', color: '#334155' }}>
                  Post-Cutoff OpEx: {formatCadMinor(snapshot.costLedger.postCutoffExpenses.opexCadMinor)} | CapEx:{' '}
                  {formatCadMinor(snapshot.costLedger.postCutoffExpenses.capexCadMinor)}
                </div>
              </div>
            </div>
          </section>

          {/* 4. Oct 31, 2027 Chop-Date Attribution Timeline */}
          <section
            data-testid="cutoff-timeline-section"
            style={{
              backgroundColor: '#FFFFFF',
              border: '2px solid #0F172A',
              borderRadius: '12px',
              padding: '18px',
              display: 'grid',
              gap: '12px',
            }}
          >
            <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 900 }}>
              Chop-Date Attribution Timeline (Cutoff: {snapshot.takeoverCutoffDate})
            </h2>
            <div style={{ fontSize: '14px', fontWeight: 700, color: '#334155' }}>
              Pre-Cutoff Eligible Cycles: {snapshot.eligibleCycles.length} ({snapshot.portfolioTotals.eligibleDryFlowerKg} kg) |
              Post-Cutoff Projected Cycles: {snapshot.postCutoffCycles.length} ({snapshot.portfolioTotals.postCutoffDryFlowerKg} kg) |
              Active In-Progress: {snapshot.inProgressPipeline.length} |
              Excluded Reversed Runs: {snapshot.excludedReversedRunCount}
            </div>

            {snapshot.eligibleCycles.length === 0 && snapshot.postCutoffCycles.length === 0 ? (
              <p style={{ margin: 0, color: '#475569' }}>
                No finalized harvest or drying/curing cycles recorded yet.
              </p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '14px' }}>
                  <thead>
                    <tr style={{ backgroundColor: '#F1F5F9', textAlign: 'left' }}>
                      <th style={{ padding: '10px', borderBottom: '2px solid #0F172A' }}>Cycle / Run</th>
                      <th style={{ padding: '10px', borderBottom: '2px solid #0F172A' }}>Room</th>
                      <th style={{ padding: '10px', borderBottom: '2px solid #0F172A' }}>Chop Date</th>
                      <th style={{ padding: '10px', borderBottom: '2px solid #0F172A' }}>Bucket</th>
                      <th style={{ padding: '10px', borderBottom: '2px solid #0F172A' }}>Dry Flower</th>
                      <th style={{ padding: '10px', borderBottom: '2px solid #0F172A' }}>g / Light</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...snapshot.eligibleCycles, ...snapshot.postCutoffCycles].map((cycle) => (
                      <tr key={cycle.cycleId} data-testid={`cycle-row-${cycle.referenceCode}`}>
                        <td style={{ padding: '10px', borderBottom: '1px solid #E2E8F0', fontWeight: 800 }}>
                          {cycle.referenceCode}
                        </td>
                        <td style={{ padding: '10px', borderBottom: '1px solid #E2E8F0' }}>
                          {cycle.roomCode ?? 'UNATTRIBUTED'}
                        </td>
                        <td style={{ padding: '10px', borderBottom: '1px solid #E2E8F0' }}>
                          {cycle.chopAt.slice(0, 10)}
                        </td>
                        <td style={{ padding: '10px', borderBottom: '1px solid #E2E8F0', fontWeight: 800 }}>
                          {cycle.cutoffBucket}
                        </td>
                        <td style={{ padding: '10px', borderBottom: '1px solid #E2E8F0', fontWeight: 800 }}>
                          {cycle.dryFlowerKg} kg
                        </td>
                        <td style={{ padding: '10px', borderBottom: '1px solid #E2E8F0' }}>
                          {formatGramsPerUnitTenths(cycle.gramsPerLightTenths, 'g/light')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* 5. 1-Click Wholesale Lot Spec Sheet PDF */}
          <section
            data-testid="wholesale-lots-section"
            style={{
              backgroundColor: '#FFFFFF',
              border: '2px solid #0F172A',
              borderRadius: '12px',
              padding: '18px',
              display: 'grid',
              gap: '12px',
            }}
          >
            <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 900 }}>
              1-Click B2B Wholesale Lot Spec Sheets (PDF)
            </h2>
            {snapshot.wholesaleLots.length === 0 ? (
              <p style={{ margin: 0, color: '#475569' }}>
                No wholesale dried flower or packaged lots found for this workspace.
              </p>
            ) : (
              <div style={{ display: 'grid', gap: '12px' }}>
                {snapshot.wholesaleLots.map((lot) => {
                  const isReady =
                    lot.releaseStatus === 'RELEASED' && !lot.hasInvalidMacroPhotoUrl;
                  return (
                    <article
                      key={lot.lotId}
                      data-testid={`wholesale-lot-${lot.lotBarcode}`}
                      style={{
                        padding: '14px',
                        borderRadius: '10px',
                        border: `2px solid ${isReady ? '#14532D' : '#94A3B8'}`,
                        backgroundColor: isReady ? '#F0FDF4' : '#F8FAFC',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '12px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'grid', gap: '4px' }}>
                        <div style={{ fontSize: '17px', fontWeight: 900 }}>
                          {lot.lotBarcode} — {lot.strainName} ({lot.availableNetMassKg} kg available)
                        </div>
                        <div style={{ fontSize: '13px', fontWeight: 700, color: '#334155' }}>
                          Room: {lot.roomCode ?? 'UNASSIGNED'} | Stage: {lot.lotStage} | THC:{' '}
                          {formatBpsPct(lot.latestCoa?.thcPctBps ?? null)} | Terps:{' '}
                          {formatBpsPct(lot.latestCoa?.terpenePctBps ?? null)} | Moisture:{' '}
                          {formatBpsPct(lot.latestCoa?.moisturePctBps ?? null)} | Photos:{' '}
                          {lot.macroPhotoCount}
                        </div>
                        <div style={{ fontSize: '12px', fontWeight: 800, color: isReady ? '#14532D' : '#991B1B' }}>
                          Status: {lot.releaseStatus}
                          {lot.blockingReasons.length > 0
                            ? ` (${lot.blockingReasons.join(', ')})`
                            : ''}
                          {lot.hasInvalidMacroPhotoUrl
                            ? ' (INVALID_PUBLIC_MEDIA_URL)'
                            : ''}
                        </div>
                      </div>

                      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
                        {!isSummaryOnly && (
                          <R2PresignedUploader
                            domain="lot-photos"
                            entityId={lot.lotId}
                            label="Add Lot Macro Photo"
                            testId={`lot-photo-uploader-${lot.lotBarcode}`}
                            onUploadComplete={() => {
                              void loadScoreboard(cutoffInput.trim());
                            }}
                            onUploadError={(msg) => setErrorMsg(msg)}
                          />
                        )}
                        {isReady ? (
                          <a
                            href={`/api/cannabis/lots/${encodeURIComponent(lot.lotId)}/spec-sheet`}
                            target="_blank"
                            rel="noopener noreferrer"
                            data-testid={`download-spec-sheet-${lot.lotBarcode}`}
                            style={TOUCH_BUTTON_PRIMARY}
                          >
                            Download Lot Spec Sheet PDF
                          </a>
                        ) : (
                          <>
                            <button
                              type="button"
                              disabled
                              data-testid={`blocked-spec-sheet-${lot.lotBarcode}`}
                              style={TOUCH_BUTTON_DISABLED}
                            >
                              Spec Sheet Blocked
                            </button>
                            {!isSummaryOnly && !lot.hasInvalidMacroPhotoUrl && (
                              <a
                                href={`/api/cannabis/lots/${encodeURIComponent(lot.lotId)}/spec-sheet?draft=true`}
                                target="_blank"
                                rel="noopener noreferrer"
                                data-testid={`draft-spec-sheet-${lot.lotBarcode}`}
                                style={TOUCH_BUTTON_SECONDARY}
                              >
                                Preview Draft (Watermarked)
                              </a>
                            )}
                          </>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}
    </main>
  );
}
