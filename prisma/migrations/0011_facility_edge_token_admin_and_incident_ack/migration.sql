-- Issue #40 (Issue 21): Edge Token Admin UI & Alert Incident Feed
-- 1. Adds acknowledgedAt and acknowledgedByMembershipId (with composite intra-tenant FK and pairing CHECK)
--    to facility."FacilityAlertIncident", plus expanded column-level UPDATE grant for erp_app_user.
-- 2. Updates facility."FacilityEdgeToken" RLS policies so both ARCHITECT_CFO and CANNABIS_QAP_COMPLIANCE
--    can manage tokens within their active organization (while EDGE_GATEWAY remains scoped to its own serviceUserId).
-- 3. Adds hardened SECURITY DEFINER helper facility."ensure_org_edge_gateway_service_user"(uuid) so CFO/QAP
--    can provision/resolve the organization's EDGE_GATEWAY service account without relaxing FORCE RLS or
--    table-level INSERT grants on shared."User" / shared."OrganizationMembership".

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

-- 1. FacilityAlertIncident: acknowledgedAt + acknowledgedByMembershipId + composite FK + pairing CHECK
ALTER TABLE "facility"."FacilityAlertIncident"
  ADD COLUMN IF NOT EXISTS "acknowledgedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "acknowledgedByMembershipId" UUID;

CREATE INDEX IF NOT EXISTS "FacilityAlertIncident_org_ack_membership_idx"
  ON "facility"."FacilityAlertIncident"("organizationId", "acknowledgedByMembershipId");

ALTER TABLE "facility"."FacilityAlertIncident"
  ADD CONSTRAINT "FacilityAlertIncident_org_ack_membership_fkey"
  FOREIGN KEY ("organizationId", "acknowledgedByMembershipId")
  REFERENCES "shared"."OrganizationMembership"("organizationId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "facility"."FacilityAlertIncident"
  ADD CONSTRAINT "FacilityAlertIncident_ack_pairing_check"
  CHECK (
    (("acknowledgedAt" IS NULL) = ("acknowledgedByMembershipId" IS NULL))
    AND ("acknowledgedByMembershipId" IS NULL OR "acknowledgedByUserId" IS NOT NULL)
  );

-- Expand column-restricted UPDATE grant on FacilityAlertIncident for erp_app_user
REVOKE UPDATE ON TABLE "facility"."FacilityAlertIncident" FROM erp_app_user;
GRANT UPDATE (
  "acknowledgedByUserId",
  "acknowledgedByMembershipId",
  "acknowledgedAt",
  "resolvedAt",
  "notes"
) ON TABLE "facility"."FacilityAlertIncident" TO erp_app_user;

-- 2. FacilityEdgeToken RLS policies: allow ARCHITECT_CFO and CANNABIS_QAP_COMPLIANCE within active org
DROP POLICY IF EXISTS tenant_select_facility_edge_token ON "facility"."FacilityEdgeToken";
CREATE POLICY tenant_select_facility_edge_token ON "facility"."FacilityEdgeToken"
  FOR SELECT USING (
    "organizationId" = "shared"."current_org_id"()
    AND (
      "shared"."current_role"() IN ('ARCHITECT_CFO', 'CANNABIS_QAP_COMPLIANCE')
      OR (
        "shared"."current_role"() = 'EDGE_GATEWAY'
        AND "serviceUserId" = "shared"."current_user_id"()
      )
    )
  );

DROP POLICY IF EXISTS tenant_insert_facility_edge_token_cfo ON "facility"."FacilityEdgeToken";
DROP POLICY IF EXISTS tenant_insert_facility_edge_token_admin ON "facility"."FacilityEdgeToken";
CREATE POLICY tenant_insert_facility_edge_token_admin ON "facility"."FacilityEdgeToken"
  FOR INSERT WITH CHECK (
    "organizationId" = "shared"."current_org_id"()
    AND "shared"."current_role"() IN ('ARCHITECT_CFO', 'CANNABIS_QAP_COMPLIANCE')
  );

DROP POLICY IF EXISTS tenant_update_facility_edge_token ON "facility"."FacilityEdgeToken";
CREATE POLICY tenant_update_facility_edge_token ON "facility"."FacilityEdgeToken"
  FOR UPDATE
  USING (
    "organizationId" = "shared"."current_org_id"()
    AND (
      "shared"."current_role"() IN ('ARCHITECT_CFO', 'CANNABIS_QAP_COMPLIANCE')
      OR (
        "shared"."current_role"() = 'EDGE_GATEWAY'
        AND "serviceUserId" = "shared"."current_user_id"()
      )
    )
  )
  WITH CHECK (
    "organizationId" = "shared"."current_org_id"()
    AND (
      "shared"."current_role"() IN ('ARCHITECT_CFO', 'CANNABIS_QAP_COMPLIANCE')
      OR (
        "shared"."current_role"() = 'EDGE_GATEWAY'
        AND "serviceUserId" = "shared"."current_user_id"()
      )
    )
  );

-- 3. Hardened SECURITY DEFINER helper to resolve or provision the org's EDGE_GATEWAY service user
CREATE OR REPLACE FUNCTION "facility"."ensure_org_edge_gateway_service_user"(
  p_service_user_id uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org_id uuid;
  v_actor_id uuid;
  v_actor_role text;
  v_org_slug text;
  v_org_active boolean;
  v_actor_membership_active boolean;
  v_actor_user_active boolean;
  v_actor_mfa_enrolled boolean;
  v_ts timestamp(3);
  v_resolved_user_id uuid;
  v_deterministic_email text;
  v_existing_user_id uuid;
  v_existing_user_active boolean;
  v_existing_user_role "shared"."UserRole";
  v_new_user_id uuid;
  v_service_email text;
BEGIN
  v_org_id := "shared"."current_org_id"();
  v_actor_id := "shared"."current_user_id"();
  v_actor_role := COALESCE("shared"."current_role"(), '');

  IF v_org_id IS NULL OR v_actor_id IS NULL THEN
    RAISE EXCEPTION 'MEMBERSHIP_REVOKED_OR_INACTIVE: Active tenant organization and user context are required.';
  END IF;

  IF v_actor_role NOT IN ('ARCHITECT_CFO', 'CANNABIS_QAP_COMPLIANCE') THEN
    RAISE EXCEPTION 'CAPABILITY_FORBIDDEN: Only ARCHITECT_CFO or CANNABIS_QAP_COMPLIANCE may provision edge gateway tokens.';
  END IF;

  -- Lock active organization to serialize concurrent service user provisioning
  SELECT o."slug", o."isActive"
  INTO v_org_slug, v_org_active
  FROM "shared"."Organization" o
  WHERE o."id" = v_org_id
  FOR UPDATE;

  IF NOT FOUND OR NOT v_org_active THEN
    RAISE EXCEPTION 'MEMBERSHIP_REVOKED_OR_INACTIVE: Active organization is unavailable.';
  END IF;

  -- Recheck live active actor membership and MFA enrollment
  SELECT m."isActive", u."isActive", u."mfaEnrolled"
  INTO v_actor_membership_active, v_actor_user_active, v_actor_mfa_enrolled
  FROM "shared"."OrganizationMembership" m
  INNER JOIN "shared"."User" u ON u."id" = m."userId"
  WHERE m."organizationId" = v_org_id
    AND m."userId" = v_actor_id
    AND m."role"::text = v_actor_role
  FOR UPDATE OF m;

  IF NOT FOUND OR NOT v_actor_membership_active OR NOT v_actor_user_active THEN
    RAISE EXCEPTION 'MEMBERSHIP_REVOKED_OR_INACTIVE: Actor membership is inactive or revoked.';
  END IF;

  IF NOT v_actor_mfa_enrolled THEN
    RAISE EXCEPTION 'MFA_ENROLLMENT_REQUIRED: Actor must have MFA enrolled to provision edge gateway tokens.';
  END IF;

  -- If explicit serviceUserId is supplied, validate it is an active EDGE_GATEWAY member in current_org_id()
  IF p_service_user_id IS NOT NULL THEN
    SELECT m."userId"
    INTO v_resolved_user_id
    FROM "shared"."OrganizationMembership" m
    INNER JOIN "shared"."User" u ON u."id" = m."userId"
    WHERE m."organizationId" = v_org_id
      AND m."userId" = p_service_user_id
      AND m."role" = 'EDGE_GATEWAY'::"shared"."UserRole"
      AND m."isActive" = true
      AND u."isActive" = true;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVALID_EDGE_SERVICE_USER: Specified serviceUserId is not an active EDGE_GATEWAY member in this organization.';
    END IF;

    RETURN v_resolved_user_id;
  END IF;

  -- 1. Reuse existing active EDGE_GATEWAY membership in current_org_id() if present
  SELECT m."userId"
  INTO v_resolved_user_id
  FROM "shared"."OrganizationMembership" m
  INNER JOIN "shared"."User" u ON u."id" = m."userId"
  WHERE m."organizationId" = v_org_id
    AND m."role" = 'EDGE_GATEWAY'::"shared"."UserRole"
    AND m."isActive" = true
    AND u."isActive" = true
  ORDER BY m."createdAt" ASC
  LIMIT 1;

  IF FOUND THEN
    RETURN v_resolved_user_id;
  END IF;

  v_ts := (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3);
  v_deterministic_email := 'edge-gateway-' || lower(v_org_slug) || '@facility.internal';

  -- 2. Check for deterministic service user email
  SELECT u."id", u."isActive", u."role"
  INTO v_existing_user_id, v_existing_user_active, v_existing_user_role
  FROM "shared"."User" u
  WHERE lower(trim(u."email")) = v_deterministic_email
  FOR UPDATE;

  IF FOUND AND v_existing_user_active AND v_existing_user_role = 'EDGE_GATEWAY'::"shared"."UserRole" THEN
    INSERT INTO "shared"."OrganizationMembership" (
      "id",
      "organizationId",
      "userId",
      "role",
      "isDefaultWorkspace",
      "isActive",
      "createdAt",
      "updatedAt"
    ) VALUES (
      gen_random_uuid(),
      v_org_id,
      v_existing_user_id,
      'EDGE_GATEWAY'::"shared"."UserRole",
      false,
      true,
      v_ts,
      v_ts
    )
    ON CONFLICT ("organizationId", "userId") DO UPDATE
    SET
      "role" = 'EDGE_GATEWAY'::"shared"."UserRole",
      "isActive" = true,
      "deactivatedAt" = NULL,
      "deactivatedById" = NULL,
      "revocationReason" = NULL,
      "updatedAt" = v_ts;

    RETURN v_existing_user_id;
  END IF;

  -- 3. Provision a fresh EDGE_GATEWAY User + OrganizationMembership
  IF FOUND THEN
    v_service_email := 'edge-gateway-' || lower(v_org_slug) || '-' || replace(gen_random_uuid()::text, '-', '') || '@facility.internal';
  ELSE
    v_service_email := v_deterministic_email;
  END IF;

  v_new_user_id := gen_random_uuid();

  INSERT INTO "shared"."User" (
    "id",
    "email",
    "fullName",
    "role",
    "isActive",
    "mfaEnrolled",
    "createdAt",
    "updatedAt"
  ) VALUES (
    v_new_user_id,
    v_service_email,
    'Facility Edge Gateway (' || v_org_slug || ')',
    'EDGE_GATEWAY'::"shared"."UserRole",
    true,
    false,
    v_ts,
    v_ts
  );

  INSERT INTO "shared"."OrganizationMembership" (
    "id",
    "organizationId",
    "userId",
    "role",
    "isDefaultWorkspace",
    "isActive",
    "createdAt",
    "updatedAt"
  ) VALUES (
    gen_random_uuid(),
    v_org_id,
    v_new_user_id,
    'EDGE_GATEWAY'::"shared"."UserRole",
    false,
    true,
    v_ts,
    v_ts
  );

  RETURN v_new_user_id;
END;
$$;

REVOKE ALL ON FUNCTION "facility"."ensure_org_edge_gateway_service_user"(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "facility"."ensure_org_edge_gateway_service_user"(uuid) TO erp_app_user;
