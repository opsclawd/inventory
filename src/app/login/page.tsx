import React from 'react';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AuthError, resolveAuthSessionContext } from '@/modules/shared-ops/auth';
import {
  resolveLoginCallbackErrorMessage,
  resolveSupabasePublicEnv,
  sanitizeRedirectPath,
} from '@/modules/shared-ops/auth/auth-routes.handler';
import { LoginForm } from './login-form';

export const dynamic = 'force-dynamic';

type RawSearchParams = Record<string, string | string[] | undefined>;

function readFirstParam(
  params: RawSearchParams | undefined,
  key: string,
): string | undefined {
  if (!params || !Object.hasOwn(params, key)) {
    return undefined;
  }
  const raw = params[key];
  if (typeof raw === 'string') {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw[0];
  }
  return undefined;
}

export default async function LoginPage({
  searchParams,
}: {
  readonly searchParams?: Promise<RawSearchParams>;
}): Promise<React.ReactElement> {
  const resolvedSearchParams = searchParams ? await searchParams : undefined;
  const safeNext = sanitizeRedirectPath(
    readFirstParam(resolvedSearchParams, 'next'),
  );
  const callbackErrorMessage = resolveLoginCallbackErrorMessage(
    readFirstParam(resolvedSearchParams, 'error'),
  );

  let shouldRedirect = false;
  let nonUnauthError: AuthError | null = null;

  try {
    await resolveAuthSessionContext();
    shouldRedirect = true;
  } catch (error) {
    if (error instanceof AuthError) {
      if (error.code !== 'UNAUTHENTICATED') {
        nonUnauthError = error;
      }
    } else {
      throw error;
    }
  }

  if (shouldRedirect) {
    redirect(safeNext);
  }

  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv();

  return (
    <main
      data-testid="login-page"
      style={{
        maxWidth: '520px',
        margin: '32px auto',
        padding: '0 20px 48px',
      }}
    >
      {nonUnauthError ? (
        <section
          role="alert"
          data-testid="login-auth-error"
          data-error-code={nonUnauthError.code}
          style={{
            marginBottom: '20px',
            padding: '18px',
            backgroundColor: '#FEF2F2',
            border: '2px solid #991B1B',
            borderRadius: '12px',
            color: '#991B1B',
          }}
        >
          <h2 style={{ margin: '0 0 8px', fontSize: '18px', fontWeight: 800 }}>
            ⚠ Active Session Access Blocked ({nonUnauthError.code})
          </h2>
          <p style={{ margin: '0 0 14px', fontSize: '14px', fontWeight: 600 }}>
            {nonUnauthError.message}
          </p>
          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
            {nonUnauthError.code === 'MFA_ENROLLMENT_REQUIRED' ? (
              <Link
                href="/settings/security"
                data-testid="login-enroll-mfa-link"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  minHeight: '56px',
                  minWidth: '56px',
                  padding: '0 20px',
                  backgroundColor: '#0F172A',
                  color: '#FFFFFF',
                  border: '2px solid #0F172A',
                  borderRadius: '8px',
                  fontSize: '15px',
                  fontWeight: 800,
                  textDecoration: 'none',
                }}
              >
                Enroll TOTP MFA
              </Link>
            ) : null}
            <form action="/api/auth/logout" method="POST">
            <button
              type="submit"
              data-testid="login-auth-error-logout-button"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                minHeight: '56px',
                minWidth: '56px',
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
              Sign Out Current Session
            </button>
          </form>
          </div>
        </section>
      ) : null}

      <LoginForm
        redirectTo={safeNext}
        initialErrorMessage={callbackErrorMessage}
        supabaseUrl={supabaseUrl}
        supabaseAnonKey={supabaseAnonKey}
      />
    </main>
  );
}
