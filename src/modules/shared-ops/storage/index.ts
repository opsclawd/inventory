import type { S3Client } from '@aws-sdk/client-s3';
import type { IStoragePort } from '@/core/ports/storage.port';
import { InMemoryStorageAdapter } from './in-memory-storage.adapter';
import {
  type R2Presigner,
  type R2S3ClientTransport,
  R2StorageAdapter,
  type R2StorageConfig,
} from './r2-storage.adapter';
import type {
  StorageClock,
  StorageSecurityRepository,
} from './storage.service';

export {
  ALLOWED_LOT_PHOTO_MIME_TYPES,
  ALLOWED_PRESIGNED_UPLOAD_MIME_TYPES,
  DEFAULT_PRESIGNED_UPLOAD_TTL_SECONDS,
  DEFAULT_PRESIGNED_URL_TTL_SECONDS,
  MAX_IMAGE_UPLOAD_BYTES,
  MAX_PDF_UPLOAD_BYTES,
  MAX_PRESIGNED_URL_TTL_SECONDS,
  MIN_PRESIGNED_URL_TTL_SECONDS,
  StorageError,
  type ConfirmPresignedUploadInput,
  type ConfirmPresignedUploadResult,
  type CreatePresignedUploadUrlInput,
  type CreatePresignedUploadUrlResult,
  type CreatePrivateEvidencePresignedUrlInput,
  type GetPublicMediaBytesInput,
  type IStoragePort,
  type PrivateEvidenceUploadDomain,
  type StorageActorContext,
  type StorageAuditContext,
  type StorageBucketClassification,
  type StorageErrorCode,
  type StorageErrorStatus,
  type StorageUploadDomain,
  type UploadPrivateEvidenceInput,
  type UploadPrivateEvidenceResult,
  type UploadPublicPartMediaInput,
} from '@/core/ports/storage.port';

export {
  ALLOWED_PUBLIC_IMAGE_FORMATS,
  computeSha256Hex,
  copyBytes,
  MAX_PUBLIC_IMAGE_BYTES,
  MAX_PUBLIC_IMAGE_PIXELS,
  PUBLIC_MEDIA_CONTENT_TYPE,
  PUBLIC_WEBP_ENCODE_OPTIONS,
  sanitizePublicImageToWebp,
} from './exif-sanitizer';

export {
  assertValidPrivateEvidenceKey,
  assertValidPublicMediaKey,
  createPrismaStorageSecurityRepository,
  formatValidatedPublicMediaUrl,
  isStorageUploadDomain,
  parseScopedStorageKey,
  StorageService,
  validatePresignedUrlTtl,
  validatePublicMediaOrigin,
  validateUploadMimeAndSize,
  type CreatePresignedPutParams,
  type CreatePrivatePresignedGetParams,
  type HeadObjectMetadataParams,
  type HeadObjectMetadataResult,
  type ParsedScopedStorageKey,
  type PutPrivateEvidenceParams,
  type PutPublicMediaParams,
  type StorageAuditEventInput,
  type StorageBackend,
  type StorageClock,
  type StorageSecurityRepository,
  type StorageServiceDependencies,
} from './storage.service';

export {
  DEFAULT_IN_MEMORY_PRIVATE_BASE_URL,
  DEFAULT_IN_MEMORY_PUBLIC_BASE_URL,
  InMemoryStorageAdapter,
  type InMemoryStorageAdapterOptions,
  type InMemoryStoredObject,
} from './in-memory-storage.adapter';

export {
  createR2S3Client,
  loadR2StorageConfigFromEnv,
  R2StorageAdapter,
  validateR2StorageConfig,
  type R2Presigner,
  type R2S3ClientTransport,
  type R2StorageAdapterOptions,
  type R2StorageConfig,
} from './r2-storage.adapter';

export {
  handleStoragePresignDownloadGet,
  handleStoragePresignUploadPost,
  type StorageRouteDeps,
} from './storage-route.handlers';

/**
 * Composition options for `createStorageService`.
 *
 * Production settings read from `env` (default `process.env`) outside `NODE_ENV === 'test'`:
 * - `R2_ACCOUNT_ID`
 * - `R2_ACCESS_KEY_ID`
 * - `R2_SECRET_ACCESS_KEY`
 * - `R2_PUBLIC_MEDIA_BUCKET`
 * - `R2_PRIVATE_EVIDENCE_BUCKET` (must differ from `R2_PUBLIC_MEDIA_BUCKET`)
 * - `R2_PUBLIC_MEDIA_BASE_URL` (strict `https://` origin without path/query/fragment)
 *
 * When `NODE_ENV === 'test'`, selects `InMemoryStorageAdapter` before inspecting R2
 * settings. Supply an explicit `securityRepository` fixture for 100% offline execution.
 */
export interface CreateStorageServiceOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly securityRepository?: StorageSecurityRepository;
  readonly clock?: StorageClock;
  readonly idGenerator?: () => string;
  readonly publicMediaBaseUrl?: string;
  readonly r2Config?: R2StorageConfig;
  readonly s3Client?: S3Client;
  readonly transport?: R2S3ClientTransport;
  readonly presigner?: R2Presigner;
}

/**
 * Default composition factory for `IStoragePort`.
 * Automatically selects `InMemoryStorageAdapter` when `NODE_ENV === 'test'` and
 * `R2StorageAdapter` otherwise. Importing this barrel initializes neither Prisma
 * nor Cloudflare R2 clients.
 */
export function createStorageService(
  options: CreateStorageServiceOptions = {},
): IStoragePort {
  const env = options.env ?? process.env;
  const nodeEnv = env.NODE_ENV ?? process.env.NODE_ENV;

  if (nodeEnv === 'test') {
    return new InMemoryStorageAdapter({
      securityRepository: options.securityRepository,
      clock: options.clock,
      idGenerator: options.idGenerator,
      publicMediaBaseUrl: options.publicMediaBaseUrl,
    });
  }

  return new R2StorageAdapter({
    config: options.r2Config,
    env,
    s3Client: options.s3Client,
    transport: options.transport,
    presigner: options.presigner,
    securityRepository: options.securityRepository,
    clock: options.clock,
    idGenerator: options.idGenerator,
  });
}

/**
 * Lazy `IStoragePort` wrapper that defers R2 configuration validation until a storage
 * method is actually invoked, so read-only GET endpoints (overview/subledger) succeed
 * when R2 credentials are not configured while actual uploads/presigns still fail closed.
 */
export function createLazyStorageService(
  options: CreateStorageServiceOptions = {},
): IStoragePort {
  let instance: IStoragePort | null = null;
  const resolve = (): IStoragePort => {
    if (!instance) {
      instance = createStorageService(options);
    }
    return instance;
  };
  return {
    uploadPublicPartMedia: (input) => resolve().uploadPublicPartMedia(input),
    uploadPrivateEvidence: (input) => resolve().uploadPrivateEvidence(input),
    createPrivateEvidencePresignedUrl: (input) =>
      resolve().createPrivateEvidencePresignedUrl(input),
    createPresignedUploadUrl: (input) =>
      resolve().createPresignedUploadUrl(input),
    confirmPresignedUpload: (input) => resolve().confirmPresignedUpload(input),
    getPublicMediaBytes: (input) => resolve().getPublicMediaBytes(input),
  };
}
