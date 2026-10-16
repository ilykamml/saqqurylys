import type { CheerioAPI } from "cheerio";

/** Read only a JSON object literal; publisher JavaScript is never evaluated. */
export function windowData($: CheerioAPI): Record<string, unknown> {
  const scripts = $("script").toArray();
  if (scripts.length > 256) throw new Error("Krisha: превышен предел script-элементов.");
  let result: Record<string, unknown> | undefined;
  for (const script of scripts) {
    const source = $(script).text();
    const assignments = /(?:^|[;\r\n])\s*window\.data\s*=\s*/gu;
    for (const match of source.matchAll(assignments)) {
      if (result) throw new Error("Krisha: неоднозначное присваивание window.data.");
      const start = match.index + match[0].length;
      if (source[start] !== "{") throw new Error("Krisha: window.data должен содержать JSON, а не исполняемое выражение.");
      let depth = 0;
      let quoted = false;
      let escaped = false;
      let end = start;
      for (; end < source.length; end += 1) {
        const character = source[end];
        if (quoted) {
          if (escaped) escaped = false;
          else if (character === "\\") escaped = true;
          else if (character === '"') quoted = false;
        } else if (character === '"') quoted = true;
        else if (character === "{") depth += 1;
        else if (character === "}" && --depth === 0) { end += 1; break; }
      }
      if (depth !== 0 || quoted || end === start || source.slice(end).trimStart() && !source.slice(end).trimStart().startsWith(";")) throw new Error("Krisha: незавершенный или не-JSON объект window.data.");
      result = JSON.parse(source.slice(start, end)) as Record<string, unknown>;
    }
  }
  if (!result) throw new Error("Krisha: нативный window.data не найден; отсутствие структуры не является пустой выдачей.");
  return result;
}
