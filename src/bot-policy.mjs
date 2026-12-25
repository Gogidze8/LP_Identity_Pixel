// Reviewed self-declared automation only. Never infer a bot from country, IP,
// browser version, missing hints, high volume, or the bare substring "bot".
// v4 adds behaviour-proven networks and the reload limit (src/bot-networks.mjs).
// v5 adds a network, two request-shape rules (src/bot-networks.mjs) and two tokens.
export const BOT_POLICY_VERSION = 'automation-20261225-v8';
export const BOT_SIGNATURES = Object.freeze([
  'AmazonSelectionExplorerBot', 'OAI-SearchBot', 'OAI-AdsBot', 'GPTBot',
  'ChatGPT-User', 'YelpBot', 'LinkedInBot', 'FackleBot', 'HeadlessChrome',
  // Reviewed 2026-12-09 from four weeks of bot-guard candidates: every token below
  // was observed in a User-Agent that declares itself a crawler, scanner or fetcher.
  'AITrainingBot', 'SEOUtilsBot', 'MegaBot', 'TrailerAppBot', 'CFRv3Bot',
  'Storebot-Google', 'ResearchCrawler', 'research-crawler', 'DFD-ScanBot',
  'Google-Safety', 'Taboolabot', 'ClinicAggregatorBot', 'BOMForge-DeepCrawler',
  'facebookexternalhit', 'KGN-BOT', 'seo-migration-crawler', 'PeopleResearchBot',
  'msl-chat-redteam', 'Applebot', 'ArnorBot', 'OkaraBot', 'KairoLogicBot',
  'MarketBrewCommandCenter', 'ID.me-PDOA-Bot', 'growth-prospect', 'proximic',
  'AIWebIndex', 'LydgenBot', 'getwowlinkbot', 'Cod3labsLeadGen', 'ExaUser',
  'UXMachineBot', 'crawlerd', 'Lightpanda', 'KakaoBot', 'StackFrontRackBot',
  'ratingfacts', 'TruthSignal', 'Safe2Call-LocalListings', 'PromoAuditBot',
  'ConareBot', 'AltTextAI-SiteHealth', 'SeekportBot', 'Wiretap Labs Domain Validator',
  'Epochal-Search', 'BlackKeyHoldings-Audit', 'SaaSRankingBot', 'SEBot-WA', 'YextBot',
  'CubDomainBot', 'DaniBot', 'SplitClubBot', 'JumpmanBot', 'TachomindBot',
  'PublicForumBot', 'InsspoBot', 'SnaglessBot', 'ScoringFactory-research-bot',
  'OutboundResearchBot', 'KoboDirectoryBot', 'landing-corpus-research',
  'botshub-directory', 'Baiduspider', 'Baiduspider-render', 'LargerioBot',
  'LeadEngineBot', 'Geminibot', 'tracking-quality-spider', 'Linkup-User',
  'RankedSoftBot', 'investshield.it/bot', 'Robot.alp', 'Spiderworld-LAB',
  'RabbitholeBot', 'PublisherRadar', 'PagePeeker', 'AEO-Observatory', 'crawler-proxy',
  'USFireRegistryBot', 'SearchForACPABot', 'UnfragileBot', 'jobinv-inventory-spike',
  'WebRover', 'ASIDesignGalleryBot', 'webtru_crawler', 'LaunchBot-Screenshot',
  'MimirMentorBot', 'SandfoxSiteRefresh', 'AgiPicksBot',
  // v3, reviewed 2026-12-09 from four weeks of identity traffic: automation whose
  // User-Agent lacks bot/crawler/spider, so the hourly review never listed it.
  // Scripts and HTTP libraries:
  'SimGym', 'AHC', 'node-fetch', 'Go-http-client', 'curl', 'python-requests', 'aiohttp',
  'undici', 'Typhoeus', 'Wappalyzer', 'VirtuousCRM', 'kiko-check', 'kiko-live-test',
  'kiko-mirror-test',
  // Page-speed and rendering test tools:
  'Chrome-Lighthouse', 'LighthouseReports', 'PTST', 'PhantomJsCloud.com',
  // Google tools that are not page visits:
  'GoogleOther', 'Google-InspectionTool', 'Google Web Preview', 'GoogleAgent-Chrome',
  // AI agents and fetchers (consistent with ChatGPT-User above):
  'Claude-User', 'Claude-Agent', 'Perplexity-User', 'Amazon-Bedrock-AgentCore-Browser',
  'MiniMaxAgent', 'FirecrawlLocal', 'OpenAI File Downloader', 'XaiImageApiFetch',
  'Cloudflare-AI-Search-External', 'DeepResearchMCP',
  // Link-preview and media fetchers:
  'SkypeUriPreview', 'Iframely', 'probe-image-size', 'Base44NativePreview', 'SPYDEX-Preview',
  'AscendWebsitePreview', 'WordPress', 'InternetArchive-NOD-thumbnailer', 'Apple/0.1',
  // Self-declared scanners, auditors, monitors and research scripts:
  'RSiteAuditor', 'LocalCommunityEvents', 'CorridomeCrawl', 'AgentReadyScan',
  'academic-research-snapshot', 'pagefetch', 'thetaste-design-service', 'AdAlmanac',
  '2ofMe-jobs', '2ofMe-companies', 'LegendLocates', 'NinjaSiteADA', 'rvo-terms-reader',
  'job-board-research-script', 'ClientsCatcherSimplar', 'FFFResearch', 'L7S-Validator-v2',
  'SoftTelRG-Research', 'Tabflows-readonly-audit', 'GridIntelResearch',
  'EstuaryGTM-JobsCheck', 'jimshosting-dabs', 'FetchCompetitorSweep',
  'SharpArchiveResearch', 'OttoclipStoreCheck', 'AudaxicOutreach', 'DomainLiveChecker',
  'EmailLinkScanner', 'TIP-portfolio-reader', 'WPMU DEV Broken Link Checker',
  'CowbellScanner', 'SaywiseCoverageResearch', 'SquirrelScan', 'ReminderMediaWebsiteAudit',
  'ReminderMediaSiteImporter', 'UrlScanList', 'landscape-engine',
  'RobloxRuntimeService-LandingPageRenderer', 'KeystoneAI-Research', 'research-readonly',
  'SU-StartupWebStudy', 'a11y-research-scan', 'v5-job-scan', 'SnowSEO',
  'ExternalAssetMonitor', 'SearchlightLinkMonitor', 'VibeVacatureRadar',
  'SafeCert-Email-Scraper', 'EPICON-Research', 'Wastenaut-RevOps-Classifier',
  'KatalysUrlChecker', 'FAIR-research', 'ContentAnalyzer', 'WaymarkIntelligenceResearchPilot',
  'StartupEventResearch', 'TulimoaCheck', 'NomansiteScanner', 'WCD-DesignerEnricher',
  'SoftThinkSiteIndex', 'public research',
  // v5, from bot-guard review candidates Dec 9-10 (self-declared research agent and bot):
  'CodeStringers-research', 'SendsitiveBot',
  // v6. Named bots, scanners, store readers, research agents and preview fetchers.
  'AwesomeFlowsBot', 'telnyx_bot', 'SolanaSitesPublicCapture',
  'Google-Ads-Conversions-Bot', 'usedby-capture', 'RelayListBot',
  'AgentDevJobsBot', 'SterlingResearch', 'store-page-reader',
  'LoadFactorResearch', 'GrxwthBot', 'LaddersLogoBot',
  'AgentBenchmarkBot', 'BrandefenseBot', 'KookiOk-Scanner',
  'SleuthBot', 'SOF-research-bot', 'KypriakosBot',
  'research.hadrian.io', 'YaritaiAI-FactCheck', 'disclaimer-scantor-snek.pocs.work',
  'personal-agent', 'site-check', 'Content Screenshots Service',
  'PlayStore-Google', 'amazon-QBusiness', 'Google-NotebookLM',
  'RootEvidence', 'LectorDeTiendas', 'bitdiscovery',
  'Trustpilot-websitescreenshotcreator', 'OASStoreFinderService', 'pageburst',
  'Google-Macaron-Detection-Automation', 'Google-Websight',
  // v8: admitted AI crawlers, listed so the resolver excludes them from people.
  'ClaudeBot', 'PerplexityBot',
]);
// Declared AI agents that capture admits (owner request, 2026-12-25). They stay in
// BOT_SIGNATURES, so humanEventSQL still keeps them out of person identification.
// Deploy the worker with a new token BEFORE capture admits it: the worker image has its
// own copy of this file, and an agent missing there could be resolved to a person.
export const AI_AGENT_SIGNATURES = Object.freeze([
  'OAI-SearchBot', 'OAI-AdsBot', 'GPTBot', 'ChatGPT-User', 'OpenAI File Downloader',
  'Claude-User', 'Claude-Agent', 'Perplexity-User', 'Geminibot', 'GoogleAgent-Chrome',
  'Amazon-Bedrock-AgentCore-Browser', 'MiniMaxAgent', 'XaiImageApiFetch', 'ExaUser',
  'Linkup-User', 'FirecrawlLocal', 'Cloudflare-AI-Search-External', 'DeepResearchMCP',
  'ClaudeBot', 'PerplexityBot', 'personal-agent', 'amazon-QBusiness', 'Google-NotebookLM',
]);
// Whole User-Agents (compared after trimming, case-insensitive) that no browser sends.
// The empty string covers a missing or blank header. Kept exact because these words
// can legitimately appear inside real browser User-Agents.
export const BOT_EXACT_USER_AGENTS = Object.freeze(['', 'noua', 'node', 'Ruby', 'Google', 'unknown']);
// The pattern is embedded in a single-quoted SQL literal and in a RegExp, so tokens
// are limited to a safe alphabet; a dot becomes [.] (no backslash in the SQL text).
for (const token of BOT_SIGNATURES) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_. /-]*[A-Za-z0-9]$/.test(token)) throw new Error('Invalid bot policy token');
}
const tokenPattern = token => token.toLowerCase().replace(/[.]/g, '[.]');
for (const exact of BOT_EXACT_USER_AGENTS.slice(1)) {
  if (!/^[A-Za-z0-9]+$/.test(exact)) throw new Error('Invalid exact bot user agent');
}
const TOKEN_PATTERN = `(^|[^a-z0-9_-])(${BOT_SIGNATURES.map(tokenPattern).join('|')})([^a-z0-9_-]|$)`;
const EXACT_PATTERN = `^[ ]*(${BOT_EXACT_USER_AGENTS.slice(1).map(s => s.toLowerCase()).join('|')})?[ ]*$`;
export const BOT_UA_PATTERN = `${EXACT_PATTERN}|${TOKEN_PATTERN}`;
const matcher = new RegExp(TOKEN_PATTERN, 'i');
for (const token of AI_AGENT_SIGNATURES) {
  if (!BOT_SIGNATURES.includes(token)) throw new Error('AI agent must stay excluded from identification');
}
const agentMatcher = new RegExp(`(^|[^a-z0-9_-])(${AI_AGENT_SIGNATURES.map(tokenPattern).join('|')})([^a-z0-9_-]|$)`, 'i');
// Self-declared and spoofable: this admits a request, it does not verify the operator.
export function isAiAgent(userAgent) {
  return typeof userAgent === 'string' && agentMatcher.test(userAgent);
}
const exactSet = new Set(BOT_EXACT_USER_AGENTS.map(s => s.toLowerCase()));
export function botSignature(userAgent = '', clientHints = '') {
  const ua = typeof userAgent === 'string' ? userAgent : '';
  const whole = ua.replace(/^ +| +$/g, '').toLowerCase();
  if (exactSet.has(whole)) return whole ? BOT_EXACT_USER_AGENTS.find(s => s.toLowerCase() === whole) : 'EmptyUserAgent';
  const hit = matcher.exec(ua);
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
