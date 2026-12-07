import React from 'react';
import Link from 'next/link';
import { UserRole } from '@prisma/client';
import type { AuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import { OrganizationWorkspaceSwitcher } from './OrganizationWorkspaceSwitcher';

export interface AppShellHeaderProps {
  readonly session: AuthSessionContext | null;
}

/**
 * Gloved-friendly WCAG 2.2 AA navigation header (`>= 56x56 px` touch targets)
 * rendering the workspace switcher only when `session.activeMemberships.length > 1`.
 */
export function AppShellHeader({
  session,
}: AppShellHeaderProps): React.ReactElement {
  const activeMembership = session
    ? session.activeMemberships.find(
        (m) =>
          m.organizationId.toLowerCase() ===
          session.activeOrganizationId.toLowerCase(),
      )
    : undefined;

  return (
    <header
      data-testid="app-shell-header"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        padding: '12px 16px',
        backgroundColor: '#0F172A',
        color: '#FFFFFF',
        borderBottom: '3px solid #334155',
        maxWidth: '100%',
        boxSizing: 'border-box',
        overflowX: 'hidden',
      }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '12px',
          minWidth: 0,
          maxWidth: '100%',
        }}
      >
        <Link
          href="/"
          data-testid="app-shell-home-link"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            minHeight: '56px',
            minWidth: '56px',
            padding: '0 16px',
            backgroundColor: '#1E293B',
            color: '#FFFFFF',
            border: '2px solid #64748B',
            borderRadius: '8px',
            fontSize: '16px',
            fontWeight: 800,
            textDecoration: 'none',
            whiteSpace: 'nowrap',
          }}
        >
          Ops ERP Home
        </Link>

        {session && session.activeMemberships.length > 1 ? (
          <OrganizationWorkspaceSwitcher session={session} />
        ) : null}

        {session ? (
          <Link
            href="/settings/security"
            data-testid="app-shell-security-link"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              minHeight: '56px',
              minWidth: '56px',
              padding: '0 16px',
              backgroundColor: '#1E293B',
              color: '#FFFFFF',
              border: '2px solid #64748B',
              borderRadius: '8px',
              fontSize: '15px',
              fontWeight: 800,
              textDecoration: 'none',
              whiteSpace: 'nowrap',
            }}
          >
            Security &amp; MFA
          </Link>
        ) : null}

        {session && session.role === UserRole.ARCHITECT_CFO ? (
          <Link
            href="/admin/users"
            data-testid="app-shell-admin-users-link"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              minHeight: '56px',
              minWidth: '56px',
              padding: '0 16px',
              backgroundColor: '#1E293B',
              color: '#FFFFFF',
              border: '2px solid #64748B',
              borderRadius: '8px',
              fontSize: '15px',
              fontWeight: 800,
              textDecoration: 'none',
              whiteSpace: 'nowrap',
            }}
          >
            User &amp; Role Admin
          </Link>
        ) : null}
      </div>

      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '12px',
          minWidth: 0,
          maxWidth: '100%',
        }}
      >
        {session ? (
          <>
            <div
              data-testid="active-workspace-badge"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                minHeight: '56px',
                maxWidth: '100%',
                padding: '6px 14px',
                backgroundColor: '#1E293B',
                color: '#F8FAFC',
                border: '1px solid #475569',
                borderRadius: '8px',
                fontSize: '14px',
                fontWeight: 700,
                overflowWrap: 'anywhere',
                boxSizing: 'border-box',
              }}
            >
              <span>
                Workspace:{' '}
                {activeMembership?.organizationName ??
                  session.activeOrganizationId}{' '}
                • Role: {session.role}
              </span>
            </div>

            <form action="/api/auth/logout" method="POST">
              <button
                type="submit"
                data-testid="app-shell-logout-button"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  minHeight: '56px',
                  minWidth: '56px',
                  padding: '0 18px',
                  backgroundColor: '#991B1B',
                  color: '#FFFFFF',
                  border: '2px solid #FCA5A5',
                  borderRadius: '8px',
                  fontSize: '15px',
                  fontWeight: 800,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                Sign Out
              </button>
            </form>
          </>
        ) : (
          <Link
            href="/login"
            data-testid="app-shell-login-link"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              minHeight: '56px',
              minWidth: '56px',
              padding: '0 18px',
              backgroundColor: '#1D4ED8',
              color: '#FFFFFF',
              border: '2px solid #93C5FD',
              borderRadius: '8px',
              fontSize: '15px',
              fontWeight: 800,
              textDecoration: 'none',
              whiteSpace: 'nowrap',
            }}
          >
            Sign In
          </Link>
        )}
      </div>
    </header>
  );
}
