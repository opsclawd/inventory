'use client';

import React, { useId, useState } from 'react';
import { createBrowserClient } from '@supabase/ssr';
import { useRouter } from 'next/navigation';
import { clearActiveOrganizationCookieAction } from '@/app/actions/clear-active-organization-cookie';

export interface BrowserPasswordAuthClient {
  readonly auth: {
    signInWithPassword(credentials: {
      email: string;
      password: string;
    }): Promise<{
      data?: unknown;
      error: { message?: string } | null;
    }>;
  };
}

export interface LoginFormProps {
  readonly redirectTo: string;
  readonly initialErrorMessage?: string | null;
  readonly supabaseUrl?: string | null;
  readonly supabaseAnonKey?: string | null;
  readonly createClient?: (
    url: string,
    key: string,
  ) => BrowserPasswordAuthClient;
  readonly clearStaleWorkspace?: () => Promise<{ readonly ok: true }>;
  readonly onAuthenticated?: (redirectTo: string) => void | Promise<void>;
}

function clampClientRedirectPath(rawPath: string): string {
  if (
    typeof rawPath !== 'string' ||
    !rawPath.startsWith('/') ||
    rawPath.startsWith('//') ||
    rawPath.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(rawPath)
  ) {
    return '/';
  }
  return rawPath;
}

/**
 * Gloved-friendly (`>= 56x56 px`, WCAG 2.2 AA) Supabase SSR email/password login form.
 * Clears any stale `httpOnly` active organization cookie on the server before navigating.
 */
export function LoginForm({
  redirectTo,
  initialErrorMessage = null,
  supabaseUrl = null,
  supabaseAnonKey = null,
  createClient,
  clearStaleWorkspace = clearActiveOrganizationCookieAction,
  onAuthenticated,
}: LoginFormProps): React.ReactElement {
  const router = useRouter();
  const emailInputId = useId();
  const passwordInputId = useId();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(
    initialErrorMessage,
  );
  const [isSubmitting, setIsSubmitting] = useState(false);

  const safeRedirectTo = clampClientRedirectPath(redirectTo);

  async function handleSubmit(
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    setErrorMessage(null);

    const trimmedEmail = email.trim();
    if (trimmedEmail.length === 0 || password.length === 0) {
      setErrorMessage('Both email address and password are required.');
      return;
    }

    const effectiveUrl =
      supabaseUrl ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? null;
    const effectiveKey =
      supabaseAnonKey ??
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
      null;

    if (!effectiveUrl || !effectiveKey) {
      setErrorMessage(
        'Authentication client is not configured for this environment.',
      );
      return;
    }

    setIsSubmitting(true);
    try {
      const clientFactory =
        createClient ??
        ((url: string, key: string) =>
          createBrowserClient(url, key) as unknown as BrowserPasswordAuthClient);
      const supabase = clientFactory(effectiveUrl, effectiveKey);

      const { error } = await supabase.auth.signInWithPassword({
        email: trimmedEmail,
        password,
      });

      if (error) {
        setErrorMessage(
          error.message || 'Sign-in failed. Verify your email and password.',
        );
        return;
      }

      try {
        await clearStaleWorkspace();
      } catch (clearError) {
        const reason =
          clearError instanceof Error && clearError.message.length > 0
            ? clearError.message
            : 'Unable to reset workspace preference cookie after sign-in.';
        setErrorMessage(reason);
        return;
      }

      if (onAuthenticated) {
        await onAuthenticated(safeRedirectTo);
      } else {
        router.replace(safeRedirectTo);
        router.refresh();
      }
    } catch (unexpectedError) {
      const reason =
        unexpectedError instanceof Error && unexpectedError.message.length > 0
          ? unexpectedError.message
          : 'Unexpected authentication failure. Please try again.';
      setErrorMessage(reason);
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <section
      style={{
        padding: '24px',
        backgroundColor: '#FFFFFF',
        border: '2px solid #1E293B',
        borderRadius: '12px',
      }}
    >
      <h1
        style={{
          margin: '0 0 8px',
          fontSize: '24px',
          fontWeight: 800,
          color: '#0F172A',
        }}
      >
        Operator Sign In
      </h1>
      <p
        style={{
          margin: '0 0 20px',
          fontSize: '15px',
          color: '#334155',
          fontWeight: 500,
        }}
      >
        Sign in with your assigned Supabase operator credentials to open your
        active facility workspace.
      </p>

      {errorMessage ? (
        <div
          role="alert"
          data-testid="login-error-alert"
          style={{
            marginBottom: '20px',
            padding: '14px 16px',
            backgroundColor: '#FEF2F2',
            border: '2px solid #991B1B',
            borderRadius: '8px',
            color: '#991B1B',
            fontSize: '15px',
            fontWeight: 700,
          }}
        >
          <span aria-hidden="true">⚠ </span>
          <span>Sign-In Error: {errorMessage}</span>
        </div>
      ) : null}

      <form onSubmit={handleSubmit} noValidate>
        <div style={{ marginBottom: '16px' }}>
          <label
            htmlFor={emailInputId}
            style={{
              display: 'block',
              marginBottom: '6px',
              fontSize: '15px',
              fontWeight: 700,
              color: '#0F172A',
            }}
          >
            Email Address
          </label>
          <input
            id={emailInputId}
            data-testid="login-email-input"
            type="email"
            name="email"
            autoComplete="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            style={{
              width: '100%',
              minHeight: '56px',
              minWidth: '56px',
              padding: '0 14px',
              fontSize: '16px',
              color: '#0F172A',
              backgroundColor: '#FFFFFF',
              border: '2px solid #334155',
              borderRadius: '8px',
              boxSizing: 'border-box',
            }}
          />
        </div>

        <div style={{ marginBottom: '20px' }}>
          <label
            htmlFor={passwordInputId}
            style={{
              display: 'block',
              marginBottom: '6px',
              fontSize: '15px',
              fontWeight: 700,
              color: '#0F172A',
            }}
          >
            Password
          </label>
          <input
            id={passwordInputId}
            data-testid="login-password-input"
            type="password"
            name="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            style={{
              width: '100%',
              minHeight: '56px',
              minWidth: '56px',
              padding: '0 14px',
              fontSize: '16px',
              color: '#0F172A',
              backgroundColor: '#FFFFFF',
              border: '2px solid #334155',
              borderRadius: '8px',
              boxSizing: 'border-box',
            }}
          />
        </div>

        <button
          type="submit"
          data-testid="login-submit-button"
          disabled={isSubmitting}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '100%',
            minHeight: '56px',
            minWidth: '56px',
            padding: '0 20px',
            backgroundColor: isSubmitting ? '#334155' : '#1D4ED8',
            color: '#FFFFFF',
            border: '2px solid #1E3A8A',
            borderRadius: '8px',
            fontSize: '16px',
            fontWeight: 800,
            cursor: isSubmitting ? 'wait' : 'pointer',
          }}
        >
          {isSubmitting ? 'Signing In…' : 'Sign In'}
        </button>
      </form>
    </section>
  );
}
