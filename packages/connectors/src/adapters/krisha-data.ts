import type { CheerioAPI } from "cheerio";
import { detectLanguage, extractHtml, type HtmlExtraction } from "../extraction.js";
import { createImageCandidate } from "../image-candidates.js";

/** Complete private reading, separate from the adapter's deliberately narrow public facts. */
export function cardReading($: CheerioAPI, sourceUrl: string, complex: Record<string, unknown>): HtmlExtraction {
  const reading = extractHtml(`<head>${$("head").html() ?? ""}</head><main></main>`, sourceUrl);
  reading.status = "ready";
  reading.warnings = [];
  const page = reading.pages[0]!;
  const append = (value: string, locator: string) => {
    if (!value.trim()) return;
    if (reading.text) reading.text += "\n\n";
    const start = reading.text.length;
    reading.text += value;
    page.fragments.push({ text: value, start, end: reading.text.length, locator });
  };
  for (const selector of [".offer__sidebar .complex__short-description", ".offer__content"]) {
    const root = $(selector);
    if (root.length !== 1) {
      reading.status = "partial";
      reading.warnings.push(`Krisha: для полного чтения нужен единственный собственный блок ${selector}; получено ${root.length}.`);
      continue;
    }
    for (const node of root.children().toArray()) {
      const block = $(node);
      if (block.is("script,style,noscript,template,svg,button,input,label,[hidden],[aria-hidden='true'],.gallery__container,.menu-anchors,.offer__description-wrapper,.complex-card,.portfolio,aside")) continue;
      const locator = `html:${selector} > :nth-child(${block.index() + 1})`;
      const visible = block.clone();
      visible.find("script,style,noscript,template,svg,button,input,label,[hidden],[aria-hidden='true'],.menu-anchors,.rating-stars,.complex-card,.portfolio,aside").remove();
      const images: string[] = [];
      visible.find("img[src]").each((index, image) => {
        const candidate = createImageCandidate($(image).attr("src"), sourceUrl, { placement: "unknown",
          provenance: { sourceUrl, locator: `${locator}/img:${index}@src` } });
        if (candidate) images.push(`${$(image).attr("alt") || "Изображение"} — ${candidate.url}`);
      });
      const extracted = extractHtml(`<main>${$.html(visible)}</main>`, sourceUrl);
      append(extracted.text, locator);
      const links = extracted.links.filter(link => !link.url.startsWith(`${sourceUrl}#`));
      for (const link of links) reading.links.push({ ...link, locator: `${locator}/${link.locator}` });
      if (links.length) append(`Ссылки блока:\n${links.map(link => `${link.text || link.url} — ${link.url}`).join("\n")}`, `${locator}/links`);
      if (images.length) append(`Изображения блока:\n${images.join("\n")}`, `${locator}/images`);
      if (extracted.status !== "ready" && extracted.text) {
        reading.status = "partial";
        reading.warnings.push(...extracted.warnings);
      }
    }
  }
  // Readable native rows keep their own price, area and scope together; summaries cannot replace them.
  // Do not feed interface flags, secondary adverts or arbitrary JSON to Luna as article text.
  const scalar = (value: unknown) => typeof value === "string" && value.trim() ? value.trim()
    : typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
  for (const [key, title] of [["layouts", "Планировки квартир"], ["premisesLayouts", "Нежилые помещения"]] as const) {
    const rows = complex[key];
    if (!Array.isArray(rows)) continue;
    for (const [index, row] of rows.entries()) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const item = row as Record<string, unknown>;
      const lines: string[] = [];
      for (const [field, label, unit] of [
        ["id", "ID предложения", ""], ["rooms", "Комнат", ""], ["square", "Площадь", " м²"],
        ["floor", "Этаж", ""], ["floorNum", "Этажность", ""], ["price", "Цена", " ₸"],
        ["priceRange", "Цена в карточке", ""], ["ownerName", "Объект предложения", ""], ["region", "Город", ""],
      ] as const) {
        const value = scalar(item[field]);
        if (value !== undefined) lines.push(`${label}: ${value}${unit}`);
      }
      const candidate = createImageCandidate(item.mainPhoto2x ?? item.mainPhotoLarge ?? item.mainPhotoSmall, sourceUrl,
        { placement: "unknown", provenance: { sourceUrl, locator: `json:window.data.complex.${key}[${index}]` } });
      if (candidate) lines.push(`Планировка: ${candidate.url}`);
      if (lines.length) append(`${title} — запись ${index + 1}\n${lines.join("\n")}`, `json:window.data.complex.${key}[${index}]`);
    }
  }
  if (Array.isArray(complex.priceSquareHistory)) for (const [index, row] of complex.priceSquareHistory.entries()) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const item = row as Record<string, unknown>;
    const date = scalar(item.date);
    const price = scalar(item.price);
    if (date !== undefined && price !== undefined) append(`История заявленной цены за м² — запись ${index + 1}\nДата по источнику: ${date}\nЦена: ${price} ₸/м²`,
      `json:window.data.complex.priceSquareHistory[${index}]`);
  }
  for (const [key, title] of [["photos", "Фото галереи"], ["layoutsPhotos", "Изображения планировок"], ["premisesLayoutsPhotos", "Планы нежилых помещений"]] as const) {
    const rows = complex[key];
    if (!Array.isArray(rows)) continue;
    for (const [index, row] of rows.entries()) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const item = row as Record<string, unknown>;
      const locator = `json:window.data.complex.${key}[${index}].src`;
      const candidate = createImageCandidate(item.src, sourceUrl, { placement: "unknown", provenance: { sourceUrl, locator } });
      if (candidate) append(`${title} — изображение ${index + 1}: ${candidate.url}`, locator);
    }
  }
  if (Object.keys(reading.metadata).length) append(`Метаданные страницы:\n${Object.entries(reading.metadata).map(([key, value]) => `${key}: ${value}`).join("\n")}`, "html:head/meta");
  page.text = reading.text;
  reading.language = detectLanguage(reading.text);
  return reading;
}

/** Read only a JSON object literal; publisher JavaScript is never evaluated. */
export function windowData($: CheerioAPI, assignment: "data" | "INITIAL_STATE" = "data"): Record<string, unknown> {
  const scripts = $("script").toArray();
  if (scripts.length > 256) throw new Error("Krisha: превышен предел script-элементов.");
  let result: Record<string, unknown> | undefined;
  for (const script of scripts) {
    const source = $(script).text();
    const assignments = assignment === "data" ? /(?:^|[;\r\n])\s*window\.data\s*=\s*/gu : /(?:^|[;\r\n])\s*window\.INITIAL_STATE\s*=\s*/gu;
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
