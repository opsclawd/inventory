import { createServerClient, type CookieMethodsServer } from '@supabase/ssr';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import {
  AuthError,
  type AuthRepository,
  type AuthSessionContext,
} from './auth.contracts';
import {
  createPrismaAuthRepository,
  resolveAuthSessionContext,
  type SupabaseServerAuthClient,
} from './auth-context';
import {
  type AuthRouteCookieStore,
  resolveSupabasePublicEnv,
} from './auth-routes.handler';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
} as const;

export interface SupabaseMfaServerClient extends SupabaseServerAuthClient {
  readonly auth: SupabaseServerAuthClient['auth'] & {
    readonly mfa?: {
      listFactors(): Promise<{
        data: {
          totp?: Array<{ id: string; status: string }>;
          all?: Array<{ id: string; factor_type?: string; status: string }>;
        } | null;
        error: unknown;
      }>;
    };
  };
}

export interface MfaSyncHandlerDeps {
  readonly getCookieStore?: () => Promise<AuthRouteCookieStore>;
  readonly supabaseClientFactory?: (params: {
    supabaseUrl: string;
    supabaseAnonKey: string;
    cookies: CookieMethodsServer;
  }) => SupabaseMfaServerClient;
  readonly resolveSession?: () => Promise<AuthSessionContext>;
  readonly repository?: AuthRepository;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly revalidate?: (path: string) => void;
}

function errorResponse(error: AuthError): Response {
  return Response.json(
    { error: { code: error.code, message: error.message } },
    { status: error.status, headers: NO_STORE_HEADERS },
  );
}

/**
 * POST /api/auth/mfa/sync
 * Verifies the caller via @supabase/ssr getUser() and queries Supabase MFA factors
 * on the server (never trusting client booleans), then syncs shared."User"."mfaEnrolled"
 * via the hardened SECURITY DEFINER helper shared.sync_user_mfa_enrolled.
 */
export async function handleMfaSyncPost(
  _request: Request,
  deps: MfaSyncHandlerDeps = {},
): Promise<Response> {
  const env = deps.env ?? process.env;
  const { supabaseUrl, supabaseAnonKey } = resolveSupabasePublicEnv(env);
  if (!supabaseUrl || !supabaseAnonKey) {
    return errorResponse(
      new AuthError(
        'AUTH_CONFIGURATION_ERROR',
        'Supabase SSR authentication environment variables are not configured.',
      ),
    );
  }

  const cookieStore = deps.getCookieStore
    ? await deps.getCookieStore()
    : ((await cookies()) as AuthRouteCookieStore);

  const supabase: SupabaseMfaServerClient = deps.supabaseClientFactory
    ? deps.supabaseClientFactory({
        supabaseUrl,
        supabaseAnonKey,
        cookies: {
          getAll() {
            return cookieStore.getAll();
          },
          setAll() {
            // Read-only in MFA sync route.
          },
        },
      })
    : (createServerClient(supabaseUrl, supabaseAnonKey, {
        cookies: {
          getAll() {
            return cookieStore.getAll();
          },
          setAll(cookiesToSet) {
            for (const { name, value, options } of cookiesToSet) {
              cookieStore.set(name, value, options);
            }
          },
        },
      }) as unknown as SupabaseMfaServerClient);

  const repository = deps.repository ?? createPrismaAuthRepository();

  try {
    const session = deps.resolveSession
      ? await deps.resolveSession()
      : await resolveAuthSessionContext({
          allowPendingMfaEnrollment: true,
          repository,
          supabaseClientFactory: () => supabase,
          env,
        });

    if (!supabase.auth.mfa || typeof supabase.auth.mfa.listFactors !== 'function') {
      return errorResponse(
        new AuthError(
          'AUTH_CONFIGURATION_ERROR',
          'Supabase MFA factor inspection is unavailable on the server client.',
        ),
      );
    }

    const { data: factorsData, error: factorsError } =
      await supabase.auth.mfa.listFactors();
    if (factorsError || !factorsData) {
      return errorResponse(
        new AuthError(
          'UNAUTHENTICATED',
          'Unable to verify Supabase MFA factors for the authenticated user.',
        ),
      );
    }

    const totpFactors = Array.isArray(factorsData.totp)
      ? factorsData.totp
      : (factorsData.all ?? []).filter((f) => f.factor_type === 'totp');
    const verifiedTotpFactorCount = totpFactors.filter(
      (f) => f.status === 'verified',
    ).length;
    const hasVerifiedTotp = verifiedTotpFactorCount > 0;

    if (typeof repository.syncUserMfaEnrolled !== 'function') {
      throw new AuthError(
        'AUTH_CONFIGURATION_ERROR',
        'AuthRepository does not implement syncUserMfaEnrolled.',
      );
    }

    const synced = await repository.syncUserMfaEnrolled(
      session.userId,
      hasVerifiedTotp,
    );

    const revalidate = deps.revalidate ?? revalidatePath;
    try {
      revalidate('/');
      revalidate('/settings/security');
    } catch {
      // Ignore Next.js revalidate errors outside request context (e.g. unit tests).
    }

    return Response.json(
      {
        ok: true,
        mfaEnrolled: synced,
        verifiedTotpFactorCount,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    if (error instanceof AuthError) {
      return errorResponse(error);
    }
    return Response.json(
      {
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to synchronize MFA enrollment status.',
        },
      },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}
