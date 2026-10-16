import type { Material, MaterialVersion } from "@saq/domain";
import { isDocumentMedia, isStructuredMaterial } from "./structured-material";
import type { Language } from "./i18n";

export type MaterialCategory = "document" | "registry" | "website" | "advertisement" | "publication" | "observation";
export const MATERIAL_CATEGORIES: readonly MaterialCategory[] = ["document", "registry", "website", "advertisement", "publication", "observation"];
const titles: Record<MaterialCategory, readonly [string, string]> = {
  document: ["Документы", "Құжаттар"],
  registry: ["Сведения реестров", "Тізілім мәліметтері"],
  website: ["Сайты и страницы", "Сайттар мен беттер"],
  advertisement: ["Реклама и объявления", "Жарнама мен хабарландырулар"],
  publication: ["Новости и публикации", "Жаңалықтар мен жарияланымдар"],
  observation: ["Карта и наблюдения", "Карта мен бақылаулар"],
};

export function materialCategory(material: Pick<Material, "kind" | "sourceId">, version?: MaterialVersion): MaterialCategory {
  if (material.sourceId === "neighborhood-data" || material.sourceId === "egkn") return "observation";
  if (version && isDocumentMedia(version)) return "document";
  // Published court acts and laws can be original HTML, not just downloadable files.
  if (material.kind === "court_act" || material.kind === "law") return "document";
  if (material.kind === "advertisement") return "advertisement";
  if (material.kind === "news" || material.kind === "telegram") return "publication";
  if (["rsp", "gov4c-legal", "enforcement"].includes(material.sourceId) || version && isStructuredMaterial(material, version)) return "registry";
  if (material.kind === "official_notice" && material.sourceId.startsWith("gov-")) return "publication";
  if (material.kind === "observation") return "observation";
  // A document-discovery result with only an HTML landing page is not the document.
  return "website";
}

export function materialCategoryTitle(category: MaterialCategory, lang: Language): string {
  return titles[category][lang === "kz" ? 1 : 0];
}
