import { randomUUID } from 'node:crypto';
import {
  FacilityAlertMetric,
  FacilityAlertSeverity,
  OrganizationType,
  UserRole,
} from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DomainRuleError } from '@/core/domain';
import { TenantContextError } from '@/infrastructure/db/tenant-transaction';
import type {
  FacilityAlertIncidentView,
  FacilityTelemetryRollupView,
} from '@/core/ports/telemetry-and-edge.port';
import {
  EDGE_TOKEN_PREFIX,
  EdgeTokenAuthError,
  FacilityOsError,
  IngestEdgeWebhookUseCase,
  assertEdgeGatewayRouteAllowed,
  authenticateEdgeTokenRequest,
  generateEdgeToken,
  handleEdgeAlertsPost,
  handleEdgeRollupsPost,
  hashEdgeToken,
  isAllowedEdgeGatewayPath,
  timingSafeEqualHexHash,
  type AuthenticatedEdgeContext,
  type EdgeTokenLookupRepository,
  type EdgeTokenRecord,
  type FacilityOsIngestionStore,
  type IngestEdgeAlertCommand,
  type IngestEdgeAlertResult,
  type IngestEdgeRollupCommand,
  type IngestEdgeRollupResult,
} from '@/modules/facility-os';
import { AuthError } from '@/modules/shared-ops/auth/auth.contracts';
import { PHASE1A_SEED_IDS } from '../../../../prisma/seed';

const CANNABIS_ORG = PHASE1A_SEED_IDS.orgs.ORG_CANNABIS_NURSERY_PROC;
const SALVAGE_ORG = PHASE1A_SEED_IDS.orgs.ORG_SALVAGE_EXPORT;
const BROCK_SITE_ID = PHASE1A_SEED_IDS.locations.BROCK_SITE_FACILITY;
const BROCK_PROP_ID = PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2;
const BROCK_ROOM_115_ID = '40000000-0000-4000-8000-000000000099';
const KEMP_SITE_ID = PHASE1A_SEED_IDS.locations.KEMP_ZONE_CONTAINER_PAD;
const EDGE_USER_ID = '20000000-0000-4000-8000-000000000077';
const RULE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LOT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

interface InMemoryFacilityStoreState {
  tokens: Map<string, EdgeTokenRecord>;
  membershipState: Map<string, { isActive: boolean; role: UserRole | null }>;
  locations: Map<
    string,
    { id: string; organizationId: string; siteCode: string }
  >;
  rules: Map<
    string,
    {
      id: string;
      organizationId: string;
      storageLocationId: string;
      name: string;
      metric: FacilityAlertMetric;
      severity: FacilityAlertSeverity;
    }
  >;
  devices: Map<
    string,
    { id: string; organizationId: string; storageLocationId: string }
  >;
  lots: Map<string, { id: string; organizationId: string }>;
  incidents: FacilityAlertIncidentView[];
  rollups: FacilityTelemetryRollupView[];
  outboxEvents: Array<{
    id: string;
    organizationId: string;
    idempotencyKey: string;
    incidentId: string;
  }>;
}

function createInMemoryFacilityHarness() {
  const state: InMemoryFacilityStoreState = {
    tokens: new Map(),
    membershipState: new Map(),
    locations: new Map([
      [
        BROCK_SITE_ID,
        { id: BROCK_SITE_ID, organizationId: CANNABIS_ORG, siteCode: 'BROCK' },
      ],
      [
        BROCK_PROP_ID,
        { id: BROCK_PROP_ID, organizationId: CANNABIS_ORG, siteCode: 'BROCK' },
      ],
      [
        BROCK_ROOM_115_ID,
        {
          id: BROCK_ROOM_115_ID,
          organizationId: CANNABIS_ORG,
          siteCode: 'BROCK',
        },
      ],
      [
        KEMP_SITE_ID,
        { id: KEMP_SITE_ID, organizationId: SALVAGE_ORG, siteCode: 'KEMP' },
      ],
    ]),
    rules: new Map([
      [
        RULE_ID,
        {
          id: RULE_ID,
          organizationId: CANNABIS_ORG,
          storageLocationId: BROCK_PROP_ID,
          name: 'High Lights-Off Humidity',
          metric: FacilityAlertMetric.RH_PCT,
          severity: FacilityAlertSeverity.CRITICAL,
        },
      ],
    ]),
    devices: new Map([
      [
        DEVICE_ID,
        {
          id: DEVICE_ID,
          organizationId: CANNABIS_ORG,
          storageLocationId: BROCK_PROP_ID,
        },
      ],
    ]),
    lots: new Map([[LOT_ID, { id: LOT_ID, organizationId: CANNABIS_ORG }]]),
    incidents: [],
    rollups: [],
    outboxEvents: [],
  };

  const tokenLookupRepo: EdgeTokenLookupRepository = {
    findTokenByHash: async (hash) => state.tokens.get(hash) ?? null,
    verifyActiveEdgeMembership: async ({ organizationId, serviceUserId }) =>
      state.membershipState.get(`${organizationId}:${serviceUserId}`) ?? {
        isActive: false,
        role: null,
      },
  };

  const store: FacilityOsIngestionStore = {
    ingestEdgeAlertIncident: async (
      edgeAuth: AuthenticatedEdgeContext,
      command: IngestEdgeAlertCommand,
    ): Promise<IngestEdgeAlertResult> => {
      const orgId = edgeAuth.organizationId;
      const tokenLoc = state.locations.get(edgeAuth.siteLocationId);
      const targetLoc = state.locations.get(command.storageLocationId);
      if (!targetLoc || targetLoc.organizationId !== orgId) {
        throw new FacilityOsError(
          'FACILITY_RESOURCE_NOT_FOUND',
          'Target StorageLocation not found in organization.',
        );
      }
      if (!tokenLoc || tokenLoc.siteCode !== targetLoc.siteCode) {
        throw new FacilityOsError(
          'FACILITY_SITE_FORBIDDEN',
          'Cross-site telemetry rejected.',
        );
      }
      const rule = state.rules.get(command.alertRuleId);
      if (!rule || rule.organizationId !== orgId) {
        throw new FacilityOsError(
          'FACILITY_RESOURCE_NOT_FOUND',
          'FacilityAlertRule not found.',
        );
      }
      const device = state.devices.get(command.deviceId);
      if (!device || device.organizationId !== orgId) {
        throw new FacilityOsError(
          'FACILITY_RESOURCE_NOT_FOUND',
          'FacilityDevice not found.',
        );
      }
      if (
        rule.storageLocationId !== command.storageLocationId ||
        device.storageLocationId !== command.storageLocationId
      ) {
        throw new DomainRuleError(
          'FACILITY_LOCATION_CONSISTENCY_MISMATCH',
          'alertRule, device, and storageLocationId must belong to the same room.',
        );
      }

      const existing = state.incidents.find(
        (i) =>
          i.organizationId === orgId &&
          i.idempotencyKey === command.idempotencyKey,
      );
      if (existing) {
        if (
          existing.alertRuleId !== command.alertRuleId ||
          existing.deviceId !== command.deviceId ||
          existing.storageLocationId !== command.storageLocationId
        ) {
          throw new FacilityOsError(
            'IDEMPOTENCY_KEY_CONFLICT',
            'Idempotency key is already bound to a different rule, device, or location.',
          );
        }
        return { created: false, incident: existing, outboxEventId: null };
      }

      const incident: FacilityAlertIncidentView = {
        id: randomUUID(),
        organizationId: orgId,
        alertRuleId: command.alertRuleId,
        deviceId: command.deviceId,
        storageLocationId: command.storageLocationId,
        idempotencyKey: command.idempotencyKey,
        triggeredAt: command.triggeredAt,
        peakValueMilli: command.peakValueMilli,
        acknowledgedByUserId: null,
        acknowledgedAt: null,
        acknowledgedByMembershipId: null,
        resolvedAt: null,
        notes: command.notes,
        createdAt: new Date(),
      };
      state.incidents.push(incident);
      const outboxEventId = randomUUID();
      state.outboxEvents.push({
        id: outboxEventId,
        organizationId: orgId,
        idempotencyKey: `${orgId}:facility-alert:${incident.id}`,
        incidentId: incident.id,
      });
      return { created: true, incident, outboxEventId };
    },

    ingestEdgeTelemetryRollup: async (
      edgeAuth: AuthenticatedEdgeContext,
      command: IngestEdgeRollupCommand,
    ): Promise<IngestEdgeRollupResult> => {
      const orgId = edgeAuth.organizationId;
      const tokenLoc = state.locations.get(edgeAuth.siteLocationId);
      const targetLoc = state.locations.get(command.storageLocationId);
      if (!targetLoc || targetLoc.organizationId !== orgId) {
        throw new FacilityOsError(
          'FACILITY_RESOURCE_NOT_FOUND',
          'Target StorageLocation not found in organization.',
        );
      }
      if (!tokenLoc || tokenLoc.siteCode !== targetLoc.siteCode) {
        throw new FacilityOsError(
          'FACILITY_SITE_FORBIDDEN',
          'Cross-site telemetry rejected.',
        );
      }
      if (command.cannabisLotId) {
        const lot = state.lots.get(command.cannabisLotId);
        if (!lot || lot.organizationId !== orgId) {
          throw new FacilityOsError(
            'FACILITY_RESOURCE_NOT_FOUND',
            'CannabisLot not found in organization.',
          );
        }
      }

      if (command.idempotencyKey !== null) {
        const byKey = state.rollups.find(
          (r) =>
            r.organizationId === orgId &&
            r.idempotencyKey === command.idempotencyKey,
        );
        if (
          byKey &&
          (byKey.storageLocationId !== command.storageLocationId ||
            byKey.periodStart.getTime() !== command.periodStart.getTime() ||
            byKey.periodEnd.getTime() !== command.periodEnd.getTime())
        ) {
          throw new FacilityOsError(
            'IDEMPOTENCY_KEY_CONFLICT',
            'Idempotency key is already bound to a different room or period.',
          );
        }
      }

      const byPeriod = state.rollups.find(
        (r) =>
          r.organizationId === orgId &&
          r.storageLocationId === command.storageLocationId &&
          r.periodStart.getTime() === command.periodStart.getTime() &&
          r.periodEnd.getTime() === command.periodEnd.getTime(),
      );
      if (byPeriod) {
        return { created: false, rollup: byPeriod };
      }

      const rollup: FacilityTelemetryRollupView = {
        id: randomUUID(),
        organizationId: orgId,
        storageLocationId: command.storageLocationId,
        cannabisLotId: command.cannabisLotId,
        blueprintVersionId: command.blueprintVersionId,
        idempotencyKey: command.idempotencyKey,
        periodStart: command.periodStart,
        periodEnd: command.periodEnd,
        avgTempMilliC: command.avgTempMilliC,
        maxLightsOffRhMilliPct: command.maxLightsOffRhMilliPct,
        avgLeafVpdMilliKpa: command.avgLeafVpdMilliKpa,
        avgCo2Ppm: command.avgCo2Ppm,
        excursionCount: command.excursionCount,
        totalWhConsumed: command.totalWhConsumed,
        createdAt: new Date(),
      };
      state.rollups.push(rollup);
      return { created: true, rollup };
    },
  };

  const useCase = new IngestEdgeWebhookUseCase(store);
  return { state, tokenLookupRepo, useCase };
}

describe('Issue #27: Facility OS Edge Token Auth & Webhook Ingestion (Offline)', () => {
  let harness: ReturnType<typeof createInMemoryFacilityHarness>;
  let rawToken: string;
  let tokenHash: string;

  beforeEach(() => {
    harness = createInMemoryFacilityHarness();
    const generated = generateEdgeToken();
    rawToken = generated.rawToken;
    tokenHash = generated.tokenHash;

    harness.state.tokens.set(tokenHash, {
      tokenId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      organizationId: CANNABIS_ORG,
      siteLocationId: BROCK_SITE_ID,
      serviceUserId: EDGE_USER_ID,
      tokenHash,
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
      revokedAt: null,
    });
    harness.state.membershipState.set(`${CANNABIS_ORG}:${EDGE_USER_ID}`, {
      isActive: true,
      role: UserRole.EDGE_GATEWAY,
    });
  });

  it('hashes tokens with SHA-256, compares digests in constant time, and rejects non-/api/edge/* routes', async () => {
    expect(rawToken.startsWith(EDGE_TOKEN_PREFIX)).toBe(true);
    expect(hashEdgeToken(rawToken)).toBe(tokenHash);
    expect(timingSafeEqualHexHash(tokenHash, tokenHash.toUpperCase())).toBe(true);
    expect(timingSafeEqualHexHash(tokenHash, 'not-hex')).toBe(false);

    expect(isAllowedEdgeGatewayPath('https://erp.local/api/edge/alerts')).toBe(
      true,
    );
    expect(isAllowedEdgeGatewayPath('/api/edge/rollups')).toBe(true);
    expect(isAllowedEdgeGatewayPath('/api/salvage/parts')).toBe(false);
    expect(
      isAllowedEdgeGatewayPath('https://erp.local/api/edge/../salvage/parts'),
    ).toBe(false);
    expect(
      isAllowedEdgeGatewayPath(
        'https://erp.local/api/edge/%2e%2e/salvage/parts',
      ),
    ).toBe(false);

    expect(() =>
      assertEdgeGatewayRouteAllowed('https://erp.local/api/salvage/parts'),
    ).toThrowError(
      expect.objectContaining({
        status: 403,
        code: 'EDGE_GATEWAY_ROUTE_FORBIDDEN',
      }),
    );

    const nonEdgeReq = new Request('https://erp.local/api/cannabis/production', {
      method: 'POST',
      headers: { Authorization: `Bearer ${rawToken}` },
    });
    await expect(
      authenticateEdgeTokenRequest(nonEdgeReq, {
        repository: harness.tokenLookupRepo,
        clock: () => new Date('2026-12-01T00:00:00.000Z'),
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: 'EDGE_GATEWAY_ROUTE_FORBIDDEN',
    });
  });

  it('rejects missing, unknown, expired, revoked, and inactive-membership edge tokens cleanly', async () => {
    const fixedNow = new Date('2026-12-01T00:00:00.000Z');

    // Missing header -> 401
    await expect(
      authenticateEdgeTokenRequest(
        new Request('https://erp.local/api/edge/alerts', { method: 'POST' }),
        { repository: harness.tokenLookupRepo, clock: () => fixedNow },
      ),
    ).rejects.toMatchObject({ status: 401, code: 'EDGE_TOKEN_MISSING' });

    // Unknown token -> 401
    await expect(
      authenticateEdgeTokenRequest(
        new Request('https://erp.local/api/edge/alerts', {
          method: 'POST',
          headers: { Authorization: 'Bearer fos_edge_unknown' },
        }),
        { repository: harness.tokenLookupRepo, clock: () => fixedNow },
      ),
    ).rejects.toMatchObject({ status: 401, code: 'EDGE_TOKEN_INVALID' });

    // Expired token -> 401
    await expect(
      authenticateEdgeTokenRequest(
        new Request('https://erp.local/api/edge/alerts', {
          method: 'POST',
          headers: { Authorization: `Bearer ${rawToken}` },
        }),
        {
          repository: harness.tokenLookupRepo,
          clock: () => new Date('2027-01-01T00:00:00.000Z'),
        },
      ),
    ).rejects.toMatchObject({ status: 401, code: 'EDGE_TOKEN_EXPIRED' });

    // Revoked token -> 401
    harness.state.tokens.set(tokenHash, {
      ...harness.state.tokens.get(tokenHash)!,
      revokedAt: new Date('2026-11-30T00:00:00.000Z'),
    });
    await expect(
      authenticateEdgeTokenRequest(
        new Request('https://erp.local/api/edge/alerts', {
          method: 'POST',
          headers: { Authorization: `Bearer ${rawToken}` },
        }),
        { repository: harness.tokenLookupRepo, clock: () => fixedNow },
      ),
    ).rejects.toMatchObject({ status: 401, code: 'EDGE_TOKEN_REVOKED' });

    // Inactive / wrong role membership -> 403
    harness.state.tokens.set(tokenHash, {
      ...harness.state.tokens.get(tokenHash)!,
      revokedAt: null,
    });
    harness.state.membershipState.set(`${CANNABIS_ORG}:${EDGE_USER_ID}`, {
      isActive: false,
      role: UserRole.EDGE_GATEWAY,
    });
    await expect(
      authenticateEdgeTokenRequest(
        new Request('https://erp.local/api/edge/alerts', {
          method: 'POST',
          headers: { Authorization: `Bearer ${rawToken}` },
        }),
        { repository: harness.tokenLookupRepo, clock: () => fixedNow },
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: 'EDGE_TOKEN_MEMBERSHIP_INACTIVE',
    });
  });

  it('ingests alert incidents idempotently (201 -> 200), prevents duplicate outbox, and rejects 409/422 mismatches', async () => {
    const fixedNow = new Date('2026-12-01T00:00:00.000Z');
    const makeAlertReq = (
      body: Record<string, unknown>,
      headers: Record<string, string> = {},
    ) =>
      new Request('https://erp.local/api/edge/alerts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rawToken}`,
          ...headers,
        },
        body: JSON.stringify(body),
      });

    const basePayload = {
      alertRuleId: RULE_ID,
      deviceId: DEVICE_ID,
      storageLocationId: BROCK_PROP_ID,
      idempotencyKey: 'ha-alert-2026-12-01-001',
      triggeredAt: '2026-12-01T04:15:00.000Z',
      peakValueMilli: 82_500,
      notes: 'Lights-off RH excursion',
    };

    // 1. First call -> 201 + 1 tenant-namespaced OutboxEvent
    const res1 = await handleEdgeAlertsPost(makeAlertReq(basePayload), {
      authDeps: { repository: harness.tokenLookupRepo, clock: () => fixedNow },
      useCase: harness.useCase,
    });
    expect(res1.status).toBe(201);
    expect(res1.headers.get('cache-control')).toContain('no-store');
    const json1 = (await res1.json()) as IngestEdgeAlertResult;
    expect(json1.created).toBe(true);
    expect(harness.state.incidents).toHaveLength(1);
    expect(harness.state.outboxEvents).toHaveLength(1);
    expect(harness.state.outboxEvents[0]?.idempotencyKey).toBe(
      `${CANNABIS_ORG}:facility-alert:${json1.incident.id}`,
    );

    // 2. Identical retry -> 200 + zero duplicate incident/outbox
    const res2 = await handleEdgeAlertsPost(makeAlertReq(basePayload), {
      authDeps: { repository: harness.tokenLookupRepo, clock: () => fixedNow },
      useCase: harness.useCase,
    });
    expect(res2.status).toBe(200);
    const json2 = (await res2.json()) as IngestEdgeAlertResult;
    expect(json2.created).toBe(false);
    expect(json2.incident.id).toBe(json1.incident.id);
    expect(harness.state.incidents).toHaveLength(1);
    expect(harness.state.outboxEvents).toHaveLength(1);

    // 3. Reused idempotencyKey bound to a different rule/device/location -> 409 IDEMPOTENCY_KEY_CONFLICT
    const otherRuleId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    harness.state.rules.set(otherRuleId, {
      id: otherRuleId,
      organizationId: CANNABIS_ORG,
      storageLocationId: BROCK_PROP_ID,
      name: 'High Temp',
      metric: FacilityAlertMetric.TEMP_C,
      severity: FacilityAlertSeverity.WARN,
    });
    const conflictRes = await handleEdgeAlertsPost(
      makeAlertReq({ ...basePayload, alertRuleId: otherRuleId }),
      {
        authDeps: { repository: harness.tokenLookupRepo, clock: () => fixedNow },
        useCase: harness.useCase,
      },
    );
    expect(conflictRes.status).toBe(409);
    const conflictJson = (await conflictRes.json()) as {
      error: { code: string };
    };
    expect(conflictJson.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

    // 4. Cross-room rule/device mismatch -> 422 FACILITY_LOCATION_CONSISTENCY_MISMATCH
    const room115DeviceId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    harness.state.devices.set(room115DeviceId, {
      id: room115DeviceId,
      organizationId: CANNABIS_ORG,
      storageLocationId: BROCK_ROOM_115_ID,
    });
    const mismatchRes = await handleEdgeAlertsPost(
      makeAlertReq({
        ...basePayload,
        idempotencyKey: 'ha-alert-mismatch-001',
        deviceId: room115DeviceId,
      }),
      {
        authDeps: { repository: harness.tokenLookupRepo, clock: () => fixedNow },
        useCase: harness.useCase,
      },
    );
    expect(mismatchRes.status).toBe(422);
    expect(((await mismatchRes.json()) as { error: { code: string } }).error.code).toBe(
      'FACILITY_LOCATION_CONSISTENCY_MISMATCH',
    );

    // 5. Float value & header/body mismatch -> 400
    const floatRes = await handleEdgeAlertsPost(
      makeAlertReq({ ...basePayload, peakValueMilli: 82.5 }),
      {
        authDeps: { repository: harness.tokenLookupRepo, clock: () => fixedNow },
        useCase: harness.useCase,
      },
    );
    expect(floatRes.status).toBe(400);

    const headerMismatchRes = await handleEdgeAlertsPost(
      makeAlertReq(basePayload, { 'Idempotency-Key': 'different-key' }),
      {
        authDeps: { repository: harness.tokenLookupRepo, clock: () => fixedNow },
        useCase: harness.useCase,
      },
    );
    expect(headerMismatchRes.status).toBe(400);
  });

  it('ingests telemetry rollups with nullable lights-off RH and optional CannabisLot idempotently and rejects 409 conflicts', async () => {
    const fixedNow = new Date('2026-12-01T00:00:00.000Z');
    const makeRollupReq = (body: Record<string, unknown>) =>
      new Request('https://erp.local/api/edge/rollups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rawToken}`,
        },
        body: JSON.stringify(body),
      });

    // 24/0 propagation room: maxLightsOffRhMilliPct = null, cannabisLotId = LOT_ID
    const propRollup = {
      storageLocationId: BROCK_PROP_ID,
      cannabisLotId: LOT_ID,
      idempotencyKey: 'rollup-prop-2026-12-01',
      periodStart: '2026-12-01T00:00:00.000Z',
      periodEnd: '2026-12-02T00:00:00.000Z',
      avgTempMilliC: 24_500,
      maxLightsOffRhMilliPct: null,
      avgLeafVpdMilliKpa: 950,
      avgCo2Ppm: 800,
      excursionCount: 0,
      totalWhConsumed: 18_400,
    };

    const res1 = await handleEdgeRollupsPost(makeRollupReq(propRollup), {
      authDeps: { repository: harness.tokenLookupRepo, clock: () => fixedNow },
      useCase: harness.useCase,
    });
    expect(res1.status).toBe(201);
    const json1 = (await res1.json()) as IngestEdgeRollupResult;
    expect(json1.created).toBe(true);
    expect(json1.rollup.maxLightsOffRhMilliPct).toBeNull();
    expect(json1.rollup.cannabisLotId).toBe(LOT_ID);

    // Retry with identical period/room -> 200 deduplicated
    const res2 = await handleEdgeRollupsPost(makeRollupReq(propRollup), {
      authDeps: { repository: harness.tokenLookupRepo, clock: () => fixedNow },
      useCase: harness.useCase,
    });
    expect(res2.status).toBe(200);
    const json2 = (await res2.json()) as IngestEdgeRollupResult;
    expect(json2.created).toBe(false);
    expect(json2.rollup.id).toBe(json1.rollup.id);

    // Reused idempotencyKey for a different room/period -> 409 IDEMPOTENCY_KEY_CONFLICT
    const conflictRes = await handleEdgeRollupsPost(
      makeRollupReq({
        ...propRollup,
        storageLocationId: BROCK_ROOM_115_ID,
        cannabisLotId: null,
      }),
      {
        authDeps: { repository: harness.tokenLookupRepo, clock: () => fixedNow },
        useCase: harness.useCase,
      },
    );
    expect(conflictRes.status).toBe(409);

    // Invalid period (periodEnd <= periodStart) -> 422
    const badPeriodRes = await handleEdgeRollupsPost(
      makeRollupReq({
        ...propRollup,
        idempotencyKey: 'rollup-bad-period',
        periodEnd: propRollup.periodStart,
      }),
      {
        authDeps: { repository: harness.tokenLookupRepo, clock: () => fixedNow },
        useCase: harness.useCase,
      },
    );
    expect(badPeriodRes.status).toBe(422);

    // Cross-site location -> 403
    const crossSiteRes = await handleEdgeRollupsPost(
      makeRollupReq({
        ...propRollup,
        storageLocationId: KEMP_SITE_ID,
        cannabisLotId: null,
        idempotencyKey: 'rollup-cross-site',
      }),
      {
        authDeps: { repository: harness.tokenLookupRepo, clock: () => fixedNow },
        useCase: harness.useCase,
      },
    );
    expect([403, 404]).toContain(crossSiteRes.status);
  });

  it('maps concurrent TenantContextError(TENANT_CONTEXT_UNAUTHORIZED) to HTTP 403 EDGE_TOKEN_MEMBERSHIP_INACTIVE', async () => {
    const fixedNow = new Date('2026-12-01T00:00:00.000Z');
    const unauthorizedStore: FacilityOsIngestionStore = {
      async ingestEdgeAlertIncident() {
        throw new TenantContextError(
          'TENANT_CONTEXT_UNAUTHORIZED',
          'Membership revoked mid-flight.',
        );
      },
      async ingestEdgeTelemetryRollup() {
        throw new TenantContextError(
          'TENANT_CONTEXT_UNAUTHORIZED',
          'Membership revoked mid-flight.',
        );
      },
    };

    const res = await handleEdgeAlertsPost(
      new Request('https://erp.local/api/edge/alerts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rawToken}`,
        },
        body: JSON.stringify({
          alertRuleId: RULE_ID,
          deviceId: DEVICE_ID,
          storageLocationId: BROCK_PROP_ID,
          idempotencyKey: 'ha-alert-concurrent-revoke',
          triggeredAt: '2026-12-01T01:00:00.000Z',
          peakValueMilli: 80_000,
        }),
      }),
      {
        authDeps: { repository: harness.tokenLookupRepo, clock: () => fixedNow },
        useCase: new IngestEdgeWebhookUseCase(unauthorizedStore),
      },
    );

    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'EDGE_TOKEN_MEMBERSHIP_INACTIVE',
    );
  });
});
