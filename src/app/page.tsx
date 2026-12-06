import React from 'react';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AuthError, resolveAuthSessionContext } from '@/modules/shared-ops/auth';
import { WorkspaceHub } from './components/WorkspaceHub';

export const dynamic = 'force-dynamic';

export default async function HomePage(): Promise<React.ReactElement> {
  let shouldRedirectToLogin = false;
  let deniedError: AuthError | null = null;

  try {
    const session = await resolveAuthSessionContext();
    return <WorkspaceHub session={session} />;
  } catch (error) {
    if (error instanceof AuthError) {
      if (error.code === 'UNAUTHENTICATED') {
        shouldRedirectToLogin = true;
      } else {
        deniedError = error;
      }
    } else {
      throw error;
    }
  }

  if (shouldRedirectToLogin) {
    redirect('/login');
  }

  const errorCode = deniedError?.code ?? 'AUTH_ERROR';
  const errorMessage =
    deniedError?.message ?? 'Workspace access is unavailable for this session.';

  return (
    <main
      data-testid="workspace-access-denied"
      data-error-code={errorCode}
      style={{
        maxWidth: '640px',
        margin: '32px auto',
        padding: '24px',
        backgroundColor: '#FEF2F2',
        border: '2px solid #991B1B',
        borderRadius: '12px',
        color: '#991B1B',
      }}
    >
      <h1 style={{ fontSize: '22px', fontWeight: 800, marginTop: 0 }}>
        Workspace Access Denied ({errorCode})
      </h1>
      <p style={{ fontSize: '15px', fontWeight: 600, marginBottom: '20px' }}>
        {errorMessage}
      </p>
      <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
        {errorCode === 'MFA_ENROLLMENT_REQUIRED' ? (
          <Link
            href="/settings/security"
            data-testid="access-denied-enroll-mfa-link"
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
              fontSize: '16px',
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
          data-testid="access-denied-logout-button"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            minHeight: '56px',
            minWidth: '56px',
            padding: '0 20px',
            backgroundColor: '#991B1B',
            color: '#FFFFFF',
            border: '2px solid #7F1D1D',
            borderRadius: '8px',
            fontSize: '16px',
            fontWeight: 800,
            cursor: 'pointer',
          }}
        >
          Sign Out
        </button>
      </form>
      </div>
    </main>
  );
}
