import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  handleHealthGet,
  type HealthProbePrismaClient,
} from '@/modules/shared-ops/health/health-route.handler';

describe('Issue #18 / #37: GET /api/health readiness probe & deploy config', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns 200 { status: "ok", db: "connected" } with no-store headers using only bare SELECT 1', async () => {
    const queryRaw = vi.fn(async () => [{ ok: 1 }]);
    const prisma: HealthProbePrismaClient = {
      $queryRaw: queryRaw as HealthProbePrismaClient['$queryRaw'],
    };

    const res = await handleHealthGet({ prisma });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store, max-age=0');
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ status: 'ok', db: 'connected' });

    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [templateStrings, ...params] = queryRaw.mock.calls[0] as unknown as [
      TemplateStringsArray,
      ...unknown[],
    ];
    const sqlText = templateStrings.join('?').trim();
    expect(sqlText).toBe('SELECT 1 AS ok');
    expect(params).toHaveLength(0);
  });

  it('returns 503 { status: "degraded", db: "unavailable" } and redacts credentials, stacks, and tenant IDs from response and logs', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const consoleWarnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => {});
    const consoleLogSpy = vi
      .spyOn(console, 'log')
      .mockImplementation(() => {});

    const secretPassword = 'SUPA_SECRET_PASSWORD_9911';
    const secretHost = 'db.secret-tenant-host.supabase.co';
    const tenantUuid = '00000000-0000-4000-8000-000000000001';
    const sensitiveError = new Error(
      `FATAL: password authentication failed for postgresql://erp_app_user:${secretPassword}@${secretHost}:6543/postgres org=${tenantUuid}`,
    );
    sensitiveError.stack = `Error: ${secretPassword}\n    at Object.<anonymous> (/app/src/infrastructure/db/prisma.ts:1:1)`;

    const prisma: HealthProbePrismaClient = {
      $queryRaw: vi.fn(async () => {
        throw sensitiveError;
      }) as HealthProbePrismaClient['$queryRaw'],
    };

    const res = await handleHealthGet({ prisma });
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store, max-age=0');

    const rawBody = await res.text();
    expect(JSON.parse(rawBody)).toEqual({
      status: 'degraded',
      db: 'unavailable',
    });

    for (const leakedToken of [
      secretPassword,
      secretHost,
      tenantUuid,
      'postgresql://',
      'erp_app_user',
      'prisma.ts',
    ]) {
      expect(rawBody).not.toContain(leakedToken);
    }

    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();
    expect(consoleLogSpy).not.toHaveBeenCalled();
  });

  it('returns 503 when runtime Prisma initialization throws PrismaRuntimeConfigError or SELECT 1 returns unexpected rows', async () => {
    const configRes = await handleHealthGet({
      loadPrisma: async () => {
        throw Object.assign(
          new Error(
            'DATABASE_URL is required for runtime Prisma client initialization.',
          ),
          {
            name: 'PrismaRuntimeConfigError',
            code: 'PRISMA_RUNTIME_CONFIG_ERROR',
          },
        );
      },
    });
    expect(configRes.status).toBe(503);
    expect(await configRes.json()).toEqual({
      status: 'degraded',
      db: 'unavailable',
    });

    const emptyRowRes = await handleHealthGet({
      prisma: {
        $queryRaw: vi.fn(async () => []) as HealthProbePrismaClient['$queryRaw'],
      },
    });
    expect(emptyRowRes.status).toBe(503);
    expect(await emptyRowRes.json()).toEqual({
      status: 'degraded',
      db: 'unavailable',
    });
  });

  it('ships valid vercel.json with camera=(self) Permissions-Policy and complete .env.example', async () => {
    const repoRoot = path.resolve(process.cwd());
    const vercelRaw = await fs.readFile(path.join(repoRoot, 'vercel.json'), 'utf8');
    const vercelConfig = JSON.parse(vercelRaw) as {
      framework?: string;
      headers?: Array<{
        source?: string;
        headers?: Array<{ key?: string; value?: string }>;
      }>;
    };

    expect(vercelConfig.framework).toBe('nextjs');
    const globalRule = vercelConfig.headers?.find((h) => h.source === '/(.*)');
    expect(globalRule).toBeDefined();

    const headerMap = new Map(
      (globalRule?.headers ?? []).map((h) => [h.key ?? '', h.value ?? '']),
    );
    expect(headerMap.get('Permissions-Policy')).toContain('camera=(self)');
    expect(headerMap.get('Strict-Transport-Security')).toContain('max-age=');
    expect(headerMap.get('X-Content-Type-Options')).toBe('nosniff');
    expect(headerMap.get('X-Frame-Options')).toBe('DENY');

    const envExample = await fs.readFile(
      path.join(repoRoot, '.env.example'),
      'utf8',
    );
    for (const requiredKey of [
      'DATABASE_URL=',
      'DIRECT_URL=',
      'NEXT_PUBLIC_SUPABASE_URL=',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY=',
      'R2_ACCOUNT_ID=',
      'R2_ACCESS_KEY_ID=',
      'R2_SECRET_ACCESS_KEY=',
      'R2_PUBLIC_MEDIA_BUCKET=',
      'R2_PRIVATE_EVIDENCE_BUCKET=',
      'R2_PUBLIC_MEDIA_BASE_URL=',
    ]) {
      expect(envExample).toContain(requiredKey);
    }
    expect(envExample).toContain(':6543/');
    expect(envExample).toContain('pgbouncer=true');
    expect(envExample).toContain(':5432/');
  });
});
