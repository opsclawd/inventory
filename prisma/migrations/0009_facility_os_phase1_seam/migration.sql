-- Issue #27: Thin Phase 1 Facility OS Telemetry & Alert Seam (@@schema("facility"))
-- Introduces EDGE_GATEWAY UserRole, facility schema + 5 FORCE-RLS tables,
-- composite intra-tenant FKs, least-privilege erp_app_user grants,
-- SECURITY DEFINER edge-token bootstrap resolver, and AS RESTRICTIVE EDGE_GATEWAY containment.

-- 0. Pre-flight assertion: Migration MUST execute as a BYPASSRLS or SUPERUSER owner
--    so SECURITY DEFINER helpers cannot recurse under FORCE ROW LEVEL SECURITY.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND (rolsuper = true OR rolbypassrls = true)
  ) THEN
    RAISE EXCEPTION 'Migration must execute via DIRECT_URL as a BYPASSRLS or SUPERUSER owner so SECURITY DEFINER RLS helpers cannot recurse under FORCE ROW LEVEL SECURITY.';
  END IF;
END $$;

-- 1. Extend shared.UserRole enum (compare via text in this migration to avoid SQLSTATE 55P04)
ALTER TYPE "shared"."UserRole" ADD VALUE IF NOT EXISTS 'EDGE_GATEWAY';

-- 2. Create facility schema with locked-down schema ACLs
CREATE SCHEMA IF NOT EXISTS "facility";
REVOKE ALL ON SCHEMA "facility" FROM PUBLIC;
REVOKE CREATE ON SCHEMA "facility" FROM erp_app_user;
GRANT USAGE ON SCHEMA "facility" TO erp_app_user;

-- 3. Create facility enums
CREATE TYPE "facility"."FacilityDeviceType" AS ENUM (
  'CLIMATE_SENSOR',
  'LEAK_SENSOR',
  'SUBSTRATE_PROBE',
  'VALVE_CONTROLLER',
  'PLC_GATEWAY'
);

CREATE TYPE "facility"."FacilityDeviceProtocol" AS ENUM (
  'LORAWAN_MQTT',
  'MODBUS_TCP',
  'HTTP_REST'
);

CREATE TYPE "facility"."FacilityDeviceStatus" AS ENUM (
  'ACTIVE',
  'OFFLINE',
  'MAINTENANCE',
  'DECOMMISSIONED'
);

CREATE TYPE "facility"."FacilityAlertMetric" AS ENUM (
  'TEMP_C',
  'RH_PCT',
  'LEAF_VPD_KPA',
  'CO2_PPM',
  'LEAK_DETECTED',
  'VWC_PCT'
);

CREATE TYPE "facility"."FacilityAlertConditionWindow" AS ENUM (
  'ALWAYS',
  'LIGHTS_ON',
  'LIGHTS_OFF'
);

CREATE TYPE "facility"."FacilityAlertSeverity" AS ENUM (
  'WARN',
  'CRITICAL'
);

-- 4. Create facility tables
CREATE TABLE "facility"."FacilityDevice" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "storageLocationId" UUID NOT NULL,
    "deviceType" "facility"."FacilityDeviceType" NOT NULL,
    "protocol" "facility"."FacilityDeviceProtocol" NOT NULL,
    "externalDeviceId" TEXT NOT NULL,
    "displayName" TEXT,
    "calibrationOffsetJson" JSONB,
    "heartbeatTimeoutSec" INTEGER NOT NULL DEFAULT 300,
    "status" "facility"."FacilityDeviceStatus" NOT NULL DEFAULT 'ACTIVE',
    "lastSeenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FacilityDevice_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "facility"."FacilityAlertRule" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "storageLocationId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "metric" "facility"."FacilityAlertMetric" NOT NULL,
    "conditionWindow" "facility"."FacilityAlertConditionWindow" NOT NULL DEFAULT 'ALWAYS',
    "minMilli" INTEGER,
    "maxMilli" INTEGER,
    "sustainedSec" INTEGER NOT NULL DEFAULT 60,
    "severity" "facility"."FacilityAlertSeverity" NOT NULL DEFAULT 'WARN',
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FacilityAlertRule_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "facility"."FacilityAlertIncident" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "alertRuleId" UUID NOT NULL,
    "deviceId" UUID NOT NULL,
    "storageLocationId" UUID NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "triggeredAt" TIMESTAMP(3) NOT NULL,
    "peakValueMilli" INTEGER NOT NULL,
    "acknowledgedByUserId" UUID,
    "resolvedAt" TIMESTAMP(3),
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FacilityAlertIncident_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "facility"."FacilityTelemetryRollup" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "storageLocationId" UUID NOT NULL,
    "cannabisLotId" UUID,
    "blueprintVersionId" UUID,
    "idempotencyKey" TEXT,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "avgTempMilliC" INTEGER NOT NULL,
    "maxLightsOffRhMilliPct" INTEGER,
    "avgLeafVpdMilliKpa" INTEGER NOT NULL,
    "avgCo2Ppm" INTEGER,
    "excursionCount" INTEGER NOT NULL DEFAULT 0,
    "totalWhConsumed" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FacilityTelemetryRollup_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "facility"."FacilityEdgeToken" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "siteLocationId" UUID NOT NULL,
    "serviceUserId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FacilityEdgeToken_pkey" PRIMARY KEY ("id")
);

-- 5. Indexes & composite unique constraints
CREATE UNIQUE INDEX "FacilityDevice_organizationId_id_key"
  ON "facility"."FacilityDevice"("organizationId", "id");
CREATE UNIQUE INDEX "FacilityDevice_organizationId_externalDeviceId_key"
  ON "facility"."FacilityDevice"("organizationId", "externalDeviceId");
CREATE INDEX "FacilityDevice_organizationId_storageLocationId_idx"
  ON "facility"."FacilityDevice"("organizationId", "storageLocationId");
CREATE INDEX "FacilityDevice_organizationId_status_idx"
  ON "facility"."FacilityDevice"("organizationId", "status");

CREATE UNIQUE INDEX "FacilityAlertRule_organizationId_id_key"
  ON "facility"."FacilityAlertRule"("organizationId", "id");
CREATE INDEX "FacilityAlertRule_organizationId_storageLocationId_metric_idx"
  ON "facility"."FacilityAlertRule"("organizationId", "storageLocationId", "metric");
CREATE INDEX "FacilityAlertRule_organizationId_isEnabled_idx"
  ON "facility"."FacilityAlertRule"("organizationId", "isEnabled");

CREATE UNIQUE INDEX "FacilityAlertIncident_organizationId_id_key"
  ON "facility"."FacilityAlertIncident"("organizationId", "id");
CREATE UNIQUE INDEX "FacilityAlertIncident_organizationId_idempotencyKey_key"
  ON "facility"."FacilityAlertIncident"("organizationId", "idempotencyKey");
CREATE INDEX "FacilityAlertIncident_org_loc_triggeredAt_idx"
  ON "facility"."FacilityAlertIncident"("organizationId", "storageLocationId", "triggeredAt");
CREATE INDEX "FacilityAlertIncident_organizationId_resolvedAt_idx"
  ON "facility"."FacilityAlertIncident"("organizationId", "resolvedAt");
CREATE INDEX "FacilityAlertIncident_organizationId_acknowledgedByUserId_idx"
  ON "facility"."FacilityAlertIncident"("organizationId", "acknowledgedByUserId");

CREATE UNIQUE INDEX "FacilityTelemetryRollup_organizationId_id_key"
  ON "facility"."FacilityTelemetryRollup"("organizationId", "id");
CREATE UNIQUE INDEX "FacilityTelemetryRollup_org_loc_period_key"
  ON "facility"."FacilityTelemetryRollup"("organizationId", "storageLocationId", "periodStart", "periodEnd");
CREATE UNIQUE INDEX "FacilityTelemetryRollup_organizationId_idempotencyKey_key"
  ON "facility"."FacilityTelemetryRollup"("organizationId", "idempotencyKey");
CREATE INDEX "FacilityTelemetryRollup_organizationId_cannabisLotId_period_idx"
  ON "facility"."FacilityTelemetryRollup"("organizationId", "cannabisLotId", "periodStart");
CREATE INDEX "FacilityTelemetryRollup_organizationId_periodStart_idx"
  ON "facility"."FacilityTelemetryRollup"("organizationId", "periodStart");

CREATE UNIQUE INDEX "FacilityEdgeToken_tokenHash_key"
  ON "facility"."FacilityEdgeToken"("tokenHash");
CREATE UNIQUE INDEX "FacilityEdgeToken_organizationId_id_key"
  ON "facility"."FacilityEdgeToken"("organizationId", "id");
CREATE INDEX "FacilityEdgeToken_organizationId_siteLocationId_idx"
  ON "facility"."FacilityEdgeToken"("organizationId", "siteLocationId");
CREATE INDEX "FacilityEdgeToken_organizationId_serviceUserId_idx"
  ON "facility"."FacilityEdgeToken"("organizationId", "serviceUserId");

-- 6. Composite intra-tenant foreign keys (ON DELETE RESTRICT ON UPDATE CASCADE)
ALTER TABLE "facility"."FacilityDevice"
  ADD CONSTRAINT "FacilityDevice_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "shared"."Organization"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityDevice"
  ADD CONSTRAINT "FacilityDevice_organizationId_storageLocationId_fkey"
  FOREIGN KEY ("organizationId", "storageLocationId") REFERENCES "shared"."StorageLocation"("organizationId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityAlertRule"
  ADD CONSTRAINT "FacilityAlertRule_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "shared"."Organization"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityAlertRule"
  ADD CONSTRAINT "FacilityAlertRule_organizationId_storageLocationId_fkey"
  FOREIGN KEY ("organizationId", "storageLocationId") REFERENCES "shared"."StorageLocation"("organizationId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityAlertIncident"
  ADD CONSTRAINT "FacilityAlertIncident_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "shared"."Organization"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityAlertIncident"
  ADD CONSTRAINT "FacilityAlertIncident_organizationId_alertRuleId_fkey"
  FOREIGN KEY ("organizationId", "alertRuleId") REFERENCES "facility"."FacilityAlertRule"("organizationId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityAlertIncident"
  ADD CONSTRAINT "FacilityAlertIncident_organizationId_deviceId_fkey"
  FOREIGN KEY ("organizationId", "deviceId") REFERENCES "facility"."FacilityDevice"("organizationId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityAlertIncident"
  ADD CONSTRAINT "FacilityAlertIncident_organizationId_storageLocationId_fkey"
  FOREIGN KEY ("organizationId", "storageLocationId") REFERENCES "shared"."StorageLocation"("organizationId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityAlertIncident"
  ADD CONSTRAINT "FacilityAlertIncident_organizationId_acknowledgedByUserId_fkey"
  FOREIGN KEY ("organizationId", "acknowledgedByUserId") REFERENCES "shared"."OrganizationMembership"("organizationId", "userId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityTelemetryRollup"
  ADD CONSTRAINT "FacilityTelemetryRollup_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "shared"."Organization"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityTelemetryRollup"
  ADD CONSTRAINT "FacilityTelemetryRollup_organizationId_storageLocationId_fkey"
  FOREIGN KEY ("organizationId", "storageLocationId") REFERENCES "shared"."StorageLocation"("organizationId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityTelemetryRollup"
  ADD CONSTRAINT "FacilityTelemetryRollup_organizationId_cannabisLotId_fkey"
  FOREIGN KEY ("organizationId", "cannabisLotId") REFERENCES "cannabis"."CannabisLot"("organizationId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityEdgeToken"
  ADD CONSTRAINT "FacilityEdgeToken_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "shared"."Organization"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityEdgeToken"
  ADD CONSTRAINT "FacilityEdgeToken_organizationId_siteLocationId_fkey"
  FOREIGN KEY ("organizationId", "siteLocationId") REFERENCES "shared"."StorageLocation"("organizationId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityEdgeToken"
  ADD CONSTRAINT "FacilityEdgeToken_organizationId_serviceUserId_fkey"
  FOREIGN KEY ("organizationId", "serviceUserId") REFERENCES "shared"."OrganizationMembership"("organizationId", "userId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- 7. Named CHECK constraints
ALTER TABLE "facility"."FacilityDevice"
  ADD CONSTRAINT "facility_device_bounds_check" CHECK (
    length(btrim("externalDeviceId")) > 0
    AND "heartbeatTimeoutSec" >= 1
    AND "heartbeatTimeoutSec" <= 86400
  );

ALTER TABLE "facility"."FacilityAlertRule"
  ADD CONSTRAINT "facility_alert_rule_bounds_check" CHECK (
    length(btrim("name")) > 0
    AND ("minMilli" IS NOT NULL OR "maxMilli" IS NOT NULL)
    AND ("minMilli" IS NULL OR "maxMilli" IS NULL OR "minMilli" <= "maxMilli")
    AND "sustainedSec" >= 0
    AND "sustainedSec" <= 86400
  );

ALTER TABLE "facility"."FacilityAlertIncident"
  ADD CONSTRAINT "facility_alert_incident_integrity_check" CHECK (
    length(btrim("idempotencyKey")) > 0
    AND ("resolvedAt" IS NULL OR "resolvedAt" >= "triggeredAt")
  );

ALTER TABLE "facility"."FacilityTelemetryRollup"
  ADD CONSTRAINT "facility_telemetry_rollup_bounds_check" CHECK (
    "periodEnd" > "periodStart"
    AND ("idempotencyKey" IS NULL OR length(btrim("idempotencyKey")) > 0)
    AND "avgTempMilliC" >= -50000
    AND "avgTempMilliC" <= 100000
    AND ("maxLightsOffRhMilliPct" IS NULL OR ("maxLightsOffRhMilliPct" >= 0 AND "maxLightsOffRhMilliPct" <= 100000))
    AND "avgLeafVpdMilliKpa" >= 0
    AND "avgLeafVpdMilliKpa" <= 15000
    AND ("avgCo2Ppm" IS NULL OR ("avgCo2Ppm" >= 0 AND "avgCo2Ppm" <= 50000))
    AND "excursionCount" >= 0
    AND ("totalWhConsumed" IS NULL OR "totalWhConsumed" >= 0)
  );

ALTER TABLE "facility"."FacilityEdgeToken"
  ADD CONSTRAINT "facility_edge_token_integrity_check" CHECK (
    "tokenHash" ~ '^[0-9a-f]{64}$'
    AND length(btrim("label")) > 0
    AND ("expiresAt" IS NULL OR "expiresAt" > "createdAt")
  );

-- 8. Explicit least-privilege grants for erp_app_user (REVOKE first; column-restricted UPDATE on audit/token tables)
REVOKE ALL ON TABLE "facility"."FacilityDevice" FROM PUBLIC, erp_app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "facility"."FacilityDevice" TO erp_app_user;

REVOKE ALL ON TABLE "facility"."FacilityAlertRule" FROM PUBLIC, erp_app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "facility"."FacilityAlertRule" TO erp_app_user;

REVOKE ALL ON TABLE "facility"."FacilityAlertIncident" FROM PUBLIC, erp_app_user;
GRANT SELECT, INSERT ON TABLE "facility"."FacilityAlertIncident" TO erp_app_user;
GRANT UPDATE ("acknowledgedByUserId", "resolvedAt", "notes") ON TABLE "facility"."FacilityAlertIncident" TO erp_app_user;

REVOKE ALL ON TABLE "facility"."FacilityTelemetryRollup" FROM PUBLIC, erp_app_user;
GRANT SELECT, INSERT ON TABLE "facility"."FacilityTelemetryRollup" TO erp_app_user;

REVOKE ALL ON TABLE "facility"."FacilityEdgeToken" FROM PUBLIC, erp_app_user;
GRANT SELECT, INSERT ON TABLE "facility"."FacilityEdgeToken" TO erp_app_user;
GRANT UPDATE ("lastUsedAt", "revokedAt", "expiresAt", "label", "updatedAt") ON TABLE "facility"."FacilityEdgeToken" TO erp_app_user;

-- 9. ENABLE + FORCE ROW LEVEL SECURITY & tenant isolation policies on all 5 facility.* tables
ALTER TABLE "facility"."FacilityDevice" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "facility"."FacilityDevice" FORCE ROW LEVEL SECURITY;

ALTER TABLE "facility"."FacilityAlertRule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "facility"."FacilityAlertRule" FORCE ROW LEVEL SECURITY;

ALTER TABLE "facility"."FacilityAlertIncident" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "facility"."FacilityAlertIncident" FORCE ROW LEVEL SECURITY;

ALTER TABLE "facility"."FacilityTelemetryRollup" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "facility"."FacilityTelemetryRollup" FORCE ROW LEVEL SECURITY;

ALTER TABLE "facility"."FacilityEdgeToken" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "facility"."FacilityEdgeToken" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_facility_device ON "facility"."FacilityDevice"
  USING ("organizationId" = "shared"."current_org_id"())
  WITH CHECK ("organizationId" = "shared"."current_org_id"());

CREATE POLICY tenant_isolation_facility_alert_rule ON "facility"."FacilityAlertRule"
  USING ("organizationId" = "shared"."current_org_id"())
  WITH CHECK ("organizationId" = "shared"."current_org_id"());

CREATE POLICY tenant_isolation_facility_alert_incident ON "facility"."FacilityAlertIncident"
  USING ("organizationId" = "shared"."current_org_id"())
  WITH CHECK ("organizationId" = "shared"."current_org_id"());

CREATE POLICY tenant_isolation_facility_telemetry_rollup ON "facility"."FacilityTelemetryRollup"
  USING ("organizationId" = "shared"."current_org_id"())
  WITH CHECK ("organizationId" = "shared"."current_org_id"());

-- FacilityEdgeToken: strictly scoped to ARCHITECT_CFO or own EDGE_GATEWAY serviceUserId
CREATE POLICY tenant_select_facility_edge_token ON "facility"."FacilityEdgeToken"
  FOR SELECT USING (
    "organizationId" = "shared"."current_org_id"()
    AND (
      "shared"."current_role"() = 'ARCHITECT_CFO'
      OR (
        "shared"."current_role"() = 'EDGE_GATEWAY'
        AND "serviceUserId" = "shared"."current_user_id"()
      )
    )
  );

CREATE POLICY tenant_insert_facility_edge_token_cfo ON "facility"."FacilityEdgeToken"
  FOR INSERT WITH CHECK (
    "organizationId" = "shared"."current_org_id"()
    AND "shared"."current_role"() = 'ARCHITECT_CFO'
  );

CREATE POLICY tenant_update_facility_edge_token ON "facility"."FacilityEdgeToken"
  FOR UPDATE
  USING (
    "organizationId" = "shared"."current_org_id"()
    AND (
      "shared"."current_role"() = 'ARCHITECT_CFO'
      OR (
        "shared"."current_role"() = 'EDGE_GATEWAY'
        AND "serviceUserId" = "shared"."current_user_id"()
      )
    )
  )
  WITH CHECK (
    "organizationId" = "shared"."current_org_id"()
    AND (
      "shared"."current_role"() = 'ARCHITECT_CFO'
      OR (
        "shared"."current_role"() = 'EDGE_GATEWAY'
        AND "serviceUserId" = "shared"."current_user_id"()
      )
    )
  );

-- 10. SECURITY DEFINER bootstrap resolver for incoming Bearer SHA-256 hashes (fails closed in any active user/org ctx)
CREATE OR REPLACE FUNCTION "facility"."resolve_edge_token_by_hash"(p_token_hash text)
RETURNS TABLE (
  "tokenId" uuid,
  "organizationId" uuid,
  "siteLocationId" uuid,
  "serviceUserId" uuid,
  "tokenHash" text,
  "expiresAt" timestamp(3),
  "revokedAt" timestamp(3)
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT
    t."id" AS "tokenId",
    t."organizationId",
    t."siteLocationId",
    t."serviceUserId",
    t."tokenHash",
    t."expiresAt",
    t."revokedAt"
  FROM "facility"."FacilityEdgeToken" t
  WHERE "shared"."current_org_id"() IS NULL
    AND "shared"."current_user_id"() IS NULL
    AND p_token_hash IS NOT NULL
    AND p_token_hash ~ '^[0-9a-f]{64}$'
    AND t."tokenHash" = p_token_hash
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION "facility"."resolve_edge_token_by_hash"(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "facility"."resolve_edge_token_by_hash"(text) TO erp_app_user;

-- 11. Immutability & lifecycle triggers
CREATE OR REPLACE FUNCTION "facility"."prevent_alert_incident_core_mutation"() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId"
     OR NEW."alertRuleId" IS DISTINCT FROM OLD."alertRuleId"
     OR NEW."deviceId" IS DISTINCT FROM OLD."deviceId"
     OR NEW."storageLocationId" IS DISTINCT FROM OLD."storageLocationId"
     OR NEW."idempotencyKey" IS DISTINCT FROM OLD."idempotencyKey"
     OR NEW."triggeredAt" IS DISTINCT FROM OLD."triggeredAt"
     OR NEW."peakValueMilli" IS DISTINCT FROM OLD."peakValueMilli"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
  THEN
    RAISE EXCEPTION 'Core immutable fields on FacilityAlertIncident cannot be altered after creation.';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION "facility"."prevent_alert_incident_core_mutation"() FROM PUBLIC;

CREATE TRIGGER lock_facility_alert_incident_delete
  BEFORE DELETE ON "facility"."FacilityAlertIncident"
  FOR EACH ROW EXECUTE FUNCTION "shared"."prevent_audit_tampering"();

CREATE TRIGGER lock_facility_alert_incident_immutable_cols
  BEFORE UPDATE ON "facility"."FacilityAlertIncident"
  FOR EACH ROW EXECUTE FUNCTION "facility"."prevent_alert_incident_core_mutation"();

CREATE TRIGGER lock_facility_telemetry_rollup
  BEFORE UPDATE OR DELETE ON "facility"."FacilityTelemetryRollup"
  FOR EACH ROW EXECUTE FUNCTION "shared"."prevent_audit_tampering"();

CREATE OR REPLACE FUNCTION "facility"."guard_facility_edge_token_lifecycle"() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_is_edge_gateway_member boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT EXISTS (
      SELECT 1
      FROM "shared"."OrganizationMembership" m
      WHERE m."organizationId" = NEW."organizationId"
        AND m."userId" = NEW."serviceUserId"
        AND m."role"::text = 'EDGE_GATEWAY'
    ) INTO v_is_edge_gateway_member;

    IF NOT v_is_edge_gateway_member THEN
      RAISE EXCEPTION 'FacilityEdgeToken serviceUserId (%) must hold an EDGE_GATEWAY OrganizationMembership in organization (%)',
        NEW."serviceUserId", NEW."organizationId";
    END IF;
    RETURN NEW;
  END IF;

  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."organizationId" IS DISTINCT FROM OLD."organizationId"
     OR NEW."siteLocationId" IS DISTINCT FROM OLD."siteLocationId"
     OR NEW."serviceUserId" IS DISTINCT FROM OLD."serviceUserId"
     OR NEW."tokenHash" IS DISTINCT FROM OLD."tokenHash"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
  THEN
    RAISE EXCEPTION 'Immutable columns on FacilityEdgeToken cannot be altered.';
  END IF;

  IF "shared"."current_role"() = 'EDGE_GATEWAY' THEN
    IF NEW."revokedAt" IS DISTINCT FROM OLD."revokedAt"
       OR NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt"
       OR NEW."label" IS DISTINCT FROM OLD."label"
    THEN
      RAISE EXCEPTION 'EDGE_GATEWAY cannot modify FacilityEdgeToken lifecycle/revocation fields.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION "facility"."guard_facility_edge_token_lifecycle"() FROM PUBLIC;

CREATE TRIGGER guard_facility_edge_token_lifecycle
  BEFORE INSERT OR UPDATE ON "facility"."FacilityEdgeToken"
  FOR EACH ROW EXECUTE FUNCTION "facility"."guard_facility_edge_token_lifecycle"();

CREATE TRIGGER lock_facility_edge_token_delete
  BEFORE DELETE ON "facility"."FacilityEdgeToken"
  FOR EACH ROW EXECUTE FUNCTION "shared"."prevent_audit_tampering"();

-- 12. Database-layer EDGE_GATEWAY blast-radius containment (null-safe AS RESTRICTIVE policies)

-- cannabis.* statutory tables (7 non-lot tables: complete FOR ALL isolation from EDGE_GATEWAY)
CREATE POLICY edge_gateway_deny_all_cannabis_strain ON "cannabis"."CannabisStrain"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_production_run ON "cannabis"."ProductionRun"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_production_run_input ON "cannabis"."ProductionRunInput"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_production_run_output ON "cannabis"."ProductionRunOutput"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_cannabis_destruction ON "cannabis"."CannabisDestructionLog"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_canonical_inventory_event ON "cannabis"."CanonicalInventoryEvent"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_lab_coa_record ON "cannabis"."LabCoaRecord"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

-- cannabis.CannabisLot: deny INSERT/UPDATE/DELETE for EDGE_GATEWAY while preserving read-only SELECT for rollup lot FK checks
CREATE POLICY edge_gateway_deny_insert_cannabis_lot ON "cannabis"."CannabisLot"
  AS RESTRICTIVE FOR INSERT
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_update_cannabis_lot ON "cannabis"."CannabisLot"
  AS RESTRICTIVE FOR UPDATE
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_delete_cannabis_lot ON "cannabis"."CannabisLot"
  AS RESTRICTIVE FOR DELETE
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

-- salvage.* (all 12 tables: complete FOR ALL isolation from EDGE_GATEWAY)
CREATE POLICY edge_gateway_deny_all_vehicle ON "salvage"."Vehicle"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_part ON "salvage"."Part"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_scrap_component_log ON "salvage"."ScrapComponentLog"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_shipment ON "salvage"."Shipment"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_shipment_pallet ON "salvage"."ShipmentPallet"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_pre_order_wish_list ON "salvage"."PreOrderWishList"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_b2b_reservation ON "salvage"."B2BReservation"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_sale_transaction ON "salvage"."SaleTransaction"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_sale_part_item ON "salvage"."SaleTransactionPartItem"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_sale_vehicle_item ON "salvage"."SaleTransactionVehicleItem"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_cycle_count_task ON "salvage"."CycleCountTask"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_currency_settlement ON "salvage"."CurrencySettlement"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

-- shared.* containment
CREATE POLICY edge_gateway_deny_all_expense ON "shared"."Expense"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_cash_custody_transfer ON "shared"."CashCustodyTransfer"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_custody_event ON "shared"."CustodyEvent"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_all_audit_log ON "shared"."AuditLog"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_insert_storage_location ON "shared"."StorageLocation"
  AS RESTRICTIVE FOR INSERT
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_update_storage_location ON "shared"."StorageLocation"
  AS RESTRICTIVE FOR UPDATE
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_delete_storage_location ON "shared"."StorageLocation"
  AS RESTRICTIVE FOR DELETE
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_update_outbox_event ON "shared"."OutboxEvent"
  AS RESTRICTIVE FOR UPDATE
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_delete_outbox_event ON "shared"."OutboxEvent"
  AS RESTRICTIVE FOR DELETE
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_update_user ON "shared"."User"
  AS RESTRICTIVE FOR UPDATE
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

-- facility.* write containment for EDGE_GATEWAY (devices, rules, incident acks)
CREATE POLICY edge_gateway_deny_insert_facility_device ON "facility"."FacilityDevice"
  AS RESTRICTIVE FOR INSERT
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_update_facility_device ON "facility"."FacilityDevice"
  AS RESTRICTIVE FOR UPDATE
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_delete_facility_device ON "facility"."FacilityDevice"
  AS RESTRICTIVE FOR DELETE
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_insert_facility_alert_rule ON "facility"."FacilityAlertRule"
  AS RESTRICTIVE FOR INSERT
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_update_facility_alert_rule ON "facility"."FacilityAlertRule"
  AS RESTRICTIVE FOR UPDATE
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_delete_facility_alert_rule ON "facility"."FacilityAlertRule"
  AS RESTRICTIVE FOR DELETE
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

CREATE POLICY edge_gateway_deny_update_facility_alert_incident ON "facility"."FacilityAlertIncident"
  AS RESTRICTIVE FOR UPDATE
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');
