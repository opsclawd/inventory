import { createHash, randomUUID } from 'node:crypto';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { OrganizationType, type PrismaClient, UserRole } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import {
  MAX_IMAGE_UPLOAD_BYTES,
  MAX_PDF_UPLOAD_BYTES,
} from '@/core/ports/storage.port';
import {
  createAuthSessionContext,
} from '@/modules/shared-ops/auth/auth.contracts';
import {
  assertValidPrivateEvidenceKey,
  assertValidPublicMediaKey,
  createR2S3Client,
  handleStoragePresignDownloadGet,
  InMemoryStorageAdapter,
  type R2StorageConfig,
  R2StorageAdapter,
  type StorageAuditEventInput,
  StorageError,
  type StorageSecurityRepository,
} from '@/modules/shared-ops/storage';

const ORG_CANNABIS_ID = '22222222-2222-4222-8222-222222222222';
const ORG_SALVAGE_ID = '11111111-1111-4111-8111-111111111111';
const LOT_ID = '33333333-3333-4333-8333-333333333333';
const EXPENSE_ID = '44444444-4444-4444-8444-444444444444';
const OBJECT_UUID = '55555555-5555-4555-8555-555555555555';
const QAP_USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TECH_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CFO_USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function makeSession(params: {
  userId: string;
  organizationId: string;
  organizationType: OrganizationType;
  role: UserRole;
  aal?: 'aal1' | 'aal2';
}) {
  return createAuthSessionContext({
    userId: params.userId,
    activeOrganizationId: params.organizationId,
    activeOrganizationType: params.organizationType,
    role: params.role,
    activeMemberships: [
      {
        membershipId: randomUUID(),
        organizationId: params.organizationId,
        organizationSlug:
          params.organizationType === OrganizationType.SALVAGE_AND_EXPORT
            ? 'ORG_SALVAGE_EXPORT'
            : 'ORG_CANNABIS_NURSERY_PROC',
        organizationName: 'Test Org',
        organizationType: params.organizationType,
        role: params.role,
        isDefaultWorkspace: true,
      },
    ],
    aal: params.aal ?? 'aal2',
    mfaEnrolled: true,
  });
}

function makeOfflineSecurityRepo(): {
  repo: StorageSecurityRepository;
  audits: StorageAuditEventInput[];
} {
  const audits: StorageAuditEventInput[] = [];
  const repo: StorageSecurityRepository = {
    async verifyActiveTenantAccess() {
      return;
    },
    async recordPrivateEvidenceAudit(_ctx, event) {
      audits.push(event);
    },
  };
  return { repo, audits };
}

const TEST_R2_CONFIG: R2StorageConfig = {
  accountId: 'test-r2-account',
  accessKeyId: 'test-r2-access-key',
  secretAccessKey: 'test-r2-secret-key',
  publicMediaBucket: 'erp-public-media',
  privateEvidenceBucket: 'erp-private-evidence',
  publicMediaBaseUrl: 'https://media.example.com',
};

describe('Issue #38: Real Cloudflare R2 Signed Storage Wiring (Offline)', () => {
  it('configures R2 S3Client with region=auto and WHEN_REQUIRED checksums, omitting CRC32 params on presigned PUT URLs', async () => {
    const client = createR2S3Client(TEST_R2_CONFIG);
    const resolvedRegion = await client.config.region();
    expect(resolvedRegion).toBe('auto');
    expect(await client.config.requestChecksumCalculation()).toBe(
      'WHEN_REQUIRED',
    );
    expect(await client.config.responseChecksumValidation()).toBe(
      'WHEN_REQUIRED',
    );

    const key = `${ORG_CANNABIS_ID}/coa/${LOT_ID}/${OBJECT_UUID}`;
    const command = new PutObjectCommand({
      Bucket: TEST_R2_CONFIG.privateEvidenceBucket,
      Key: key,
      ContentType: 'application/pdf',
      ContentLength: 2048,
    });
    const signedUrl = await getSignedUrl(client, command, {
      expiresIn: 300,
      signingDate: new Date('2026-06-01T12:00:00.000Z'),
      signableHeaders: new Set(['content-type', 'content-length']),
    });
    const parsed = new URL(signedUrl);
    expect(parsed.hostname).toBe(
      'erp-private-evidence.test-r2-account.r2.cloudflarestorage.com',
    );
    expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toContain(
      'content-length',
    );
    expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toContain(
      'content-type',
    );
    expect(parsed.searchParams.has('x-amz-checksum-crc32')).toBe(false);
    expect(parsed.searchParams.has('x-amz-sdk-checksum-algorithm')).toBe(
      false,
    );
  });

  it('R2StorageAdapter createPresignedUploadUrl signs ContentType and ContentLength with WHEN_REQUIRED S3Client', async () => {
    const { repo } = makeOfflineSecurityRepo();
    const adapter = new R2StorageAdapter({
      config: TEST_R2_CONFIG,
      securityRepository: repo,
      clock: { now: () => new Date('2026-06-01T12:00:00.000Z') },
      idGenerator: () => OBJECT_UUID,
    });

    const session = makeSession({
      userId: QAP_USER_ID,
      organizationId: ORG_CANNABIS_ID,
      organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
    });

    const res = await adapter.createPresignedUploadUrl({
      actor: session,
      organizationId: ORG_CANNABIS_ID,
      domain: 'coa',
      entityId: LOT_ID,
      contentType: 'application/pdf',
      contentLength: 4096,
    });

    expect(res.storageKey).toBe(
      `${ORG_CANNABIS_ID}/coa/${LOT_ID}/${OBJECT_UUID}`,
    );
    expect(res.bucketClassification).toBe('PRIVATE_EVIDENCE');
    expect(res.requiredHeaders['Content-Type']).toBe('application/pdf');
    const url = new URL(res.uploadUrl);
    expect(url.searchParams.has('x-amz-checksum-crc32')).toBe(false);
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain(
      'content-type',
    );
  });

  it('enforces {organizationId}/{domain}/{entityId}/{uuid} key syntax and rejects traversal or cross-org prefixes', () => {
    expect(
      assertValidPrivateEvidenceKey(
        `${ORG_CANNABIS_ID}/coa/${LOT_ID}/${OBJECT_UUID}`,
        ORG_CANNABIS_ID,
      ),
    ).toBe(`${ORG_CANNABIS_ID}/coa/${LOT_ID}/${OBJECT_UUID}`);

    expect(
      assertValidPublicMediaKey(
        `${ORG_CANNABIS_ID}/lot-photos/${LOT_ID}/${OBJECT_UUID}`,
        ORG_CANNABIS_ID,
      ),
    ).toBe(`${ORG_CANNABIS_ID}/lot-photos/${LOT_ID}/${OBJECT_UUID}`);

    expect(() =>
      assertValidPrivateEvidenceKey(
        `${ORG_SALVAGE_ID}/coa/${LOT_ID}/${OBJECT_UUID}`,
        ORG_CANNABIS_ID,
      ),
    ).toThrow(StorageError);

    expect(() =>
      assertValidPrivateEvidenceKey(
        `${ORG_CANNABIS_ID}/../${ORG_SALVAGE_ID}/coa/${LOT_ID}/${OBJECT_UUID}`,
        ORG_CANNABIS_ID,
      ),
    ).toThrow(StorageError);

    expect(() =>
      assertValidPrivateEvidenceKey(
        `${ORG_CANNABIS_ID}/lot-photos/${LOT_ID}/${OBJECT_UUID}`,
        ORG_CANNABIS_ID,
      ),
    ).toThrow(StorageError);
  });

  it('rejects unsupported MIME types and oversize payloads with deterministic 400 / 413 errors', async () => {
    const { repo } = makeOfflineSecurityRepo();
    const adapter = new InMemoryStorageAdapter({
      securityRepository: repo,
      idGenerator: () => OBJECT_UUID,
    });
    const session = makeSession({
      userId: QAP_USER_ID,
      organizationId: ORG_CANNABIS_ID,
      organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
    });

    await expect(
      adapter.createPresignedUploadUrl({
        actor: session,
        organizationId: ORG_CANNABIS_ID,
        domain: 'coa',
        entityId: LOT_ID,
        contentType: 'image/svg+xml',
        contentLength: 1024,
      }),
    ).rejects.toMatchObject({ code: 'STORAGE_INVALID_INPUT', status: 400 });

    await expect(
      adapter.createPresignedUploadUrl({
        actor: session,
        organizationId: ORG_CANNABIS_ID,
        domain: 'lot-photos',
        entityId: LOT_ID,
        contentType: 'application/pdf',
        contentLength: 1024,
      }),
    ).rejects.toMatchObject({ code: 'STORAGE_INVALID_INPUT', status: 400 });

    await expect(
      adapter.createPresignedUploadUrl({
        actor: session,
        organizationId: ORG_CANNABIS_ID,
        domain: 'coa',
        entityId: LOT_ID,
        contentType: 'application/pdf',
        contentLength: MAX_PDF_UPLOAD_BYTES + 1,
      }),
    ).rejects.toMatchObject({ code: 'STORAGE_PAYLOAD_TOO_LARGE', status: 413 });

    await expect(
      adapter.createPresignedUploadUrl({
        actor: session,
        organizationId: ORG_CANNABIS_ID,
        domain: 'lot-photos',
        entityId: LOT_ID,
        contentType: 'image/jpeg',
        contentLength: MAX_IMAGE_UPLOAD_BYTES + 1,
      }),
    ).rejects.toMatchObject({ code: 'STORAGE_PAYLOAD_TOO_LARGE', status: 413 });

    await expect(
      adapter.createPresignedUploadUrl({
        actor: session,
        organizationId: ORG_CANNABIS_ID,
        domain: 'expenses',
        entityId: EXPENSE_ID,
        contentType: 'image/png',
        contentLength: 0,
      }),
    ).rejects.toMatchObject({ code: 'STORAGE_INVALID_INPUT', status: 400 });
  });

  it('computes authoritative SHA-256 server-side on confirm, rejects mismatched declaredSha256Hash, and records PRIVATE_EVIDENCE_UPLOADED', async () => {
    const { repo, audits } = makeOfflineSecurityRepo();
    const adapter = new InMemoryStorageAdapter({
      securityRepository: repo,
      clock: { now: () => new Date('2026-06-01T12:00:00.000Z') },
      idGenerator: () => OBJECT_UUID,
    });
    const session = makeSession({
      userId: QAP_USER_ID,
      organizationId: ORG_CANNABIS_ID,
      organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
    });

    const presigned = await adapter.createPresignedUploadUrl({
      actor: session,
      organizationId: ORG_CANNABIS_ID,
      domain: 'coa',
      entityId: LOT_ID,
      contentType: 'application/pdf',
      contentLength: 14,
    });

    const pdfBytes = new TextEncoder().encode('%PDF-1.4\nhello');
    const expectedSha = createHash('sha256').update(pdfBytes).digest('hex');
    adapter.simulatePresignedPut(
      presigned.storageKey,
      pdfBytes,
      'application/pdf',
      'PRIVATE_EVIDENCE',
    );

    // Mismatched declared hash fails closed without writing AuditLog
    await expect(
      adapter.confirmPresignedUpload({
        actor: session,
        organizationId: ORG_CANNABIS_ID,
        domain: 'coa',
        entityId: LOT_ID,
        storageKey: presigned.storageKey,
        declaredSha256Hash: '0'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'STORAGE_INVALID_INPUT', status: 400 });
    expect(audits).toHaveLength(0);

    // Omitting declaredSha256Hash still computes and records authoritative server SHA-256
    const confirmed = await adapter.confirmPresignedUpload({
      actor: session,
      organizationId: ORG_CANNABIS_ID,
      domain: 'coa',
      entityId: LOT_ID,
      storageKey: presigned.storageKey,
    });

    expect(confirmed.sha256Hash).toBe(expectedSha);
    expect(confirmed.byteLength).toBe(pdfBytes.byteLength);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.action).toBe('PRIVATE_EVIDENCE_UPLOADED');
    expect(audits[0]?.nextState.sha256Hash).toBe(expectedSha);
  });

  it('enforces per-record ownership and fail-closed unconfirmed rejection on GET /api/storage/presign-download', async () => {
    const { repo } = makeOfflineSecurityRepo();
    const adapter = new InMemoryStorageAdapter({
      securityRepository: repo,
      clock: { now: () => new Date('2026-06-01T12:00:00.000Z') },
      idGenerator: () => OBJECT_UUID,
    });

    const techSession = makeSession({
      userId: TECH_USER_ID,
      organizationId: ORG_CANNABIS_ID,
      organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      role: UserRole.NURSERY_CULTIVATION_TECH,
    });
    const cfoSession = makeSession({
      userId: CFO_USER_ID,
      organizationId: ORG_CANNABIS_ID,
      organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
      role: UserRole.ARCHITECT_CFO,
    });

    const otherUserExpenseKey = `${ORG_CANNABIS_ID}/expenses/${EXPENSE_ID}/${OBJECT_UUID}`;
    adapter.simulatePresignedPut(
      otherUserExpenseKey,
      new Uint8Array([1, 2, 3]),
      'image/jpeg',
      'PRIVATE_EVIDENCE',
    );

    const depositSlipKey = `${ORG_CANNABIS_ID}/evidence/${randomUUID()}`;
    adapter.simulatePresignedPut(
      depositSlipKey,
      new Uint8Array([4, 5, 6]),
      'application/pdf',
      'PRIVATE_EVIDENCE',
    );

    const unconfirmedCoaKey = `${ORG_CANNABIS_ID}/coa/${LOT_ID}/${randomUUID()}`;
    adapter.simulatePresignedPut(
      unconfirmedCoaKey,
      new Uint8Array([7, 8, 9]),
      'application/pdf',
      'PRIVATE_EVIDENCE',
    );

    // Minimal mock PrismaClient supporting withTenantTransaction (via $transaction)
    const mockTx = {
      $queryRaw: async () => [
        { orgId: ORG_CANNABIS_ID, userId: CFO_USER_ID, role: 'ARCHITECT_CFO' },
      ],
      expense: {
        findFirst: async ({ where }: { where: Record<string, unknown> }) => {
          if (where.id === EXPENSE_ID) {
            return {
              id: EXPENSE_ID,
              receiptStorageKey: otherUserExpenseKey,
              loggedByUserId: CFO_USER_ID,
              custodyHolderUserId: null,
              recipientUserId: null,
            };
          }
          if (where.receiptStorageKey === otherUserExpenseKey) {
            return {
              id: EXPENSE_ID,
              loggedByUserId: CFO_USER_ID,
              custodyHolderUserId: null,
              recipientUserId: null,
            };
          }
          return null;
        },
      },
      cashCustodyTransfer: {
        findFirst: async ({ where }: { where: Record<string, unknown> }) =>
          where.depositSlipStorageKey === depositSlipKey
            ? { id: randomUUID() }
            : null,
      },
      labCoaRecord: { findFirst: async () => null },
      cannabisLot: { findFirst: async () => null },
      cannabisDestructionLog: { findFirst: async () => null },
      auditLog: { findFirst: async () => null },
    };
    const mockPrisma = {
      $transaction: async <T>(fn: (tx: typeof mockTx) => Promise<T>) =>
        fn(mockTx),
    } as unknown as PrismaClient;

    // 1. Tech cannot download CFO's expense via ?domain=expenses&entityId=...
    const techExpenseRes = await handleStoragePresignDownloadGet(
      new Request(
        `https://erp.example.com/api/storage/presign-download?domain=expenses&entityId=${EXPENSE_ID}`,
      ),
      {
        resolveSession: async () => techSession,
        storage: adapter,
        prisma: mockPrisma,
      },
    );
    expect(techExpenseRes.status).toBe(403);

    // 2. CFO CAN download CFO's expense via ?domain=expenses&entityId=...
    const cfoExpenseRes = await handleStoragePresignDownloadGet(
      new Request(
        `https://erp.example.com/api/storage/presign-download?domain=expenses&entityId=${EXPENSE_ID}`,
      ),
      {
        resolveSession: async () => cfoSession,
        storage: adapter,
        prisma: mockPrisma,
      },
    );
    expect(cfoExpenseRes.status).toBe(200);
    const cfoExpenseBody = (await cfoExpenseRes.json()) as {
      presignedUrl: string;
    };
    expect(cfoExpenseBody.presignedUrl).toContain(EXPENSE_ID);

    // 3. Tech cannot download legacy CashCustodyTransfer deposit slip
    const techSlipRes = await handleStoragePresignDownloadGet(
      new Request(
        `https://erp.example.com/api/storage/presign-download?key=${encodeURIComponent(depositSlipKey)}`,
      ),
      {
        resolveSession: async () => techSession,
        storage: adapter,
        prisma: mockPrisma,
      },
    );
    expect(techSlipRes.status).toBe(403);

    // 4. Unconfirmed CoA object fails closed with 403 STORAGE_KEY_FORBIDDEN
    const unconfirmedCoaRes = await handleStoragePresignDownloadGet(
      new Request(
        `https://erp.example.com/api/storage/presign-download?key=${encodeURIComponent(unconfirmedCoaKey)}`,
      ),
      {
        resolveSession: async () => cfoSession,
        storage: adapter,
        prisma: mockPrisma,
      },
    );
    expect(unconfirmedCoaRes.status).toBe(403);
    const unconfirmedBody = (await unconfirmedCoaRes.json()) as {
      error: { code: string };
    };
    expect(unconfirmedBody.error.code).toBe('STORAGE_KEY_FORBIDDEN');
  });
});
