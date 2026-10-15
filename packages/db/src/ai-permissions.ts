import type { Source } from '../../domain/src/index.js';

export function mayUseMaterialInAi(source: Source, metadata: Record<string, unknown>): boolean {
  if (metadata.aiUsePermitted === false || source.config.aiUse === false) return false;
  if (['telegram-web', 'google-ads', 'meta-ads'].includes(source.adapterId)) {
    return source.config.aiUse === true && metadata.aiUsePermitted === true;
  }
  return true;
}
