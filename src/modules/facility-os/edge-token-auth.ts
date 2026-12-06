import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { UserRole, type PrismaClient } from '@prisma/client';
import {
  TenantContextError,
  type TenantExecutionContext,
  withAuthBootstrapTransaction,
} from '@/infrastructure/db/tenant-transaction';
import { AuthError } from '@/modules/shared-ops/auth/auth.contracts';

export const EDGE_TOKEN_PREFIX = 'fos_edge_' as const;

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

export type EdgeTokenErrorCode =
  | 'EDGE_TOKEN_MISSING'
  | 'EDGE_TOKEN_INVALID'
  | 'EDGE_TOKEN_EXPIRED'
  | 'EDGE_TOKEN_REVOKED'
  | 'EDGE_TOKEN_MEMBERSHIP_INACTIVE';

export type EdgeTokenErrorStatus = 401 | 403;

const EDGE_TOKEN_STATUS_BY_CODE: Readonly<
  Record<EdgeTokenErrorCode, EdgeTokenErrorStatus>
> = {
  EDGE_TOKEN_MISSING: 401,
  EDGE_TOKEN_INVALID: 401,
  EDGE_TOKEN_EXPIRED: 401,
  EDGE_TOKEN_REVOKED: 401,
  EDGE_TOKEN_MEMBERSHIP_INACTIVE: 403,
};

/**
 * Typed fail-closed error for FacilityEdgeToken authentication failures.
 */
export class EdgeTokenAuthError extends Error {
  public readonly code: EdgeTokenErrorCode;
  public readonly status: EdgeTokenErrorStatus;

  public constructor(code: EdgeTokenErrorCode, message: string) {
    super(message);
    this.name = 'EdgeTokenAuthError';
    this.code = code;
    this.status = EDGE_TOKEN_STATUS_BY_CODE[code];
  }
}

export interface EdgeTokenRecord {
  readonly tokenId: string;
  readonly organizationId: string;
  readonly siteLocationId: string;
  readonly serviceUserId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date | null;
  readonly revokedAt: Date | null;
}

export interface EdgeTokenLookupRepository {
  findTokenByHash(tokenHash: string): Promise<EdgeTokenRecord | null>;
  verifyActiveEdgeMembership(input: {
    readonly organizationId: string;
    readonly serviceUserId: string;
  }): Promise<{ readonly isActive: boolean; readonly role: UserRole | null }>;
}

export interface AuthenticatedEdgeContext {
  readonly tokenId: string;
  readonly organizationId: string;
  readonly siteLocationId: string;
  readonly serviceUserId: string;
  readonly role: 'EDGE_GATEWAY';
  readonly tenantContext: TenantExecutionContext;
}

export interface AuthenticateEdgeTokenDeps {
  readonly repository?: EdgeTokenLookupRepository;
  readonly clock?: () => Date;
}

/**
 * Computes lowercase SHA-256 hex digest of a raw edge bearer token.
 */
export function hashEdgeToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export type EdgeTokenStatus = 'ACTIVE' | 'REVOKED' | 'EXPIRED';

/**
 * Derives a non-secret display fingerprint (`fp_<12-hex>`) from a persisted SHA-256 tokenHash.
 * Never exposes any prefix of `tokenHash` or `rawToken`.
 */
export function deriveEdgeTokenFingerprint(tokenHash: string): string {
  const digest = createHash('sha256')
    .update(`facility-edge-fp:${tokenHash.toLowerCase()}`, 'utf8')
    .digest('hex');
  return `fp_${digest.slice(0, 12)}`;
}

/**
 * Computes lifecycle status of a FacilityEdgeToken at `now`.
 */
export function computeEdgeTokenStatus(
  record: { readonly revokedAt: Date | null; readonly expiresAt: Date | null },
  now: Date = new Date(),
): EdgeTokenStatus {
  if (record.revokedAt !== null) {
    return 'REVOKED';
  }
  if (record.expiresAt !== null && record.expiresAt.getTime() <= now.getTime()) {
    return 'EXPIRED';
  }
  return 'ACTIVE';
}

/**
 * Constant-time comparison for two 64-character lowercase SHA-256 hex digests.
 */
export function timingSafeEqualHexHash(aHex: string, bHex: string): boolean {
  if (typeof aHex !== 'string' || typeof bHex !== 'string') {
    return false;
  }
  const normA = aHex.toLowerCase();
  const normB = bHex.toLowerCase();
  if (!SHA256_HEX_REGEX.test(normA) || !SHA256_HEX_REGEX.test(normB)) {
    return false;
  }
  const bufA = Buffer.from(normA, 'hex');
  const bufB = Buffer.from(normB, 'hex');
  if (bufA.length !== 32 || bufB.length !== 32) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Generates a high-entropy FacilityEdgeToken plaintext secret (returned once)
 * paired with its SHA-256 hex digest for persistence.
 */
export function generateEdgeToken(): {
  readonly rawToken: string;
  readonly tokenHash: string;
} {
  const rawToken = `${EDGE_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`;
  return {
    rawToken,
    tokenHash: hashEdgeToken(rawToken),
  };
}

/**
 * Verifies that the target request path resides strictly under `/api/edge/*`
 * without path-traversal or backslash bypasses.
 */
export function isAllowedEdgeGatewayPath(requestUrl: string): boolean {
  if (typeof requestUrl !== 'string' || requestUrl.trim().length === 0) {
    return false;
  }
  if (requestUrl.includes('\\')) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(requestUrl, 'https://edge.invalid');
  } catch {
    return false;
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return false;
  }
  if (
    decodedPath.includes('\\') ||
    decodedPath.split('/').some((segment) => segment === '..' || segment === '.')
  ) {
    return false;
  }
  return (
    parsed.pathname === '/api/edge' || parsed.pathname.startsWith('/api/edge/')
  );
}

/**
 * Fails closed with HTTP 403 EDGE_GATEWAY_ROUTE_FORBIDDEN for any route outside `/api/edge/*`.
 */
export function assertEdgeGatewayRouteAllowed(requestUrl: string): void {
  if (!isAllowedEdgeGatewayPath(requestUrl)) {
    throw new AuthError(
      'EDGE_GATEWAY_ROUTE_FORBIDDEN',
      'EDGE_GATEWAY tokens are strictly permitted on /api/edge/* routes only.',
    );
  }
}

export function extractBearerToken(request: Request): string {
  const authHeader = request.headers.get('authorization');
  if (!authHeader || authHeader.trim().length === 0) {
    throw new EdgeTokenAuthError(
      'EDGE_TOKEN_MISSING',
      'Authorization Bearer token is required.',
    );
  }
  const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(authHeader);
  if (!match || !match[1]) {
    throw new EdgeTokenAuthError(
      'EDGE_TOKEN_INVALID',
      'Authorization header must use Bearer token format.',
    );
  }
  return match[1];
}

async function resolveRuntimePrisma(
  explicitPrisma?: PrismaClient,
): Promise<PrismaClient> {
  if (explicitPrisma) {
    return explicitPrisma;
  }
  const mod = await import('@/infrastructure/db/prisma');
  return mod.prisma;
}

/**
 * Production EdgeTokenLookupRepository backed by SECURITY DEFINER
 * `"facility"."resolve_edge_token_by_hash"` and `withAuthBootstrapTransaction`.
 */
export function createPrismaEdgeTokenLookupRepository(options?: {
  readonly prisma?: PrismaClient;
}): EdgeTokenLookupRepository {
  const explicitPrisma = options?.prisma;

  return {
    async findTokenByHash(tokenHash: string): Promise<EdgeTokenRecord | null> {
      const normalized = tokenHash.toLowerCase();
      if (!SHA256_HEX_REGEX.test(normalized)) {
        return null;
      }
      const prismaClient = await resolveRuntimePrisma(explicitPrisma);
      const rows = await prismaClient.$queryRaw<
        Array<{
          tokenId: string;
          organizationId: string;
          siteLocationId: string;
          serviceUserId: string;
          tokenHash: string;
          expiresAt: Date | null;
          revokedAt: Date | null;
        }>
      >`
        SELECT
          "tokenId"::text AS "tokenId",
          "organizationId"::text AS "organizationId",
          "siteLocationId"::text AS "siteLocationId",
          "serviceUserId"::text AS "serviceUserId",
          "tokenHash",
          "expiresAt",
          "revokedAt"
        FROM "facility"."resolve_edge_token_by_hash"(${normalized})
      `;
      const row = rows[0];
      if (!row) {
        return null;
      }
      return {
        tokenId: row.tokenId.toLowerCase(),
        organizationId: row.organizationId.toLowerCase(),
        siteLocationId: row.siteLocationId.toLowerCase(),
        serviceUserId: row.serviceUserId.toLowerCase(),
        tokenHash: row.tokenHash.toLowerCase(),
        expiresAt: row.expiresAt,
        revokedAt: row.revokedAt,
      };
    },

    async verifyActiveEdgeMembership(input: {
      readonly organizationId: string;
      readonly serviceUserId: string;
    }): Promise<{ readonly isActive: boolean; readonly role: UserRole | null }> {
      const prismaClient = await resolveRuntimePrisma(explicitPrisma);
      const normalizedOrgId = input.organizationId.toLowerCase();
      const normalizedUserId = input.serviceUserId.toLowerCase();

      try {
        return await withAuthBootstrapTransaction(
          prismaClient,
          normalizedUserId,
          async (tx) => {
            const user = await tx.user.findUnique({
              where: { id: normalizedUserId },
              select: { isActive: true },
            });
            if (!user || !user.isActive) {
              return { isActive: false, role: null };
            }
            const membership = await tx.organizationMembership.findFirst({
              where: {
                organizationId: normalizedOrgId,
                userId: normalizedUserId,
                isActive: true,
                organization: {
                  isActive: true,
                },
              },
              select: {
                role: true,
              },
            });
            if (!membership) {
              return { isActive: false, role: null };
            }
            return {
              isActive: true,
              role: membership.role,
            };
          },
        );
      } catch (error) {
        if (
          error instanceof TenantContextError &&
          error.code === 'TENANT_CONTEXT_UNAUTHORIZED'
        ) {
          return { isActive: false, role: null };
        }
        throw error;
      }
    },
  };
}

/**
 * Authenticates an incoming `/api/edge/*` request using a SHA-256 hashed `FacilityEdgeToken`,
 * enforcing route containment (`/api/edge/*`), constant-time digest verification,
 * revocation/expiration checks, and live `OrganizationMembership` (`role = 'EDGE_GATEWAY'`)
 * verification via `withAuthBootstrapTransaction`.
 */
export async function authenticateEdgeTokenRequest(
  request: Request,
  deps: AuthenticateEdgeTokenDeps = {},
): Promise<AuthenticatedEdgeContext> {
  assertEdgeGatewayRouteAllowed(request.url);

  const rawToken = extractBearerToken(request);
  const computedHash = hashEdgeToken(rawToken);
  const repository =
    deps.repository ?? createPrismaEdgeTokenLookupRepository();

  const tokenRecord = await repository.findTokenByHash(computedHash);
  if (
    !tokenRecord ||
    !timingSafeEqualHexHash(computedHash, tokenRecord.tokenHash)
  ) {
    throw new EdgeTokenAuthError(
      'EDGE_TOKEN_INVALID',
      'Invalid or unrecognized edge gateway token.',
    );
  }

  if (tokenRecord.revokedAt !== null) {
    throw new EdgeTokenAuthError(
      'EDGE_TOKEN_REVOKED',
      'Edge gateway token has been revoked.',
    );
  }

  const now = (deps.clock ?? (() => new Date()))();
  if (
    tokenRecord.expiresAt !== null &&
    tokenRecord.expiresAt.getTime() <= now.getTime()
  ) {
    throw new EdgeTokenAuthError(
      'EDGE_TOKEN_EXPIRED',
      'Edge gateway token has expired.',
    );
  }

  const membership = await repository.verifyActiveEdgeMembership({
    organizationId: tokenRecord.organizationId,
    serviceUserId: tokenRecord.serviceUserId,
  });

  if (!membership.isActive || membership.role !== UserRole.EDGE_GATEWAY) {
    throw new EdgeTokenAuthError(
      'EDGE_TOKEN_MEMBERSHIP_INACTIVE',
      'Edge gateway service membership is inactive, revoked, or lacks EDGE_GATEWAY role.',
    );
  }

  const organizationId = tokenRecord.organizationId.toLowerCase();
  const serviceUserId = tokenRecord.serviceUserId.toLowerCase();

  return {
    tokenId: tokenRecord.tokenId.toLowerCase(),
    organizationId,
    siteLocationId: tokenRecord.siteLocationId.toLowerCase(),
    serviceUserId,
    role: 'EDGE_GATEWAY',
    tenantContext: {
      organizationId,
      userId: serviceUserId,
      role: UserRole.EDGE_GATEWAY,
    },
  };
}
