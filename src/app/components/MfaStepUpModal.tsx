'use client';

import React, { useCallback, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { createBrowserClient } from '@supabase/ssr';

export interface SupabaseBrowserMfaFactor {
  readonly id: string;
  readonly friendly_name?: string | null;
  readonly factor_type?: string;
  readonly status: string;
}

export interface SupabaseBrowserMfaClient {
  readonly auth: {
    readonly mfa: {
      getAuthenticatorAssuranceLevel(): Promise<{
        data: {
          currentLevel: 'aal1' | 'aal2' | null;
          nextLevel: 'aal1' | 'aal2' | null;
        } | null;
        error: { message?: string } | null;
      }>;
      listFactors(): Promise<{
        data: {
          totp?: SupabaseBrowserMfaFactor[];
          all?: SupabaseBrowserMfaFactor[];
        } | null;
        error: { message?: string } | null;
      }>;
      challengeAndVerify(params: {
        factorId: string;
        code: string;
      }): Promise<{
        data: unknown;
        error: { message?: string } | null;
      }>;
      enroll?(params: {
        factorType: 'totp';
        friendlyName?: string;
      }): Promise<{
        data: {
          id: string;
          totp?: {
            qr_code?: string;
            secret?: string;
            uri?: string;
          };
        } | null;
        error: { message?: string } | null;
      }>;
      unenroll?(params: { factorId: string }): Promise<{
        data: unknown;
        error: { message?: string } | null;
      }>;
    };
  };
}

export type SupabaseBrowserClientFactory = (
  supabaseUrl: string,
  supabaseAnonKey: string,
) => SupabaseBrowserMfaClient;

export interface UseAal2StepUpOptions {
  readonly initialAal: 'aal1' | 'aal2';
  readonly supabaseUrl: string | null;
  readonly supabaseAnonKey: string | null;
  readonly createClient?: SupabaseBrowserClientFactory;
  readonly onRouterRefresh?: () => void;
}

export interface Aal2StepUpModalState {
  readonly isOpen: boolean;
  readonly actionName: string;
  readonly factors: readonly SupabaseBrowserMfaFactor[];
  readonly selectedFactorId: string;
  readonly setSelectedFactorId: (id: string) => void;
  readonly code: string;
  readonly setCode: (code: string) => void;
  readonly busy: boolean;
  readonly errorMessage: string | null;
  readonly submitStepUp: () => Promise<void>;
  readonly cancelStepUp: () => void;
}

export function useAal2StepUp(options: UseAal2StepUpOptions): {
  readonly effectiveAal: 'aal1' | 'aal2';
  readonly runWithAal2: (
    actionName: string,
    callback: () => Promise<void> | void,
  ) => Promise<void>;
  readonly modalProps: Aal2StepUpModalState;
} {
  const router = useRouter();
  const [effectiveAal, setEffectiveAal] = useState<'aal1' | 'aal2'>(
    options.initialAal,
  );
  const [isOpen, setIsOpen] = useState(false);
  const [actionName, setActionName] = useState('');
  const [factors, setFactors] = useState<readonly SupabaseBrowserMfaFactor[]>(
    [],
  );
  const [selectedFactorId, setSelectedFactorId] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const pendingCallbackRef = useRef<(() => Promise<void> | void) | null>(null);

  const client = useMemo<SupabaseBrowserMfaClient | null>(() => {
    if (!options.supabaseUrl || !options.supabaseAnonKey) {
      return null;
    }
    if (options.createClient) {
      return options.createClient(options.supabaseUrl, options.supabaseAnonKey);
    }
    return createBrowserClient(
      options.supabaseUrl,
      options.supabaseAnonKey,
    ) as unknown as SupabaseBrowserMfaClient;
  }, [options.createClient, options.supabaseAnonKey, options.supabaseUrl]);

  const cancelStepUp = useCallback(() => {
    pendingCallbackRef.current = null;
    setIsOpen(false);
    setCode('');
    setErrorMessage(null);
    setBusy(false);
  }, []);

  const runWithAal2 = useCallback(
    async (nextActionName: string, callback: () => Promise<void> | void) => {
      if (!client) {
        if (effectiveAal === 'aal2') {
          await callback();
          return;
        }
        pendingCallbackRef.current = callback;
        setActionName(nextActionName);
        setFactors([]);
        setSelectedFactorId('');
        setCode('');
        setErrorMessage(
          'Supabase authentication client is not configured for MFA step-up.',
        );
        setIsOpen(true);
        return;
      }

      try {
        const { data: aalData, error: aalError } =
          await client.auth.mfa.getAuthenticatorAssuranceLevel();
        if (!aalError && aalData?.currentLevel === 'aal2') {
          setEffectiveAal('aal2');
          await callback();
          return;
        }

        const { data: factorsData, error: factorsError } =
          await client.auth.mfa.listFactors();
        const rawTotp = Array.isArray(factorsData?.totp)
          ? factorsData.totp
          : (factorsData?.all ?? []).filter((f) => f.factor_type === 'totp');
        const verifiedFactors = rawTotp.filter((f) => f.status === 'verified');

        pendingCallbackRef.current = callback;
        setActionName(nextActionName);
        setFactors(verifiedFactors);
        setSelectedFactorId(verifiedFactors[0]?.id ?? '');
        setCode('');
        setErrorMessage(
          factorsError
            ? factorsError.message ?? 'Unable to load MFA factors.'
            : null,
        );
        setIsOpen(true);
      } catch (err) {
        pendingCallbackRef.current = callback;
        setActionName(nextActionName);
        setFactors([]);
        setSelectedFactorId('');
        setCode('');
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'Unable to verify MFA status. Please try again.',
        );
        setIsOpen(true);
      }
    },
    [client, effectiveAal],
  );

  const submitStepUp = useCallback(async () => {
    if (!client) {
      setErrorMessage(
        'Supabase authentication client is not configured for MFA step-up.',
      );
      return;
    }
    const trimmedCode = code.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(trimmedCode)) {
      setErrorMessage('Enter the 6-digit code from your authenticator app.');
      return;
    }
    if (!selectedFactorId) {
      setErrorMessage(
        'No verified TOTP authenticator is enrolled. Visit /settings/security first.',
      );
      return;
    }

    setBusy(true);
    setErrorMessage(null);
    try {
      const { error } = await client.auth.mfa.challengeAndVerify({
        factorId: selectedFactorId,
        code: trimmedCode,
      });
      if (error) {
        setErrorMessage(
          error.message ?? 'Invalid or expired authenticator code.',
        );
        return;
      }

      setEffectiveAal('aal2');
      const cb = pendingCallbackRef.current;
      pendingCallbackRef.current = null;
      setIsOpen(false);
      setCode('');
      if (options.onRouterRefresh) {
        options.onRouterRefresh();
      } else {
        try {
          router.refresh();
        } catch {
          // Ignore outside Next.js router context in unit tests.
        }
      }
      if (cb) {
        await cb();
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Failed to verify authenticator code.',
      );
    } finally {
      setBusy(false);
    }
  }, [client, code, options, router, selectedFactorId]);

  return {
    effectiveAal,
    runWithAal2,
    modalProps: {
      isOpen,
      actionName,
      factors,
      selectedFactorId,
      setSelectedFactorId,
      code,
      setCode,
      busy,
      errorMessage,
      submitStepUp,
      cancelStepUp,
    },
  };
}

export function MfaStepUpModal({
  isOpen,
  actionName,
  factors,
  selectedFactorId,
  setSelectedFactorId,
  code,
  setCode,
  busy,
  errorMessage,
  submitStepUp,
  cancelStepUp,
}: Aal2StepUpModalState): React.ReactElement | null {
  if (!isOpen) {
    return null;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="mfa-stepup-modal-title"
      data-testid="mfa-stepup-modal"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 50,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
        backgroundColor: 'rgba(15, 23, 42, 0.72)',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: '460px',
          backgroundColor: '#FFFFFF',
          color: '#0F172A',
          border: '3px solid #0F172A',
          borderRadius: '14px',
          padding: '24px',
          boxShadow: '0 20px 40px rgba(0, 0, 0, 0.3)',
        }}
      >
        <h2
          id="mfa-stepup-modal-title"
          style={{ margin: '0 0 8px', fontSize: '20px', fontWeight: 800 }}
        >
          MFA Step-Up Required (aal2)
        </h2>
        <p
          style={{
            margin: '0 0 16px',
            fontSize: '14px',
            fontWeight: 600,
            color: '#334155',
          }}
        >
          Verify your 6-digit TOTP authenticator code to continue:{' '}
          <strong>{actionName}</strong>.
        </p>

        {errorMessage ? (
          <p
            role="alert"
            data-testid="mfa-stepup-error"
            style={{
              margin: '0 0 14px',
              padding: '10px 12px',
              backgroundColor: '#FEF2F2',
              border: '2px solid #991B1B',
              borderRadius: '8px',
              color: '#991B1B',
              fontSize: '13px',
              fontWeight: 700,
            }}
          >
            {errorMessage}
          </p>
        ) : null}

        {factors.length === 0 ? (
          <div
            data-testid="mfa-stepup-unenrolled-notice"
            style={{
              padding: '14px',
              marginBottom: '16px',
              backgroundColor: '#FEF3C7',
              border: '2px solid #92400E',
              borderRadius: '10px',
              color: '#78350F',
              fontSize: '14px',
              fontWeight: 700,
            }}
          >
            <p style={{ margin: '0 0 12px' }}>
              No verified TOTP authenticator is enrolled for this account.
            </p>
            <Link
              href="/settings/security"
              data-testid="mfa-stepup-enroll-link"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                minHeight: '56px',
                padding: '0 18px',
                backgroundColor: '#0F172A',
                color: '#FFFFFF',
                borderRadius: '8px',
                fontSize: '15px',
                fontWeight: 800,
                textDecoration: 'none',
              }}
            >
              Enroll TOTP in Security Settings
            </Link>
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitStepUp();
            }}
          >
            {factors.length > 1 ? (
              <label
                style={{
                  display: 'block',
                  marginBottom: '12px',
                  fontSize: '14px',
                  fontWeight: 700,
                }}
              >
                Authenticator Factor
                <select
                  data-testid="mfa-stepup-factor-select"
                  value={selectedFactorId}
                  onChange={(e) => setSelectedFactorId(e.target.value)}
                  style={{
                    display: 'block',
                    width: '100%',
                    minHeight: '56px',
                    marginTop: '6px',
                    padding: '0 12px',
                    fontSize: '15px',
                    fontWeight: 700,
                    border: '2px solid #334155',
                    borderRadius: '8px',
                  }}
                >
                  {factors.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.friendly_name || `TOTP (${f.id.slice(0, 8)})`}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}

            <label
              style={{
                display: 'block',
                marginBottom: '14px',
                fontSize: '14px',
                fontWeight: 700,
              }}
            >
              6-Digit Authenticator Code
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                data-testid="mfa-stepup-code-input"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="123456"
                style={{
                  display: 'block',
                  width: '100%',
                  minHeight: '56px',
                  marginTop: '6px',
                  padding: '0 14px',
                  fontSize: '20px',
                  fontWeight: 800,
                  letterSpacing: '0.2em',
                  border: '2px solid #0F172A',
                  borderRadius: '8px',
                  boxSizing: 'border-box',
                }}
              />
            </label>

            <div
              style={{
                display: 'flex',
                gap: '12px',
                justifyContent: 'flex-end',
                flexWrap: 'wrap',
              }}
            >
              <button
                type="button"
                data-testid="mfa-stepup-cancel-btn"
                onClick={cancelStepUp}
                disabled={busy}
                style={{
                  minHeight: '56px',
                  minWidth: '100px',
                  padding: '0 18px',
                  backgroundColor: '#E2E8F0',
                  color: '#0F172A',
                  border: '2px solid #475569',
                  borderRadius: '8px',
                  fontSize: '15px',
                  fontWeight: 800,
                  cursor: 'pointer',
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                data-testid="mfa-stepup-submit-btn"
                disabled={busy}
                style={{
                  minHeight: '56px',
                  minWidth: '140px',
                  padding: '0 20px',
                  backgroundColor: '#166534',
                  color: '#FFFFFF',
                  border: '2px solid #14532D',
                  borderRadius: '8px',
                  fontSize: '15px',
                  fontWeight: 800,
                  cursor: busy ? 'wait' : 'pointer',
                }}
              >
                {busy ? 'Verifying…' : 'Verify & Continue'}
              </button>
            </div>
          </form>
        )}

        {factors.length === 0 ? (
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              data-testid="mfa-stepup-cancel-btn"
              onClick={cancelStepUp}
              style={{
                minHeight: '56px',
                minWidth: '100px',
                padding: '0 18px',
                backgroundColor: '#E2E8F0',
                color: '#0F172A',
                border: '2px solid #475569',
                borderRadius: '8px',
                fontSize: '15px',
                fontWeight: 800,
                cursor: 'pointer',
              }}
            >
              Close
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
