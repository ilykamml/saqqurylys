import { FACTOR_WEIGHTS, type Material, type Project, type ReportVersion, type RiskFactor } from "@saq/domain";
import { href, type Language } from "./i18n";
import { documentReturnLocation } from "./catalogue-location";
import { readStructuredFacts } from "../../../packages/analysis-contracts/src/structured-facts";
import { isInternalNativeAdFragment } from "./structured-material";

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

// These describe the frozen criterion, not a shortened or regenerated explanation.
const confirmedReasons: Record<Language, Record<RiskFactor["code"], string>> = {
  ru: {
    R1: "Установлено отсутствие применимых оснований привлечения денег",
    R2: "В источнике предложено внести деньги",
    R3: "Реклама жилья, заявленного строящимся или приостановленным",
    R4: "Подтверждено коллективное обращение по объекту",
    R5: "Расхождение готовности по сопоставимым данным",
    R6: "Документирована задержка строительства или простой",
  },
  kz: {
    R1: "Ақша тартудың қолданылатын негіздері жоқтығы расталған",
    R2: "Дереккөзде ақша төлеу ұсынылған",
    R3: "Құрылысы жүріп жатқан не тоқтаған деп жарнамаланған",
    R4: "Нысан бойынша ұжымдық өтініш расталған",
    R5: "Салыстырмалы деректер бойынша дайындық айырмасы",
    R6: "Құрылыс кешігуі немесе тоқтап тұруы расталған",
  },
};

export function reportRiskViews(report: ReportVersion | null, materials: Material[], lang: Language, from?: string, currentRisk?: Project["risk"]) {
  const risk = report ? report.body.riskAssessment ?? report.body.projectSnapshot?.risk : currentRisk;
  if (!risk && report?.subject.type === "company") return [];
  const factors = Object.entries(FACTOR_WEIGHTS).map(([code, weight]) => risk?.factors.find(factor => factor.code === code) ?? ({
    code: code as RiskFactor["code"], weight, state: "unknown" as const, explanation: "", evidenceIds: [] as string[],
  }));
  const versions = report ? new Set(report.inputVersionIds) : null;
  const sources = new Map<string, { id: string; materialId: string; version: number; fragmentNumber: number; title: string; publisher: string; href: string; constructionClaim?: string }>();
  for (const material of materials) {
    if (material.rights !== "public") continue;
    for (const version of material.versions) {
      if (versions && !versions.has(version.sourceVersionId)) continue;
      const constructionClaim = material.sourceId === "krisha-projects"
        ? readStructuredFacts({ sourceId: material.sourceId, ...version }).flatMap(group => group.rows)
          .find(row => row.key === "stateText" && ["Строящийся", "Приостановлен"].includes(row.value))?.value
        : undefined;
      for (const [fragmentIndex, fragment] of version.fragments.entries()) {
        if ((!fragment.public && !isInternalNativeAdFragment(material, version, fragment)) || fragment.sourceVersionId !== version.sourceVersionId) continue;
        sources.set(fragment.id, {
          id: fragment.id,
          materialId: material.id,
          version: version.version,
          fragmentNumber: fragmentIndex + 1,
          title: version.title,
          publisher: material.sourceName,
          href: `${href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: version.id, report: report?.id, from: documentReturnLocation(from ?? "", `/materials/${encodeURIComponent(material.id)}`) ?? undefined })}#fragment-${encodeURIComponent(fragment.id)}`,
          constructionClaim,
        });
      }
    }
  }
  return factors.map(factor => {
    const evidence = factor.state === "unknown" ? [] : [...new Set(factor.evidenceIds)].flatMap(id => {
      const source = sources.get(id);
      return source ? [source] : [];
    });
    const noData = lang === "kz" ? "Деректер жоқ" : "Нет данных";
    const constructionClaim = evidence.find(source => source.constructionClaim)?.constructionClaim;
    const grouped = new Map<string, typeof evidence[number] & { selections: typeof evidence }>();
    for (const source of evidence) {
      const group = grouped.get(source.materialId);
      if (group) group.selections.push(source);
      else grouped.set(source.materialId, { ...source, selections: [source] });
    }
    let microReason = noData;
    if (factor.state !== "unknown" && !evidence.length) {
      microReason = lang === "kz" ? "Негіздеме дереккөзі көрсету үшін қолжетімсіз" : "Источник основания недоступен для показа";
    } else if (factor.state === "refuted") {
      microReason = lang === "kz" ? "Дереккөз балл беру негізін теріске шығарды" : "Основание опровергнуто выбранным источником";
    } else if (factor.state === "confirmed") {
      microReason = factor.code === "R3" && constructionClaim
        ? lang === "kz" ? `Krisha жарнамасында: «${constructionClaim}» деп көрсетілген` : `В рекламе Krisha: «${constructionClaim}»`
        : confirmedReasons[lang][factor.code];
    }
    return {
      code: factor.code,
      title: titles[lang][factor.code],
      state: factor.state,
      points: factor.state === "unknown" ? null : factor.state === "confirmed" ? factor.weight : 0,
      microReason,
      explanation: factor.state === "unknown" ? noData : factor.explanation,
      evidence: [...grouped.values()],
    };
  });
}
