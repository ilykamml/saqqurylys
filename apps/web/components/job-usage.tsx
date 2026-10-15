import { Metadata } from "@saq/ui";
import type { Language } from "../lib/i18n";

export function JobUsage({ result, lang }: { result: unknown; lang: Language }) {
  if (!result || typeof result !== "object" || !("usage" in result) || !result.usage || typeof result.usage !== "object") return null;
  const usage = result.usage as Record<string, unknown>;
  const rows: { label: string; value: string | number }[] = [];
  if (typeof usage.inputTokens === "number") rows.push({ label: lang === "kz" ? "Кіріс токендер" : "Входные токены", value: usage.inputTokens });
  if (typeof usage.outputTokens === "number") rows.push({ label: lang === "kz" ? "Шығыс токендер" : "Выходные токены", value: usage.outputTokens });
  if (typeof usage.durationMs === "number") rows.push({ label: lang === "kz" ? "Ұзақтығы, мс" : "Продолжительность, мс", value: usage.durationMs });
  if (typeof usage.toolCalls === "number") rows.push({ label: lang === "kz" ? "Құрал шақырулары" : "Вызовы инструментов", value: usage.toolCalls });
  return <><Metadata rows={rows} />{usage.accounting === "upper_bound" && <p className="notice">{lang === "kz" ? "Токен саны нақты тұтыну емес, жоғарғы шек ретінде көрсетілген." : "Число токенов указано как верхняя граница, а не измеренное потребление."}</p>}</>;
}
