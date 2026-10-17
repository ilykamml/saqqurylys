import { createPlaywrightBrowserBridge, DEFAULT_HTTP_LIMITS, documentByteLimit, SafeHttpClient } from '../../../packages/connectors/src/index.js';
import { GOOGLE_SEARCH_PAGE_HOSTS } from '../../../packages/connectors/src/adapters/google-search.js';
import type { ConnectorContext, SourceTarget } from '../../../packages/connectors/src/types.js';
import type { Source } from '../../../packages/domain/src/index.js';
import { sourceCredentials } from './targets.js';
import { searchNativeWebUrls } from './native-web-search.js';
import { loadTargetWebPresence } from '../../../packages/db/src/web-presence.js';
import { runEvePageReview } from '../../analysis/src/page-review-eve.js';

const httpClient = new SafeHttpClient();

export function createConnectorContext(source: Source, signal?: AbortSignal): ConnectorContext {
  const browser = source.config.browser && typeof source.config.browser === 'object' && !Array.isArray(source.config.browser) ? source.config.browser : undefined;
  const browserSettings = browser ? Object.fromEntries(Object.entries(browser)) : undefined;
  const pageHosts = Array.isArray(source.config.domains) ? source.config.domains.filter((value): value is string => typeof value === 'string') : [];
  const ads = ['meta-ads', 'google-ads'].includes(source.adapterId);
  const renderedPage = (source.adapterId === 'developer-page' || source.adapterId.startsWith('developer-')) && source.config.renderJavaScript === true && pageHosts.length > 0;
  const googleSearch = ['public-web-search', 'project-documents'].includes(source.adapterId);
  return {
    http: { request: (url, options = {}) => httpClient.request(url, { ...options, documentMaxBytes: documentByteLimit(options.documentMaxBytes), limits: { ...options.limits,
      minIntervalMs: Math.max(source.schedule.minDelayMs, options.limits?.minIntervalMs || 0),
      maxBytes: Math.min(30 * 1024 * 1024, options.limits?.maxBytes ?? DEFAULT_HTTP_LIMITS.maxBytes) } }) },
    signal, settings: source.config, credentials: sourceCredentials(source),
    permissions: { automatedCollection: source.config.automatedCollection === true, aiUse: source.config.aiUse === true, publicDisplay: source.config.publicDisplay === true },
    confirmedDomains: Array.isArray(source.config.confirmedDomains) ? source.config.confirmedDomains.filter((value): value is string => typeof value === 'string') : [],
    confirmedAdvertiserIds: Array.isArray(source.config.confirmedAdvertiserIds) ? source.config.confirmedAdvertiserIds.filter((value): value is string => typeof value === 'string') : [],
    ...(googleSearch && source.config.automatedCollection === true && source.config.aiUse === true && source.config.nativeWebSearch !== false ?
      { searchUrlCandidates: searchNativeWebUrls } : {}),
    ...(source.config.automatedCollection === true && source.config.aiUse === true ? { selectPageLinks: runEvePageReview } : {}),
    ...((ads || renderedPage || googleSearch) && source.config.automatedCollection === true ? { browser: createPlaywrightBrowserBridge({
      executablePath: typeof browserSettings?.executablePath === 'string' ? browserSettings.executablePath : undefined,
      ...(source.adapterId === 'google-ads' ? { googleAdsNativeHttp: true, ocr: browserSettings?.ocr === true,
        ...(typeof browserSettings?.ocrLanguages === 'string' ? { ocrLanguages: browserSettings.ocrLanguages } : {}),
        ...(typeof browserSettings?.ocrExecutablePath === 'string' ? { ocrExecutablePath: browserSettings.ocrExecutablePath } : {}) } : {}),
      ...(googleSearch ? { googleSearch: true } : {}),
      minIntervalMs: source.schedule.minDelayMs, ...(googleSearch ? { pageHosts: [...GOOGLE_SEARCH_PAGE_HOSTS] } : renderedPage ? { pageHosts } : {}),
      // Search rendering never inherits arbitrary project domains or configured third-party resources.
      resourceHosts: googleSearch ? ['www.gstatic.com', 'fonts.gstatic.com', 'fonts.googleapis.com'] :
        Array.isArray(browserSettings?.resourceHosts) ? browserSettings.resourceHosts.filter((value): value is string => typeof value === 'string') : undefined,
    }) } : {}),
  };
}

/** Website confirmation is read afresh from stored source evidence, never trusted from a queued target. */
export async function withTargetWebPresence(context: ConnectorContext, source: Source, target?: SourceTarget): Promise<ConnectorContext> {
  if (!target || context.permissions?.automatedCollection !== true || !['public-web-search', 'project-documents', 'developer-page', 'google-ads', 'telegram-web'].includes(source.adapterId)) return context;
  context.signal?.throwIfAborted();
  const presence = await loadTargetWebPresence(target);
  context.signal?.throwIfAborted();
  const configuredDomains = Array.isArray(source.config.domains) ? source.config.domains.filter((value): value is string => typeof value === 'string') : [];
  const previousDomains = Array.isArray(context.settings?.targetDomains) ? context.settings.targetDomains.filter((value): value is string => typeof value === 'string') : [];
  const refreshBrowser = source.adapterId === 'developer-page' && source.config.renderJavaScript === true &&
    (previousDomains.join('\0') !== presence.domains.join('\0') || !context.browser && presence.domains.length > 0);
  const targetBrowser = refreshBrowser ? createConnectorContext({ ...source, config: { ...source.config, domains: [...new Set([...configuredDomains, ...presence.domains])] } }, context.signal).browser : undefined;
  return { ...context, confirmedDomains: [...new Set([...(context.confirmedDomains ?? []), ...presence.domains])],
    ...(refreshBrowser ? { browser: targetBrowser } : {}),
    settings: { ...context.settings, targetDomains: presence.domains, targetWebsiteUrls: presence.websiteUrls,
      targetDocumentIdentifiers: presence.documentIdentifiers, linkedSocialProfiles: presence.socialProfiles } };
}
