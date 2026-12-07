'use client';

import React, { useCallback, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  CANADIAN_PROVINCE_TERRITORY_CODES,
} from '@/core/domain/cannabis/b2b-wholesale-order';
import type {
  EligibleWholesaleLotSummary,
  WholesaleOrderDto,
} from '@/modules/cannabis-compliance/wholesale-orders/wholesale-orders.contracts';
import {
  MfaStepUpModal,
  useAal2StepUp,
  type SupabaseBrowserClientFactory,
} from '@/app/components/MfaStepUpModal';

export interface WholesaleOrdersClientProps {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly actorRole: string;
  readonly canManageOrders: boolean;
  readonly canRecordPayments: boolean;
  readonly initialAal: 'aal1' | 'aal2';
  readonly supabaseUrl: string;
  readonly supabaseAnonKey: string;
  readonly createSupabaseClient?: SupabaseBrowserClientFactory;
  readonly initialOrders: readonly WholesaleOrderDto[];
  readonly initialEligibleLots: readonly EligibleWholesaleLotSummary[];
  readonly appliedGstHstRegistered: boolean;
}

const PROVINCE_TAX_LABELS: Record<string, string> = {
  ON: 'ON (13% HST)',
  NS: 'NS (14% HST)',
  NB: 'NB (15% HST)',
  NL: 'NL (15% HST)',
  PE: 'PE (15% HST)',
  AB: 'AB (5% GST)',
  BC: 'BC (5% GST)',
  MB: 'MB (5% GST)',
  QC: 'QC (5% GST)',
  SK: 'SK (5% GST)',
  NT: 'NT (5% GST)',
  NU: 'NU (5% GST)',
  YT: 'YT (5% GST)',
};

function formatCadCents(centsStr: string): string {
  const cents = BigInt(centsStr);
  const abs = cents < 0n ? -cents : cents;
  const dollars = (abs / 100n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const rem = (abs % 100n).toString().padStart(2, '0');
  return `${cents < 0n ? '-' : ''}$${dollars}.${rem} CAD`;
}

function formatTenthGramsAsKg(tenthGramsStr: string): string {
  const tg = BigInt(tenthGramsStr);
  const kg = Number(tg) / 10_000;
  return `${kg.toFixed(3)} kg`;
}

export function WholesaleOrdersClient(
  props: WholesaleOrdersClientProps,
): React.ReactElement {
  const [orders, setOrders] = useState<readonly WholesaleOrderDto[]>(
    props.initialOrders,
  );
  const [eligibleLots, setEligibleLots] = useState<
    readonly EligibleWholesaleLotSummary[]
  >(props.initialEligibleLots);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Order creation form state
  const [buyerName, setBuyerName] = useState('');
  const [buyerLicenseNumber, setBuyerLicenseNumber] = useState('');
  const [buyerJurisdiction, setBuyerJurisdiction] = useState<string>('ON');
  const [buyerAddress, setBuyerAddress] = useState('');
  const [buyerContactEmail, setBuyerContactEmail] = useState('');
  const [selectedLotId, setSelectedLotId] = useState(
    props.initialEligibleLots[0]?.id ?? '',
  );
  const [quantityGramsOrUnits, setQuantityGramsOrUnits] = useState('100');
  const [unitPriceDollars, setUnitPriceDollars] = useState('2.50');
  const [issueImmediately, setIssueImmediately] = useState(true);
  const [acknowledgePathogenWarning, setAcknowledgePathogenWarning] =
    useState(false);

  // Payment modal / inline state
  const [paymentOrderId, setPaymentOrderId] = useState<string | null>(null);
  const [paymentDollars, setPaymentDollars] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<
    'EFT_WIRE' | 'INTERAC_ETRANSFER' | 'CHEQUE' | 'BANK_DRAFT' | 'OTHER'
  >('EFT_WIRE');
  const [paymentReference, setPaymentReference] = useState('');

  // Void reason state
  const [voidOrderId, setVoidOrderId] = useState<string | null>(null);
  const [voidReason, setVoidReason] = useState('');

  const { runWithAal2, modalProps } = useAal2StepUp({
    initialAal: props.initialAal,
    supabaseUrl: props.supabaseUrl,
    supabaseAnonKey: props.supabaseAnonKey,
    createClient: props.createSupabaseClient,
  });

  const selectedLot = useMemo(
    () => eligibleLots.find((l) => l.id === selectedLotId) ?? null,
    [eligibleLots, selectedLotId],
  );

  const refreshAll = useCallback(async () => {
    const res = await fetch('/api/cannabis/orders', { cache: 'no-store' });
    const data = (await res.json()) as {
      orders?: WholesaleOrderDto[];
      eligibleLots?: EligibleWholesaleLotSummary[];
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(data.error?.message ?? 'Failed to refresh wholesale orders.');
    }
    setOrders(data.orders ?? []);
    const nextLots = data.eligibleLots ?? [];
    setEligibleLots(nextLots);
    if (nextLots.length > 0 && !nextLots.some((l) => l.id === selectedLotId)) {
      setSelectedLotId(nextLots[0]!.id);
    }
  }, [selectedLotId]);

  const handleCreateOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setStatusMessage(null);

    if (!selectedLot) {
      setErrorMessage('Select an eligible CoA-released flower lot or clone lot.');
      return;
    }

    const parsedUnitPriceCents = Math.round(Number(unitPriceDollars) * 100);
    if (!Number.isFinite(parsedUnitPriceCents) || parsedUnitPriceCents <= 0) {
      setErrorMessage('Unit price must be a positive dollar amount.');
      return;
    }

    const qtyNum = Number(quantityGramsOrUnits);
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
      setErrorMessage('Quantity must be greater than 0.');
      return;
    }
    if (selectedLot.eligibleKind === 'CLONE' && !Number.isInteger(qtyNum)) {
      setErrorMessage('Clone quantity must be a whole integer.');
      return;
    }

    const linePayload =
      selectedLot.eligibleKind === 'BULK_FLOWER'
        ? {
            cannabisLotId: selectedLot.id,
            lineItemKind: 'BULK_FLOWER' as const,
            quantityTenthGrams: String(Math.round(qtyNum * 10)),
            unitPriceCents: String(parsedUnitPriceCents),
          }
        : {
            cannabisLotId: selectedLot.id,
            lineItemKind: 'CLONE' as const,
            quantityDiscreteUnits: qtyNum,
            unitPriceCents: String(parsedUnitPriceCents),
            pathogenWarningAcknowledged: acknowledgePathogenWarning,
          };

    await runWithAal2('Create B2B Wholesale Order', async () => {
      setBusy(true);
      try {
        const res = await fetch('/api/cannabis/orders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            buyerName,
            buyerLicenseNumber,
            buyerJurisdiction,
            buyerAddress: buyerAddress.trim() || null,
            buyerContactEmail: buyerContactEmail.trim() || null,
            issueInvoiceImmediately: issueImmediately,
            lines: [linePayload],
          }),
        });
        const data = (await res.json()) as {
          order?: WholesaleOrderDto;
          pathogenWarnings?: Array<{ message: string }>;
          error?: { message?: string };
        };
        if (!res.ok || !data.order) {
          throw new Error(
            data.error?.message ?? 'Failed to create B2B wholesale order.',
          );
        }
        const warnText =
          data.pathogenWarnings && data.pathogenWarnings.length > 0
            ? ` Warning: ${data.pathogenWarnings.map((w) => w.message).join(' ')}`
            : '';
        setStatusMessage(
          `Created order ${data.order.orderNumber} (${data.order.status}).${warnText}`,
        );
        setBuyerName('');
        setBuyerLicenseNumber('');
        setBuyerAddress('');
        setBuyerContactEmail('');
        await refreshAll();
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : 'Unexpected error creating order.',
        );
      } finally {
        setBusy(false);
      }
    });
  };

  const handleLifecycleAction = async (
    orderId: string,
    payload:
      | { action: 'ISSUE_INVOICE' }
      | { action: 'MARK_SHIPPED' }
      | { action: 'MARK_DELIVERED' }
      | { action: 'VOID'; voidReason: string },
    label: string,
  ) => {
    setErrorMessage(null);
    setStatusMessage(null);
    await runWithAal2(label, async () => {
      setBusy(true);
      try {
        const res = await fetch(`/api/cannabis/orders/${orderId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = (await res.json()) as {
          order?: WholesaleOrderDto;
          error?: { message?: string };
        };
        if (!res.ok || !data.order) {
          throw new Error(data.error?.message ?? `Failed to ${label}.`);
        }
        setStatusMessage(
          `Updated ${data.order.orderNumber}: ${label} succeeded.`,
        );
        setVoidOrderId(null);
        setVoidReason('');
        await refreshAll();
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : `Failed to ${label}.`,
        );
      } finally {
        setBusy(false);
      }
    });
  };

  const handleArchiveManifest = async (orderId: string) => {
    setErrorMessage(null);
    setStatusMessage(null);
    await runWithAal2('Archive Manifest PDF to R2', async () => {
      setBusy(true);
      try {
        const res = await fetch(`/api/cannabis/orders/${orderId}/manifest`, {
          method: 'POST',
        });
        const data = (await res.json()) as {
          order?: WholesaleOrderDto;
          storageKey?: string;
          presignedUrl?: string;
          error?: { message?: string };
        };
        if (!res.ok || !data.order) {
          throw new Error(data.error?.message ?? 'Failed to archive manifest.');
        }
        setStatusMessage(
          `Archived manifest PDF for ${data.order.orderNumber} to R2 (${data.storageKey}).`,
        );
        await refreshAll();
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : 'Failed to archive manifest.',
        );
      } finally {
        setBusy(false);
      }
    });
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!paymentOrderId) return;
    setErrorMessage(null);
    setStatusMessage(null);

    const amountCents = Math.round(Number(paymentDollars) * 100);
    if (!Number.isFinite(amountCents) || amountCents <= 0) {
      setErrorMessage('Payment amount must be greater than $0.00.');
      return;
    }

    await runWithAal2('Record B2B Wholesale Payment', async () => {
      setBusy(true);
      try {
        const res = await fetch(
          `/api/cannabis/orders/${paymentOrderId}/payments`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              amountCents: String(amountCents),
              paymentMethod,
              referenceNumber: paymentReference,
              idempotencyKey: `pay-${paymentOrderId}-${Date.now()}`,
            }),
          },
        );
        const data = (await res.json()) as {
          order?: WholesaleOrderDto;
          error?: { message?: string };
        };
        if (!res.ok || !data.order) {
          throw new Error(data.error?.message ?? 'Failed to record payment.');
        }
        setStatusMessage(
          `Recorded payment on ${data.order.orderNumber} (status: ${data.order.status}).`,
        );
        setPaymentOrderId(null);
        setPaymentDollars('');
        setPaymentReference('');
        await refreshAll();
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : 'Failed to record payment.',
        );
      } finally {
        setBusy(false);
      }
    });
  };

  return (
    <main
      data-testid="cannabis-wholesale-orders-page"
      style={{
        maxWidth: '1220px',
        margin: '0 auto',
        padding: '20px',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        color: '#0F172A',
        display: 'grid',
        gap: '18px',
      }}
    >
      <header
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '12px',
          padding: '16px 20px',
          backgroundColor: '#14532D',
          color: '#FFFFFF',
          borderRadius: '10px',
        }}
      >
        <div>
          <h1 style={{ margin: 0, fontSize: '22px', fontWeight: 900 }}>
            Brockville B2B Wholesale Orders &amp; A/R Settlement
          </h1>
          <p style={{ margin: '4px 0 0 0', fontSize: '13px', color: '#DCFCE7' }}>
            {props.organizationName} | Role: {props.actorRole} | Excise-Free
            Year 1 Bulk Flower &amp; Clones (CRA Destination GST/HST:{' '}
            {props.appliedGstHstRegistered ? 'Active' : 'Policy Inactive'})
          </p>
        </div>
        <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
          <Link
            href="/cannabis/scoreboard"
            style={{
              padding: '8px 12px',
              backgroundColor: '#FFFFFF',
              color: '#14532D',
              borderRadius: '6px',
              fontWeight: 800,
              fontSize: '13px',
              textDecoration: 'none',
            }}
          >
            Buyout Scoreboard
          </Link>
          <Link
            href="/"
            style={{
              padding: '8px 12px',
              backgroundColor: 'rgba(255,255,255,0.16)',
              color: '#FFFFFF',
              borderRadius: '6px',
              fontWeight: 700,
              fontSize: '13px',
              textDecoration: 'none',
            }}
          >
            Hub
          </Link>
        </div>
      </header>

      {errorMessage && (
        <div
          role="alert"
          data-testid="wholesale-orders-error"
          style={{
            padding: '12px 14px',
            backgroundColor: '#FEF2F2',
            border: '1px solid #DC2626',
            color: '#991B1B',
            borderRadius: '8px',
            fontWeight: 700,
          }}
        >
          {errorMessage}
        </div>
      )}

      {statusMessage && (
        <div
          role="status"
          data-testid="wholesale-orders-status"
          style={{
            padding: '12px 14px',
            backgroundColor: '#F0FDF4',
            border: '1px solid #16A34A',
            color: '#14532D',
            borderRadius: '8px',
            fontWeight: 700,
          }}
        >
          {statusMessage}
        </div>
      )}

      {props.canManageOrders && (
        <section
          style={{
            padding: '16px',
            borderRadius: '10px',
            border: '1px solid #CBD5E1',
            backgroundColor: '#F8FAFC',
          }}
        >
          <h2 style={{ margin: '0 0 12px 0', fontSize: '17px', fontWeight: 800 }}>
            New B2B Wholesale Order (Bulk Flower / Clones)
          </h2>
          <form
            onSubmit={handleCreateOrder}
            style={{ display: 'grid', gap: '12px' }}
          >
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                gap: '10px',
              }}
            >
              <label style={{ display: 'grid', gap: '4px', fontSize: '12px', fontWeight: 700 }}>
                Buyer Legal Name
                <input
                  type="text"
                  required
                  value={buyerName}
                  onChange={(e) => setBuyerName(e.target.value)}
                  placeholder="Ontario Licensed Processor Inc."
                  style={{ padding: '8px', borderRadius: '6px', border: '1px solid #94A3B8' }}
                />
              </label>
              <label style={{ display: 'grid', gap: '4px', fontSize: '12px', fontWeight: 700 }}>
                Buyer HC Licence #
                <input
                  type="text"
                  required
                  value={buyerLicenseNumber}
                  onChange={(e) => setBuyerLicenseNumber(e.target.value)}
                  placeholder="LIC-ON-2026-8841"
                  style={{ padding: '8px', borderRadius: '6px', border: '1px solid #94A3B8' }}
                />
              </label>
              <label style={{ display: 'grid', gap: '4px', fontSize: '12px', fontWeight: 700 }}>
                Destination Jurisdiction (CRA GST/HST)
                <select
                  value={buyerJurisdiction}
                  onChange={(e) => setBuyerJurisdiction(e.target.value)}
                  style={{ padding: '8px', borderRadius: '6px', border: '1px solid #94A3B8' }}
                >
                  {CANADIAN_PROVINCE_TERRITORY_CODES.map((code) => (
                    <option key={code} value={code}>
                      {PROVINCE_TAX_LABELS[code] ?? code}
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ display: 'grid', gap: '4px', fontSize: '12px', fontWeight: 700 }}>
                Buyer Address (Optional)
                <input
                  type="text"
                  value={buyerAddress}
                  onChange={(e) => setBuyerAddress(e.target.value)}
                  placeholder="123 Industrial Rd, Ottawa, ON"
                  style={{ padding: '8px', borderRadius: '6px', border: '1px solid #94A3B8' }}
                />
              </label>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                gap: '10px',
                alignItems: 'end',
              }}
            >
              <label style={{ display: 'grid', gap: '4px', fontSize: '12px', fontWeight: 700 }}>
                Eligible Lot (CoA-Released Flower or Non-Quarantined Clones)
                <select
                  data-testid="select-eligible-lot"
                  value={selectedLotId}
                  onChange={(e) => {
                    setSelectedLotId(e.target.value);
                    setAcknowledgePathogenWarning(false);
                  }}
                  style={{ padding: '8px', borderRadius: '6px', border: '1px solid #94A3B8' }}
                >
                  {eligibleLots.length === 0 ? (
                    <option value="">No eligible flower or clone lots available</option>
                  ) : (
                    eligibleLots.map((lot) => (
                      <option key={lot.id} value={lot.id}>
                        {lot.lotBarcode} — {lot.strainName} ({lot.eligibleKind} |{' '}
                        {lot.eligibleKind === 'BULK_FLOWER'
                          ? `${formatTenthGramsAsKg(lot.netMassTenthGrams)}`
                          : `${lot.discreteUnits} units | ${lot.pathogenStatus}`}
                        )
                      </option>
                    ))
                  )}
                </select>
              </label>

              <label style={{ display: 'grid', gap: '4px', fontSize: '12px', fontWeight: 700 }}>
                {selectedLot?.eligibleKind === 'CLONE'
                  ? 'Quantity (Discrete Clones)'
                  : 'Quantity (Grams)'}
                <input
                  type="number"
                  step={selectedLot?.eligibleKind === 'CLONE' ? '1' : '0.1'}
                  min={selectedLot?.eligibleKind === 'CLONE' ? '1' : '0.1'}
                  required
                  value={quantityGramsOrUnits}
                  onChange={(e) => setQuantityGramsOrUnits(e.target.value)}
                  style={{ padding: '8px', borderRadius: '6px', border: '1px solid #94A3B8' }}
                />
              </label>

              <label style={{ display: 'grid', gap: '4px', fontSize: '12px', fontWeight: 700 }}>
                {selectedLot?.eligibleKind === 'CLONE'
                  ? 'Unit Price ($ CAD / Clone)'
                  : 'Unit Price ($ CAD / Gram)'}
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  required
                  value={unitPriceDollars}
                  onChange={(e) => setUnitPriceDollars(e.target.value)}
                  style={{ padding: '8px', borderRadius: '6px', border: '1px solid #94A3B8' }}
                />
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 700 }}>
                <input
                  type="checkbox"
                  checked={issueImmediately}
                  onChange={(e) => setIssueImmediately(e.target.checked)}
                />
                Issue Invoice Immediately
              </label>
            </div>

            {selectedLot?.hasNonBlockingPathogenWarning && (
              <div
                data-testid="clone-pathogen-warning-banner"
                style={{
                  padding: '10px 12px',
                  backgroundColor: '#FFFBEB',
                  border: '1px solid #D97706',
                  borderRadius: '6px',
                  color: '#92400E',
                  fontSize: '13px',
                  fontWeight: 700,
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '8px',
                }}
              >
                <span>
                  Non-Blocking Pathogen Warning: Clone lot{' '}
                  {selectedLot.lotBarcode} is {selectedLot.pathogenStatus}.
                </span>
                <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <input
                    type="checkbox"
                    checked={acknowledgePathogenWarning}
                    onChange={(e) =>
                      setAcknowledgePathogenWarning(e.target.checked)
                    }
                  />
                  Acknowledge on manifest
                </label>
              </div>
            )}

            <div>
              <button
                type="submit"
                disabled={busy || eligibleLots.length === 0}
                data-testid="create-wholesale-order-btn"
                style={{
                  padding: '10px 16px',
                  backgroundColor: '#14532D',
                  color: '#FFFFFF',
                  border: 'none',
                  borderRadius: '6px',
                  fontWeight: 800,
                  cursor: 'pointer',
                }}
              >
                {busy ? 'Processing...' : 'Allocate & Create Order'}
              </button>
            </div>
          </form>
        </section>
      )}

      <section
        style={{
          padding: '16px',
          borderRadius: '10px',
          border: '1px solid #CBD5E1',
          backgroundColor: '#FFFFFF',
          display: 'grid',
          gap: '12px',
        }}
      >
        <h2 style={{ margin: 0, fontSize: '18px', fontWeight: 800 }}>
          Wholesale Orders &amp; A/R Ledger ({orders.length})
        </h2>

        {orders.length === 0 ? (
          <p style={{ margin: 0, color: '#475569' }}>
            No B2B wholesale orders recorded yet.
          </p>
        ) : (
          <div style={{ display: 'grid', gap: '12px' }}>
            {orders.map((order) => (
              <article
                key={order.id}
                data-testid={`wholesale-order-${order.orderNumber}`}
                style={{
                  border: '1px solid #CBD5E1',
                  borderRadius: '8px',
                  padding: '14px',
                  display: 'grid',
                  gap: '10px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                    alignItems: 'center',
                  }}
                >
                  <div>
                    <strong style={{ fontSize: '16px' }}>
                      {order.orderNumber}
                    </strong>{' '}
                    <span
                      style={{
                        padding: '2px 8px',
                        borderRadius: '999px',
                        fontSize: '11px',
                        fontWeight: 800,
                        backgroundColor:
                          order.status === 'PAID'
                            ? '#DCFCE7'
                            : order.status === 'VOIDED'
                              ? '#FEE2E2'
                              : '#E0F2FE',
                        color:
                          order.status === 'PAID'
                            ? '#14532D'
                            : order.status === 'VOIDED'
                              ? '#991B1B'
                              : '#0369A1',
                      }}
                    >
                      {order.status}
                    </span>
                    <div style={{ fontSize: '13px', color: '#475569', marginTop: '2px' }}>
                      {order.buyerName} | Licence: {order.buyerLicenseNumber} |
                      Jurisdiction: CA-{order.buyerJurisdiction}
                    </div>
                  </div>

                  <div style={{ textAlign: 'right', fontSize: '13px' }}>
                    <div>
                      Pre-Tax: <strong>{formatCadCents(order.subtotalCents)}</strong>{' '}
                      | Tax ({(order.appliedTaxRateBps / 100).toFixed(2)}%):{' '}
                      <strong>{formatCadCents(order.taxCents)}</strong>
                    </div>
                    <div>
                      Total: <strong>{formatCadCents(order.totalCents)}</strong> |
                      Paid: <strong>{formatCadCents(order.amountPaidCents)}</strong> |
                      Due: <strong>{formatCadCents(order.outstandingCents)}</strong>
                    </div>
                  </div>
                </div>

                <div style={{ fontSize: '12px', color: '#334155' }}>
                  Shipped (CTLS):{' '}
                  <strong>{order.shippedAt ? order.shippedAt.slice(0, 10) : 'Pending'}</strong>{' '}
                  | Delivered:{' '}
                  <strong>
                    {order.deliveredToPurchaserAt
                      ? order.deliveredToPurchaserAt.slice(0, 10)
                      : 'Pending'}
                  </strong>
                  {order.manifestPdfStorageKey && (
                    <>
                      {' '}
                      | R2 Archived: <code>{order.manifestPdfStorageKey}</code>
                    </>
                  )}
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                  <a
                    href={`/api/cannabis/orders/${order.id}/manifest?format=pdf`}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      padding: '6px 10px',
                      border: '1px solid #0F172A',
                      borderRadius: '6px',
                      fontSize: '12px',
                      fontWeight: 700,
                      color: '#0F172A',
                      textDecoration: 'none',
                    }}
                  >
                    Download Manifest PDF
                  </a>

                  {props.canManageOrders && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleArchiveManifest(order.id)}
                      style={{
                        padding: '6px 10px',
                        border: '1px solid #14532D',
                        backgroundColor: '#F0FDF4',
                        color: '#14532D',
                        borderRadius: '6px',
                        fontSize: '12px',
                        fontWeight: 700,
                        cursor: 'pointer',
                      }}
                    >
                      Archive Manifest to R2
                    </button>
                  )}

                  {props.canManageOrders && order.status === 'DRAFT' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        handleLifecycleAction(
                          order.id,
                          { action: 'ISSUE_INVOICE' },
                          'Issue B2B Invoice',
                        )
                      }
                      style={{
                        padding: '6px 10px',
                        backgroundColor: '#0369A1',
                        color: '#FFFFFF',
                        border: 'none',
                        borderRadius: '6px',
                        fontSize: '12px',
                        fontWeight: 700,
                        cursor: 'pointer',
                      }}
                    >
                      Issue Invoice
                    </button>
                  )}

                  {props.canManageOrders &&
                    (order.status === 'INVOICED' ||
                      order.status === 'PARTIAL' ||
                      order.status === 'PAID') &&
                    !order.shippedAt && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          handleLifecycleAction(
                            order.id,
                            { action: 'MARK_SHIPPED' },
                            'Mark Shipped (CTLS Transfer)',
                          )
                        }
                        style={{
                          padding: '6px 10px',
                          backgroundColor: '#14532D',
                          color: '#FFFFFF',
                          border: 'none',
                          borderRadius: '6px',
                          fontSize: '12px',
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        Mark Shipped (CTLS)
                      </button>
                    )}

                  {props.canManageOrders &&
                    order.shippedAt &&
                    !order.deliveredToPurchaserAt &&
                    order.status !== 'VOIDED' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          handleLifecycleAction(
                            order.id,
                            { action: 'MARK_DELIVERED' },
                            'Mark Delivered',
                          )
                        }
                        style={{
                          padding: '6px 10px',
                          backgroundColor: '#4338CA',
                          color: '#FFFFFF',
                          border: 'none',
                          borderRadius: '6px',
                          fontSize: '12px',
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        Mark Delivered
                      </button>
                    )}

                  {props.canRecordPayments &&
                    (order.status === 'INVOICED' || order.status === 'PARTIAL') && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setPaymentOrderId(order.id);
                          setPaymentDollars(
                            (Number(order.outstandingCents) / 100).toFixed(2),
                          );
                        }}
                        style={{
                          padding: '6px 10px',
                          backgroundColor: '#0F766E',
                          color: '#FFFFFF',
                          border: 'none',
                          borderRadius: '6px',
                          fontSize: '12px',
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        Record Payment
                      </button>
                    )}

                  {props.canManageOrders &&
                    order.status !== 'VOIDED' &&
                    !order.shippedAt &&
                    BigInt(order.amountPaidCents) === 0n && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setVoidOrderId(order.id)}
                        style={{
                          padding: '6px 10px',
                          backgroundColor: '#FEF2F2',
                          color: '#991B1B',
                          border: '1px solid #DC2626',
                          borderRadius: '6px',
                          fontSize: '12px',
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        Void Order
                      </button>
                    )}
                </div>

                {paymentOrderId === order.id && (
                  <form
                    onSubmit={handleRecordPayment}
                    style={{
                      padding: '10px',
                      backgroundColor: '#F0FDFA',
                      border: '1px solid #0F766E',
                      borderRadius: '6px',
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '8px',
                      alignItems: 'center',
                    }}
                  >
                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      required
                      value={paymentDollars}
                      onChange={(e) => setPaymentDollars(e.target.value)}
                      placeholder="Amount ($ CAD)"
                      style={{ padding: '6px', borderRadius: '4px', border: '1px solid #94A3B8' }}
                    />
                    <select
                      value={paymentMethod}
                      onChange={(e) =>
                        setPaymentMethod(
                          e.target.value as typeof paymentMethod,
                        )
                      }
                      style={{ padding: '6px', borderRadius: '4px', border: '1px solid #94A3B8' }}
                    >
                      <option value="EFT_WIRE">EFT / Wire</option>
                      <option value="INTERAC_ETRANSFER">Interac e-Transfer</option>
                      <option value="CHEQUE">Cheque</option>
                      <option value="BANK_DRAFT">Bank Draft</option>
                      <option value="OTHER">Other</option>
                    </select>
                    <input
                      type="text"
                      required
                      value={paymentReference}
                      onChange={(e) => setPaymentReference(e.target.value)}
                      placeholder="Bank / EFT Reference #"
                      style={{ padding: '6px', borderRadius: '4px', border: '1px solid #94A3B8' }}
                    />
                    <button
                      type="submit"
                      disabled={busy}
                      style={{
                        padding: '6px 12px',
                        backgroundColor: '#0F766E',
                        color: '#FFFFFF',
                        border: 'none',
                        borderRadius: '4px',
                        fontWeight: 700,
                      }}
                    >
                      Confirm Payment
                    </button>
                    <button
                      type="button"
                      onClick={() => setPaymentOrderId(null)}
                      style={{ padding: '6px 10px' }}
                    >
                      Cancel
                    </button>
                  </form>
                )}

                {voidOrderId === order.id && (
                  <div
                    style={{
                      padding: '10px',
                      backgroundColor: '#FEF2F2',
                      border: '1px solid #DC2626',
                      borderRadius: '6px',
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '8px',
                      alignItems: 'center',
                    }}
                  >
                    <input
                      type="text"
                      value={voidReason}
                      onChange={(e) => setVoidReason(e.target.value)}
                      placeholder="Void reason (min 5 chars)"
                      style={{ flex: 1, minWidth: '220px', padding: '6px', borderRadius: '4px', border: '1px solid #94A3B8' }}
                    />
                    <button
                      type="button"
                      disabled={busy || voidReason.trim().length < 5}
                      onClick={() =>
                        handleLifecycleAction(
                          order.id,
                          { action: 'VOID', voidReason },
                          'Void Wholesale Order',
                        )
                      }
                      style={{
                        padding: '6px 12px',
                        backgroundColor: '#991B1B',
                        color: '#FFFFFF',
                        border: 'none',
                        borderRadius: '4px',
                        fontWeight: 700,
                      }}
                    >
                      Confirm Void &amp; Restore Lots
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setVoidOrderId(null);
                        setVoidReason('');
                      }}
                      style={{ padding: '6px 10px' }}
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </section>

      <MfaStepUpModal {...modalProps} />
    </main>
  );
}
