'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { createBrowserClient } from '@supabase/ssr';
import type { UserRole } from '@prisma/client';
import QRCode from 'qrcode';
import type {
  SupabaseBrowserClientFactory,
  SupabaseBrowserMfaClient,
  SupabaseBrowserMfaFactor,
} from '@/app/components/MfaStepUpModal';

export interface SecuritySettingsClientProps {
  readonly userId: string;
  readonly role: UserRole;
  readonly initialAal: 'aal1' | 'aal2';
  readonly initialMfaEnrolled: boolean;
  readonly requiresMfaEnrollment: boolean;
  readonly supabaseUrl: string | null;
  readonly supabaseAnonKey: string | null;
  readonly createSupabaseClient?: SupabaseBrowserClientFactory;
  readonly onRouterRefresh?: () => void;
}

interface PendingTotpEnrollment {
  readonly factorId: string;
  readonly qrDataUrl: string | null;
  readonly secret: string;
  readonly replacingFactorId: string | null;
}

function isSafeQrImageDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^data:image\/(?:png|svg\+xml|jpeg|webp);/i.test(value.trim())
  );
}

export function SecuritySettingsClient({
  userId,
  role,
  initialAal,
  initialMfaEnrolled,
  requiresMfaEnrollment,
  supabaseUrl,
  supabaseAnonKey,
  createSupabaseClient,
  onRouterRefresh,
}: SecuritySettingsClientProps): React.ReactElement {
  const router = useRouter();
  const [factors, setFactors] = useState<readonly SupabaseBrowserMfaFactor[]>(
    [],
  );
  const [aal, setAal] = useState<'aal1' | 'aal2'>(initialAal);
  const [mfaEnrolled, setMfaEnrolled] = useState<boolean>(initialMfaEnrolled);
  const [loading, setLoading] = useState<boolean>(true);
  const [busy, setBusy] = useState<boolean>(false);
  const [pending, setPending] = useState<PendingTotpEnrollment | null>(null);
  const [verifyCode, setVerifyCode] = useState<string>('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState<boolean>(false);

  const client = useMemo<SupabaseBrowserMfaClient | null>(() => {
    if (!supabaseUrl || !supabaseAnonKey) {
      return null;
    }
    if (createSupabaseClient) {
      return createSupabaseClient(supabaseUrl, supabaseAnonKey);
    }
    return createBrowserClient(
      supabaseUrl,
      supabaseAnonKey,
    ) as unknown as SupabaseBrowserMfaClient;
  }, [createSupabaseClient, supabaseAnonKey, supabaseUrl]);

  const refreshFactors = useCallback(async () => {
    if (!client) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [factorsRes, aalRes] = await Promise.all([
        client.auth.mfa.listFactors(),
        client.auth.mfa.getAuthenticatorAssuranceLevel(),
      ]);
      const rawTotp = Array.isArray(factorsRes.data?.totp)
        ? factorsRes.data.totp
        : (factorsRes.data?.all ?? []).filter((f) => f.factor_type === 'totp');
      setFactors(rawTotp);
      if (aalRes.data?.currentLevel) {
        setAal(aalRes.data.currentLevel);
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to load MFA factors.',
      );
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void refreshFactors();
  }, [refreshFactors]);

  const syncServerMfaStatus = useCallback(async () => {
    const res = await fetch('/api/auth/mfa/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const json = (await res.json()) as {
      ok?: boolean;
      mfaEnrolled?: boolean;
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(
        json.error?.message ?? 'Failed to sync MFA enrollment with server.',
      );
    }
    if (typeof json.mfaEnrolled === 'boolean') {
      setMfaEnrolled(json.mfaEnrolled);
    }
    if (onRouterRefresh) {
      onRouterRefresh();
    } else {
      try {
        router.refresh();
      } catch {
        // Ignore outside Next.js router context.
      }
    }
  }, [onRouterRefresh, router]);

  const verifiedFactors = useMemo(
    () => factors.filter((f) => f.status === 'verified'),
    [factors],
  );

  const startEnrollment = useCallback(
    async (replacingFactorId: string | null) => {
      if (!client || typeof client.auth.mfa.enroll !== 'function') {
        setErrorMessage(
          'Supabase MFA enrollment is not configured in this environment.',
        );
        return;
      }
      setBusy(true);
      setErrorMessage(null);
      setStatusMessage(null);
      setVerifyCode('');
      setCopiedSecret(false);

      try {
        const { data, error } = await client.auth.mfa.enroll({
          factorType: 'totp',
          friendlyName: replacingFactorId
            ? 'Replacement Authenticator'
            : 'Primary Authenticator',
        });
        if (error || !data) {
          setErrorMessage(
            error?.message ?? 'Unable to initiate TOTP enrollment.',
          );
          return;
        }

        let qrDataUrl: string | null = null;
        if (isSafeQrImageDataUrl(data.totp?.qr_code)) {
          qrDataUrl = data.totp.qr_code;
        } else if (data.totp?.uri) {
          qrDataUrl = await QRCode.toDataURL(data.totp.uri, {
            width: 220,
            margin: 1,
          });
        }

        setPending({
          factorId: data.id,
          qrDataUrl,
          secret: data.totp?.secret ?? '',
          replacingFactorId,
        });
      } catch (err) {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'Unable to initiate TOTP enrollment.',
        );
      } finally {
        setBusy(false);
      }
    },
    [client],
  );

  const handleVerifyPending = useCallback(async () => {
    if (!client || !pending) {
      return;
    }
    const trimmed = verifyCode.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(trimmed)) {
      setErrorMessage('Enter the 6-digit code from your authenticator app.');
      return;
    }

    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const { error: verifyError } = await client.auth.mfa.challengeAndVerify({
        factorId: pending.factorId,
        code: trimmed,
      });
      if (verifyError) {
        setErrorMessage(
          verifyError.message ??
            'Verification failed. Existing authenticator was left unchanged.',
        );
        return;
      }

      // Add-before-delete: only unenroll the prior factor AFTER the replacement verifies.
      let unenrollFailed = false;
      if (
        pending.replacingFactorId &&
        typeof client.auth.mfa.unenroll === 'function'
      ) {
        const { error: unenrollError } = await client.auth.mfa.unenroll({
          factorId: pending.replacingFactorId,
        });
        if (unenrollError) {
          unenrollFailed = true;
          setErrorMessage(
            unenrollError.message ??
              'New authenticator verified, but failed to remove the old factor.',
          );
        }
      }

      await syncServerMfaStatus();
      await refreshFactors();
      setPending(null);
      setVerifyCode('');
      if (!unenrollFailed) {
        setStatusMessage(
          pending.replacingFactorId
            ? 'Replacement TOTP authenticator verified and previous factor removed.'
            : 'TOTP authenticator enrolled and verified.',
        );
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Failed to verify authenticator.',
      );
    } finally {
      setBusy(false);
    }
  }, [client, pending, refreshFactors, syncServerMfaStatus, verifyCode]);

  const handleCancelPending = useCallback(async () => {
    if (!pending) {
      return;
    }
    if (client && typeof client.auth.mfa.unenroll === 'function') {
      try {
        await client.auth.mfa.unenroll({ factorId: pending.factorId });
      } catch {
        // Ignore cleanup failure on abandoned unverified factor.
      }
    }
    setPending(null);
    setVerifyCode('');
    setErrorMessage(null);
  }, [client, pending]);

  const handleUnenrollLastFactor = useCallback(
    async (factorId: string) => {
      if (requiresMfaEnrollment && verifiedFactors.length <= 1) {
        setErrorMessage(
          'Your role requires active MFA. Use "Replace Authenticator" to swap factors safely.',
        );
        return;
      }
      if (!client || typeof client.auth.mfa.unenroll !== 'function') {
        return;
      }
      setBusy(true);
      setErrorMessage(null);
      setStatusMessage(null);
      try {
        const { error } = await client.auth.mfa.unenroll({ factorId });
        if (error) {
          setErrorMessage(
            error.message ?? 'Failed to remove TOTP authenticator.',
          );
          return;
        }
        await syncServerMfaStatus();
        await refreshFactors();
        setStatusMessage('TOTP authenticator removed.');
      } catch (err) {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'Failed to remove TOTP authenticator.',
        );
      } finally {
        setBusy(false);
      }
    },
    [
      client,
      refreshFactors,
      requiresMfaEnrollment,
      syncServerMfaStatus,
      verifiedFactors.length,
    ],
  );

  const handleCopySecret = useCallback(async () => {
    if (!pending?.secret || typeof navigator === 'undefined') {
      return;
    }
    try {
      await navigator.clipboard.writeText(pending.secret);
      setCopiedSecret(true);
    } catch {
      setCopiedSecret(false);
    }
  }, [pending?.secret]);

  return (
    <main
      data-testid="security-settings-page"
      style={{
        maxWidth: '760px',
        margin: '24px auto',
        padding: '0 20px 48px',
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '12px',
          flexWrap: 'wrap',
          marginBottom: '20px',
        }}
      >
        <div>
          <h1 style={{ margin: '0 0 6px', fontSize: '26px', fontWeight: 800 }}>
            Security &amp; TOTP MFA Settings
          </h1>
          <p style={{ margin: 0, fontSize: '14px', color: '#334155' }}>
            User: <code>{userId}</code> • Role: <strong>{role}</strong> •
            Assurance: <strong>{aal.toUpperCase()}</strong> • Server MFA
            Enrolled:{' '}
            <strong data-testid="server-mfa-enrolled-badge">
              {mfaEnrolled ? 'YES' : 'NO'}
            </strong>
          </p>
        </div>
        <Link
          href="/"
          data-testid="security-back-home-link"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            minHeight: '56px',
            padding: '0 18px',
            backgroundColor: '#E2E8F0',
            color: '#0F172A',
            border: '2px solid #475569',
            borderRadius: '8px',
            fontSize: '15px',
            fontWeight: 800,
            textDecoration: 'none',
          }}
        >
          Back to Workspace Hub
        </Link>
      </div>

      {requiresMfaEnrollment && !mfaEnrolled ? (
        <section
          role="alert"
          data-testid="mfa-enrollment-required-banner"
          style={{
            padding: '16px',
            marginBottom: '20px',
            backgroundColor: '#FEF3C7',
            border: '2px solid #92400E',
            borderRadius: '10px',
            color: '#78350F',
            fontWeight: 700,
          }}
        >
          Your role ({role}) requires TOTP MFA enrollment before accessing
          operational workspaces. Enroll and verify an authenticator below.
        </section>
      ) : null}

      {statusMessage ? (
        <p
          role="status"
          data-testid="security-status-message"
          style={{
            padding: '14px',
            marginBottom: '16px',
            backgroundColor: '#ECFDF5',
            border: '2px solid #166534',
            borderRadius: '10px',
            color: '#14532D',
            fontWeight: 700,
          }}
        >
          {statusMessage}
        </p>
      ) : null}

      {errorMessage ? (
        <p
          role="alert"
          data-testid="security-error-message"
          style={{
            padding: '14px',
            marginBottom: '16px',
            backgroundColor: '#FEF2F2',
            border: '2px solid #991B1B',
            borderRadius: '10px',
            color: '#991B1B',
            fontWeight: 700,
          }}
        >
          {errorMessage}
        </p>
      ) : null}

      <section
        style={{
          padding: '20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #CBD5E1',
          borderRadius: '12px',
          marginBottom: '20px',
        }}
      >
        <h2 style={{ margin: '0 0 12px', fontSize: '18px', fontWeight: 800 }}>
          Enrolled TOTP Authenticators
        </h2>
        {loading ? (
          <p>Loading MFA factors…</p>
        ) : verifiedFactors.length === 0 ? (
          <div>
            <p
              data-testid="no-totp-factors-message"
              style={{ margin: '0 0 14px', color: '#475569', fontWeight: 600 }}
            >
              No verified TOTP authenticator is currently enrolled.
            </p>
            {!pending ? (
              <button
                type="button"
                data-testid="enroll-totp-btn"
                disabled={busy || !client}
                onClick={() => void startEnrollment(null)}
                style={{
                  minHeight: '56px',
                  padding: '0 20px',
                  backgroundColor: '#0F172A',
                  color: '#FFFFFF',
                  border: '2px solid #0F172A',
                  borderRadius: '8px',
                  fontSize: '16px',
                  fontWeight: 800,
                  cursor: 'pointer',
                }}
              >
                Enroll TOTP Authenticator
              </button>
            ) : null}
          </div>
        ) : (
          <div style={{ display: 'grid', gap: '12px' }}>
            {verifiedFactors.map((factor) => (
              <div
                key={factor.id}
                data-testid={`verified-factor-${factor.id}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '12px',
                  flexWrap: 'wrap',
                  padding: '14px',
                  backgroundColor: '#F8FAFC',
                  border: '2px solid #94A3B8',
                  borderRadius: '10px',
                }}
              >
                <div>
                  <div style={{ fontWeight: 800, fontSize: '15px' }}>
                    {factor.friendly_name || 'TOTP Authenticator'}
                  </div>
                  <div style={{ fontSize: '13px', color: '#475569' }}>
                    ID: <code>{factor.id}</code> • Status:{' '}
                    <strong>{factor.status}</strong>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    data-testid={`replace-factor-btn-${factor.id}`}
                    disabled={busy || Boolean(pending)}
                    onClick={() => void startEnrollment(factor.id)}
                    style={{
                      minHeight: '56px',
                      padding: '0 18px',
                      backgroundColor: '#1D4ED8',
                      color: '#FFFFFF',
                      border: '2px solid #1E40AF',
                      borderRadius: '8px',
                      fontSize: '15px',
                      fontWeight: 800,
                      cursor: 'pointer',
                    }}
                  >
                    Replace Authenticator
                  </button>
                  {!(requiresMfaEnrollment && verifiedFactors.length <= 1) ? (
                    <button
                      type="button"
                      data-testid={`remove-factor-btn-${factor.id}`}
                      disabled={busy || Boolean(pending)}
                      onClick={() => void handleUnenrollLastFactor(factor.id)}
                      style={{
                        minHeight: '56px',
                        padding: '0 18px',
                        backgroundColor: '#991B1B',
                        color: '#FFFFFF',
                        border: '2px solid #7F1D1D',
                        borderRadius: '8px',
                        fontSize: '15px',
                        fontWeight: 800,
                        cursor: 'pointer',
                      }}
                    >
                      Remove
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {pending ? (
        <section
          data-testid="pending-totp-enrollment-panel"
          style={{
            padding: '20px',
            backgroundColor: '#F8FAFC',
            border: '3px solid #0F172A',
            borderRadius: '12px',
          }}
        >
          <h2 style={{ margin: '0 0 8px', fontSize: '18px', fontWeight: 800 }}>
            {pending.replacingFactorId
              ? 'Verify Replacement TOTP Authenticator'
              : 'Complete TOTP Authenticator Enrollment'}
          </h2>
          <p style={{ margin: '0 0 16px', fontSize: '14px', color: '#334155' }}>
            Scan the QR code or enter the manual secret in your authenticator
            app, then submit the 6-digit code.{' '}
            {pending.replacingFactorId
              ? 'Your existing authenticator remains active until this replacement is verified.'
              : ''}
          </p>

          {pending.qrDataUrl ? (
            <div style={{ marginBottom: '16px' }}>
              <img
                src={pending.qrDataUrl}
                alt="TOTP Authenticator QR Code"
                data-testid="totp-qr-image"
                width={220}
                height={220}
                style={{
                  border: '2px solid #0F172A',
                  borderRadius: '8px',
                  backgroundColor: '#FFFFFF',
                }}
              />
            </div>
          ) : null}

          {pending.secret ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                flexWrap: 'wrap',
                marginBottom: '16px',
                padding: '12px',
                backgroundColor: '#FFFFFF',
                border: '1px solid #CBD5E1',
                borderRadius: '8px',
              }}
            >
              <span style={{ fontSize: '13px', fontWeight: 700 }}>
                Manual Secret:
              </span>
              <code
                data-testid="totp-manual-secret"
                style={{ fontSize: '15px', fontWeight: 800 }}
              >
                {pending.secret}
              </code>
              <button
                type="button"
                data-testid="copy-totp-secret-btn"
                onClick={() => void handleCopySecret()}
                style={{
                  minHeight: '56px',
                  padding: '0 14px',
                  backgroundColor: '#E2E8F0',
                  color: '#0F172A',
                  border: '2px solid #475569',
                  borderRadius: '8px',
                  fontSize: '14px',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                {copiedSecret ? 'Copied' : 'Copy Secret'}
              </button>
            </div>
          ) : null}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleVerifyPending();
            }}
          >
            <label
              style={{
                display: 'block',
                marginBottom: '14px',
                fontSize: '14px',
                fontWeight: 700,
              }}
            >
              6-Digit Verification Code
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                data-testid="totp-verify-code-input"
                value={verifyCode}
                onChange={(e) => setVerifyCode(e.target.value)}
                placeholder="123456"
                style={{
                  display: 'block',
                  width: '100%',
                  maxWidth: '280px',
                  minHeight: '56px',
                  marginTop: '6px',
                  padding: '0 14px',
                  fontSize: '20px',
                  fontWeight: 800,
                  letterSpacing: '0.2em',
                  border: '2px solid #0F172A',
                  borderRadius: '8px',
                }}
              />
            </label>
            <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
              <button
                type="submit"
                data-testid="verify-totp-enrollment-btn"
                disabled={busy}
                style={{
                  minHeight: '56px',
                  padding: '0 22px',
                  backgroundColor: '#166534',
                  color: '#FFFFFF',
                  border: '2px solid #14532D',
                  borderRadius: '8px',
                  fontSize: '16px',
                  fontWeight: 800,
                  cursor: 'pointer',
                }}
              >
                {busy ? 'Verifying…' : 'Verify & Activate'}
              </button>
              <button
                type="button"
                data-testid="cancel-totp-enrollment-btn"
                disabled={busy}
                onClick={() => void handleCancelPending()}
                style={{
                  minHeight: '56px',
                  padding: '0 18px',
                  backgroundColor: '#E2E8F0',
                  color: '#0F172A',
                  border: '2px solid #475569',
                  borderRadius: '8px',
                  fontSize: '16px',
                  fontWeight: 800,
                  cursor: 'pointer',
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        </section>
      ) : null}
    </main>
  );
}
