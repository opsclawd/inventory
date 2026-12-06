import { z } from 'zod';
import {
  type AuthSessionContext,
  assertCapability,
  toTenantExecutionContext,
} from '@/modules/shared-ops/auth';
import type {
  AcknowledgeAlertIncidentResult,
  AlertIncidentFeedFilter,
  FacilityAdminRepository,
  FacilityAlertIncidentFeedItem,
  ListEdgeTokensAndLocationsResult,
  MintEdgeTokenResult,
  RevokeEdgeTokenResult,
  RotateEdgeTokenResult,
} from './facility-admin.contracts';

const UuidSchema = z.string().uuid();

const NullableIsoDateSchema = z
  .union([z.string().datetime({ offset: true }), z.null()])
  .optional()
  .transform((val) => {
    if (val === undefined) {
      return undefined;
    }
    if (val === null) {
      return null;
    }
    return new Date(val);
  });

export const MintEdgeTokenPayloadSchema = z
  .object({
    label: z.string().trim().min(2).max(120),
    siteLocationId: UuidSchema,
    expiresAt: NullableIsoDateSchema,
    serviceUserId: UuidSchema.optional(),
  })
  .strict();

export const RotateEdgeTokenPayloadSchema = z
  .object({
    label: z.string().trim().min(2).max(120).optional(),
    expiresAt: NullableIsoDateSchema,
  })
  .strict();

export const RevokeEdgeTokenPayloadSchema = z
  .object({
    reason: z.string().trim().max(300).optional(),
  })
  .strict();

export const AcknowledgeAlertIncidentPayloadSchema = z
  .object({
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const ListAlertIncidentsQuerySchema = z.object({
  status: z
    .enum(['all', 'unacknowledged', 'acknowledged', 'resolved'])
    .default('all'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export async function listFacilityEdgeTokens(
  session: AuthSessionContext,
  repository: FacilityAdminRepository,
): Promise<ListEdgeTokensAndLocationsResult> {
  assertCapability(session, 'FACILITY-EDGE:tokens-read');
  return repository.listEdgeTokensAndLocations(
    toTenantExecutionContext(session),
  );
}

export async function mintFacilityEdgeToken(
  session: AuthSessionContext,
  repository: FacilityAdminRepository,
  payload: unknown,
): Promise<MintEdgeTokenResult> {
  assertCapability(session, 'FACILITY-EDGE:tokens-manage');
  const parsed = MintEdgeTokenPayloadSchema.parse(payload);
  return repository.mintEdgeToken(toTenantExecutionContext(session), {
    label: parsed.label,
    siteLocationId: parsed.siteLocationId,
    expiresAt: parsed.expiresAt ?? null,
    serviceUserId: parsed.serviceUserId,
  });
}

export async function rotateFacilityEdgeToken(
  session: AuthSessionContext,
  repository: FacilityAdminRepository,
  tokenId: string,
  payload: unknown,
): Promise<RotateEdgeTokenResult> {
  assertCapability(session, 'FACILITY-EDGE:tokens-manage');
  const validatedTokenId = UuidSchema.parse(tokenId);
  const parsed = RotateEdgeTokenPayloadSchema.parse(payload ?? {});
  return repository.rotateEdgeToken(toTenantExecutionContext(session), {
    tokenId: validatedTokenId,
    label: parsed.label,
    expiresAt: parsed.expiresAt,
  });
}

export async function revokeFacilityEdgeToken(
  session: AuthSessionContext,
  repository: FacilityAdminRepository,
  tokenId: string,
  payload: unknown,
): Promise<RevokeEdgeTokenResult> {
  assertCapability(session, 'FACILITY-EDGE:tokens-manage');
  const validatedTokenId = UuidSchema.parse(tokenId);
  const parsed = RevokeEdgeTokenPayloadSchema.parse(payload ?? {});
  return repository.revokeEdgeToken(toTenantExecutionContext(session), {
    tokenId: validatedTokenId,
    reason: parsed.reason,
  });
}

export async function listFacilityAlertIncidents(
  session: AuthSessionContext,
  repository: FacilityAdminRepository,
  query: {
    readonly status?: AlertIncidentFeedFilter;
    readonly limit?: number;
  } = {},
): Promise<readonly FacilityAlertIncidentFeedItem[]> {
  assertCapability(session, 'FACILITY-EDGE:incidents-read');
  const parsed = ListAlertIncidentsQuerySchema.parse(query);
  return repository.listAlertIncidents(toTenantExecutionContext(session), {
    status: parsed.status,
    limit: parsed.limit,
  });
}

export async function acknowledgeFacilityAlertIncident(
  session: AuthSessionContext,
  repository: FacilityAdminRepository,
  incidentId: string,
  payload: unknown,
): Promise<AcknowledgeAlertIncidentResult> {
  assertCapability(session, 'FACILITY-EDGE:incidents-acknowledge');
  const validatedIncidentId = UuidSchema.parse(incidentId);
  const parsed = AcknowledgeAlertIncidentPayloadSchema.parse(payload ?? {});
  return repository.acknowledgeAlertIncident(
    toTenantExecutionContext(session),
    {
      incidentId: validatedIncidentId,
      notes: parsed.notes,
    },
  );
}
