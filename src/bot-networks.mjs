// Networks whose traffic on the identity paths was shown to be automation, reviewed
// 2026-12-09 from 7-28 days of capture data. Each entry is behaviour evidence, not a
// guess from country, ISP or volume alone. Matching requests get 403 before the body is
// read; the audit record names the label, never the IP. Review before adding: cloud and
// residential addresses get reassigned, and a range is only listed when every observed
// address in it behaved the same way.
import { BlockList, isIP } from 'node:net';

export const BLOCKED_NETWORKS = Object.freeze([
  { label: 'cn-scanner-farm', // 80 IPs, 201k loads/28d, 182 sites, 24/7, no client hints, 0 identity posts
    cidrs: ['222.141.5.0/24'] },
  { label: 'sg-scanner-farm', // ~100 identical IPs per /24, 130-227 sites each, round the clock
    cidrs: [
      '43.172.194.0/24', '43.172.195.0/24', '43.172.196.0/24', '43.172.197.0/24',
      '43.172.198.0/24', '43.173.173.0/24', '43.173.174.0/24', '43.173.175.0/24',
      '43.173.176.0/24', '43.173.177.0/24', '43.173.178.0/24', '43.173.179.0/24',
      '43.173.180.0/24', '43.173.181.0/24', '43.173.182.0/24', '161.120.171.0/24',
      '161.120.172.0/24', '161.120.174.0/24', '161.120.175.0/24', '161.120.177.0/24',
      '161.120.178.0/24', '161.120.179.0/24', '161.120.180.0/24', '161.120.181.0/24',
      '161.120.182.0/24', '161.120.183.0/24', '161.120.184.0/24', '161.120.185.0/24',
      '161.120.186.0/24', '161.120.187.0/24', '161.120.188.0/24',
    ] },
  { label: 'meta-crawler', // Meta servers, 68-100 sites per /48, Firefox 59/Chrome 74 agents, 0 identity posts
    cidrs: ['2a03:2880:f800::/40'] },
  { label: 'iqor-monitor', // one Linux Chrome agent each, iqor.com once a minute, 168 of 168 hours; no other use of these IPs
    cidrs: ['199.127.146.19/32', '199.127.148.131/32', '4.37.54.204/32', '135.84.185.217/32', '50.31.223.18/32'] },
  { label: 'spacewell-burst', // ~900 loads/hour each, one Chrome 114 agent, no client hints
    cidrs: ['216.198.18.16/32', '216.198.18.147/32', '216.198.18.183/32'] },
  { label: 'cn-scanner-farm-2', // v5: 200 IPs, one Chrome 133 build, no hints/Sec-Fetch, ~20 sites, 150/168 hours; 30 days: 11,312 loads, 0 posts, 0 identities
    cidrs: ['202.46.61.0/24', '202.46.62.0/24'] },
  { label: 'hintless-multisite-chrome', // desktop "Chrome" that never sends client hints (real Chrome always does), >=30 loads, >=10 different sites in 7 days
    cidrs: [
      '3.219.78.151/32', '3.231.237.226/32', '34.9.68.172/32',
      '34.10.239.243/32', '34.27.211.173/32', '34.27.225.155/32',
      '34.30.190.3/32', '34.41.11.186/32', '34.59.252.78/32',
      '34.61.250.66/32', '34.68.144.43/32', '34.70.92.31/32',
      '34.71.210.10/32', '34.123.2.157/32', '34.123.170.104/32',
      '34.134.147.26/32', '34.135.21.42/32', '34.170.62.41/32',
      '34.172.231.216/32', '34.174.18.144/32', '34.174.197.155/32',
      '35.188.181.143/32', '35.223.93.134/32', '35.225.160.130/32',
      '35.226.154.235/32', '35.253.67.164/32', '100.24.129.5/32',
      '136.64.85.154/32', '136.65.232.232/32', '136.71.30.226/32',
      '136.112.50.228/32', '136.116.116.163/32', '205.169.39.0/32',
      '205.169.39.1/32', '205.169.39.2/32', '205.169.39.3/32',
      '205.169.39.4/32', '205.169.39.5/32', '205.169.39.6/32',
      '205.169.39.7/32', '205.169.39.8/32', '205.169.39.11/32',
      '205.169.39.12/32', '205.169.39.13/32', '205.169.39.14/32',
      '205.169.39.16/32', '205.169.39.17/32', '205.169.39.18/32',
      '205.169.39.19/32', '205.169.39.20/32', '205.169.39.21/32',
      '205.169.39.22/32', '205.169.39.23/32', '205.169.39.24/32',
      '205.169.39.25/32', '205.169.39.26/32', '205.169.39.29/32',
      '205.169.39.30/32', '205.169.39.32/32', '205.169.39.35/32',
      '205.169.39.37/32', '205.169.39.38/32', '205.169.39.42/32',
      '205.169.39.43/32', '205.169.39.44/32', '205.169.39.45/32',
      '205.169.39.46/32', '205.169.39.47/32', '205.169.39.48/32',
      '205.169.39.49/32', '205.169.39.50/32', '205.169.39.51/32',
      '205.169.39.52/32', '205.169.39.53/32', '205.169.39.54/32',
      '205.169.39.56/32', '205.169.39.58/32', '216.244.91.82/32',
    ] },
]);

const lists = BLOCKED_NETWORKS.map(({ label, cidrs }) => {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const [address, prefix] = cidr.split('/');
    const type = isIP(address) === 6 ? 'ipv6' : isIP(address) === 4 ? 'ipv4' : null;
    if (!type || !/^\d+$/.test(prefix)) throw new Error('Invalid blocked network');
    list.addSubnet(address, Number(prefix), type);
  }
  return { label, list };
});

export function blockedNetwork(ip) {
  const address = typeof ip === 'string' ? ip.trim() : '';
  const version = isIP(address);
  if (!version) return null;
  const type = version === 6 ? 'ipv6' : 'ipv4';
  for (const { label, list } of lists) if (list.check(address, type)) return label;
  return null;
}

// Request shapes that no real browser sends for the pixel script, reviewed 2026-12-10 over
// all retained capture data (Nov 10 - Dec 10). Applied to GET /sync/resolve only: the rule
// judges the request, not the address, so a real browser behind the same IP still passes.
// A missing header alone is never enough; each rule is a combination with zero or near-zero
// identity yield. Values are compared as capture receives them (Caddy passes them unchanged).
export const HEADER_RULES = Object.freeze([
  { label: 'script-scraper',
    // Chrome-family UA fetching the script with a page-navigation Accept and no Sec-Fetch-Site
    // (Chrome >= 76 always sends it over HTTPS). 30 days: 451k loads, 197k IPs, 284,936 IP+UA
    // pairs that only ever sent this shape, 2 of them ever identified; 0.07% ever posted.
    test: h => chromeMajor(h.userAgent) >= 80 && !/iPhone|iPad/.test(h.userAgent)
      && h.secFetchSite === null && h.accept.startsWith('text/html') },
  { label: 'renderer-139',
    // One exact Chrome build with no client hints, no Sec-Fetch and never a Referer (GCP and
    // others). 30 days: 3,133 loads, 685 IPs, 0 identities.
    test: h => / Chrome\/139\.0\.7258\.139 /.test(h.userAgent) && !h.secChUa && h.secFetchSite === null && !h.referer },
]);

function chromeMajor(userAgent) {
  const match = /Chrome\/(\d+)/.exec(userAgent);
  return match ? Number(match[1]) : 0;
}

// secFetchSite: null when the header is absent (an empty value still counts as sent).
export function headerShape({ userAgent, accept, secFetchSite = null, secChUa, referer } = {}) {
  const text = value => (typeof value === 'string' ? value : '');
  const h = { userAgent: text(userAgent), accept: text(accept), secChUa: text(secChUa), referer: text(referer),
    secFetchSite: typeof secFetchSite === 'string' ? secFetchSite : null };
  for (const rule of HEADER_RULES) if (rule.test(h)) return rule.label;
  return null;
}

const desktop = (platform, version) =>
  `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`;
const windows = 'Windows NT 10.0; Win64; x64';
const linux = 'X11; Linux x86_64';
const chromium148 = desktop(windows, '148.0.0.0');
const chrome123 = desktop(windows, '123.0.0.0');
const monitor = desktop(linux, '156.0.8078.47');
const lounge = new Map([
  [desktop(linux, '159.0.0.0'), '"Google Chrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"'],
  [desktop(linux, '154.0.0.0'), '"Chromium";v="154", "Google Chrome";v="154", "Not A(Brand";v="99"'],
]);

// Limit the two rotating profiles to this site and a live burst. A single
// address cannot start or perpetuate a block. Never count provider POSTs
// as separate loads. State is bounded, local to the listener and expires.
export class AutomationFilter {
  constructor(now = Date.now) {
    this.now = now;
    this.recent = new Map();
  }

  match(headers, site, ip, loader) {
    const ua = headers['user-agent'];
    const hints = headers['sec-ch-ua'];
    const language = headers['accept-language'];
    const storage = headers['sec-fetch-storage-access'];
    if (loader && headers['sec-fetch-dest'] !== 'script') return null;
    if (ua === chromium148 && hints === '"Not/A)Brand";v="99", "Chromium";v="148"'
        && language === 'en-US,en;q=0.9' && storage === 'none') return 'chromium-148';
    if (ua === chrome123 && hints === undefined && !language) return 'hintless-123';
    if (ua === monitor && (site === 'iqor.com' || site === 'www.iqor.com')
        && hints === '"Not:A-Brand";v="8", "Chromium";v="156"') return 'iqor-156';
    if ((site !== 'loungewagon.com' && site !== 'www.loungewagon.com')
        || !hints || lounge.get(ua) !== hints || storage !== 'active'
        || language !== 'en-US,en;q=0.9') return null;

    const now = this.now();
    for (const [address, at] of this.recent) {
      if (now - at < 120000) break;
      this.recent.delete(address);
    }
    if (loader && ip) {
      this.recent.delete(ip);
      this.recent.set(ip, now);
      if (this.recent.size > 4) this.recent.delete(this.recent.keys().next().value);
    }
    return this.recent.size === 4 ? 'lounge-burst' : null;
  }
}

// Sustained reload loops: one IP loading one site more than `limit` times in a rolling
// window is blocked on that site for `penaltyMs`. The busiest human-looking IP in 28
// days peaked near 620 loads of one site in an hour; the two loops ran 1,386-3,417/hour.
export class ReloadLimiter {
  constructor({ limit = 1000, windowMs = 3600000, buckets = 6, penaltyMs = 86400000, maxKeys = 200000, now = () => Date.now() } = {}) {
    Object.assign(this, { limit, buckets, penaltyMs, maxKeys, now, bucketMs: windowMs / buckets });
    this.counters = new Map(); this.penalties = new Map(); this.lastPrune = 0;
  }
  hit(ip, site = '') {
    if (!ip) return false;
    const t = this.now(), key = `${ip}|${site}`;
    if (t - this.lastPrune > this.bucketMs) this.prune(t);
    const until = this.penalties.get(key);
    if (until !== undefined) { if (until > t) return true; this.penalties.delete(key); }
    const idx = Math.floor(t / this.bucketMs);
    let state = this.counters.get(key);
    if (!state) {
      if (this.counters.size >= this.maxKeys) return false; // fail open under extreme address churn
      state = { idx, counts: new Array(this.buckets).fill(0) }; this.counters.set(key, state);
    }
    for (let i = state.idx + 1; i <= idx && i <= state.idx + this.buckets; i++) state.counts[i % this.buckets] = 0;
    state.idx = Math.max(state.idx, idx);
    state.counts[idx % this.buckets] += 1;
    if (state.counts.reduce((a, b) => a + b, 0) > this.limit) {
      this.penalties.set(key, t + this.penaltyMs); this.counters.delete(key); return true;
    }
    return false;
  }
  prune(t) {
    this.lastPrune = t; const idx = Math.floor(t / this.bucketMs);
    for (const [key, state] of this.counters) if (state.idx <= idx - this.buckets) this.counters.delete(key);
    for (const [key, until] of this.penalties) if (until <= t) this.penalties.delete(key);
  }
}
