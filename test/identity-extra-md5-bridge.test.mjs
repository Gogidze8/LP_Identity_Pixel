import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeMd5, readConfig } from '../src/identity-enrich.mjs';
const md5 = 'a'.repeat(32), sha = 'b'.repeat(64), other = 'c'.repeat(64);
const candidates = [{ inputHashType: 'md5', inputHash: md5 }];
test('additional MD5 bridge is explicitly opt-in and its table identifier is validated', () => {
  assert.equal(readConfig({}).extraMd5BridgeTable, '');
  assert.equal(readConfig({ IDENTITY_EXTRA_MD5_BRIDGE_TABLE: 'pixel.identity_verified_md5_lookup_v1' }).extraMd5BridgeTable, 'pixel.identity_verified_md5_lookup_v1');
  assert.throws(() => readConfig({ IDENTITY_EXTRA_MD5_BRIDGE_TABLE: 'pixel.lookup; DROP TABLE x' }), /invalid/);
});
test('MD5 bridge merges indexed old and verified sources before choosing canonical SHA', async () => {
  let sql;
  const result = await bridgeMd5(candidates, { extraMd5BridgeTable: 'pixel.identity_verified_md5_lookup_v1' }, async q => {
    sql = q; return [{ input_hash: md5, canonical_sha256s: [sha] }];
  });
  assert.match(sql, /UNION ALL SELECT md5_bin, sha_bin FROM pixel.identity_verified_md5_lookup_v1/);
  assert.equal((sql.match(/WHERE md5_bin IN/g) || []).length, 2);
  assert.deepEqual(result.get(md5), { canonicalSha256: sha, error: null });
});
test('conflicting canonical SHA values remain explicit errors; duplicates are harmless', async () => {
  const config = { extraMd5BridgeTable: 'pixel.identity_verified_md5_lookup_v1' };
  const ambiguous = await bridgeMd5(candidates, config, async () => [{ input_hash: md5, canonical_sha256s: [sha, other] }]);
  assert.deepEqual(ambiguous.get(md5), { canonicalSha256: null, error: 'ambiguous_md5_bridge' });
  const duplicate = await bridgeMd5(candidates, config, async () => [{ input_hash: md5, canonical_sha256s: [sha, sha] }]);
  assert.deepEqual(duplicate.get(md5), { canonicalSha256: sha, error: null });
});
test('SHA-only batches do not query the MD5 bridge', async () => {
  const result = await bridgeMd5([{ inputHashType: 'sha256', inputHash: sha }], {}, async () => { throw new Error('unexpected query'); });
  assert.equal(result.size, 0);
});
test('original bridge works unchanged without an optional source', async () => {
  let sql;
  await bridgeMd5(candidates, {}, async q => { sql = q; return []; });
  assert.match(sql, /NETNEW.md5_to_sha256/);
  assert.doesNotMatch(sql, /UNION ALL/);
});
