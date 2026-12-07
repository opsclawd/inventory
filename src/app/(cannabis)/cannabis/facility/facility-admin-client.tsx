'use client';

import React, { useCallback, useState } from 'react';
import Link from 'next/link';
import type { UserRole } from '@prisma/client';
import {
  MfaStepUpModal,
  type SupabaseBrowserClientFactory,
  useAal2StepUp,
} from '@/app/components/MfaStepUpModal';
import type {
  AlertIncidentFeedFilter,
  FacilityAlertIncidentFeedItem,
  FacilityEdgeTokenSummary,
  FacilitySiteLocationOption,
} from '@/modules/facility-os/facility-admin.contracts';

export interface FacilityAdminClientProps {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly actorRole: UserRole;
  readonly initialAal: 'aal1' | 'aal2';
  readonly canManageTokens: boolean;
  readonly canAcknowledgeIncidents: boolean;
  readonly initialTokens: readonly FacilityEdgeTokenSummary[];
  readonly initialSiteLocations: readonly FacilitySiteLocationOption[];
  readonly initialIncidents: readonly FacilityAlertIncidentFeedItem[];
  readonly supabaseUrl: string | null;
  readonly supabaseAnonKey: string | null;
  readonly createSupabaseClient?: SupabaseBrowserClientFactory;
}

interface RevealModalState {
  readonly title: string;
  readonly label: string;
  readonly fingerprint: string;
  readonly rawToken: string;
}

function formatDateTime(iso: string | null): string {
  if (!iso) {
    return '—';
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso;
  }
  return d.toLocaleString('en-CA', {
    timeZone: 'America/Toronto',
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatPeakMetric(metric: string, peakValueMilli: number): string {
  const scaled = (peakValueMilli / 1000).toFixed(2);
  if (metric.includes('TEMP')) {
    return `${scaled} °C`;
  }
  if (metric.includes('RH')) {
    return `${scaled} %RH`;
  }
  if (metric.includes('VPD')) {
    return `${scaled} kPa`;
  }
  if (metric.includes('CO2')) {
    return `${Math.round(peakValueMilli / 1000)} ppm`;
  }
  return `${peakValueMilli} milli`;
}

function statusBadgeStyle(status: string): React.CSSProperties {
  if (status === 'ACTIVE') {
    return {
      backgroundColor: '#DCFCE7',
      color: '#166534',
      border: '1px solid #86EFAC',
    };
  }
  if (status === 'REVOKED') {
    return {
      backgroundColor: '#FEE2E2',
      color: '#991B1B',
      border: '1px solid #FCA5A5',
    };
  }
  return {
    backgroundColor: '#FEF3C7',
    color: '#92400E',
    border: '1px solid #FDE68A',
  };
}

function severityBadgeStyle(severity: string): React.CSSProperties {
  if (severity === 'CRITICAL') {
    return {
      backgroundColor: '#FEE2E2',
      color: '#991B1B',
      border: '1px solid #FCA5A5',
    };
  }
  if (severity === 'WARNING') {
    return {
      backgroundColor: '#FEF3C7',
      color: '#92400E',
      border: '1px solid #FDE68A',
    };
  }
  return {
    backgroundColor: '#E0F2FE',
    color: '#075985',
    border: '1px solid #7DD3FC',
  };
}

export function FacilityAdminClient(
  props: FacilityAdminClientProps,
): React.ReactElement {
  const [tokens, setTokens] = useState<readonly FacilityEdgeTokenSummary[]>(
    props.initialTokens,
  );
  const [siteLocations, setSiteLocations] = useState<
    readonly FacilitySiteLocationOption[]
  >(props.initialSiteLocations);
  const [incidents, setIncidents] = useState<
    readonly FacilityAlertIncidentFeedItem[]
  >(props.initialIncidents);
  const [incidentFilter, setIncidentFilter] =
    useState<AlertIncidentFeedFilter>('all');

  const [mintLabel, setMintLabel] = useState('');
  const [mintSiteLocationId, setMintSiteLocationId] = useState(
    props.initialSiteLocations[0]?.id ?? '',
  );
  const [mintExpiresAt, setMintExpiresAt] = useState('');

  const [ackNotesById, setAckNotesById] = useState<Record<string, string>>({});
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [revealModal, setRevealModal] = useState<RevealModalState | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [confirmedSaved, setConfirmedSaved] = useState(false);

  const { effectiveAal, runWithAal2, modalProps } = useAal2StepUp({
    initialAal: props.initialAal,
    supabaseUrl: props.supabaseUrl,
    supabaseAnonKey: props.supabaseAnonKey,
    createClient: props.createSupabaseClient,
  });

  const refreshTokens = useCallback(async () => {
    if (!props.canManageTokens) {
      return;
    }
    const res = await fetch('/api/facility/edge-tokens', {
      method: 'GET',
      cache: 'no-store',
    });
    const body = await res.json();
    if (!res.ok) {
      throw new Error(body?.error?.message ?? 'Failed to load edge tokens.');
    }
    setTokens(body.tokens ?? []);
    if (Array.isArray(body.siteLocations)) {
      setSiteLocations(body.siteLocations);
    }
  }, [props.canManageTokens]);

  const refreshIncidents = useCallback(
    async (filter: AlertIncidentFeedFilter) => {
      const res = await fetch(
        `/api/facility/alert-incidents?status=${encodeURIComponent(filter)}&limit=50`,
        {
          method: 'GET',
          cache: 'no-store',
        },
      );
      const body = await res.json();
      if (!res.ok) {
        throw new Error(
          body?.error?.message ?? 'Failed to load alert incidents.',
        );
      }
      setIncidents(body.incidents ?? []);
    },
    [],
  );

  const openRevealModal = useCallback((next: RevealModalState) => {
    setCopiedToken(false);
    setConfirmedSaved(false);
    setRevealModal(next);
  }, []);

  const closeRevealModal = useCallback(() => {
    if (!confirmedSaved) {
      return;
    }
    setRevealModal(null);
    setCopiedToken(false);
    setConfirmedSaved(false);
  }, [confirmedSaved]);

  const handleCopyToken = useCallback(async () => {
    if (!revealModal) {
      return;
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(revealModal.rawToken);
      }
      setCopiedToken(true);
    } catch {
      setCopiedToken(true);
    }
  }, [revealModal]);

  const handleMintSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setErrorMessage(null);
    setStatusMessage(null);

    const trimmedLabel = mintLabel.trim();
    if (trimmedLabel.length < 2) {
      setErrorMessage('Gateway token label must be at least 2 characters.');
      return;
    }
    if (!mintSiteLocationId) {
      setErrorMessage('Select a site location for the gateway token.');
      return;
    }

    await runWithAal2('Mint Facility Edge Token', async () => {
      setBusyAction('mint');
      try {
        const expiresAtIso = mintExpiresAt.trim()
          ? new Date(mintExpiresAt).toISOString()
          : null;

        const res = await fetch('/api/facility/edge-tokens', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            label: trimmedLabel,
            siteLocationId: mintSiteLocationId,
            expiresAt: expiresAtIso,
          }),
        });
        const body = await res.json();
        if (!res.ok) {
          throw new Error(body?.error?.message ?? 'Failed to mint edge token.');
        }

        setTokens((prev) => [body.token, ...prev]);
        setMintLabel('');
        setMintExpiresAt('');
        setStatusMessage(
          `Minted edge token "${body.token.label}" (${body.token.fingerprint}).`,
        );
        openRevealModal({
          title: 'Edge Token Minted — Copy Plaintext Secret Now',
          label: body.token.label,
          fingerprint: body.token.fingerprint,
          rawToken: body.rawToken,
        });
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : 'Failed to mint edge token.',
        );
      } finally {
        setBusyAction(null);
      }
    });
  };

  const handleRotateToken = async (token: FacilityEdgeTokenSummary) => {
    setErrorMessage(null);
    setStatusMessage(null);

    await runWithAal2(`Rotate Edge Token (${token.label})`, async () => {
      setBusyAction(`rotate:${token.id}`);
      try {
        const res = await fetch(
          `/api/facility/edge-tokens/${encodeURIComponent(token.id)}/rotate`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          },
        );
        const body = await res.json();
        if (!res.ok) {
          throw new Error(
            body?.error?.message ?? 'Failed to rotate edge token.',
          );
        }

        setTokens((prev) => [
          body.newToken,
          ...prev.map((item) =>
            item.id === body.revokedToken.id ? body.revokedToken : item,
          ),
        ]);
        setStatusMessage(
          `Rotated "${token.label}": old ${body.revokedToken.fingerprint} revoked, new ${body.newToken.fingerprint} active.`,
        );
        openRevealModal({
          title: 'Edge Token Rotated — Copy Replacement Secret Now',
          label: body.newToken.label,
          fingerprint: body.newToken.fingerprint,
          rawToken: body.rawToken,
        });
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : 'Failed to rotate edge token.',
        );
      } finally {
        setBusyAction(null);
      }
    });
  };

  const handleRevokeToken = async (token: FacilityEdgeTokenSummary) => {
    setErrorMessage(null);
    setStatusMessage(null);

    await runWithAal2(`Revoke Edge Token (${token.label})`, async () => {
      setBusyAction(`revoke:${token.id}`);
      try {
        const res = await fetch(
          `/api/facility/edge-tokens/${encodeURIComponent(token.id)}/revoke`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reason: 'Revoked via Facility OS admin UI',
            }),
          },
        );
        const body = await res.json();
        if (!res.ok) {
          throw new Error(
            body?.error?.message ?? 'Failed to revoke edge token.',
          );
        }

        setTokens((prev) =>
          prev.map((item) => (item.id === body.token.id ? body.token : item)),
        );
        setStatusMessage(
          `Revoked edge token "${body.token.label}" (${body.token.fingerprint}).`,
        );
      } catch (err) {
        setErrorMessage(
          err instanceof Error ? err.message : 'Failed to revoke edge token.',
        );
      } finally {
        setBusyAction(null);
      }
    });
  };

  const handleFilterChange = async (nextFilter: AlertIncidentFeedFilter) => {
    setIncidentFilter(nextFilter);
    setErrorMessage(null);
    try {
      await refreshIncidents(nextFilter);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Failed to filter incidents.',
      );
    }
  };

  const handleAcknowledgeIncident = async (
    incident: FacilityAlertIncidentFeedItem,
  ) => {
    setErrorMessage(null);
    setStatusMessage(null);
    setBusyAction(`ack:${incident.id}`);
    try {
      const notes = ackNotesById[incident.id]?.trim();
      const res = await fetch(
        `/api/facility/alert-incidents/${encodeURIComponent(incident.id)}/acknowledge`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(notes ? { notes } : {}),
        },
      );
      const body = await res.json();
      if (!res.ok) {
        throw new Error(
          body?.error?.message ?? 'Failed to acknowledge alert incident.',
        );
      }

      setIncidents((prev) =>
        prev.map((item) =>
          item.id === body.incident.id ? body.incident : item,
        ),
      );
      setStatusMessage(
        `Acknowledged alert "${incident.alertRuleName}" (${incident.zoneCode}).`,
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Failed to acknowledge alert incident.',
      );
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <main
      data-testid="facility-admin-page"
      style={{
        maxWidth: '1120px',
        margin: '0 auto',
        padding: '24px 16px 48px',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        color: '#111827',
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '12px',
          flexWrap: 'wrap',
          marginBottom: '16px',
        }}
      >
        <div>
          <Link
            href="/"
            style={{
              fontSize: '13px',
              fontWeight: 600,
              color: '#1D4ED8',
              textDecoration: 'none',
            }}
          >
            ← Back to Workspace Hub
          </Link>
          <h1
            style={{
              fontSize: '24px',
              fontWeight: 800,
              margin: '6px 0 4px',
            }}
          >
            Facility Edge Tokens &amp; Alert Incidents
          </h1>
          <p style={{ margin: 0, fontSize: '14px', color: '#4B5563' }}>
            {props.organizationName} ({props.actorRole} · MFA{' '}
            <strong data-testid="facility-aal-badge">{effectiveAal}</strong>)
          </p>
        </div>

        <div
          data-testid="facility-telemetry-notice"
          style={{
            padding: '10px 14px',
            backgroundColor: '#F0F9FF',
            border: '1px solid #BAE6FD',
            borderRadius: '8px',
            fontSize: '13px',
            color: '#0C4A6E',
            maxWidth: '420px',
          }}
        >
          <strong>Live Room Charts:</strong> Served by Home Assistant &amp;
          Grafana on the Mini PC. This ERP view manages edge gateway credentials
          and alert acknowledgments.
        </div>
      </div>

      {statusMessage && (
        <div
          role="status"
          data-testid="facility-status-banner"
          style={{
            marginBottom: '16px',
            padding: '10px 14px',
            backgroundColor: '#ECFDF5',
            border: '1px solid #6EE7B7',
            borderRadius: '8px',
            color: '#065F46',
            fontWeight: 600,
            fontSize: '14px',
          }}
        >
          {statusMessage}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          data-testid="facility-error-banner"
          style={{
            marginBottom: '16px',
            padding: '10px 14px',
            backgroundColor: '#FEF2F2',
            border: '1px solid #FCA5A5',
            borderRadius: '8px',
            color: '#991B1B',
            fontWeight: 600,
            fontSize: '14px',
          }}
        >
          {errorMessage}
        </div>
      )}

      {props.canManageTokens && (
        <section
          data-testid="edge-token-section"
          style={{
            backgroundColor: '#FFFFFF',
            border: '1px solid #E5E7EB',
            borderRadius: '12px',
            padding: '20px',
            marginBottom: '24px',
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '12px',
              marginBottom: '16px',
            }}
          >
            <div>
              <h2 style={{ fontSize: '18px', fontWeight: 700, margin: 0 }}>
                FacilityEdgeToken Credentials (aal2)
              </h2>
              <p
                style={{
                  margin: '4px 0 0',
                  fontSize: '13px',
                  color: '#4B5563',
                }}
              >
                Only SHA-256 hashes are stored in PostgreSQL. Plaintext secrets
                are revealed once on mint or rotation.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null);
                void refreshTokens().catch((err: unknown) => {
                  setErrorMessage(
                    err instanceof Error
                      ? err.message
                      : 'Failed to load edge tokens.',
                  );
                });
              }}
              style={{
                padding: '7px 12px',
                borderRadius: '6px',
                border: '1px solid #D1D5DB',
                backgroundColor: '#F9FAFB',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Refresh Tokens
            </button>
          </div>

          <form
            onSubmit={handleMintSubmit}
            data-testid="mint-token-form"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
              gap: '12px',
              padding: '14px',
              backgroundColor: '#F9FAFB',
              borderRadius: '8px',
              border: '1px solid #E5E7EB',
              marginBottom: '16px',
              alignItems: 'end',
            }}
          >
            <div>
              <label
                htmlFor="mint-token-label"
                style={{
                  display: 'block',
                  fontSize: '13px',
                  fontWeight: 600,
                  marginBottom: '4px',
                }}
              >
                Gateway / Device Label
              </label>
              <input
                id="mint-token-label"
                data-testid="mint-token-label"
                type="text"
                required
                placeholder="e.g. Brockville Mini PC #1"
                value={mintLabel}
                onChange={(e) => setMintLabel(e.target.value)}
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  borderRadius: '6px',
                  border: '1px solid #D1D5DB',
                  boxSizing: 'border-box',
                }}
              />
            </div>

            <div>
              <label
                htmlFor="mint-token-location"
                style={{
                  display: 'block',
                  fontSize: '13px',
                  fontWeight: 600,
                  marginBottom: '4px',
                }}
              >
                Site Location
              </label>
              <select
                id="mint-token-location"
                data-testid="mint-token-location"
                value={mintSiteLocationId}
                onChange={(e) => setMintSiteLocationId(e.target.value)}
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  borderRadius: '6px',
                  border: '1px solid #D1D5DB',
                  backgroundColor: '#FFFFFF',
                  boxSizing: 'border-box',
                }}
              >
                {siteLocations.map((loc) => (
                  <option key={loc.id} value={loc.id}>
                    {loc.siteCode} · {loc.zoneCode} — {loc.label} (
                    {loc.locationOperationalStatus})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="mint-token-expires"
                style={{
                  display: 'block',
                  fontSize: '13px',
                  fontWeight: 600,
                  marginBottom: '4px',
                }}
              >
                Expires At (optional)
              </label>
              <input
                id="mint-token-expires"
                data-testid="mint-token-expires"
                type="datetime-local"
                value={mintExpiresAt}
                onChange={(e) => setMintExpiresAt(e.target.value)}
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  borderRadius: '6px',
                  border: '1px solid #D1D5DB',
                  boxSizing: 'border-box',
                }}
              />
            </div>

            <div>
              <button
                type="submit"
                data-testid="mint-token-submit"
                disabled={busyAction === 'mint'}
                style={{
                  width: '100%',
                  padding: '9px 14px',
                  borderRadius: '6px',
                  border: 'none',
                  backgroundColor: '#111827',
                  color: '#FFFFFF',
                  fontWeight: 700,
                  cursor: busyAction === 'mint' ? 'not-allowed' : 'pointer',
                }}
              >
                {busyAction === 'mint' ? 'Minting...' : 'Mint Token (aal2)'}
              </button>
            </div>
          </form>

          {tokens.length === 0 ? (
            <p
              data-testid="edge-tokens-empty"
              style={{ color: '#6B7280', fontSize: '14px', margin: 0 }}
            >
              No edge gateway tokens have been minted for this organization yet.
            </p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table
                data-testid="edge-tokens-table"
                style={{
                  width: '100%',
                  borderCollapse: 'collapse',
                  fontSize: '13px',
                }}
              >
                <thead>
                  <tr
                    style={{
                      borderBottom: '2px solid #E5E7EB',
                      textAlign: 'left',
                    }}
                  >
                    <th style={{ padding: '8px' }}>Gateway</th>
                    <th style={{ padding: '8px' }}>Fingerprint</th>
                    <th style={{ padding: '8px' }}>Status</th>
                    <th style={{ padding: '8px' }}>Last Used</th>
                    <th style={{ padding: '8px' }}>Expires</th>
                    <th style={{ padding: '8px' }}>Revoked</th>
                    <th style={{ padding: '8px' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((token) => (
                    <tr
                      key={token.id}
                      data-testid={`edge-token-row-${token.id}`}
                      style={{ borderBottom: '1px solid #F3F4F6' }}
                    >
                      <td style={{ padding: '8px' }}>
                        <div style={{ fontWeight: 700 }}>{token.label}</div>
                        <div style={{ fontSize: '12px', color: '#6B7280' }}>
                          {token.siteCode} · {token.siteLocationName}
                        </div>
                      </td>
                      <td style={{ padding: '8px', fontFamily: 'monospace' }}>
                        {token.fingerprint}
                      </td>
                      <td style={{ padding: '8px' }}>
                        <span
                          style={{
                            ...statusBadgeStyle(token.status),
                            padding: '2px 8px',
                            borderRadius: '999px',
                            fontSize: '11px',
                            fontWeight: 700,
                          }}
                        >
                          {token.status}
                        </span>
                      </td>
                      <td style={{ padding: '8px' }}>
                        {formatDateTime(token.lastUsedAt)}
                      </td>
                      <td style={{ padding: '8px' }}>
                        {formatDateTime(token.expiresAt)}
                      </td>
                      <td style={{ padding: '8px' }}>
                        {formatDateTime(token.revokedAt)}
                      </td>
                      <td style={{ padding: '8px' }}>
                        <div style={{ display: 'flex', gap: '8px' }}>
                          <button
                            type="button"
                            data-testid={`rotate-token-btn-${token.id}`}
                            disabled={
                              token.status === 'REVOKED' ||
                              busyAction === `rotate:${token.id}`
                            }
                            onClick={() => void handleRotateToken(token)}
                            style={{
                              padding: '5px 10px',
                              borderRadius: '6px',
                              border: '1px solid #D1D5DB',
                              backgroundColor: '#FFFFFF',
                              fontWeight: 600,
                              cursor:
                                token.status === 'REVOKED'
                                  ? 'not-allowed'
                                  : 'pointer',
                            }}
                          >
                            Rotate
                          </button>
                          <button
                            type="button"
                            data-testid={`revoke-token-btn-${token.id}`}
                            disabled={
                              token.status === 'REVOKED' ||
                              busyAction === `revoke:${token.id}`
                            }
                            onClick={() => void handleRevokeToken(token)}
                            style={{
                              padding: '5px 10px',
                              borderRadius: '6px',
                              border: '1px solid #FCA5A5',
                              backgroundColor: '#FEF2F2',
                              color: '#991B1B',
                              fontWeight: 600,
                              cursor:
                                token.status === 'REVOKED'
                                  ? 'not-allowed'
                                  : 'pointer',
                            }}
                          >
                            Revoke
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <section
        data-testid="alert-incident-section"
        style={{
          backgroundColor: '#FFFFFF',
          border: '1px solid #E5E7EB',
          borderRadius: '12px',
          padding: '20px',
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '12px',
            marginBottom: '16px',
          }}
        >
          <div>
            <h2 style={{ fontSize: '18px', fontWeight: 700, margin: 0 }}>
              Facility Alert Incident Feed
            </h2>
            <p
              style={{
                margin: '4px 0 0',
                fontSize: '13px',
                color: '#4B5563',
              }}
            >
              Read-only environmental alarm log with operator acknowledgment.
            </p>
          </div>

          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <label
              htmlFor="incident-status-filter"
              style={{ fontSize: '13px', fontWeight: 600 }}
            >
              Filter:
            </label>
            <select
              id="incident-status-filter"
              data-testid="incident-status-filter"
              value={incidentFilter}
              onChange={(e) =>
                void handleFilterChange(
                  e.target.value as AlertIncidentFeedFilter,
                )
              }
              style={{
                padding: '6px 10px',
                borderRadius: '6px',
                border: '1px solid #D1D5DB',
                backgroundColor: '#FFFFFF',
              }}
            >
              <option value="all">All</option>
              <option value="unacknowledged">Unacknowledged</option>
              <option value="acknowledged">Acknowledged</option>
              <option value="resolved">Resolved</option>
            </select>
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null);
                void refreshIncidents(incidentFilter).catch((err: unknown) => {
                  setErrorMessage(
                    err instanceof Error
                      ? err.message
                      : 'Failed to load alert incidents.',
                  );
                });
              }}
              style={{
                padding: '7px 12px',
                borderRadius: '6px',
                border: '1px solid #D1D5DB',
                backgroundColor: '#F9FAFB',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Refresh Feed
            </button>
          </div>
        </div>

        {incidents.length === 0 ? (
          <p
            data-testid="alert-incidents-empty"
            style={{ color: '#6B7280', fontSize: '14px', margin: 0 }}
          >
            No facility alert incidents match the selected filter.
          </p>
        ) : (
          <div style={{ display: 'grid', gap: '12px' }}>
            {incidents.map((incident) => {
              const isAcknowledged = incident.acknowledgedAt !== null;
              return (
                <div
                  key={incident.id}
                  data-testid={`alert-incident-card-${incident.id}`}
                  style={{
                    border: '1px solid #E5E7EB',
                    borderRadius: '10px',
                    padding: '14px',
                    backgroundColor: isAcknowledged ? '#F9FAFB' : '#FFFFFF',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'flex-start',
                      flexWrap: 'wrap',
                      gap: '12px',
                    }}
                  >
                    <div>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <span
                          style={{
                            ...severityBadgeStyle(incident.severity),
                            padding: '2px 8px',
                            borderRadius: '999px',
                            fontSize: '11px',
                            fontWeight: 700,
                          }}
                        >
                          {incident.severity}
                        </span>
                        <strong style={{ fontSize: '15px' }}>
                          {incident.alertRuleName}
                        </strong>
                        <span style={{ fontSize: '13px', color: '#4B5563' }}>
                          Peak:{' '}
                          {formatPeakMetric(
                            incident.metric,
                            incident.peakValueMilli,
                          )}
                        </span>
                      </div>
                      <p
                        style={{
                          margin: '6px 0 0',
                          fontSize: '13px',
                          color: '#374151',
                        }}
                      >
                        Room: <strong>{incident.zoneCode}</strong> (
                        {incident.locationLabel}) · Device:{' '}
                        <strong>{incident.deviceDisplayName}</strong> (
                        {incident.externalDeviceId})
                      </p>
                      <p
                        style={{
                          margin: '4px 0 0',
                          fontSize: '12px',
                          color: '#6B7280',
                        }}
                      >
                        Triggered: {formatDateTime(incident.triggeredAt)}
                        {incident.resolvedAt
                          ? ` · Resolved: ${formatDateTime(incident.resolvedAt)}`
                          : ''}
                      </p>
                      {isAcknowledged && (
                        <p
                          data-testid={`incident-ack-meta-${incident.id}`}
                          style={{
                            margin: '6px 0 0',
                            fontSize: '12px',
                            color: '#065F46',
                            fontWeight: 600,
                          }}
                        >
                          Acknowledged at{' '}
                          {formatDateTime(incident.acknowledgedAt)} ·
                          Membership {incident.acknowledgedByMembershipId}
                          {incident.notes ? ` · Notes: ${incident.notes}` : ''}
                        </p>
                      )}
                    </div>

                    {props.canAcknowledgeIncidents && !isAcknowledged && (
                      <div
                        style={{
                          display: 'flex',
                          gap: '8px',
                          alignItems: 'center',
                          flexWrap: 'wrap',
                        }}
                      >
                        <input
                          type="text"
                          aria-label={`Acknowledge notes for ${incident.alertRuleName}`}
                          data-testid={`ack-notes-input-${incident.id}`}
                          placeholder="Optional ack notes"
                          value={ackNotesById[incident.id] ?? ''}
                          onChange={(e) =>
                            setAckNotesById((prev) => ({
                              ...prev,
                              [incident.id]: e.target.value,
                            }))
                          }
                          style={{
                            padding: '6px 10px',
                            borderRadius: '6px',
                            border: '1px solid #D1D5DB',
                            fontSize: '13px',
                          }}
                        />
                        <button
                          type="button"
                          data-testid={`ack-incident-btn-${incident.id}`}
                          disabled={busyAction === `ack:${incident.id}`}
                          onClick={() => void handleAcknowledgeIncident(incident)}
                          style={{
                            padding: '7px 14px',
                            borderRadius: '6px',
                            border: 'none',
                            backgroundColor: '#1D4ED8',
                            color: '#FFFFFF',
                            fontWeight: 700,
                            cursor:
                              busyAction === `ack:${incident.id}`
                                ? 'not-allowed'
                                : 'pointer',
                          }}
                        >
                          {busyAction === `ack:${incident.id}`
                            ? 'Acknowledging...'
                            : 'Acknowledge'}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {revealModal && (
        <div
          role="dialog"
          aria-modal="true"
          data-testid="edge-token-reveal-modal"
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(17, 24, 39, 0.72)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px',
            zIndex: 55,
          }}
        >
          <div
            style={{
              width: '100%',
              maxWidth: '540px',
              backgroundColor: '#FFFFFF',
              borderRadius: '12px',
              padding: '20px',
              boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.25)',
            }}
          >
            <h2
              style={{
                fontSize: '18px',
                fontWeight: 800,
                marginTop: 0,
                marginBottom: '8px',
              }}
            >
              {revealModal.title}
            </h2>
            <p
              style={{
                fontSize: '13px',
                color: '#991B1B',
                backgroundColor: '#FEF2F2',
                border: '1px solid #FCA5A5',
                borderRadius: '8px',
                padding: '10px',
                fontWeight: 600,
              }}
            >
              This plaintext Bearer token is shown only once and cannot be
              retrieved again. Store it securely in the Brockville Mini PC edge
              gateway configuration.
            </p>
            <p style={{ fontSize: '13px', margin: '10px 0 6px' }}>
              <strong>Gateway:</strong> {revealModal.label} (
              <code>{revealModal.fingerprint}</code>)
            </p>
            <div
              style={{
                display: 'flex',
                gap: '8px',
                alignItems: 'center',
                marginBottom: '14px',
              }}
            >
              <code
                data-testid="edge-token-plaintext-value"
                style={{
                  flex: 1,
                  padding: '10px',
                  backgroundColor: '#F3F4F6',
                  border: '1px solid #D1D5DB',
                  borderRadius: '6px',
                  wordBreak: 'break-all',
                  fontSize: '12px',
                }}
              >
                {revealModal.rawToken}
              </code>
              <button
                type="button"
                data-testid="edge-token-copy-btn"
                onClick={() => void handleCopyToken()}
                style={{
                  padding: '9px 14px',
                  borderRadius: '6px',
                  border: '1px solid #D1D5DB',
                  backgroundColor: '#111827',
                  color: '#FFFFFF',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                {copiedToken ? 'Copied' : 'Copy'}
              </button>
            </div>

            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '13px',
                fontWeight: 600,
                marginBottom: '14px',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                data-testid="edge-token-confirm-checkbox"
                checked={confirmedSaved}
                onChange={(e) => setConfirmedSaved(e.target.checked)}
              />
              I have copied and securely stored this plaintext token.
            </label>

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                data-testid="edge-token-reveal-close-btn"
                disabled={!confirmedSaved}
                onClick={closeRevealModal}
                style={{
                  padding: '8px 16px',
                  borderRadius: '6px',
                  border: 'none',
                  backgroundColor: confirmedSaved ? '#1D4ED8' : '#9CA3AF',
                  color: '#FFFFFF',
                  fontWeight: 700,
                  cursor: confirmedSaved ? 'pointer' : 'not-allowed',
                }}
              >
                Done &amp; Clear Secret
              </button>
            </div>
          </div>
        </div>
      )}

      <MfaStepUpModal {...modalProps} />
    </main>
  );
}
