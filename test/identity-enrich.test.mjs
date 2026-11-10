import assert from 'node:assert/strict';
import test from 'node:test';
import {
  authoritativeProfilePid,
  alignedPhonesAndDnc,
  buildPayload,
  deriveEmailHashes,
  makeStaticParams,
  normalizeEmail,
  normalizeHash,
  normalizeProfilePid,
  parseExplicitBoolean,
  parseNullableList,
  sourceResultId,
} from '../src/identity-enrich-core.mjs';

const candidate = {
  source: 'rktad',
  sourcePixelId: '5d81440d-520a-48e0-966f-ffa240bcb832',
  pppid: '581bf188-e504-4ab9-afe4-d3845485b266',
  inputHashType: 'md5',
  inputHash: 'b58996c504c5638798eb6b511e6f49af',
  customParams: { campaign: 'q1', explicit_empty: '' },
};

test('normalizes only structurally valid hashes and email values', () => {
  assert.equal(normalizeHash('md5', ' B58996C504C5638798EB6B511E6F49AF '), candidate.inputHash);
  assert.equal(normalizeHash('sha256', 'f'.repeat(64)), 'f'.repeat(64));
  assert.equal(normalizeHash('md5', 'abc'), null);
  assert.equal(normalizeHash('sha256', 'g'.repeat(64)), null);
  assert.equal(normalizeEmail(' User@Example.COM '), 'user@example.com');
  assert.equal(normalizeEmail('not-an-email'), null);
});

test('normalizes only canonical source person IDs', () => {
  assert.equal(normalizeProfilePid(' 4F196E13BAB2764587E1E7626C79A72F '), '4f196e13bab2764587e1e7626c79a72f');
  assert.equal(normalizeProfilePid('not-a-profile-id'), null);
  assert.equal(normalizeProfilePid('a'.repeat(31)), null);
});

test('person ID is accepted only when authoritative sources do not conflict', () => {
  const pid = '4f196e13bab2764587e1e7626c79a72f';
  assert.equal(authoritativeProfilePid({ profile_pid_all: pid }, null), pid);
  assert.equal(authoritativeProfilePid(null, { profile_pid_all: pid }), pid);
  assert.equal(authoritativeProfilePid({ profile_pid_all: pid }, { profile_pid_all: pid }), pid);
  assert.equal(authoritativeProfilePid(
    { profile_pid_all: pid },
    { profile_pid_all: 'a'.repeat(32) },
  ), null);
  assert.equal(authoritativeProfilePid({ profile_pid_all: 'invalid' }, null), null);
});

test('stable result ID uses immutable input and not canonical SHA', () => {
  const first = sourceResultId(candidate);
  const second = sourceResultId({ ...candidate, canonicalSha256: 'a'.repeat(64) });
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.notEqual(first, sourceResultId({ ...candidate, inputHash: 'c'.repeat(32) }));
});

test('unknown collections stay null and known collections become arrays', () => {
  assert.equal(parseNullableList(null), null);
  assert.equal(parseNullableList(''), null);
  assert.deepEqual(parseNullableList('a, b, a'), ['a', 'b']);
});

test('phone DNC values remain aligned after phone deduplication', () => {
  assert.deepEqual(alignedPhonesAndDnc('+1,+2,+1', 'y,n,n'), {
    phones: ['+1', '+2'],
    phonesDnc: [true, false],
  });
  assert.deepEqual(alignedPhonesAndDnc('+1,+2', 'y'), {
    phones: ['+1', '+2'],
    phonesDnc: [true, null],
  });
  assert.deepEqual(alignedPhonesAndDnc('+1,+2,+3', 'y,,n'), {
    phones: ['+1', '+2', '+3'],
    phonesDnc: [true, null, false],
  });
  assert.deepEqual(alignedPhonesAndDnc(null, null), { phones: null, phonesDnc: null });
});

test('boolean parser distinguishes explicit false from unknown', () => {
  assert.equal(parseExplicitBoolean('no'), false);
  assert.equal(parseExplicitBoolean('yes'), true);
  assert.equal(parseExplicitBoolean('unknown'), null);
  assert.equal(parseExplicitBoolean(null), null);
});

test('all six HEM variants are derived from the normalized email', () => {
  assert.deepEqual(deriveEmailHashes(' Test@Example.com '), {
    sha256_lc_hem: '973dfe463ec85785f5f95af5ba3906eedb2d931c24e69824a89ea65dba4e813b',
    sha256_uc_hem: 'f6a5342a23d1833e47600add92527425812bca29b19cec46824a15ce8baecb40',
    sha1_lc_hem: '567159d622ffbb50b11b0efd307be358624a26ee',
    sha1_uc_hem: '96fc1cd1f64c0ebc9821814177b1b84636be4772',
    md5_lc_hem: '55502f40dc8b7c769880b10874abc9d0',
    md5_uc_hem: '287ba4d0983ad25af3d09224e20ee505',
  });
});

test('static params preserve custom input but omit unavailable tenant fields', () => {
  assert.deepEqual(makeStaticParams(candidate), {
    pid: candidate.sourcePixelId,
    intid: candidate.pppid,
    custom: candidate.customParams,
  });
});

test('static params include only tenant fields supplied by the mapping table', () => {
  assert.deepEqual(makeStaticParams(candidate, {
    sourceOrgId: '11111111-1111-4111-8111-111111111111',
    sourceWhitelabelId: null,
    sourceDomain: 'example.com',
  }), {
    pid: candidate.sourcePixelId,
    intid: candidate.pppid,
    custom: candidate.customParams,
    org: '11111111-1111-4111-8111-111111111111',
    domain: 'example.com',
  });
});

test('payload omits unknown scalars and zeros while preserving explicit false', () => {
  const canonical = deriveEmailHashes('person@example.com').sha256_lc_hem;
  const { payload, fieldSources } = buildPayload({
    candidate,
    canonicalSha256: canonical,
    primary: {
      email: 'person@example.com',
      business_email: 'person@example.com',
      business_email_status: 'valid',
      first_name: 'Ada',
      company_employee_min: 0,
      _source_name: 'primary-test',
    },
    flat: {
      phones: '+15550000001,+15550000002',
      phones_dnc: 'n,y',
      is_homeowner: 'false',
      has_children: null,
      company_revenue_range: '$10M - $50M',
    },
    company: { company_employee_count: 0 },
  });

  assert.equal(payload.resolved, true);
  assert.equal(payload.first_name, 'Ada');
  assert.equal(payload.email_validation_status, 'valid');
  assert.equal(payload.is_homeowner, false);
  assert.equal('has_children' in payload, false);
  assert.equal('company_employee_count' in payload, false);
  assert.equal('company_total_revenue' in payload, false);
  assert.equal(payload.business_email_status, 'valid');
  assert.deepEqual(payload.phones, ['+15550000001', '+15550000002']);
  assert.deepEqual(payload.phones_dnc, [false, true]);
  assert.equal(payload.company_revenue_range, '$10M - $50M');
  assert.equal(fieldSources.email, 'primary-test');
});

test('not-found payload contains no invented identity fields', () => {
  const { payload, fieldSources } = buildPayload({
    candidate,
    canonicalSha256: null,
    primary: null,
    flat: null,
    company: null,
  });
  assert.deepEqual(payload, {
    resolved: false,
    event_data: { static_params: makeStaticParams(candidate) },
  });
  assert.deepEqual(fieldSources, {});
});
