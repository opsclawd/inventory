import { createServerClient, type CookieMethodsServer } from '@supabase/ssr';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import {
  ACTIVE_ORGANIZATION_COOKIE_NAME,
  assertValidUuid,
  AuthError,
  type AuthSessionContext,
  isValidUuid,
} from './auth.contracts';
import {
  resolveAuthSessionContext,
  type ResolveAuthSessionOptions,
} from './auth-context';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
} as const;

const LOGIN_CALLBACK_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  missing_code:
    'Authentication callback was missing an authorization code. Please sign in again.',
  exchange_failed:
    'Unable to complete sign-in from the authentication callback. Please sign in with your email and password.',
  user_verification_failed:
    'Unable to verify your authenticated account. Please sign in again.',
  auth_config:
    'Authentication service is not configured for this environment.',
};

export interface AuthRouteCookieStore {
  getAll(): Array<{ name: string; value: string }>;
  set(
    name: string,
    value: string,
    options?: Record<string, unknown>,
  ): unknown;
}

export interface SupabaseRouteAuthClient {
  readonly auth: {
    getUser(): Promise<{
      data: { user: { id: string } | null };
      error: unknown;
    }>;
    exchangeCodeForSession(code: string): Promise<{
      data?: unknown;
      error: unknown;
    }>;
    signOut(): Promise<{
      error: unknown;
    }>;
  };
}

export interface AuthRouteHandlerDeps {
  readonly getCookieStore?: () => Promise<AuthRouteCookieStore>;
  readonly supabaseClientFactory?: (params: {
    supabaseUrl: string;
    supabaseAnonKey: string;
    cookies: CookieMethodsServer;
  }) => SupabaseRouteAuthClient;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly revalidate?: () => void;
}

export interface ResolveOptionalAuthSessionOptions {
  readonly resolveSession?: () => Promise<AuthSessionContext>;
  readonly authOptions?: ResolveAuthSessionOptions;
}

/**
 * Resolves public Supabase URL and publishable/anon key using the exact same
 * environment variable precedence as `resolveAuthSessionContext`.
 */
export function resolveSupabasePublicEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): {
  readonly supabaseUrl: string | null;
  readonly supabaseAnonKey: string | null;
} {
  const rawUrl = env.NEXT_PUBLIC_SUPABASE_URL ?? env.SUPABASE_URL;
  const rawKey =
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  const supabaseUrl =
    typeof rawUrl === 'string' && rawUrl.trim().length > 0
      ? rawUrl.trim()
      : null;
  const supabaseAnonKey =
    typeof rawKey === 'string' && rawKey.trim().length > 0
      ? rawKey.trim()
      : null;

  return { supabaseUrl, supabaseAnonKey };
}

/**
 * Prevents open redirects on `?next=` parameters by permitting only single-slash
 * relative application paths without backslashes or ASCII control characters.
 */
export function sanitizeRedirectPath(rawNext: unknown): string {
  if (typeof rawNext !== 'string' || rawNext.length === 0) {
    return '/';
  }
  if (
    !rawNext.startsWith('/') ||
    rawNext.startsWith('//') ||
    rawNext.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(rawNext)
  ) {
    return '/';
  }
  try {
    const parsed = new URL(rawNext, 'https://app.invalid');
    if (parsed.origin !== 'https://app.invalid') {
      return '/';
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '/';
  }
}

/**
 * Maps known callback error codes to safe, deterministic operator messages.
 * Unknown or arbitrary query values return null.
 */
export function resolveLoginCallbackErrorMessage(
  rawError: unknown,
): string | null {
  if (
    typeof rawError !== 'string' ||
    !Object.hasOwn(LOGIN_CALLBACK_ERROR_MESSAGES, rawError)
  ) {
    return null;
  }
  const message = LOGIN_CALLBACK_ERROR_MESSAGES[rawError];
  return typeof message === 'string' ? message : null;
}

/**
 * Canonical server-side expiration for the `httpOnly` active organization
 * preference cookie across logout, PKCE callback, and fresh password login.
 */
export function clearActiveOrganizationCookie(
  cookieStore: Pick<AuthRouteCookieStore, 'set'>,
): void {
  cookieStore.set(ACTIVE_ORGANIZATION_COOKIE_NAME, '', {
    path: '/',
    maxAge: 0,
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
  });
}

function isNextDynamicServerUsageError(error: unknown): boolean {
  return (
    Boolean(error) &&
    typeof error === 'object' &&
    'digest' in (error as Record<string, unknown>) &&
    (error as Record<string, unknown>).digest === 'DYNAMIC_SERVER_USAGE'
  );
}

/**
 * Resolves the optional server session for `RootLayout` so any `AuthError`
 * (current or downstream) and Next.js `DYNAMIC_SERVER_USAGE` signals map cleanly
 * to `null` while unexpected non-auth faults still propagate.
 */
export async function resolveOptionalAuthSessionContext(
  options: ResolveOptionalAuthSessionOptions = {},
): Promise<AuthSessionContext | null> {
  const resolveSession =
    options.resolveSession ??
    (() => resolveAuthSessionContext(options.authOptions));
  try {
    return await resolveSession();
  } catch (error) {
    if (error instanceof AuthError || isNextDynamicServerUsageError(error)) {
      return null;
    }
    throw error;
  }
}

function createRouteCookieAdapter(
  cookieStore: AuthRouteCookieStore,
): CookieMethodsServer {
  return {
    getAll() {
      return cookieStore.getAll();
    },
    setAll(cookiesToSet) {
      for (const { name, value, options } of cookiesToSet) {
        cookieStore.set(name, value, options as Record<string, unknown>);
      }
    },
  };
}

function buildSupabaseRouteClient(params: {
  supabaseUrl: string;
  supabaseAnonKey: string;
  cookieStore: AuthRouteCookieStore;
  supabaseClientFactory?: AuthRouteHandlerDeps['supabaseClientFactory'];
}): SupabaseRouteAuthClient {
  const factory =
    params.supabaseClientFactory ??
    ((cfg) =>
      createServerClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
        cookies: cfg.cookies,
      }) as unknown as SupabaseRouteAuthClient);

  return factory({
    supabaseUrl: params.supabaseUrl,
    supabaseAnonKey: params.supabaseAnonKey,
    cookies: createRouteCookieAdapter(params.cookieStore),
  });
}

function buildRedirectResponse(
  target: URL | string,
  status: 302 | 303,
): Response {
  return new Response(null, {
    status,
    headers: {
      Location: typeof target === 'string' ? target : target.toString(),
      ...NO_STORE_HEADERS,
    },
  });
}

/**
 * Server-side post-login workspace preference reset for fresh password sign-ins.
 * Verifies the newly signed-in user via `supabase.auth.getUser()` before expiring
 * any stale `httpOnly` `inventory_active_organization` cookie left on a shared tablet.
 */
export async function executeClearActiveOrganizationCookie(
  deps: AuthRouteHandlerDeps = {},
): Promise<{ readonly ok: true }> {
  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(deps.env);
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new AuthError(
      'AUTH_CONFIGURATION_ERROR',
      'Supabase server URL and publishable/anon key must be configured.',
    );
  }

  const getCookieStore =
    deps.getCookieStore ??
    (async () => (await cookies()) as unknown as AuthRouteCookieStore);
  const cookieStore = await getCookieStore();

  const supabase = buildSupabaseRouteClient({
    supabaseUrl,
    supabaseAnonKey,
    cookieStore,
    supabaseClientFactory: deps.supabaseClientFactory,
  });

  const { data, error } = await supabase.auth.getUser();
  if (error || !data?.user?.id) {
    throw new AuthError('UNAUTHENTICATED', 'Authentication is required.');
  }

  assertValidUuid(data.user.id, 'authenticatedUserId', 'UNAUTHENTICATED');

  clearActiveOrganizationCookie(cookieStore);
  const revalidate = deps.revalidate ?? (() => revalidatePath('/', 'layout'));
  revalidate();

  return { ok: true };
}

/**
 * Handles PKCE code exchange (`GET /auth/callback`), verifies `getUser()`, clears
 * any stale active organization preference cookie, and redirects safely.
 */
export async function handleAuthCallbackGet(
  request: Request,
  deps: AuthRouteHandlerDeps = {},
): Promise<Response> {
  const url = new URL(request.url);
  const safeNext = sanitizeRedirectPath(url.searchParams.get('next'));
  const code = url.searchParams.get('code');

  const redirectToLogin = (errorCode: string): Response => {
    const loginUrl = new URL('/login', url.origin);
    loginUrl.searchParams.set('error', errorCode);
    return buildRedirectResponse(loginUrl, 302);
  };

  if (!code || code.trim().length === 0) {
    return redirectToLogin('missing_code');
  }

  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(deps.env);
  if (!supabaseUrl || !supabaseAnonKey) {
    return redirectToLogin('auth_config');
  }

  const getCookieStore =
    deps.getCookieStore ??
    (async () => (await cookies()) as unknown as AuthRouteCookieStore);
  const cookieStore = await getCookieStore();

  const supabase = buildSupabaseRouteClient({
    supabaseUrl,
    supabaseAnonKey,
    cookieStore,
    supabaseClientFactory: deps.supabaseClientFactory,
  });

  const { error: exchangeError } = await supabase.auth.exchangeCodeForSession(
    code,
  );
  if (exchangeError) {
    return redirectToLogin('exchange_failed');
  }

  const { data: userData, error: userError } = await supabase.auth.getUser();
  if (
    userError ||
    !userData?.user?.id ||
    !isValidUuid(userData.user.id)
  ) {
    return redirectToLogin('user_verification_failed');
  }

  clearActiveOrganizationCookie(cookieStore);

  return buildRedirectResponse(new URL(safeNext, url.origin), 302);
}

/**
 * Handles `POST /api/auth/logout` by signing out of Supabase SSR when configured
 * and unconditionally expiring the `httpOnly` active organization cookie.
 */
export async function handleAuthLogoutPost(
  request: Request,
  deps: AuthRouteHandlerDeps = {},
): Promise<Response> {
  const url = new URL(request.url);
  const getCookieStore =
    deps.getCookieStore ??
    (async () => (await cookies()) as unknown as AuthRouteCookieStore);
  const cookieStore = await getCookieStore();

  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(deps.env);
  if (supabaseUrl && supabaseAnonKey) {
    const supabase = buildSupabaseRouteClient({
      supabaseUrl,
      supabaseAnonKey,
      cookieStore,
      supabaseClientFactory: deps.supabaseClientFactory,
    });
    try {
      await supabase.auth.signOut();
    } catch {
      // Logout remains idempotent and still clears the workspace preference cookie.
    }
  }

  clearActiveOrganizationCookie(cookieStore);

  const acceptHeader = request.headers.get('accept') ?? '';
  if (acceptHeader.toLowerCase().includes('application/json')) {
    return new Response(
      JSON.stringify({ ok: true, redirectTo: '/login' }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...NO_STORE_HEADERS,
        },
      },
    );
  }

  return buildRedirectResponse(new URL('/login', url.origin), 303);
}
