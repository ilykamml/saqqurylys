import { Field } from "@saq/ui";
import { dictionary, type Language, type SearchValues, one } from "../lib/i18n";

export function ReasonField({ lang, label, compact = false }: { lang: Language; label?: string; compact?: boolean }) {
  const t = dictionary(lang);
  return <Field label={label ?? t.reason}>{compact ? <input name="reason" required minLength={3} maxLength={2000} placeholder={t.requiredReason} /> : <textarea name="reason" required minLength={3} maxLength={2000} placeholder={t.requiredReason} />}</Field>;
}
export function AdminNotice({ query, lang }: { query: SearchValues; lang: Language }) {
  const t = dictionary(lang); const notice = one(query.notice);
  return notice ? <p className={`notice ${notice === "saved" ? "success" : "error"}`} role="status">{notice === "saved" ? t.success : notice === "forbidden" ? t.forbidden : t.operationFailed}{notice === "error" && one(query.message) ? `: ${one(query.message).slice(0, 250)}` : ""}</p> : null;
}
