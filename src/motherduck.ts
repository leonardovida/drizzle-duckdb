import { sql, type SQLWrapper } from 'drizzle-orm';
import { isSQLWrapper, type SQL } from 'drizzle-orm/sql/sql';
import { textParam } from './sql/text-param.ts';

export type MotherDuckAccessTokenRow = {
  token_name: string;
  token_type: string;
  created_ts: Date | string;
  expire_at: Date | string | null;
};

export interface MotherDuckAccessTokenOptions {
  activeOnly?: boolean;
  asOf?: string | SQLWrapper;
}

export type MotherDuckRequiredResource = {
  name: string | null;
  alias: string | null;
  url: string | null;
  id: string | null;
  resource_type: string | null;
};

export type MotherDuckDiveStatus = 'draft' | 'ready' | 'endorsed' | 'archived';

export type MotherDuckDiveSummaryRow = {
  id: string;
  title: string;
  description: string | null;
  owner_id: string;
  current_version: number;
  created_at: Date | string;
  updated_at: Date | string;
  owner_name: string;
  /** One of MotherDuckDiveStatus on current MotherDuck releases. */
  status?: MotherDuckDiveStatus | (string & {}) | null;
  status_changed_at?: Date | string | null;
  status_set_by?: string | null;
  status_applies_to_version?: number | null;
  required_resources?: MotherDuckRequiredResource[] | null;
};

export type MotherDuckDiveDetailRow = MotherDuckDiveSummaryRow & {
  version_id: string;
  version_storage_url: string;
  version_description: string | null;
  version_created_at: Date | string;
  version_api_version: number;
  content: string;
  version_required_resources?: MotherDuckRequiredResource[] | null;
};

export type MotherDuckDiveCreateRow = Omit<
  MotherDuckDiveDetailRow,
  'content' | 'required_resources' | 'version_required_resources'
>;

export type MotherDuckDiveVersionSummaryRow = {
  id: string;
  version: number;
  storage_url: string;
  description: string | null;
  created_at: Date | string;
  api_version: number;
  required_resources?: MotherDuckRequiredResource[] | null;
};

export type MotherDuckDiveVersionDetailRow = MotherDuckDiveVersionSummaryRow & {
  content: string;
};

export type MotherDuckFileRow = {
  name: string;
  type: 'file' | 'folder';
  size: number | bigint | null;
  last_modified: Date | string | null;
};

export type MotherDuckDiveDeleteRow = {
  success: boolean;
};

export type MotherDuckGuideSummaryRow = {
  id: string;
  topic: string | null;
  title: string;
  description: string | null;
  owner_id: string;
  owner_name: string | null;
  /** Organization visibility only. Use mdListGuideGrantees for individual grants. */
  access: 'user' | 'organization' | (string & {});
  current_version: number;
  created_at: Date | string;
  updated_at: Date | string | null;
};

export type MotherDuckGuideReference = {
  type: 'catalog' | 'dive' | 'flight' | 'guide';
  url: string | null;
  schema: string | null;
  table: string | null;
  column: string | null;
  view: string | null;
  macro: string | null;
  guide_id: string | null;
  dive_id: string | null;
  flight_id: string | null;
  description: string | null;
};

export type MotherDuckGuideDetailRow = MotherDuckGuideSummaryRow & {
  /** The requested version, which may differ from current_version. */
  version: number;
  version_change_comment: string | null;
  version_external_id: string | null;
  version_created_at: Date | string;
  references: MotherDuckGuideReference[] | null;
  content: string;
};

export type MotherDuckGuideVersionRow = {
  version: number;
  change_comment: string | null;
  external_id: string | null;
  created_at: Date | string;
};

export type MotherDuckFlightGitHubLinkState =
  | 'in_sync'
  | 'syncing'
  | 'sync_failed'
  | 'folder_not_found'
  | 'broken'
  | 'paused';

/** The GitHub folder a Flight stays in sync with. */
export type MotherDuckFlightGitHubLink = {
  repo_full_name: string;
  /** The full ref, such as `refs/heads/main` or `refs/tags/v1`. */
  ref: string;
  /** Empty for the repository root. */
  path: string;
  include_config: boolean;
  include_schedule: boolean;
  state: MotherDuckFlightGitHubLinkState | (string & {});
  /** The commit last read, which can be newer than the current version's. */
  last_synced_sha: string | null;
  /** Why the last sync failed. */
  error: string | null;
};

export type MotherDuckFlightSummaryRow = {
  flight_id: string;
  flight_name: string;
  schedule_cron: string | null;
  schedule_status: string | null;
  status: string;
  current_version: number;
  created_at: Date | string;
  updated_at: Date | string;
  owner_name?: string | null;
  /** Absent on older clients and NULL for a Flight that is not linked. */
  github_link?: MotherDuckFlightGitHubLink | null;
};

/**
 * Flight sizes. Each plan offers a subset and picks a default when none is
 * given. MotherDuck rejects a size the plan does not offer.
 */
export type MotherDuckFlightInstanceType = 'F4' | 'F8' | 'F16' | 'F32';

/** The folder and commit MotherDuck read when syncing a Flight. */
export type MotherDuckFlightGitHubSource = {
  repo_full_name: string;
  path: string;
  ref: string;
  commit_sha: string;
  commit_subject: string | null;
  tree_sha: string;
};

export type MotherDuckFlightGitHubSyncRow = MotherDuckFlightSummaryRow & {
  github: MotherDuckFlightGitHubSource;
  /** NULL when no check was posted, including when nothing changed. */
  check_run_url: string | null;
};

export type MotherDuckGitHubInstallationRow = {
  installation_id: bigint;
  account_login: string;
  status: 'active' | 'suspended' | 'disconnected' | null;
  repository_selection: 'all' | 'selected' | null;
  repositories: { repo_full_name: string; default_branch: string | null }[];
};

type FlightStringMap =
  | { key: string; value: string }[]
  | Record<string, string>
  | Map<string, string>;

/** md_list_flight_versions omits the source, dependencies and chart. */
export type MotherDuckFlightVersionSummaryRow = {
  version_id: string;
  flight_id: string;
  flight_version: number;
  created_at: Date | string;
  access_token_name: string;
  flight_secret_names: string[];
  config: FlightStringMap | null;
  max_runtime_sec?: number;
  /** Returned by MotherDuck clients from 1.5.5 on. */
  instance_type?: MotherDuckFlightInstanceType | (string & {}) | null;
  /** Absent on older clients and NULL for versions created directly. */
  origin?: { github: MotherDuckFlightGitHubSource | null } | null;
};

export type MotherDuckFlightVersionRow = MotherDuckFlightVersionSummaryRow & {
  source_code: string;
  requirements_txt: string | null;
  /**
   * The version's metadata, currently only a `chart` key when the Flight has
   * a chart. Returned by `md_get_flight_version` on current MotherDuck
   * clients. `md_list_flight_versions` leaves it out. `db.execute` returns
   * MAP values as key and value entries, so select `metadata['chart']` to read
   * the chart as a string.
   */
  metadata?: FlightStringMap | null;
};

export type MotherDuckFlightRunRow = {
  run_id: string;
  flight_id: string;
  flight_name: string;
  flight_version: number;
  config: FlightStringMap | null;
  run_number: number | bigint;
  is_scheduled: boolean;
  status: string;
  created_at: Date | string;
  started_at: Date | string | null;
  ended_at: Date | string | null;
  scheduled_at: Date | string | null;
  cancelled_at: Date | string | null;
  exit_code: number | null;
  /**
   * The user who started the run. NULL for scheduled runs and for runs from
   * before MotherDuck recorded it. Returned by MotherDuck clients from 1.5.6.
   */
  started_by_id?: string | null;
  /** Username of `started_by_id`. NULL once that user no longer exists. */
  started_by_name?: string | null;
};

/** Usage is reported per successful run. Use run history for failures. */
export type MotherDuckFlightUsageRow = {
  run_id: string;
  start_time: Date | string | null;
  end_time: Date | string;
  user_id: string;
  user_name: string | null;
  flight_id: string;
  flight_name: string;
  flight_size: MotherDuckFlightInstanceType | (string & {});
  trigger_type: 'manual' | 'scheduled';
  flight_hours: number;
};

export type MotherDuckFlightLogLineRow = {
  line_number: number | bigint | null;
  reported_at: Date | string | null;
  line: string | null;
};

/**
 * @deprecated Flight logs are returned one line per row. Use
 * MotherDuckFlightLogLineRow.
 */
export type MotherDuckFlightLogsRow = {
  logs: string;
};

export type MotherDuckFlightDeleteRow = {
  deleted_count: number | bigint;
};

export type MotherDuckFlightCancelRunRow = {
  canceled_count: number | bigint;
};

type ObjectGrantee<Privilege extends string> = {
  /** NULL when the caller may read the object but not manage its grants. */
  grantee_name: string | null;
  grantee_type: 'user' | 'role' | 'organization' | (string & {});
  privilege: Privilege | (string & {});
};

export type MotherDuckFlightGranteeRow = ObjectGrantee<'run'>;
export type MotherDuckDiveGranteeRow = ObjectGrantee<'read'>;
export type MotherDuckGuideGranteeRow = ObjectGrantee<'read'>;

/** Flight metadata that `md_create_flight` and `md_update_flight` accept. */
export type MotherDuckFlightMetadata = {
  /**
   * A chart of the Flight, such as Mermaid flowchart source. On update, an
   * empty string clears the chart and NULL leaves it unchanged. An update
   * needs another field when the chart is NULL.
   */
  chart?: string | null;
};

export type MotherDuckRoleType = 'preset' | 'custom';

export type MotherDuckRoleRow = {
  role_name: string;
  role_type: MotherDuckRoleType | (string & {});
  included_roles: string[] | null;
  created_at: Date | string | null;
};

/**
 * A direct member of a role. `email` and `is_service_account` are NULL for a
 * role member and `role_type` is NULL for a user member.
 */
export type MotherDuckRoleMemberRow = {
  member_type: 'user' | 'role' | (string & {});
  member_name: string;
  email: string | null;
  is_service_account: boolean | null;
  role_type: MotherDuckRoleType | (string & {}) | null;
  granted_at: Date | string | null;
};

/** A role held directly or through the role hierarchy. */
export type MotherDuckGrantedRoleRow = {
  role_name: string;
  role_type: MotherDuckRoleType | (string & {});
  is_direct: boolean;
  /** When the direct grant was made. NULL for an inherited role. */
  granted_at: Date | string | null;
};

/** @deprecated Use MotherDuckFlightSummaryRow. */
export type MotherDuckJobSummaryRow = {
  job_id: string;
  job_name: string;
  schedule_cron: string | null;
  schedule_status: string | null;
  status: string;
  current_version: number;
  created_at: Date | string;
  updated_at: Date | string;
};

/** @deprecated Use MotherDuckFlightVersionRow. */
export type MotherDuckJobVersionRow = {
  version_id: string;
  job_id: string;
  version: number;
  created_at: Date | string;
  md_token_name: string;
  md_secret_names: string[];
  config: Record<string, string> | Map<string, string> | null;
  source_code: string;
  requirements_txt: string | null;
};

/** @deprecated Use MotherDuckFlightVersionSummaryRow with mdListFlightVersions. */
export type MotherDuckJobVersionSummaryRow = Omit<
  MotherDuckJobVersionRow,
  'source_code' | 'requirements_txt' | 'config'
> & {
  config: FlightStringMap | null;
  source_code: null;
  requirements_txt: null;
};

/** @deprecated Use MotherDuckFlightRunRow. */
export type MotherDuckJobRunRow = {
  run_id: string;
  job_id: string;
  job_name: string;
  job_version: number;
  run_number: number | bigint;
  is_scheduled: boolean;
  status: string;
  created_at: Date | string;
  started_at: Date | string | null;
  ended_at: Date | string | null;
  scheduled_at: Date | string | null;
  cancelled_at: Date | string | null;
  exit_code: number | null;
};

/** @deprecated Use MotherDuckFlightLogsRow. */
export type MotherDuckJobRunLogsRow = {
  logs: string;
};

/** @deprecated Use MotherDuckFlightDeleteRow. */
export type MotherDuckJobDeleteRow = {
  deleted_count: number | bigint;
};

/** @deprecated Use MotherDuckFlightCancelRunRow. */
export type MotherDuckJobCancelRunRow = {
  canceled_count: number | bigint;
};

export interface MotherDuckPaginationOptions {
  limit?: number | SQLWrapper;
  offset?: number | SQLWrapper;
}

export interface MotherDuckListFlightsOptions extends MotherDuckPaginationOptions {
  /** Only list Flights the current user owns. */
  ownerOnly?: boolean | SQLWrapper;
}

export interface MotherDuckFlightLogOptions extends MotherDuckPaginationOptions {
  order?: 'asc' | 'desc' | SQLWrapper;
}

export interface MotherDuckListDivesOptions extends MotherDuckPaginationOptions {
  includeOrgShares?: boolean | SQLWrapper;
}

export type MotherDuckGuideReferenceInput =
  | { type: 'dive' | 'flight' | 'guide'; uuid: string }
  | {
      type: 'catalog';
      url: string;
      schema?: string;
      table?: string;
      column?: string;
      view?: string;
      macro?: string;
    };

export interface MotherDuckListGuidesOptions extends MotherDuckPaginationOptions {
  /** Include the topic and its subtopics. */
  topic?: string | SQLWrapper;
  reference?: MotherDuckGuideReferenceInput | SQLWrapper;
}

/** A share or database a Dive reads from, as `md_create_dive` accepts it. */
export interface MotherDuckDiveResourceInput {
  url: string;
  alias?: string | null;
}

export interface MotherDuckCreateDiveOptions {
  title: string | SQLWrapper;
  content: string | SQLWrapper;
  description?: string | SQLWrapper | null;
  apiVersion?: number | SQLWrapper;
  requiredResources?: readonly MotherDuckDiveResourceInput[] | SQLWrapper;
}

export interface MotherDuckUpdateDiveMetadataOptions {
  id: string | SQLWrapper;
  title?: string | SQLWrapper | null;
  description?: string | SQLWrapper | null;
}

export interface MotherDuckUpdateDiveContentOptions {
  id: string | SQLWrapper;
  content: string | SQLWrapper;
  description?: string | SQLWrapper | null;
  apiVersion?: number | SQLWrapper;
  requiredResources?: readonly MotherDuckDiveResourceInput[] | SQLWrapper;
}

export interface MotherDuckUpdateDiveStatusOptions {
  id: string | SQLWrapper;
  status: MotherDuckDiveStatus | SQLWrapper;
  /** The Dive version the status applies to. */
  version?: number | SQLWrapper;
}

export interface MotherDuckCreateFlightOptions {
  name: string | SQLWrapper;
  accessTokenName?: string | SQLWrapper;
  sourceCode: string | SQLWrapper;
  flightSecretNames?: readonly (string | null)[] | SQLWrapper | null;
  scheduleCron?: string | SQLWrapper | null;
  config?: Record<string, string | null> | SQLWrapper | null;
  requirementsTxt?: string | SQLWrapper | null;
  maxRuntimeSec?: number | SQLWrapper;
  instanceType?: MotherDuckFlightInstanceType | SQLWrapper;
  metadata?: MotherDuckFlightMetadata | SQLWrapper | null;
}

export interface MotherDuckUpdateFlightOptions {
  flightId: string | SQLWrapper;
  name?: string | SQLWrapper | null;
  scheduleCron?: string | SQLWrapper | null;
  config?: Record<string, string | null> | SQLWrapper | null;
  sourceCode?: string | SQLWrapper | null;
  requirementsTxt?: string | SQLWrapper | null;
  accessTokenName?: string | SQLWrapper | null;
  flightSecretNames?: readonly (string | null)[] | SQLWrapper | null;
  maxRuntimeSec?: number | SQLWrapper;
  /** A different size creates a new Flight version. */
  instanceType?: MotherDuckFlightInstanceType | SQLWrapper;
  /**
   * Keys left out or set to NULL keep their current value. Metadata that
   * changes nothing does not count as an update, so MotherDuck rejects a call
   * whose only field is `{}` or `{ chart: null }`.
   */
  metadata?: MotherDuckFlightMetadata | SQLWrapper | null;
}

interface FlightGitHubOptions {
  /**
   * Apply flight.metadata.json settings. On update this clears config and
   * secret names missing from the file. Defaults to false.
   */
  includeConfig?: boolean | SQLWrapper | null;
  /** Apply schedule_cron, including an empty string to clear it. Defaults to false. */
  includeSchedule?: boolean | SQLWrapper | null;
  /** NULL uses the folder's default on create and keeps the current name on update. */
  name?: string | SQLWrapper | null;
}

export interface MotherDuckCreateFlightFromGitHubOptions extends FlightGitHubOptions {
  /** owner/repo[@ref][:path]. Omit ref for the default branch or path for the root. */
  github: string | SQLWrapper;
}

export interface MotherDuckUpdateFlightFromGitHubOptions extends FlightGitHubOptions {
  flightId: string | SQLWrapper;
  /**
   * Omit or pass NULL to sync a linked Flight from its link, or to reuse the
   * last GitHub source of any other Flight. MotherDuck rejects a source for a
   * linked Flight unless its link is paused.
   */
  github?: string | SQLWrapper | null;
}

export interface MotherDuckLinkFlightToGitHubOptions extends Omit<
  FlightGitHubOptions,
  'name'
> {
  flightId: string | SQLWrapper;
  /**
   * owner/repo[@ref][:path], where ref is a branch or tag. Omit ref for the
   * branch that is the default when you link.
   */
  github: string | SQLWrapper;
}

export interface MotherDuckRunFlightOptions {
  config?: Record<string, string | null> | SQLWrapper | null;
}

/** @deprecated Use MotherDuckCreateFlightOptions. */
export interface MotherDuckCreateJobOptions {
  name: string | SQLWrapper;
  mdTokenName: string | SQLWrapper;
  sourceCode: string | SQLWrapper;
  mdSecretNames?: readonly (string | null)[] | SQLWrapper | null;
  scheduleCron?: string | SQLWrapper | null;
  config?: Record<string, string | null> | SQLWrapper | null;
  requirementsTxt?: string | SQLWrapper | null;
  maxRuntimeSec?: number | SQLWrapper;
}

/** @deprecated Use MotherDuckUpdateFlightOptions. */
export interface MotherDuckUpdateJobOptions {
  jobId: string | SQLWrapper;
  name?: string | SQLWrapper | null;
  scheduleCron?: string | SQLWrapper | null;
  config?: Record<string, string | null> | SQLWrapper | null;
  sourceCode?: string | SQLWrapper | null;
  requirementsTxt?: string | SQLWrapper | null;
  mdTokenName?: string | SQLWrapper | null;
  mdSecretNames?: readonly (string | null)[] | SQLWrapper | null;
  maxRuntimeSec?: number | SQLWrapper;
}

export type MotherDuckRunMode = 'auto' | 'local' | 'remote';

type MotherDuckSqlArgument =
  | SQLWrapper
  | string
  | number
  | bigint
  | boolean
  | readonly unknown[]
  | null;

export interface MotherDuckTableFunctionOptions {
  mdRun?: MotherDuckRunMode;
  named?: Record<string, MotherDuckSqlArgument | undefined>;
}

type NamedParameter = {
  name: string;
  value: MotherDuckSqlArgument | undefined;
};

// Run parameters MotherDuck sets for every Flight run. Config cannot set them.
const motherDuckFlightReservedConfigKeys = new Set([
  'MOTHERDUCK_TOKEN',
  'MOTHERDUCK_FLIGHTS_RUN',
  'MOTHERDUCK_FLIGHT_ID',
  'MOTHERDUCK_FLIGHT_RUN_ID',
  'MOTHERDUCK_HOST',
]);

const motherDuckTableFunctionNameList = [
  'read_parquet',
  'parquet_scan',
  'parquet_schema',
  'parquet_metadata',
  'parquet_file_metadata',
  'parquet_kv_metadata',
  'parquet_bloom_probe',
  'parquet_full_metadata',
  'parquet_page_index',
  'read_single_parquet_file',
  'read_csv',
  'read_csv_auto',
  'sniff_csv',
  'read_single_csv_file',
  'read_json',
  'read_json_auto',
  'read_ndjson',
  'read_ndjson_auto',
  'read_json_objects',
  'read_json_objects_auto',
  'read_ndjson_objects',
  'read_single_json_file',
  'read_text',
  'read_blob',
  'read_duckdb',
  'read_avro',
  'read_single_avro_file',
  'glob',
  'dbgen',
  'dsdgen',
  'delta_scan',
  'delta_list_files',
  'iceberg_snapshots',
  'iceberg_metadata',
  'iceberg_scan',
  'iceberg_partition_stats',
  'iceberg_column_stats',
  'iceberg_manifests',
  'iceberg_schemas',
  'iceberg_partition_specs',
  'iceberg_history',
  'iceberg_refs',
  'iceberg_files',
  'iceberg_partitions',
  'iceberg_scan_plan',
  'iceberg_table_properties',
  'set_iceberg_table_properties',
  'remove_iceberg_table_properties',
  'iceberg_schema_properties',
  'set_iceberg_schema_properties',
  'remove_iceberg_schema_properties',
  'iceberg_load_table_response',
  'st_read',
  'st_readosm',
  'ducklake_snapshots',
  'ducklake_list_files',
  'ducklake_table_info',
  'ducklake_table_insertions',
  'ducklake_table_deletions',
  'ducklake_table_changes',
  'ducklake_current_snapshot',
  'ducklake_last_committed_snapshot',
  'ducklake_merge_adjacent_files',
  'ducklake_cleanup_old_files',
  'ducklake_expire_snapshots',
  'ducklake_set_option',
  'ducklake_options',
  'ducklake_add_data_files',
  'ducklake_delete_orphaned_files',
  'ducklake_set_commit_message',
  'ducklake_rewrite_data_files',
  'ducklake_flush_inlined_data',
  'ducklake_settings',
] as const;

export type MotherDuckTableFunction =
  (typeof motherDuckTableFunctionNameList)[number];

const motherDuckTableFunctionNames = new Set<MotherDuckTableFunction>(
  motherDuckTableFunctionNameList
);

function motherDuckArg(value: MotherDuckSqlArgument): SQLWrapper {
  return value !== null && isSQLWrapper(value) ? value : sql.param(value);
}

function motherDuckMapArg(
  value: Record<string, string | null> | SQLWrapper | null
): SQLWrapper {
  if (value !== null && isSQLWrapper(value)) {
    return value;
  }

  if (value === null) {
    return sql.param(null);
  }

  validateMotherDuckConfigMap(value);

  const keys = Object.keys(value);
  if (keys.length === 0) {
    // node-api cannot bind an empty JS array because it infers LIST(ANY).
    return sql`MAP {}::MAP(VARCHAR, VARCHAR)`;
  }

  return sql`MAP(${sql.param(keys)}, ${sql.param(Object.values(value))})`;
}

function motherDuckFlightMetadataArg(
  value: MotherDuckFlightMetadata | SQLWrapper | null | undefined
): MotherDuckSqlArgument | undefined {
  if (value === undefined || value === null || isSQLWrapper(value)) {
    return value;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('MotherDuck Flight metadata must be an object');
  }

  const entries = Object.entries(value).filter(
    ([, entry]) => entry !== undefined
  );
  for (const [key, entry] of entries) {
    if (key !== 'chart') {
      throw new Error(
        `MotherDuck Flight metadata only supports the key "chart", got "${key}"`
      );
    }
    if (entry !== null && typeof entry !== 'string') {
      throw new Error('MotherDuck Flight metadata chart must be a string');
    }
  }
  if (entries.length === 0) {
    return sql`MAP {}::MAP(VARCHAR, VARCHAR)`;
  }

  // Typed lists keep a NULL-only value list bindable.
  return sql`MAP(CAST(${sql.param(
    entries.map(([key]) => key)
  )} AS VARCHAR[]), CAST(${sql.param(
    entries.map(([, entry]) => entry)
  )} AS VARCHAR[]))`;
}

function motherDuckStringListArg(
  value: readonly (string | null)[] | SQLWrapper | null | undefined
): MotherDuckSqlArgument | undefined {
  if (Array.isArray(value) && value.length === 0) {
    // node-api cannot bind an empty JS array because it infers LIST(ANY).
    return sql`CAST([] AS VARCHAR[])`;
  }
  return value;
}

function motherDuckDiveResourcesArg(
  value: readonly MotherDuckDiveResourceInput[] | SQLWrapper | undefined
): SQLWrapper | undefined {
  if (value === undefined || isSQLWrapper(value)) {
    return value;
  }
  if (!Array.isArray(value)) {
    throw new Error('MotherDuck Dive requiredResources must be an array');
  }

  // A typed list keeps empty lists and NULL aliases bindable.
  const items = value.map((resource, index) => {
    if (resource === null || typeof resource !== 'object') {
      throw new Error(
        `MotherDuck Dive requiredResources item ${index} must be an object`
      );
    }
    if (typeof resource.url !== 'string' || resource.url === '') {
      throw new Error(
        `MotherDuck Dive requiredResources item ${index} needs a non-empty url`
      );
    }
    return sql`{url: ${sql.param(resource.url)}, alias: ${sql.param(
      resource.alias ?? null
    )}}`;
  });
  return sql`CAST([${sql.join(items, sql`, `)}] AS STRUCT(url VARCHAR, alias VARCHAR)[])`;
}

function validateMotherDuckConfigMap(
  value: Record<string, string | null>
): void {
  for (const [key, configValue] of Object.entries(value)) {
    if (key === '') {
      throw new Error('MotherDuck Flight config keys must not be empty');
    }

    if (motherDuckFlightReservedConfigKeys.has(key)) {
      throw new Error(
        `MotherDuck Flight config key "${key}" is reserved and cannot be set`
      );
    }

    if (key.includes('=')) {
      throw new Error(
        `MotherDuck Flight config key "${key}" must not contain "="`
      );
    }

    if (key.includes('\0')) {
      throw new Error(
        `MotherDuck Flight config key "${key}" must not contain a NULL byte`
      );
    }

    if (configValue?.includes('\0')) {
      throw new Error(
        `MotherDuck Flight config value for key "${key}" must not contain a NULL byte`
      );
    }
  }
}

function motherDuckOptionalMapArg(
  value: Record<string, string | null> | SQLWrapper | null | undefined
): SQLWrapper | undefined {
  return value === undefined ? undefined : motherDuckMapArg(value);
}

function motherDuckNamedParams(parameters: NamedParameter[]): SQL {
  const chunks: SQL[] = [];

  for (const { name, value } of parameters) {
    if (value !== undefined) {
      const arg =
        typeof value === 'string' ? textParam(value) : motherDuckArg(value);
      chunks.push(sql`${sql.raw(name)} = ${arg}`);
    }
  }

  return sql.join(chunks, sql`, `);
}

function motherDuckNamedFunction(
  name: string,
  parameters: NamedParameter[] = []
): SQL {
  return sql`${sql.raw(name)}(${motherDuckNamedParams(parameters)})`;
}

type MotherDuckColumnAlias = readonly [sourceName: string, targetName: string];

function motherDuckColumnProjection(
  column: string | MotherDuckColumnAlias
): SQL {
  if (typeof column === 'string') {
    return sql.raw(column);
  }

  const [sourceName, targetName] = column;
  return sql`${sql.raw(sourceName)} as ${sql.raw(targetName)}`;
}

function motherDuckCompatibilityView(
  source: SQL,
  alias: string,
  columns: readonly (string | MotherDuckColumnAlias)[]
): SQL {
  return sql`(select ${sql.join(
    columns.map((column) => motherDuckColumnProjection(column)),
    sql`, `
  )} from ${source}) as ${sql.raw(alias)}`;
}

function motherDuckJobSummaryView(source: SQL): SQL {
  return motherDuckCompatibilityView(source, 'md_jobs', [
    ['flight_id', 'job_id'],
    ['flight_name', 'job_name'],
    'schedule_cron',
    'schedule_status',
    'status',
    'current_version',
    'created_at',
    'updated_at',
  ]);
}

function motherDuckJobRunView(source: SQL): SQL {
  return motherDuckCompatibilityView(source, 'md_job_runs', [
    'run_id',
    ['flight_id', 'job_id'],
    ['flight_name', 'job_name'],
    ['flight_version', 'job_version'],
    'run_number',
    'is_scheduled',
    'status',
    'created_at',
    'started_at',
    'ended_at',
    'scheduled_at',
    'cancelled_at',
    'exit_code',
  ]);
}

function motherDuckJobVersionView(source: SQL, detail: boolean): SQL {
  return motherDuckCompatibilityView(source, 'md_job_versions', [
    'version_id',
    ['flight_id', 'job_id'],
    ['flight_version', 'version'],
    'created_at',
    ['access_token_name', 'md_token_name'],
    ['flight_secret_names', 'md_secret_names'],
    'config',
    // The list function omits both fields. Older clients got typed NULLs.
    detail ? 'source_code' : ['NULL::VARCHAR', 'source_code'],
    detail ? 'requirements_txt' : ['NULL::VARCHAR', 'requirements_txt'],
  ]);
}

function motherDuckLegacyFlightLogsOrder(
  order: MotherDuckFlightLogOptions['order']
): SQL {
  if (order === 'desc') {
    return sql`line_number desc`;
  }
  if (order !== undefined && isSQLWrapper(order)) {
    return sql`case when lower(${order}) = 'desc' then -line_number else line_number end`;
  }
  return sql`line_number`;
}

function motherDuckLegacyFlightLogsView(
  source: SQL,
  order: MotherDuckFlightLogOptions['order']
): SQL {
  return sql`(select coalesce(string_agg(coalesce(line, ''), chr(10) order by ${motherDuckLegacyFlightLogsOrder(
    order
  )}), '') as logs from ${source}) as md_flight_logs`;
}

function motherDuckPagedParams(
  options: MotherDuckPaginationOptions = {}
): NamedParameter[] {
  return [
    { name: '"LIMIT"', value: options.limit },
    { name: '"OFFSET"', value: options.offset },
  ];
}

function motherDuckDivePagedParams(
  options: MotherDuckListDivesOptions = {}
): NamedParameter[] {
  return [
    ...motherDuckPagedParams(options),
    { name: 'include_org_shares', value: options.includeOrgShares },
  ];
}

function motherDuckIdParams(
  idName: string,
  idValue: string | SQLWrapper
): NamedParameter[] {
  return [{ name: idName, value: idValue }];
}

function motherDuckIdPagedParams(
  idName: string,
  idValue: string | SQLWrapper,
  options: MotherDuckPaginationOptions
): NamedParameter[] {
  return [
    ...motherDuckIdParams(idName, idValue),
    ...motherDuckPagedParams(options),
  ];
}

function motherDuckIdRunParams(
  idName: string,
  idValue: string | SQLWrapper,
  runNumber: number | bigint | SQLWrapper
): NamedParameter[] {
  return [
    ...motherDuckIdParams(idName, idValue),
    { name: 'run_number', value: runNumber },
  ];
}

function motherDuckFlightLogParams(
  flightId: string | SQLWrapper,
  runNumber: number | bigint | SQLWrapper,
  options: MotherDuckFlightLogOptions
): NamedParameter[] {
  return [
    ...motherDuckIdRunParams('flight_id', flightId, runNumber),
    ...motherDuckPagedParams(options),
    { name: '"ORDER"', value: options.order },
  ];
}

function motherDuckIdVersionParams(
  idName: string,
  idValue: string | SQLWrapper,
  versionNumber: number | SQLWrapper
): NamedParameter[] {
  return [
    ...motherDuckIdParams(idName, idValue),
    { name: 'version_number', value: versionNumber },
  ];
}

function motherDuckIdVersionParam(
  idValue: string | SQLWrapper,
  version: number | SQLWrapper
): NamedParameter[] {
  return [
    ...motherDuckIdParams('id', idValue),
    { name: 'version', value: version },
  ];
}

function assertTableFunctionName(
  name: MotherDuckTableFunction
): MotherDuckTableFunction {
  if (!motherDuckTableFunctionNames.has(name)) {
    throw new Error(`Unsupported MotherDuck table function "${name}"`);
  }
  return name;
}

function assertNamedParameterName(name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`Invalid MotherDuck table function parameter "${name}"`);
  }
  return name;
}

function assertRunMode(mode: MotherDuckRunMode): MotherDuckRunMode {
  if (mode !== 'auto' && mode !== 'local' && mode !== 'remote') {
    throw new Error(`Invalid MotherDuck mdRun mode "${String(mode)}"`);
  }
  return mode;
}

export function mdAccessTokens(
  options: MotherDuckAccessTokenOptions = {}
): SQL {
  if (!options.activeOnly) {
    return sql`md_access_tokens()`;
  }

  const asOf =
    options.asOf === undefined ? sql`now()` : motherDuckArg(options.asOf);

  return sql`(select token_name, token_type, created_ts, expire_at from md_access_tokens() where expire_at is null or expire_at > ${asOf}) as active_access_tokens`;
}

/** List one level of an `s3://` or `azure://` path with MotherDuck secrets. */
export function mdListFiles(
  path: string | SQLWrapper,
  options: { limit?: number | bigint | SQLWrapper } = {}
): SQL {
  const chunks: SQL[] = [sql`${motherDuckArg(path)}`];
  if (options.limit !== undefined) {
    chunks.push(sql`"LIMIT" = ${motherDuckArg(options.limit)}`);
  }
  return sql`md_list_files(${sql.join(chunks, sql`, `)})`;
}

/** The session user's primary email. NULL for service accounts. */
export function mdCurrentEmail(): SQL<string | null> {
  return sql<string | null>`current_email()`;
}

/** The session's roles, including inherited and preset roles. */
export function mdSessionRoles(): SQL<string[]> {
  return sql<string[]>`session_roles()`;
}

/**
 * Whether the session holds a role, or any of a list of roles. Matching is
 * case-insensitive and follows the role hierarchy.
 */
export function mdIsRoleInSession(
  role: string | readonly string[] | SQLWrapper
): SQL<boolean | null> {
  if (Array.isArray(role)) {
    return sql<boolean | null>`is_role_in_session(${
      role.length === 0
        ? sql`CAST([] AS VARCHAR[])`
        : sql`CAST(${sql.param(role)} AS VARCHAR[])`
    })`;
  }
  const value = isSQLWrapper(role) ? role : sql`CAST(${role} AS VARCHAR)`;
  return sql<boolean | null>`is_role_in_session(${value})`;
}

/** The organization's roles, as `SHOW ALL ROLES` lists them. */
export function mdListRoles(): SQL {
  return sql`md_list_roles()`;
}

/**
 * A role's direct members, users then roles, as `SHOW USERS OF ROLE` and
 * `SHOW ROLES OF ROLE` list them. Filter on `email` to find a username.
 */
export function mdListRoleMembers(role: string | SQLWrapper): SQL {
  return sql`md_list_role_members(${motherDuckArg(role)})`;
}

/** Roles a user holds, transitively, as `SHOW ROLES TO USER` lists them. */
export function mdListRolesGrantedToUser(user: string | SQLWrapper): SQL {
  return sql`md_list_roles_granted_to_user(${motherDuckArg(user)})`;
}

/** Roles a role inherits, transitively, as `SHOW ROLES TO ROLE` lists them. */
export function mdListRolesGrantedToRole(role: string | SQLWrapper): SQL {
  return sql`md_list_roles_granted_to_role(${motherDuckArg(role)})`;
}

export function mdListDives(options: MotherDuckListDivesOptions = {}): SQL {
  return motherDuckNamedFunction(
    'md_list_dives',
    motherDuckDivePagedParams(options)
  );
}

export function mdGetDive(id: string | SQLWrapper): SQL {
  return motherDuckNamedFunction('md_get_dive', motherDuckIdParams('id', id));
}

export function mdCreateDive(options: MotherDuckCreateDiveOptions): SQL {
  return motherDuckNamedFunction('md_create_dive', [
    { name: 'title', value: options.title },
    { name: 'content', value: options.content },
    { name: 'description', value: options.description },
    { name: 'api_version', value: options.apiVersion },
    {
      name: 'required_resources',
      value: motherDuckDiveResourcesArg(options.requiredResources),
    },
  ]);
}

export function mdUpdateDiveMetadata(
  options: MotherDuckUpdateDiveMetadataOptions
): SQL {
  return motherDuckNamedFunction('md_update_dive_metadata', [
    { name: 'id', value: options.id },
    { name: 'title', value: options.title },
    { name: 'description', value: options.description },
  ]);
}

export function mdUpdateDiveContent(
  options: MotherDuckUpdateDiveContentOptions
): SQL {
  return motherDuckNamedFunction('md_update_dive_content', [
    { name: 'id', value: options.id },
    { name: 'content', value: options.content },
    { name: 'description', value: options.description },
    { name: 'api_version', value: options.apiVersion },
    {
      name: 'required_resources',
      value: motherDuckDiveResourcesArg(options.requiredResources),
    },
  ]);
}

/** Set a Dive's governance status. Returns the Dive summary row. */
export function mdUpdateDiveStatus(
  options: MotherDuckUpdateDiveStatusOptions
): SQL {
  return motherDuckNamedFunction('md_update_dive_status', [
    { name: 'id', value: options.id },
    { name: 'status', value: options.status },
    { name: 'version', value: options.version },
  ]);
}

export function mdDeleteDive(id: string | SQLWrapper): SQL {
  return motherDuckNamedFunction(
    'md_delete_dive',
    motherDuckIdParams('id', id)
  );
}

export function mdListDiveVersions(
  id: string | SQLWrapper,
  options: MotherDuckPaginationOptions = {}
): SQL {
  return motherDuckNamedFunction(
    'md_list_dive_versions',
    motherDuckIdPagedParams('id', id, options)
  );
}

/**
 * Who holds which privilege on a Dive, as `SHOW GRANTS ON DIVE` lists it.
 * Grant and revoke access with `GRANT READ ON DIVE` and `REVOKE READ ON DIVE`.
 */
export function mdListDiveGrantees(diveId: string | SQLWrapper): SQL {
  return sql`md_list_dive_grantees(CAST(${motherDuckArg(diveId)} AS UUID))`;
}

export function mdGetDiveVersion(
  id: string | SQLWrapper,
  version: number | SQLWrapper
): SQL {
  return motherDuckNamedFunction(
    'md_get_dive_version',
    motherDuckIdVersionParam(id, version)
  );
}

function guideReferenceArg(
  reference: MotherDuckListGuidesOptions['reference']
): SQLWrapper | undefined {
  if (reference === undefined || isSQLWrapper(reference)) return reference;
  const catalog = reference.type === 'catalog' ? reference : undefined;
  if (catalog) {
    if (!catalog.url?.startsWith('md:')) {
      throw new Error('A Guide catalog reference requires an md: URL');
    }
    const targets = [catalog.table, catalog.view, catalog.macro].filter(
      Boolean
    );
    if (targets.length > 1 || (targets.length && !catalog.schema)) {
      throw new Error(
        'Specify a schema and only one table, view or macro in a Guide reference'
      );
    }
    if (catalog.column && !catalog.table) {
      throw new Error('A Guide column reference requires a table');
    }
  }
  const uuid = reference.type === 'catalog' ? null : reference.uuid;
  if (!catalog && !uuid)
    throw new Error('A Guide object reference requires a UUID');

  // The lookup takes one STRUCT, with a UUID input even though the result
  // separates guide_id, dive_id and flight_id.
  return sql`struct_pack(
    "type" := ${sql.param(reference.type)},
    url := ${sql.param(catalog?.url ?? null)},
    "schema" := ${sql.param(catalog?.schema ?? null)},
    "table" := ${sql.param(catalog?.table ?? null)},
    "column" := ${sql.param(catalog?.column ?? null)},
    "view" := ${sql.param(catalog?.view ?? null)},
    "macro" := ${sql.param(catalog?.macro ?? null)},
    uuid := CAST(${sql.param(uuid)} AS UUID),
    description := NULL::VARCHAR
  )`;
}

/** List visible Guides, optionally filtered by topic subtree or reference. */
export function mdListGuides(options: MotherDuckListGuidesOptions = {}): SQL {
  return motherDuckNamedFunction('md_list_guides', [
    { name: 'topic', value: options.topic },
    { name: 'reference', value: guideReferenceArg(options.reference) },
    ...motherDuckPagedParams(options),
  ]);
}

/** Read the latest version by default, or a specific version with its content. */
export function mdGetGuide(
  id: string | SQLWrapper,
  version?: number | SQLWrapper
): SQL {
  return motherDuckNamedFunction('md_get_guide', [
    { name: 'id', value: sql`CAST(${motherDuckArg(id)} AS UUID)` },
    { name: 'version', value: version },
  ]);
}

export function mdListGuideVersions(
  id: string | SQLWrapper,
  options: MotherDuckPaginationOptions = {}
): SQL {
  return motherDuckNamedFunction(
    'md_list_guide_versions',
    motherDuckIdPagedParams(
      'id',
      sql`CAST(${motherDuckArg(id)} AS UUID)`,
      options
    )
  );
}

/** The read grants returned by SHOW GRANTS ON GUIDE. */
export function mdListGuideGrantees(id: string | SQLWrapper): SQL {
  return sql`md_list_guide_grantees(CAST(${motherDuckArg(id)} AS UUID))`;
}

export function motherDuckTableFunction(
  name: MotherDuckTableFunction,
  args: readonly MotherDuckSqlArgument[] = [],
  options: MotherDuckTableFunctionOptions = {}
): SQL {
  const chunks: SQL[] = args.map((arg) => sql`${motherDuckArg(arg)}`);

  const names = new Set<string>();
  for (const [paramName, value] of Object.entries(options.named ?? {})) {
    if (value !== undefined) {
      const key = assertNamedParameterName(paramName).toLowerCase();
      if (names.has(key) || (key === 'md_run' && options.mdRun !== undefined)) {
        throw new Error(
          `Duplicate MotherDuck table function parameter "${paramName}"`
        );
      }
      names.add(key);
      chunks.push(sql`${sql.raw(paramName)} = ${motherDuckArg(value)}`);
    }
  }

  if (
    name === 'ducklake_table_changes' &&
    (options.mdRun !== undefined || names.has('md_run'))
  ) {
    throw new Error(
      'ducklake_table_changes is a macro and does not accept md_run'
    );
  }
  if (options.mdRun !== undefined) {
    chunks.push(sql`md_run = ${motherDuckArg(assertRunMode(options.mdRun))}`);
  }

  return sql`${sql.raw(assertTableFunctionName(name))}(${sql.join(
    chunks,
    sql`, `
  )})`;
}

export const motherDuckReadAvro = (
  path: string | readonly string[] | SQLWrapper,
  options?: MotherDuckTableFunctionOptions
) => motherDuckTableFunction('read_avro', [path], options);

export const motherDuckReadParquet = (
  path: MotherDuckSqlArgument,
  options?: MotherDuckTableFunctionOptions
) => motherDuckTableFunction('read_parquet', [path], options);

export const motherDuckReadCsvAuto = (
  path: MotherDuckSqlArgument,
  options?: MotherDuckTableFunctionOptions
) => motherDuckTableFunction('read_csv_auto', [path], options);

export const motherDuckReadJsonAuto = (
  path: MotherDuckSqlArgument,
  options?: MotherDuckTableFunctionOptions
) => motherDuckTableFunction('read_json_auto', [path], options);

/** Flights you hold only `run` access on are not listed. */
export function mdListFlights(options: MotherDuckListFlightsOptions = {}): SQL {
  return motherDuckNamedFunction('md_list_flights', [
    ...motherDuckPagedParams(options),
    { name: 'owner_only', value: options.ownerOnly },
  ]);
}

/** @deprecated Use mdListFlights. */
export function mdFlights(options: MotherDuckPaginationOptions = {}): SQL {
  return mdListFlights(options);
}

export function mdCreateFlight(options: MotherDuckCreateFlightOptions): SQL {
  return motherDuckNamedFunction('md_create_flight', [
    { name: 'name', value: options.name },
    { name: 'access_token_name', value: options.accessTokenName },
    { name: 'source_code', value: options.sourceCode },
    {
      name: 'flight_secret_names',
      value: motherDuckStringListArg(options.flightSecretNames),
    },
    { name: 'schedule_cron', value: options.scheduleCron },
    { name: 'config', value: motherDuckOptionalMapArg(options.config) },
    { name: 'requirements_txt', value: options.requirementsTxt },
    { name: 'max_runtime_sec', value: options.maxRuntimeSec },
    { name: 'instance_type', value: options.instanceType },
    { name: 'metadata', value: motherDuckFlightMetadataArg(options.metadata) },
  ]);
}

/** List the organization's GitHub App installations and visible repositories. */
export function mdListGitHubInstallations(): SQL {
  return sql`md_list_github_installations()`;
}

function flightGitHubParams(
  options:
    | MotherDuckCreateFlightFromGitHubOptions
    | MotherDuckUpdateFlightFromGitHubOptions
    | MotherDuckLinkFlightToGitHubOptions
): NamedParameter[] {
  if (typeof options.github === 'string' && !options.github.trim()) {
    throw new Error('MotherDuck Flight GitHub source must not be empty');
  }
  return [
    { name: 'github', value: options.github },
    { name: 'include_config', value: options.includeConfig },
    { name: 'include_schedule', value: options.includeSchedule },
  ];
}

function flightGitHubNameParam(
  name: string | SQLWrapper | null | undefined
): NamedParameter {
  if (typeof name === 'string' && !name.trim()) {
    throw new Error('MotherDuck Flight name must not be empty');
  }
  return { name: 'name', value: name };
}

function flightGitHubIdParam(flightId: string | SQLWrapper): NamedParameter {
  if (flightId == null || (typeof flightId === 'string' && !flightId.trim())) {
    throw new Error('MotherDuck Flight ID is required');
  }
  return { name: 'flight_id', value: flightId };
}

/** Create a Flight from a GitHub folder and return the commit read. */
export function mdCreateFlightFromGitHub(
  options: MotherDuckCreateFlightFromGitHubOptions
): SQL {
  if (options.github == null) {
    throw new Error('MotherDuck Flight GitHub source is required');
  }
  return motherDuckNamedFunction('md_create_flight_from_github', [
    ...flightGitHubParams(options),
    flightGitHubNameParam(options.name),
  ]);
}

/**
 * Re-read a GitHub folder once. Missing requirements.txt or chart.mmd clears
 * the corresponding field. An unchanged Flight can keep its version. For a
 * linked Flight, the link's settings replace `includeConfig` and
 * `includeSchedule` unless the link is paused.
 */
export function mdUpdateFlightFromGitHub(
  options: MotherDuckUpdateFlightFromGitHubOptions
): SQL {
  return motherDuckNamedFunction('md_update_flight_from_github', [
    flightGitHubIdParam(options.flightId),
    ...flightGitHubParams(options),
    flightGitHubNameParam(options.name),
  ]);
}

/**
 * Link a Flight you own to a GitHub branch or tag. It syncs now and after
 * every push, so whoever can push there changes code that runs as you. The
 * fields the link syncs are locked until you pause or remove it.
 */
export function mdLinkFlightToGitHub(
  options: MotherDuckLinkFlightToGitHubOptions
): SQL {
  if (options.github == null) {
    throw new Error('MotherDuck Flight GitHub source is required');
  }
  return motherDuckNamedFunction('md_link_flight_to_github', [
    flightGitHubIdParam(options.flightId),
    ...flightGitHubParams(options),
  ]);
}

/** Stop syncing a linked Flight and unlock its fields. Returns the Flight summary. */
export function mdPauseFlightGitHubLink(flightId: string | SQLWrapper): SQL {
  return motherDuckNamedFunction('md_pause_flight_github_link', [
    flightGitHubIdParam(flightId),
  ]);
}

/**
 * Resume a paused link. The next sync replaces edits made to synced fields
 * while it was paused. Returns the Flight summary.
 */
export function mdResumeFlightGitHubLink(flightId: string | SQLWrapper): SQL {
  return motherDuckNamedFunction('md_resume_flight_github_link', [
    flightGitHubIdParam(flightId),
  ]);
}

/** Remove a Flight's link and keep its current version. Returns the Flight summary. */
export function mdUnlinkFlightFromGitHub(flightId: string | SQLWrapper): SQL {
  return motherDuckNamedFunction('md_unlink_flight_from_github', [
    flightGitHubIdParam(flightId),
  ]);
}

export function mdGetFlight(flightId: string | SQLWrapper): SQL {
  return motherDuckNamedFunction(
    'md_get_flight',
    motherDuckIdParams('flight_id', flightId)
  );
}

export function mdUpdateFlight(options: MotherDuckUpdateFlightOptions): SQL {
  return motherDuckNamedFunction('md_update_flight', [
    { name: 'flight_id', value: options.flightId },
    { name: 'name', value: options.name },
    { name: 'schedule_cron', value: options.scheduleCron },
    { name: 'config', value: motherDuckOptionalMapArg(options.config) },
    { name: 'source_code', value: options.sourceCode },
    { name: 'requirements_txt', value: options.requirementsTxt },
    { name: 'access_token_name', value: options.accessTokenName },
    {
      name: 'flight_secret_names',
      value: motherDuckStringListArg(options.flightSecretNames),
    },
    { name: 'max_runtime_sec', value: options.maxRuntimeSec },
    { name: 'instance_type', value: options.instanceType },
    { name: 'metadata', value: motherDuckFlightMetadataArg(options.metadata) },
  ]);
}

export function mdDeleteFlight(flightId: string | SQLWrapper): SQL {
  return motherDuckNamedFunction(
    'md_delete_flight',
    motherDuckIdParams('flight_id', flightId)
  );
}

/**
 * Start a run of a Flight you own or hold `run` access on. The run uses the
 * owner's settings, secrets and token. `config` can only override keys the
 * Flight already defines. With run access alone, `mdGetFlightRun` reads the
 * runs you started, while listing runs and reading logs stay limited to the
 * owner and organization admins.
 */
export function mdRunFlight(
  flightId: string | SQLWrapper,
  options: MotherDuckRunFlightOptions = {}
): SQL {
  return motherDuckNamedFunction('md_run_flight', [
    { name: 'flight_id', value: flightId },
    { name: 'config', value: motherDuckOptionalMapArg(options.config) },
  ]);
}

export function mdCancelFlightRun(
  flightId: string | SQLWrapper,
  runNumber: number | bigint | SQLWrapper
): SQL {
  return motherDuckNamedFunction(
    'md_cancel_flight_run',
    motherDuckIdRunParams('flight_id', flightId, runNumber)
  );
}

/** Per-run Flight usage. Requires access to MotherDuck query history. */
export function mdFlightUsage(): SQL {
  return sql`md_flight_usage()`;
}

export function mdListFlightRuns(
  flightId: string | SQLWrapper,
  options: MotherDuckPaginationOptions = {}
): SQL {
  return motherDuckNamedFunction(
    'md_list_flight_runs',
    motherDuckIdPagedParams('flight_id', flightId, options)
  );
}

export function mdGetFlightRun(
  flightId: string | SQLWrapper,
  runNumber: number | bigint | SQLWrapper
): SQL {
  return motherDuckNamedFunction(
    'md_get_flight_run',
    motherDuckIdRunParams('flight_id', flightId, runNumber)
  );
}

/** @deprecated Use mdListFlightRuns. */
export function mdFlightRuns(
  flightId: string | SQLWrapper,
  options: MotherDuckPaginationOptions = {}
): SQL {
  return mdListFlightRuns(flightId, options);
}

/** Return the run log as oldest-first line rows. */
export function mdGetFlightLogs(
  flightId: string | SQLWrapper,
  runNumber: number | bigint | SQLWrapper,
  options: MotherDuckFlightLogOptions = {}
): SQL {
  return motherDuckNamedFunction(
    'md_get_flight_logs',
    motherDuckFlightLogParams(flightId, runNumber, options)
  );
}

/**
 * @deprecated Use mdGetFlightLogs for line-oriented log rows. This alias keeps
 * returning the earlier single-row logs blob.
 */
export function mdFlightLogs(
  flightId: string | SQLWrapper,
  runNumber: number | bigint | SQLWrapper,
  options: MotherDuckFlightLogOptions = {}
): SQL {
  return motherDuckLegacyFlightLogsView(
    mdGetFlightLogs(flightId, runNumber, options),
    options.order
  );
}

export function mdListFlightVersions(
  flightId: string | SQLWrapper,
  options: MotherDuckPaginationOptions = {}
): SQL {
  return motherDuckNamedFunction(
    'md_list_flight_versions',
    motherDuckIdPagedParams('flight_id', flightId, options)
  );
}

/** @deprecated Use mdListFlightVersions. */
export function mdFlightVersions(
  flightId: string | SQLWrapper,
  options: MotherDuckPaginationOptions = {}
): SQL {
  return mdListFlightVersions(flightId, options);
}

export function mdGetFlightVersion(
  flightId: string | SQLWrapper,
  versionNumber: number | SQLWrapper
): SQL {
  return motherDuckNamedFunction(
    'md_get_flight_version',
    motherDuckIdVersionParams('flight_id', flightId, versionNumber)
  );
}

/**
 * Who holds which privilege on a Flight, as `SHOW GRANTS ON FLIGHT` lists it.
 * Grant and revoke access with `GRANT RUN ON FLIGHT` and `REVOKE RUN ON
 * FLIGHT`.
 */
export function mdListFlightGrantees(flightId: string | SQLWrapper): SQL {
  return sql`md_list_flight_grantees(CAST(${motherDuckArg(flightId)} AS UUID))`;
}

/** @deprecated Use mdListFlights. */
export function mdJobs(options: MotherDuckPaginationOptions = {}): SQL {
  return motherDuckJobSummaryView(mdListFlights(options));
}

/** @deprecated Use mdCreateFlight. */
export function mdCreateJob(options: MotherDuckCreateJobOptions): SQL {
  return motherDuckJobSummaryView(
    mdCreateFlight({
      name: options.name,
      accessTokenName: options.mdTokenName,
      sourceCode: options.sourceCode,
      flightSecretNames: options.mdSecretNames,
      scheduleCron: options.scheduleCron,
      config: options.config,
      requirementsTxt: options.requirementsTxt,
      maxRuntimeSec: options.maxRuntimeSec,
    })
  );
}

/** @deprecated Use mdGetFlight. */
export function mdGetJob(jobId: string | SQLWrapper): SQL {
  return motherDuckJobSummaryView(mdGetFlight(jobId));
}

/** @deprecated Use mdUpdateFlight. */
export function mdUpdateJob(options: MotherDuckUpdateJobOptions): SQL {
  return motherDuckJobSummaryView(
    mdUpdateFlight({
      flightId: options.jobId,
      name: options.name,
      scheduleCron: options.scheduleCron,
      config: options.config,
      sourceCode: options.sourceCode,
      requirementsTxt: options.requirementsTxt,
      accessTokenName: options.mdTokenName,
      flightSecretNames: options.mdSecretNames,
      maxRuntimeSec: options.maxRuntimeSec,
    })
  );
}

/** @deprecated Use mdDeleteFlight. */
export function mdDeleteJob(jobId: string | SQLWrapper): SQL {
  return mdDeleteFlight(jobId);
}

/** @deprecated Use mdRunFlight. */
export function mdRunJob(jobId: string | SQLWrapper): SQL {
  return motherDuckJobRunView(mdRunFlight(jobId));
}

/** @deprecated Use mdCancelFlightRun. */
export function mdCancelJobRun(
  jobId: string | SQLWrapper,
  runNumber: number | bigint | SQLWrapper
): SQL {
  return mdCancelFlightRun(jobId, runNumber);
}

/** @deprecated Use mdListFlightRuns. */
export function mdJobRuns(
  jobId: string | SQLWrapper,
  options: MotherDuckPaginationOptions = {}
): SQL {
  return motherDuckJobRunView(mdListFlightRuns(jobId, options));
}

/**
 * @deprecated Use mdGetFlightLogs for line-oriented log rows. This alias keeps
 * returning the earlier single-row logs blob.
 */
export function mdJobRunLogs(
  jobId: string | SQLWrapper,
  runNumber: number | bigint | SQLWrapper,
  options: MotherDuckFlightLogOptions = {}
): SQL {
  return motherDuckLegacyFlightLogsView(
    mdGetFlightLogs(jobId, runNumber, options),
    options.order
  );
}

/** @deprecated Use mdListFlightVersions. */
export function mdJobVersions(
  jobId: string | SQLWrapper,
  options: MotherDuckPaginationOptions = {}
): SQL {
  return motherDuckJobVersionView(mdListFlightVersions(jobId, options), false);
}

/** @deprecated Use mdGetFlightVersion. */
export function mdGetJobVersion(
  jobId: string | SQLWrapper,
  versionNumber: number | SQLWrapper
): SQL {
  return motherDuckJobVersionView(
    mdGetFlightVersion(jobId, versionNumber),
    true
  );
}
