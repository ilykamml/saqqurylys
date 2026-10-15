import { createPlaywrightBrowserBridge, DEFAULT_HTTP_LIMITS, documentByteLimit, SafeHttpClient } from '../../../packages/connectors/src/index.js';
import type { ConnectorContext } from '../../../packages/connectors/src/types.js';
import type { Source } from '../../../packages/domain/src/index.js';
import { sourceCredentials } from './targets.js';

const httpClient = new SafeHttpClient();

export function createConnectorContext(source: Source, signal?: AbortSignal): ConnectorContext {
  const browser = source.config.browser && typeof source.config.browser === 'object' && !Array.isArray(source.config.browser) ? source.config.browser : undefined;
  const browserSettings = browser ? Object.fromEntries(Object.entries(browser)) : undefined;
  const pageHosts = Array.isArray(source.config.domains) ? source.config.domains.filter((value): value is string => typeof value === 'string') : [];
  const ads = ['meta-ads', 'google-ads'].includes(source.adapterId);
  const renderedPage = (source.adapterId === 'developer-page' || source.adapterId.startsWith('developer-')) && source.config.renderJavaScript === true && pageHosts.length > 0;
  return {
    http: { request: (url, options = {}) => httpClient.request(url, { ...options, documentMaxBytes: documentByteLimit(options.documentMaxBytes), limits: { ...options.limits,
      minIntervalMs: Math.max(source.schedule.minDelayMs, options.limits?.minIntervalMs || 0),
      maxBytes: Math.min(30 * 1024 * 1024, options.limits?.maxBytes ?? DEFAULT_HTTP_LIMITS.maxBytes) } }) },
    signal, settings: source.config, credentials: sourceCredentials(source),
    permissions: { automatedCollection: source.config.automatedCollection === true, aiUse: source.config.aiUse === true, publicDisplay: source.config.publicDisplay === true },
    confirmedDomains: Array.isArray(source.config.confirmedDomains) ? source.config.confirmedDomains.filter((value): value is string => typeof value === 'string') : [],
    confirmedAdvertiserIds: Array.isArray(source.config.confirmedAdvertiserIds) ? source.config.confirmedAdvertiserIds.filter((value): value is string => typeof value === 'string') : [],
    ...((ads || renderedPage) && source.config.automatedCollection === true ? { browser: createPlaywrightBrowserBridge({
      executablePath: typeof browserSettings?.executablePath === 'string' ? browserSettings.executablePath : undefined,
      minIntervalMs: source.schedule.minDelayMs, ...(renderedPage ? { pageHosts } : {}),
      resourceHosts: Array.isArray(browserSettings?.resourceHosts) ? browserSettings.resourceHosts.filter((value): value is string => typeof value === 'string') : undefined,
    }) } : {}),
  };
}
