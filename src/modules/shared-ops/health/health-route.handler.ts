const HEALTH_RESPONSE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, max-age=0',
} as const;

export interface HealthProbePrismaClient {
  $queryRaw<T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T>;
}

export interface HealthRouteHandlerDeps {
  readonly prisma?: HealthProbePrismaClient;
  readonly loadPrisma?: () => Promise<HealthProbePrismaClient>;
}

async function defaultLoadPrisma(): Promise<HealthProbePrismaClient> {
  const mod = await import('@/infrastructure/db/prisma');
  return mod.prisma;
}

function buildHealthResponse(
  status: number,
  payload: { readonly status: 'ok'; readonly db: 'connected' } | { readonly status: 'degraded'; readonly db: 'unavailable' },
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: HEALTH_RESPONSE_HEADERS,
  });
}

/**
 * Safe readiness probe for Vercel / uptime monitors.
 * Executes a bare `SELECT 1 AS ok` against the runtime Supavisor `erp_app_user`
 * connection without touching any tenant table, calling `set_config`, or
 * disclosing credentials, stack traces, or tenant identifiers on failure.
 */
export async function handleHealthGet(
  deps: HealthRouteHandlerDeps = {},
): Promise<Response> {
  try {
    const client =
      deps.prisma ?? (await (deps.loadPrisma ?? defaultLoadPrisma)());

    const rows = await client.$queryRaw<
      Array<{ ok: number | bigint | string }>
    >`SELECT 1 AS ok`;

    if (Array.isArray(rows) && rows.length > 0 && Number(rows[0]?.ok) === 1) {
      return buildHealthResponse(200, { status: 'ok', db: 'connected' });
    }
  } catch {
    // Fail closed with zero credential, stack, or tenant identifier leakage.
  }

  return buildHealthResponse(503, { status: 'degraded', db: 'unavailable' });
}
