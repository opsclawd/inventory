import React from 'react';
import { redirect } from 'next/navigation';
import {
  AuthError,
  resolveAuthSessionContext,
  roleRequiresMfaEnrollment,
} from '@/modules/shared-ops/auth';
import { resolveSupabasePublicEnv } from '@/modules/shared-ops/auth/auth-routes.handler';
import { SecuritySettingsClient } from './security-settings-client';

export const dynamic = 'force-dynamic';

export default async function SecuritySettingsPage(): Promise<React.ReactElement> {
  let session;
  try {
    session = await resolveAuthSessionContext({
      allowPendingMfaEnrollment: true,
    });
  } catch (error) {
    if (error instanceof AuthError && error.code === 'UNAUTHENTICATED') {
      redirect('/login?next=/settings/security');
    }
    const message =
      error instanceof AuthError
        ? error.message
        : 'Authentication is required to manage security settings.';
    return (
      <main
        data-testid="security-settings-unauthorized"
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
        <h1 style={{ fontSize: '20px', fontWeight: 800, marginTop: 0 }}>
          Security Settings Unavailable
        </h1>
        <p style={{ fontSize: '15px', fontWeight: 600, marginBottom: 0 }}>
          {message}
        </p>
      </main>
    );
  }

  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv();

  return (
    <SecuritySettingsClient
      userId={session.userId}
      role={session.role}
      initialAal={session.aal}
      initialMfaEnrolled={session.mfaEnrolled}
      requiresMfaEnrollment={roleRequiresMfaEnrollment(session.role)}
      supabaseUrl={supabaseUrl}
      supabaseAnonKey={supabaseAnonKey}
    />
  );
}
