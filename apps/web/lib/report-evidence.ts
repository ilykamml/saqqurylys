import type { EvidenceView } from "@saq/ui";

export interface ReportEvidenceGroup {
  source: EvidenceView;
  selections: EvidenceView[];
}

/** Share attribution for one immutable source version; retain every page and exact, unstitched selection. */
export function groupReportEvidence(items: readonly EvidenceView[]): ReportEvidenceGroup[] {
  const groups = new Map<string, { group: ReportEvidenceGroup; seen: Set<string> }>();
  for (const item of items) {
    const href = item.href.split("#", 1)[0]!;
    const key = JSON.stringify([href, item.version, item.publisher, item.sourceUrl, item.authors]);
    let value = groups.get(key);
    if (!value) {
      value = { group: { source: item, selections: [] }, seen: new Set() };
      groups.set(key, value);
    }
    if (value.group.source.id !== item.id && value.group.source.href.includes("#")) value.group.source = { ...value.group.source, href };
    const selection = JSON.stringify([item.id, item.quote, item.locator, item.href]);
    if (!value.seen.has(selection)) {
      value.seen.add(selection);
      value.group.selections.push(item);
    }
  }
  return [...groups.values()].map(value => value.group);
}
