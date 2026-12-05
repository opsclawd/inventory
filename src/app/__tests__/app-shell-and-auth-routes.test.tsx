// @vitest-environment jsdom
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OrganizationType, UserRole } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PHASE1A_SEED_IDS } from '../../../prisma/seed';

const hoistedMocks = vi.hoisted(() => ({
  cookiesMock: vi.fn(),
  headersMock: vi.fn(),
  revalidatePathMock: vi.fn(),
  redirectMock: vi.fn((url: string) => {
    const err = new Error(`NEXT_REDIRECT:${url}`);
    (err as unknown as { digest: string }).digest = `NEXT_REDIRECT;replace;${url};307;`;
    throw err;
  }),
  routerReplaceMock: vi.fn(),
  routerRefreshMock: vi.fn(),
  resolveAuthSessionContextMock: vi.fn(),
}));

vi.mock('next/headers', () => ({
  cookies: hoistedMocks.cookiesMock,
  headers: hoistedMocks.headersMock,
}));

vi.mock('next/cache', () => ({
  revalidatePath: hoistedMocks.revalidatePathMock,
}));

vi.mock('next/navigation', () => ({
  redirect: hoistedMocks.redirectMock,
  useRouter: () => ({
    replace: hoistedMocks.routerReplaceMock,
    refresh: hoistedMocks.routerRefreshMock,
    push: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
  }),
}));

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    prefetch,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    prefetch?: boolean;
    [key: string]: unknown;
  }) => (
    <a
      href={href}
      data-prefetch={prefetch === false ? 'false' : undefined}
      {...rest}
    >
      {children}
    </a>
  ),
}));

import {
  ACTIVE_ORGANIZATION_COOKIE_NAME,
  AuthError,
  type AuthRepository,
  type AuthSessionContext,
  type BootstrapUserRecord,
  resolveAuthSessionContext,
} from '@/modules/shared-ops/auth';
import { createAuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import * as actualAuthModule from '@/modules/shared-ops/auth';
import {
  clearActiveOrganizationCookie,
  executeClearActiveOrganizationCookie,
  handleAuthCallbackGet,
  handleAuthLogoutPost,
  resolveLoginCallbackErrorMessage,
  resolveOptionalAuthSessionContext,
  sanitizeRedirectPath,
} from '@/modules/shared-ops/auth/auth-routes.handler';
import { AppShellHeader } from '@/app/components/AppShellHeader';
import { WorkspaceHub } from '@/app/components/WorkspaceHub';
import { LoginForm } from '@/app/login/login-form';
import RootLayout from '@/app/layout';
import HomePage from '@/app/page';
import LoginPage from '@/app/login/page';
import { clearActiveOrganizationCookieAction } from '@/app/actions/clear-active-organization-cookie';
import { GET as callbackGetRoute } from '@/app/auth/callback/route';
import { POST as logoutPostRoute } from '@/app/api/auth/logout/route';
import {
  GET as labelSheetGetRoute,
  POST as labelSheetPostRoute,
} from '@/app/api/shared/labels/sheet/route';

const ORG_SALVAGE = PHASE1A_SEED_IDS.orgs.ORG_SALVAGE_EXPORT;
const ORG_CANNABIS = PHASE1A_SEED_IDS.orgs.ORG_CANNABIS_NURSERY_PROC;
const USER_CFO = PHASE1A_SEED_IDS.users.architectCfo;
const USER_HUNTER = PHASE1A_SEED_IDS.users.hunterMechanic;
const USER_NURSERY = PHASE1A_SEED_IDS.users.nurseryTech;

function makeInMemoryCookieStore(
  initial: Record<string, string> = {},
): {
  getAll: () => Array<{ name: string; value: string }>;
  get: (name: string) => { name: string; value: string } | undefined;
  set: (
    name: string,
    value: string,
    options?: Record<string, unknown>,
  ) => void;
  records: Map<
    string,
    { value: string; options?: Record<string, unknown> }
  >;
} {
  const records = new Map<
    string,
    { value: string; options?: Record<string, unknown> }
  >();
  for (const [k, v] of Object.entries(initial)) {
    records.set(k, { value: v });
  }

  return {
    records,
    getAll() {
      const list: Array<{ name: string; value: string }> = [];
      for (const [name, rec] of records.entries()) {
        if (rec.options?.maxAge === 0) {
          continue;
        }
        list.push({ name, value: rec.value });
      }
      return list;
    },
    get(name: string) {
      const rec = records.get(name);
      if (!rec || rec.options?.maxAge === 0) {
        return undefined;
      }
      return { name, value: rec.value };
    },
    set(name: string, value: string, options?: Record<string, unknown>) {
      records.set(name, { value, options });
    },
  };
}

function makeSalvageSession(options?: {
  role?: UserRole;
  multiOrg?: boolean;
}): AuthSessionContext {
  const role = options?.role ?? UserRole.HUNTER_MECHANIC;
  const salvageMembership = {
    membershipId: '11111111-1111-4111-8111-111111111111',
    organizationId: ORG_SALVAGE,
    organizationSlug: 'ORG_SALVAGE_EXPORT',
    organizationName: 'Auto & Marine Salvage (Kemptville)',
    organizationType: OrganizationType.SALVAGE_AND_EXPORT,
    role,
    isDefaultWorkspace: true,
  };
  const cannabisMembership = {
    membershipId: '22222222-2222-4222-8222-222222222222',
    organizationId: ORG_CANNABIS,
    organizationSlug: 'ORG_CANNABIS_NURSERY_PROC',
    organizationName: 'Brockville Cannabis Nursery & Processing',
    organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
    role: UserRole.ARCHITECT_CFO,
    isDefaultWorkspace: false,
  };

  return createAuthSessionContext({
    userId: options?.multiOrg ? USER_CFO : USER_HUNTER,
    activeOrganizationId: ORG_SALVAGE,
    role,
    activeOrganizationType: OrganizationType.SALVAGE_AND_EXPORT,
    activeMemberships: options?.multiOrg
      ? [salvageMembership, cannabisMembership]
      : [salvageMembership],
    aal: 'aal2',
    mfaEnrolled: true,
  });
}

function makeCannabisSession(options?: {
  role?: UserRole;
  multiOrg?: boolean;
}): AuthSessionContext {
  const role = options?.role ?? UserRole.NURSERY_CULTIVATION_TECH;
  const cannabisMembership = {
    membershipId: '22222222-2222-4222-8222-222222222222',
    organizationId: ORG_CANNABIS,
    organizationSlug: 'ORG_CANNABIS_NURSERY_PROC',
    organizationName: 'Brockville Cannabis Nursery & Processing',
    organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
    role,
    isDefaultWorkspace: !options?.multiOrg,
  };
  const salvageMembership = {
    membershipId: '11111111-1111-4111-8111-111111111111',
    organizationId: ORG_SALVAGE,
    organizationSlug: 'ORG_SALVAGE_EXPORT',
    organizationName: 'Auto & Marine Salvage (Kemptville)',
    organizationType: OrganizationType.SALVAGE_AND_EXPORT,
    role: UserRole.ARCHITECT_CFO,
    isDefaultWorkspace: true,
  };

  return createAuthSessionContext({
    userId: options?.multiOrg ? USER_CFO : USER_NURSERY,
    activeOrganizationId: ORG_CANNABIS,
    role,
    activeOrganizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
    activeMemberships: options?.multiOrg
      ? [salvageMembership, cannabisMembership]
      : [cannabisMembership],
    aal: 'aal2',
    mfaEnrolled: true,
  });
}

describe('Issue #21 (Issue 11): App Shell, Workspace Hub & Supabase SSR Auth Routes', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    hoistedMocks.redirectMock.mockClear();
    hoistedMocks.routerReplaceMock.mockReset();
    hoistedMocks.routerRefreshMock.mockReset();
    hoistedMocks.revalidatePathMock.mockReset();
    hoistedMocks.cookiesMock.mockReset();
    hoistedMocks.headersMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  describe('Workspace-Aware Hub Navigation & Downstream Contracts', () => {
    it('renders canonical Brockville Cannabis module links (>= 56px) and zero Salvage links for ORG_CANNABIS_NURSERY_PROC', () => {
      const cannabisSession = makeCannabisSession({
        role: UserRole.NURSERY_CULTIVATION_TECH,
        multiOrg: false,
      });

      render(<WorkspaceHub session={cannabisSession} />);

      const expectedCannabisHrefs = [
        '/cannabis/propagation',
        '/cannabis/production',
        '/cannabis/destruction',
        '/cannabis/compliance',
        '/cannabis/scoreboard',
        '/expenses',
      ];
      const links = screen.getAllByRole('link');
      const hrefs = links.map((el) => el.getAttribute('href'));

      for (const expectedHref of expectedCannabisHrefs) {
        expect(hrefs).toContain(expectedHref);
      }

      for (const link of links) {
        expect(link.style.minHeight).toBe('56px');
        expect(link.style.minWidth).toBe('56px');
      }

      // Unimplemented downstream cannabis routes disable prefetch to avoid premature 404 logs
      expect(
        screen.getByTestId('hub-link-cannabis-propagation').getAttribute('data-prefetch'),
      ).toBe('false');
      expect(
        screen.getByTestId('hub-link-cannabis-scoreboard').getAttribute('data-prefetch'),
      ).toBe('false');

      // Zero Salvage links or non-canonical cultivation path
      expect(hrefs).not.toContain('/intake/vehicle');
      expect(hrefs).not.toContain('/intake/part');
      expect(hrefs).not.toContain('/checkout');
      expect(hrefs).not.toContain('/cannabis/cultivation');
      expect(screen.queryByText(/Vehicle Intake/i)).toBeNull();
      expect(screen.queryByText(/Part Strip/i)).toBeNull();
      expect(screen.queryByText(/Domestic Checkout/i)).toBeNull();
    });

    it('renders Salvage module links (>= 56px) and zero Brockville Cannabis links for ORG_SALVAGE_EXPORT', () => {
      const salvageSession = makeSalvageSession({
        role: UserRole.HUNTER_MECHANIC,
        multiOrg: false,
      });

      render(<WorkspaceHub session={salvageSession} />);

      const links = screen.getAllByRole('link');
      const hrefs = links.map((el) => el.getAttribute('href'));

      expect(hrefs).toEqual([
        '/intake/vehicle',
        '/intake/part',
        '/checkout',
        '/expenses',
        '/settings/security',
      ]);
      expect(hrefs).not.toContain('/admin/users');

      for (const link of links) {
        expect(link.style.minHeight).toBe('56px');
        expect(link.style.minWidth).toBe('56px');
      }

      expect(hrefs).not.toContain('/cannabis/propagation');
      expect(hrefs).not.toContain('/cannabis/production');
      expect(hrefs).not.toContain('/cannabis/destruction');
      expect(hrefs).not.toContain('/cannabis/compliance');
      expect(hrefs).not.toContain('/cannabis/scoreboard');
      expect(screen.queryByText(/Brockville Cultivation/i)).toBeNull();
      expect(screen.queryByText(/3-Stream Destruction/i)).toBeNull();
    });
  });

  describe('AppShellHeader, OrganizationWorkspaceSwitcher Visibility & RootLayout', () => {
    it('renders OrganizationWorkspaceSwitcher with >= 56px controls only when activeMemberships.length > 1', () => {
      const multiOrgSession = makeSalvageSession({
        role: UserRole.ARCHITECT_CFO,
        multiOrg: true,
      });

      const { rerender } = render(<AppShellHeader session={multiOrgSession} />);

      const switcher = screen.getByTestId('organization-workspace-switcher');
      expect(switcher).toBeTruthy();

      const activeBadge = switcher.querySelector('[data-active="true"]') as HTMLElement;
      const switchButton = switcher.querySelector('button[data-active="false"]') as HTMLElement;
      expect(activeBadge.style.minHeight).toBe('56px');
      expect(activeBadge.style.minWidth).toBe('56px');
      expect(switchButton.style.minHeight).toBe('56px');
      expect(switchButton.style.minWidth).toBe('56px');

      const homeLink = screen.getByTestId('app-shell-home-link');
      const logoutBtn = screen.getByTestId('app-shell-logout-button');
      expect(homeLink.style.minHeight).toBe('56px');
      expect(logoutBtn.style.minHeight).toBe('56px');

      // Single-org user hides switcher
      const singleOrgSession = makeSalvageSession({
        role: UserRole.HUNTER_MECHANIC,
        multiOrg: false,
      });
      rerender(<AppShellHeader session={singleOrgSession} />);
      expect(screen.queryByTestId('organization-workspace-switcher')).toBeNull();
      expect(screen.getByTestId('app-shell-logout-button')).toBeTruthy();

      // Unauthenticated renders Sign In link (>= 56px)
      rerender(<AppShellHeader session={null} />);
      expect(screen.queryByTestId('organization-workspace-switcher')).toBeNull();
      const signInLink = screen.getByTestId('app-shell-login-link');
      expect(signInLink.getAttribute('href')).toBe('/login');
      expect(signInLink.style.minHeight).toBe('56px');
    });

    it('resolveOptionalAuthSessionContext maps every AuthError (including future Issue #27 codes) and DYNAMIC_SERVER_USAGE to null', async () => {
      const authCodes = [
        'UNAUTHENTICATED',
        'INVALID_AUTH_INPUT',
        'MEMBERSHIP_REVOKED_OR_INACTIVE',
        'CAPABILITY_FORBIDDEN',
        'TENANT_SCOPE_MISMATCH',
        'MFA_ENROLLMENT_REQUIRED',
        'MFA_AAL2_REQUIRED',
        'LAST_ACTIVE_CFO_PROTECTED',
        'AUTH_CONFIGURATION_ERROR',
      ] as const;

      for (const code of authCodes) {
        await expect(
          resolveOptionalAuthSessionContext({
            resolveSession: async () => {
              throw new AuthError(code, `Simulated ${code}`);
            },
          }),
        ).resolves.toBeNull();
      }

      // Simulated downstream Issue #27 EDGE_GATEWAY_ROUTE_FORBIDDEN subclass/instance
      await expect(
        resolveOptionalAuthSessionContext({
          resolveSession: async () => {
            throw new AuthError(
              'EDGE_GATEWAY_ROUTE_FORBIDDEN' as AuthError['code'],
              'EDGE_GATEWAY tokens are restricted to /api/edge/* routes.',
            );
          },
        }),
      ).resolves.toBeNull();

      // Next.js dynamic server usage signal during static/not-found evaluation
      await expect(
        resolveOptionalAuthSessionContext({
          resolveSession: async () => {
            const err = new Error('Dynamic server usage');
            (err as unknown as { digest: string }).digest = 'DYNAMIC_SERVER_USAGE';
            throw err;
          },
        }),
      ).resolves.toBeNull();

      // Unexpected non-AuthError infrastructure errors still propagate
      await expect(
        resolveOptionalAuthSessionContext({
          resolveSession: async () => {
            throw new TypeError('Unexpected Prisma socket failure');
          },
        }),
      ).rejects.toThrow('Unexpected Prisma socket failure');
    });

    it('RootLayout renders header without an outer <main> landmark so child pages own <main>', async () => {
      const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const originalKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

      try {
        const tree = await RootLayout({
          children: <main data-testid="child-main">Child Content</main>,
        });
        const html = renderToStaticMarkup(tree);
        expect(html).toContain('data-testid="app-shell-header"');
        expect(html).toContain('data-testid="app-shell-login-link"');
        expect(html.match(/<main\b/g)?.length).toBe(1);
      } finally {
        if (originalUrl !== undefined) {
          process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
        }
        if (originalKey !== undefined) {
          process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = originalKey;
        }
      }
    });
  });

  describe('HomePage & LoginPage Fail-Closed Auth Branching', () => {
    it('HomePage redirects to /login when resolveAuthSessionContext throws UNAUTHENTICATED', async () => {
      vi.spyOn(actualAuthModule, 'resolveAuthSessionContext').mockRejectedValueOnce(
        new AuthError('UNAUTHENTICATED', 'Authentication is required.'),
      );

      await expect(HomePage()).rejects.toThrow('NEXT_REDIRECT:/login');
      expect(hoistedMocks.redirectMock).toHaveBeenCalledWith('/login');
    });

    it('HomePage renders fail-closed access-denied panel with 56px Sign Out for non-UNAUTHENTICATED AuthErrors', async () => {
      for (const code of [
        'MEMBERSHIP_REVOKED_OR_INACTIVE',
        'MFA_AAL2_REQUIRED',
        'EDGE_GATEWAY_ROUTE_FORBIDDEN',
      ] as const) {
        vi.spyOn(
          actualAuthModule,
          'resolveAuthSessionContext',
        ).mockRejectedValueOnce(
          new AuthError(
            code as AuthError['code'],
            `Blocked for ${code}`,
          ),
        );

        const el = await HomePage();
        render(el);

        const panel = screen.getByTestId('workspace-access-denied');
        expect(panel.getAttribute('data-error-code')).toBe(code);
        expect(panel.textContent).toContain(`Blocked for ${code}`);
        const signOutBtn = screen.getByTestId('access-denied-logout-button');
        expect(signOutBtn.style.minHeight).toBe('56px');
        expect(screen.queryByTestId('workspace-hub')).toBeNull();
        cleanup();
      }
    });

    it('HomePage renders WorkspaceHub when authenticated', async () => {
      vi.spyOn(
        actualAuthModule,
        'resolveAuthSessionContext',
      ).mockResolvedValueOnce(
        makeCannabisSession({ role: UserRole.ARCHITECT_CFO, multiOrg: true }),
      );

      const el = await HomePage();
      render(el);

      expect(screen.getByTestId('workspace-hub')).toBeTruthy();
      expect(
        screen.getByTestId('hub-link-cannabis-propagation'),
      ).toBeTruthy();
    });

    it('LoginPage redirects already-authenticated users to sanitized next path and clamps open redirects', async () => {
      vi.spyOn(
        actualAuthModule,
        'resolveAuthSessionContext',
      ).mockResolvedValueOnce(makeSalvageSession());

      await expect(
        LoginPage({
          searchParams: Promise.resolve({ next: '/intake/vehicle' }),
        }),
      ).rejects.toThrow('NEXT_REDIRECT:/intake/vehicle');

      vi.spyOn(
        actualAuthModule,
        'resolveAuthSessionContext',
      ).mockResolvedValueOnce(makeSalvageSession());

      await expect(
        LoginPage({
          searchParams: Promise.resolve({ next: '//evil.example.com/phish' }),
        }),
      ).rejects.toThrow('NEXT_REDIRECT:/');
    });

    it('LoginPage surfaces non-UNAUTHENTICATED AuthErrors with a 56px Sign Out escape hatch alongside LoginForm', async () => {
      vi.spyOn(
        actualAuthModule,
        'resolveAuthSessionContext',
      ).mockRejectedValueOnce(
        new AuthError(
          'MEMBERSHIP_REVOKED_OR_INACTIVE',
          'Prior operator membership was revoked.',
        ),
      );

      const el = await LoginPage({
        searchParams: Promise.resolve({ error: 'exchange_failed' }),
      });
      render(el);

      const authBanner = screen.getByTestId('login-auth-error');
      expect(authBanner.getAttribute('data-error-code')).toBe(
        'MEMBERSHIP_REVOKED_OR_INACTIVE',
      );
      expect(
        screen.getByTestId('login-auth-error-logout-button').style.minHeight,
      ).toBe('56px');
      expect(screen.getByTestId('login-error-alert').textContent).toContain(
        'Unable to complete sign-in',
      );
      expect(screen.getByTestId('login-submit-button').style.minHeight).toBe(
        '56px',
      );
    });

    it('LoginPage ignores Object.prototype query keys (?error=constructor/toString/__proto__) without crashing', async () => {
      for (const protoKey of ['constructor', 'toString', 'valueOf', '__proto__']) {
        vi.spyOn(
          actualAuthModule,
          'resolveAuthSessionContext',
        ).mockRejectedValueOnce(
          new AuthError('UNAUTHENTICATED', 'Authentication is required.'),
        );

        const el = await LoginPage({
          searchParams: Promise.resolve({ error: protoKey }),
        });
        render(el);

        expect(screen.queryByTestId('login-error-alert')).toBeNull();
        expect(screen.getByTestId('login-submit-button')).toBeTruthy();
        cleanup();
      }
    });
  });

  describe('LoginForm & Shared-Tablet Stale httpOnly Cookie Reset Witness', () => {
    it('LoginForm enforces >= 56px controls, fails closed on auth/cookie-reset errors, and clears stale cookie before navigating', async () => {
      const calls: string[] = [];
      const clearSpy = vi.fn(async () => {
        calls.push('clearStaleWorkspace');
        return { ok: true as const };
      });
      const onAuthSpy = vi.fn(async (target: string) => {
        calls.push(`navigate:${target}`);
      });

      const signInMock = vi
        .fn()
        .mockResolvedValueOnce({
          data: null,
          error: { message: 'Invalid login credentials' },
        })
        .mockResolvedValueOnce({
          data: { user: { id: USER_HUNTER } },
          error: null,
        })
        .mockResolvedValueOnce({
          data: { user: { id: USER_HUNTER } },
          error: null,
        });

      render(
        <LoginForm
          redirectTo="/intake/vehicle"
          supabaseUrl="https://example.supabase.co"
          supabaseAnonKey="anon-public-key"
          createClient={() => ({
            auth: {
              signInWithPassword: async (creds) => {
                calls.push(`signIn:${creds.email}`);
                return signInMock(creds);
              },
            },
          })}
          clearStaleWorkspace={clearSpy}
          onAuthenticated={onAuthSpy}
        />,
      );

      const emailInput = screen.getByTestId('login-email-input') as HTMLInputElement;
      const passwordInput = screen.getByTestId('login-password-input') as HTMLInputElement;
      const submitBtn = screen.getByTestId('login-submit-button') as HTMLButtonElement;

      expect(emailInput.style.minHeight).toBe('56px');
      expect(passwordInput.style.minHeight).toBe('56px');
      expect(submitBtn.style.minHeight).toBe('56px');

      fireEvent.change(emailInput, { target: { value: 'hunter@salvage.local' } });
      fireEvent.change(passwordInput, { target: { value: 'wrong-pass' } });
      fireEvent.click(submitBtn);

      await waitFor(() => {
        expect(screen.getByTestId('login-error-alert').textContent).toContain(
          'Invalid login credentials',
        );
      });
      expect(clearSpy).not.toHaveBeenCalled();
      expect(onAuthSpy).not.toHaveBeenCalled();

      // Fail closed if server stale-cookie reset rejects
      clearSpy.mockRejectedValueOnce(new Error('Server cookie reset failed'));
      fireEvent.change(passwordInput, { target: { value: 'correct-pass' } });
      fireEvent.click(submitBtn);

      await waitFor(() => {
        expect(screen.getByTestId('login-error-alert').textContent).toContain(
          'Server cookie reset failed',
        );
      });
      expect(onAuthSpy).not.toHaveBeenCalled();

      // Success clears stale cookie before navigating
      calls.length = 0;
      fireEvent.click(submitBtn);

      await waitFor(() => {
        expect(onAuthSpy).toHaveBeenCalledWith('/intake/vehicle');
      });
      expect(calls).toEqual([
        `signIn:hunter@salvage.local`,
        'clearStaleWorkspace',
        'navigate:/intake/vehicle',
      ]);
    });

    it('Shared-tablet witness: expiring stale ORG_CANNABIS cookie on password login prevents 403 lockout for single-org HUNTER_MECHANIC', async () => {
      // Previous ARCHITECT_CFO selected Brockville Cannabis on this shared tablet
      const cookieStore = makeInMemoryCookieStore({
        [ACTIVE_ORGANIZATION_COOKIE_NAME]: ORG_CANNABIS,
      });

      hoistedMocks.cookiesMock.mockImplementation(async () => cookieStore);
      hoistedMocks.headersMock.mockImplementation(async () => new Headers());

      const hunterBootstrap: BootstrapUserRecord = {
        userId: USER_HUNTER,
        isActive: true,
        mfaEnrolled: false,
        memberships: [
          {
            membershipId: '11111111-1111-4111-8111-111111111111',
            organizationId: ORG_SALVAGE,
            organizationSlug: 'ORG_SALVAGE_EXPORT',
            organizationName: 'Auto & Marine Salvage (Kemptville)',
            organizationType: OrganizationType.SALVAGE_AND_EXPORT,
            organizationIsActive: true,
            role: UserRole.HUNTER_MECHANIC,
            isDefaultWorkspace: true,
            isActive: true,
          },
        ],
      };

      const repo: AuthRepository = {
        findActiveUserBootstrap: async (userId) =>
          userId === USER_HUNTER ? hunterBootstrap : null,
        recordWorkspaceSwitch: async () => undefined,
        deactivateOrganizationMembership: async () => {
          throw new Error('Unused in witness test');
        },
        reactivateOrganizationMembership: async () => {
          throw new Error('Unused in witness test');
        },
      };

      const env = {
        NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test_key',
      };

      // Confirm that WITHOUT clearing stale cookie, resolveAuthSessionContext fails closed with 403
      await expect(
        resolveAuthSessionContext({
          env,
          repository: repo,
          supabaseClientFactory: () => ({
            auth: {
              getUser: async () => ({
                data: { user: { id: USER_HUNTER } },
                error: null,
              }),
              getClaims: async () => ({
                data: {
                  claims: {
                    sub: USER_HUNTER,
                    aal: 'aal1',
                    exp: Math.floor(Date.now() / 1000) + 3600,
                  },
                },
                error: null,
              }),
            },
          }),
        }),
      ).rejects.toMatchObject({
        code: 'MEMBERSHIP_REVOKED_OR_INACTIVE',
        status: 403,
      });

      // Now sign in HUNTER_MECHANIC via LoginForm + executeClearActiveOrganizationCookie
      let navigatedTo: string | null = null;
      render(
        <LoginForm
          redirectTo="/"
          supabaseUrl={env.NEXT_PUBLIC_SUPABASE_URL}
          supabaseAnonKey={env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY}
          createClient={() => ({
            auth: {
              signInWithPassword: async () => ({
                data: { user: { id: USER_HUNTER } },
                error: null,
              }),
            },
          })}
          clearStaleWorkspace={() =>
            executeClearActiveOrganizationCookie({
              env,
              getCookieStore: async () => cookieStore,
              revalidate: () => undefined,
              supabaseClientFactory: () => ({
                auth: {
                  getUser: async () => ({
                    data: { user: { id: USER_HUNTER } },
                    error: null,
                  }),
                  exchangeCodeForSession: async () => ({ error: null }),
                  signOut: async () => ({ error: null }),
                },
              }),
            })
          }
          onAuthenticated={(target) => {
            navigatedTo = target;
          }}
        />,
      );

      fireEvent.change(screen.getByTestId('login-email-input'), {
        target: { value: 'hunter@salvage.local' },
      });
      fireEvent.change(screen.getByTestId('login-password-input'), {
        target: { value: 'hunter-secret' },
      });
      fireEvent.click(screen.getByTestId('login-submit-button'));

      await waitFor(() => {
        expect(navigatedTo).toBe('/');
      });

      expect(
        cookieStore.records.get(ACTIVE_ORGANIZATION_COOKIE_NAME)?.options?.maxAge,
      ).toBe(0);

      // Subsequent request resolves cleanly to ORG_SALVAGE_EXPORT
      const resolvedSession = await resolveAuthSessionContext({
        env,
        repository: repo,
        supabaseClientFactory: () => ({
          auth: {
            getUser: async () => ({
              data: { user: { id: USER_HUNTER } },
              error: null,
            }),
            getClaims: async () => ({
              data: {
                claims: {
                  sub: USER_HUNTER,
                  aal: 'aal1',
                  exp: Math.floor(Date.now() / 1000) + 3600,
                },
              },
              error: null,
            }),
          },
        }),
      });

      expect(resolvedSession.activeOrganizationId).toBe(ORG_SALVAGE);
      expect(resolvedSession.activeOrganizationType).toBe(
        OrganizationType.SALVAGE_AND_EXPORT,
      );
      expect(resolvedSession.role).toBe(UserRole.HUNTER_MECHANIC);
    });

    it('executeClearActiveOrganizationCookie fails closed (401 UNAUTHENTICATED) and does not mutate cookies when getUser fails', async () => {
      const cookieStore = makeInMemoryCookieStore({
        [ACTIVE_ORGANIZATION_COOKIE_NAME]: ORG_CANNABIS,
      });

      await expect(
        executeClearActiveOrganizationCookie({
          env: {
            NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
            NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
          },
          getCookieStore: async () => cookieStore,
          revalidate: () => undefined,
          supabaseClientFactory: () => ({
            auth: {
              getUser: async () => ({
                data: { user: null },
                error: new Error('No session'),
              }),
              exchangeCodeForSession: async () => ({ error: null }),
              signOut: async () => ({ error: null }),
            },
          }),
        }),
      ).rejects.toMatchObject({
        code: 'UNAUTHENTICATED',
        status: 401,
      });

      expect(cookieStore.get(ACTIVE_ORGANIZATION_COOKIE_NAME)?.value).toBe(
        ORG_CANNABIS,
      );
    });
  });

  describe('PKCE Callback, Logout, Redirect Sanitizer & Error Mapper', () => {
    it('sanitizeRedirectPath rejects open redirects and resolveLoginCallbackErrorMessage maps only known codes', () => {
      expect(sanitizeRedirectPath('/intake/vehicle?tab=1')).toBe(
        '/intake/vehicle?tab=1',
      );
      expect(sanitizeRedirectPath('//evil.com')).toBe('/');
      expect(sanitizeRedirectPath('/\\evil.com')).toBe('/');
      expect(sanitizeRedirectPath('https://evil.com')).toBe('/');
      expect(sanitizeRedirectPath('/foo\nbar')).toBe('/');
      expect(sanitizeRedirectPath(null)).toBe('/');

      expect(resolveLoginCallbackErrorMessage('missing_code')).toContain(
        'missing an authorization code',
      );
      expect(resolveLoginCallbackErrorMessage('exchange_failed')).toContain(
        'Unable to complete sign-in',
      );
      expect(resolveLoginCallbackErrorMessage('<script>alert(1)</script>')).toBeNull();
      expect(resolveLoginCallbackErrorMessage('constructor')).toBeNull();
      expect(resolveLoginCallbackErrorMessage('toString')).toBeNull();
      expect(resolveLoginCallbackErrorMessage('valueOf')).toBeNull();
      expect(resolveLoginCallbackErrorMessage('__proto__')).toBeNull();
    });

    it('handleAuthCallbackGet exchanges PKCE code, verifies getUser, expires stale org cookie, and redirects safely', async () => {
      const cookieStore = makeInMemoryCookieStore({
        [ACTIVE_ORGANIZATION_COOKIE_NAME]: ORG_CANNABIS,
      });
      const events: string[] = [];

      const response = await handleAuthCallbackGet(
        new Request(
          'https://erp.local/auth/callback?code=pkce-code-123&next=%2Fexpenses',
        ),
        {
          env: {
            NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
            NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
          },
          getCookieStore: async () => cookieStore,
          supabaseClientFactory: () => ({
            auth: {
              exchangeCodeForSession: async (code) => {
                events.push(`exchange:${code}`);
                return { error: null };
              },
              getUser: async () => {
                events.push('getUser');
                return { data: { user: { id: USER_HUNTER } }, error: null };
              },
              signOut: async () => ({ error: null }),
            },
          }),
        },
      );

      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('https://erp.local/expenses');
      expect(response.headers.get('cache-control')).toBe(
        'private, no-store, max-age=0',
      );
      expect(events).toEqual(['exchange:pkce-code-123', 'getUser']);
      expect(
        cookieStore.records.get(ACTIVE_ORGANIZATION_COOKIE_NAME)?.options?.maxAge,
      ).toBe(0);

      // Open-redirect next param is clamped to '/'
      const clampedResp = await handleAuthCallbackGet(
        new Request(
          'https://erp.local/auth/callback?code=pkce-code-456&next=//evil.com',
        ),
        {
          env: {
            NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
            NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
          },
          getCookieStore: async () => cookieStore,
          supabaseClientFactory: () => ({
            auth: {
              exchangeCodeForSession: async () => ({ error: null }),
              getUser: async () => ({
                data: { user: { id: USER_HUNTER } },
                error: null,
              }),
              signOut: async () => ({ error: null }),
            },
          }),
        },
      );
      expect(clampedResp.headers.get('location')).toBe('https://erp.local/');

      // Missing code or failed exchange redirects to /login?error=...
      const missingCodeResp = await handleAuthCallbackGet(
        new Request('https://erp.local/auth/callback'),
        { getCookieStore: async () => cookieStore },
      );
      expect(missingCodeResp.status).toBe(302);
      expect(missingCodeResp.headers.get('location')).toBe(
        'https://erp.local/login?error=missing_code',
      );

      const failedExchangeResp = await handleAuthCallbackGet(
        new Request('https://erp.local/auth/callback?code=bad-code'),
        {
          env: {
            NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
            NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
          },
          getCookieStore: async () => cookieStore,
          supabaseClientFactory: () => ({
            auth: {
              exchangeCodeForSession: async () => ({
                error: new Error('Invalid code'),
              }),
              getUser: async () => ({ data: { user: null }, error: null }),
              signOut: async () => ({ error: null }),
            },
          }),
        },
      );
      expect(failedExchangeResp.headers.get('location')).toBe(
        'https://erp.local/login?error=exchange_failed',
      );
    });

    it('handleAuthLogoutPost signs out, unconditionally clears workspace cookie, and supports form 303 & JSON 200', async () => {
      const cookieStore = makeInMemoryCookieStore({
        [ACTIVE_ORGANIZATION_COOKIE_NAME]: ORG_CANNABIS,
      });
      const signOutMock = vi.fn(async () => ({ error: null }));

      const formResp = await handleAuthLogoutPost(
        new Request('https://erp.local/api/auth/logout', { method: 'POST' }),
        {
          env: {
            NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
            NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
          },
          getCookieStore: async () => cookieStore,
          supabaseClientFactory: () => ({
            auth: {
              exchangeCodeForSession: async () => ({ error: null }),
              getUser: async () => ({ data: { user: null }, error: null }),
              signOut: signOutMock,
            },
          }),
        },
      );

      expect(signOutMock).toHaveBeenCalledTimes(1);
      expect(formResp.status).toBe(303);
      expect(formResp.headers.get('location')).toBe('https://erp.local/login');
      expect(formResp.headers.get('cache-control')).toBe(
        'private, no-store, max-age=0',
      );
      expect(
        cookieStore.records.get(ACTIVE_ORGANIZATION_COOKIE_NAME)?.options?.maxAge,
      ).toBe(0);

      // JSON caller without configured Supabase env still clears cookie idempotently
      const secondStore = makeInMemoryCookieStore({
        [ACTIVE_ORGANIZATION_COOKIE_NAME]: ORG_SALVAGE,
      });
      const jsonResp = await handleAuthLogoutPost(
        new Request('https://erp.local/api/auth/logout', {
          method: 'POST',
          headers: { accept: 'application/json' },
        }),
        {
          env: {},
          getCookieStore: async () => secondStore,
        },
      );

      expect(jsonResp.status).toBe(200);
      expect(await jsonResp.json()).toEqual({
        ok: true,
        redirectTo: '/login',
      });
      expect(
        secondStore.records.get(ACTIVE_ORGANIZATION_COOKIE_NAME)?.options?.maxAge,
      ).toBe(0);
    });

    it('clearActiveOrganizationCookie helper sets maxAge: 0 and httpOnly: true', () => {
      const store = makeInMemoryCookieStore({
        [ACTIVE_ORGANIZATION_COOKIE_NAME]: ORG_SALVAGE,
      });
      clearActiveOrganizationCookie(store);
      expect(store.records.get(ACTIVE_ORGANIZATION_COOKIE_NAME)).toEqual({
        value: '',
        options: {
          path: '/',
          maxAge: 0,
          httpOnly: true,
          sameSite: 'lax',
          secure: process.env.NODE_ENV === 'production',
        },
      });
    });
  });

  describe('Composition Root, Zero getSession() Usage & Repo Hygiene', () => {
    it('verifies production route/page entrypoints, zero banned getSession() calls, and removal of validate/ & prompt artifact', async () => {
      expect(typeof RootLayout).toBe('function');
      expect(typeof HomePage).toBe('function');
      expect(typeof LoginPage).toBe('function');
      expect(typeof clearActiveOrganizationCookieAction).toBe('function');
      expect(typeof callbackGetRoute).toBe('function');
      expect(typeof logoutPostRoute).toBe('function');
      expect(typeof labelSheetGetRoute).toBe('function');
      expect(typeof labelSheetPostRoute).toBe('function');

      const rootDir = path.resolve(import.meta.dirname, '../../..');
      const bannedMethodName = ['get', 'Session'].join('');

      const filesToInspect = [
        'src/app/layout.tsx',
        'src/app/page.tsx',
        'src/app/login/page.tsx',
        'src/app/login/login-form.tsx',
        'src/app/auth/callback/route.ts',
        'src/app/api/auth/logout/route.ts',
        'src/app/actions/clear-active-organization-cookie.ts',
        'src/app/components/AppShellHeader.tsx',
        'src/app/components/WorkspaceHub.tsx',
        'src/app/components/OrganizationWorkspaceSwitcher.tsx',
        'src/modules/shared-ops/auth/auth-routes.handler.ts',
        'src/modules/shared-ops/locations-qr/label-sheet-route.handler.ts',
        'src/app/api/shared/labels/sheet/route.ts',
      ];

      for (const relPath of filesToInspect) {
        const content = await fs.readFile(path.join(rootDir, relPath), 'utf8');
        expect(content).not.toContain(`.${bannedMethodName}(`);
        expect(content).not.toMatch(/\bnot wired\b/i);
        expect(content).not.toMatch(/\bNot implemented\b/);
      }

      // Repo hygiene artifacts must be removed from git tracking and ignored
      const gitignore = await fs.readFile(path.join(rootDir, '.gitignore'), 'utf8');
      expect(gitignore).toContain('validate/');
      expect(gitignore).toContain('follow-up-review-retry-*-prompt.md');

      const removedArtifacts = [
        'validate/3-test.stderr.log',
        'validate/3-test.stdout.log',
        'validate/failure.json',
        'follow-up-review-retry-1-prompt.md',
      ];
      const hasGitDir = await fs
        .stat(path.join(rootDir, '.git'))
        .then(() => true)
        .catch(() => false);

      if (hasGitDir) {
        const trackedArtifacts = execFileSync(
          'git',
          ['ls-files', '--', ...removedArtifacts],
          { cwd: rootDir, encoding: 'utf8' },
        ).trim();
        expect(trackedArtifacts).toBe('');
      } else {
        for (const removedArtifact of removedArtifacts) {
          await expect(
            fs.stat(path.join(rootDir, removedArtifact)),
          ).rejects.toThrow();
        }
      }
    });
  });
});
