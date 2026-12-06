import { z } from 'zod';
import { PolicyConfigError } from '@/core/config/policy-loader';
import { DomainRuleError } from '@/core/domain';
import { StorageError } from '@/core/ports/storage.port';
import {
  AuthError,
  resolveAuthSessionContext,
  type AuthSessionContext,
} from '@/modules/shared-ops/auth';
import { createStorageService } from '@/modules/shared-ops/storage';
import {
  WholesaleOrderError,
  type WholesaleOrderLifecycleAction,
} from './wholesale-orders.contracts';
import { createPrismaWholesaleOrdersRepository } from './wholesale-orders.repository';
import { WholesaleOrdersService } from './wholesale-orders.use-case';

const SECURITY_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
} as const;

export interface WholesaleOrdersRouteDeps {
  readonly resolveSession?: (options?: {
    isMutationContext?: boolean;
  }) => Promise<AuthSessionContext>;
  readonly service?: WholesaleOrdersService;
}

function getDefaultService(): WholesaleOrdersService {
  return new WholesaleOrdersService({
    repository: createPrismaWholesaleOrdersRepository(),
    storage: createStorageService(),
  });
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
  if (error instanceof DomainRuleError) {
    return jsonErrorResponse(
      error.status,
      error.code,
      error.message,
      error.details,
    );
  }
  if (error instanceof WholesaleOrderError) {
    return jsonErrorResponse(
      error.statusCode,
      error.code,
      error.message,
      error.details,
    );
  }
  if (error instanceof StorageError) {
    return jsonErrorResponse(
      error.status,
      error.code,
      error.message,
      error.details,
    );
  }
  if (error instanceof PolicyConfigError) {
    return jsonErrorResponse(422, error.code, error.message);
  }
  if (error instanceof z.ZodError) {
    return jsonErrorResponse(400, 'INVALID_REQUEST_BODY', error.message, {
      issues: error.issues,
    });
  }
  return jsonErrorResponse(
    500,
    'INTERNAL_SERVER_ERROR',
    'Unexpected error processing cannabis B2B wholesale order request.',
  );
}

const orderIdSchema = z.string().uuid('orderId must be a valid UUID.');

const integerValueSchema = z.union([
  z.number().int(),
  z.string().regex(/^-?\d+$/, 'Must be an integer string'),
]);

const createOrderBodySchema = z.object({
  buyerName: z.string().trim().min(1),
  buyerLicenseNumber: z.string().trim().min(1),
  buyerJurisdiction: z.string().trim().min(2).max(2),
  buyerAddress: z.string().trim().max(500).nullable().optional(),
  buyerContactEmail: z.string().trim().email().nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  issueInvoiceImmediately: z.boolean().optional(),
  lines: z
    .array(
      z.object({
        cannabisLotId: z.string().uuid(),
        lineItemKind: z.enum(['BULK_FLOWER', 'CLONE']),
        quantityTenthGrams: integerValueSchema.optional(),
        quantityDiscreteUnits: z.number().int().nonnegative().optional(),
        unitPriceCents: integerValueSchema,
        pathogenWarningAcknowledged: z.boolean().optional(),
      }),
    )
    .min(1),
});

const lifecyclePatchSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('ISSUE_INVOICE'),
    invoicedAt: z.string().datetime().optional(),
  }),
  z.object({
    action: z.literal('MARK_SHIPPED'),
    shippedAt: z.string().datetime().optional(),
  }),
  z.object({
    action: z.literal('MARK_DELIVERED'),
    deliveredToPurchaserAt: z.string().datetime().optional(),
  }),
  z.object({
    action: z.literal('VOID'),
    voidReason: z.string().trim().min(5),
    voidedAt: z.string().datetime().optional(),
  }),
]);

const recordPaymentBodySchema = z.object({
  amountCents: integerValueSchema,
  paymentMethod: z.enum([
    'EFT_WIRE',
    'INTERAC_ETRANSFER',
    'CHEQUE',
    'BANK_DRAFT',
    'OTHER',
  ]),
  referenceNumber: z.string().trim().min(1),
  receivedAt: z.string().datetime().optional(),
  idempotencyKey: z.string().trim().min(1),
  notes: z.string().trim().max(500).nullable().optional(),
});

async function parseJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new WholesaleOrderError(
      'INVALID_JSON_BODY',
      'Request body must be valid JSON.',
      400,
    );
  }
}

export async function handleListWholesaleOrdersRequest(
  _request: Request,
  deps: WholesaleOrdersRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession = deps.resolveSession ?? resolveAuthSessionContext;
    const session = await resolveSession({ isMutationContext: false });
    const service = deps.service ?? getDefaultService();
    const data = await service.listOrdersAndEligibleLots(session);
    return jsonResponse(200, data);
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleCreateWholesaleOrderRequest(
  request: Request,
  deps: WholesaleOrdersRouteDeps = {},
): Promise<Response> {
  try {
    const resolveSession = deps.resolveSession ?? resolveAuthSessionContext;
    const session = await resolveSession({ isMutationContext: true });
    const rawBody = await parseJsonBody(request);
    const parsed = createOrderBodySchema.parse(rawBody);
    const service = deps.service ?? getDefaultService();
    const result = await service.createOrder(session, parsed);
    return jsonResponse(201, result);
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleGetWholesaleOrderRequest(
  _request: Request,
  orderId: string,
  deps: WholesaleOrdersRouteDeps = {},
): Promise<Response> {
  try {
    const validOrderId = orderIdSchema.parse(orderId);
    const resolveSession = deps.resolveSession ?? resolveAuthSessionContext;
    const session = await resolveSession({ isMutationContext: false });
    const service = deps.service ?? getDefaultService();
    const order = await service.getOrder(session, validOrderId);
    return jsonResponse(200, { order });
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleTransitionWholesaleOrderRequest(
  request: Request,
  orderId: string,
  deps: WholesaleOrdersRouteDeps = {},
): Promise<Response> {
  try {
    const validOrderId = orderIdSchema.parse(orderId);
    const resolveSession = deps.resolveSession ?? resolveAuthSessionContext;
    const session = await resolveSession({ isMutationContext: true });
    const rawBody = await parseJsonBody(request);
    const parsed = lifecyclePatchSchema.parse(rawBody);

    let payload: WholesaleOrderLifecycleAction;
    if (parsed.action === 'ISSUE_INVOICE') {
      payload = {
        action: 'ISSUE_INVOICE',
        invoicedAt: parsed.invoicedAt ? new Date(parsed.invoicedAt) : undefined,
      };
    } else if (parsed.action === 'MARK_SHIPPED') {
      payload = {
        action: 'MARK_SHIPPED',
        shippedAt: parsed.shippedAt ? new Date(parsed.shippedAt) : undefined,
      };
    } else if (parsed.action === 'MARK_DELIVERED') {
      payload = {
        action: 'MARK_DELIVERED',
        deliveredToPurchaserAt: parsed.deliveredToPurchaserAt
          ? new Date(parsed.deliveredToPurchaserAt)
          : undefined,
      };
    } else {
      payload = {
        action: 'VOID',
        voidReason: parsed.voidReason,
        voidedAt: parsed.voidedAt ? new Date(parsed.voidedAt) : undefined,
      };
    }

    const service = deps.service ?? getDefaultService();
    const order = await service.transitionOrderLifecycle(
      session,
      validOrderId,
      payload,
    );
    return jsonResponse(200, { order });
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleRecordWholesalePaymentRequest(
  request: Request,
  orderId: string,
  deps: WholesaleOrdersRouteDeps = {},
): Promise<Response> {
  try {
    const validOrderId = orderIdSchema.parse(orderId);
    const resolveSession = deps.resolveSession ?? resolveAuthSessionContext;
    const session = await resolveSession({ isMutationContext: true });
    const rawBody = await parseJsonBody(request);
    const parsed = recordPaymentBodySchema.parse(rawBody);
    const service = deps.service ?? getDefaultService();
    const result = await service.recordPayment(session, validOrderId, {
      amountCents: parsed.amountCents,
      paymentMethod: parsed.paymentMethod,
      referenceNumber: parsed.referenceNumber,
      receivedAt: parsed.receivedAt ? new Date(parsed.receivedAt) : undefined,
      idempotencyKey: parsed.idempotencyKey,
      notes: parsed.notes,
    });
    return jsonResponse(result.idempotentReplay ? 200 : 201, result);
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleGetWholesaleManifestRequest(
  request: Request,
  orderId: string,
  deps: WholesaleOrdersRouteDeps = {},
): Promise<Response> {
  try {
    const validOrderId = orderIdSchema.parse(orderId);
    const resolveSession = deps.resolveSession ?? resolveAuthSessionContext;
    const session = await resolveSession({ isMutationContext: false });
    const service = deps.service ?? getDefaultService();
    const url = new URL(request.url);
    const format = (url.searchParams.get('format') ?? 'pdf').toLowerCase();

    if (format === 'presigned') {
      const result = await service.getArchivedManifestPresignedUrl(
        session,
        validOrderId,
      );
      return jsonResponse(200, result);
    }

    const generated = await service.generateManifest(session, validOrderId);
    if (format === 'html') {
      return new Response(generated.html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ...SECURITY_HEADERS,
        },
      });
    }

    return new Response(Buffer.from(generated.pdfBytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${generated.filename}"`,
        ...SECURITY_HEADERS,
      },
    });
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleArchiveWholesaleManifestRequest(
  _request: Request,
  orderId: string,
  deps: WholesaleOrdersRouteDeps = {},
): Promise<Response> {
  try {
    const validOrderId = orderIdSchema.parse(orderId);
    const resolveSession = deps.resolveSession ?? resolveAuthSessionContext;
    const session = await resolveSession({ isMutationContext: true });
    const service = deps.service ?? getDefaultService();
    const result = await service.archiveManifestToR2(session, validOrderId);
    return jsonResponse(201, result);
  } catch (error) {
    return handleErrorResponse(error);
  }
}
