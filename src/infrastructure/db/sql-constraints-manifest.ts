export type SchemaName = 'shared' | 'salvage' | 'cannabis' | 'facility';

export interface TableSecuritySpec {
  schema: SchemaName;
  table: string;
  requiredPolicies: readonly string[];
  allowedRuntimePrivs: ReadonlyArray<'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE'>;
  forbiddenRuntimePrivs: ReadonlyArray<
    'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE'
  >;
  allowedUpdateColumns?: readonly string[];
  forbiddenUpdateColumns?: readonly string[];
}

export interface CompositeTenantFkSpec {
  schema: SchemaName;
  table: string;
  column: string;
  targetSchema: SchemaName;
  targetTable: string;
  targetColumn?: 'id' | 'userId';
}

export interface CheckConstraintSpec {
  schema: SchemaName;
  table: string;
  name: string;
}

export interface PartialUniqueIndexSpec {
  schema: SchemaName;
  table: string;
  name: string;
  predicateToken: string;
}

export interface TriggerSpec {
  schema: SchemaName;
  table: string;
  triggerName: string;
  functionSchema: SchemaName;
  functionName: string;
  events: ReadonlyArray<'INSERT' | 'UPDATE' | 'DELETE'>;
}

export interface SecurityDefinerHelperSpec {
  schema: 'shared' | 'facility';
  name: string;
  signatureArgs: string;
}

export interface RestrictivePolicySpec {
  schema: SchemaName;
  table: string;
  policyName: string;
  command: 'ALL' | 'INSERT' | 'UPDATE' | 'DELETE';
}

export interface MigrationManifestValidationResult {
  ok: boolean;
  errors: string[];
}

export interface SqlQueryClient {
  $queryRaw<T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T>;
}

export const EXPECTED_SCHEMAS = ['shared', 'salvage', 'cannabis'] as const;

export const EXPECTED_INCREMENTAL_SCHEMAS = ['facility'] as const;

export const EXPECTED_SECURITY_DEFINER_HELPERS: readonly SecurityDefinerHelperSpec[] =
  [
    { schema: 'shared', name: 'current_user_id', signatureArgs: '' },
    { schema: 'shared', name: 'current_org_id', signatureArgs: '' },
    { schema: 'shared', name: 'current_role', signatureArgs: '' },
    {
      schema: 'shared',
      name: 'is_user_in_current_org',
      signatureArgs: 'uuid',
    },
    {
      schema: 'shared',
      name: 'can_bootstrap_select_org',
      signatureArgs: 'uuid',
    },
  ];

export const EXPECTED_INCREMENTAL_SECURITY_DEFINER_HELPERS: readonly SecurityDefinerHelperSpec[] =
  [
    {
      schema: 'facility',
      name: 'resolve_edge_token_by_hash',
      signatureArgs: 'text',
    },
    {
      schema: 'shared',
      name: 'sync_user_mfa_enrolled',
      signatureArgs: 'boolean',
    },
    {
      schema: 'shared',
      name: 'onboard_user_to_current_org',
      signatureArgs: 'p_user_id uuid, p_email text',
    },
    {
      schema: 'facility',
      name: 'ensure_org_edge_gateway_service_user',
      signatureArgs: 'p_service_user_id uuid',
    },
  ];

export const EXPECTED_TABLES: readonly TableSecuritySpec[] = [
  // shared (9)
  {
    schema: 'shared',
    table: 'Organization',
    requiredPolicies: [
      'tenant_select_organization',
      'tenant_update_organization_cfo',
      'auth_bootstrap_select_organization',
    ],
    allowedRuntimePrivs: ['SELECT'],
    forbiddenRuntimePrivs: ['INSERT', 'DELETE', 'TRUNCATE'],
    allowedUpdateColumns: ['policyConfigJson', 'updatedAt'],
    forbiddenUpdateColumns: [
      'id',
      'slug',
      'name',
      'legalEntityName',
      'organizationType',
      'craBusinessNumberBn15',
      'healthCanadaLicenseNumber',
      'isActive',
    ],
  },
  {
    schema: 'shared',
    table: 'User',
    requiredPolicies: [
      'user_select_self_or_org_comember',
      'user_update_self_profile',
    ],
    allowedRuntimePrivs: ['SELECT'],
    forbiddenRuntimePrivs: ['INSERT', 'DELETE', 'TRUNCATE'],
    allowedUpdateColumns: [
      'fullName',
      'phoneE164',
      'whatsappOptInAt',
      'whatsappWindowExp',
      'updatedAt',
    ],
    forbiddenUpdateColumns: [
      'id',
      'email',
      'role',
      'mfaEnrolled',
      'commissionRateBps',
      'isActive',
    ],
  },
  {
    schema: 'shared',
    table: 'OrganizationMembership',
    requiredPolicies: [
      'tenant_select_org_membership',
      'tenant_insert_org_membership_cfo',
      'tenant_update_org_membership_cfo',
      'auth_bootstrap_select_membership',
    ],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE'],
    forbiddenRuntimePrivs: ['DELETE', 'TRUNCATE'],
  },
  {
    schema: 'shared',
    table: 'StorageLocation',
    requiredPolicies: ['tenant_isolation_storage_location'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'shared',
    table: 'CustodyEvent',
    requiredPolicies: ['tenant_isolation_custody_event'],
    allowedRuntimePrivs: ['SELECT', 'INSERT'],
    forbiddenRuntimePrivs: ['UPDATE', 'DELETE', 'TRUNCATE'],
  },
  {
    schema: 'shared',
    table: 'Expense',
    requiredPolicies: ['tenant_isolation_expense'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE'],
    forbiddenRuntimePrivs: ['DELETE', 'TRUNCATE'],
  },
  {
    schema: 'shared',
    table: 'CashCustodyTransfer',
    requiredPolicies: ['tenant_isolation_cash_transfer'],
    allowedRuntimePrivs: ['SELECT', 'INSERT'],
    forbiddenRuntimePrivs: ['UPDATE', 'DELETE', 'TRUNCATE'],
  },
  {
    schema: 'shared',
    table: 'OutboxEvent',
    requiredPolicies: ['tenant_isolation_outbox_event'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'shared',
    table: 'AuditLog',
    requiredPolicies: ['tenant_isolation_audit_log'],
    allowedRuntimePrivs: ['SELECT', 'INSERT'],
    forbiddenRuntimePrivs: ['UPDATE', 'DELETE', 'TRUNCATE'],
  },
  // salvage (12)
  {
    schema: 'salvage',
    table: 'Vehicle',
    requiredPolicies: ['tenant_isolation_vehicle'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'salvage',
    table: 'Part',
    requiredPolicies: ['tenant_isolation_part'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'salvage',
    table: 'ScrapComponentLog',
    requiredPolicies: ['tenant_isolation_scrap_component_log'],
    allowedRuntimePrivs: ['SELECT', 'INSERT'],
    forbiddenRuntimePrivs: ['UPDATE', 'DELETE', 'TRUNCATE'],
  },
  {
    schema: 'salvage',
    table: 'Shipment',
    requiredPolicies: ['tenant_isolation_shipment'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'salvage',
    table: 'ShipmentPallet',
    requiredPolicies: ['tenant_isolation_shipment_pallet'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'salvage',
    table: 'PreOrderWishList',
    requiredPolicies: ['tenant_isolation_wish_list'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'salvage',
    table: 'B2BReservation',
    requiredPolicies: ['tenant_isolation_b2b_reservation'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'salvage',
    table: 'SaleTransaction',
    requiredPolicies: ['tenant_isolation_sale_transaction'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE'],
    forbiddenRuntimePrivs: ['DELETE', 'TRUNCATE'],
  },
  {
    schema: 'salvage',
    table: 'SaleTransactionPartItem',
    requiredPolicies: ['tenant_isolation_sale_part_item'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'salvage',
    table: 'SaleTransactionVehicleItem',
    requiredPolicies: ['tenant_isolation_sale_vehicle_item'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'salvage',
    table: 'CycleCountTask',
    requiredPolicies: ['tenant_isolation_cycle_count'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'salvage',
    table: 'CurrencySettlement',
    requiredPolicies: ['tenant_isolation_currency_settlement'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  // cannabis (7)
  {
    schema: 'cannabis',
    table: 'CannabisStrain',
    requiredPolicies: ['tenant_isolation_cannabis_strain'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'cannabis',
    table: 'CannabisLot',
    requiredPolicies: ['tenant_isolation_cannabis_lot'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'cannabis',
    table: 'ProductionRun',
    requiredPolicies: ['tenant_isolation_production_run'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE'],
    forbiddenRuntimePrivs: ['DELETE', 'TRUNCATE'],
  },
  {
    schema: 'cannabis',
    table: 'ProductionRunInput',
    requiredPolicies: ['tenant_isolation_production_run_input'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'cannabis',
    table: 'ProductionRunOutput',
    requiredPolicies: ['tenant_isolation_production_run_output'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'cannabis',
    table: 'CannabisDestructionLog',
    requiredPolicies: ['tenant_isolation_cannabis_destruction'],
    allowedRuntimePrivs: ['SELECT', 'INSERT'],
    forbiddenRuntimePrivs: ['UPDATE', 'DELETE', 'TRUNCATE'],
  },
  {
    schema: 'cannabis',
    table: 'CanonicalInventoryEvent',
    requiredPolicies: ['tenant_isolation_canonical_inventory_event'],
    allowedRuntimePrivs: ['SELECT', 'INSERT'],
    forbiddenRuntimePrivs: ['UPDATE', 'DELETE', 'TRUNCATE'],
  },
];

export const EXPECTED_COMPOSITE_TENANT_FKS: readonly CompositeTenantFkSpec[] = [
  {
    schema: 'shared',
    table: 'CustodyEvent',
    column: 'partId',
    targetSchema: 'salvage',
    targetTable: 'Part',
  },
  {
    schema: 'shared',
    table: 'CustodyEvent',
    column: 'vehicleId',
    targetSchema: 'salvage',
    targetTable: 'Vehicle',
  },
  {
    schema: 'shared',
    table: 'CustodyEvent',
    column: 'cannabisLotId',
    targetSchema: 'cannabis',
    targetTable: 'CannabisLot',
  },
  {
    schema: 'shared',
    table: 'Expense',
    column: 'vehicleId',
    targetSchema: 'salvage',
    targetTable: 'Vehicle',
  },
  {
    schema: 'shared',
    table: 'Expense',
    column: 'shipmentId',
    targetSchema: 'salvage',
    targetTable: 'Shipment',
  },
  {
    schema: 'shared',
    table: 'Expense',
    column: 'cannabisLotId',
    targetSchema: 'cannabis',
    targetTable: 'CannabisLot',
  },
  {
    schema: 'shared',
    table: 'Expense',
    column: 'reversesExpenseId',
    targetSchema: 'shared',
    targetTable: 'Expense',
  },
  {
    schema: 'salvage',
    table: 'Vehicle',
    column: 'storageLocationId',
    targetSchema: 'shared',
    targetTable: 'StorageLocation',
  },
  {
    schema: 'salvage',
    table: 'Vehicle',
    column: 'shipmentId',
    targetSchema: 'salvage',
    targetTable: 'Shipment',
  },
  {
    schema: 'salvage',
    table: 'Part',
    column: 'donorVehicleId',
    targetSchema: 'salvage',
    targetTable: 'Vehicle',
  },
  {
    schema: 'salvage',
    table: 'Part',
    column: 'storageLocationId',
    targetSchema: 'shared',
    targetTable: 'StorageLocation',
  },
  {
    schema: 'salvage',
    table: 'Part',
    column: 'shipmentPalletId',
    targetSchema: 'salvage',
    targetTable: 'ShipmentPallet',
  },
  {
    schema: 'salvage',
    table: 'ScrapComponentLog',
    column: 'vehicleId',
    targetSchema: 'salvage',
    targetTable: 'Vehicle',
  },
  {
    schema: 'salvage',
    table: 'ShipmentPallet',
    column: 'shipmentId',
    targetSchema: 'salvage',
    targetTable: 'Shipment',
  },
  {
    schema: 'salvage',
    table: 'PreOrderWishList',
    column: 'matchedPartId',
    targetSchema: 'salvage',
    targetTable: 'Part',
  },
  {
    schema: 'salvage',
    table: 'PreOrderWishList',
    column: 'matchedVehicleId',
    targetSchema: 'salvage',
    targetTable: 'Vehicle',
  },
  {
    schema: 'salvage',
    table: 'B2BReservation',
    column: 'partId',
    targetSchema: 'salvage',
    targetTable: 'Part',
  },
  {
    schema: 'salvage',
    table: 'B2BReservation',
    column: 'vehicleId',
    targetSchema: 'salvage',
    targetTable: 'Vehicle',
  },
  {
    schema: 'salvage',
    table: 'SaleTransaction',
    column: 'reversesSaleTxId',
    targetSchema: 'salvage',
    targetTable: 'SaleTransaction',
  },
  {
    schema: 'salvage',
    table: 'SaleTransaction',
    column: 'settlementBatchId',
    targetSchema: 'salvage',
    targetTable: 'CurrencySettlement',
  },
  {
    schema: 'salvage',
    table: 'SaleTransactionPartItem',
    column: 'saleTransactionId',
    targetSchema: 'salvage',
    targetTable: 'SaleTransaction',
  },
  {
    schema: 'salvage',
    table: 'SaleTransactionPartItem',
    column: 'partId',
    targetSchema: 'salvage',
    targetTable: 'Part',
  },
  {
    schema: 'salvage',
    table: 'SaleTransactionVehicleItem',
    column: 'saleTransactionId',
    targetSchema: 'salvage',
    targetTable: 'SaleTransaction',
  },
  {
    schema: 'salvage',
    table: 'SaleTransactionVehicleItem',
    column: 'vehicleId',
    targetSchema: 'salvage',
    targetTable: 'Vehicle',
  },
  {
    schema: 'salvage',
    table: 'CycleCountTask',
    column: 'partId',
    targetSchema: 'salvage',
    targetTable: 'Part',
  },
  {
    schema: 'salvage',
    table: 'CycleCountTask',
    column: 'vehicleId',
    targetSchema: 'salvage',
    targetTable: 'Vehicle',
  },
  {
    schema: 'cannabis',
    table: 'CannabisLot',
    column: 'strainId',
    targetSchema: 'cannabis',
    targetTable: 'CannabisStrain',
  },
  {
    schema: 'cannabis',
    table: 'CannabisLot',
    column: 'parentMotherLotId',
    targetSchema: 'cannabis',
    targetTable: 'CannabisLot',
  },
  {
    schema: 'cannabis',
    table: 'CannabisLot',
    column: 'storageLocationId',
    targetSchema: 'shared',
    targetTable: 'StorageLocation',
  },
  {
    schema: 'cannabis',
    table: 'ProductionRun',
    column: 'reversesProductionRunId',
    targetSchema: 'cannabis',
    targetTable: 'ProductionRun',
  },
  {
    schema: 'cannabis',
    table: 'ProductionRunInput',
    column: 'productionRunId',
    targetSchema: 'cannabis',
    targetTable: 'ProductionRun',
  },
  {
    schema: 'cannabis',
    table: 'ProductionRunInput',
    column: 'sourceLotId',
    targetSchema: 'cannabis',
    targetTable: 'CannabisLot',
  },
  {
    schema: 'cannabis',
    table: 'ProductionRunOutput',
    column: 'productionRunId',
    targetSchema: 'cannabis',
    targetTable: 'ProductionRun',
  },
  {
    schema: 'cannabis',
    table: 'ProductionRunOutput',
    column: 'outputLotId',
    targetSchema: 'cannabis',
    targetTable: 'CannabisLot',
  },
  {
    schema: 'cannabis',
    table: 'CannabisDestructionLog',
    column: 'lotId',
    targetSchema: 'cannabis',
    targetTable: 'CannabisLot',
  },
  {
    schema: 'cannabis',
    table: 'CanonicalInventoryEvent',
    column: 'cannabisLotId',
    targetSchema: 'cannabis',
    targetTable: 'CannabisLot',
  },
  {
    schema: 'cannabis',
    table: 'CanonicalInventoryEvent',
    column: 'productionRunId',
    targetSchema: 'cannabis',
    targetTable: 'ProductionRun',
  },
  {
    schema: 'cannabis',
    table: 'CanonicalInventoryEvent',
    column: 'destructionLogId',
    targetSchema: 'cannabis',
    targetTable: 'CannabisDestructionLog',
  },
  {
    schema: 'cannabis',
    table: 'CanonicalInventoryEvent',
    column: 'reversesCanonicalEventId',
    targetSchema: 'cannabis',
    targetTable: 'CanonicalInventoryEvent',
  },
];

export const EXPECTED_CHECK_CONSTRAINTS: readonly CheckConstraintSpec[] = [
  { schema: 'shared', table: 'Expense', name: 'expense_receipt_or_voucher_check' },
  {
    schema: 'shared',
    table: 'Expense',
    name: 'piece_rate_requires_donor_vehicle',
  },
  {
    schema: 'shared',
    table: 'CashCustodyTransfer',
    name: 'transfer_slip_non_empty',
  },
  {
    schema: 'shared',
    table: 'CustodyEvent',
    name: 'custody_event_target_xor',
  },
  {
    schema: 'salvage',
    table: 'SaleTransaction',
    name: 'commission_requires_verified_payment',
  },
  {
    schema: 'salvage',
    table: 'SaleTransaction',
    name: 'sale_settlement_custody_consistency',
  },
  {
    schema: 'salvage',
    table: 'SaleTransaction',
    name: 'sale_tax_collection_mode_consistency',
  },
  {
    schema: 'salvage',
    table: 'SaleTransaction',
    name: 'sale_channel_node_integrity',
  },
  {
    schema: 'salvage',
    table: 'SaleTransaction',
    name: 'retail_lot_vehicle_bill_of_sale_required',
  },
  { schema: 'salvage', table: 'Vehicle', name: 'non_auto_brand_check' },
  {
    schema: 'salvage',
    table: 'B2BReservation',
    name: 'b2b_reservation_target_xor',
  },
  {
    schema: 'salvage',
    table: 'CycleCountTask',
    name: 'cycle_count_target_xor',
  },
  {
    schema: 'cannabis',
    table: 'CannabisDestructionLog',
    name: 'cannabis_destruction_stream_rules',
  },
  {
    schema: 'cannabis',
    table: 'CannabisDestructionLog',
    name: 'cannabis_destruction_second_witness_distinct',
  },
  {
    schema: 'cannabis',
    table: 'ProductionRun',
    name: 'cannabis_production_run_non_negative_quantities',
  },
  {
    schema: 'cannabis',
    table: 'ProductionRunInput',
    name: 'cannabis_run_input_positive_quantities',
  },
  {
    schema: 'cannabis',
    table: 'ProductionRunOutput',
    name: 'cannabis_run_output_positive_quantities',
  },
];

export const EXPECTED_INCREMENTAL_CHECK_CONSTRAINTS: readonly CheckConstraintSpec[] =
  [
    {
      schema: 'shared',
      table: 'Expense',
      name: 'expense_amounts_and_draw_split_check',
    },
    {
      schema: 'salvage',
      table: 'SaleTransaction',
      name: 'sale_actual_platform_fee_check',
    },
    {
      schema: 'cannabis',
      table: 'CannabisLot',
      name: 'cannabis_lot_canopy_area_non_negative',
    },
    {
      schema: 'cannabis',
      table: 'LabCoaRecord',
      name: 'cannabis_lab_coa_bps_and_key_check',
    },
    {
      schema: 'cannabis',
      table: 'CannabisLot',
      name: 'cannabis_lot_qap_release_and_pcp_check',
    },
    {
      schema: 'facility',
      table: 'FacilityDevice',
      name: 'facility_device_bounds_check',
    },
    {
      schema: 'facility',
      table: 'FacilityAlertRule',
      name: 'facility_alert_rule_bounds_check',
    },
    {
      schema: 'facility',
      table: 'FacilityAlertIncident',
      name: 'facility_alert_incident_integrity_check',
    },
    {
      schema: 'facility',
      table: 'FacilityTelemetryRollup',
      name: 'facility_telemetry_rollup_bounds_check',
    },
    {
      schema: 'facility',
      table: 'FacilityEdgeToken',
      name: 'facility_edge_token_integrity_check',
    },
    {
      schema: 'facility',
      table: 'FacilityAlertIncident',
      name: 'FacilityAlertIncident_ack_pairing_check',
    },
    {
      schema: 'cannabis',
      table: 'CannabisWholesaleOrder',
      name: 'CannabisWholesaleOrder_buyer_identity_check',
    },
    {
      schema: 'cannabis',
      table: 'CannabisWholesaleOrder',
      name: 'CannabisWholesaleOrder_shipment_pairing_check',
    },
    {
      schema: 'cannabis',
      table: 'CannabisWholesaleOrder',
      name: 'CannabisWholesaleOrder_currency_bounds_check',
    },
    {
      schema: 'cannabis',
      table: 'CannabisWholesaleOrder',
      name: 'CannabisWholesaleOrder_status_state_check',
    },
    {
      schema: 'cannabis',
      table: 'CannabisWholesaleOrder',
      name: 'CannabisWholesaleOrder_manifest_pairing_check',
    },
    {
      schema: 'cannabis',
      table: 'CannabisWholesaleOrderLine',
      name: 'CannabisWholesaleOrderLine_kind_qty_check',
    },
    {
      schema: 'cannabis',
      table: 'CannabisWholesalePayment',
      name: 'CannabisWholesalePayment_amount_ref_check',
    },
  ];

export const EXPECTED_INCREMENTAL_TABLES: readonly TableSecuritySpec[] = [
  {
    schema: 'cannabis',
    table: 'LabCoaRecord',
    requiredPolicies: ['tenant_isolation_lab_coa_record'],
    allowedRuntimePrivs: ['SELECT', 'INSERT'],
    forbiddenRuntimePrivs: ['UPDATE', 'DELETE', 'TRUNCATE'],
  },
  {
    schema: 'facility',
    table: 'FacilityDevice',
    requiredPolicies: [
      'tenant_isolation_facility_device',
      'edge_gateway_deny_insert_facility_device',
      'edge_gateway_deny_update_facility_device',
      'edge_gateway_deny_delete_facility_device',
    ],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'facility',
    table: 'FacilityAlertRule',
    requiredPolicies: [
      'tenant_isolation_facility_alert_rule',
      'edge_gateway_deny_insert_facility_alert_rule',
      'edge_gateway_deny_update_facility_alert_rule',
      'edge_gateway_deny_delete_facility_alert_rule',
    ],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    forbiddenRuntimePrivs: ['TRUNCATE'],
  },
  {
    schema: 'facility',
    table: 'FacilityAlertIncident',
    requiredPolicies: [
      'tenant_isolation_facility_alert_incident',
      'edge_gateway_deny_update_facility_alert_incident',
    ],
    allowedRuntimePrivs: ['SELECT', 'INSERT'],
    forbiddenRuntimePrivs: ['DELETE', 'TRUNCATE'],
    allowedUpdateColumns: [
      'acknowledgedByUserId',
      'acknowledgedByMembershipId',
      'acknowledgedAt',
      'resolvedAt',
      'notes',
    ],
    forbiddenUpdateColumns: [
      'id',
      'organizationId',
      'alertRuleId',
      'deviceId',
      'storageLocationId',
      'idempotencyKey',
      'triggeredAt',
      'peakValueMilli',
      'createdAt',
    ],
  },
  {
    schema: 'facility',
    table: 'FacilityTelemetryRollup',
    requiredPolicies: ['tenant_isolation_facility_telemetry_rollup'],
    allowedRuntimePrivs: ['SELECT', 'INSERT'],
    forbiddenRuntimePrivs: ['UPDATE', 'DELETE', 'TRUNCATE'],
  },
  {
    schema: 'facility',
    table: 'FacilityEdgeToken',
    requiredPolicies: [
      'tenant_select_facility_edge_token',
      'tenant_insert_facility_edge_token_admin',
      'tenant_update_facility_edge_token',
    ],
    allowedRuntimePrivs: ['SELECT', 'INSERT'],
    forbiddenRuntimePrivs: ['DELETE', 'TRUNCATE'],
    allowedUpdateColumns: [
      'lastUsedAt',
      'revokedAt',
      'expiresAt',
      'label',
      'updatedAt',
    ],
    forbiddenUpdateColumns: [
      'id',
      'organizationId',
      'siteLocationId',
      'serviceUserId',
      'tokenHash',
      'createdAt',
    ],
  },
  {
    schema: 'cannabis',
    table: 'CannabisWholesaleOrder',
    requiredPolicies: ['tenant_isolation_cannabis_wholesale_order'],
    allowedRuntimePrivs: ['SELECT', 'INSERT', 'UPDATE'],
    forbiddenRuntimePrivs: ['DELETE', 'TRUNCATE'],
  },
  {
    schema: 'cannabis',
    table: 'CannabisWholesaleOrderLine',
    requiredPolicies: ['tenant_isolation_cannabis_wholesale_order_line'],
    allowedRuntimePrivs: ['SELECT', 'INSERT'],
    forbiddenRuntimePrivs: ['UPDATE', 'DELETE', 'TRUNCATE'],
  },
  {
    schema: 'cannabis',
    table: 'CannabisWholesalePayment',
    requiredPolicies: ['tenant_isolation_cannabis_wholesale_payment'],
    allowedRuntimePrivs: ['SELECT', 'INSERT'],
    forbiddenRuntimePrivs: ['UPDATE', 'DELETE', 'TRUNCATE'],
  },
];

export const EXPECTED_INCREMENTAL_COMPOSITE_TENANT_FKS: readonly CompositeTenantFkSpec[] =
  [
    {
      schema: 'cannabis',
      table: 'LabCoaRecord',
      column: 'cannabisLotId',
      targetSchema: 'cannabis',
      targetTable: 'CannabisLot',
    },
    {
      schema: 'facility',
      table: 'FacilityDevice',
      column: 'storageLocationId',
      targetSchema: 'shared',
      targetTable: 'StorageLocation',
    },
    {
      schema: 'facility',
      table: 'FacilityAlertRule',
      column: 'storageLocationId',
      targetSchema: 'shared',
      targetTable: 'StorageLocation',
    },
    {
      schema: 'facility',
      table: 'FacilityAlertIncident',
      column: 'alertRuleId',
      targetSchema: 'facility',
      targetTable: 'FacilityAlertRule',
    },
    {
      schema: 'facility',
      table: 'FacilityAlertIncident',
      column: 'deviceId',
      targetSchema: 'facility',
      targetTable: 'FacilityDevice',
    },
    {
      schema: 'facility',
      table: 'FacilityAlertIncident',
      column: 'storageLocationId',
      targetSchema: 'shared',
      targetTable: 'StorageLocation',
    },
    {
      schema: 'facility',
      table: 'FacilityAlertIncident',
      column: 'acknowledgedByUserId',
      targetSchema: 'shared',
      targetTable: 'OrganizationMembership',
      targetColumn: 'userId',
    },
    {
      schema: 'facility',
      table: 'FacilityAlertIncident',
      column: 'acknowledgedByMembershipId',
      targetSchema: 'shared',
      targetTable: 'OrganizationMembership',
      targetColumn: 'id',
    },
    {
      schema: 'facility',
      table: 'FacilityTelemetryRollup',
      column: 'storageLocationId',
      targetSchema: 'shared',
      targetTable: 'StorageLocation',
    },
    {
      schema: 'facility',
      table: 'FacilityTelemetryRollup',
      column: 'cannabisLotId',
      targetSchema: 'cannabis',
      targetTable: 'CannabisLot',
    },
    {
      schema: 'facility',
      table: 'FacilityEdgeToken',
      column: 'siteLocationId',
      targetSchema: 'shared',
      targetTable: 'StorageLocation',
    },
    {
      schema: 'facility',
      table: 'FacilityEdgeToken',
      column: 'serviceUserId',
      targetSchema: 'shared',
      targetTable: 'OrganizationMembership',
      targetColumn: 'userId',
    },
    {
      schema: 'cannabis',
      table: 'CannabisWholesaleOrderLine',
      column: 'wholesaleOrderId',
      targetSchema: 'cannabis',
      targetTable: 'CannabisWholesaleOrder',
    },
    {
      schema: 'cannabis',
      table: 'CannabisWholesaleOrderLine',
      column: 'cannabisLotId',
      targetSchema: 'cannabis',
      targetTable: 'CannabisLot',
    },
    {
      schema: 'cannabis',
      table: 'CannabisWholesalePayment',
      column: 'wholesaleOrderId',
      targetSchema: 'cannabis',
      targetTable: 'CannabisWholesaleOrder',
    },
    {
      schema: 'cannabis',
      table: 'CanonicalInventoryEvent',
      column: 'wholesaleOrderId',
      targetSchema: 'cannabis',
      targetTable: 'CannabisWholesaleOrder',
    },
  ];

export const EXPECTED_INCREMENTAL_TRIGGERS: readonly TriggerSpec[] = [
  {
    schema: 'cannabis',
    table: 'LabCoaRecord',
    triggerName: 'lock_lab_coa_record',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['UPDATE', 'DELETE'],
  },
  {
    schema: 'cannabis',
    table: 'CannabisLot',
    triggerName: 'revoke_qap_release_on_compliance_hold',
    functionSchema: 'cannabis',
    functionName: 'revoke_qap_release_on_compliance_hold',
    events: ['UPDATE'],
  },
  {
    schema: 'facility',
    table: 'FacilityAlertIncident',
    triggerName: 'lock_facility_alert_incident_delete',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['DELETE'],
  },
  {
    schema: 'facility',
    table: 'FacilityAlertIncident',
    triggerName: 'lock_facility_alert_incident_immutable_cols',
    functionSchema: 'facility',
    functionName: 'prevent_alert_incident_core_mutation',
    events: ['UPDATE'],
  },
  {
    schema: 'facility',
    table: 'FacilityTelemetryRollup',
    triggerName: 'lock_facility_telemetry_rollup',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['UPDATE', 'DELETE'],
  },
  {
    schema: 'facility',
    table: 'FacilityEdgeToken',
    triggerName: 'guard_facility_edge_token_lifecycle',
    functionSchema: 'facility',
    functionName: 'guard_facility_edge_token_lifecycle',
    events: ['INSERT', 'UPDATE'],
  },
  {
    schema: 'facility',
    table: 'FacilityEdgeToken',
    triggerName: 'lock_facility_edge_token_delete',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['DELETE'],
  },
  {
    schema: 'cannabis',
    table: 'CannabisWholesaleOrder',
    triggerName: 'lock_cannabis_wholesale_order_delete',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['DELETE'],
  },
  {
    schema: 'cannabis',
    table: 'CannabisWholesaleOrderLine',
    triggerName: 'lock_cannabis_wholesale_order_line',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['UPDATE', 'DELETE'],
  },
  {
    schema: 'cannabis',
    table: 'CannabisWholesalePayment',
    triggerName: 'lock_cannabis_wholesale_payment',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['UPDATE', 'DELETE'],
  },
];

export const EXPECTED_EDGE_GATEWAY_RESTRICTIVE_POLICIES: readonly RestrictivePolicySpec[] =
  [
    // cannabis.* 7 non-lot tables: complete FOR ALL isolation
    {
      schema: 'cannabis',
      table: 'CannabisStrain',
      policyName: 'edge_gateway_deny_all_cannabis_strain',
      command: 'ALL',
    },
    {
      schema: 'cannabis',
      table: 'ProductionRun',
      policyName: 'edge_gateway_deny_all_production_run',
      command: 'ALL',
    },
    {
      schema: 'cannabis',
      table: 'ProductionRunInput',
      policyName: 'edge_gateway_deny_all_production_run_input',
      command: 'ALL',
    },
    {
      schema: 'cannabis',
      table: 'ProductionRunOutput',
      policyName: 'edge_gateway_deny_all_production_run_output',
      command: 'ALL',
    },
    {
      schema: 'cannabis',
      table: 'CannabisDestructionLog',
      policyName: 'edge_gateway_deny_all_cannabis_destruction',
      command: 'ALL',
    },
    {
      schema: 'cannabis',
      table: 'CanonicalInventoryEvent',
      policyName: 'edge_gateway_deny_all_canonical_inventory_event',
      command: 'ALL',
    },
    {
      schema: 'cannabis',
      table: 'LabCoaRecord',
      policyName: 'edge_gateway_deny_all_lab_coa_record',
      command: 'ALL',
    },
    // cannabis.CannabisLot: write isolation (SELECT preserved for optional rollup lot validation)
    {
      schema: 'cannabis',
      table: 'CannabisLot',
      policyName: 'edge_gateway_deny_insert_cannabis_lot',
      command: 'INSERT',
    },
    {
      schema: 'cannabis',
      table: 'CannabisLot',
      policyName: 'edge_gateway_deny_update_cannabis_lot',
      command: 'UPDATE',
    },
    {
      schema: 'cannabis',
      table: 'CannabisLot',
      policyName: 'edge_gateway_deny_delete_cannabis_lot',
      command: 'DELETE',
    },
    // salvage.* (all 12 tables): complete FOR ALL isolation
    {
      schema: 'salvage',
      table: 'Vehicle',
      policyName: 'edge_gateway_deny_all_vehicle',
      command: 'ALL',
    },
    {
      schema: 'salvage',
      table: 'Part',
      policyName: 'edge_gateway_deny_all_part',
      command: 'ALL',
    },
    {
      schema: 'salvage',
      table: 'ScrapComponentLog',
      policyName: 'edge_gateway_deny_all_scrap_component_log',
      command: 'ALL',
    },
    {
      schema: 'salvage',
      table: 'Shipment',
      policyName: 'edge_gateway_deny_all_shipment',
      command: 'ALL',
    },
    {
      schema: 'salvage',
      table: 'ShipmentPallet',
      policyName: 'edge_gateway_deny_all_shipment_pallet',
      command: 'ALL',
    },
    {
      schema: 'salvage',
      table: 'PreOrderWishList',
      policyName: 'edge_gateway_deny_all_pre_order_wish_list',
      command: 'ALL',
    },
    {
      schema: 'salvage',
      table: 'B2BReservation',
      policyName: 'edge_gateway_deny_all_b2b_reservation',
      command: 'ALL',
    },
    {
      schema: 'salvage',
      table: 'SaleTransaction',
      policyName: 'edge_gateway_deny_all_sale_transaction',
      command: 'ALL',
    },
    {
      schema: 'salvage',
      table: 'SaleTransactionPartItem',
      policyName: 'edge_gateway_deny_all_sale_part_item',
      command: 'ALL',
    },
    {
      schema: 'salvage',
      table: 'SaleTransactionVehicleItem',
      policyName: 'edge_gateway_deny_all_sale_vehicle_item',
      command: 'ALL',
    },
    {
      schema: 'salvage',
      table: 'CycleCountTask',
      policyName: 'edge_gateway_deny_all_cycle_count_task',
      command: 'ALL',
    },
    {
      schema: 'salvage',
      table: 'CurrencySettlement',
      policyName: 'edge_gateway_deny_all_currency_settlement',
      command: 'ALL',
    },
    // shared.* containment
    {
      schema: 'shared',
      table: 'Expense',
      policyName: 'edge_gateway_deny_all_expense',
      command: 'ALL',
    },
    {
      schema: 'shared',
      table: 'CashCustodyTransfer',
      policyName: 'edge_gateway_deny_all_cash_custody_transfer',
      command: 'ALL',
    },
    {
      schema: 'shared',
      table: 'CustodyEvent',
      policyName: 'edge_gateway_deny_all_custody_event',
      command: 'ALL',
    },
    {
      schema: 'shared',
      table: 'AuditLog',
      policyName: 'edge_gateway_deny_all_audit_log',
      command: 'ALL',
    },
    {
      schema: 'shared',
      table: 'StorageLocation',
      policyName: 'edge_gateway_deny_insert_storage_location',
      command: 'INSERT',
    },
    {
      schema: 'shared',
      table: 'StorageLocation',
      policyName: 'edge_gateway_deny_update_storage_location',
      command: 'UPDATE',
    },
    {
      schema: 'shared',
      table: 'StorageLocation',
      policyName: 'edge_gateway_deny_delete_storage_location',
      command: 'DELETE',
    },
    {
      schema: 'shared',
      table: 'OutboxEvent',
      policyName: 'edge_gateway_deny_update_outbox_event',
      command: 'UPDATE',
    },
    {
      schema: 'shared',
      table: 'OutboxEvent',
      policyName: 'edge_gateway_deny_delete_outbox_event',
      command: 'DELETE',
    },
    {
      schema: 'shared',
      table: 'User',
      policyName: 'edge_gateway_deny_update_user',
      command: 'UPDATE',
    },
    // facility.* write containment
    {
      schema: 'facility',
      table: 'FacilityDevice',
      policyName: 'edge_gateway_deny_insert_facility_device',
      command: 'INSERT',
    },
    {
      schema: 'facility',
      table: 'FacilityDevice',
      policyName: 'edge_gateway_deny_update_facility_device',
      command: 'UPDATE',
    },
    {
      schema: 'facility',
      table: 'FacilityDevice',
      policyName: 'edge_gateway_deny_delete_facility_device',
      command: 'DELETE',
    },
    {
      schema: 'facility',
      table: 'FacilityAlertRule',
      policyName: 'edge_gateway_deny_insert_facility_alert_rule',
      command: 'INSERT',
    },
    {
      schema: 'facility',
      table: 'FacilityAlertRule',
      policyName: 'edge_gateway_deny_update_facility_alert_rule',
      command: 'UPDATE',
    },
    {
      schema: 'facility',
      table: 'FacilityAlertRule',
      policyName: 'edge_gateway_deny_delete_facility_alert_rule',
      command: 'DELETE',
    },
    {
      schema: 'facility',
      table: 'FacilityAlertIncident',
      policyName: 'edge_gateway_deny_update_facility_alert_incident',
      command: 'UPDATE',
    },
    {
      schema: 'cannabis',
      table: 'CannabisWholesaleOrder',
      policyName: 'edge_gateway_deny_all_cannabis_wholesale_order',
      command: 'ALL',
    },
    {
      schema: 'cannabis',
      table: 'CannabisWholesaleOrderLine',
      policyName: 'edge_gateway_deny_all_cannabis_wholesale_order_line',
      command: 'ALL',
    },
    {
      schema: 'cannabis',
      table: 'CannabisWholesalePayment',
      policyName: 'edge_gateway_deny_all_cannabis_wholesale_payment',
      command: 'ALL',
    },
  ];

export const FORBIDDEN_CHECK_CONSTRAINTS: readonly CheckConstraintSpec[] = [
  {
    schema: 'cannabis',
    table: 'ProductionRun',
    name: 'cannabis_production_run_mass_balance',
  },
];

export const EXPECTED_PARTIAL_UNIQUE_INDEXES: readonly PartialUniqueIndexSpec[] =
  [
    {
      schema: 'salvage',
      table: 'B2BReservation',
      name: 'unique_active_part_reservation',
      predicateToken: '"isActive" = true',
    },
    {
      schema: 'salvage',
      table: 'B2BReservation',
      name: 'unique_active_vehicle_reservation',
      predicateToken: '"isActive" = true',
    },
    {
      schema: 'salvage',
      table: 'SaleTransactionPartItem',
      name: 'unique_active_sold_part',
      predicateToken: '"isActiveSale" = true',
    },
    {
      schema: 'salvage',
      table: 'SaleTransactionVehicleItem',
      name: 'unique_active_sold_vehicle',
      predicateToken: '"isActiveSale" = true',
    },
  ];

export const EXPECTED_TRIGGERS: readonly TriggerSpec[] = [
  {
    schema: 'shared',
    table: 'AuditLog',
    triggerName: 'lock_audit_log',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['UPDATE', 'DELETE'],
  },
  {
    schema: 'shared',
    table: 'CustodyEvent',
    triggerName: 'lock_custody_event',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['UPDATE', 'DELETE'],
  },
  {
    schema: 'shared',
    table: 'CashCustodyTransfer',
    triggerName: 'lock_cash_transfer_mutation',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['UPDATE', 'DELETE'],
  },
  {
    schema: 'salvage',
    table: 'ScrapComponentLog',
    triggerName: 'lock_scrap_log_mutation',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['UPDATE', 'DELETE'],
  },
  {
    schema: 'cannabis',
    table: 'CannabisDestructionLog',
    triggerName: 'lock_cannabis_destruction_log',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['UPDATE', 'DELETE'],
  },
  {
    schema: 'cannabis',
    table: 'CanonicalInventoryEvent',
    triggerName: 'lock_canonical_inventory_event',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['UPDATE', 'DELETE'],
  },
  {
    schema: 'shared',
    table: 'Expense',
    triggerName: 'lock_expense_delete',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['DELETE'],
  },
  {
    schema: 'salvage',
    table: 'SaleTransaction',
    triggerName: 'lock_sale_tx_delete',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['DELETE'],
  },
  {
    schema: 'cannabis',
    table: 'ProductionRun',
    triggerName: 'lock_production_run_delete',
    functionSchema: 'shared',
    functionName: 'prevent_audit_tampering',
    events: ['DELETE'],
  },
  {
    schema: 'shared',
    table: 'Expense',
    triggerName: 'lock_expense_immutable_cols',
    functionSchema: 'shared',
    functionName: 'prevent_expense_financial_mutation',
    events: ['UPDATE'],
  },
  {
    schema: 'salvage',
    table: 'SaleTransaction',
    triggerName: 'a_lock_sale_tx_immutable_cols',
    functionSchema: 'salvage',
    functionName: 'prevent_sale_tx_financial_mutation',
    events: ['UPDATE'],
  },
  {
    schema: 'salvage',
    table: 'SaleTransaction',
    triggerName: 'b_enforce_sale_settlement_transition',
    functionSchema: 'salvage',
    functionName: 'enforce_sale_settlement_transition',
    events: ['INSERT', 'UPDATE'],
  },
  {
    schema: 'cannabis',
    table: 'ProductionRunInput',
    triggerName: 'guard_production_run_input_mutation',
    functionSchema: 'cannabis',
    functionName: 'guard_production_run_child_mutation',
    events: ['INSERT', 'UPDATE', 'DELETE'],
  },
  {
    schema: 'cannabis',
    table: 'ProductionRunOutput',
    triggerName: 'guard_production_run_output_mutation',
    functionSchema: 'cannabis',
    functionName: 'guard_production_run_child_mutation',
    events: ['INSERT', 'UPDATE', 'DELETE'],
  },
  {
    schema: 'cannabis',
    table: 'ProductionRun',
    triggerName: 'enforce_production_run_lifecycle',
    functionSchema: 'cannabis',
    functionName: 'enforce_production_run_lifecycle_and_finalization',
    events: ['INSERT', 'UPDATE'],
  },
];

/**
 * Strips SQL line (`-- ...`) and block (`/* ... *\/`) comments while preserving string
 * literals (`'...'`) and dollar-quoted blocks (`$tag$...$tag$`) so comment-only tokens
 * cannot satisfy manifest checks.
 */
export function stripSqlComments(sql: string): string {
  let out = '';
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Single-line comment
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // Block comment (supports nesting in PostgreSQL)
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += ' ';
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      out += ch;
      i += 1;
      while (i < len) {
        const cur = sql[i]!;
        out += cur;
        i += 1;
        if (cur === "'") {
          if (sql[i] === "'") {
            out += "'";
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < len) {
        const cur = sql[i]!;
        out += cur;
        i += 1;
        if (cur === '"') {
          if (sql[i] === '"') {
            out += '"';
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Dollar-quoted body ($tag$ ... $tag$)
    if (ch === '$') {
      const rest = sql.slice(i);
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest);
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx !== -1) {
          out += sql.slice(i, endIdx + tag.length);
          i = endIdx + tag.length;
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function quoteTablePattern(schema: string, table: string): string {
  return `(?:"${escapeRegExp(schema)}"|\\b${escapeRegExp(schema)})\\s*\\.\\s*(?:"${escapeRegExp(table)}"|${escapeRegExp(table)}\\b)`;
}

function extractFunctionBlock(
  sql: string,
  schema: string,
  fnName: string,
): string | null {
  const fnPattern = new RegExp(
    `CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+(?:"${escapeRegExp(schema)}"|${escapeRegExp(schema)})\\s*\\.\\s*(?:"${escapeRegExp(fnName)}"|${escapeRegExp(fnName)})\\s*\\([^)]*\\)[\\s\\S]*?\\$\\$([\\s\\S]*?)\\$\\$`,
    'i',
  );
  const match = fnPattern.exec(sql);
  if (!match) {
    return null;
  }
  return match[0];
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    if (ch === "'") {
      current += ch;
      i += 1;
      while (i < len) {
        const cur = sql[i]!;
        current += cur;
        i += 1;
        if (cur === "'") {
          if (sql[i] === "'") {
            current += "'";
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }

    if (ch === '"') {
      current += ch;
      i += 1;
      while (i < len) {
        const cur = sql[i]!;
        current += cur;
        i += 1;
        if (cur === '"') {
          if (sql[i] === '"') {
            current += '"';
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }

    if (ch === '$') {
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx !== -1) {
          current += sql.slice(i, endIdx + tag.length);
          i = endIdx + tag.length;
          continue;
        }
      }
    }

    if (ch === ';') {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        statements.push(trimmed);
      }
      current = '';
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  const tail = current.trim();
  if (tail.length > 0) {
    statements.push(tail);
  }
  return statements;
}

export function validateIssue10MigrationSql(
  rawSql: string,
): MigrationManifestValidationResult {
  const errors: string[] = [];
  if (typeof rawSql !== 'string' || rawSql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 10 migration SQL is empty or missing.'],
    };
  }
  const sql = stripSqlComments(rawSql);
  if (sql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 10 migration SQL contains only comments.'],
    };
  }
  if (!/"actualPlatformFeeMinor"\s+INTEGER/i.test(sql)) {
    errors.push('Missing SaleTransaction.actualPlatformFeeMinor column.');
  }
  if (!/ADD\s+CONSTRAINT\s+"?sale_actual_platform_fee_check"?\s+CHECK/i.test(sql)) {
    errors.push('Missing CHECK constraint sale_actual_platform_fee_check.');
  }
  const immFn = extractFunctionBlock(
    sql,
    'salvage',
    'prevent_sale_tx_financial_mutation',
  );
  if (!immFn || !/SET\s+search_path\s*=\s*''/i.test(immFn)) {
    errors.push(
      'Missing salvage.prevent_sale_tx_financial_mutation() with SET search_path = "".',
    );
  } else if (!/"actualPlatformFeeMinor"/i.test(immFn)) {
    errors.push(
      'prevent_sale_tx_financial_mutation() must guard actualPlatformFeeMinor immutability.',
    );
  }
  const settleFn = extractFunctionBlock(
    sql,
    'salvage',
    'enforce_sale_settlement_transition',
  );
  if (!settleFn || !/SET\s+search_path\s*=\s*''/i.test(settleFn)) {
    errors.push(
      'Missing salvage.enforce_sale_settlement_transition() with SET search_path = "".',
    );
  } else if (!/actualPlatformFeeMinor/i.test(settleFn)) {
    errors.push(
      'enforce_sale_settlement_transition() must enforce initial NULL actualPlatformFeeMinor.',
    );
  }
  return {
    ok: errors.length === 0,
    errors,
  };
}

export function validateIssue23MigrationSql(
  rawSql: string,
): MigrationManifestValidationResult {
  const errors: string[] = [];
  if (typeof rawSql !== 'string' || rawSql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 23 migration SQL is empty or missing.'],
    };
  }
  const sql = stripSqlComments(rawSql);
  if (sql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 23 migration SQL contains only comments.'],
    };
  }
  if (/\bauth\s*\.\s*jwt\s*\(/i.test(sql)) {
    errors.push('Forbidden auth.jwt() reference detected in Issue 23 migration.');
  }
  if (/DISABLE\s+ROW\s+LEVEL\s+SECURITY|NO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(sql)) {
    errors.push('Issue 23 migration must never weaken ROW LEVEL SECURITY.');
  }
  if (/ALTER\s+DEFAULT\s+PRIVILEGES|ON\s+ALL\s+TABLES/i.test(sql)) {
    errors.push('Issue 23 migration must not add broad default or all-table grants.');
  }
  if (
    !/CREATE\s+TYPE\s+"?cannabis"?\."?CannabisPathogenStatus"?\s+AS\s+ENUM/i.test(
      sql,
    )
  ) {
    errors.push('Missing enum cannabis.CannabisPathogenStatus.');
  } else {
    for (const val of [
      'UNTESTED',
      'PENDING_LAB',
      'CLEAN',
      'QUARANTINED_POSITIVE',
    ]) {
      if (!new RegExp(`'${val}'`).test(sql)) {
        errors.push(`Missing CannabisPathogenStatus enum value '${val}'.`);
      }
    }
  }
  if (!/ALTER\s+TABLE\s+"?cannabis"?\."?CannabisLot"?/i.test(sql)) {
    errors.push('Missing ALTER TABLE "cannabis"."CannabisLot".');
  }
  for (const colPattern of [
    /"pathogenStatus"\s+"?cannabis"?\."?CannabisPathogenStatus"?\s+NOT\s+NULL\s+DEFAULT\s+'UNTESTED'/i,
    /"pathogenTestedAt"\s+TIMESTAMP/i,
    /"canopyAreaSqCm"\s+INTEGER/i,
    /"roomCode"\s+TEXT/i,
  ]) {
    if (!colPattern.test(sql)) {
      errors.push(`Missing expected CannabisLot column definition matching ${colPattern.source}.`);
    }
  }
  if (
    !/ADD\s+CONSTRAINT\s+"?cannabis_lot_canopy_area_non_negative"?\s+CHECK/i.test(
      sql,
    ) ||
    !/8000000/.test(sql)
  ) {
    errors.push(
      'Missing CHECK constraint cannabis_lot_canopy_area_non_negative with 8,000,000 cm² ceiling.',
    );
  }
  if (!/"CannabisLot_organizationId_pathogenStatus_idx"/i.test(sql)) {
    errors.push('Missing index CannabisLot_organizationId_pathogenStatus_idx.');
  }
  if (!/"CannabisLot_organizationId_parentMotherLotId_idx"/i.test(sql)) {
    errors.push('Missing index CannabisLot_organizationId_parentMotherLotId_idx.');
  }
  return {
    ok: errors.length === 0,
    errors,
  };
}

export function validateIssue25MigrationSql(
  rawSql: string,
): MigrationManifestValidationResult {
  const errors: string[] = [];
  if (typeof rawSql !== 'string' || rawSql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 25 migration SQL is empty or missing.'],
    };
  }
  const sql = stripSqlComments(rawSql);
  if (sql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 25 migration SQL contains only comments.'],
    };
  }

  const statements = splitSqlStatements(sql);

  if (/\bauth\s*\.\s*jwt\s*\(/i.test(sql)) {
    errors.push('Forbidden auth.jwt() reference detected in Issue 25 migration.');
  }
  if (/DISABLE\s+ROW\s+LEVEL\s+SECURITY|NO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(sql)) {
    errors.push('Issue 25 migration must never weaken ROW LEVEL SECURITY.');
  }
  if (/ALTER\s+DEFAULT\s+PRIVILEGES|ON\s+ALL\s+TABLES/i.test(sql)) {
    errors.push('Issue 25 migration must not add broad default or all-table grants.');
  }

  const labCoaTblRe = quoteTablePattern('cannabis', 'LabCoaRecord');
  const lotTblRe = quoteTablePattern('cannabis', 'CannabisLot');

  if (!new RegExp(`CREATE\\s+TABLE\\s+${labCoaTblRe}\\s*\\(`, 'i').test(sql)) {
    errors.push('Missing CREATE TABLE "cannabis"."LabCoaRecord".');
  }
  if (
    !/"LabCoaRecord_organizationId_cannabisLotId_testedAt_createdAt_id_idx"/i.test(
      sql,
    )
  ) {
    errors.push(
      'Missing deterministic composite index LabCoaRecord_organizationId_cannabisLotId_testedAt_createdAt_id_idx.',
    );
  }

  if (
    !new RegExp(
      `ALTER\\s+TABLE\\s+${labCoaTblRe}\\s+ADD\\s+CONSTRAINT\\s+[^;]+FOREIGN\\s+KEY\\s*\\(\\s*"organizationId"\\s*,\\s*"cannabisLotId"\\s*\\)\\s*REFERENCES\\s+${lotTblRe}\\s*\\(\\s*"organizationId"\\s*,\\s*"id"\\s*\\)`,
      'i',
    ).test(sql)
  ) {
    errors.push(
      'Missing composite tenant FK ("organizationId", "cannabisLotId") on "cannabis"."LabCoaRecord" -> "cannabis"."CannabisLot".',
    );
  }

  if (
    !new RegExp(
      `ALTER\\s+TABLE\\s+${labCoaTblRe}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY\\b`,
      'i',
    ).test(sql) ||
    !new RegExp(
      `ALTER\\s+TABLE\\s+${labCoaTblRe}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY\\b`,
      'i',
    ).test(sql)
  ) {
    errors.push('Missing ENABLE/FORCE ROW LEVEL SECURITY on "cannabis"."LabCoaRecord".');
  }

  const policyStmt = statements.find((stmt) =>
    new RegExp(
      `CREATE\\s+POLICY\\s+"?tenant_isolation_lab_coa_record"?\\s+ON\\s+${labCoaTblRe}`,
      'i',
    ).test(stmt),
  );
  if (
    !policyStmt ||
    !/\bUSING\s*\([\s\S]*?"shared"\."current_org_id"\(\)/i.test(policyStmt) ||
    !/\bWITH\s+CHECK\s*\([\s\S]*?"shared"\."current_org_id"\(\)/i.test(
      policyStmt,
    )
  ) {
    errors.push(
      'Policy "tenant_isolation_lab_coa_record" must enforce "shared"."current_org_id"() in both USING and WITH CHECK.',
    );
  }

  const revokeIdx = statements.findIndex((stmt) =>
    new RegExp(
      `^REVOKE\\s+ALL\\s+ON\\s+TABLE\\s+${labCoaTblRe}\\s+FROM\\s+[^;]*\\bPUBLIC\\b[^;]*\\berp_app_user\\b`,
      'i',
    ).test(stmt),
  );
  const grantIdx = statements.findIndex((stmt) =>
    new RegExp(
      `^GRANT\\s+SELECT\\s*,\\s*INSERT\\s+ON\\s+TABLE\\s+${labCoaTblRe}\\s+TO\\s+erp_app_user\\b`,
      'i',
    ).test(stmt),
  );
  if (revokeIdx === -1 || grantIdx === -1 || grantIdx <= revokeIdx) {
    errors.push(
      'Must execute REVOKE ALL ON TABLE "cannabis"."LabCoaRecord" FROM PUBLIC, erp_app_user followed by GRANT SELECT, INSERT TO erp_app_user.',
    );
  }

  const forbiddenLabCoaGrant = statements.some(
    (stmt) =>
      /^GRANT\b/i.test(stmt) &&
      new RegExp(`\\bON\\s+(?:TABLE\\s+)?${labCoaTblRe}(?=[\\s;,(]|$)`, 'i').test(
        stmt,
      ) &&
      /\bTO\s+[^;]*\berp_app_user\b/i.test(stmt) &&
      /\b(?:UPDATE|DELETE|TRUNCATE|ALL)\b/i.test(stmt),
  );
  if (forbiddenLabCoaGrant) {
    errors.push(
      'Forbidden UPDATE/DELETE/TRUNCATE/ALL grant detected on "cannabis"."LabCoaRecord" for erp_app_user.',
    );
  }

  const lockCoaTrig = statements.some((stmt) =>
    new RegExp(
      `CREATE\\s+TRIGGER\\s+"?lock_lab_coa_record"?\\s+BEFORE\\s+UPDATE\\s+OR\\s+DELETE\\s+ON\\s+${labCoaTblRe}[\\s\\S]*?\\bEXECUTE\\s+(?:FUNCTION|PROCEDURE)\\s+"?shared"?\\."?prevent_audit_tampering"?\\s*\\(`,
      'i',
    ).test(stmt),
  );
  if (!lockCoaTrig) {
    errors.push(
      'Missing BEFORE UPDATE OR DELETE trigger "lock_lab_coa_record" invoking "shared"."prevent_audit_tampering"().',
    );
  }

  if (
    !new RegExp(
      `ALTER\\s+TABLE\\s+${labCoaTblRe}\\s+ADD\\s+CONSTRAINT\\s+"?cannabis_lab_coa_bps_and_key_check"?\\s+CHECK\\s*\\(`,
      'i',
    ).test(sql)
  ) {
    errors.push('Missing CHECK constraint "cannabis_lab_coa_bps_and_key_check".');
  }

  for (const colPattern of [
    /"nncpSubmittedAt"\s+TIMESTAMP/i,
    /"pcpDocumentStorageKey"\s+TEXT/i,
    /"pcpSha256Hash"\s+TEXT/i,
    /"releaseProductClass"\s+TEXT/i,
    /"qapReleasedAt"\s+TIMESTAMP/i,
    /"qapReleasedByUserId"\s+UUID/i,
  ]) {
    if (!colPattern.test(sql)) {
      errors.push(`Missing CannabisLot column definition matching ${colPattern.source}.`);
    }
  }

  const lotCheckStmt = statements.find((stmt) =>
    new RegExp(
      `ALTER\\s+TABLE\\s+${lotTblRe}\\s+ADD\\s+CONSTRAINT\\s+"?cannabis_lot_qap_release_and_pcp_check"?\\s+CHECK\\s*\\(`,
      'i',
    ).test(stmt),
  );
  if (!lotCheckStmt) {
    errors.push(
      'Missing CHECK constraint "cannabis_lot_qap_release_and_pcp_check" on "cannabis"."CannabisLot".',
    );
  } else {
    if (!/"pathogenStatus"\s*<>\s*'QUARANTINED_POSITIVE'/i.test(lotCheckStmt)) {
      errors.push(
        '"cannabis_lot_qap_release_and_pcp_check" must forbid qapReleasedAt when pathogenStatus = QUARANTINED_POSITIVE.',
      );
    }
    if (
      !/"lotStage"\s+IN\s*\(\s*'MOTHER_PLANT'\s*,\s*'CLONE_TRAY'\s*,\s*'VEGETATIVE_BATCH'\s*\)/i.test(
        lotCheckStmt,
      )
    ) {
      errors.push(
        '"cannabis_lot_qap_release_and_pcp_check" must restrict VEGETATIVE_PLANTS_OR_SEEDS strictly to vegetative lotStage values.',
      );
    }
    if (
      !/'CANNABIS_EXTRACT'\s*,\s*'CANNABIS_TOPICAL'\s*,\s*'EDIBLE_CANNABIS'/i.test(
        lotCheckStmt,
      ) ||
      !/"nncpNoticeId"/i.test(lotCheckStmt) ||
      !/"nncpSubmittedAt"/i.test(lotCheckStmt) ||
      !/"pcpDocumentStorageKey"/i.test(lotCheckStmt)
    ) {
      errors.push(
        '"cannabis_lot_qap_release_and_pcp_check" must enforce non-empty nncpNoticeId, nncpSubmittedAt, and pcpDocumentStorageKey on released extract/topical/edible lots.',
      );
    }
  }

  const revokeFn = extractFunctionBlock(
    sql,
    'cannabis',
    'revoke_qap_release_on_compliance_hold',
  );
  if (
    !revokeFn ||
    !/SET\s+search_path\s*=\s*''/i.test(revokeFn) ||
    !/NEW\."qapReleasedByUserId"\s+IS\s+NOT\s+DISTINCT\s+FROM\s+OLD\."qapReleasedByUserId"/i.test(
      revokeFn,
    ) ||
    !/NEW\."qapReleasedAt"\s+IS\s+NOT\s+DISTINCT\s+FROM\s+OLD\."qapReleasedAt"/i.test(
      revokeFn,
    )
  ) {
    errors.push(
      'Missing "cannabis"."revoke_qap_release_on_compliance_hold"() with SET search_path = "" and IS NOT DISTINCT FROM release-pair guard.',
    );
  }

  if (
    !statements.some((stmt) =>
      /^REVOKE\s+ALL\s+ON\s+FUNCTION\s+"?cannabis"?\."?revoke_qap_release_on_compliance_hold"?\s*\(\s*\)\s+FROM\s+PUBLIC\b/i.test(
        stmt,
      ),
    )
  ) {
    errors.push(
      'Must REVOKE ALL ON FUNCTION "cannabis"."revoke_qap_release_on_compliance_hold"() FROM PUBLIC.',
    );
  }

  if (
    !statements.some((stmt) =>
      new RegExp(
        `CREATE\\s+TRIGGER\\s+"?revoke_qap_release_on_compliance_hold"?\\s+BEFORE\\s+UPDATE\\s+ON\\s+${lotTblRe}[\\s\\S]*?\\bEXECUTE\\s+(?:FUNCTION|PROCEDURE)\\s+"?cannabis"?\\."?revoke_qap_release_on_compliance_hold"?\\s*\\(`,
        'i',
      ).test(stmt),
    )
  ) {
    errors.push(
      'Missing BEFORE UPDATE trigger "revoke_qap_release_on_compliance_hold" on "cannabis"."CannabisLot".',
    );
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

export function validateIssue26MigrationSql(
  rawSql: string,
): MigrationManifestValidationResult {
  const errors: string[] = [];
  if (typeof rawSql !== 'string' || rawSql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 26 migration SQL is empty or missing.'],
    };
  }
  const sql = stripSqlComments(rawSql);
  if (sql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 26 migration SQL contains only comments.'],
    };
  }

  if (/\bauth\s*\.\s*jwt\s*\(/i.test(sql)) {
    errors.push('Forbidden auth.jwt() reference detected in Issue 26 migration.');
  }
  if (/DISABLE\s+ROW\s+LEVEL\s+SECURITY|NO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(sql)) {
    errors.push('Issue 26 migration must never weaken ROW LEVEL SECURITY.');
  }
  if (/ALTER\s+DEFAULT\s+PRIVILEGES|ON\s+ALL\s+TABLES/i.test(sql)) {
    errors.push('Issue 26 migration must not add broad default or all-table grants.');
  }

  if (
    !/ALTER\s+TYPE\s+"?shared"?\."?ExpenseCategory"?\s+ADD\s+VALUE\s+(?:IF\s+NOT\s+EXISTS\s+)?'FACILITY_RETROFIT_CAPEX'/i.test(
      sql,
    )
  ) {
    errors.push(
      'Missing ALTER TYPE "shared"."ExpenseCategory" ADD VALUE \'FACILITY_RETROFIT_CAPEX\'.',
    );
  }

  const lotTblRe = quoteTablePattern('cannabis', 'CannabisLot');
  if (
    !new RegExp(
      `ALTER\\s+TABLE\\s+${lotTblRe}\\s+ADD\\s+COLUMN\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?"macroPhotoUrls"\\s+TEXT\\[\\]\\s+NOT\\s+NULL\\s+DEFAULT\\s+ARRAY\\[\\]::TEXT\\[\\]`,
      'i',
    ).test(sql)
  ) {
    errors.push(
      'Missing ALTER TABLE "cannabis"."CannabisLot" ADD COLUMN "macroPhotoUrls" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[].',
    );
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

export function validateIssue27MigrationSql(
  rawSql: string,
): MigrationManifestValidationResult {
  const errors: string[] = [];
  if (typeof rawSql !== 'string' || rawSql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 27 migration SQL is empty or missing.'],
    };
  }
  const sql = stripSqlComments(rawSql);
  if (sql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 27 migration SQL contains only comments.'],
    };
  }

  const statements = splitSqlStatements(sql);

  if (/\bauth\s*\.\s*jwt\s*\(/i.test(sql)) {
    errors.push('Forbidden auth.jwt() reference detected in Issue 27 migration.');
  }
  if (/DISABLE\s+ROW\s+LEVEL\s+SECURITY|NO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(sql)) {
    errors.push('Issue 27 migration must never weaken ROW LEVEL SECURITY.');
  }
  if (/ALTER\s+DEFAULT\s+PRIVILEGES|ON\s+ALL\s+TABLES/i.test(sql)) {
    errors.push('Issue 27 migration must not add broad default or all-table grants.');
  }

  if (
    !/ALTER\s+TYPE\s+"?shared"?\."?UserRole"?\s+ADD\s+VALUE\s+(?:IF\s+NOT\s+EXISTS\s+)?'EDGE_GATEWAY'/i.test(
      sql,
    )
  ) {
    errors.push('Missing ALTER TYPE "shared"."UserRole" ADD VALUE \'EDGE_GATEWAY\'.');
  }

  if (/'EDGE_GATEWAY'\s*::\s*"?shared"?\."?UserRole"?/i.test(sql)) {
    errors.push(
      'Issue 27 migration must not cast EDGE_GATEWAY to shared.UserRole in the same transaction (SQLSTATE 55P04).',
    );
  }

  if (!/CREATE\s+SCHEMA\s+(?:IF\s+NOT\s+EXISTS\s+)?"?facility"?\b/i.test(sql)) {
    errors.push('Missing CREATE SCHEMA "facility".');
  }
  if (
    !/REVOKE\s+ALL\s+ON\s+SCHEMA\s+"?facility"?\s+FROM\s+PUBLIC\b/i.test(sql) ||
    !/GRANT\s+USAGE\s+ON\s+SCHEMA\s+"?facility"?\s+TO\s+erp_app_user\b/i.test(sql)
  ) {
    errors.push(
      'Schema "facility" must REVOKE ALL FROM PUBLIC and GRANT USAGE TO erp_app_user.',
    );
  }

  // Baseline 0009 expectations (pre-0011) for validateIssue27MigrationSql(sql0009)
  const facilityTables = EXPECTED_INCREMENTAL_TABLES.filter(
    (t) => t.schema === 'facility',
  ).map((t) => {
    if (t.table === 'FacilityAlertIncident') {
      return {
        ...t,
        allowedUpdateColumns: ['acknowledgedByUserId', 'resolvedAt', 'notes'],
      };
    }
    if (t.table === 'FacilityEdgeToken') {
      return {
        ...t,
        requiredPolicies: [
          'tenant_select_facility_edge_token',
          'tenant_insert_facility_edge_token_cfo',
          'tenant_update_facility_edge_token',
        ],
      };
    }
    return t;
  });
  for (const spec of facilityTables) {
    const tblRe = quoteTablePattern(spec.schema, spec.table);
    const fqName = `"${spec.schema}"."${spec.table}"`;

    if (!new RegExp(`CREATE\\s+TABLE\\s+${tblRe}\\s*\\(`, 'i').test(sql)) {
      errors.push(`Missing CREATE TABLE for ${fqName}.`);
    }
    if (
      !new RegExp(
        `ALTER\\s+TABLE\\s+${tblRe}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY\\b`,
        'i',
      ).test(sql) ||
      !new RegExp(
        `ALTER\\s+TABLE\\s+${tblRe}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY\\b`,
        'i',
      ).test(sql)
    ) {
      errors.push(`Missing ENABLE/FORCE ROW LEVEL SECURITY on ${fqName}.`);
    }

    const revokeIdx = statements.findIndex((stmt) =>
      new RegExp(
        `^REVOKE\\s+ALL\\s+ON\\s+TABLE\\s+${tblRe}\\s+FROM\\s+[^;]*\\bPUBLIC\\b[^;]*\\berp_app_user\\b`,
        'i',
      ).test(stmt),
    );
    const tableGrantStmts = statements.filter(
      (stmt) =>
        /^GRANT\b/i.test(stmt) &&
        /\bTO\s+[^;]*\berp_app_user\b/i.test(stmt) &&
        new RegExp(`\\bON\\s+(?:TABLE\\s+)?${tblRe}(?=[\\s;,(]|$)`, 'i').test(
          stmt,
        ),
    );
    const firstGrantIdx = statements.findIndex(
      (stmt) =>
        /^GRANT\b/i.test(stmt) &&
        /\bTO\s+[^;]*\berp_app_user\b/i.test(stmt) &&
        new RegExp(`\\bON\\s+(?:TABLE\\s+)?${tblRe}(?=[\\s;,(]|$)`, 'i').test(
          stmt,
        ),
    );
    if (
      revokeIdx === -1 ||
      firstGrantIdx === -1 ||
      firstGrantIdx <= revokeIdx
    ) {
      errors.push(
        `Must execute REVOKE ALL ON TABLE ${fqName} FROM PUBLIC, erp_app_user before GRANT TO erp_app_user.`,
      );
    }

    for (const priv of spec.allowedRuntimePrivs) {
      if (
        !tableGrantStmts.some((stmt) =>
          new RegExp(`^GRANT\\s+[^;]*\\b${priv}\\b`, 'i').test(stmt),
        )
      ) {
        errors.push(`Missing GRANT ${priv} on ${fqName} to erp_app_user.`);
      }
    }
    for (const priv of spec.forbiddenRuntimePrivs) {
      if (
        tableGrantStmts.some((stmt) => {
          if (priv === 'UPDATE' && spec.allowedUpdateColumns) {
            return /^GRANT\s+[^;]*\bUPDATE\b(?!\s*\()/i.test(stmt);
          }
          return new RegExp(`^GRANT\\s+[^;]*\\b(?:${priv}|ALL)\\b`, 'i').test(
            stmt,
          );
        })
      ) {
        errors.push(
          `Forbidden GRANT ${priv} detected on ${fqName} for erp_app_user.`,
        );
      }
    }

    if (spec.allowedUpdateColumns) {
      if (
        tableGrantStmts.some((stmt) =>
          /^GRANT\s+[^;]*\bUPDATE\b(?!\s*\()/i.test(stmt),
        )
      ) {
        errors.push(
          `Forbidden table-wide GRANT UPDATE detected on ${fqName} for erp_app_user.`,
        );
      }
      const colUpdateStmt = tableGrantStmts.find((stmt) =>
        /^GRANT\s+[^;]*\bUPDATE\s*\(/i.test(stmt),
      );
      if (!colUpdateStmt) {
        errors.push(
          `Missing column-restricted GRANT UPDATE (...) on ${fqName} to erp_app_user.`,
        );
      } else {
        for (const col of spec.allowedUpdateColumns) {
          if (
            !new RegExp(`"${escapeRegExp(col)}"|\\b${escapeRegExp(col)}\\b`).test(
              colUpdateStmt,
            )
          ) {
            errors.push(
              `Missing allowed UPDATE column "${col}" on ${fqName}.`,
            );
          }
        }
        for (const col of spec.forbiddenUpdateColumns ?? []) {
          if (
            new RegExp(`"${escapeRegExp(col)}"|\\b${escapeRegExp(col)}\\b`).test(
              colUpdateStmt,
            )
          ) {
            errors.push(
              `Forbidden privileged UPDATE column "${col}" granted on ${fqName}.`,
            );
          }
        }
      }
    }

    for (const policyName of spec.requiredPolicies) {
      const policyStmt = statements.find((stmt) =>
        new RegExp(
          `CREATE\\s+POLICY\\s+"?${escapeRegExp(policyName)}"?\\s+ON\\s+${tblRe}(?=[\\s;,(]|$)`,
          'i',
        ).test(stmt),
      );
      if (!policyStmt) {
        errors.push(`Missing RLS policy "${policyName}" on ${fqName}.`);
      } else if (
        policyName.startsWith('tenant_isolation_') &&
        (!/\bUSING\s*\([\s\S]*?"shared"\."current_org_id"\(\)/i.test(policyStmt) ||
          !/\bWITH\s+CHECK\s*\([\s\S]*?"shared"\."current_org_id"\(\)/i.test(
            policyStmt,
          ))
      ) {
        errors.push(
          `Policy "${policyName}" on ${fqName} must enforce "shared"."current_org_id"() in USING and WITH CHECK.`,
        );
      }
    }
  }

  // FacilityEdgeToken SELECT scoping (ARCHITECT_CFO or own EDGE_GATEWAY)
  const edgeTokenSelectPolicy = statements.find((stmt) =>
    new RegExp(
      `CREATE\\s+POLICY\\s+"?tenant_select_facility_edge_token"?\\s+ON\\s+${quoteTablePattern('facility', 'FacilityEdgeToken')}`,
      'i',
    ).test(stmt),
  );
  if (
    !edgeTokenSelectPolicy ||
    !/ARCHITECT_CFO/.test(edgeTokenSelectPolicy) ||
    !/EDGE_GATEWAY/.test(edgeTokenSelectPolicy) ||
    !/"serviceUserId"\s*=\s*"shared"\."current_user_id"\(\)/i.test(
      edgeTokenSelectPolicy,
    )
  ) {
    errors.push(
      'Policy "tenant_select_facility_edge_token" must restrict SELECT to ARCHITECT_CFO or own EDGE_GATEWAY serviceUserId.',
    );
  }

  // Composite FKs (0009 baseline excludes 0011's acknowledgedByMembershipId FK)
  for (const fk of EXPECTED_INCREMENTAL_COMPOSITE_TENANT_FKS.filter(
    (item) =>
      item.schema === 'facility' && item.column !== 'acknowledgedByMembershipId',
  )) {
    const childRe = quoteTablePattern(fk.schema, fk.table);
    const parentRe = quoteTablePattern(fk.targetSchema, fk.targetTable);
    const targetCol = fk.targetColumn ?? 'id';
    const compositeFkPattern = new RegExp(
      `ALTER\\s+TABLE\\s+${childRe}\\s+ADD\\s+CONSTRAINT\\s+[^;]+FOREIGN\\s+KEY\\s*\\(\\s*"organizationId"\\s*,\\s*"${escapeRegExp(fk.column)}"\\s*\\)\\s*REFERENCES\\s+${parentRe}\\s*\\(\\s*"organizationId"\\s*,\\s*"${escapeRegExp(targetCol)}"\\s*\\)`,
      'i',
    );
    if (!compositeFkPattern.test(sql)) {
      errors.push(
        `Missing composite tenant FK ("organizationId", "${fk.column}") on "${fk.schema}"."${fk.table}" -> "${fk.targetSchema}"."${fk.targetTable}"("${targetCol}").`,
      );
    }
  }

  // CHECK constraints (0009 baseline excludes 0011's FacilityAlertIncident_ack_pairing_check)
  for (const check of EXPECTED_INCREMENTAL_CHECK_CONSTRAINTS.filter(
    (c) =>
      c.schema === 'facility' &&
      c.name !== 'FacilityAlertIncident_ack_pairing_check',
  )) {
    const tblRe = quoteTablePattern(check.schema, check.table);
    if (
      !new RegExp(
        `ALTER\\s+TABLE\\s+${tblRe}\\s+ADD\\s+CONSTRAINT\\s+"?${escapeRegExp(check.name)}"?\\s+CHECK\\s*\\(`,
        'i',
      ).test(sql)
    ) {
      errors.push(
        `Missing CHECK constraint "${check.name}" on "${check.schema}"."${check.table}".`,
      );
    }
  }

  // SECURITY DEFINER edge token resolver with dual current_org_id/current_user_id guard
  const resolverFn = extractFunctionBlock(
    sql,
    'facility',
    'resolve_edge_token_by_hash',
  );
  if (
    !resolverFn ||
    !/\bSECURITY\s+DEFINER\b/i.test(resolverFn) ||
    !/SET\s+search_path\s*=\s*''/i.test(resolverFn) ||
    !/"shared"\."current_org_id"\(\)\s+IS\s+NULL/i.test(resolverFn) ||
    !/"shared"\."current_user_id"\(\)\s+IS\s+NULL/i.test(resolverFn)
  ) {
    errors.push(
      '"facility"."resolve_edge_token_by_hash"(text) must specify SECURITY DEFINER, SET search_path = \'\', and fail-closed current_org_id()/current_user_id() IS NULL guards.',
    );
  }
  const resolverSig = /(?:"facility"|facility)\s*\.\s*(?:"resolve_edge_token_by_hash"|resolve_edge_token_by_hash)\s*\(\s*text\s*\)/i;
  if (
    !statements.some(
      (stmt) =>
        /^REVOKE\s+ALL\s+ON\s+FUNCTION\b/i.test(stmt) &&
        /\bFROM\s+PUBLIC\b/i.test(stmt) &&
        resolverSig.test(stmt),
    ) ||
    !statements.some(
      (stmt) =>
        /^GRANT\s+EXECUTE\s+ON\s+FUNCTION\b/i.test(stmt) &&
        /\bTO\s+erp_app_user\b/i.test(stmt) &&
        resolverSig.test(stmt),
    )
  ) {
    errors.push(
      '"facility"."resolve_edge_token_by_hash"(text) must REVOKE ALL FROM PUBLIC and GRANT EXECUTE TO erp_app_user.',
    );
  }

  // Triggers & lifecycle guard
  for (const trig of EXPECTED_INCREMENTAL_TRIGGERS.filter(
    (t) => t.schema === 'facility',
  )) {
    const tblRe = quoteTablePattern(trig.schema, trig.table);
    const fnRe = quoteTablePattern(trig.functionSchema, trig.functionName);
    const trigStmt = statements.find((stmt) =>
      new RegExp(
        `CREATE\\s+TRIGGER\\s+"?${escapeRegExp(trig.triggerName)}"?\\s+BEFORE\\s+[\\s\\S]*?\\bON\\s+${tblRe}(?=[\\s;,(]|$)[\\s\\S]*?\\bEXECUTE\\s+(?:FUNCTION|PROCEDURE)\\s+${fnRe}\\s*\\(`,
        'i',
      ).test(stmt),
    );
    if (!trigStmt) {
      errors.push(
        `Missing trigger "${trig.triggerName}" on "${trig.schema}"."${trig.table}".`,
      );
      continue;
    }
    for (const evt of trig.events) {
      if (!new RegExp(`\\b${evt}\\b`, 'i').test(trigStmt)) {
        errors.push(
          `Trigger "${trig.triggerName}" on "${trig.schema}"."${trig.table}" must fire on ${evt}.`,
        );
      }
    }
  }

  const edgeTokenGuardFn = extractFunctionBlock(
    sql,
    'facility',
    'guard_facility_edge_token_lifecycle',
  );
  if (
    !edgeTokenGuardFn ||
    !/SET\s+search_path\s*=\s*''/i.test(edgeTokenGuardFn) ||
    !/EDGE_GATEWAY/.test(edgeTokenGuardFn)
  ) {
    errors.push(
      'Missing "facility"."guard_facility_edge_token_lifecycle"() with SET search_path = \'\' and EDGE_GATEWAY membership role verification.',
    );
  }

  // Null-safe AS RESTRICTIVE EDGE_GATEWAY containment policies
  if (
    /"shared"\."current_role"\(\)\s*(?:<>|!=)\s*'EDGE_GATEWAY'/i.test(sql)
  ) {
    errors.push(
      'EDGE_GATEWAY AS RESTRICTIVE policies must use null-safe IS DISTINCT FROM \'EDGE_GATEWAY\' rather than <> or !=.',
    );
  }
  for (const pol of EXPECTED_EDGE_GATEWAY_RESTRICTIVE_POLICIES.filter(
    (p) => !p.table.startsWith('CannabisWholesale'),
  )) {
    const tblRe = quoteTablePattern(pol.schema, pol.table);
    const stmt = statements.find((s) =>
      new RegExp(
        `CREATE\\s+POLICY\\s+"?${escapeRegExp(pol.policyName)}"?\\s+ON\\s+${tblRe}(?=[\\s;,(]|$)`,
        'i',
      ).test(s),
    );
    if (!stmt) {
      errors.push(
        `Missing EDGE_GATEWAY containment policy "${pol.policyName}" on "${pol.schema}"."${pol.table}".`,
      );
      continue;
    }
    if (
      !/\bAS\s+RESTRICTIVE\b/i.test(stmt) ||
      !new RegExp(`\\bFOR\\s+${pol.command}\\b`, 'i').test(stmt) ||
      !/"shared"\."current_role"\(\)\s+IS\s+DISTINCT\s+FROM\s+'EDGE_GATEWAY'/i.test(
        stmt,
      )
    ) {
      errors.push(
        `Containment policy "${pol.policyName}" on "${pol.schema}"."${pol.table}" must use AS RESTRICTIVE FOR ${pol.command} with "shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY'.`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

export function validateIssue39MigrationSql(
  rawSql: string,
): MigrationManifestValidationResult {
  const errors: string[] = [];
  if (typeof rawSql !== 'string' || rawSql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 39 migration SQL is empty or missing.'],
    };
  }
  const sql = stripSqlComments(rawSql);
  if (sql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 39 migration SQL contains only comments.'],
    };
  }

  const statements = splitSqlStatements(sql);

  if (/\bauth\s*\.\s*jwt\s*\(/i.test(sql)) {
    errors.push('Forbidden auth.jwt() reference detected in Issue 39 migration.');
  }
  if (
    /DISABLE\s+ROW\s+LEVEL\s+SECURITY|NO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(
      sql,
    )
  ) {
    errors.push('Issue 39 migration must never weaken ROW LEVEL SECURITY.');
  }
  if (/ALTER\s+DEFAULT\s+PRIVILEGES|ON\s+ALL\s+TABLES/i.test(sql)) {
    errors.push(
      'Issue 39 migration must not add broad default or all-table grants.',
    );
  }
  if (
    /GRANT\s+(?:ALL|INSERT|DELETE|UPDATE\s*\([^)]*"mfaEnrolled")[^;]*ON\s+(?:TABLE\s+)?"?shared"?\."?User"?/i.test(
      sql,
    )
  ) {
    errors.push(
      'Issue 39 migration must never grant direct INSERT/DELETE/mfaEnrolled UPDATE on shared."User" to erp_app_user.',
    );
  }

  const syncFn = extractFunctionBlock(sql, 'shared', 'sync_user_mfa_enrolled');
  if (
    !syncFn ||
    !/\bSECURITY\s+DEFINER\b/i.test(syncFn) ||
    !/SET\s+search_path\s*=\s*''/i.test(syncFn) ||
    !/"shared"\."current_user_id"\(\)/i.test(syncFn) ||
    !/EDGE_GATEWAY/i.test(syncFn)
  ) {
    errors.push(
      'Missing or unhardened SECURITY DEFINER helper "shared"."sync_user_mfa_enrolled".',
    );
  }

  const syncRevoke = statements.some(
    (stmt) =>
      /^REVOKE\s+ALL\s+ON\s+FUNCTION\b/i.test(stmt) &&
      /\bFROM\s+PUBLIC\b/i.test(stmt) &&
      /"?shared"?\."?sync_user_mfa_enrolled"?\s*\(\s*boolean\s*\)/i.test(stmt),
  );
  const syncGrant = statements.some(
    (stmt) =>
      /^GRANT\s+EXECUTE\s+ON\s+FUNCTION\b/i.test(stmt) &&
      /\bTO\s+erp_app_user\b/i.test(stmt) &&
      /"?shared"?\."?sync_user_mfa_enrolled"?\s*\(\s*boolean\s*\)/i.test(stmt),
  );
  if (!syncRevoke || !syncGrant) {
    errors.push(
      'Helper "shared"."sync_user_mfa_enrolled(boolean)" must REVOKE ALL FROM PUBLIC and GRANT EXECUTE TO erp_app_user.',
    );
  }

  const onboardFn = extractFunctionBlock(
    sql,
    'shared',
    'onboard_user_to_current_org',
  );
  if (
    !onboardFn ||
    !/\bSECURITY\s+DEFINER\b/i.test(onboardFn) ||
    !/SET\s+search_path\s*=\s*''/i.test(onboardFn) ||
    !/"shared"\."current_org_id"\(\)/i.test(onboardFn) ||
    !/"shared"\."current_user_id"\(\)/i.test(onboardFn) ||
    !/ARCHITECT_CFO/i.test(onboardFn) ||
    !/MEMBERSHIP_ONBOARDED/i.test(onboardFn)
  ) {
    errors.push(
      'Missing or unhardened SECURITY DEFINER helper "shared"."onboard_user_to_current_org".',
    );
  }

  const onboardRevoke = statements.some(
    (stmt) =>
      /^REVOKE\s+ALL\s+ON\s+FUNCTION\b/i.test(stmt) &&
      /\bFROM\s+PUBLIC\b/i.test(stmt) &&
      /"?shared"?\."?onboard_user_to_current_org"?\s*\(/i.test(stmt),
  );
  const onboardGrant = statements.some(
    (stmt) =>
      /^GRANT\s+EXECUTE\s+ON\s+FUNCTION\b/i.test(stmt) &&
      /\bTO\s+erp_app_user\b/i.test(stmt) &&
      /"?shared"?\."?onboard_user_to_current_org"?\s*\(/i.test(stmt),
  );
  if (!onboardRevoke || !onboardGrant) {
    errors.push(
      'Helper "shared"."onboard_user_to_current_org(...)" must REVOKE ALL FROM PUBLIC and GRANT EXECUTE TO erp_app_user.',
    );
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

/**
 * Deterministically validates Issue #40 (migration 0011) DDL for:
 * - FacilityAlertIncident acknowledgment columns (acknowledgedAt, acknowledgedByMembershipId),
 *   composite intra-tenant FK, pairing CHECK constraint, and expanded erp_app_user column UPDATE grant
 * - FacilityEdgeToken RLS policies allowing ARCHITECT_CFO and CANNABIS_QAP_COMPLIANCE
 * - Hardened SECURITY DEFINER helper facility.ensure_org_edge_gateway_service_user
 */
export function validateIssue40MigrationSql(
  rawSql: string,
): MigrationManifestValidationResult {
  const errors: string[] = [];

  if (typeof rawSql !== 'string' || rawSql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 40 migration SQL is empty or missing.'],
    };
  }

  const sql = stripSqlComments(rawSql);
  if (sql.trim().length === 0) {
    return {
      ok: false,
      errors: [
        'Issue 40 migration SQL contains only comments and no executable DDL.',
      ],
    };
  }

  const statements = splitSqlStatements(sql);

  if (/\bauth\s*\.\s*jwt\s*\(/i.test(sql)) {
    errors.push(
      'Forbidden auth.jwt() reference detected in Issue 40 migration.',
    );
  }

  if (
    !/rolsuper\s*=\s*true\s+OR\s+rolbypassrls\s*=\s*true/i.test(sql) ||
    !/RAISE\s+EXCEPTION/i.test(sql)
  ) {
    errors.push(
      'Missing migration-time BYPASSRLS/SUPERUSER owner assertion in Issue 40 migration.',
    );
  }

  if (
    /DISABLE\s+ROW\s+LEVEL\s+SECURITY|NO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(
      sql,
    ) ||
    /\b(?:CREATE|ALTER)\s+ROLE\b[^;]*\bBYPASSRLS\b/i.test(sql)
  ) {
    errors.push(
      'Issue 40 migration must never disable or weaken ROW LEVEL SECURITY.',
    );
  }

  if (
    /GRANT\s+(?:ALL|INSERT|DELETE|UPDATE\s*\([^)]*"mfaEnrolled")[^;]*ON\s+(?:TABLE\s+)?"?shared"?\."?User"?/i.test(
      sql,
    )
  ) {
    errors.push(
      'Issue 40 migration must never grant direct INSERT/DELETE/UPDATE on shared."User" to erp_app_user.',
    );
  }

  // FacilityAlertIncident columns, composite FK, pairing CHECK, and column-level UPDATE grant
  if (
    !/"acknowledgedAt"\s+TIMESTAMP\(3\)/i.test(sql) ||
    !/"acknowledgedByMembershipId"\s+UUID/i.test(sql)
  ) {
    errors.push(
      'Issue 40 migration must add "acknowledgedAt" TIMESTAMP(3) and "acknowledgedByMembershipId" UUID to facility."FacilityAlertIncident".',
    );
  }

  if (
    !/FOREIGN\s+KEY\s*\(\s*"organizationId"\s*,\s*"acknowledgedByMembershipId"\s*\)\s*REFERENCES\s+"shared"\."OrganizationMembership"\s*\(\s*"organizationId"\s*,\s*"id"\s*\)/i.test(
      sql,
    )
  ) {
    errors.push(
      'Issue 40 migration must add composite intra-tenant FK ("organizationId", "acknowledgedByMembershipId") -> "shared"."OrganizationMembership"("organizationId", "id").',
    );
  }

  if (
    !/ADD\s+CONSTRAINT\s+"?FacilityAlertIncident_ack_pairing_check"?\s+CHECK\s*\(/i.test(
      sql,
    )
  ) {
    errors.push(
      'Issue 40 migration must add CHECK constraint "FacilityAlertIncident_ack_pairing_check".',
    );
  }

  const incidentUpdateGrant = statements.find(
    (stmt) =>
      /^GRANT\s+UPDATE\s*\(/i.test(stmt) &&
      /\bON\s+(?:TABLE\s+)?"?facility"?\."?FacilityAlertIncident"?/i.test(
        stmt,
      ) &&
      /\bTO\s+erp_app_user\b/i.test(stmt),
  );
  if (
    !incidentUpdateGrant ||
    !/"acknowledgedByMembershipId"/.test(incidentUpdateGrant) ||
    !/"acknowledgedAt"/.test(incidentUpdateGrant)
  ) {
    errors.push(
      'Issue 40 migration must grant column-restricted UPDATE including "acknowledgedByMembershipId" and "acknowledgedAt" on facility."FacilityAlertIncident" to erp_app_user.',
    );
  }

  // FacilityEdgeToken RLS policies for ARCHITECT_CFO + CANNABIS_QAP_COMPLIANCE
  for (const policyName of [
    'tenant_select_facility_edge_token',
    'tenant_insert_facility_edge_token_admin',
    'tenant_update_facility_edge_token',
  ]) {
    const policyStmt = statements.find((stmt) =>
      new RegExp(
        `CREATE\\s+POLICY\\s+"?${escapeRegExp(policyName)}"?\\s+ON\\s+${quoteTablePattern('facility', 'FacilityEdgeToken')}`,
        'i',
      ).test(stmt),
    );
    if (
      !policyStmt ||
      !/ARCHITECT_CFO/.test(policyStmt) ||
      !/CANNABIS_QAP_COMPLIANCE/.test(policyStmt) ||
      !/"organizationId"\s*=\s*"shared"\."current_org_id"\(\)/i.test(policyStmt)
    ) {
      errors.push(
        `Policy "${policyName}" on "facility"."FacilityEdgeToken" must scope to current_org_id() and allow ARCHITECT_CFO and CANNABIS_QAP_COMPLIANCE.`,
      );
    }
  }

  // SECURITY DEFINER helper ensure_org_edge_gateway_service_user
  const ensureFn = extractFunctionBlock(
    sql,
    'facility',
    'ensure_org_edge_gateway_service_user',
  );
  if (
    !ensureFn ||
    !/\bSECURITY\s+DEFINER\b/i.test(ensureFn) ||
    !/SET\s+search_path\s*=\s*''/i.test(ensureFn) ||
    !/"shared"\."current_org_id"\(\)/i.test(ensureFn) ||
    !/"shared"\."current_user_id"\(\)/i.test(ensureFn) ||
    !/ARCHITECT_CFO/.test(ensureFn) ||
    !/CANNABIS_QAP_COMPLIANCE/.test(ensureFn)
  ) {
    errors.push(
      'Missing or unhardened SECURITY DEFINER helper "facility"."ensure_org_edge_gateway_service_user".',
    );
  }

  const ensureSig =
    /"?facility"?\."?ensure_org_edge_gateway_service_user"?\s*\(\s*uuid\s*\)/i;
  if (
    !statements.some(
      (stmt) =>
        /^REVOKE\s+ALL\s+ON\s+FUNCTION\b/i.test(stmt) &&
        /\bFROM\s+PUBLIC\b/i.test(stmt) &&
        ensureSig.test(stmt),
    ) ||
    !statements.some(
      (stmt) =>
        /^GRANT\s+EXECUTE\s+ON\s+FUNCTION\b/i.test(stmt) &&
        /\bTO\s+erp_app_user\b/i.test(stmt) &&
        ensureSig.test(stmt),
    )
  ) {
    errors.push(
      'Helper "facility"."ensure_org_edge_gateway_service_user(uuid)" must REVOKE ALL FROM PUBLIC and GRANT EXECUTE TO erp_app_user.',
    );
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

export function validateIssue41MigrationSql(
  rawSql: string,
): MigrationManifestValidationResult {
  const errors: string[] = [];

  if (typeof rawSql !== 'string' || rawSql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Issue 41 migration SQL is empty or missing.'],
    };
  }

  const sql = stripSqlComments(rawSql);
  if (sql.trim().length === 0) {
    return {
      ok: false,
      errors: [
        'Issue 41 migration SQL contains only comments and no executable DDL.',
      ],
    };
  }

  const statements = splitSqlStatements(sql);

  if (/\bauth\s*\.\s*jwt\s*\(/i.test(sql)) {
    errors.push(
      'Forbidden auth.jwt() reference detected in Issue 41 migration.',
    );
  }

  if (
    !/rolsuper\s*=\s*true\s+OR\s+rolbypassrls\s*=\s*true/i.test(sql) ||
    !/RAISE\s+EXCEPTION/i.test(sql)
  ) {
    errors.push(
      'Missing migration-time BYPASSRLS/SUPERUSER owner assertion in Issue 41 migration.',
    );
  }

  if (
    /DISABLE\s+ROW\s+LEVEL\s+SECURITY|NO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(
      sql,
    ) ||
    /\b(?:CREATE|ALTER)\s+ROLE\b[^;]*\bBYPASSRLS\b/i.test(sql)
  ) {
    errors.push(
      'Issue 41 migration must never disable or weaken ROW LEVEL SECURITY.',
    );
  }

  if (/\bALL\s+TABLES\s+IN\s+SCHEMA\b/i.test(sql)) {
    errors.push(
      'Issue 41 migration must never use GRANT ... ALL TABLES IN SCHEMA.',
    );
  }

  if (/\bALTER\s+DEFAULT\s+PRIVILEGES\b/i.test(sql)) {
    errors.push(
      'Issue 41 migration must never use ALTER DEFAULT PRIVILEGES.',
    );
  }

  if (
    !/ALTER\s+TYPE\s+"?cannabis"?\."?CanonicalCannabisEventType"?\s+ADD\s+VALUE\s+IF\s+NOT\s+EXISTS\s+'B2B_WHOLESALE_TRANSFER'/i.test(
      sql,
    )
  ) {
    errors.push(
      'Issue 41 migration must add B2B_WHOLESALE_TRANSFER to cannabis."CanonicalCannabisEventType".',
    );
  }

  const requiredTables = [
    'CannabisWholesaleOrder',
    'CannabisWholesaleOrderLine',
    'CannabisWholesalePayment',
  ] as const;

  for (const table of requiredTables) {
    const createRegex = new RegExp(
      `CREATE\\s+TABLE\\s+"?cannabis"?\\."?${table}"?\\s*\\(`,
      'i',
    );
    if (!createRegex.test(sql)) {
      errors.push(`Missing CREATE TABLE "cannabis"."${table}".`);
    }

    const enableRlsRegex = new RegExp(
      `ALTER\\s+TABLE\\s+"?cannabis"?\\."?${table}"?\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`,
      'i',
    );
    const forceRlsRegex = new RegExp(
      `ALTER\\s+TABLE\\s+"?cannabis"?\\."?${table}"?\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`,
      'i',
    );
    if (!enableRlsRegex.test(sql) || !forceRlsRegex.test(sql)) {
      errors.push(
        `Table "cannabis"."${table}" must enable and FORCE ROW LEVEL SECURITY.`,
      );
    }
  }

  const expectedRestrictivePolicies = [
    {
      table: 'CannabisWholesaleOrder',
      policy: 'edge_gateway_deny_all_cannabis_wholesale_order',
    },
    {
      table: 'CannabisWholesaleOrderLine',
      policy: 'edge_gateway_deny_all_cannabis_wholesale_order_line',
    },
    {
      table: 'CannabisWholesalePayment',
      policy: 'edge_gateway_deny_all_cannabis_wholesale_payment',
    },
  ] as const;

  for (const item of expectedRestrictivePolicies) {
    const hasPolicy = statements.some((stmt) =>
      new RegExp(
        `CREATE\\s+POLICY\\s+"?${escapeRegExp(item.policy)}"?\\s+ON\\s+"?cannabis"?\\."?${item.table}"?\\s+AS\\s+RESTRICTIVE\\s+FOR\\s+ALL`,
        'i',
      ).test(stmt),
    );
    if (!hasPolicy) {
      errors.push(
        `Missing AS RESTRICTIVE EDGE_GATEWAY deny-all policy "${item.policy}" on "cannabis"."${item.table}".`,
      );
    }
  }

  const expectedFkPatterns = [
    /FOREIGN\s+KEY\s*\(\s*"organizationId"\s*,\s*"wholesaleOrderId"\s*\)\s*REFERENCES\s+"cannabis"\."CannabisWholesaleOrder"\s*\(\s*"organizationId"\s*,\s*"id"\s*\)/i,
    /FOREIGN\s+KEY\s*\(\s*"organizationId"\s*,\s*"cannabisLotId"\s*\)\s*REFERENCES\s+"cannabis"\."CannabisLot"\s*\(\s*"organizationId"\s*,\s*"id"\s*\)/i,
  ];
  for (const fkPattern of expectedFkPatterns) {
    if (!fkPattern.test(sql)) {
      errors.push(`Missing composite intra-tenant FK matching ${fkPattern.source}`);
    }
  }

  const expectedChecks = [
    'CannabisWholesaleOrder_buyer_identity_check',
    'CannabisWholesaleOrder_shipment_pairing_check',
    'CannabisWholesaleOrder_currency_bounds_check',
    'CannabisWholesaleOrder_status_state_check',
    'CannabisWholesaleOrder_manifest_pairing_check',
    'CannabisWholesaleOrderLine_kind_qty_check',
    'CannabisWholesalePayment_amount_ref_check',
  ];
  for (const checkName of expectedChecks) {
    if (!sql.includes(checkName)) {
      errors.push(`Missing CHECK constraint "${checkName}".`);
    }
  }

  const expectedTriggers = [
    'lock_cannabis_wholesale_order_delete',
    'lock_cannabis_wholesale_order_line',
    'lock_cannabis_wholesale_payment',
  ];
  for (const triggerName of expectedTriggers) {
    if (!sql.includes(triggerName)) {
      errors.push(`Missing immutability trigger "${triggerName}".`);
    }
  }

  const orderGrant = statements.find(
    (stmt) =>
      /^GRANT\s+SELECT\s*,\s*INSERT\s*,\s*UPDATE\s+ON\s+TABLE\s+"?cannabis"?\."?CannabisWholesaleOrder"?\s+TO\s+erp_app_user$/i.test(
        stmt,
      ),
  );
  if (!orderGrant) {
    errors.push(
      'Missing explicit GRANT SELECT, INSERT, UPDATE on "cannabis"."CannabisWholesaleOrder" to erp_app_user.',
    );
  }

  for (const appendOnlyTable of [
    'CannabisWholesaleOrderLine',
    'CannabisWholesalePayment',
  ]) {
    const appendGrant = statements.find((stmt) =>
      new RegExp(
        `^GRANT\\s+SELECT\\s*,\\s*INSERT\\s+ON\\s+TABLE\\s+"?cannabis"?\\."?${appendOnlyTable}"?\\s+TO\\s+erp_app_user$`,
        'i',
      ).test(stmt),
    );
    if (!appendGrant) {
      errors.push(
        `Missing explicit GRANT SELECT, INSERT on "cannabis"."${appendOnlyTable}" to erp_app_user.`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

/**
 * Deterministically validates migration DDL text against all Issue #2 security,
 * RLS, least-privilege, composite-FK, CHECK, partial-index, and trigger invariants.
 * Rejects empty/unreadable SQL and ignores comment-only tokens.
 */
export function validateMigrationSql(
  rawSql: string,
): MigrationManifestValidationResult {
  const errors: string[] = [];

  if (typeof rawSql !== 'string' || rawSql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Migration SQL is empty or missing.'],
    };
  }

  const sql = stripSqlComments(rawSql);
  if (sql.trim().length === 0) {
    return {
      ok: false,
      errors: ['Migration SQL contains only comments and no executable DDL.'],
    };
  }

  const statements = splitSqlStatements(sql);

  // 1. Zero auth.jwt() policies or references
  if (/\bauth\s*\.\s*jwt\s*\(/i.test(sql)) {
    errors.push(
      'Forbidden auth.jwt() reference detected; Prisma TCP connections must never rely on PostgREST JWT claims.',
    );
  }

  // 2. Migration owner BYPASSRLS/SUPERUSER assertion & erp_app_user hardening
  if (
    !/rolsuper\s*=\s*true\s+OR\s+rolbypassrls\s*=\s*true/i.test(sql) ||
    !/RAISE\s+EXCEPTION/i.test(sql)
  ) {
    errors.push(
      'Missing migration-time BYPASSRLS/SUPERUSER owner assertion to prevent FORCE RLS 42P17 recursion.',
    );
  }

  if (
    !/CREATE\s+ROLE\s+erp_app_user\b[\s\S]*?\bNOBYPASSRLS\b[\s\S]*?\bNOSUPERUSER\b/i.test(
      sql,
    ) ||
    !/ALTER\s+ROLE\s+erp_app_user\b[\s\S]*?\bNOBYPASSRLS\b[\s\S]*?\bNOSUPERUSER\b/i.test(
      sql,
    )
  ) {
    errors.push(
      'Missing erp_app_user role provisioning/hardening with LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE.',
    );
  }

  if (
    !/ALTER\s+ROLE\s+erp_app_user\s+SET\s+plan_cache_mode\s*=\s*'force_custom_plan'/i.test(
      sql,
    )
  ) {
    errors.push(
      "Missing ALTER ROLE erp_app_user SET plan_cache_mode = 'force_custom_plan'.",
    );
  }

  if (
    /ALTER\s+DEFAULT\s+PRIVILEGES[\s\S]*?GRANT\s+[\s\S]*?\bTO\s+erp_app_user\b/i.test(
      sql,
    )
  ) {
    errors.push(
      'Broad ALTER DEFAULT PRIVILEGES grant to erp_app_user is forbidden; grant explicit per-table privileges only.',
    );
  }

  // 3. Schemas
  for (const schema of EXPECTED_SCHEMAS) {
    const schemaPattern = new RegExp(
      `CREATE\\s+SCHEMA\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?"?${escapeRegExp(schema)}"?\\b`,
      'i',
    );
    if (!schemaPattern.test(sql)) {
      errors.push(`Missing CREATE SCHEMA for "${schema}".`);
    }
  }

  // 4. Five SECURITY DEFINER helpers with fixed empty search_path and explicit ACLs
  for (const helper of EXPECTED_SECURITY_DEFINER_HELPERS) {
    const fnBlock = extractFunctionBlock(sql, helper.schema, helper.name);
    if (!fnBlock) {
      errors.push(
        `Missing SECURITY DEFINER helper "${helper.schema}"."${helper.name}(${helper.signatureArgs})".`,
      );
      continue;
    }
    if (!/\bSECURITY\s+DEFINER\b/i.test(fnBlock)) {
      errors.push(
        `Helper "${helper.schema}"."${helper.name}" must specify SECURITY DEFINER.`,
      );
    }
    if (!/SET\s+search_path\s*=\s*''/i.test(fnBlock)) {
      errors.push(
        `Helper "${helper.schema}"."${helper.name}" must specify SET search_path = ''.`,
      );
    }
    const sigPattern = new RegExp(
      `(?:"${escapeRegExp(helper.schema)}"|${escapeRegExp(helper.schema)})\\s*\\.\\s*(?:"${escapeRegExp(helper.name)}"|${escapeRegExp(helper.name)})\\s*\\(\\s*${escapeRegExp(helper.signatureArgs)}\\s*\\)`,
      'i',
    );
    const hasRevokePublic = statements.some(
      (stmt) =>
        /^REVOKE\s+ALL\s+ON\s+FUNCTION\b/i.test(stmt) &&
        /\bFROM\s+PUBLIC\b/i.test(stmt) &&
        sigPattern.test(stmt),
    );
    if (!hasRevokePublic) {
      errors.push(
        `Helper "${helper.schema}"."${helper.name}(${helper.signatureArgs})" must REVOKE ALL FROM PUBLIC.`,
      );
    }
    const hasGrantErp = statements.some(
      (stmt) =>
        /^GRANT\s+EXECUTE\s+ON\s+FUNCTION\b/i.test(stmt) &&
        /\bTO\s+erp_app_user\b/i.test(stmt) &&
        sigPattern.test(stmt),
    );
    if (!hasGrantErp) {
      errors.push(
        `Helper "${helper.schema}"."${helper.name}(${helper.signatureArgs})" must GRANT EXECUTE TO erp_app_user.`,
      );
    }
  }

  const currentOrgFn = extractFunctionBlock(sql, 'shared', 'current_org_id');
  if (
    currentOrgFn &&
    (!/"shared"\."OrganizationMembership"/i.test(currentOrgFn) ||
      !/"isActive"\s*=\s*true/i.test(currentOrgFn) ||
      !/"shared"\."User"/i.test(currentOrgFn) ||
      !/"shared"\."Organization"/i.test(currentOrgFn))
  ) {
    errors.push(
      '"shared"."current_org_id"() must verify active OrganizationMembership, active User, and active Organization.',
    );
  }

  // 5. Per-table CREATE TABLE, ENABLE+FORCE RLS, policies, and least-privilege grants
  for (const spec of EXPECTED_TABLES) {
    const tblRe = quoteTablePattern(spec.schema, spec.table);
    const fqName = `"${spec.schema}"."${spec.table}"`;

    if (!new RegExp(`CREATE\\s+TABLE\\s+${tblRe}\\s*\\(`, 'i').test(sql)) {
      errors.push(`Missing CREATE TABLE for ${fqName}.`);
    }

    if (
      !new RegExp(
        `ALTER\\s+TABLE\\s+${tblRe}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY\\b`,
        'i',
      ).test(sql)
    ) {
      errors.push(`Missing ENABLE ROW LEVEL SECURITY on ${fqName}.`);
    }

    if (
      !new RegExp(
        `ALTER\\s+TABLE\\s+${tblRe}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY\\b`,
        'i',
      ).test(sql)
    ) {
      errors.push(`Missing FORCE ROW LEVEL SECURITY on ${fqName}.`);
    }

    for (const policyName of spec.requiredPolicies) {
      const policyRegex = new RegExp(
        `CREATE\\s+POLICY\\s+"?${escapeRegExp(policyName)}"?\\s+ON\\s+${tblRe}(?=[\\s;,(]|$)`,
        'i',
      );
      const matchingPolicyStmt = statements.find((stmt) =>
        policyRegex.test(stmt),
      );
      if (!matchingPolicyStmt) {
        errors.push(`Missing RLS policy "${policyName}" on ${fqName}.`);
      } else if (
        policyName.startsWith('tenant_isolation_') &&
        (!/\bUSING\s*\([\s\S]*?"shared"\."current_org_id"\(\)/i.test(
          matchingPolicyStmt,
        ) ||
          !/\bWITH\s+CHECK\s*\([\s\S]*?"shared"\."current_org_id"\(\)/i.test(
            matchingPolicyStmt,
          ))
      ) {
        errors.push(
          `Policy "${policyName}" on ${fqName} must enforce "shared"."current_org_id"() in both USING and WITH CHECK.`,
        );
      }
    }

    // Per-table grant assertions for erp_app_user
    const tableGrantStmts = statements.filter(
      (stmt) =>
        /^GRANT\b/i.test(stmt) &&
        /\bTO\s+[^;]*\berp_app_user\b/i.test(stmt) &&
        new RegExp(`\\bON\\s+(?:TABLE\\s+)?${tblRe}(?=[\\s;,(]|$)`, 'i').test(
          stmt,
        ),
    );

    const broadGrantToErp = statements.filter(
      (stmt) =>
        /^GRANT\b/i.test(stmt) &&
        /\bTO\s+[^;]*\berp_app_user\b/i.test(stmt) &&
        new RegExp(
          `\\bON\\s+ALL\\s+TABLES\\s+IN\\s+SCHEMA\\s+[^;]*(?:"${escapeRegExp(spec.schema)}"|\\b${escapeRegExp(spec.schema)}\\b)`,
          'i',
        ).test(stmt),
    );

    if (broadGrantToErp.length > 0) {
      errors.push(
        `Broad GRANT ON ALL TABLES IN SCHEMA "${spec.schema}" TO erp_app_user is forbidden; use explicit per-table grants.`,
      );
    }

    if (tableGrantStmts.length === 0) {
      errors.push(`Missing explicit GRANT on ${fqName} to erp_app_user.`);
    }

    for (const priv of spec.allowedRuntimePrivs) {
      const hasPriv = tableGrantStmts.some((stmt) =>
        new RegExp(`^GRANT\\s+[^;]*\\b${priv}\\b`, 'i').test(stmt),
      );
      if (!hasPriv) {
        errors.push(`Missing GRANT ${priv} on ${fqName} to erp_app_user.`);
      }
    }

    for (const priv of spec.forbiddenRuntimePrivs) {
      const hasForbiddenPriv = tableGrantStmts.some((stmt) => {
        if (priv === 'UPDATE' && spec.allowedUpdateColumns) {
          // Table-wide UPDATE (without column list) is forbidden
          return /^GRANT\s+[^;]*\bUPDATE\b(?!\s*\()/i.test(stmt);
        }
        return new RegExp(`^GRANT\\s+[^;]*\\b(?:${priv}|ALL)\\b`, 'i').test(
          stmt,
        );
      });
      if (hasForbiddenPriv) {
        errors.push(
          `Forbidden GRANT ${priv} detected on ${fqName} for erp_app_user.`,
        );
      }
    }

    if (spec.allowedUpdateColumns) {
      const hasTableWideUpdate = tableGrantStmts.some((stmt) =>
        /^GRANT\s+[^;]*\bUPDATE\b(?!\s*\()/i.test(stmt),
      );
      if (hasTableWideUpdate) {
        errors.push(
          `Forbidden table-wide GRANT UPDATE detected on ${fqName} for erp_app_user; only column-restricted UPDATE is allowed.`,
        );
      }
      const colUpdateStmt = tableGrantStmts.find((stmt) =>
        /^GRANT\s+[^;]*\bUPDATE\s*\(/i.test(stmt),
      );
      if (!colUpdateStmt) {
        errors.push(
          `Missing column-restricted GRANT UPDATE (...) on ${fqName} to erp_app_user.`,
        );
      } else {
        for (const col of spec.allowedUpdateColumns) {
          if (
            !new RegExp(`"${escapeRegExp(col)}"|\\b${escapeRegExp(col)}\\b`).test(
              colUpdateStmt,
            )
          ) {
            errors.push(
              `Missing allowed UPDATE column "${col}" on ${fqName} for erp_app_user.`,
            );
          }
        }
        for (const col of spec.forbiddenUpdateColumns ?? []) {
          if (
            new RegExp(`"${escapeRegExp(col)}"|\\b${escapeRegExp(col)}\\b`).test(
              colUpdateStmt,
            )
          ) {
            errors.push(
              `Forbidden privileged UPDATE column "${col}" granted on ${fqName} to erp_app_user.`,
            );
          }
        }
      }
    }
  }

  // 6. Composite intra-tenant foreign keys
  for (const fk of EXPECTED_COMPOSITE_TENANT_FKS) {
    const childRe = quoteTablePattern(fk.schema, fk.table);
    const parentRe = quoteTablePattern(fk.targetSchema, fk.targetTable);
    const compositeFkPattern = new RegExp(
      `ALTER\\s+TABLE\\s+${childRe}\\s+ADD\\s+CONSTRAINT\\s+[^;]+FOREIGN\\s+KEY\\s*\\(\\s*"organizationId"\\s*,\\s*"${escapeRegExp(fk.column)}"\\s*\\)\\s*REFERENCES\\s+${parentRe}\\s*\\(\\s*"organizationId"\\s*,\\s*"id"\\s*\\)`,
      'i',
    );
    const singleColFkPattern = new RegExp(
      `ALTER\\s+TABLE\\s+${childRe}\\s+ADD\\s+CONSTRAINT\\s+[^;]+FOREIGN\\s+KEY\\s*\\(\\s*"${escapeRegExp(fk.column)}"\\s*\\)\\s*REFERENCES\\s+${parentRe}\\s*\\(\\s*"id"\\s*\\)`,
      'i',
    );
    if (singleColFkPattern.test(sql)) {
      errors.push(
        `Single-column FK on "${fk.schema}"."${fk.table}"("${fk.column}") violates composite tenant FK isolation.`,
      );
    }
    if (!compositeFkPattern.test(sql)) {
      errors.push(
        `Missing composite tenant FK ("organizationId", "${fk.column}") on "${fk.schema}"."${fk.table}" -> "${fk.targetSchema}"."${fk.targetTable}".`,
      );
    }
  }

  // 7. Named CHECK constraints & forbidden parent-only mass-balance CHECK
  for (const check of EXPECTED_CHECK_CONSTRAINTS) {
    const tblRe = quoteTablePattern(check.schema, check.table);
    const checkPattern = new RegExp(
      `ALTER\\s+TABLE\\s+${tblRe}\\s+ADD\\s+CONSTRAINT\\s+"?${escapeRegExp(check.name)}"?\\s+CHECK\\s*\\(`,
      'i',
    );
    if (!checkPattern.test(sql)) {
      errors.push(
        `Missing CHECK constraint "${check.name}" on "${check.schema}"."${check.table}".`,
      );
    }
  }

  for (const forbidden of FORBIDDEN_CHECK_CONSTRAINTS) {
    const tblRe = quoteTablePattern(forbidden.schema, forbidden.table);
    const pattern = new RegExp(
      `ALTER\\s+TABLE\\s+${tblRe}\\s+ADD\\s+CONSTRAINT\\s+"?${escapeRegExp(forbidden.name)}"?\\s+CHECK\\s*\\(`,
      'i',
    );
    if (pattern.test(sql)) {
      errors.push(
        `Forbidden premature CHECK constraint "${forbidden.name}" found on "${forbidden.schema}"."${forbidden.table}".`,
      );
    }
  }

  // 8. Partial unique indexes
  for (const idx of EXPECTED_PARTIAL_UNIQUE_INDEXES) {
    const tblRe = quoteTablePattern(idx.schema, idx.table);
    const idxPattern = new RegExp(
      `CREATE\\s+UNIQUE\\s+INDEX\\s+"?${escapeRegExp(idx.name)}"?\\s+ON\\s+${tblRe}\\s*\\([^)]+\\)\\s*WHERE\\s+[^;]*${escapeRegExp(idx.predicateToken)}`,
      'i',
    );
    if (!idxPattern.test(sql)) {
      errors.push(
        `Missing partial unique index "${idx.name}" on "${idx.schema}"."${idx.table}".`,
      );
    }
  }

  // 9. Triggers and trigger function invariants
  for (const trig of EXPECTED_TRIGGERS) {
    const tblRe = quoteTablePattern(trig.schema, trig.table);
    const fnRe = quoteTablePattern(trig.functionSchema, trig.functionName);
    const trigStmt = statements.find((stmt) =>
      new RegExp(
        `CREATE\\s+TRIGGER\\s+"?${escapeRegExp(trig.triggerName)}"?\\s+BEFORE\\s+[\\s\\S]*?\\bON\\s+${tblRe}(?=[\\s;,(]|$)[\\s\\S]*?\\bEXECUTE\\s+(?:FUNCTION|PROCEDURE)\\s+${fnRe}\\s*\\(`,
        'i',
      ).test(stmt),
    );
    if (!trigStmt) {
      errors.push(
        `Missing trigger "${trig.triggerName}" on "${trig.schema}"."${trig.table}" invoking "${trig.functionSchema}"."${trig.functionName}()".`,
      );
      continue;
    }
    for (const evt of trig.events) {
      if (!new RegExp(`\\b${evt}\\b`, 'i').test(trigStmt)) {
        errors.push(
          `Trigger "${trig.triggerName}" on "${trig.schema}"."${trig.table}" must bind event ${evt}.`,
        );
      }
    }
  }

  const guardFn = extractFunctionBlock(
    sql,
    'cannabis',
    'guard_production_run_child_mutation',
  );
  if (
    !guardFn ||
    !/FROM\s+"cannabis"\."ProductionRun"[\s\S]*?\bFOR\s+UPDATE\b/i.test(guardFn)
  ) {
    errors.push(
      '"cannabis"."guard_production_run_child_mutation"() must acquire SELECT ... FOR UPDATE on "cannabis"."ProductionRun".',
    );
  }

  const finalizerFn = extractFunctionBlock(
    sql,
    'cannabis',
    'enforce_production_run_lifecycle_and_finalization',
  );
  if (
    !finalizerFn ||
    !/"cannabis"\."ProductionRunInput"/i.test(finalizerFn) ||
    !/"cannabis"\."ProductionRunOutput"/i.test(finalizerFn) ||
    !/"shared"\."OrganizationMembership"/i.test(finalizerFn) ||
    !/requiresQapVarianceReview/i.test(finalizerFn)
  ) {
    errors.push(
      '"cannabis"."enforce_production_run_lifecycle_and_finalization"() must verify child inputs/outputs, active QAP membership, and the > 2.0% QAP review gate.',
    );
  }

  const settlementFn = extractFunctionBlock(
    sql,
    'salvage',
    'enforce_sale_settlement_transition',
  );
  if (
    !settlementFn ||
    !/BANK_SETTLEMENT_CONFIRMED/i.test(settlementFn) ||
    !/REFUNDED_OR_CHARGED_BACK/i.test(settlementFn) ||
    !/VERIFIED_BANK_WIRE/i.test(settlementFn)
  ) {
    errors.push(
      '"salvage"."enforce_sale_settlement_transition"() must enforce the PaymentSettlementState matrix and VERIFIED_BANK_WIRE direct settlement rule.',
    );
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

/**
 * Validates the live PostgreSQL system catalogs against all Issue #2 security,
 * RLS, least-privilege, composite-FK, CHECK, partial-index, and trigger invariants.
 */
const EMPTY_SEARCH_PATH_PROCONFIG_VALUES = new Set([
  'search_path=""',
  'search_path=',
  "search_path=''",
]);

/**
 * Checks whether a pg_proc.proconfig array pins `search_path = ''`.
 * PostgreSQL formats `GUC_LIST_QUOTE` empty strings as `search_path=""`.
 */
export function hasPinnedEmptySearchPath(
  proconfig: readonly string[] | null | undefined,
): boolean {
  return Boolean(
    proconfig?.some((entry) => EMPTY_SEARCH_PATH_PROCONFIG_VALUES.has(entry)),
  );
}

export async function validateLiveDatabaseCatalog(
  client: SqlQueryClient,
): Promise<MigrationManifestValidationResult> {
  const errors: string[] = [];

  // 1. erp_app_user role attributes & zero inherited roles
  const roles = await client.$queryRaw<
    Array<{
      rolname: string;
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolinherit: boolean;
      rolconfig: string[] | null;
    }>
  >`
    SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolinherit, rolconfig
    FROM pg_catalog.pg_roles
    WHERE rolname = 'erp_app_user'
  `;
  const erpRole = roles[0];
  if (!erpRole) {
    errors.push('Role erp_app_user does not exist.');
  } else {
    if (!erpRole.rolcanlogin) {
      errors.push('Role erp_app_user must have LOGIN.');
    }
    if (erpRole.rolsuper || erpRole.rolbypassrls) {
      errors.push(
        'Role erp_app_user must have NOSUPERUSER and NOBYPASSRLS.',
      );
    }
    if (erpRole.rolcreatedb || erpRole.rolcreaterole) {
      errors.push(
        'Role erp_app_user must have NOCREATEDB and NOCREATEROLE.',
      );
    }
    if (
      !erpRole.rolconfig?.some(
        (cfg) => cfg === 'plan_cache_mode=force_custom_plan',
      )
    ) {
      errors.push(
        'Role erp_app_user must configure plan_cache_mode=force_custom_plan.',
      );
    }
  }

  const inheritedRoles = await client.$queryRaw<Array<{ roleName: string }>>`
    SELECT r.rolname AS "roleName"
    FROM pg_catalog.pg_auth_members am
    INNER JOIN pg_catalog.pg_roles r ON r.oid = am.roleid
    INNER JOIN pg_catalog.pg_roles m ON m.oid = am.member
    WHERE m.rolname = 'erp_app_user'
  `;
  if (inheritedRoles.length > 0) {
    errors.push(
      `Role erp_app_user must not inherit roles; found: ${inheritedRoles.map((r) => r.roleName).join(', ')}.`,
    );
  }

  // 2. Schema usage & zero CREATE for erp_app_user
  const schemaRows = await client.$queryRaw<
    Array<{
      nspname: string;
      ownerName: string;
      hasUsage: boolean;
      hasCreate: boolean;
    }>
  >`
    SELECT
      n.nspname,
      r.rolname AS "ownerName",
      pg_catalog.has_schema_privilege('erp_app_user', n.oid, 'USAGE') AS "hasUsage",
      pg_catalog.has_schema_privilege('erp_app_user', n.oid, 'CREATE') AS "hasCreate"
    FROM pg_catalog.pg_namespace n
    INNER JOIN pg_catalog.pg_roles r ON r.oid = n.nspowner
    WHERE n.nspname IN ('shared', 'salvage', 'cannabis', 'facility')
  `;
  for (const schema of [...EXPECTED_SCHEMAS, ...EXPECTED_INCREMENTAL_SCHEMAS]) {
    const row = schemaRows.find((r) => r.nspname === schema);
    if (!row) {
      errors.push(`Schema "${schema}" is missing.`);
      continue;
    }
    if (row.ownerName === 'erp_app_user') {
      errors.push(`erp_app_user must not own schema "${schema}".`);
    }
    if (!row.hasUsage || row.hasCreate) {
      errors.push(
        `erp_app_user must have USAGE and lack CREATE on schema "${schema}".`,
      );
    }
  }

  // 3. Security definer helpers
  const procRows = await client.$queryRaw<
    Array<{
      schemaName: string;
      proname: string;
      argTypes: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      ownerSuper: boolean;
      ownerBypassRls: boolean;
      ownerName: string;
      erpExecute: boolean;
      publicExecute: boolean;
    }>
  >`
    SELECT
      n.nspname AS "schemaName",
      p.proname,
      pg_catalog.pg_get_function_identity_arguments(p.oid) AS "argTypes",
      p.prosecdef,
      p.proconfig,
      r.rolsuper AS "ownerSuper",
      r.rolbypassrls AS "ownerBypassRls",
      r.rolname AS "ownerName",
      pg_catalog.has_function_privilege('erp_app_user', p.oid, 'EXECUTE') AS "erpExecute",
      pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS "publicExecute"
    FROM pg_catalog.pg_proc p
    INNER JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    INNER JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE n.nspname IN ('shared', 'facility')
  `;

  for (const helper of [
    ...EXPECTED_SECURITY_DEFINER_HELPERS,
    ...EXPECTED_INCREMENTAL_SECURITY_DEFINER_HELPERS,
  ]) {
    const match = procRows.find(
      (p) =>
        p.schemaName === helper.schema &&
        p.proname === helper.name &&
        p.argTypes.includes(helper.signatureArgs),
    );
    if (!match) {
      errors.push(
        `Missing helper function "${helper.schema}"."${helper.name}(${helper.signatureArgs})".`,
      );
      continue;
    }
    if (!match.prosecdef) {
      errors.push(`Function "${helper.schema}"."${helper.name}" must be SECURITY DEFINER.`);
    }
    if (!hasPinnedEmptySearchPath(match.proconfig)) {
      errors.push(
        `Function "${helper.schema}"."${helper.name}" must pin search_path=''.`,
      );
    }
    if (!match.ownerSuper && !match.ownerBypassRls) {
      errors.push(
        `Function "${helper.schema}"."${helper.name}" owner (${match.ownerName}) must have SUPERUSER or BYPASSRLS.`,
      );
    }
    if (!match.erpExecute || match.publicExecute) {
      errors.push(
        `Function "${helper.schema}"."${helper.name}" must grant EXECUTE to erp_app_user and revoke from PUBLIC.`,
      );
    }
  }

  // 4. Tables, FORCE RLS, ownership & effective privileges
  const tableRows = await client.$queryRaw<
    Array<{
      schemaName: string;
      tableName: string;
      ownerName: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      canSelect: boolean;
      canInsert: boolean;
      canUpdate: boolean;
      canDelete: boolean;
      canTruncate: boolean;
    }>
  >`
    SELECT
      n.nspname AS "schemaName",
      c.relname AS "tableName",
      r.rolname AS "ownerName",
      c.relrowsecurity,
      c.relforcerowsecurity,
      pg_catalog.has_table_privilege('erp_app_user', c.oid, 'SELECT') AS "canSelect",
      pg_catalog.has_table_privilege('erp_app_user', c.oid, 'INSERT') AS "canInsert",
      pg_catalog.has_table_privilege('erp_app_user', c.oid, 'UPDATE') AS "canUpdate",
      pg_catalog.has_table_privilege('erp_app_user', c.oid, 'DELETE') AS "canDelete",
      pg_catalog.has_table_privilege('erp_app_user', c.oid, 'TRUNCATE') AS "canTruncate"
    FROM pg_catalog.pg_class c
    INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    INNER JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.relkind = 'r'
      AND n.nspname IN ('shared', 'salvage', 'cannabis', 'facility')
  `;

  const policyRows = await client.$queryRaw<
    Array<{
      schemaname: string;
      tablename: string;
      policyname: string;
      permissive: string;
      cmd: string;
      qual: string | null;
      with_check: string | null;
    }>
  >`
    SELECT schemaname, tablename, policyname, permissive, cmd, qual, with_check
    FROM pg_catalog.pg_policies
    WHERE schemaname IN ('shared', 'salvage', 'cannabis', 'facility')
  `;

  for (const pol of policyRows) {
    if (
      (pol.qual && /auth\.jwt/i.test(pol.qual)) ||
      (pol.with_check && /auth\.jwt/i.test(pol.with_check))
    ) {
      errors.push(
        `Policy "${pol.policyname}" on "${pol.schemaname}"."${pol.tablename}" references forbidden auth.jwt().`,
      );
    }
  }

  for (const spec of [...EXPECTED_TABLES, ...EXPECTED_INCREMENTAL_TABLES]) {
    const fq = `"${spec.schema}"."${spec.table}"`;
    const row = tableRows.find(
      (t) => t.schemaName === spec.schema && t.tableName === spec.table,
    );
    if (!row) {
      errors.push(`Missing table ${fq}.`);
      continue;
    }
    if (row.ownerName === 'erp_app_user') {
      errors.push(`erp_app_user must not own table ${fq}.`);
    }
    if (!row.relrowsecurity || !row.relforcerowsecurity) {
      errors.push(`Table ${fq} must have ENABLE and FORCE ROW LEVEL SECURITY.`);
    }

    const privMap = {
      SELECT: row.canSelect,
      INSERT: row.canInsert,
      UPDATE: row.canUpdate,
      DELETE: row.canDelete,
      TRUNCATE: row.canTruncate,
    };

    for (const priv of spec.allowedRuntimePrivs) {
      if (!privMap[priv]) {
        errors.push(`erp_app_user is missing ${priv} privilege on ${fq}.`);
      }
    }
    for (const priv of spec.forbiddenRuntimePrivs) {
      if (privMap[priv]) {
        errors.push(`erp_app_user has forbidden ${priv} privilege on ${fq}.`);
      }
    }

    for (const policyName of spec.requiredPolicies) {
      if (
        !policyRows.some(
          (p) =>
            p.schemaname === spec.schema &&
            p.tablename === spec.table &&
            p.policyname === policyName,
        )
      ) {
        errors.push(`Missing pg_policies entry "${policyName}" on ${fq}.`);
      }
    }
  }

  // Assert EDGE_GATEWAY AS RESTRICTIVE containment policies
  for (const pol of EXPECTED_EDGE_GATEWAY_RESTRICTIVE_POLICIES) {
    const match = policyRows.find(
      (p) =>
        p.schemaname === pol.schema &&
        p.tablename === pol.table &&
        p.policyname === pol.policyName,
    );
    if (!match) {
      errors.push(
        `Missing EDGE_GATEWAY restrictive policy "${pol.policyName}" on "${pol.schema}"."${pol.table}".`,
      );
      continue;
    }
    if (match.permissive !== 'RESTRICTIVE') {
      errors.push(
        `Policy "${pol.policyName}" on "${pol.schema}"."${pol.table}" must be RESTRICTIVE.`,
      );
    }
    if (match.cmd !== pol.command) {
      errors.push(
        `Policy "${pol.policyName}" on "${pol.schema}"."${pol.table}" must target ${pol.command}, found ${match.cmd}.`,
      );
    }
  }

  // Column-level privileges for User, Organization, FacilityAlertIncident, and FacilityEdgeToken
  const colPrivRows = await client.$queryRaw<
    Array<{
      schemaName: string;
      tableName: string;
      attname: string;
      canUpdate: boolean;
    }>
  >`
    SELECT
      n.nspname AS "schemaName",
      c.relname AS "tableName",
      a.attname,
      pg_catalog.has_column_privilege('erp_app_user', c.oid, a.attname, 'UPDATE') AS "canUpdate"
    FROM pg_catalog.pg_attribute a
    INNER JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE (
        (n.nspname = 'shared' AND c.relname IN ('User', 'Organization'))
        OR (n.nspname = 'facility' AND c.relname IN ('FacilityAlertIncident', 'FacilityEdgeToken'))
      )
      AND a.attnum > 0
      AND NOT a.attisdropped
  `;

  for (const spec of [...EXPECTED_TABLES, ...EXPECTED_INCREMENTAL_TABLES].filter(
    (t) => t.allowedUpdateColumns,
  )) {
    const fq = `"${spec.schema}"."${spec.table}"`;
    for (const col of spec.allowedUpdateColumns ?? []) {
      const colRow = colPrivRows.find(
        (r) =>
          r.schemaName === spec.schema &&
          r.tableName === spec.table &&
          r.attname === col,
      );
      if (!colRow?.canUpdate) {
        errors.push(
          `erp_app_user missing allowed UPDATE privilege on ${fq}."${col}".`,
        );
      }
    }
    for (const col of spec.forbiddenUpdateColumns ?? []) {
      const colRow = colPrivRows.find(
        (r) =>
          r.schemaName === spec.schema &&
          r.tableName === spec.table &&
          r.attname === col,
      );
      if (colRow?.canUpdate) {
        errors.push(
          `erp_app_user has forbidden UPDATE privilege on ${fq}."${col}".`,
        );
      }
    }
  }

  // 5. Composite FKs and CHECK constraints
  const fkRows = await client.$queryRaw<
    Array<{
      childSchema: string;
      childTable: string;
      parentSchema: string;
      parentTable: string;
      childCols: string[];
      parentCols: string[];
    }>
  >`
    SELECT
      cn.nspname AS "childSchema",
      cc.relname AS "childTable",
      pn.nspname AS "parentSchema",
      pc.relname AS "parentTable",
      ARRAY(
        SELECT a.attname::text
        FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
        INNER JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
        ORDER BY k.ord
      ) AS "childCols",
      ARRAY(
        SELECT a.attname::text
        FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
        INNER JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
        ORDER BY k.ord
      ) AS "parentCols"
    FROM pg_catalog.pg_constraint con
    INNER JOIN pg_catalog.pg_class cc ON cc.oid = con.conrelid
    INNER JOIN pg_catalog.pg_namespace cn ON cn.oid = cc.relnamespace
    INNER JOIN pg_catalog.pg_class pc ON pc.oid = con.confrelid
    INNER JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace
    WHERE con.contype = 'f'
      AND cn.nspname IN ('shared', 'salvage', 'cannabis', 'facility')
  `;

  for (const fk of [
    ...EXPECTED_COMPOSITE_TENANT_FKS,
    ...EXPECTED_INCREMENTAL_COMPOSITE_TENANT_FKS,
  ]) {
    const targetCol = fk.targetColumn ?? 'id';
    const found = fkRows.some(
      (r) =>
        r.childSchema === fk.schema &&
        r.childTable === fk.table &&
        r.parentSchema === fk.targetSchema &&
        r.parentTable === fk.targetTable &&
        r.childCols.length === 2 &&
        r.childCols[0] === 'organizationId' &&
        r.childCols[1] === fk.column &&
        r.parentCols[0] === 'organizationId' &&
        r.parentCols[1] === targetCol,
    );
    if (!found) {
      errors.push(
        `Missing composite FK ("organizationId", "${fk.column}") on "${fk.schema}"."${fk.table}".`,
      );
    }
  }

  const checkRows = await client.$queryRaw<
    Array<{ schemaName: string; tableName: string; conname: string }>
  >`
    SELECT n.nspname AS "schemaName", c.relname AS "tableName", con.conname
    FROM pg_catalog.pg_constraint con
    INNER JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
    INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE con.contype = 'c'
      AND n.nspname IN ('shared', 'salvage', 'cannabis', 'facility')
  `;

  for (const check of [
    ...EXPECTED_CHECK_CONSTRAINTS,
    ...EXPECTED_INCREMENTAL_CHECK_CONSTRAINTS,
  ]) {
    if (
      !checkRows.some(
        (r) =>
          r.schemaName === check.schema &&
          r.tableName === check.table &&
          r.conname === check.name,
      )
    ) {
      errors.push(
        `Missing CHECK constraint "${check.name}" on "${check.schema}"."${check.table}".`,
      );
    }
  }
  for (const forbidden of FORBIDDEN_CHECK_CONSTRAINTS) {
    if (
      checkRows.some(
        (r) =>
          r.schemaName === forbidden.schema &&
          r.tableName === forbidden.table &&
          r.conname === forbidden.name,
      )
    ) {
      errors.push(
        `Forbidden CHECK constraint "${forbidden.name}" present on "${forbidden.schema}"."${forbidden.table}".`,
      );
    }
  }

  // 6. Partial unique indexes
  const indexRows = await client.$queryRaw<
    Array<{
      schemaName: string;
      tableName: string;
      indexName: string;
      indisunique: boolean;
      hasPredicate: boolean;
    }>
  >`
    SELECT
      n.nspname AS "schemaName",
      t.relname AS "tableName",
      i.relname AS "indexName",
      ix.indisunique,
      (ix.indpred IS NOT NULL) AS "hasPredicate"
    FROM pg_catalog.pg_index ix
    INNER JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
    INNER JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid
    INNER JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname IN ('shared', 'salvage', 'cannabis', 'facility')
  `;

  for (const idx of EXPECTED_PARTIAL_UNIQUE_INDEXES) {
    const row = indexRows.find(
      (r) =>
        r.schemaName === idx.schema &&
        r.tableName === idx.table &&
        r.indexName === idx.name,
    );
    if (!row || !row.indisunique || !row.hasPredicate) {
      errors.push(
        `Missing partial unique index "${idx.name}" on "${idx.schema}"."${idx.table}".`,
      );
    }
  }

  // 7. Triggers
  const trigRows = await client.$queryRaw<
    Array<{
      schemaName: string;
      tableName: string;
      tgname: string;
      fnSchema: string;
      fnName: string;
      tgtype: number;
    }>
  >`
    SELECT
      n.nspname AS "schemaName",
      c.relname AS "tableName",
      tg.tgname,
      pn.nspname AS "fnSchema",
      p.proname AS "fnName",
      tg.tgtype
    FROM pg_catalog.pg_trigger tg
    INNER JOIN pg_catalog.pg_class c ON c.oid = tg.tgrelid
    INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    INNER JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
    INNER JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
    WHERE NOT tg.tgisinternal
      AND n.nspname IN ('shared', 'salvage', 'cannabis', 'facility')
  `;

  for (const trig of [...EXPECTED_TRIGGERS, ...EXPECTED_INCREMENTAL_TRIGGERS]) {
    const row = trigRows.find(
      (r) =>
        r.schemaName === trig.schema &&
        r.tableName === trig.table &&
        r.tgname === trig.triggerName &&
        r.fnSchema === trig.functionSchema &&
        r.fnName === trig.functionName,
    );
    if (!row) {
      errors.push(
        `Missing trigger "${trig.triggerName}" on "${trig.schema}"."${trig.table}" -> "${trig.functionSchema}"."${trig.functionName}".`,
      );
      continue;
    }
    // PostgreSQL pg_trigger.tgtype bits: BEFORE=2, INSERT=4, DELETE=8, UPDATE=16
    if ((row.tgtype & 2) === 0) {
      errors.push(`Trigger "${trig.triggerName}" must be a BEFORE trigger.`);
    }
    const eventBits: Record<'INSERT' | 'DELETE' | 'UPDATE', number> = {
      INSERT: 4,
      DELETE: 8,
      UPDATE: 16,
    };
    for (const evt of trig.events) {
      if ((row.tgtype & eventBits[evt]) === 0) {
        errors.push(
          `Trigger "${trig.triggerName}" must fire on ${evt}.`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}
