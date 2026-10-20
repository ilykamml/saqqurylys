import type { Material, ReportVersion } from "@saq/domain";
import type { SourceFact } from "../../../packages/analysis-contracts/src/types";
import { isReportFactKey, localizedStructuredRows, structuredFactGroupTitle, structuredFactLabel } from "../../../packages/analysis-contracts/src/structured-facts";
import { href, type Language } from "./i18n";
import { structuredMaterialFactValue } from "./structured-material";
import { documentReturnLocation } from "./catalogue-location";

export interface ReportSourceFactView {
  id: string;
  title: string;
  publisher: string;
  version: number;
  href: string;
  sections: { title: string; rows: { label: string; value: string }[] }[];
}

/** Display the saved machine snapshot, not reparsed current data or a model's selected prose. */
export function reportSourceFactViews(report: ReportVersion, materials: readonly Material[], lang: Language, partId?: string, from?: string, keys?: readonly string[]): ReportSourceFactView[] {
  const language = lang === "kz" ? "kk" : "ru";
  const keyFilter = keys ? new Set(keys) : null;
  const groups = new Map<string, { view: ReportSourceFactView; facts: Map<string, SourceFact[]> }>();
  for (const fact of report.body.sourceFacts ?? []) {
    if (!isReportFactKey(fact.key) || keyFilter && !keyFilter.has(fact.key) || !report.inputVersionIds.includes(fact.sourceVersionId)
      || partId && fact.scope.partIds.length && !fact.scope.partIds.includes(partId)) continue;
    const material = materials.find(material => material.id === fact.materialId && material.sourceId === fact.sourceId);
    const version = material?.versions.find(version => version.id === fact.materialVersionId
      && version.sourceVersionId === fact.sourceVersionId && version.extractionVersion === fact.extractionVersion);
    if (!material || !version || !fact.evidence.length || fact.evidence.some(citation => {
      const fragment = version.fragments.find(fragment => fragment.id === citation.evidenceId);
      return !fragment || fragment.extractionVersion !== fact.extractionVersion || fragment.sourceVersionId !== citation.sourceVersionId || citation.sourceVersionId !== fact.sourceVersionId
        || !Number.isSafeInteger(citation.start) || !Number.isSafeInteger(citation.end) || citation.start < 0 || citation.end <= citation.start || citation.end > fragment.text.length
        || !citation.quote.trim() || fragment.text.slice(citation.start, citation.end) !== citation.quote;
    })) continue;
    const id = JSON.stringify([material.id, version.id, fact.sourceVersionId]);
    let group = groups.get(id);
    if (!group) {
      group = { view: { id, title: version.title || material.title, publisher: material.sourceName, version: version.version,
        href: href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: version.id, report: report.id, from: documentReturnLocation(from ?? "", `/materials/${encodeURIComponent(material.id)}`) ?? undefined }), sections: [] }, facts: new Map() };
      groups.set(id, group);
    }
    const sectionId = JSON.stringify([fact.group.kind, fact.group.index]);
    const facts = group.facts.get(sectionId) ?? [];
    facts.push(fact);
    group.facts.set(sectionId, facts);
  }
  return [...groups.values()].map(group => ({ ...group.view, sections: [...group.facts.values()].map(facts => ({
    title: structuredFactGroupTitle(facts[0]!.group, language),
    rows: localizedStructuredRows<SourceFact>(facts, language).map(fact => ({ label: structuredFactLabel(fact.key, language)!, value: structuredMaterialFactValue(fact, lang) })),
  })) }));
}
