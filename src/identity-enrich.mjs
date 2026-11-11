import { humanEventSQL } from './bot-policy.mjs';
import { spawn } from 'node:child_process';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { atomicState, runCheckpointed, utcTime } from './identity-checkpoint.mjs';
import { changedResults, createFeedPublisher, publicationTime, resolutionRevision } from './identity-change-feed.mjs';
import {
  authoritativeProfilePid,
  buildPayload,
  deriveEmailHashes,
  makeStaticParams,
  normalizeEmail,
  normalizeHash,
  sourceResultId,
} from './identity-enrich-core.mjs';

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_BATCH_SIZE = 1000;

function positiveInteger(value, label) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${label} must be a positive integer`);
  return parsed;
}

export function readConfig(env = process.env) {
  if (env.IDENTITY_CHANGE_FEED_ENABLED && !['0', '1'].includes(env.IDENTITY_CHANGE_FEED_ENABLED)) {
    throw new Error('IDENTITY_CHANGE_FEED_ENABLED must be 0 or 1');
  }
  if (env.IDENTITY_REFERENCE_REVISION && !/^[0-9a-f]{64}$/.test(env.IDENTITY_REFERENCE_REVISION)) {
    throw new Error('IDENTITY_REFERENCE_REVISION must be a verified lowercase SHA-256 digest');
  }
  const batchSize = positiveInteger(env.IDENTITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 'IDENTITY_BATCH_SIZE');
  if (env.IDENTITY_CHANGE_FEED_ENABLED === '1' && batchSize > 10000) {
    throw new Error('IDENTITY_BATCH_SIZE must be at most 10000 when change-feed publication is enabled');
  }
  return {
    sourceUrl: (env.IDENTITY_SOURCE_CH_URL || env.CH_HTTP_URL || 'http://127.0.0.1:8124').replace(/\/+$/, ''),
    sourceUser: env.IDENTITY_SOURCE_CH_USER || env.CH_USER || 'identity_source',
    sourcePassword: env.IDENTITY_SOURCE_CH_PASSWORD || env.CH_PASSWORD || env.CH_CATCHUP_PASSWORD || '',
    hostHttpUrl: env.IDENTITY_HOST_CH_URL || '',
    hostBin: env.IDENTITY_HOST_CH_BIN || 'clickhouse-client',
    host: env.IDENTITY_HOST_CH_HOST || '127.0.0.1',
    hostPort: positiveInteger(env.IDENTITY_HOST_CH_PORT || '9000', 'IDENTITY_HOST_CH_PORT'),
    hostUser: env.IDENTITY_HOST_CH_USER || 'pixel_identity_resolver',
    hostPassword: env.IDENTITY_HOST_CH_PASSWORD || '',
    resultTable: validateQualifiedName(env.IDENTITY_RESULT_TABLE || 'pixel.identity_results_v1'),
    registryTable: validateQualifiedName(env.IDENTITY_REGISTRY_TABLE || 'pixel.identity_hem_email_sources_v1'),
    tenantTable: validateQualifiedName(env.IDENTITY_TENANT_TABLE || 'pixel.identity_pixel_tenants_v1'),
    batchSize,
    notFoundRetryHours: positiveInteger(env.IDENTITY_NOT_FOUND_RETRY_HOURS || '24', 'IDENTITY_NOT_FOUND_RETRY_HOURS'),
    healthFile: env.IDENTITY_HEALTH_FILE || '',
    changeFeedEnabled: env.IDENTITY_CHANGE_FEED_ENABLED === '1',
    changeFeedDirectory: env.IDENTITY_CHANGE_FEED_OUTBOX_DIR || '/app/state/change-feed-outbox',
    referenceRevision: env.IDENTITY_REFERENCE_REVISION || '',
  };
}

export function parseArguments(argv) {
  const options = { backfill: false, sinceMinutes: 30, limit: 0, refresh: false, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--backfill') options.backfill = true;
    else if (arg === '--since-minutes') options.sinceMinutes = positiveInteger(argv[++index], '--since-minutes');
    else if (arg === '--limit') options.limit = positiveInteger(argv[++index], '--limit');
    else if (arg === '--refresh') options.refresh = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--checkpoint') { options.checkpoint = argv[++index]; if (!options.checkpoint) throw new Error('missing --checkpoint path'); }
    else if (arg === '--start') options.start = utcTime(argv[++index], '--start');
    else if (arg === '--end') options.end = utcTime(argv[++index], '--end');
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (Boolean(options.start) !== Boolean(options.end)) throw new Error('--start and --end must be provided together');
  if (options.start && Date.parse(options.start) >= Date.parse(options.end)) throw new Error('--start must precede --end');
  if (options.start && options.backfill) throw new Error('--backfill cannot be combined with explicit times');
  if (options.checkpoint && (options.backfill || options.start || options.limit || options.dryRun || options.refresh)) throw new Error('--checkpoint requires an unlimited normal incremental run');
  return options;
}

function printHelp() {
  process.stdout.write(
    'Usage: node src/identity-enrich.mjs [--backfill] [--since-minutes N] [--start UTC --end UTC] [--checkpoint FILE] [--limit N] [--refresh] [--dry-run]\n'
    + 'Resolves rktad MD5/SHA-256 observations through the host-wide identity graph.\n'
    + 'Default: overlapping 30-minute incremental window. --checkpoint resumes acknowledged bounded windows. --backfill scans all history.\n',
  );
}

function validateIdentifier(value, label = 'identifier') {
  if (!IDENTIFIER.test(String(value || ''))) throw new Error(`invalid ${label}: ${value}`);
  return value;
}

function validateQualifiedName(value) {
  const parts = String(value || '').split('.');
  if (parts.length !== 2) throw new Error(`invalid qualified table name: ${value}`);
  return parts.map((part) => validateIdentifier(part, 'table identifier')).join('.');
}

function quoteString(value) {
  return `'${String(value).replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
}

function hostArgs(config) {
  const args = ['--host', config.host, '--port', String(config.hostPort), '--user', config.hostUser];
  if (config.hostPassword) throw new Error('Password authentication requires IDENTITY_HOST_CH_URL; credentials must not enter process arguments');
  return args;
}

export async function hostQuery(query, config, input = '') {
  if (config.hostHttpUrl) {
    const url = new URL(config.hostHttpUrl);
    url.searchParams.set('wait_end_of_query', '1');
    url.searchParams.set('async_insert', '0');
    if (input) url.searchParams.set('query', query);
    const response = await fetch(url, { method: 'POST',
      headers: { 'X-ClickHouse-User': config.hostUser, 'X-ClickHouse-Key': config.hostPassword },
      signal: AbortSignal.timeout(180000), body: input || query });
    const text = await response.text();
    if (!response.ok || (input && text.trim())) throw new Error(`host ClickHouse ${response.status}: ${text.slice(0,2000)}`);
    return text;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(config.hostBin, [...hostArgs(config), '--query', query], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`host ClickHouse failed (${code}): ${Buffer.concat(stderr).toString('utf8').slice(0, 2000)}`));
      } else resolve(Buffer.concat(stdout).toString('utf8'));
    });
    child.stdin.end(input);
  });
}

async function* jsonLinesFromResponse(response) {
  if (!response.ok) throw new Error(`source ClickHouse ${response.status}: ${(await response.text()).slice(0, 2000)}`);
  let buffered = '';
  for await (const chunk of response.body) {
    buffered += Buffer.from(chunk).toString('utf8');
    while (true) {
      const newline = buffered.indexOf('\n');
      if (newline < 0) break;
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (line) yield JSON.parse(line);
    }
  }
  if (buffered.trim()) yield JSON.parse(buffered);
}

export async function* sourceRows(query, config) {
  const response = await fetch(config.sourceUrl, {
    method: 'POST',
    headers: {
      'X-ClickHouse-User': config.sourceUser,
      'X-ClickHouse-Key': config.sourcePassword,
    },
    body: query,
  });
  yield* jsonLinesFromResponse(response);
}

async function hostRows(query, config) {
  const text = await hostQuery(`${query} FORMAT JSONEachRow`, config);
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

export function candidateSql(options) {
  const window = options.start
    ? `AND received_at >= parseDateTime64BestEffort(${quoteString(utcTime(options.start))}) AND received_at < parseDateTime64BestEffort(${quoteString(utcTime(options.end))})`
    : options.backfill ? '' : `AND received_at >= now() - INTERVAL ${options.sinceMinutes} MINUTE`;
  const limit = options.limit ? `LIMIT ${options.limit}` : '';
  return `
SELECT *
FROM
(
    SELECT
        pixel_id AS source_pixel_id,
        pppid,
        'sha256' AS input_hash_type,
        sha256 AS input_hash,
        min(received_at) AS observed_at,
        argMin(custom_params, received_at) AS custom_params
    FROM pixel_identity.rktad_sync_hit_events_all
    WHERE event_kind = 'identity'
      AND ${humanEventSQL()}
      AND pixel_id_ok = 1
      AND pppid != ''
      AND match(sha256, '^[0-9a-f]{64}$')
      ${window}
    GROUP BY source_pixel_id, pppid, input_hash

    UNION ALL

    SELECT
        pixel_id AS source_pixel_id,
        pppid,
        'md5' AS input_hash_type,
        md5 AS input_hash,
        min(received_at) AS observed_at,
        argMin(custom_params, received_at) AS custom_params
    FROM pixel_identity.rktad_sync_hit_events_all
    WHERE event_kind = 'identity'
      AND ${humanEventSQL()}
      AND pixel_id_ok = 1
      AND pppid != ''
      AND match(md5, '^[0-9a-f]{32}$')
      ${window}
    GROUP BY source_pixel_id, pppid, input_hash
)
ORDER BY observed_at, source_pixel_id, pppid, input_hash_type, input_hash
${limit}
FORMAT JSONEachRow`;
}

function parseCustomParams(value) {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function candidateFromRow(row) {
  const inputHash = normalizeHash(row.input_hash_type, row.input_hash);
  if (!inputHash) return null;
  const candidate = {
    source: 'rktad',
    sourcePixelId: String(row.source_pixel_id).toLowerCase(),
    pppid: row.pppid,
    inputHashType: row.input_hash_type,
    inputHash,
    observedAt: row.observed_at,
    customParams: parseCustomParams(row.custom_params),
  };
  candidate.sourceResultId = sourceResultId(candidate);
  return candidate;
}

function candidateCorrelationKey(candidate) {
  return `${candidate.sourcePixelId}:${candidate.pppid}`;
}

export async function lookupEventMetadata(candidates, config) {
  const correlationKeys = [...new Set(candidates.map(candidateCorrelationKey))];
  if (!correlationKeys.length) return new Map();
  const query = `
SELECT
    correlation_key,
    nullIf(minIf(received_at, event_kind = 'loader'), toDateTime64(0, 3, 'UTC')) AS loader_observed_at,
    coalesce(
        nullIf(argMinIf(client_ip, received_at, event_kind = 'loader' AND client_ip != ''), ''),
        nullIf(argMinIf(client_ip, received_at, event_kind = 'identity' AND (md5 != '' OR sha256 != '') AND client_ip != ''), '')
    ) AS client_ip,
    coalesce(
        nullIf(argMinIf(user_agent, received_at, event_kind = 'loader' AND user_agent != ''), ''),
        nullIf(argMinIf(user_agent, received_at, event_kind = 'identity' AND (md5 != '' OR sha256 != '') AND user_agent != ''), '')
    ) AS user_agent,
    coalesce(
        nullIf(argMinIf(page_url, received_at, event_kind = 'loader' AND page_url != ''), ''),
        nullIf(argMinIf(page_url, received_at, event_kind = 'identity' AND (md5 != '' OR sha256 != '') AND page_url != ''), '')
    ) AS page_url,
    coalesce(
        nullIf(argMinIf(page_host, received_at, event_kind = 'loader' AND page_host != ''), ''),
        nullIf(argMinIf(page_host, received_at, event_kind = 'identity' AND (md5 != '' OR sha256 != '') AND page_host != ''), '')
    ) AS page_host
FROM pixel_identity.rktad_sync_hit_events_all AS events
WHERE correlation_key IN (${correlationKeys.map(quoteString).join(',')}) AND ${humanEventSQL('events.user_agent')}
GROUP BY correlation_key
FORMAT JSONEachRow`;
  const metadata = new Map();
  for await (const row of sourceRows(query, config)) metadata.set(row.correlation_key, row);
  return metadata;
}

async function loadRegistry(config) {
  const rows = await hostRows(`
    SELECT source_name, source_role, priority, enabled, database_name, table_name,
           hash_type, hash_encoding, hash_column, email_column,
           hash_key_column, hash_key_function
    FROM ${config.registryTable} FINAL
    WHERE enabled = 1
    ORDER BY priority, source_name`, config);
  for (const row of rows) {
    validateIdentifier(row.database_name, 'source database');
    validateIdentifier(row.table_name, 'source table');
    validateIdentifier(row.hash_column, 'source hash column');
    validateIdentifier(row.email_column, 'source email column');
    if (row.hash_key_column !== null) validateIdentifier(row.hash_key_column, 'source hash-key column');
    if (row.hash_key_function !== null && row.hash_key_function !== 'cityHash64') {
      throw new Error(`unsupported hash-key function for ${row.source_name}`);
    }
  }
  return rows;
}

async function validateRegistryMetadata(registry, config) {
  for (const source of registry) {
    const names = [source.hash_column, source.email_column];
    if (source.hash_key_column) names.push(source.hash_key_column);
    const rows = await hostRows(`
      SELECT name
      FROM system.columns
      WHERE database = ${quoteString(source.database_name)}
        AND table = ${quoteString(source.table_name)}
        AND name IN (${names.map(quoteString).join(',')})`, config);
    const existing = new Set(rows.map((row) => row.name));
    const missing = names.filter((name) => !existing.has(name));
    if (missing.length) throw new Error(`${source.source_name} missing columns: ${missing.join(', ')}`);
    if (source.source_role === 'fallback') {
      const tableRows = await hostRows(`
        SELECT sorting_key
        FROM system.tables
        WHERE database = ${quoteString(source.database_name)}
          AND name = ${quoteString(source.table_name)}`, config);
      const lookupKey = source.hash_key_column || source.hash_column;
      const sortingKey = String(tableRows[0]?.sorting_key || '').replaceAll('`', '').trim();
      const firstKey = sortingKey.replace(/^tuple\(/, '').split(',')[0].replace(/[()]/g, '').trim();
      if (firstKey !== lookupKey) {
        throw new Error(`${source.source_name} is not lookup-safe: sorting key must start with ${lookupKey}`);
      }
    }
  }
}

export async function getExisting(candidates, config, queryRows = hostRows) {
  if (!candidates.length) return new Map();
  // Both predicates select replacement keys, retaining all competing versions.
  // Check status/cache first; full decisions are hydrated only when necessary.
  const rows = await queryRows(`
    SELECT source_result_id, status, observed_at, updated_at, result_version
    FROM ${config.resultTable} FINAL
    PREWHERE source = 'rktad'
      AND source_result_id IN (${candidates.map((candidate) => quoteString(candidate.sourceResultId)).join(',')})`, config);
  const result = new Map(rows.map((row) => [row.source_result_id, row]));
  if (config.changeFeedEnabled) {
    const checks = await queryRows(`SELECT source_result_id, checked_at, reference_revision
      FROM pixel.identity_resolution_checks_v1 FINAL
      PREWHERE source='rktad' AND source_result_id IN (${candidates.map(candidate => quoteString(candidate.sourceResultId)).join(',')})`, config);
    for (const check of checks) {
      const existing = result.get(check.source_result_id);
      if (existing) {
        if (String(check.checked_at) > String(existing.updated_at)) existing.updated_at = check.checked_at;
        existing.reference_revision = check.reference_revision;
      }
    }
  }
  return result;
}

export async function hydrateExistingDecisions(candidates, existing, config, queryRows = hostRows) {
  if (!config.changeFeedEnabled) return;
  const ids = [...new Set(candidates.map(candidate => candidate.sourceResultId))].filter(id => existing.has(id));
  if (!ids.length) return;
  const rows = await queryRows(`SELECT source_result_id, status, observed_at, updated_at, result_version,
      source, source_pixel_id, pppid, canonical_sha256, profile_pid_all, loader_observed_at,
      confidence, error_code, error_message, toJSONString(payload) AS payload_json
    FROM ${config.resultTable} FINAL PREWHERE source='rktad'
      AND source_result_id IN (${ids.map(quoteString).join(',')})`, config);
  const full = new Map(rows.map(row => [row.source_result_id, row]));
  for (const id of ids) {
    const previous = existing.get(id), row = full.get(id);
    if (!row || String(row.result_version) !== String(previous.result_version)) {
      throw new Error('Existing identity decision changed during batch hydration');
    }
    const checkedAt = previous.updated_at;
    Object.assign(previous, row);
    if (String(checkedAt) > String(previous.updated_at)) previous.updated_at = checkedAt;
  }
}

async function bridgeMd5(candidates, config) {
  const md5s = [...new Set(candidates.filter((candidate) => candidate.inputHashType === 'md5')
    .map((candidate) => candidate.inputHash))];
  if (!md5s.length) return new Map();
  const rows = await hostRows(`
    SELECT lower(hex(md5_bin)) AS input_hash,
           arrayMap(value -> lower(hex(value)), groupUniqArray(sha_bin)) AS canonical_sha256s
    FROM NETNEW.md5_to_sha256
    WHERE md5_bin IN (${md5s.map((hash) => `unhex(${quoteString(hash)})`).join(',')})
    GROUP BY md5_bin`, config);
  return new Map(rows.map((row) => {
    const values = row.canonical_sha256s.map((value) => normalizeHash('sha256', value)).filter(Boolean);
    return [row.input_hash, {
      canonicalSha256: values.length === 1 ? values[0] : null,
      error: values.length > 1 ? 'ambiguous_md5_bridge' : null,
    }];
  }));
}

async function lookupTenants(candidates, config) {
  const pixelIds = [...new Set(candidates.map((candidate) => candidate.sourcePixelId))];
  if (!pixelIds.length) return new Map();
  const rows = await hostRows(`
    SELECT source_pixel_id, source_org_id, source_whitelabel_id, source_domain,
           source_org_slug, source_whitelabel_slug
    FROM ${config.tenantTable} FINAL
    WHERE source = 'rktad'
      AND source_pixel_id IN (${pixelIds.map(quoteString).join(',')})`, config);
  return new Map(rows.map((row) => [String(row.source_pixel_id).toLowerCase(), {
    sourceOrgId: row.source_org_id,
    sourceWhitelabelId: row.source_whitelabel_id,
    sourceDomain: row.source_domain,
    sourceOrgSlug: row.source_org_slug,
    sourceWhitelabelSlug: row.source_whitelabel_slug,
  }]));
}

const PRIMARY_FIELDS = [
  'hem', 'profile_pid_all', 'email', 'business_email', 'personal_email', 'business_email_status',
  'personal_email_status', 'email_compliance_status', 'first_name', 'last_name', 'full_name',
  'linkedin_url', 'company_linkedin_url', 'job_title', 'headline', 'seniority_level', 'department',
  'phone', 'mobile_phone', 'direct_phone', 'personal_phone', 'company_name', 'company_domain',
  'company_industry', 'company_employee_count_range', 'company_size_tier', 'company_revenue_range',
  'company_city', 'company_state', 'company_country', 'company_zip_code', 'personal_city',
  'personal_state', 'personal_state_code', 'personal_country', 'personal_country_code', 'personal_zip',
  'gender', 'age_range', 'income_range', 'net_worth', 'profile_updated_at', 'updated_at',
];

const FLAT_FIELDS = [
  'profile_pid_all', 'sha256_lc_hem', 'sha1_lc_hem', 'md5_lc_hem', 'email', 'first_name', 'last_name',
  'linkedin_url', 'company_linkedin_url', 'job_title_normalized', 'headline', 'department_raw',
  'seniority_level_raw', 'gender', 'age_range', 'income_range_lc', 'net_worth', 'has_children',
  'is_homeowner', 'is_married', 'personal_address', 'personal_city', 'personal_state',
  'personal_country', 'personal_zip', 'phones', 'phones_dnc', 'direct_numbers', 'mobile_phones',
  'personal_phones', 'personal_email', 'personal_emails', 'emails', 'business_emails',
  'current_business_email', 'company_name', 'company_domain', 'company_industry',
  'company_employee_count_range', 'company_revenue_range', 'company_address', 'company_city',
  'company_state', 'company_zip_code', 'company_country',
];

export async function lookupPrimary(hashes, source, config, queryRows = hostRows) {
  if (!hashes.length || !source) return new Map();
  // Keep the UInt64 key in ClickHouse. JSON numbers can exceed JavaScript's
  // exact integer range and silently turn a valid primary-key lookup into a miss.
  const table = `${source.database_name}.${source.table_name}`;
  const rows = await queryRows(`
    SELECT ${PRIMARY_FIELDS.join(', ')}
    FROM ${table}
    WHERE ${source.hash_key_column} IN (${hashes.map(hash => `cityHash64(${quoteString(hash)})`).join(',')})
      AND ${source.hash_column} IN (${hashes.map(quoteString).join(',')})
      AND is_best_profile_for_hem = 1
    ORDER BY ${source.hash_column}, updated_at DESC
    LIMIT 1 BY ${source.hash_column}`, config);
  for (const row of rows) row._source_name = source.source_name;
  return new Map(rows.map((row) => [normalizeHash('sha256', row.hem), row]));
}

async function lookupFlat(hashes, source, config) {
  if (!hashes.length || !source) return new Map();
  const table = `${source.database_name}.${source.table_name}`;
  const rows = await hostRows(`
    SELECT ${FLAT_FIELDS.join(', ')}
    FROM ${table}
    WHERE ${source.hash_column} IN (${hashes.map(quoteString).join(',')})`, config);
  return new Map(rows.map((row) => [normalizeHash('sha256', row.sha256_lc_hem), row]));
}

async function lookupCompanies(primaryByHash, flatByHash, config) {
  const domains = new Set();
  for (const hash of new Set([...primaryByHash.keys(), ...flatByHash.keys()])) {
    const domain = String(primaryByHash.get(hash)?.company_domain || flatByHash.get(hash)?.company_domain || '')
      .trim().toLowerCase();
    if (domain) domains.add(domain);
  }
  if (!domains.size) return new Map();
  const rows = await hostRows(`
    SELECT company_domain, company_name, company_linkedin_url, company_industry,
           company_employee_count, company_employee_count_range, company_revenue_range,
           company_city, company_state, company_country, company_zip_code
    FROM MERGED.company FINAL
    WHERE company_domain IN (${[...domains].map(quoteString).join(',')})`, config);
  return new Map(rows.map((row) => [String(row.company_domain).toLowerCase(), row]));
}

export async function lookupFallback(candidates, sources, config, canonicalById = new Map(), queryRows = hostRows) {
  const matches = new Map();
  for (const source of sources) {
    // SHA-indexed fallback sources can also serve MD5 inputs after the existing
    // canonical bridge, without scanning an unindexed MD5 column.
    const lookups = candidates.map((candidate) => ({
      candidate,
      hash: candidate.inputHashType === source.hash_type ? candidate.inputHash
        : (source.hash_type === 'sha256' ? canonicalById.get(candidate.sourceResultId) : null),
    })).filter(({ hash }) => hash);
    const hashes = [...new Set(lookups.map(({ hash }) => hash))];
    if (!hashes.length) continue;
    const table = `${source.database_name}.${source.table_name}`;
    const hashExpressions = source.hash_encoding === 'binary'
      ? hashes.map((hash) => `unhex(${quoteString(hash)})`)
      : hashes.map(quoteString);
    const selectHash = source.hash_encoding === 'binary'
      ? `lower(hex(${source.hash_column}))`
      : `lower(toString(${source.hash_column}))`;
    const keyPredicate = source.hash_key_column && source.hash_key_function === 'cityHash64'
      ? ` AND ${source.hash_key_column} IN (${hashes.map((hash) => `cityHash64(${quoteString(hash)})`).join(',')})`
      : '';
    const rows = await queryRows(`
      SELECT ${selectHash} AS matched_hash, toString(${source.email_column}) AS email
      FROM ${table}
      WHERE ${source.hash_column} IN (${hashExpressions.join(',')})${keyPredicate}`, config);
    const sourceMatches = new Map();
    for (const row of rows) {
      const email = normalizeEmail(row.email);
      const derived = email && deriveEmailHashes(email)[`${source.hash_type}_lc_hem`];
      if (derived === row.matched_hash && !sourceMatches.has(row.matched_hash)) {
        sourceMatches.set(row.matched_hash, { email, source: source.source_name });
      }
    }
    for (const { candidate, hash } of lookups) {
      const match = sourceMatches.get(hash);
      if (match && !matches.has(candidate.inputHash)) matches.set(candidate.inputHash, match);
    }
  }
  return matches;
}

function chTimestamp(date = new Date()) {
  return date.toISOString().replace('T', ' ').replace('Z', '000');
}

let versionClock = 0n;
export function setResultVersionFloor(floor) {
  const value = BigInt(floor);
  if (value > versionClock) versionClock = value;
}
function nextVersion() {
  const wall = BigInt(Date.now()) * 1000n;
  versionClock = wall > versionClock ? wall : versionClock + 1n;
  return String(versionClock);
}

export function shouldSkip(existing, options, config) {
  if (!existing || options.refresh) return false;
  if (existing.status === 'success') return true;
  // These are fixed, independently imported reference datasets. A lookup that
  // missed against this exact verified revision cannot improve overnight.
  // A new import revision (or explicit refresh) must immediately retry it.
  if (config.changeFeedEnabled && config.referenceRevision && existing.status === 'not_found') {
    return existing.reference_revision === config.referenceRevision;
  }
  const updated = Date.parse(`${String(existing.updated_at).replace(' ', 'T')}Z`);
  return Number.isFinite(updated) && Date.now() - updated < config.notFoundRetryHours * 3600_000;
}

export function resultRow(candidate, canonicalSha256, primary, flat, company, fallback, tenant, eventMetadata, resolutionError) {
  const now = new Date();
  const version = nextVersion();
  let effectivePrimary = primary;
  if (!effectivePrimary && !flat && fallback) {
    effectivePrimary = { email: fallback.email, _source_name: fallback.source };
    canonicalSha256 ||= deriveEmailHashes(fallback.email).sha256_lc_hem;
  }
  const selectedEmail = normalizeEmail(effectivePrimary?.email || flat?.email);
  const derivedSha256 = deriveEmailHashes(selectedEmail).sha256_lc_hem;
  const profilePidAll = authoritativeProfilePid(effectivePrimary, flat);
  if (!resolutionError && canonicalSha256 && derivedSha256 && canonicalSha256 !== derivedSha256) {
    resolutionError = 'hash_email_mismatch';
  }
  const success = !resolutionError && Boolean(canonicalSha256 && (effectivePrimary || flat));
  const { payload, fieldSources } = buildPayload({
    candidate,
    canonicalSha256,
    primary: resolutionError ? null : effectivePrimary,
    flat: resolutionError ? null : flat,
    company: resolutionError ? null : company,
    tenant,
  });
  const staticParams = makeStaticParams(candidate, tenant);
  const snapshot = effectivePrimary || flat || company ? JSON.stringify({
    primary: effectivePrimary || null,
    supplement: flat || null,
    company: company || null,
  }) : null;
  return {
    source_result_id: candidate.sourceResultId,
    source: candidate.source,
    source_pixel_id: candidate.sourcePixelId,
    pppid: candidate.pppid,
    client_ip: eventMetadata?.client_ip || null,
    user_agent: eventMetadata?.user_agent || null,
    page_url: eventMetadata?.page_url || null,
    page_host: eventMetadata?.page_host || null,
    loader_observed_at: eventMetadata?.loader_observed_at || null,
    input_hash_type: candidate.inputHashType,
    input_hash: candidate.inputHash,
    canonical_sha256: canonicalSha256 || null,
    profile_pid_all: profilePidAll,
    source_org_id: tenant?.sourceOrgId || null,
    source_whitelabel_id: tenant?.sourceWhitelabelId || null,
    source_domain: tenant?.sourceDomain || null,
    source_org_slug: tenant?.sourceOrgSlug || null,
    source_whitelabel_slug: tenant?.sourceWhitelabelSlug || null,
    static_params: staticParams,
    custom_params: candidate.customParams,
    status: resolutionError ? 'error' : (success ? 'success' : 'not_found'),
    error_code: resolutionError || null,
    error_message: resolutionError === 'ambiguous_md5_bridge'
      ? 'The MD5 bridge returned more than one canonical SHA-256 value.'
      : (resolutionError === 'hash_email_mismatch'
        ? 'The selected email does not hash to the canonical SHA-256 value.'
        : null),
    confidence: null,
    observed_at: candidate.observedAt,
    completed_at: chTimestamp(now),
    updated_at: chTimestamp(now),
    emitted_at: publicationTime(version),
    result_version: version,
    payload,
    raw_payload: null,
    source_snapshot: snapshot,
    field_sources: fieldSources,
  };
}

async function insertRows(rows, config) {
  if (!rows.length) return;
  const input = `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
  // The host's default profile enables async inserts. Force this correctness-
  // critical result write to acknowledge only after the part is durable.
  await hostQuery(`INSERT INTO ${config.resultTable} SETTINGS async_insert = 0 FORMAT JSONEachRow`, config, input);
}

export async function persistResolvedRows(rows, existing, config, options, stats, query = hostQuery) {
  if (config.changeFeedEnabled) {
    const changed = changedResults(rows, existing);
    stats.unchanged = (stats.unchanged || 0) + rows.length - changed.length;
    if (!options.dryRun) {
      if (!config.feedPublisher) throw new Error('Change-feed publisher is not initialized');
      await config.feedPublisher.publish(changed);
      const checked = rows.map(row => {
        const version = nextVersion();
        return { source: row.source, source_result_id: row.source_result_id,
          checked_at: publicationTime(version), reference_revision: config.referenceRevision, version };
      });
      await query('INSERT INTO pixel.identity_resolution_checks_v1 SETTINGS async_insert=0 FORMAT JSONEachRow',
        config, checked.map(row => JSON.stringify(row)).join('\n') + '\n');
    }
    // A suppressed unchanged row is acknowledged by its existing durable result.
    stats.skipped += rows.length - changed.length;
    stats.inserted += options.dryRun ? 0 : changed.length;
  } else {
    if (!options.dryRun) await insertRows(rows, config);
    stats.inserted += options.dryRun ? 0 : rows.length;
  }
}

async function processBatch(batch, registry, config, options, stats) {
  const existing = await getExisting(batch, config);
  const candidates = batch.filter((candidate) => !shouldSkip(existing.get(candidate.sourceResultId), options, config));
  stats.skipped += batch.length - candidates.length;
  if (!candidates.length) return;
  // Cached results need no payload comparison, and a new ID has no prior
  // decision to compare. Avoid wide scattered reads for both common cases.
  await hydrateExistingDecisions(candidates, existing, config);

  const bridge = await bridgeMd5(candidates, config);
  const canonicalById = new Map(candidates.map((candidate) => [
    candidate.sourceResultId,
    candidate.inputHashType === 'sha256'
      ? candidate.inputHash
      : bridge.get(candidate.inputHash)?.canonicalSha256 || null,
  ]));
  const errorById = new Map(candidates.map((candidate) => [
    candidate.sourceResultId,
    candidate.inputHashType === 'md5' ? bridge.get(candidate.inputHash)?.error || null : null,
  ]));
  const canonicalHashes = [...new Set([...canonicalById.values()].filter(Boolean))];
  const primarySource = registry.find((source) => source.source_role === 'primary');
  const supplementSource = registry.find((source) => source.source_role === 'supplement');
  const [primaryByHash, flatByHash, tenants, eventMetadata] = await Promise.all([
    lookupPrimary(canonicalHashes, primarySource, config),
    lookupFlat(canonicalHashes, supplementSource, config),
    lookupTenants(candidates, config),
    lookupEventMetadata(candidates, config),
  ]);
  const companies = await lookupCompanies(primaryByHash, flatByHash, config);
  const unresolved = candidates.filter((candidate) => {
    const canonical = canonicalById.get(candidate.sourceResultId);
    return !canonical || (!primaryByHash.has(canonical) && !flatByHash.has(canonical));
  });
  const fallback = await lookupFallback(unresolved,
    registry.filter((source) => source.source_role === 'fallback'), config, canonicalById);

  const rows = candidates.map((candidate) => {
    const canonical = canonicalById.get(candidate.sourceResultId);
    const primary = canonical ? primaryByHash.get(canonical) : null;
    const flat = canonical ? flatByHash.get(canonical) : null;
    const domain = String(primary?.company_domain || flat?.company_domain || '').trim().toLowerCase();
    return resultRow(candidate, canonical, primary, flat, companies.get(domain), fallback.get(candidate.inputHash),
      tenants.get(candidate.sourcePixelId), eventMetadata.get(candidateCorrelationKey(candidate)),
      errorById.get(candidate.sourceResultId));
  });
  stats.success += rows.filter((row) => row.status === 'success').length;
  stats.notFound += rows.filter((row) => row.status === 'not_found').length;
  stats.errors += rows.filter((row) => row.status === 'error').length;
  await persistResolvedRows(rows, existing, config, options, stats);
  stats.processed += rows.length;
}

export async function resolveWindow(options, config, registry, { rows = sourceRows, processBatch: handleBatch = processBatch, progress = async () => {} } = {}) {
  const stats = {
    seen: 0, invalid: 0, skipped: 0, processed: 0, inserted: 0, success: 0, notFound: 0, errors: 0,
  };
  let batch = [];
  for await (const raw of rows(candidateSql(options), config)) {
    stats.seen += 1;
    const candidate = candidateFromRow(raw);
    if (!candidate) {
      stats.invalid += 1;
      continue;
    }
    batch.push(candidate);
    if (batch.length >= config.batchSize) {
      await handleBatch(batch, registry, config, options, stats);
      batch = [];
      await progress(stats);
      if (stats.seen % (config.batchSize * 10) === 0) process.stderr.write(`identity enrichment progress: ${JSON.stringify(stats)}\n`);
    }
  }
  await handleBatch(batch, registry, config, options, stats);
  return stats;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArguments(argv);
  if (options.help) return printHelp();
  const config = readConfig(env);
  if (!config.sourcePassword) throw new Error('missing source ClickHouse password');
  const health = { version: 1, pid: process.pid, mode: options.backfill ? 'backfill' : options.checkpoint ? 'checkpoint' : 'manual', started_at: new Date().toISOString() };
  let lastHealth = 0, healthWriteFailed = false;
  const publish = async (values = {}, force = false) => {
    Object.assign(health, values);
    if (!config.healthFile || (!force && Date.now() - lastHealth < 10000)) return;
    health.at = new Date().toISOString();
    try {
      await atomicState(config.healthFile, health); healthWriteFailed = false;
    } catch {
      // Health reporting is optional; only the actual checkpoint is allowed
      // to stop progress publication. An unhealthy monitor must not pause work.
      if (!healthWriteFailed) process.stderr.write('identity health state unavailable; resolution continues and checkpoint remains authoritative\n');
      healthWriteFailed = true;
    }
    lastHealth = Date.now();
  };
  try {
    await publish({ status: 'running' }, true);
    await hostQuery(`SELECT 1 FROM ${config.resultTable} LIMIT 0`, config);
    await hostQuery(`SELECT 1 FROM ${config.tenantTable} LIMIT 0`, config);
    if (config.changeFeedEnabled && !options.dryRun) {
      config.feedPublisher = createFeedPublisher({ directory: config.changeFeedDirectory,
        resultTable: config.resultTable, query: (query, input = '') => hostQuery(query, config, input) });
      setResultVersionFloor(await config.feedPublisher.initialize());
    }
    const registry = await loadRegistry(config);
    await validateRegistryMetadata(registry, config);
    if (!registry.some((source) => source.source_role === 'primary')) throw new Error('no enabled primary identity source');
    config.referenceRevision = resolutionRevision(config.referenceRevision, registry);
    const runRange = async (range = {}) => {
      await publish({ ...range, stats: null }, true);
      const stats = await resolveWindow({ ...options, ...range }, config, registry, { progress: stats => publish({ stats }) });
      process.stdout.write(`identity enrichment complete: ${JSON.stringify(stats)}\n`);
      await publish({ stats }, true);
      return stats;
    };
    if (options.checkpoint) {
      const result = await runCheckpointed({ file: options.checkpoint, sinceMinutes: options.sinceMinutes, requireExisting: true, runRange,
        onWindow: state => publish({ completed_until: state.completed_until }, true) });
      await publish({ status: result.error_results ? 'error_results' : result.caught_up ? 'ok' : 'catching_up', ...result, finished_at: new Date().toISOString() }, true);
      process.stdout.write(`identity checkpoint complete: ${JSON.stringify(result)}\n`);
      return result;
    }
    const stats = await runRange();
    await publish({ status: stats.errors || stats.invalid ? 'error_results' : 'ok', finished_at: new Date().toISOString() }, true);
    return stats;
  } catch (error) {
    await publish({ status: 'failed', finished_at: new Date().toISOString() }, true).catch(() => {});
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
