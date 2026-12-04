import { PolicyConfigError } from '@/core/config/policy-loader';
import { DomainRuleError } from '@/core/domain';
import {
  type AuthSessionContext,
  AuthError,
  resolveAuthSessionContext,
} from '@/modules/shared-ops/auth';
import type { BuyoutScoreboardQueryService } from './buyout-scoreboard.query';
import type { LotSpecSheetService } from './lot-spec-sheet.generator';
import { CommercialScoreboardError } from './scoreboard.contracts';
import {
  createBuyoutScoreboardQueryService,
  createLotSpecSheetService,
} from './scoreboard.repository';

const SECURITY_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
} as const;

export interface CannabisScoreboardRouteDeps {
  readonly resolveSession?: (options?: {
    isMutationContext?: boolean;
  }) => Promise<AuthSessionContext>;
  readonly service?: Pick<
    BuyoutScoreboardQueryService,
    'getScoreboardSnapshot'
  >;
}

export interface CannabisLotSpecSheetRouteDeps {
  readonly resolveSession?: (options?: {
    isMutationContext?: boolean;
  }) => Promise<AuthSessionContext>;
  readonly service?: Pick<LotSpecSheetService, 'generateForLot'>;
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
  if (error instanceof CommercialScoreboardError) {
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
  return jsonErrorResponse(
    500,
    'INTERNAL_SERVER_ERROR',
    'Unexpected error processing cannabis commercial scoreboard request.',
  );
}

function assertAllowedQueryParams(
  url: URL,
  allowedParams: ReadonlySet<string>,
): void {
  for (const key of url.searchParams.keys()) {
    if (!allowedParams.has(key)) {
      throw new CommercialScoreboardError(
        'INVALID_SCOREBOARD_INPUT',
        `Unsupported query parameter "${key}".`,
      );
    }
  }
}

export async function handleCannabisScoreboardGet(
  request: Request,
  deps?: CannabisScoreboardRouteDeps,
): Promise<Response> {
  try {
    const resolveSession = deps?.resolveSession ?? resolveAuthSessionContext;
    const session = await resolveSession({ isMutationContext: false });

    const url = new URL(request.url);
    assertAllowedQueryParams(url, new Set(['cutoffDate']));

    const cutoffDates = url.searchParams.getAll('cutoffDate');
    if (cutoffDates.length > 1) {
      throw new CommercialScoreboardError(
        'INVALID_SCOREBOARD_INPUT',
        'Duplicate cutoffDate query parameters are not permitted.',
      );
    }
    const cutoffDate = cutoffDates[0];

    const service = deps?.service ?? createBuyoutScoreboardQueryService();
    const snapshot = await service.getScoreboardSnapshot(session, {
      cutoffDate,
    });

    return jsonResponse(200, snapshot);
  } catch (error) {
    return handleErrorResponse(error);
  }
}

export async function handleCannabisLotSpecSheetGet(
  request: Request,
  lotId: string,
  deps?: CannabisLotSpecSheetRouteDeps,
): Promise<Response> {
  try {
    const resolveSession = deps?.resolveSession ?? resolveAuthSessionContext;
    const session = await resolveSession({ isMutationContext: false });

    const url = new URL(request.url);
    assertAllowedQueryParams(url, new Set(['draft', 'format']));

    const draftValues = url.searchParams.getAll('draft');
    if (draftValues.length > 1) {
      throw new CommercialScoreboardError(
        'INVALID_SCOREBOARD_INPUT',
        'Duplicate draft query parameters are not permitted.',
      );
    }
    let allowDraft = false;
    if (draftValues.length === 1) {
      const rawDraft = draftValues[0]!;
      if (rawDraft === 'true') {
        allowDraft = true;
      } else if (rawDraft === 'false') {
        allowDraft = false;
      } else {
        throw new CommercialScoreboardError(
          'INVALID_SCOREBOARD_INPUT',
          `Invalid draft query parameter "${rawDraft}"; expected "true" or "false".`,
        );
      }
    }

    const formatValues = url.searchParams.getAll('format');
    if (formatValues.length > 1) {
      throw new CommercialScoreboardError(
        'INVALID_SCOREBOARD_INPUT',
        'Duplicate format query parameters are not permitted.',
      );
    }
    const format = (formatValues[0] ?? 'pdf').toLowerCase();
    if (format !== 'pdf' && format !== 'html' && format !== 'svg') {
      throw new CommercialScoreboardError(
        'INVALID_SCOREBOARD_INPUT',
        `Unsupported spec-sheet format "${format}"; expected "pdf", "html", or "svg".`,
      );
    }

    const service = deps?.service ?? createLotSpecSheetService();
    const generated = await service.generateForLot(session, {
      lotId,
      allowDraft,
    });

    const commonHeaders = {
      'X-Spec-Sheet-Status': generated.releaseStatus,
      ...SECURITY_HEADERS,
    };

    if (format === 'html') {
      const htmlFilename = generated.suggestedFilename.replace(
        /\.pdf$/,
        '.html',
      );
      return new Response(generated.htmlContent, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Disposition': `inline; filename="${htmlFilename}"`,
          ...commonHeaders,
        },
      });
    }

    if (format === 'svg') {
      const svgFilename = generated.suggestedFilename.replace(/\.pdf$/, '.svg');
      return new Response(generated.svgContent, {
        status: 200,
        headers: {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Content-Disposition': `inline; filename="${svgFilename}"`,
          ...commonHeaders,
        },
      });
    }

    return new Response(Buffer.from(generated.pdfBytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${generated.suggestedFilename}"`,
        ...commonHeaders,
      },
    });
  } catch (error) {
    return handleErrorResponse(error);
  }
}
