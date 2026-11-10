import { createHash } from 'node:crypto';

const HASH_PATTERNS = {
  md5: /^[0-9a-f]{32}$/,
  sha256: /^[0-9a-f]{64}$/,
};

const PROFILE_PID_PATTERN = /^[0-9a-f]{32}$/;

export function normalizeHash(type, value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return HASH_PATTERNS[type]?.test(normalized) ? normalized : null;
}

export function normalizeEmail(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized && normalized.includes('@') ? normalized : null;
}

export function normalizeProfilePid(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return PROFILE_PID_PATTERN.test(normalized) ? normalized : null;
}

export function authoritativeProfilePid(primary, flat) {
  const primaryPid = normalizeProfilePid(primary?.profile_pid_all);
  const flatPid = normalizeProfilePid(flat?.profile_pid_all);
  if (primaryPid && flatPid && primaryPid !== flatPid) return null;
  return primaryPid || flatPid;
}

export function sourceResultId({ source, sourcePixelId, pppid, inputHashType, inputHash }) {
  return createHash('sha256').update([
    source,
    sourcePixelId,
    pppid,
    inputHashType,
    inputHash,
  ].join('\0')).digest('hex');
}

export function parseNullableList(value, { dedupe = true } = {}) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const values = text.split(',').map((part) => part.trim()).filter(Boolean);
  if (!dedupe) return values;
  return [...new Set(values)];
}

export function parseExplicitBoolean(value) {
  if (value === true || value === 1) return true;
  if (value === false) return false;
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim().toLowerCase();
  if (['true', 'yes', 'y', '1'].includes(normalized)) return true;
  if (['false', 'no', 'n'].includes(normalized)) return false;
  return null;
}

export function alignedPhonesAndDnc(phonesValue, dncValue) {
  const phones = parseNullableList(phonesValue);
  if (phones === null) return { phones: null, phonesDnc: null };

  const dncText = dncValue === null || dncValue === undefined ? '' : String(dncValue);
  const rawDnc = dncText.trim() ? dncText.split(',').map((part) => part.trim()) : null;
  const byOriginalPhone = new Map();
  const originalPhones = parseNullableList(phonesValue, { dedupe: false }) || [];
  originalPhones.forEach((phone, index) => {
    if (!byOriginalPhone.has(phone)) {
      byOriginalPhone.set(phone, rawDnc && index < rawDnc.length
        ? parseExplicitBoolean(rawDnc[index])
        : null);
    }
  });
  return { phones, phonesDnc: phones.map((phone) => byOriginalPhone.get(phone) ?? null) };
}

function firstNonNull(...values) {
  return values.find((value) => value !== null && value !== undefined && value !== '') ?? null;
}

function setIfKnown(target, key, value) {
  if (value !== null && value !== undefined && value !== '') target[key] = value;
}

function normalizedString(value) {
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim();
  return normalized || null;
}

function positiveOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function hashEmail(algorithm, email) {
  return createHash(algorithm).update(email).digest('hex');
}

export function deriveEmailHashes(emailValue) {
  const email = normalizeEmail(emailValue);
  if (!email) return {};
  const upper = email.toUpperCase();
  return {
    sha256_lc_hem: hashEmail('sha256', email),
    sha256_uc_hem: hashEmail('sha256', upper),
    sha1_lc_hem: hashEmail('sha1', email),
    sha1_uc_hem: hashEmail('sha1', upper),
    md5_lc_hem: hashEmail('md5', email),
    md5_uc_hem: hashEmail('md5', upper),
  };
}

function uniqueKnown(values) {
  const known = values.flatMap((value) => Array.isArray(value) ? value : [value])
    .map(normalizeEmail).filter(Boolean);
  return known.length ? [...new Set(known)] : null;
}

export function makeStaticParams(candidate, tenant = {}) {
  const custom = candidate.customParams && typeof candidate.customParams === 'object'
    && !Array.isArray(candidate.customParams) ? candidate.customParams : {};
  const result = { pid: candidate.sourcePixelId, intid: candidate.pppid, custom };
  setIfKnown(result, 'org', tenant.sourceOrgId);
  setIfKnown(result, 'wl', tenant.sourceWhitelabelId);
  setIfKnown(result, 'domain', tenant.sourceDomain);
  setIfKnown(result, 'org_slug', tenant.sourceOrgSlug);
  setIfKnown(result, 'wl_slug', tenant.sourceWhitelabelSlug);
  setIfKnown(result, 'lp_timezone', custom.lp_timezone);
  setIfKnown(result, 'lp_language', custom.lp_language);
  return result;
}

export function buildPayload({ candidate, canonicalSha256, primary, flat, company, tenant = {} }) {
  if (!primary && !flat) {
    return {
      payload: {
        resolved: false,
        event_data: { static_params: makeStaticParams(candidate, tenant) },
      },
      fieldSources: {},
    };
  }

  const payload = { resolved: true };
  const fieldSources = {};
  const primaryName = primary ? (primary._source_name || 'elixir_profile_serving_current') : null;
  const flatName = flat ? 'Production_Tables.elixir_flat' : null;
  const companyName = company ? 'MERGED.company' : null;

  const email = normalizeEmail(firstNonNull(primary?.email, flat?.email));
  Object.assign(payload, deriveEmailHashes(email));
  if (canonicalSha256) payload.sha256_lc_hem = canonicalSha256;
  setIfKnown(payload, 'email', email);

  const flatEmails = parseNullableList(flat?.emails)?.map(normalizeEmail).filter(Boolean) ?? [];
  const flatPersonal = parseNullableList(flat?.personal_emails)?.map(normalizeEmail).filter(Boolean) ?? [];
  const flatBusiness = parseNullableList(flat?.business_emails)?.map(normalizeEmail).filter(Boolean) ?? [];
  const emails = uniqueKnown([email, primary?.business_email, primary?.personal_email, flatEmails]);
  const personalEmails = uniqueKnown([primary?.personal_email, flat?.personal_email, flatPersonal]);
  const businessEmails = uniqueKnown([primary?.business_email, flat?.current_business_email, flatBusiness]);
  setIfKnown(payload, 'emails', emails);
  setIfKnown(payload, 'personal_emails', personalEmails);
  setIfKnown(payload, 'business_emails', businessEmails);

  const businessEmail = normalizeEmail(primary?.business_email);
  const personalEmail = normalizeEmail(primary?.personal_email);
  const selectedEmailStatus = email && businessEmail === email
    ? primary?.business_email_status
    : (email && personalEmail === email ? primary?.personal_email_status : null);

  const scalarFields = [
    ['personal_email_status', primary?.personal_email_status],
    ['business_email_status', primary?.business_email_status],
    ['email_validation_status', selectedEmailStatus],
    ['first_name', firstNonNull(primary?.first_name, flat?.first_name)],
    ['last_name', firstNonNull(primary?.last_name, flat?.last_name)],
    ['full_name', primary?.full_name],
    ['personal_address', flat?.personal_address],
    ['personal_city', firstNonNull(primary?.personal_city, flat?.personal_city)],
    ['personal_state', firstNonNull(primary?.personal_state, flat?.personal_state)],
    ['personal_state_code', primary?.personal_state_code],
    ['personal_country', firstNonNull(primary?.personal_country, flat?.personal_country)],
    ['personal_country_alpha2', primary?.personal_country_code],
    ['personal_zip', firstNonNull(primary?.personal_zip, flat?.personal_zip)],
    ['age_range', firstNonNull(primary?.age_range, flat?.age_range)],
    ['gender', firstNonNull(primary?.gender, flat?.gender)],
    ['income_range', firstNonNull(primary?.income_range, flat?.income_range_lc)],
    ['net_worth', firstNonNull(primary?.net_worth, flat?.net_worth)],
    ['job_title', firstNonNull(primary?.job_title, flat?.job_title_normalized)],
    ['job_title_normalized', firstNonNull(flat?.job_title_normalized, primary?.job_title)],
    ['headline', firstNonNull(primary?.headline, flat?.headline)],
    ['seniority_level', primary?.seniority_level],
    ['seniority_level_raw', flat?.seniority_level_raw],
    ['department', primary?.department],
    ['department_raw', flat?.department_raw],
    ['linkedin_url', firstNonNull(primary?.linkedin_url, flat?.linkedin_url)],
    ['company_name', firstNonNull(primary?.company_name, flat?.company_name, company?.company_name)],
    ['company_domain', firstNonNull(primary?.company_domain, flat?.company_domain, company?.company_domain)],
    ['company_industry', firstNonNull(primary?.company_industry, flat?.company_industry, company?.company_industry)],
    ['company_employee_count_range', firstNonNull(primary?.company_employee_count_range, flat?.company_employee_count_range, company?.company_employee_count_range)],
    ['company_size', primary?.company_size_tier],
    ['company_revenue_range', firstNonNull(primary?.company_revenue_range, flat?.company_revenue_range, company?.company_revenue_range)],
    ['company_address', flat?.company_address],
    ['company_city', firstNonNull(primary?.company_city, flat?.company_city, company?.company_city)],
    ['company_state', firstNonNull(primary?.company_state, flat?.company_state, company?.company_state)],
    ['company_country', firstNonNull(primary?.company_country, flat?.company_country, company?.company_country)],
    ['company_zip_code', firstNonNull(primary?.company_zip_code, flat?.company_zip_code, company?.company_zip_code)],
    ['company_linkedin_url', firstNonNull(primary?.company_linkedin_url, flat?.company_linkedin_url, company?.company_linkedin_url)],
    ['last_updated', firstNonNull(primary?.profile_updated_at, primary?.updated_at)],
  ];
  for (const [key, value] of scalarFields) setIfKnown(payload, key, normalizedString(value));

  const employeeCount = positiveOrNull(company?.company_employee_count);
  setIfKnown(payload, 'company_employee_count', employeeCount);

  const flatPhoneData = alignedPhonesAndDnc(flat?.phones, flat?.phones_dnc);
  const phones = flatPhoneData.phones ?? [primary?.phone].filter(Boolean);
  const phonesDnc = flatPhoneData.phonesDnc ?? (phones.length ? phones.map(() => null) : null);
  setIfKnown(payload, 'phones', phones.length ? phones : null);
  setIfKnown(payload, 'phones_dnc', phonesDnc);
  const personalPhones = parseNullableList(flat?.personal_phones)
    ?? (primary?.personal_phone ? [primary.personal_phone] : null);
  const directNumbers = parseNullableList(flat?.direct_numbers)
    ?? (primary?.direct_phone ? [primary.direct_phone] : null);
  const mobilePhones = parseNullableList(flat?.mobile_phones)
    ?? (primary?.mobile_phone ? [primary.mobile_phone] : null);
  setIfKnown(payload, 'personal_phones', personalPhones);
  setIfKnown(payload, 'direct_numbers', directNumbers);
  setIfKnown(payload, 'mobile_phones', mobilePhones);
  setIfKnown(payload, 'primary_phone', normalizedString(firstNonNull(primary?.phone, phones[0])));

  const booleanFields = [
    ['has_children', flat?.has_children],
    ['is_homeowner', flat?.is_homeowner],
    ['is_married', flat?.is_married],
  ];
  for (const [key, value] of booleanFields) {
    const parsed = parseExplicitBoolean(value);
    if (parsed !== null) payload[key] = parsed;
  }

  payload.event_data = { static_params: makeStaticParams(candidate, tenant) };

  const provenance = [
    ['email', [[primary?.email, primaryName], [flat?.email, flatName]]],
    ['first_name', [[primary?.first_name, primaryName], [flat?.first_name, flatName]]],
    ['last_name', [[primary?.last_name, primaryName], [flat?.last_name, flatName]]],
    ['full_name', [[primary?.full_name, primaryName]]],
    ['job_title', [[primary?.job_title, primaryName], [flat?.job_title_normalized, flatName]]],
    ['headline', [[primary?.headline, primaryName], [flat?.headline, flatName]]],
    ['seniority_level', [[primary?.seniority_level, primaryName]]],
    ['department', [[primary?.department, primaryName]]],
    ['linkedin_url', [[primary?.linkedin_url, primaryName], [flat?.linkedin_url, flatName]]],
    ['company_name', [[primary?.company_name, primaryName], [flat?.company_name, flatName], [company?.company_name, companyName]]],
    ['company_domain', [[primary?.company_domain, primaryName], [flat?.company_domain, flatName], [company?.company_domain, companyName]]],
  ];
  for (const [field, candidates] of provenance) {
    if (!(field in payload)) continue;
    const selected = candidates.find(([value, name]) => normalizedString(value) !== null && name);
    if (selected) fieldSources[field] = selected[1];
  }
  if (flatName) {
    for (const field of ['emails', 'phones', 'phones_dnc', 'personal_address', 'company_address']) {
      if (field in payload) fieldSources[field] = flatName;
    }
  }
  if (companyName && employeeCount !== null) fieldSources.company_employee_count = companyName;
  return { payload, fieldSources };
}

export function stripUnknowns(value) {
  if (Array.isArray(value)) return value.map(stripUnknowns);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([, child]) => child !== null && child !== undefined && child !== '')
    .map(([key, child]) => [key, stripUnknowns(child)]));
}
