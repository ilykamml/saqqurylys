import type { MaterialVersion } from "@saq/domain";
import type { Language } from "../lib/i18n";

/** Staff-only literal fields supplied by the saved, hash-checked native capture reader. */
export function NativeAdReading({ version, lang }: { version: MaterialVersion; lang: Language }) {
  const value = version.metadata?.nativeAdReading;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const reading = value as Record<string, unknown>;
  if (reading.materialVersionId !== version.id || reading.sourceVersionId !== version.sourceVersionId
    || typeof reading.captureHash !== "string" || !/^[a-f0-9]{64}$/u.test(reading.captureHash) || !Array.isArray(reading.fields)) return null;
  const fields = reading.fields.filter((field): field is { kind: string; text: string; locator: string } =>
    !!field && typeof field === "object" && ["body", "title", "caption", "link_description"].includes(field.kind)
    && typeof field.text === "string" && !!field.text.trim() && typeof field.locator === "string");
  if (!fields.length) return null;
  return <section aria-label={lang === "kz" ? "Сақталған жарнама мәтіні" : "Сохранённый текст рекламы"}>
    <h2>{lang === "kz" ? "Сақталған жарнама мәтіні" : "Сохранённый текст рекламы"}</h2>
    {fields.map((field, index) => <p key={`${field.locator}-${index}`} className="preserve-lines">{field.text}</p>)}
  </section>;
}
