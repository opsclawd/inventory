-- Issue #39 (Issue 20): TOTP MFA (aal2) Enrollment Sync & CFO Exact-Email User Onboarding
-- Adds two hardened SECURITY DEFINER functions in schema "shared" so erp_app_user
-- can sync User.mfaEnrolled from server-verified Supabase MFA factors and onboard
-- users into the active organization without relaxing FORCE ROW LEVEL SECURITY or
-- table-level INSERT/UPDATE grants on shared."User".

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

-- 1. Server-verified sync of shared."User"."mfaEnrolled" strictly for shared.current_user_id()
CREATE OR REPLACE FUNCTION "shared"."sync_user_mfa_enrolled"(p_mfa_enrolled boolean)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_user_id uuid;
  v_role text;
BEGIN
  v_user_id := "shared"."current_user_id"();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHENTICATED: Active user context is required to sync MFA enrollment.';
  END IF;

  v_role := COALESCE("shared"."current_role"(), '');
  IF v_role = 'EDGE_GATEWAY' THEN
    RAISE EXCEPTION 'EDGE_GATEWAY_ROUTE_FORBIDDEN: EDGE_GATEWAY accounts cannot sync interactive MFA enrollment.';
  END IF;

  IF p_mfa_enrolled IS NULL THEN
    RAISE EXCEPTION 'INVALID_AUTH_INPUT: p_mfa_enrolled must not be null.';
  END IF;

  UPDATE "shared"."User"
  SET
    "mfaEnrolled" = p_mfa_enrolled,
    "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
  WHERE "id" = v_user_id
    AND "isActive" = true;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEMBERSHIP_REVOKED_OR_INACTIVE: User account is missing or inactive.';
  END IF;

  RETURN p_mfa_enrolled;
END;
$$;

REVOKE ALL ON FUNCTION "shared"."sync_user_mfa_enrolled"(boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "shared"."sync_user_mfa_enrolled"(boolean) TO erp_app_user;

-- 2. CFO-only exact-email user onboarding into shared.current_org_id()
CREATE OR REPLACE FUNCTION "shared"."onboard_user_to_current_org"(
  p_user_id uuid,
  p_email text,
  p_full_name text,
  p_role "shared"."UserRole",
  p_audit_id uuid,
  p_occurred_at timestamp(3)
)
RETURNS TABLE (
  "membershipId" uuid,
  "organizationId" uuid,
  "userId" uuid,
  "email" text,
  "fullName" text,
  "role" text,
  "isActive" boolean,
  "mfaEnrolled" boolean,
  "createdUser" boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_org_id uuid;
  v_actor_id uuid;
  v_actor_role text;
  v_org_type "shared"."OrganizationType";
  v_org_active boolean;
  v_actor_membership_active boolean;
  v_actor_user_active boolean;
  v_actor_mfa_enrolled boolean;
  v_email text;
  v_full_name text;
  v_ts timestamp(3);
  v_existing_user_id uuid;
  v_existing_user_active boolean;
  v_existing_user_mfa boolean;
  v_existing_user_name text;
  v_target_user_id uuid;
  v_target_mfa boolean;
  v_target_name text;
  v_created_user boolean := false;
  v_membership_id uuid;
  v_role_text text;
BEGIN
  v_org_id := "shared"."current_org_id"();
  v_actor_id := "shared"."current_user_id"();
  v_actor_role := COALESCE("shared"."current_role"(), '');

  IF v_org_id IS NULL OR v_actor_id IS NULL THEN
    RAISE EXCEPTION 'MEMBERSHIP_REVOKED_OR_INACTIVE: Active tenant organization and user context are required.';
  END IF;

  IF v_actor_role <> 'ARCHITECT_CFO' THEN
    RAISE EXCEPTION 'CAPABILITY_FORBIDDEN: Only ARCHITECT_CFO may onboard organization members.';
  END IF;

  IF p_role IS NULL THEN
    RAISE EXCEPTION 'INVALID_AUTH_INPUT: Target role is required.';
  END IF;

  v_role_text := p_role::text;
  IF v_role_text = 'EDGE_GATEWAY' THEN
    RAISE EXCEPTION 'CAPABILITY_FORBIDDEN: EDGE_GATEWAY service accounts cannot be onboarded via user admin.';
  END IF;

  IF p_audit_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_AUTH_INPUT: p_audit_id is required.';
  END IF;

  v_email := lower(trim(COALESCE(p_email, '')));
  IF v_email = '' OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'INVALID_AUTH_INPUT: A valid exact email address is required.';
  END IF;

  v_full_name := trim(COALESCE(p_full_name, ''));
  v_ts := COALESCE(p_occurred_at, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3));

  -- Lock active organization to serialize concurrent onboarding and verify org state
  SELECT o."organizationType", o."isActive"
  INTO v_org_type, v_org_active
  FROM "shared"."Organization" o
  WHERE o."id" = v_org_id
  FOR UPDATE;

  IF NOT FOUND OR NOT v_org_active THEN
    RAISE EXCEPTION 'MEMBERSHIP_REVOKED_OR_INACTIVE: Active organization is unavailable.';
  END IF;

  -- Recheck live active ARCHITECT_CFO membership and MFA enrollment
  SELECT m."isActive", u."isActive", u."mfaEnrolled"
  INTO v_actor_membership_active, v_actor_user_active, v_actor_mfa_enrolled
  FROM "shared"."OrganizationMembership" m
  INNER JOIN "shared"."User" u ON u."id" = m."userId"
  WHERE m."organizationId" = v_org_id
    AND m."userId" = v_actor_id
    AND m."role" = 'ARCHITECT_CFO'::"shared"."UserRole"
  FOR UPDATE OF m;

  IF NOT FOUND OR NOT v_actor_membership_active OR NOT v_actor_user_active THEN
    RAISE EXCEPTION 'MEMBERSHIP_REVOKED_OR_INACTIVE: Actor ARCHITECT_CFO membership is inactive or revoked.';
  END IF;

  IF NOT v_actor_mfa_enrolled THEN
    RAISE EXCEPTION 'MFA_ENROLLMENT_REQUIRED: Actor ARCHITECT_CFO must have MFA enrolled.';
  END IF;

  -- Validate role compatibility with organization type
  IF v_org_type = 'SALVAGE_AND_EXPORT'::"shared"."OrganizationType" THEN
    IF v_role_text NOT IN (
      'ARCHITECT_CFO',
      'HUNTER_MECHANIC',
      'ONTARIO_STRIPPER',
      'TRINIDAD_VAULT_ADMIN',
      'OVERSEAS_B2B_BUYER'
    ) THEN
      RAISE EXCEPTION 'CAPABILITY_FORBIDDEN: Role % is not allowed in SALVAGE_AND_EXPORT.', v_role_text;
    END IF;
  ELSIF v_org_type = 'CANNABIS_NURSERY_AND_PROCESSING'::"shared"."OrganizationType" THEN
    IF v_role_text NOT IN (
      'ARCHITECT_CFO',
      'HUNTER_MECHANIC',
      'CANNABIS_QAP_COMPLIANCE',
      'NURSERY_CULTIVATION_TECH'
    ) THEN
      RAISE EXCEPTION 'CAPABILITY_FORBIDDEN: Role % is not allowed in CANNABIS_NURSERY_AND_PROCESSING.', v_role_text;
    END IF;
  ELSE
    RAISE EXCEPTION 'CAPABILITY_FORBIDDEN: Unsupported organization type.';
  END IF;

  -- Internal exact-email lookup without exposing cross-org SELECT to erp_app_user
  SELECT u."id", u."isActive", u."mfaEnrolled", u."fullName"
  INTO v_existing_user_id, v_existing_user_active, v_existing_user_mfa, v_existing_user_name
  FROM "shared"."User" u
  WHERE lower(trim(u."email")) = v_email
  FOR UPDATE;

  IF FOUND THEN
    IF NOT v_existing_user_active THEN
      RAISE EXCEPTION 'MEMBERSHIP_REVOKED_OR_INACTIVE: Target user account is globally inactive.';
    END IF;
    v_target_user_id := v_existing_user_id;
    v_target_mfa := v_existing_user_mfa;
    v_target_name := v_existing_user_name;
    v_created_user := false;
  ELSE
    IF p_user_id IS NULL THEN
      RAISE EXCEPTION 'INVALID_AUTH_INPUT: p_user_id is required when onboarding a new user.';
    END IF;
    IF v_full_name = '' THEN
      RAISE EXCEPTION 'INVALID_AUTH_INPUT: Full name is required when onboarding a new user.';
    END IF;

    INSERT INTO "shared"."User" (
      "id",
      "email",
      "fullName",
      "role",
      "mfaEnrolled",
      "isActive",
      "createdAt",
      "updatedAt"
    )
    VALUES (
      p_user_id,
      v_email,
      v_full_name,
      p_role,
      false,
      true,
      v_ts,
      v_ts
    );

    v_target_user_id := p_user_id;
    v_target_mfa := false;
    v_target_name := v_full_name;
    v_created_user := true;
  END IF;

  -- Reject duplicate membership in the active organization
  IF EXISTS (
    SELECT 1
    FROM "shared"."OrganizationMembership" m
    WHERE m."organizationId" = v_org_id
      AND m."userId" = v_target_user_id
  ) THEN
    RAISE EXCEPTION 'MEMBERSHIP_ALREADY_EXISTS: User is already a member of this organization.';
  END IF;

  v_membership_id := pg_catalog.gen_random_uuid();

  INSERT INTO "shared"."OrganizationMembership" (
    "id",
    "organizationId",
    "userId",
    "role",
    "isDefaultWorkspace",
    "isActive",
    "deactivatedAt",
    "deactivatedById",
    "revocationReason",
    "createdAt",
    "updatedAt"
  )
  VALUES (
    v_membership_id,
    v_org_id,
    v_target_user_id,
    p_role,
    false,
    true,
    NULL,
    NULL,
    NULL,
    v_ts,
    v_ts
  );

  INSERT INTO "shared"."AuditLog" (
    "id",
    "organizationId",
    "actorUserId",
    "entityType",
    "entityId",
    "action",
    "previousState",
    "nextState",
    "createdAt"
  )
  VALUES (
    p_audit_id,
    v_org_id,
    v_actor_id,
    'OrganizationMembership',
    v_membership_id::text,
    'MEMBERSHIP_ONBOARDED',
    NULL,
    pg_catalog.jsonb_build_object(
      'membershipId', v_membership_id::text,
      'organizationId', v_org_id::text,
      'userId', v_target_user_id::text,
      'email', v_email,
      'fullName', v_target_name,
      'role', v_role_text,
      'isActive', true,
      'createdUser', v_created_user
    ),
    v_ts
  );

  RETURN QUERY
  SELECT
    v_membership_id,
    v_org_id,
    v_target_user_id,
    v_email,
    v_target_name,
    v_role_text,
    true,
    v_target_mfa,
    v_created_user;
END;
$$;

REVOKE ALL ON FUNCTION "shared"."onboard_user_to_current_org"(uuid, text, text, "shared"."UserRole", uuid, timestamp(3)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "shared"."onboard_user_to_current_org"(uuid, text, text, "shared"."UserRole", uuid, timestamp(3)) TO erp_app_user;
