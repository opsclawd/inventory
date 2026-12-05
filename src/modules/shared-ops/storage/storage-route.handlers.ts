import { randomUUID } from 'node:crypto';
import {
  OrganizationType,
  type Prisma,
  type PrismaClient,
  UserRole,
} from '@prisma/client';
import {
  type IStoragePort,
  StorageError,
  type StorageUploadDomain,
} from '@/core/ports/storage.port';
import {
  withTenantTransaction,
} from '@/infrastructure/db/tenant-transaction';
import {
  assertCapability,
  AuthError,
  type AuthSessionContext,
  type CapabilityInput,
  resolveAuthSessionContext,
  toTenantExecutionContext,
  translateTenantContextError,
} from '@/modules/shared-ops/auth';
import { isValidUuid } from '@/modules/shared-ops/auth/auth.contracts';
import { createStorageService } from './index';
import {
  assertValidPrivateEvidenceKey,
  isStorageUploadDomain,
  parseScopedStorageKey,
  validatePresignedUrlTtl,
} from './storage.service';

const SECURITY_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
} as const;

const MAX_LOT_MACRO_PHOTOS = 10 as const;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;

export interface StorageRouteDeps {
  readonly resolveSession?: (options?: {
    isMutationContext?: boolean;
  }) => Promise<AuthSessionContext>;
  readonly storage?: IStoragePort;
  readonly prisma?: PrismaClient;
  readonly idGenerator?: () => string;
  readonly clock?: { now(): Date };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...SECURITY_HEADERS,
    },
  });
}

function jsonErrorResponse(
  status: number,
  code: string,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): Response {
  return jsonResponse(status, {
    error: {
      code,
      message,
      ...(details ? { details } : {}),
    },
  });
}

function handleErrorResponse(error: unknown): Response {
  if (error instanceof AuthError) {
    return jsonErrorResponse(error.status, error.code, error.message);
  }
  if (error instanceof StorageError) {
    return jsonErrorResponse(
      error.status,
      error.code,
      error.message,
      error.details,
    );
  }
  return jsonErrorResponse(
    500,
    'INTERNAL_SERVER_ERROR',
    'Unexpected error processing storage presign request.',
  );
}

function assertSameOriginIfBrowserRequest(request: Request): void {
  const originHeader = request.headers.get('origin');
  if (originHeader === null) {
    return;
  }
  let requestUrl: URL;
  try {
    requestUrl = new URL(request.url);
  } catch {
    throw new AuthError('CAPABILITY_FORBIDDEN', 'Invalid request URL origin.');
  }
  const forwardedHost = request.headers.get('x-forwarded-host');
  const hostHeader = forwardedHost ?? request.headers.get('host');
  const protoHeader =
    request.headers.get('x-forwarded-proto') ??
    requestUrl.protocol.replace(/:$/, '');
  const expectedOrigin = hostHeader
    ? `${protoHeader}://${hostHeader}`
    : requestUrl.origin;

  if (originHeader !== expectedOrigin && originHeader !== requestUrl.origin) {
    throw new AuthError(
      'CAPABILITY_FORBIDDEN',
      'Cross-origin mutation request rejected.',
    );
  }
}

function extractClientIpAddress(request: Request): string | null {
  const forwarded = request.headers.get('x-forwarded-for');
  if (!forwarded) {
    return null;
  }
  const first = forwarded.split(',')[0]?.trim();
  return first && first.length > 0 ? first.slice(0, 128) : null;
}

function assertAnyCapability(
  session: AuthSessionContext,
  capabilities: readonly CapabilityInput[],
): void {
  let lastError: AuthError | null = null;
  for (const capability of capabilities) {
    try {
      assertCapability(session, capability);
      return;
    } catch (error) {
      if (error instanceof AuthError) {
        if (error.code === 'EDGE_GATEWAY_ROUTE_FORBIDDEN') {
          throw error;
        }
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  if (lastError) {
    throw lastError;
  }
  throw new AuthError('CAPABILITY_FORBIDDEN', 'Missing required capability.');
}

function assertUploadDomainCapability(
  session: AuthSessionContext,
  domain: StorageUploadDomain,
): void {
  switch (domain) {
    case 'coa':
    case 'pcp':
      assertCapability(session, 'FR-CAN-04:create');
      return;
    case 'lot-photos':
      assertAnyCapability(session, [
        'FR-CAN-01:update',
        'FR-CAN-04:update',
        'FR-CAN-01:create',
      ]);
      return;
    case 'destruction':
      assertCapability(session, 'FR-CAN-03:execute');
      return;
    case 'expenses':
      assertAnyCapability(session, [
        'FR-EXP-01:create',
        'FR-EXP-01:create-port-fees',
        'FR-EXP-01:create-nursery-supplies',
      ]);
      return;
  }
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

async function assertCannabisLotExistsInOrg(
  tx: Prisma.TransactionClient,
  organizationId: string,
  lotId: string,
): Promise<{ readonly id: string; readonly macroPhotoUrls: string[] }> {
  const lot = await tx.cannabisLot.findFirst({
    where: {
      organizationId,
      id: lotId,
    },
    select: {
      id: true,
      macroPhotoUrls: true,
    },
  });
  if (!lot) {
    throw new StorageError(
      'STORAGE_KEY_FORBIDDEN',
      'Target cannabis lot was not found in the active organization.',
    );
  }
  return lot;
}

function hasValidAuditSha256(nextState: unknown): boolean {
  if (!nextState || typeof nextState !== 'object' || Array.isArray(nextState)) {
    return false;
  }
  const sha = (nextState as { readonly sha256Hash?: unknown }).sha256Hash;
  return typeof sha === 'string' && SHA256_HEX_REGEX.test(sha);
}

async function findConfirmedPrivateEvidenceAudit(
  tx: Prisma.TransactionClient,
  organizationId: string,
  storageKey: string,
): Promise<{ readonly actorUserId: string; readonly nextState: unknown } | null> {
  const audit = await tx.auditLog.findFirst({
    where: {
      organizationId,
      entityType: 'PRIVATE_EVIDENCE',
      entityId: storageKey,
      action: 'PRIVATE_EVIDENCE_UPLOADED',
    },
    select: {
      actorUserId: true,
      nextState: true,
    },
    orderBy: {
      createdAt: 'desc',
    },
  });
  if (!audit || !hasValidAuditSha256(audit.nextState)) {
    return null;
  }
  return audit;
}

async function authorizeExpenseKeyDownload(
  tx: Prisma.TransactionClient,
  session: AuthSessionContext,
  resolvedKey: string,
): Promise<void> {
  assertAnyCapability(session, [
    'FR-EXP-01:read',
    'FR-EXP-01:create',
    'FR-EXP-01:create-port-fees',
    'FR-EXP-01:create-nursery-supplies',
    'FR-EXP-02:read-own-piece-rate',
  ]);

  const expense = await tx.expense.findFirst({
    where: {
      organizationId: session.activeOrganizationId,
      receiptStorageKey: resolvedKey,
    },
    select: {
      id: true,
      loggedByUserId: true,
      custodyHolderUserId: true,
      recipientUserId: true,
    },
  });

  if (expense) {
    if (
      session.role === UserRole.ARCHITECT_CFO ||
      expense.loggedByUserId === session.userId ||
      expense.custodyHolderUserId === session.userId ||
      expense.recipientUserId === session.userId
    ) {
      return;
    }
    throw new AuthError(
      'CAPABILITY_FORBIDDEN',
      'Operators may only download receipts for their own expense records.',
    );
  }

  const confirmedAudit = await findConfirmedPrivateEvidenceAudit(
    tx,
    session.activeOrganizationId,
    resolvedKey,
  );
  if (!confirmedAudit) {
    throw new StorageError(
      'STORAGE_KEY_FORBIDDEN',
      'Private evidence object has not been confirmed or linked.',
    );
  }

  if (
    session.role !== UserRole.ARCHITECT_CFO &&
    confirmedAudit.actorUserId !== session.userId
  ) {
    throw new AuthError(
      'CAPABILITY_FORBIDDEN',
      'Operators may only download their own unattached draft receipts.',
    );
  }
}

async function authorizeCoaOrPcpDownload(
  tx: Prisma.TransactionClient,
  session: AuthSessionContext,
  resolvedKey: string,
): Promise<void> {
  assertCapability(session, 'FR-CAN-04:read');

  const [confirmedAudit, coaRecord, lotRecord] = await Promise.all([
    findConfirmedPrivateEvidenceAudit(
      tx,
      session.activeOrganizationId,
      resolvedKey,
    ),
    tx.labCoaRecord.findFirst({
      where: {
        organizationId: session.activeOrganizationId,
        coaStorageKey: resolvedKey,
      },
      select: { id: true },
    }),
    tx.cannabisLot.findFirst({
      where: {
        organizationId: session.activeOrganizationId,
        OR: [
          { labCoaStorageKey: resolvedKey },
          { pcpDocumentStorageKey: resolvedKey },
        ],
      },
      select: { id: true },
    }),
  ]);

  if (!confirmedAudit && !coaRecord && !lotRecord) {
    throw new StorageError(
      'STORAGE_KEY_FORBIDDEN',
      'Private evidence object has not been confirmed or linked.',
    );
  }
}

async function authorizeDestructionDownload(
  tx: Prisma.TransactionClient,
  session: AuthSessionContext,
  resolvedKey: string,
): Promise<void> {
  assertAnyCapability(session, ['FR-CAN-03:execute', 'FR-CAN-03:witness']);

  const [confirmedAudit, destructionLog] = await Promise.all([
    findConfirmedPrivateEvidenceAudit(
      tx,
      session.activeOrganizationId,
      resolvedKey,
    ),
    tx.cannabisDestructionLog.findFirst({
      where: {
        organizationId: session.activeOrganizationId,
        evidencePhotoStorageKey: resolvedKey,
      },
      select: { id: true },
    }),
  ]);

  if (!confirmedAudit && !destructionLog) {
    throw new StorageError(
      'STORAGE_KEY_FORBIDDEN',
      'Private evidence object has not been confirmed or linked.',
    );
  }
}

async function authorizeLegacyEvidenceDownload(
  tx: Prisma.TransactionClient,
  session: AuthSessionContext,
  resolvedKey: string,
): Promise<void> {
  const organizationId = session.activeOrganizationId;

  const custodyTransfer = await tx.cashCustodyTransfer.findFirst({
    where: {
      organizationId,
      depositSlipStorageKey: resolvedKey,
    },
    select: { id: true },
  });
  if (custodyTransfer) {
    if (session.role !== UserRole.ARCHITECT_CFO) {
      throw new AuthError(
        'CAPABILITY_FORBIDDEN',
        'Cash custody deposit slips are restricted to ARCHITECT_CFO.',
      );
    }
    assertCapability(
      session,
      session.activeOrganizationType === OrganizationType.SALVAGE_AND_EXPORT
        ? 'FR-EXP-02:read'
        : 'FR-EXP-01:read',
    );
    return;
  }

  const expense = await tx.expense.findFirst({
    where: {
      organizationId,
      receiptStorageKey: resolvedKey,
    },
    select: { id: true },
  });
  if (expense) {
    await authorizeExpenseKeyDownload(tx, session, resolvedKey);
    return;
  }

  const [coaRecord, lotRecord] = await Promise.all([
    tx.labCoaRecord.findFirst({
      where: { organizationId, coaStorageKey: resolvedKey },
      select: { id: true },
    }),
    tx.cannabisLot.findFirst({
      where: {
        organizationId,
        OR: [
          { labCoaStorageKey: resolvedKey },
          { pcpDocumentStorageKey: resolvedKey },
        ],
      },
      select: { id: true },
    }),
  ]);
  if (coaRecord || lotRecord) {
    assertCapability(session, 'FR-CAN-04:read');
    return;
  }

  const destructionLog = await tx.cannabisDestructionLog.findFirst({
    where: { organizationId, evidencePhotoStorageKey: resolvedKey },
    select: { id: true },
  });
  if (destructionLog) {
    assertAnyCapability(session, ['FR-CAN-03:execute', 'FR-CAN-03:witness']);
    return;
  }

  const confirmedAudit = await findConfirmedPrivateEvidenceAudit(
    tx,
    organizationId,
    resolvedKey,
  );
  if (confirmedAudit) {
    if (
      session.role !== UserRole.ARCHITECT_CFO &&
      confirmedAudit.actorUserId !== session.userId
    ) {
      throw new AuthError(
        'CAPABILITY_FORBIDDEN',
        'Operators may only download their own unattached private evidence drafts.',
      );
    }
    return;
  }

  throw new StorageError(
    'STORAGE_KEY_FORBIDDEN',
    'Private evidence object has not been confirmed or linked.',
  );
}

/**
 * `POST /api/storage/presign-upload`
 *
 * Actions:
 * - `presign` (default): enforces domain RBAC, tenant ownership, MIME allowlist, and size caps,
 *   returning a short-lived SigV4 presigned `PUT` URL locked to `Content-Type` and `Content-Length`.
 * - `confirm`: verifies uploaded object metadata via `HeadObject`, computes and verifies server-side
 *   SHA-256 from R2 object bytes (for private evidence), records `PRIVATE_EVIDENCE_UPLOADED`, and
 *   attaches validated `publicUrl` to `CannabisLot.macroPhotoUrls` for `lot-photos`.
 */
export async function handleStoragePresignUploadPost(
  request: Request,
  deps?: StorageRouteDeps,
): Promise<Response> {
  try {
    assertSameOriginIfBrowserRequest(request);
    const resolveSession = deps?.resolveSession ?? resolveAuthSessionContext;
    const session = await resolveSession({ isMutationContext: true });

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      throw new StorageError(
        'STORAGE_INVALID_INPUT',
        'Request body must be valid JSON.',
      );
    }

    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new StorageError(
        'STORAGE_INVALID_INPUT',
        'Request body must be a JSON object.',
      );
    }

    const body = rawBody as Record<string, unknown>;
    const rawAction = body.action ?? 'presign';
    if (rawAction !== 'presign' && rawAction !== 'confirm') {
      throw new StorageError(
        'STORAGE_INVALID_INPUT',
        'action must be "presign" or "confirm".',
      );
    }

    if (!isStorageUploadDomain(body.domain)) {
      throw new StorageError(
        'STORAGE_INVALID_INPUT',
        'domain must be one of: coa, pcp, lot-photos, destruction, expenses.',
      );
    }
    const domain = body.domain;

    if (typeof body.entityId !== 'string' || !isValidUuid(body.entityId)) {
      throw new StorageError(
        'STORAGE_INVALID_INPUT',
        'entityId must be a valid UUID.',
      );
    }
    const entityId = body.entityId.toLowerCase();

    assertUploadDomainCapability(session, domain);

    const prismaClient = await resolveRuntimePrisma(deps?.prisma);
    const ctx = toTenantExecutionContext(session);

    if (domain !== 'expenses') {
      try {
        await withTenantTransaction(prismaClient, ctx, async (tx) => {
          await assertCannabisLotExistsInOrg(
            tx,
            session.activeOrganizationId,
            entityId,
          );
        });
      } catch (error) {
        translateTenantContextError(error);
      }
    }

    const storage = deps?.storage ?? createStorageService();
    const auditContext = {
      ipAddress: extractClientIpAddress(request),
    };

    if (rawAction === 'presign') {
      const result = await storage.createPresignedUploadUrl({
        actor: session,
        organizationId: session.activeOrganizationId,
        domain,
        entityId,
        contentType: body.contentType as string,
        contentLength: body.contentLength as number,
        ttlSeconds:
          body.ttlSeconds === undefined
            ? undefined
            : (body.ttlSeconds as number),
        auditContext,
      });

      return jsonResponse(200, result);
    }

    if (typeof body.storageKey !== 'string' || body.storageKey.length === 0) {
      throw new StorageError(
        'STORAGE_INVALID_INPUT',
        'storageKey is required for action="confirm".',
      );
    }

    const declaredSha256Hash =
      body.declaredSha256Hash !== undefined
        ? (body.declaredSha256Hash as string)
        : body.sha256Hash !== undefined
          ? (body.sha256Hash as string)
          : undefined;

    const confirmed = await storage.confirmPresignedUpload({
      actor: session,
      organizationId: session.activeOrganizationId,
      domain,
      entityId,
      storageKey: body.storageKey,
      declaredSha256Hash,
      auditContext,
    });

    if (domain === 'lot-photos' && confirmed.publicUrl) {
      const idGenerator = deps?.idGenerator ?? (() => randomUUID());
      const now = deps?.clock?.now() ?? new Date();
      const publicUrl = confirmed.publicUrl;

      try {
        await withTenantTransaction(prismaClient, ctx, async (tx) => {
          const lot = await assertCannabisLotExistsInOrg(
            tx,
            session.activeOrganizationId,
            entityId,
          );
          const alreadyAttached = lot.macroPhotoUrls.includes(publicUrl);
          if (
            !alreadyAttached &&
            lot.macroPhotoUrls.length >= MAX_LOT_MACRO_PHOTOS
          ) {
            throw new StorageError(
              'STORAGE_INVALID_INPUT',
              `Cannabis lot already has the maximum of ${MAX_LOT_MACRO_PHOTOS} macro photos.`,
            );
          }

          const nextUrls = alreadyAttached
            ? lot.macroPhotoUrls
            : [...lot.macroPhotoUrls, publicUrl];

          if (!alreadyAttached) {
            await tx.cannabisLot.update({
              where: { id: lot.id },
              data: { macroPhotoUrls: nextUrls },
            });
          }

          await tx.auditLog.create({
            data: {
              id: idGenerator(),
              organizationId: session.activeOrganizationId,
              actorUserId: session.userId,
              entityType: 'CannabisLot',
              entityId: lot.id,
              action: 'LOT_MACRO_PHOTO_ATTACHED',
              previousState: {
                macroPhotoUrls: lot.macroPhotoUrls,
              } as Prisma.InputJsonValue,
              nextState: {
                macroPhotoUrls: nextUrls,
                storageKey: confirmed.storageKey,
                publicUrl,
              } as Prisma.InputJsonValue,
              ipAddress: auditContext.ipAddress,
              createdAt: now,
            },
          });
        });
      } catch (error) {
        translateTenantContextError(error);
      }
    }

    return jsonResponse(200, confirmed);
  } catch (error) {
    return handleErrorResponse(error);
  }
}

/**
 * `GET /api/storage/presign-download`
 *
 * Supports mutually exclusive target selectors:
 * - `?key=<storageKey>` (direct private evidence key for CoA, PCP, destruction, or draft)
 * - `?domain=expenses&entityId=<expenseId>` (entity lookup preserving redacted `SafeExpenseRow`)
 *
 * Enforces tenant isolation, per-record ownership, entity-type RBAC, and server-confirmed
 * provenance inside `withTenantTransaction` under `erp_app_user` RLS before signing.
 */
export async function handleStoragePresignDownloadGet(
  request: Request,
  deps?: StorageRouteDeps,
): Promise<Response> {
  try {
    const resolveSession = deps?.resolveSession ?? resolveAuthSessionContext;
    const session = await resolveSession({ isMutationContext: false });

    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      throw new StorageError(
        'STORAGE_INVALID_INPUT',
        'Invalid request URL.',
      );
    }

    const rawKey = url.searchParams.get('key');
    const rawDomain = url.searchParams.get('domain');
    const rawEntityId = url.searchParams.get('entityId');
    const rawTtl = url.searchParams.get('ttlSeconds');

    const hasKeySelector = rawKey !== null && rawKey.length > 0;
    const hasEntitySelector =
      (rawDomain !== null && rawDomain.length > 0) ||
      (rawEntityId !== null && rawEntityId.length > 0);

    if (hasKeySelector === hasEntitySelector) {
      throw new StorageError(
        'STORAGE_INVALID_INPUT',
        'Provide either ?key=<storageKey> or ?domain=expenses&entityId=<uuid>, but not both.',
      );
    }

    const ttlSeconds =
      rawTtl === null || rawTtl.length === 0
        ? undefined
        : validatePresignedUrlTtl(Number(rawTtl));

    const prismaClient = await resolveRuntimePrisma(deps?.prisma);
    const ctx = toTenantExecutionContext(session);

    let resolvedKey: string;

    if (hasEntitySelector) {
      if (rawDomain !== 'expenses') {
        throw new StorageError(
          'STORAGE_INVALID_INPUT',
          'Entity lookup mode only supports domain="expenses".',
        );
      }
      if (!rawEntityId || !isValidUuid(rawEntityId)) {
        throw new StorageError(
          'STORAGE_INVALID_INPUT',
          'entityId must be a valid UUID.',
        );
      }
      const expenseId = rawEntityId.toLowerCase();

      resolvedKey = await (async () => {
        try {
          return await withTenantTransaction(prismaClient, ctx, async (tx) => {
            const expense = await tx.expense.findFirst({
              where: {
                organizationId: session.activeOrganizationId,
                id: expenseId,
              },
              select: {
                receiptStorageKey: true,
              },
            });
            if (!expense || !expense.receiptStorageKey) {
              throw new StorageError(
                'STORAGE_KEY_FORBIDDEN',
                'Expense receipt was not found in the active organization.',
              );
            }
            const validated = assertValidPrivateEvidenceKey(
              expense.receiptStorageKey,
              session.activeOrganizationId,
            );
            await authorizeExpenseKeyDownload(tx, session, validated);
            return validated;
          });
        } catch (error) {
          translateTenantContextError(error);
        }
      })();
    } else {
      resolvedKey = assertValidPrivateEvidenceKey(
        rawKey,
        session.activeOrganizationId,
      );
      const parsed = parseScopedStorageKey(resolvedKey);

      try {
        await withTenantTransaction(prismaClient, ctx, async (tx) => {
          if (!parsed) {
            await authorizeLegacyEvidenceDownload(tx, session, resolvedKey);
            return;
          }
          switch (parsed.domain) {
            case 'coa':
            case 'pcp':
              await authorizeCoaOrPcpDownload(tx, session, resolvedKey);
              return;
            case 'destruction':
              await authorizeDestructionDownload(tx, session, resolvedKey);
              return;
            case 'expenses':
              await authorizeExpenseKeyDownload(tx, session, resolvedKey);
              return;
            case 'lot-photos':
              throw new StorageError(
                'STORAGE_KEY_FORBIDDEN',
                'Public lot-photos keys are not served through private presign-download.',
              );
          }
        });
      } catch (error) {
        translateTenantContextError(error);
      }
    }

    const storage = deps?.storage ?? createStorageService();
    const presignedUrl = await storage.createPrivateEvidencePresignedUrl({
      actor: session,
      organizationId: session.activeOrganizationId,
      storageKey: resolvedKey,
      ttlSeconds,
      auditContext: {
        ipAddress: extractClientIpAddress(request),
      },
    });

    return jsonResponse(200, {
      storageKey: resolvedKey,
      presignedUrl,
      expiresInSeconds: validatePresignedUrlTtl(ttlSeconds),
    });
  } catch (error) {
    return handleErrorResponse(error);
  }
}
