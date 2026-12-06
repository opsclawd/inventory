import React from 'react';
import Link from 'next/link';
import { OrganizationType, UserRole } from '@prisma/client';
import type { AuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';

interface HubModuleLink {
  readonly href: string;
  readonly title: string;
  readonly description: string;
  readonly badge: string;
  readonly prefetch?: false;
  readonly testId: string;
}

const CANNABIS_MODULE_LINKS: readonly HubModuleLink[] = [
  {
    href: '/cannabis/propagation',
    title: 'Brockville Cultivation / Propagation',
    description:
      'Log mother plant cuts, clone trays, propagation batch tags, and room transfers.',
    badge: 'Cultivation',
    prefetch: false,
    testId: 'hub-link-cannabis-propagation',
  },
  {
    href: '/cannabis/production',
    title: 'Production Runs',
    description:
      'Record harvest weights, drying/curing lots, processing batches, and yield balance.',
    badge: 'Production',
    prefetch: false,
    testId: 'hub-link-cannabis-production',
  },
  {
    href: '/cannabis/destruction',
    title: '3-Stream Destruction',
    description:
      'Witnessed waste rendering, denatured disposal logs, and mass-balance reconciliation.',
    badge: 'Destruction',
    prefetch: false,
    testId: 'hub-link-cannabis-destruction',
  },
  {
    href: '/cannabis/compliance',
    title: 'Compliance (CTLS / B300 / CoA)',
    description:
      'Monthly Health Canada CTLS & CRA B300 filings plus Certificate of Analysis holds.',
    badge: 'Compliance',
    prefetch: false,
    testId: 'hub-link-cannabis-compliance',
  },
  {
    href: '/cannabis/scoreboard',
    title: 'Takeover & Buyout Scoreboard',
    description:
      'Track Brockville operational KPIs, lot spec sheets, and facility buyout milestones.',
    badge: 'Scoreboard',
    prefetch: false,
    testId: 'hub-link-cannabis-scoreboard',
  },
  {
    href: '/cannabis/orders',
    title: 'B2B Wholesale Orders & A/R',
    description:
      'Allocate CoA-released bulk flower or clone lots, generate manifests/invoices, and track A/R payments.',
    badge: 'Wholesale',
    prefetch: false,
    testId: 'hub-link-cannabis-orders',
  },
  {
    href: '/cannabis/facility',
    title: 'Facility Edge Tokens & Alerts',
    description:
      'Manage gateway API credentials (aal2) and acknowledge room climate alert incidents.',
    badge: 'Facility OS',
    prefetch: false,
    testId: 'hub-link-cannabis-facility',
  },
  {
    href: '/expenses',
    title: 'Shared Expenses',
    description:
      'Log facility supplies, receipt uploads, operator float offsets, and subledger entries.',
    badge: 'Expenses',
    testId: 'hub-link-shared-expenses',
  },
];

const SALVAGE_MODULE_LINKS: readonly HubModuleLink[] = [
  {
    href: '/intake/vehicle',
    title: 'Vehicle Intake',
    description:
      'Register incoming auto/marine donors, VIN/HIN checks, statutory brand, and yard bay.',
    badge: 'Intake',
    testId: 'hub-link-salvage-vehicle',
  },
  {
    href: '/intake/part',
    title: 'Part Strip & Scrap',
    description:
      'Harvest graded parts, assign QR bin tags, return QC, and record 5-stream scrap.',
    badge: 'Dismantling',
    testId: 'hub-link-salvage-part',
  },
  {
    href: '/checkout',
    title: 'Domestic Checkout',
    description:
      'Execute CAD counter/local pickup sales with CRA destination GST/HST calculation.',
    badge: 'Checkout',
    testId: 'hub-link-salvage-checkout',
  },
  {
    href: '/expenses',
    title: 'Shared Expenses',
    description:
      'Log yard expenses, towing recovery, receipt verification, and operator float.',
    badge: 'Expenses',
    testId: 'hub-link-shared-expenses',
  },
];

export interface WorkspaceHubProps {
  readonly session: AuthSessionContext;
}

/**
 * Workspace-aware home navigation hub routing authenticated operators strictly
 * to the modules authorized for their active organization type.
 */
export function WorkspaceHub({
  session,
}: WorkspaceHubProps): React.ReactElement {
  const activeMembership = session.activeMemberships.find(
    (m) =>
      m.organizationId.toLowerCase() ===
      session.activeOrganizationId.toLowerCase(),
  );

  const isCannabisOrg =
    session.activeOrganizationType ===
    OrganizationType.CANNABIS_NURSERY_AND_PROCESSING;
  const baseLinks = isCannabisOrg
    ? CANNABIS_MODULE_LINKS
    : SALVAGE_MODULE_LINKS;

  const sharedGovernanceLinks: HubModuleLink[] = [
    {
      href: '/settings/security',
      title: 'Security & MFA',
      description:
        'Enroll, verify, or safely replace your TOTP authenticator (aal2) factor.',
      badge: 'Security',
      prefetch: false,
      testId: 'hub-link-settings-security',
    },
  ];
  if (session.role === UserRole.ARCHITECT_CFO) {
    sharedGovernanceLinks.push({
      href: '/admin/users',
      title: 'User & Role Admin',
      description:
        'Onboard members by exact email, manage organization roles, and revoke access.',
      badge: 'Admin',
      prefetch: false,
      testId: 'hub-link-admin-users',
    });
  }

  const moduleLinks = [...baseLinks, ...sharedGovernanceLinks];

  const workspaceHeading = isCannabisOrg
    ? 'Brockville Cannabis Nursery & Processing Hub'
    : 'Kemptville Auto & Marine Salvage Hub';

  return (
    <main
      data-testid="workspace-hub"
      data-organization-type={session.activeOrganizationType}
      data-organization-id={session.activeOrganizationId}
      style={{
        maxWidth: '1040px',
        margin: '0 auto',
        padding: '24px 20px 48px',
      }}
    >
      <section
        style={{
          marginBottom: '24px',
          padding: '20px',
          backgroundColor: '#FFFFFF',
          border: '2px solid #CBD5E1',
          borderRadius: '12px',
        }}
      >
        <p
          style={{
            margin: '0 0 6px',
            fontSize: '13px',
            fontWeight: 800,
            letterSpacing: '0.04em',
            textTransform: 'uppercase',
            color: '#1D4ED8',
          }}
        >
          Active Workspace: {activeMembership?.organizationName ?? session.activeOrganizationId}
        </p>
        <h1
          style={{
            margin: '0 0 8px',
            fontSize: '26px',
            fontWeight: 800,
            color: '#0F172A',
          }}
        >
          {workspaceHeading}
        </h1>
        <p
          style={{
            margin: 0,
            fontSize: '15px',
            color: '#334155',
            fontWeight: 500,
          }}
        >
          Signed in as role <strong>{session.role}</strong>. Select an
          operational workflow below.
        </p>
      </section>

      <nav aria-label="Workspace Modules">
        <ul
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
            gap: '16px',
            listStyle: 'none',
            margin: 0,
            padding: 0,
          }}
        >
          {moduleLinks.map((item) => (
            <li key={item.href}>
              <Link
                href={item.href}
                prefetch={item.prefetch}
                data-testid={item.testId}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  minHeight: '56px',
                  minWidth: '56px',
                  height: '100%',
                  padding: '20px',
                  backgroundColor: '#FFFFFF',
                  color: '#0F172A',
                  border: '2px solid #1E293B',
                  borderRadius: '12px',
                  textDecoration: 'none',
                  boxSizing: 'border-box',
                }}
              >
                <div>
                  <span
                    style={{
                      display: 'inline-block',
                      marginBottom: '10px',
                      padding: '4px 10px',
                      backgroundColor: isCannabisOrg ? '#166534' : '#1D4ED8',
                      color: '#FFFFFF',
                      borderRadius: '6px',
                      fontSize: '12px',
                      fontWeight: 800,
                      textTransform: 'uppercase',
                      letterSpacing: '0.04em',
                    }}
                  >
                    {item.badge}
                  </span>
                  <h2
                    style={{
                      margin: '0 0 8px',
                      fontSize: '19px',
                      fontWeight: 800,
                      color: '#0F172A',
                    }}
                  >
                    {item.title}
                  </h2>
                  <p
                    style={{
                      margin: '0 0 14px',
                      fontSize: '14px',
                      lineHeight: 1.5,
                      color: '#334155',
                    }}
                  >
                    {item.description}
                  </p>
                </div>

                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    minHeight: '56px',
                    minWidth: '56px',
                    padding: '0 16px',
                    backgroundColor: '#0F172A',
                    color: '#FFFFFF',
                    borderRadius: '8px',
                    fontSize: '15px',
                    fontWeight: 800,
                  }}
                >
                  Open {item.title} →
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </main>
  );
}
