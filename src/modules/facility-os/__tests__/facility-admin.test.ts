import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  LocationOperationalStatus,
  OrganizationType,
  UserRole,
} from '@prisma/client';
import {
  type AuthSessionContext,
  createAuthSessionContext,
} from '@/modules/shared-ops/auth/auth.contracts';
import {
  computeEdgeTokenStatus,
  deriveEdgeTokenFingerprint,
  generateEdgeToken,
} from '../edge-token-auth';
import { FacilityOsError } from '../facility-os.repository';
import { createPrismaFacilityAdminRepository } from '../facility-admin.repository';
import type {
  FacilityAdminRepository,
  FacilityAlertIncidentFeedItem,
  FacilityEdgeTokenSummary,
  FacilitySiteLocationOption,
} from '../facility-admin.contracts';
import {
  handleAlertIncidentAcknowledgePost,
  handleAlertIncidentsGet,
  handleEdgeTokenRevokePost,
  handleEdgeTokenRotatePost,
  handleEdgeTokensGet,
  handleEdgeTokensPost,
} from '../facility-admin.handler';

const ORG_ID = '22222222-2222-4222-8222-222222222222';
const LOCATION_PROPOSED_ID = '33333333-3333-4333-8333-333333333331';
const LOCATION_ACTIVE_ID = '33333333-3333-4333-8333-333333333332';
const SERVICE_USER_ID = '44444444-4444-4444-8444-444444444444';

function makeSession(overrides: {
  readonly userId?: string;
  readonly role?: UserRole;
  readonly activeOrganizationId?: string;
  readonly aal?: 'aal1' | 'aal2';
  readonly mfaEnrolled?: boolean;
} = {}): AuthSessionContext {
  const userId = overrides.userId ?? '11111111-1111-4111-8111-111111111111';
  const role = overrides.role ?? UserRole.CANNABIS_QAP_COMPLIANCE;
  const organizationId = overrides.activeOrganizationId ?? ORG_ID;
  return createAuthSessionContext({
    userId,
    role,
    activeOrganizationId: organizationId,
    activeOrganizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
    aal: overrides.aal ?? 'aal2',
    mfaEnrolled: overrides.mfaEnrolled ?? true,
    activeMemberships: [
      {
        membershipId: '55555555-5555-4555-8555-555555555555',
        organizationId,
        organizationName: 'Brockville Cannabis Nursery & Processing',
        organizationSlug: 'brockville-cannabis',
        organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
        role,
        isDefaultWorkspace: true,
      },
    ],
  });
}

function createInMemoryFacilityAdminHarness() {
  const fixedNow = new Date('2026-12-06T12:00:00.000Z');
  const siteLocations: FacilitySiteLocationOption[] = [
    {
      id: LOCATION_PROPOSED_ID,
      siteCode: 'BROCK',
      zoneCode: 'BROCK_SITE_FACILITY',
      label: 'Brockville Facility Root',
      locationOperationalStatus: LocationOperationalStatus.PROPOSED_INACTIVE,
    },
    {
      id: LOCATION_ACTIVE_ID,
      siteCode: 'BROCK',
      zoneCode: 'BROCK_PROP_R1_T2',
      label: 'Propagation Room 1 Tier 2',
      locationOperationalStatus: LocationOperationalStatus.ACTIVE,
    },
  ];

  const tokens = new Map<
    string,
    {
      summary: FacilityEdgeTokenSummary;
      tokenHash: string;
    }
  >();

  const incidents = new Map<string, FacilityAlertIncidentFeedItem>();
  const incidentId = '66666666-6666-4666-8666-666666666666';
  incidents.set(incidentId, {
    id: incidentId,
    organizationId: ORG_ID,
    alertRuleId: '77777777-7777-4777-8777-777777777777',
    alertRuleName: 'High Lights-Off RH',
    metric: 'RH_PCT',
    severity: 'CRITICAL',
    deviceId: '88888888-8888-4888-8888-888888888888',
    deviceDisplayName: 'Veg Sensor #1',
    externalDeviceId: 'ha-sensor-veg-1',
    storageLocationId: LOCATION_ACTIVE_ID,
    siteCode: 'BROCK',
    zoneCode: 'BROCK_PROP_R1_T2',
    locationLabel: 'Propagation Room 1 Tier 2',
    idempotencyKey: 'alert-key-1',
    triggeredAt: '2026-12-06T11:30:00.000Z',
    peakValueMilli: 74500,
    acknowledgedAt: null,
    acknowledgedByMembershipId: null,
    acknowledgedByUserId: null,
    resolvedAt: null,
    notes: null,
    createdAt: '2026-12-06T11:30:01.000Z',
  });

  const repository: FacilityAdminRepository = {
    async listEdgeTokensAndLocations(ctx) {
      return {
        tokens: [...tokens.values()]
          .filter((t) => t.summary.organizationId === ctx.organizationId)
          .map((t) => t.summary),
        siteLocations,
      };
    },

    async mintEdgeToken(ctx, input) {
      const loc = siteLocations.find((l) => l.id === input.siteLocationId);
      if (!loc) {
        throw new FacilityOsError(
          'FACILITY_RESOURCE_NOT_FOUND',
          'Location not found.',
        );
      }
      const { rawToken, tokenHash } = generateEdgeToken();
      const id = randomUUID();
      const summary: FacilityEdgeTokenSummary = {
        id,
        organizationId: ctx.organizationId,
        siteLocationId: loc.id,
        siteCode: loc.siteCode,
        siteLocationName: loc.label,
        serviceUserId: input.serviceUserId ?? SERVICE_USER_ID,
        label: input.label,
        fingerprint: deriveEdgeTokenFingerprint(tokenHash),
        status: 'ACTIVE',
        lastUsedAt: null,
        expiresAt: input.expiresAt ? input.expiresAt.toISOString() : null,
        revokedAt: null,
        createdAt: fixedNow.toISOString(),
        updatedAt: fixedNow.toISOString(),
      };
      tokens.set(id, { summary, tokenHash });
      return {
        token: summary,
        rawToken,
        auditId: randomUUID(),
      };
    },

    async rotateEdgeToken(ctx, input) {
      const existing = tokens.get(input.tokenId);
      if (!existing || existing.summary.organizationId !== ctx.organizationId) {
        throw new FacilityOsError('FACILITY_RESOURCE_NOT_FOUND', 'Not found.');
      }
      if (existing.summary.revokedAt !== null) {
        throw new FacilityOsError(
          'EDGE_TOKEN_ALREADY_REVOKED',
          'Already revoked.',
        );
      }
      const revokedToken: FacilityEdgeTokenSummary = {
        ...existing.summary,
        status: 'REVOKED',
        revokedAt: fixedNow.toISOString(),
        updatedAt: fixedNow.toISOString(),
      };
      tokens.set(existing.summary.id, {
        summary: revokedToken,
        tokenHash: existing.tokenHash,
      });

      const { rawToken, tokenHash } = generateEdgeToken();
      const newId = randomUUID();
      const newToken: FacilityEdgeTokenSummary = {
        ...existing.summary,
        id: newId,
        label: input.label ?? existing.summary.label,
        fingerprint: deriveEdgeTokenFingerprint(tokenHash),
        status: 'ACTIVE',
        revokedAt: null,
        lastUsedAt: null,
        createdAt: fixedNow.toISOString(),
        updatedAt: fixedNow.toISOString(),
      };
      tokens.set(newId, { summary: newToken, tokenHash });
      return {
        revokedToken,
        newToken,
        rawToken,
        auditId: randomUUID(),
      };
    },

    async revokeEdgeToken(ctx, input) {
      const existing = tokens.get(input.tokenId);
      if (!existing || existing.summary.organizationId !== ctx.organizationId) {
        throw new FacilityOsError('FACILITY_RESOURCE_NOT_FOUND', 'Not found.');
      }
      if (existing.summary.revokedAt !== null) {
        return {
          changed: false,
          token: existing.summary,
          auditId: null,
        };
      }
      const updated: FacilityEdgeTokenSummary = {
        ...existing.summary,
        status: 'REVOKED',
        revokedAt: fixedNow.toISOString(),
        updatedAt: fixedNow.toISOString(),
      };
      tokens.set(existing.summary.id, {
        summary: updated,
        tokenHash: existing.tokenHash,
      });
      return {
        changed: true,
        token: updated,
        auditId: randomUUID(),
      };
    },

    async listAlertIncidents(ctx, query) {
      return [...incidents.values()]
        .filter((i) => i.organizationId === ctx.organizationId)
        .filter((i) => {
          if (query.status === 'unacknowledged') {
            return i.acknowledgedAt === null;
          }
          if (query.status === 'acknowledged') {
            return i.acknowledgedAt !== null;
          }
          if (query.status === 'resolved') {
            return i.resolvedAt !== null;
          }
          return true;
        })
        .slice(0, query.limit);
    },

    async acknowledgeAlertIncident(ctx, input) {
      const existing = incidents.get(input.incidentId);
      if (!existing || existing.organizationId !== ctx.organizationId) {
        throw new FacilityOsError('FACILITY_RESOURCE_NOT_FOUND', 'Not found.');
      }
      if (existing.acknowledgedAt !== null) {
        return {
          changed: false,
          incident: existing,
          auditId: null,
        };
      }
      const updated: FacilityAlertIncidentFeedItem = {
        ...existing,
        acknowledgedAt: fixedNow.toISOString(),
        acknowledgedByMembershipId: '55555555-5555-4555-8555-555555555555',
        acknowledgedByUserId: ctx.userId,
        notes: input.notes ?? existing.notes,
      };
      incidents.set(existing.id, updated);
      return {
        changed: true,
        incident: updated,
        auditId: randomUUID(),
      };
    },
  };

  return { repository, tokens, incidentId, fixedNow };
}

describe('Facility OS Admin API & Capabilities (Issue #40)', () => {
  it('derives non-secret fingerprints and computes token lifecycle statuses', () => {
    const { rawToken, tokenHash } = generateEdgeToken();
    const fp = deriveEdgeTokenFingerprint(tokenHash);
    expect(fp).toMatch(/^fp_[0-9a-f]{12}$/);
    expect(tokenHash.startsWith(fp.slice(3))).toBe(false);
    expect(rawToken.includes(fp.slice(3))).toBe(false);

    const now = new Date('2026-12-06T12:00:00.000Z');
    expect(computeEdgeTokenStatus({ revokedAt: null, expiresAt: null }, now)).toBe(
      'ACTIVE',
    );
    expect(
      computeEdgeTokenStatus(
        { revokedAt: new Date('2026-12-06T11:00:00.000Z'), expiresAt: null },
        now,
      ),
    ).toBe('REVOKED');
    expect(
      computeEdgeTokenStatus(
        { revokedAt: null, expiresAt: new Date('2026-12-06T11:00:00.000Z') },
        now,
      ),
    ).toBe('EXPIRED');
  });

  it('enforces aal2 and CFO/QAP RBAC on mint, rotate, revoke, and never leaks secrets in list responses', async () => {
    const harness = createInMemoryFacilityAdminHarness();

    // aal1 QAP cannot mint -> 403 MFA_AAL2_REQUIRED
    const aal1Res = await handleEdgeTokensPost(
      new Request('https://erp.local/api/facility/edge-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Mini PC #1',
          siteLocationId: LOCATION_PROPOSED_ID,
        }),
      }),
      {
        resolveSession: async () => makeSession({ aal: 'aal1' }),
        repository: harness.repository,
      },
    );
    expect(aal1Res.status).toBe(403);
    const aal1Body = await aal1Res.json();
    expect(aal1Body.error.code).toBe('MFA_AAL2_REQUIRED');

    // NURSERY_CULTIVATION_TECH cannot list or manage tokens -> 403 CAPABILITY_FORBIDDEN
    const techListRes = await handleEdgeTokensGet(
      new Request('https://erp.local/api/facility/edge-tokens'),
      {
        resolveSession: async () =>
          makeSession({
            role: UserRole.NURSERY_CULTIVATION_TECH,
            aal: 'aal2',
          }),
        repository: harness.repository,
      },
    );
    expect(techListRes.status).toBe(403);

    // aal2 QAP mints token on PROPOSED_INACTIVE location -> 201 with rawToken & no-store headers
    const mintRes = await handleEdgeTokensPost(
      new Request('https://erp.local/api/facility/edge-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Brockville Mini PC #1',
          siteLocationId: LOCATION_PROPOSED_ID,
          expiresAt: null,
        }),
      }),
      {
        resolveSession: async () => makeSession({ aal: 'aal2' }),
        repository: harness.repository,
      },
    );
    expect(mintRes.status).toBe(201);
    expect(mintRes.headers.get('cache-control')).toBe(
      'private, no-store, max-age=0',
    );
    const mintBody = await mintRes.json();
    expect(mintBody.rawToken).toMatch(/^fos_edge_[0-9a-f]{64}$/);
    expect(mintBody.token.fingerprint).toMatch(/^fp_[0-9a-f]{12}$/);
    const mintedTokenId = mintBody.token.id as string;
    const storedHash = harness.tokens.get(mintedTokenId)!.tokenHash;

    // List returns PROPOSED_INACTIVE + ACTIVE locations and zero rawToken / tokenHash
    const listRes = await handleEdgeTokensGet(
      new Request('https://erp.local/api/facility/edge-tokens'),
      {
        resolveSession: async () => makeSession({ aal: 'aal1' }),
        repository: harness.repository,
      },
    );
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(mintBody.rawToken);
    expect(listText).not.toContain(storedHash);
    const listBody = JSON.parse(listText);
    expect(listBody.siteLocations).toHaveLength(2);
    expect(listBody.siteLocations[0].locationOperationalStatus).toBe(
      'PROPOSED_INACTIVE',
    );

    // Rotate -> 201, old revoked, new active with new rawToken
    const rotateRes = await handleEdgeTokenRotatePost(
      new Request(
        `https://erp.local/api/facility/edge-tokens/${mintedTokenId}/rotate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
      ),
      mintedTokenId,
      {
        resolveSession: async () =>
          makeSession({ role: UserRole.ARCHITECT_CFO, aal: 'aal2' }),
        repository: harness.repository,
      },
    );
    expect(rotateRes.status).toBe(201);
    const rotateBody = await rotateRes.json();
    expect(rotateBody.revokedToken.status).toBe('REVOKED');
    expect(rotateBody.newToken.status).toBe('ACTIVE');
    expect(rotateBody.rawToken).not.toBe(mintBody.rawToken);

    // Revoking the already-revoked old token is idempotent (changed: false)
    const idempotentRevokeRes = await handleEdgeTokenRevokePost(
      new Request(
        `https://erp.local/api/facility/edge-tokens/${mintedTokenId}/revoke`,
        { method: 'POST', body: '{}' },
      ),
      mintedTokenId,
      {
        resolveSession: async () => makeSession({ aal: 'aal2' }),
        repository: harness.repository,
      },
    );
    expect(idempotentRevokeRes.status).toBe(200);
    const idempotentRevokeBody = await idempotentRevokeRes.json();
    expect(idempotentRevokeBody.changed).toBe(false);

    // Revoking the new active token succeeds (changed: true)
    const revokeNewRes = await handleEdgeTokenRevokePost(
      new Request(
        `https://erp.local/api/facility/edge-tokens/${rotateBody.newToken.id}/revoke`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'Decommissioned' }),
        },
      ),
      rotateBody.newToken.id,
      {
        resolveSession: async () => makeSession({ aal: 'aal2' }),
        repository: harness.repository,
      },
    );
    expect(revokeNewRes.status).toBe(200);
    const revokeNewBody = await revokeNewRes.json();
    expect(revokeNewBody.changed).toBe(true);
    expect(revokeNewBody.token.status).toBe('REVOKED');
  });

  it('allows NURSERY_CULTIVATION_TECH at aal1 to read and acknowledge alert incidents idempotently', async () => {
    const harness = createInMemoryFacilityAdminHarness();

    const feedRes = await handleAlertIncidentsGet(
      new Request(
        'https://erp.local/api/facility/alert-incidents?status=unacknowledged&limit=25',
      ),
      {
        resolveSession: async () =>
          makeSession({
            role: UserRole.NURSERY_CULTIVATION_TECH,
            aal: 'aal1',
            mfaEnrolled: false,
          }),
        repository: harness.repository,
      },
    );
    expect(feedRes.status).toBe(200);
    const feedBody = await feedRes.json();
    expect(feedBody.incidents).toHaveLength(1);

    const ackRes = await handleAlertIncidentAcknowledgePost(
      new Request(
        `https://erp.local/api/facility/alert-incidents/${harness.incidentId}/acknowledge`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ notes: 'Dehumidifier boost enabled' }),
        },
      ),
      harness.incidentId,
      {
        resolveSession: async () =>
          makeSession({
            role: UserRole.NURSERY_CULTIVATION_TECH,
            aal: 'aal1',
            mfaEnrolled: false,
          }),
        repository: harness.repository,
      },
    );
    expect(ackRes.status).toBe(200);
    const ackBody = await ackRes.json();
    expect(ackBody.changed).toBe(true);
    expect(ackBody.incident.acknowledgedAt).toBe(
      harness.fixedNow.toISOString(),
    );
    expect(ackBody.incident.acknowledgedByMembershipId).toBe(
      '55555555-5555-4555-8555-555555555555',
    );
    expect(ackBody.incident.notes).toBe('Dehumidifier boost enabled');

    // Second ack is idempotent
    const repeatRes = await handleAlertIncidentAcknowledgePost(
      new Request(
        `https://erp.local/api/facility/alert-incidents/${harness.incidentId}/acknowledge`,
        { method: 'POST', body: '{}' },
      ),
      harness.incidentId,
      {
        resolveSession: async () =>
          makeSession({ role: UserRole.NURSERY_CULTIVATION_TECH, aal: 'aal1' }),
        repository: harness.repository,
      },
    );
    expect(repeatRes.status).toBe(200);
    const repeatBody = await repeatRes.json();
    expect(repeatBody.changed).toBe(false);
  });

  it('sanitizes INVALID_EDGE_SERVICE_USER database errors without leaking raw SQL details', async () => {
    const harness = createInMemoryFacilityAdminHarness();
    const failingRepo: FacilityAdminRepository = {
      ...harness.repository,
      async mintEdgeToken() {
        throw new Error(
          'Invalid `tx.$queryRaw()` invocation: Raw query failed. Code: `P0001`. Message: `INVALID_EDGE_SERVICE_USER: SELECT * FROM shared."User"`',
        );
      },
    };

    const res = await handleEdgeTokensPost(
      new Request('https://erp.local/api/facility/edge-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Brockville Gateway',
          siteLocationId: LOCATION_PROPOSED_ID,
          serviceUserId: SERVICE_USER_ID,
        }),
      }),
      {
        resolveSession: async () => makeSession({ aal: 'aal2' }),
        repository: failingRepo,
      },
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('FACILITY_VALIDATION_ERROR');
    expect(body.error.message).toBe(
      'Specified serviceUserId is not an active EDGE_GATEWAY member in this organization.',
    );
    expect(body.error.message).not.toContain('$queryRaw');
    expect(body.error.message).not.toContain('P0001');
  });

  it('resets expiresAt to null when rotating an EXPIRED token without an explicit expiresAt', async () => {
    const now = new Date('2026-12-06T12:00:00.000Z');
    const pastExpiry = new Date('2026-12-01T00:00:00.000Z');
    const tokenId = randomUUID();
    let capturedCreateData: Record<string, unknown> | undefined;

    const fakeTx = {
      $queryRaw: async (strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('current_org_id')) {
          return [{ orgId: ORG_ID }];
        }
        if (sql.includes('FacilityEdgeToken')) {
          return [
            {
              id: tokenId,
              siteLocationId: LOCATION_PROPOSED_ID,
              serviceUserId: SERVICE_USER_ID,
              label: 'Expired Mini PC',
              expiresAt: pastExpiry,
              revokedAt: null,
            },
          ];
        }
        return [];
      },
      facilityEdgeToken: {
        update: async () => ({
          id: tokenId,
          organizationId: ORG_ID,
          siteLocationId: LOCATION_PROPOSED_ID,
          serviceUserId: SERVICE_USER_ID,
          tokenHash: 'a'.repeat(64),
          label: 'Expired Mini PC',
          expiresAt: pastExpiry,
          revokedAt: now,
          lastUsedAt: null,
          createdAt: new Date('2026-11-01T00:00:00.000Z'),
          updatedAt: now,
          siteLocation: {
            siteCode: 'BROCK_SITE_FACILITY',
            fullQrBarcode: 'LOC-BROCK-FACILITY',
          },
        }),
        create: async (args: { data: Record<string, unknown> }) => {
          capturedCreateData = args.data;
          return {
            id: args.data.id,
            organizationId: ORG_ID,
            siteLocationId: LOCATION_PROPOSED_ID,
            serviceUserId: SERVICE_USER_ID,
            tokenHash: args.data.tokenHash,
            label: args.data.label,
            expiresAt: args.data.expiresAt,
            revokedAt: null,
            lastUsedAt: null,
            createdAt: now,
            updatedAt: now,
            siteLocation: {
              siteCode: 'BROCK_SITE_FACILITY',
              fullQrBarcode: 'LOC-BROCK-FACILITY',
            },
          };
        },
      },
      auditLog: {
        create: async () => ({}),
      },
    };

    const fakePrisma = {
      $transaction: async <T>(fn: (tx: typeof fakeTx) => Promise<T>) =>
        fn(fakeTx),
    };

    const repo = createPrismaFacilityAdminRepository({
      prisma: fakePrisma as never,
      clock: () => now,
    });

    const result = await repo.rotateEdgeToken(
      {
        organizationId: ORG_ID,
        userId: '11111111-1111-4111-8111-111111111111',
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
      },
      { tokenId },
    );

    expect(capturedCreateData).toBeDefined();
    expect(capturedCreateData!['expiresAt']).toBeNull();
    expect(result.newToken.expiresAt).toBeNull();
    expect(result.newToken.status).toBe('ACTIVE');
  });
});
