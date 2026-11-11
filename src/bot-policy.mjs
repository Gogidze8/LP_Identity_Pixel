// Reviewed self-declared automation only. Never infer a bot from country, IP,
// browser version, missing hints, high volume, or the bare substring "bot".
export const BOT_POLICY_VERSION = 'declared-automation-20261111-v1';
export const BOT_SIGNATURES = Object.freeze([
  'AmazonSelectionExplorerBot', 'OAI-SearchBot', 'OAI-AdsBot', 'GPTBot',
  'ChatGPT-User', 'YelpBot', 'LinkedInBot', 'FackleBot', 'HeadlessChrome',
]);
export const BOT_UA_PATTERN = `(^|[^a-z0-9_-])(${BOT_SIGNATURES.map(s => s.toLowerCase()).join('|')})([^a-z0-9_-]|$)`;
const matcher = new RegExp(BOT_UA_PATTERN, 'i');
export function botSignature(userAgent = '', clientHints = '') {
  const hit = matcher.exec(typeof userAgent === 'string' ? userAgent : '');
  if (hit) return BOT_SIGNATURES.find(s => s.toLowerCase() === hit[2].toLowerCase());
  if (/(^|[^a-z0-9_-])headlesschrome([^a-z0-9_-]|$)/i.test(String(clientHints))) return 'HeadlessChrome';
  return null;
}
export function humanEventSQL(column = 'user_agent') {
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/.test(column)) throw new Error('Invalid bot policy column');
  return `NOT match(lower(${column}), '${BOT_UA_PATTERN}')`;
}
export function isIdentityPath(pathname) {
  return ['/sync/resolve', '/id', '/id/'].includes(pathname);
}
