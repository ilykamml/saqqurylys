import type { Evidence, Material, MaterialVersion } from "@saq/domain";
import { isDocumentContentType, isStructuredFactInput, isStructuredDateKey, localizedStructuredRows, readStructuredFacts, structuredFactGroupTitle, structuredFactLabel, structuredFactValue, type StructuredFactRow } from "../../../packages/analysis-contracts/src/structured-facts";
import { date, type Language } from "./i18n";

const creativeTextStatusLabels: Record<string, [string, string]> = {
  not_extracted: ["Текст креатива не извлечён", "Креатив мәтіні алынбаған"],
  ocr_frame_text: ["Текст распознан на кадре креатива", "Мәтін креатив кадрынан танылған"],
  preview_payload_text: ["Текст найден в данных предпросмотра", "Мәтін алдын ала қарау деректерінен табылған"],
  frame_dom_text: ["Текст получен из HTML креатива", "Мәтін креативтің HTML кодынан алынған"],
  source_text: ["Текст получен из источника", "Мәтін дереккөзден алынған"],
};
const creativeImageStatusLabels: Record<string, [string, string]> = {
  source_candidates: ["В исходном снимке карточки найдены ссылки на изображения", "Карточканың бастапқы көшірмесінде кескіндерге сілтемелер табылған"],
  not_extracted: ["Изображения креатива не извлечены", "Креатив кескіндері алынбаған"],
};

export interface StructuredFactGroup { title: string; rows: { label: string; value: string }[]; notice?: string }

export function isDocumentMedia(version: Pick<MaterialVersion, "contentType">): boolean {
  return isDocumentContentType(version.contentType);
}

export function isStructuredMaterial(material: Pick<Material, "sourceId"> & Partial<Pick<Material, "kind">>, version: Pick<MaterialVersion, "contentType" | "extractionVersion" | "text" | "metadata">): boolean {
  return material.kind !== "news" && material.kind !== "telegram" && isStructuredFactInput({ sourceId: material.sourceId, ...version });
}

/** Only the authenticated DTO's exact-version native publisher passage is an internal literal fragment. */
export function isInternalNativeAdFragment(material: Pick<Material, "sourceId" | "kind">, version: MaterialVersion, fragment: Evidence): boolean {
  const reading = version.metadata?.internalSourceReading;
  const nativeId = version.metadata?.id;
  if (material.sourceId !== "meta-ads" || material.kind !== "advertisement" || fragment.public || typeof nativeId !== "string"
    || fragment.id !== `${version.id}-native-publisher-body` || fragment.sourceVersionId !== version.sourceVersionId
    || fragment.extractionVersion !== version.extractionVersion || fragment.locator !== `json:meta-ad:${nativeId}/text:offset:0-${fragment.text.length}`
    || !reading || typeof reading !== "object" || !("versionId" in reading) || reading.versionId !== version.id
    || !("fragments" in reading) || !Array.isArray(reading.fragments)) return false;
  return reading.fragments.some(value => value && typeof value === "object" && value.id === fragment.id
    && value.sourceVersionId === fragment.sourceVersionId && value.extractionVersion === fragment.extractionVersion
    && value.locator === fragment.locator && value.text === fragment.text);
}

/** A factual API projection is not a verbatim quote; separately admitted literal quotes keep their origin. */
export function isStructuredMaterialFragment(material: Pick<Material, "sourceId" | "kind">, version: MaterialVersion, fragment: Evidence): boolean {
  return !isInternalNativeAdFragment(material, version, fragment) && fragment.origin !== "article_quotation" && !fragment.locator.startsWith("public-native-ad-")
    && (fragment.locator === "public-facts:text" || isStructuredMaterial(material, version));
}

/** The same public value formatting is used by material pages and immutable report facts. */
export function structuredMaterialFactValue(fact: Pick<StructuredFactRow, "key" | "value" | "unit" | "scale">, lang: Language): string {
  if (!isStructuredDateKey(fact.key)) return structuredFactValue(fact, lang === "kz" ? "kk" : "ru");
  const calendar = /^(\d{4}-\d{2}-\d{2})(?:Z|[+-]\d{2}:\d{2})$/.exec(fact.value);
  const local = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(fact.value);
  const value = calendar?.[1] ?? (local ? `${local[3]}-${local[2]}-${local[1]}` : fact.value);
  return /^\d{4}(?:-\d{2}(?:-\d{2})?)?(?:T.*)?$/.test(value) ? date(value, lang) : fact.value;
}

/** Maps recognized normalized facts; technical source payloads never become a raw text dump. */
export function mapStructuredMaterialFields(material: Pick<Material, "sourceId">, version: MaterialVersion, lang: Language): StructuredFactGroup[] {
  const language = lang === "kz" ? "kk" : "ru";
  const advertisement = ["google-ads", "meta-ads"].includes(material.sourceId);
  const text = advertisement ? version.fragments.find(fragment => fragment.locator === "public-facts:text"
    && fragment.sourceVersionId === version.sourceVersionId && fragment.extractionVersion === version.extractionVersion)?.text ?? version.text : version.text;
  const groups = readStructuredFacts({ sourceId: material.sourceId, ...version, text }).map(group => ({
    title: structuredFactGroupTitle(group, language),
    rows: localizedStructuredRows<StructuredFactRow>(group.rows, language).map(row => ({ label: structuredFactLabel(row.key, language)!, value: structuredMaterialFactValue(row, lang) })),
    ...(group.parseFailure ? { notice: lang === "kz" ? "Құрылымдық жазбаны оқу мүмкін болмады. Дереккөз сілтемесі мен қолжетімді метадеректер сақталған." : "Не удалось разобрать структурированную запись. Ссылка на источник и доступные метаданные сохранены." } : {}),
  }));
  // Prefer the exact normalized fragment; otherwise parse only recognized fields from the selected saved version.
  if (advertisement) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return groups; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return groups;
    const facts = parsed as Record<string, unknown>;
    const meta = material.sourceId === "meta-ads";
    const rows: StructuredFactGroup["rows"] = [];
    if (typeof facts.creativeId === "string" && (meta ? /^\d{1,200}$/ : /^CR\d{1,30}$/).test(facts.creativeId)) {
      rows.push({ label: lang === "kz" ? "Жарнама идентификаторы" : "ID объявления", value: facts.creativeId });
    }
    if (typeof facts.advertiserId === "string" && (meta ? /^\d{1,200}$/ : /^AR\d{1,30}$/).test(facts.advertiserId)) {
      rows.push({ label: meta ? "Facebook Page ID" : lang === "kz" ? "Жарнама беруші ID" : "ID рекламодателя", value: facts.advertiserId });
    }
    rows.push({ label: lang === "kz" ? "Жарнама тіркелгісін тексеру" : "Проверка рекламного аккаунта",
      value: facts.identityVerification === "confirmed_account" ? (lang === "kz" ? "Тіркелгі ID бойынша расталған" : "Аккаунт сопоставлен по подтвержденному ID") :
        lang === "kz" ? "Үміткер тіркелгі; компаниямен байланысы расталмаған" : "Аккаунт-кандидат; связь с компанией не подтверждена" });
    if (facts.country === "KZ") rows.push({ label: lang === "kz" ? "Кітапхана елінің сүзгісі" : "Фильтр страны библиотеки", value: lang === "kz" ? "Қазақстан (KZ)" : "Казахстан (KZ)" });
    if (Array.isArray(facts.dates)) for (const item of facts.dates) {
      if (!item || typeof item !== "object" || !["first_shown_at", "last_shown_at"].includes(item.kind) ||
        typeof item.value !== "string" || !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(item.value)) continue;
      rows.push({ label: item.kind === "first_shown_at" ? (lang === "kz" ? "Дереккөздегі алғашқы көрсетілім" : "Первый показ по источнику") :
        lang === "kz" ? "Дереккөздегі соңғы көрсетілім" : "Последний показ по источнику", value: date(item.value, lang) });
    }
    if (typeof facts.creativeTextStatus === "string" && Object.hasOwn(creativeTextStatusLabels, facts.creativeTextStatus)) {
      rows.push({ label: lang === "kz" ? "Креатив мәтінін алу" : "Извлечение текста креатива", value: creativeTextStatusLabels[facts.creativeTextStatus]![lang === "kz" ? 1 : 0] });
    }
    if (typeof facts.creativeImageStatus === "string" && Object.hasOwn(creativeImageStatusLabels, facts.creativeImageStatus)) {
      rows.push({ label: lang === "kz" ? "Креатив кескіндерін алу" : "Извлечение изображений креатива", value: creativeImageStatusLabels[facts.creativeImageStatus]![lang === "kz" ? 1 : 0] });
    }
    if (rows.length) groups.unshift({ title: lang === "kz" ? "Жарнама кітапханасының деректері" : "Факты рекламной библиотеки", rows,
      notice: lang === "kz" ? "Таңдалған жарнама туралы кітапхана деректері. Мәтін мен дайындалған кескіндер бөлек көрсетіледі." :
        "Сведения библиотеки о выбранном объявлении. Текст и подготовленные изображения показываются отдельно." });
  }
  return groups;
}
