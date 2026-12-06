'use client';

import React, { useCallback, useMemo, useState } from 'react';
import Link from 'next/link';
import { type OrganizationType, UserRole } from '@prisma/client';
import {
  MfaStepUpModal,
  type SupabaseBrowserClientFactory,
  useAal2StepUp,
} from '@/app/components/MfaStepUpModal';
import type { OrganizationMemberSummary } from '@/modules/shared-ops/auth/auth.contracts';
import {
  ALL_USER_ROLES,
  isRoleAllowedInOrganizationType,
} from '@/modules/shared-ops/auth/rbac-matrix';

export interface AdminUsersClientProps {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly organizationType: OrganizationType;
  readonly actorUserId: string;
  readonly initialAal: 'aal1' | 'aal2';
  readonly initialMembers: readonly OrganizationMemberSummary[];
  readonly supabaseUrl: string | null;
  readonly supabaseAnonKey: string | null;
  readonly createSupabaseClient?: SupabaseBrowserClientFactory;
}

export function AdminUsersClient({
  organizationId,
  organizationName,
  organizationType,
  actorUserId,
  initialAal,
  initialMembers,
  supabaseUrl,
  supabaseAnonKey,
  createSupabaseClient,
}: AdminUsersClientProps): React.ReactElement {
  const { effectiveAal, runWithAal2, modalProps } = useAal2StepUp({
    initialAal,
    supabaseUrl,
    supabaseAnonKey,
    createClient: createSupabaseClient,
  });

  const allowedRoles = useMemo(
    () =>
      ALL_USER_ROLES.filter(
        (r) =>
          r !== UserRole.EDGE_GATEWAY &&
          isRoleAllowedInOrganizationType(r, organizationType),
      ),
    [organizationType],
  );

  const [members, setMembers] =
    useState<readonly OrganizationMemberSummary[]>(initialMembers);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Exact-email onboarding form
  const [onboardEmail, setOnboardEmail] = useState('');
  const [onboardFullName, setOnboardFullName] = useState('');
  const [onboardRole, setOnboardRole] = useState<UserRole>(
    allowedRoles[0] ?? UserRole.HUNTER_MECHANIC,
  );

  // Per-row pending role & revocation reason inputs
  const [roleDrafts, setRoleDrafts] = useState<Record<string, UserRole>>({});
  const [revokeReasons, setRevokeReasons] = useState<Record<string, string>>(
    {},
  );

  const fetchMembers = useCallback(async () => {
    setBusy(true);
    setErrorMessage(null);
    try {
      const res = await fetch('/api/admin/users', { method: 'GET' });
      const json = (await res.json()) as {
        members?: OrganizationMemberSummary[];
        error?: { message?: string };
      };
      if (!res.ok || !json.members) {
        setErrorMessage(
          json.error?.message ?? 'Failed to load organization members.',
        );
        return;
      }
      setMembers(json.members);
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Failed to load organization members.',
      );
    } finally {
      setBusy(false);
    }
  }, []);

  const handleOnboardSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      await runWithAal2('Onboard Organization Member', async () => {
        setBusy(true);
        setErrorMessage(null);
        setStatusMessage(null);
        try {
          const res = await fetch('/api/admin/users', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: onboardEmail.trim(),
              fullName: onboardFullName.trim(),
              role: onboardRole,
            }),
          });
          const json = (await res.json()) as {
            member?: { email: string; role: string };
            error?: { message?: string };
          };
          if (!res.ok) {
            setErrorMessage(
              json.error?.message ?? 'Failed to onboard member.',
            );
            return;
          }
          setOnboardEmail('');
          setOnboardFullName('');
          setStatusMessage(
            `Onboarded ${json.member?.email ?? 'user'} as ${json.member?.role ?? onboardRole}.`,
          );
          await fetchMembers();
        } catch (err) {
          setErrorMessage(
            err instanceof Error ? err.message : 'Failed to onboard member.',
          );
        } finally {
          setBusy(false);
        }
      });
    },
    [fetchMembers, onboardEmail, onboardFullName, onboardRole, runWithAal2],
  );

  const handleUpdateRole = useCallback(
    async (member: OrganizationMemberSummary) => {
      const nextRole = roleDrafts[member.membershipId] ?? member.role;
      await runWithAal2(`Update Role for ${member.email}`, async () => {
        setBusy(true);
        setErrorMessage(null);
        setStatusMessage(null);
        try {
          const res = await fetch(`/api/admin/users/${member.membershipId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'update_role', role: nextRole }),
          });
          const json = (await res.json()) as {
            error?: { message?: string };
          };
          if (!res.ok) {
            setErrorMessage(
              json.error?.message ?? 'Failed to update member role.',
            );
            return;
          }
          setStatusMessage(
            `Updated role for ${member.email} to ${nextRole}.`,
          );
          await fetchMembers();
        } catch (err) {
          setErrorMessage(
            err instanceof Error
              ? err.message
              : 'Failed to update member role.',
          );
        } finally {
          setBusy(false);
        }
      });
    },
    [fetchMembers, roleDrafts, runWithAal2],
  );

  const handleRevoke = useCallback(
    async (member: OrganizationMemberSummary) => {
      const reason = (revokeReasons[member.membershipId] ?? '').trim();
      if (!reason) {
        setErrorMessage(
          `Enter a revocation reason before revoking ${member.email}.`,
        );
        return;
      }
      await runWithAal2(`Revoke Membership for ${member.email}`, async () => {
        setBusy(true);
        setErrorMessage(null);
        setStatusMessage(null);
        try {
          const res = await fetch(`/api/admin/users/${member.membershipId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'deactivate', reason }),
          });
          const json = (await res.json()) as {
            error?: { message?: string };
          };
          if (!res.ok) {
            setErrorMessage(
              json.error?.message ?? 'Failed to revoke membership.',
            );
            return;
          }
          setStatusMessage(`Revoked membership for ${member.email}.`);
          await fetchMembers();
        } catch (err) {
          setErrorMessage(
            err instanceof Error
              ? err.message
              : 'Failed to revoke membership.',
          );
        } finally {
          setBusy(false);
        }
      });
    },
    [fetchMembers, revokeReasons, runWithAal2],
  );

  const handleReactivate = useCallback(
    async (member: OrganizationMemberSummary) => {
      await runWithAal2(
        `Reactivate Membership for ${member.email}`,
        async () => {
          setBusy(true);
          setErrorMessage(null);
          setStatusMessage(null);
          try {
            const res = await fetch(
              `/api/admin/users/${member.membershipId}`,
              {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'reactivate' }),
              },
            );
            const json = (await res.json()) as {
              error?: { message?: string };
            };
            if (!res.ok) {
              setErrorMessage(
                json.error?.message ?? 'Failed to reactivate membership.',
              );
              return;
            }
            setStatusMessage(`Reactivated membership for ${member.email}.`);
            await fetchMembers();
          } catch (err) {
            setErrorMessage(
              err instanceof Error
                ? err.message
                : 'Failed to reactivate membership.',
            );
          } finally {
            setBusy(false);
          }
        },
      );
    },
    [fetchMembers, runWithAal2],
  );

  return (
    <main
      data-testid="admin-users-page"
      style={{
        maxWidth: '1040px',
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
            Organization User &amp; Role Administration
          </h1>
          <p style={{ margin: 0, fontSize: '14px', color: '#334155' }}>
            Active Organization: <strong>{organizationName}</strong> (
            <code>{organizationId}</code> • {organizationType}) • Actor:{' '}
            <code>{actorUserId}</code> • MFA:{' '}
            <strong data-testid="admin-users-aal-badge">
              {effectiveAal.toUpperCase()}
            </strong>
          </p>
        </div>
        <Link
          href="/"
          data-testid="admin-users-back-home-link"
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

      {effectiveAal !== 'aal2' ? (
        <section
          data-testid="admin-users-aal1-gate"
          style={{
            padding: '20px',
            marginBottom: '20px',
            backgroundColor: '#FEF3C7',
            border: '2px solid #92400E',
            borderRadius: '12px',
            color: '#78350F',
          }}
        >
          <h2 style={{ margin: '0 0 8px', fontSize: '18px', fontWeight: 800 }}>
            MFA Step-Up (aal2) Required for User Administration
          </h2>
          <p style={{ margin: '0 0 14px', fontWeight: 600 }}>
            Verify your TOTP authenticator code to view and manage members of{' '}
            {organizationName}.
          </p>
          <button
            type="button"
            data-testid="admin-users-stepup-btn"
            onClick={() =>
              void runWithAal2('Load Organization Members', fetchMembers)
            }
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
            Verify MFA (aal2) &amp; Load Roster
          </button>
        </section>
      ) : null}

      {statusMessage ? (
        <p
          role="status"
          data-testid="admin-users-status"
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
          data-testid="admin-users-error"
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

      {/* Exact-email onboarding form */}
      <section
        style={{
          padding: '20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #CBD5E1',
          borderRadius: '12px',
          marginBottom: '24px',
        }}
      >
        <h2 style={{ margin: '0 0 8px', fontSize: '18px', fontWeight: 800 }}>
          Onboard User by Exact Email
        </h2>
        <p style={{ margin: '0 0 14px', fontSize: '13px', color: '#475569' }}>
          Invites a new user or attaches an existing account strictly by exact
          email to {organizationName}. Cross-organization user search is
          disabled by policy.
        </p>
        <form
          onSubmit={(e) => void handleOnboardSubmit(e)}
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '12px',
            alignItems: 'end',
          }}
        >
          <label style={{ fontSize: '14px', fontWeight: 700 }}>
            Exact Email
            <input
              type="email"
              required
              data-testid="onboard-email-input"
              value={onboardEmail}
              onChange={(e) => setOnboardEmail(e.target.value)}
              placeholder="operator@example.com"
              style={{
                display: 'block',
                width: '100%',
                minHeight: '56px',
                marginTop: '6px',
                padding: '0 12px',
                border: '2px solid #334155',
                borderRadius: '8px',
                fontSize: '15px',
                boxSizing: 'border-box',
              }}
            />
          </label>
          <label style={{ fontSize: '14px', fontWeight: 700 }}>
            Full Name
            <input
              type="text"
              required
              data-testid="onboard-fullname-input"
              value={onboardFullName}
              onChange={(e) => setOnboardFullName(e.target.value)}
              placeholder="Jane Operator"
              style={{
                display: 'block',
                width: '100%',
                minHeight: '56px',
                marginTop: '6px',
                padding: '0 12px',
                border: '2px solid #334155',
                borderRadius: '8px',
                fontSize: '15px',
                boxSizing: 'border-box',
              }}
            />
          </label>
          <label style={{ fontSize: '14px', fontWeight: 700 }}>
            Organization Role
            <select
              data-testid="onboard-role-select"
              value={onboardRole}
              onChange={(e) => setOnboardRole(e.target.value as UserRole)}
              style={{
                display: 'block',
                width: '100%',
                minHeight: '56px',
                marginTop: '6px',
                padding: '0 12px',
                border: '2px solid #334155',
                borderRadius: '8px',
                fontSize: '15px',
                fontWeight: 700,
              }}
            >
              {allowedRoles.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            data-testid="onboard-submit-btn"
            disabled={busy}
            style={{
              minHeight: '56px',
              padding: '0 20px',
              backgroundColor: '#166534',
              color: '#FFFFFF',
              border: '2px solid #14532D',
              borderRadius: '8px',
              fontSize: '15px',
              fontWeight: 800,
              cursor: 'pointer',
            }}
          >
            Onboard Member
          </button>
        </form>
      </section>

      {/* Active & deactivated members list */}
      <section
        style={{
          padding: '20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #CBD5E1',
          borderRadius: '12px',
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '12px',
            marginBottom: '14px',
          }}
        >
          <h2 style={{ margin: 0, fontSize: '18px', fontWeight: 800 }}>
            Active &amp; Deactivated Members ({members.length})
          </h2>
          <button
            type="button"
            data-testid="refresh-members-btn"
            disabled={busy}
            onClick={() =>
              void runWithAal2('Refresh Organization Members', fetchMembers)
            }
            style={{
              minHeight: '56px',
              padding: '0 16px',
              backgroundColor: '#E2E8F0',
              color: '#0F172A',
              border: '2px solid #475569',
              borderRadius: '8px',
              fontSize: '14px',
              fontWeight: 800,
              cursor: 'pointer',
            }}
          >
            Refresh Roster
          </button>
        </div>

        {members.length === 0 ? (
          <p style={{ color: '#475569', fontWeight: 600 }}>
            No members loaded yet.
          </p>
        ) : (
          <div style={{ display: 'grid', gap: '14px' }}>
            {members.map((member) => {
              const draftRole = roleDrafts[member.membershipId] ?? member.role;
              return (
                <div
                  key={member.membershipId}
                  data-testid={`member-row-${member.membershipId}`}
                  style={{
                    padding: '16px',
                    backgroundColor: member.isActive ? '#F8FAFC' : '#FEF2F2',
                    border: `2px solid ${member.isActive ? '#94A3B8' : '#FCA5A5'}`,
                    borderRadius: '10px',
                    display: 'grid',
                    gap: '12px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: '8px',
                    }}
                  >
                    <div>
                      <strong style={{ fontSize: '16px' }}>
                        {member.fullName}
                      </strong>{' '}
                      <span style={{ color: '#475569' }}>
                        ({member.email})
                      </span>
                      <div style={{ fontSize: '13px', color: '#475569' }}>
                        Status:{' '}
                        <strong>
                          {member.isActive ? 'ACTIVE' : 'REVOKED / INACTIVE'}
                        </strong>{' '}
                        • MFA Enrolled:{' '}
                        <strong>{member.mfaEnrolled ? 'YES' : 'NO'}</strong>
                      </div>
                      {!member.isActive && member.revocationReason ? (
                        <div
                          data-testid={`member-revocation-reason-${member.membershipId}`}
                          style={{
                            fontSize: '13px',
                            color: '#991B1B',
                            fontWeight: 700,
                            marginTop: '4px',
                          }}
                        >
                          Revocation Reason: {member.revocationReason}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '10px',
                      alignItems: 'center',
                    }}
                  >
                    <select
                      aria-label={`Role for ${member.email}`}
                      data-testid={`member-role-select-${member.membershipId}`}
                      value={draftRole}
                      onChange={(e) =>
                        setRoleDrafts((prev) => ({
                          ...prev,
                          [member.membershipId]: e.target.value as UserRole,
                        }))
                      }
                      style={{
                        minHeight: '56px',
                        padding: '0 12px',
                        border: '2px solid #334155',
                        borderRadius: '8px',
                        fontSize: '14px',
                        fontWeight: 700,
                      }}
                    >
                      {allowedRoles.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      data-testid={`member-save-role-btn-${member.membershipId}`}
                      disabled={busy || draftRole === member.role}
                      onClick={() => void handleUpdateRole(member)}
                      style={{
                        minHeight: '56px',
                        padding: '0 16px',
                        backgroundColor: '#1D4ED8',
                        color: '#FFFFFF',
                        border: '2px solid #1E40AF',
                        borderRadius: '8px',
                        fontSize: '14px',
                        fontWeight: 800,
                        cursor: 'pointer',
                      }}
                    >
                      Save Role
                    </button>

                    {member.isActive ? (
                      <>
                        <input
                          type="text"
                          aria-label={`Revocation reason for ${member.email}`}
                          data-testid={`member-revoke-reason-input-${member.membershipId}`}
                          value={revokeReasons[member.membershipId] ?? ''}
                          onChange={(e) =>
                            setRevokeReasons((prev) => ({
                              ...prev,
                              [member.membershipId]: e.target.value,
                            }))
                          }
                          placeholder="Revocation reason"
                          style={{
                            minHeight: '56px',
                            minWidth: '200px',
                            padding: '0 12px',
                            border: '2px solid #991B1B',
                            borderRadius: '8px',
                            fontSize: '14px',
                          }}
                        />
                        <button
                          type="button"
                          data-testid={`member-revoke-btn-${member.membershipId}`}
                          disabled={busy}
                          onClick={() => void handleRevoke(member)}
                          style={{
                            minHeight: '56px',
                            padding: '0 16px',
                            backgroundColor: '#991B1B',
                            color: '#FFFFFF',
                            border: '2px solid #7F1D1D',
                            borderRadius: '8px',
                            fontSize: '14px',
                            fontWeight: 800,
                            cursor: 'pointer',
                          }}
                        >
                          Revoke Membership
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        data-testid={`member-reactivate-btn-${member.membershipId}`}
                        disabled={busy}
                        onClick={() => void handleReactivate(member)}
                        style={{
                          minHeight: '56px',
                          padding: '0 16px',
                          backgroundColor: '#166534',
                          color: '#FFFFFF',
                          border: '2px solid #14532D',
                          borderRadius: '8px',
                          fontSize: '14px',
                          fontWeight: 800,
                          cursor: 'pointer',
                        }}
                      >
                        Reactivate Membership
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <MfaStepUpModal {...modalProps} />
    </main>
  );
}
