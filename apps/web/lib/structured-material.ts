import type { Material, MaterialVersion } from "@saq/domain";
import { isDocumentContentType, isStructuredFactInput, isStructuredDateKey, localizedStructuredRows, readStructuredFacts, structuredFactGroupTitle, structuredFactLabel, structuredFactValue, type StructuredFactRow } from "../../../packages/analysis-contracts/src/structured-facts";
import { date, type Language } from "./i18n";

export interface StructuredFactGroup { title: string; rows: { label: string; value: string }[]; notice?: string }

export function isDocumentMedia(version: Pick<MaterialVersion, "contentType">): boolean {
  return isDocumentContentType(version.contentType);
}

export function isStructuredMaterial(material: Pick<Material, "sourceId">, version: Pick<MaterialVersion, "contentType" | "extractionVersion" | "text" | "metadata">): boolean {
  return isStructuredFactInput({ sourceId: material.sourceId, ...version });
}

/** The same public value formatting is used by material pages and immutable report facts. */
export function structuredMaterialFactValue(fact: Pick<StructuredFactRow, "key" | "value" | "unit" | "scale">, lang: Language): string {
  if (!isStructuredDateKey(fact.key)) return structuredFactValue(fact, lang === "kz" ? "kk" : "ru");
  const calendar = /^(\d{4}-\d{2}-\d{2})(?:Z|[+-]\d{2}:\d{2})$/.exec(fact.value);
  const local = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(fact.value);
  const value = calendar?.[1] ?? (local ? `${local[3]}-${local[2]}-${local[1]}` : fact.value);
  return /^\d{4}(?:-\d{2}(?:-\d{2})?)?(?:T.*)?$/.test(value) ? date(value, lang) : fact.value;
}

/** Maps only recognized, already-public normalized facts; unknown source fields never become UI labels. */
export function mapStructuredMaterialFields(material: Pick<Material, "sourceId">, version: MaterialVersion, lang: Language): StructuredFactGroup[] {
  const language = lang === "kz" ? "kk" : "ru";
  const groups = readStructuredFacts({ sourceId: material.sourceId, ...version }).map(group => ({
    title: structuredFactGroupTitle(group, language),
    rows: localizedStructuredRows<StructuredFactRow>(group.rows, language).map(row => ({ label: structuredFactLabel(row.key, language)!, value: structuredMaterialFactValue(row, lang) })),
    ...(group.parseFailure ? { notice: lang === "kz" ? "Құрылымдық жазбаны оқу мүмкін болмады. Дереккөз сілтемесі мен қолжетімді метадеректер сақталған." : "Не удалось разобрать структурированную запись. Ссылка на источник и доступные метаданные сохранены." } : {}),
  }));
  // Public DTOs keep the facts-only marker and admitted text, not the private projection metadata.
  if (["google-ads", "meta-ads"].includes(material.sourceId) && version.metadata?.publicTextOnly === true) {
    let parsed: unknown;
    try { parsed = JSON.parse(version.text); } catch { return groups; }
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
    if (rows.length) groups.unshift({ title: lang === "kz" ? "Жарнама кітапханасының деректері" : "Факты рекламной библиотеки", rows,
      notice: lang === "kz" ? "Тек жариялауға рұқсат етілген деректер көрсетілген; жарнаманың толық мәтіні мен медиасы жарияланбайды." :
        "Показаны только разрешенные информационные факты; полный текст и медиа объявления не публикуются." });
  }
  return groups;
}
