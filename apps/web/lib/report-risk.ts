import { FACTOR_WEIGHTS, type Material, type ReportVersion, type RiskFactor } from "@saq/domain";
import { href, type Language } from "./i18n";
import { documentReturnLocation } from "./catalogue-location";

const titles: Record<Language, Record<RiskFactor["code"], string>> = {
  ru: {
    R1: "Основания привлечения денег",
    R2: "Предложение оплаты",
    R3: "Реклама строящегося жилья",
    R4: "Коллективное обращение",
    R5: "Расхождение готовности",
    R6: "Срыв сроков или простой",
  },
  kz: {
    R1: "Ақша тарту негіздері",
    R2: "Төлем жасау ұсынысы",
    R3: "Салынып жатқан тұрғын үй жарнамасы",
    R4: "Ұжымдық өтініш",
    R5: "Дайындық деңгейінің айырмасы",
    R6: "Мерзімнің бұзылуы немесе тоқтап тұру",
  },
};

export function reportRiskViews(report: ReportVersion, materials: Material[], lang: Language, from?: string) {
  const risk = report.body.riskAssessment ?? report.body.projectSnapshot?.risk;
  if (!risk && report.subject.type === "company") return [];
  const factors = risk?.factors ?? Object.entries(FACTOR_WEIGHTS).map(([code, weight]) => ({
    code: code as RiskFactor["code"], weight, state: "unknown" as const, explanation: "", evidenceIds: [] as string[],
  }));
  const versions = new Set(report.inputVersionIds);
  const sources = new Map<string, { id: string; title: string; publisher: string; href: string }>();
  for (const material of materials) {
    if (material.rights !== "public") continue;
    for (const version of material.versions) {
      if (!versions.has(version.sourceVersionId)) continue;
      for (const fragment of version.fragments) {
        if (!fragment.public) continue;
        sources.set(fragment.id, {
          id: fragment.id,
          title: version.title,
          publisher: material.sourceName,
          href: `${href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: version.id, report: report.id, from: documentReturnLocation(from ?? "", `/materials/${encodeURIComponent(material.id)}`) ?? undefined })}#fragment-${encodeURIComponent(fragment.id)}`,
        });
      }
    }
  }
  return factors.map(factor => ({
    code: factor.code,
    title: titles[lang][factor.code],
    state: factor.state,
    points: factor.state === "unknown" ? null : factor.state === "confirmed" ? factor.weight : 0,
    explanation: factor.state === "unknown" ? (lang === "kz" ? "Деректер жоқ" : "Нет данных") : factor.explanation,
    evidence: factor.state === "unknown" ? [] : [...new Set(factor.evidenceIds)].flatMap(id => {
      const source = sources.get(id);
      return source ? [source] : [];
    }),
  }));
}
