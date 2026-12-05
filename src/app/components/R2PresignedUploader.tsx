'use client';

import React, { type ChangeEvent, useId, useState } from 'react';
import {
  ALLOWED_LOT_PHOTO_MIME_TYPES,
  ALLOWED_PRESIGNED_UPLOAD_MIME_TYPES,
  MAX_IMAGE_UPLOAD_BYTES,
  MAX_PDF_UPLOAD_BYTES,
  type StorageUploadDomain,
} from '@/core/ports/storage.port';

export interface R2UploadedObjectResult {
  readonly storageKey: string;
  readonly sha256Hash: string | null;
  readonly byteLength: number;
  readonly contentType: string;
  readonly confirmedAt: string;
  readonly publicUrl?: string;
}

export interface R2PresignedUploaderProps {
  readonly domain: StorageUploadDomain;
  readonly entityId: string;
  readonly label: string;
  readonly helperText?: string;
  readonly disabled?: boolean;
  readonly accept?: string;
  readonly testId?: string;
  readonly fetchFn?: typeof fetch;
  readonly onUploadComplete: (result: R2UploadedObjectResult) => void;
  readonly onUploadError?: (message: string) => void;
}

function getAllowedMimeTypes(domain: StorageUploadDomain): readonly string[] {
  return domain === 'lot-photos'
    ? ALLOWED_LOT_PHOTO_MIME_TYPES
    : ALLOWED_PRESIGNED_UPLOAD_MIME_TYPES;
}

async function computeOptionalBrowserSha256Hex(
  file: File,
): Promise<string | undefined> {
  if (
    typeof globalThis.crypto === 'undefined' ||
    !globalThis.crypto.subtle ||
    typeof globalThis.crypto.subtle.digest !== 'function'
  ) {
    return undefined;
  }
  try {
    const buffer = await file.arrayBuffer();
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return undefined;
  }
}

function extractApiErrorMessage(payload: unknown, fallback: string): string {
  if (
    payload &&
    typeof payload === 'object' &&
    'error' in payload &&
    payload.error &&
    typeof payload.error === 'object' &&
    'message' in payload.error &&
    typeof payload.error.message === 'string'
  ) {
    return payload.error.message;
  }
  return fallback;
}

export function R2PresignedUploader({
  domain,
  entityId,
  label,
  helperText,
  disabled = false,
  accept,
  testId,
  fetchFn = globalThis.fetch,
  onUploadComplete,
  onUploadError,
}: R2PresignedUploaderProps) {
  const inputId = useId();
  const [status, setStatus] = useState<'idle' | 'uploading' | 'done' | 'error'>(
    'idle',
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [selectedFilename, setSelectedFilename] = useState<string | null>(null);

  const allowedMimes = getAllowedMimeTypes(domain);
  const effectiveAccept = accept ?? allowedMimes.join(',');

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }

    const normalizedType = file.type.trim().toLowerCase();
    if (!allowedMimes.includes(normalizedType)) {
      const msg = `Unsupported file type "${file.type || 'unknown'}". Allowed: ${allowedMimes.join(', ')}.`;
      setStatus('error');
      setStatusMessage(msg);
      onUploadError?.(msg);
      return;
    }

    const maxBytes =
      normalizedType === 'application/pdf'
        ? MAX_PDF_UPLOAD_BYTES
        : MAX_IMAGE_UPLOAD_BYTES;
    if (file.size <= 0 || file.size > maxBytes) {
      const maxMb = Math.round(maxBytes / (1024 * 1024));
      const msg =
        file.size <= 0
          ? 'File must not be empty.'
          : `File exceeds maximum ${maxMb} MB limit for ${normalizedType}.`;
      setStatus('error');
      setStatusMessage(msg);
      onUploadError?.(msg);
      return;
    }

    setSelectedFilename(file.name);
    setStatus('uploading');
    setStatusMessage('Requesting signed upload URL...');

    try {
      const presignRes = await fetchFn('/api/storage/presign-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'presign',
          domain,
          entityId,
          contentType: normalizedType,
          contentLength: file.size,
        }),
      });
      const presignJson: unknown = await presignRes.json();
      if (!presignRes.ok) {
        throw new Error(
          extractApiErrorMessage(presignJson, 'Failed to obtain presigned upload URL.'),
        );
      }

      const presignData = presignJson as {
        readonly uploadUrl: string;
        readonly storageKey: string;
        readonly requiredHeaders?: Readonly<Record<string, string>>;
      };

      setStatusMessage('Uploading directly to Cloudflare R2...');
      const putRes = await fetchFn(presignData.uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': normalizedType,
          ...(presignData.requiredHeaders ?? {}),
        },
        body: file,
      });
      if (!putRes.ok) {
        throw new Error(`Direct R2 upload failed (HTTP ${putRes.status}).`);
      }

      setStatusMessage('Verifying upload integrity...');
      const declaredSha256Hash = await computeOptionalBrowserSha256Hex(file);

      const confirmRes = await fetchFn('/api/storage/presign-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'confirm',
          domain,
          entityId,
          storageKey: presignData.storageKey,
          ...(declaredSha256Hash ? { declaredSha256Hash } : {}),
        }),
      });
      const confirmJson: unknown = await confirmRes.json();
      if (!confirmRes.ok) {
        throw new Error(
          extractApiErrorMessage(confirmJson, 'Failed to confirm uploaded file.'),
        );
      }

      const result = confirmJson as R2UploadedObjectResult;
      setStatus('done');
      setStatusMessage(`Uploaded ${file.name}`);
      onUploadComplete(result);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Unexpected upload error.';
      setStatus('error');
      setStatusMessage(msg);
      onUploadError?.(msg);
    } finally {
      event.target.value = '';
    }
  }

  return (
    <div
      className="rounded-lg border border-slate-300 bg-slate-50 p-3"
      data-testid={testId}
    >
      <label
        htmlFor={inputId}
        className="block text-sm font-semibold text-slate-800"
      >
        {label}
      </label>
      {helperText ? (
        <p className="mt-0.5 text-xs text-slate-600">{helperText}</p>
      ) : null}
      <div className="mt-2 flex min-h-[56px] items-center gap-3">
        <input
          id={inputId}
          type="file"
          accept={effectiveAccept}
          disabled={disabled || status === 'uploading'}
          onChange={handleFileChange}
          aria-label={label}
          className="block w-full cursor-pointer text-sm text-slate-700 file:mr-3 file:min-h-[44px] file:rounded-md file:border-0 file:bg-slate-800 file:px-4 file:py-2 file:text-sm file:font-semibold file:text-white hover:file:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
        />
      </div>
      {statusMessage ? (
        <p
          role={status === 'error' ? 'alert' : 'status'}
          className={`mt-1.5 text-xs font-medium ${
            status === 'error'
              ? 'text-red-700'
              : status === 'done'
                ? 'text-emerald-700'
                : 'text-slate-700'
          }`}
        >
          {selectedFilename && status === 'uploading'
            ? `${selectedFilename}: ${statusMessage}`
            : statusMessage}
        </p>
      ) : null}
    </div>
  );
}
