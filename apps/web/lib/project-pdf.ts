import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { isIP } from "node:net";
import { chromium } from "playwright";
import QRCode from "qrcode";
import type { Material, Project, RiskFactor } from "@saq/domain";
import type { ReportStampInput } from "./report-stamp";
import { reportStampSvg, stampPlacement } from "./report-stamp";
import { readStructuredFacts, structuredFactGroupTitle, structuredFactLabel, structuredFactValue } from "../../../packages/analysis-contracts/src/structured-facts";
import { reportSourceFactViews } from "./report-source-facts";

export interface ProjectPdfImage {
  id: string;
  dataUri: string;
  category: string | null;
  width: number;
  height: number;
  origins: { sourceName: string; sourceUrl: string | null }[];
}
export interface ProjectPdfSnapshot {
  project: Project;
  materials: Material[];
  images: ProjectPdfImage[];
  origin: string;
  capturedAt: string;
  reportStamp: ReportStampInput;
  onPdfPhase?: (phase: "stamp" | "render") => void;
}
interface PdfSource {
  number: number;
  title: string;
  publisher: string;
  url: string | null;
  readerUrl: string;
  materialVersionId?: string;
  sourceVersionId?: string;
  qrUrl?: string;
  modules?: number;
}
const esc = (value: unknown) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const uri = (mime: string, bytes: Uint8Array) => `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
const num = (value: number) => String(value).padStart(2, "0");
const date = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value))
  ? new Intl.DateTimeFormat("ru-RU", { timeZone: "Asia/Almaty", dateStyle: "long", ...(value.includes("T") ? { timeStyle: "short" as const } : {}) }).format(new Date(value)) : value || "Не установлена";
const names: Record<RiskFactor["code"], string> = { R1: "Основания привлечения денег", R2: "Предложение оплаты", R3: "Реклама строящегося жилья", R4: "Коллективное обращение", R5: "Расхождение готовности", R6: "Срыв сроков или простой" };
const states = { confirmed: "подтверждено", refuted: "опровергнуто", unknown: "неизвестно" };
const editorial = [
  "; это сведения конкретной записи портала",
  " Эти роли переданы как сведения записи портала; другие сведения о компаниях сами по себе не устанавливают дополнительные обязательства по проекту.",
  " Это показатели именно записи портала для Здания 1.",
  " Эти сведения переданы как описания соответствующих источников.",
  " Это цены и предложения, указанные конкретным источником, а не единая подтверждённая цена для всех квартир.",
  " Это содержание объявлений, а не предложение застройщика.",
  " Эти даты и статусы относятся к разным источникам, а плановые даты не устанавливают фактический ход работ.",
  " Это передача сведений соответствующих материалов и записи портала, а не отдельная проверка самого разрешительного документа.",
  " Это сообщения названных источников о долевом строительстве, а не самостоятельная проверка статуса проекта.",
  " Эти сведения относятся к новостям компании и не описывают условия предложения по Tumar Towers Oskemen.",
  " Эти записи приведены соответствующими источниками и сами по себе не устанавливают, как соотносятся адреса.",
  " Это наблюдение конкретной выдачи, а не независимое подтверждение содержания проекта или документов.",
  " Это сообщения источников о схеме, а не представленные здесь разрешительные документы.",
  " Это перечень из описания AN GROUPS; конкретные расстояния и перечень отдельных объектов в переданном материале не установлены.",
  " Это данные карточки предложений, а не подтверждение наличия каждого варианта на момент обращения.",
  " Это статусы и срок, сообщённые конкретными страницами, а не установленная фактическая дата завершения.",
  " Материал не поясняет, как эти даты соотносятся с другими сроками и статусами, приведёнными источниками.",
  " Это предложение продажи, не подтверждение внесения или получения денег.",
  " Это заявление рекламного источника, а не независимое официальное подтверждение стадии.",
];
function publicUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!/^(https?:)$/.test(url.protocol) || url.username || url.password) return null;
    if ([...url.searchParams.keys()].some(key => /token|secret|password|cookie|session|auth|api.?key|signature|credential/i.test(key))) return null;
    return url.href;
  } catch { return null; }
}

/** Encode only public source destinations, never an internal reader or attachment URL. */
export function sourceQrUrl(value: string | null): { url: string; caption: string } | null {
  const safe = publicUrl(value);
  if (!safe) return null;
  const url = new URL(safe), host = url.hostname.toLowerCase();
  if (isIP(host.replace(/^\[|\]$/g, "")) || !host.includes(".") || /(?:^|\.)(?:localhost|local|internal|test|invalid)$/u.test(host)) return null;
  return host === "map.gov4c.kz" && (safe.length > 500 || /wfs/iu.test(url.search))
    ? { url: "https://map.gov4c.kz/", caption: "QR: главная карты, не запись участка" }
    : { url: safe, caption: "QR: этот источник" };
}

/** Render only an ordinary reader's persisted snapshot. Chromium receives local data URIs, never source URLs. */
export async function renderProjectPdf({ project, materials, images, origin, capturedAt, reportStamp, onPdfPhase }: ProjectPdfSnapshot) {
  const started = performance.now();
  const report = project.report.report;
  const risk = report?.body.riskAssessment ?? report?.body.projectSnapshot?.risk ?? project.risk;
  const displayEdits: { original: string; display: string }[] = [];
  const display = (original: string) => {
    let result = original;
    for (const text of editorial) result = result.replaceAll(text, "");
    result = result.replaceAll("developerName", "застройщик").replaceAll("authorizedName", "уполномоченная компания");
    if (result !== original) displayEdits.push({ original, display: result });
    return result;
  };
  const sources: PdfSource[] = [];
  const byVersion = new Map<string, number>();
  const evidence = new Map<string, number>();
  const source = (input: Omit<PdfSource, "number">) => {
    const key = JSON.stringify([input.materialVersionId, input.sourceVersionId, input.url, input.readerUrl]);
    const existing = byVersion.get(key);
    if (existing) return existing;
    const number = sources.length + 1;
    byVersion.set(key, number);
    sources.push({ ...input, number });
    return number;
  };
  const materialSource = (material: Material, version: Material["versions"][number]) => source({ title: version.title || material.title,
    publisher: material.author || material.sourceName, url: publicUrl(material.url), materialVersionId: version.id, sourceVersionId: version.sourceVersionId,
    readerUrl: new URL(`/materials/${encodeURIComponent(material.id)}?version=${encodeURIComponent(version.id)}`, origin).href });
  const neededEvidence = new Set([...(risk?.factors.flatMap(factor => factor.evidenceIds) ?? []), ...project.deadlines.flatMap(item => item.evidenceIds),
    ...project.bases.flatMap(item => item.evidenceIds), ...project.parts.flatMap(part => [...part.deadlines, ...part.bases].flatMap(item => item.evidenceIds))]);
  for (const material of materials) for (const version of material.versions) {
    if (version.fragments.some(fragment => neededEvidence.has(fragment.id))) {
      const number = materialSource(material, version);
      for (const fragment of version.fragments) evidence.set(fragment.id, number);
    }
  }
  const cite = (numbers: number[]) => `<span class="citations">${[...new Set(numbers)].map(number => `<a href="${esc(sources[number - 1]!.readerUrl)}">[${num(number)}]</a>`).join(" ")}</span>`;
  const evidenceCite = (ids: string[]) => cite(ids.flatMap(id => evidence.has(id) ? [evidence.get(id)!] : []));
  type Claim = NonNullable<Project["overview"]>["sections"][number]["claims"][number];
  const claimHtml = (claim: Claim) => {
    const numbers = claim.sources.map(reference => source({ title: reference.title, publisher: reference.attribution || reference.sourceName, url: publicUrl(reference.sourceUrl),
      materialVersionId: reference.materialVersionId, sourceVersionId: reference.sourceVersionId,
      readerUrl: new URL(`/materials/${encodeURIComponent(reference.materialId)}?version=${encodeURIComponent(reference.materialVersionId)}`, origin).href }));
    return `<p class="claim">${esc(display(claim.text))} ${cite(numbers)}</p>`;
  };
  const linked = materials.filter(material => material.links.some(link => link.confirmed && link.subject.type === "project" && link.subject.id === project.id));
  const structured = linked.flatMap(material => {
    const version = material.versions.find(item => item.id === material.currentVersionId);
    return version ? readStructuredFacts({ sourceId: material.sourceId, ...version }).map(group => ({ material, version, group })) : [];
  });
  const passport: { label: string; value: string }[] = [];
  const addPassport = (label: string, value: string) => { if (!passport.some(row => row.label === label && row.value === value)) passport.push({ label, value }); };
  const factLabels: Record<string, string> = { developer: "Застройщик", authorized_company: "Уполномоченная компания", "objectData.no_of_floors": "Этажность", "parameter.count.of.floors": "Этажность", "building.floors": "Этажность",
    "objectData.ceiling_height": "Высота потолков", "parameter.ceilings.height": "Высота потолков", "building.ceiling_height": "Высота потолков", no_of_apartments: "Количество квартир", "parameter.count.of.apartments": "Количество квартир", "building.apartments": "Количество квартир" };
  const groupedPassport = new Map<string, string[]>();
  for (const { material, version, group } of structured) for (const fact of group.rows) {
    const label = factLabels[fact.key];
    if (!label) continue;
    const rawValue = structuredFactValue(fact, "ru");
    const floorNumber = Number(rawValue);
    const value = label === "Этажность" && /^\d+$/.test(rawValue)
      ? `${rawValue} ${floorNumber % 100 >= 11 && floorNumber % 100 <= 14 ? "этажей" : floorNumber % 10 === 1 ? "этаж" : floorNumber % 10 >= 2 && floorNumber % 10 <= 4 ? "этажа" : "этажей"}` : rawValue;
    const scope = group.kind === "building" || group.kind === "record" ? `${group.rows.find(row => row.key === "spot_number")?.value || structuredFactGroupTitle(group, "ru")}: ` : "";
    const formatted = `${esc(scope + value)} ${cite([materialSource(material, version)])}`;
    const values = groupedPassport.get(label) ?? [];
    if (!values.includes(formatted)) values.push(formatted);
    groupedPassport.set(label, values);
  }
  // The report's validated immutable source facts also cover records no longer at their current version.
  const reportFacts = report ? reportSourceFactViews(report, materials, "ru") : [];
  if (!groupedPassport.size) for (const group of reportFacts) {
    const versionId = new URL(group.href, origin).searchParams.get("version");
    const material = materials.find(item => item.versions.some(version => version.id === versionId));
    const version = material?.versions.find(item => item.id === versionId);
    if (!material || !version) continue;
    for (const section of group.sections) for (const row of section.rows) {
      if (!/^(Застройщик|Уполномоченная компания|Количество этажей|Высота потолков|Количество квартир)/.test(row.label)) continue;
      const label = row.label === "Количество этажей" ? "Этажность" : row.label.replace(/, м$/, "");
      const values = groupedPassport.get(label) ?? [];
      const formatted = `${esc(row.value)} ${cite([materialSource(material, version)])}`;
      if (!values.includes(formatted)) values.push(formatted);
      groupedPassport.set(label, values);
    }
  }
  if (project.companyName && !groupedPassport.has("Застройщик")) addPassport("Застройщик", esc(project.companyName));
  const stageNames = { announced: "Анонсирован", design: "Проектируется", construction: "Строится", paused: "Приостановлен", commissioned: "Введён в эксплуатацию", cancelled: "Отменён", unknown: "Не установлен" };
  if (project.stage !== "unknown") addPassport("Статус", esc(stageNames[project.stage]));
  else for (const { material, version, group } of structured) for (const fact of group.rows.filter(row => row.key === "stateText")) addPassport("Статус по источнику", `${esc(fact.value)} ${cite([materialSource(material, version)])}`);
  for (const [label, values] of groupedPassport) addPassport(label, values.join("; "));
  const deadlines = [...new Map([...project.deadlines, ...project.parts.flatMap(part => part.deadlines)].map(item => [item.id, item])).values()];
  for (const deadline of deadlines) {
    const label = { advertised: "Заявленный срок", project: "Проектный срок", revised: "Перенесённый срок", actual: "Фактическая сдача" }[deadline.kind];
    const scope = deadline.partIds.map(id => project.parts.find(part => part.id === id)?.name).filter(Boolean).join(", ");
    addPassport(label, `${scope ? `${esc(scope)}: ` : ""}${esc(date(deadline.date.value))}${deadline.date.end ? ` — ${esc(date(deadline.date.end))}` : ""} ${evidenceCite(deadline.evidenceIds)}`);
  }
  const permitFacts = report ? reportSourceFactViews(report, materials, "ru", undefined, undefined, ["basicData.warranty_number"]) : [];
  const permits = permitFacts.flatMap(group => {
    const versionId = new URL(group.href, origin).searchParams.get("version");
    const material = materials.find(item => item.versions.some(version => version.id === versionId));
    const version = material?.versions.find(item => item.id === versionId);
    if (!material || !version) return [];
    const authority = reportFacts.find(item => item.id === group.id)?.sections.flatMap(section => section.rows).find(row => row.label === "Основание в источнике")?.value;
    return group.sections.flatMap(section => section.rows.map(row => ({ value: row.value,
      html: `${esc(authority || "Номер в источнике")}: ${esc(row.value)} ${cite([materialSource(material, version)])}` })));
  });
  const factorDetails: { title: string; html: string }[] = [];
  const factors = risk?.factors.map(factor => {
    const reference = factor.code === "R1" && factor.state === "unknown" && permits.length;
    let detail = reference ? permits.map(item => item.html).join("; ") : factor.state === "unknown" ? "—" : `${esc(display(factor.explanation))} ${evidenceCite(factor.evidenceIds)}`;
    if (detail.length > 800) {
      factorDetails.push({ title: `${factor.code}, ${names[factor.code]}`, html: `<p class="claim" id="factor-${factor.code}">${detail}</p>` });
      detail = `<a href="#factor-${factor.code}">Обоснование ${factor.code}</a> ${evidenceCite(factor.evidenceIds)}`;
    }
    return `<tr data-factor="${factor.code}" data-state="${factor.state}" class="${factor.state === "confirmed" ? "confirmed" : reference ? "permission-reference" : ""}"><td class="code">${factor.code}</td><td class="name">${names[factor.code]}</td><td class="state">${reference ? permits.map(item => esc(item.value)).join("; ") : states[factor.state]}</td><td class="weight">${factor.weight}</td><td>${detail}</td></tr>`;
  }).join("") ?? "";
  const hero = images.find(image => image.category === "exterior") ?? images.findLast(image => image.category === "render") ?? images[0];
  const imageSources = new Map<string, number[]>();
  const imageHtml = (image: ProjectPdfImage, className = "") => {
    const numbers = image.origins.map(item => source({ title: image.category === "render" ? "Рендер проекта" : "Изображение проекта", publisher: item.sourceName, url: publicUrl(item.sourceUrl), readerUrl: new URL(`/projects/${encodeURIComponent(project.id)}?tab=images`, origin).href }));
    imageSources.set(image.id, numbers);
    return `<img class="${className}" data-project-image="${esc(image.id)}" src="${esc(image.dataUri)}" alt="${image.category === "render" ? "Рендер проекта" : "Изображение проекта"}">`;
  };
  const imageCaption = (image: ProjectPdfImage) => `${image.category === "render" ? "Рендер" : "Изображение"}, ${esc([...new Set(image.origins.flatMap(item => publicUrl(item.sourceUrl) ? [new URL(item.sourceUrl!).hostname] : []))].join(", "))} ${cite(imageSources.get(image.id) ?? [])}`;
  const photoBands: string[] = [];
  const contextual = images.filter(image => image !== hero);
  for (let index = 0; index < contextual.length; index += 2) {
    const first = contextual[index]!;
    const second = contextual[index + 1];
    photoBands.push(`<figure class="landscape">${imageHtml(first)}<figcaption>${imageCaption(first)}${second ? `${imageHtml(second, "context-detail")}<span>${imageCaption(second)}</span>` : ""}</figcaption></figure>`);
  }
  const bodyGroups: { title: string; blocks: string[] }[] = [];
  const addSection = (group: number, title: string, paragraphs: string[]) => {
    if (!paragraphs.length) return;
    bodyGroups[group] ??= { title: group === 0 ? "Проект и его характеристики" : "Предложение и основания для проверки", blocks: [] };
    bodyGroups[group]!.blocks.push(`<section class="summary-section"><h3>${esc(display(title))}</h3>${paragraphs[0]}</section>`, ...paragraphs.slice(1));
  };
  if (project.overview) {
    for (const section of project.overview.sections) addSection(/цен|предлож|оплат|состояни|срок|документ|сообщ|расхожд/iu.test(section.title) ? 1 : 0, section.title, section.claims.map(claimHtml));
    addSection(1, "Расхождения в источниках", project.overview.contradictions.map(claimHtml));
  } else {
    if (project.description) addSection(0, "Сведения о проекте", [`<p class="claim">${esc(display(project.description))}</p>`]);
    for (const { material, version, group } of structured) addSection(0, structuredFactGroupTitle(group, "ru"), group.rows.flatMap(row => {
      const label = structuredFactLabel(row.key, "ru");
      return label ? [`<p class="claim"><strong>${esc(label)}:</strong> ${esc(structuredFactValue(row, "ru"))} ${cite([materialSource(material, version)])}</p>`] : [];
    }));
    for (const group of reportFacts) addSection(0, group.title, group.sections.flatMap(section => section.rows.map(row => `<p class="claim"><strong>${esc(row.label)}:</strong> ${esc(row.value)} <a href="${esc(new URL(group.href, origin).href)}">${esc(group.publisher)}</a></p>`)));
  }
  for (const detail of factorDetails) addSection(1, detail.title, [detail.html]);
  const passportRows = passport.map(row => `<div><dt>${esc(row.label)}</dt><dd>${row.value}</dd></div>`);
  const coverRows = passportRows.splice(0, 7);
  if (passportRows.length) addSection(0, "Паспорт, продолжение", passport.slice(7).map(row => `<p class="claim"><strong>${esc(row.label)}:</strong> ${row.value}</p>`));
  const zoneLabels = { green: "Зелёная зона", yellow: "Жёлтая зона", red: "Красная зона" };
  const ruleDate = risk?.rulesVersion.match(/(\d{4}-\d{2}-\d{2})$/)?.[1];
  const assessment = risk ? `<section class="assessment zone-${risk.zone}" data-score="${risk.score}" data-zone="${risk.zone}" style="position:relative;min-height:41.1mm;padding-right:52mm"><div class="assessment-top"><div class="score">${risk.score} <small>баллов</small></div><div><div class="score-label">${zoneLabels[risk.zone]}</div><div class="assessment-date">Расчёт ${esc(date(risk.calculatedAt))}, Алматы</div></div></div>${ruleDate ? `<p>Правила оценки от ${esc(date(ruleDate).replace(/ г\.$/, " года"))}.</p>` : ""}<div class="assessment-stamp-zone" style="position:absolute;top:2mm;right:4mm;width:44.1mm;height:37mm"></div></section>` : `<p class="claim">Сохранённая оценка отсутствует.</p>`;
  const factorTable = (rows: string) => `<div class="factor-heading"><h2>Оценка R1–R6</h2></div><table class="factors"><thead><tr><th>Код</th><th>Фактор</th><th>Состояние оценки</th><th>Вес</th><th>Сведения по фактору</th></tr></thead><tbody>${rows}</tbody></table>`;
  const coverImage = hero ? imageHtml(hero) : "";
  const cover = `<div class="kicker">Справка о жилом комплексе</div><h1>${esc(project.name)}</h1><div class="subline">${esc(project.address || project.city)}</div><div class="hero${hero ? "" : " no-image"}"><div><h3>Краткий паспорт</h3><dl class="passport">${coverRows.join("")}</dl></div>${hero ? `<figure>${coverImage}<figcaption>${imageCaption(hero)}</figcaption></figure>` : ""}</div>${assessment}${factors ? factorTable(factors) : ""}`;
  const sourceCards: string[] = [];
  for (const item of sources) {
    const host = item.url ? new URL(item.url).hostname : "";
    const title = host.endsWith("instagram.com") ? `Instagram, ${/^Video by (.+)$/.exec(item.title)?.[1] || (item.publisher.startsWith("Страницы ЖК") ? project.name : item.publisher)}`
      : /^[a-f0-9]{24,}/i.test(item.title) ? `Документ${host ? ` на ${host}` : ""}` : item.title.length > 110 ? `${item.title.slice(0, 107)}…` : item.title;
    const destination = sourceQrUrl(item.url);
    item.qrUrl = destination?.url;
    let qr = "";
    let size = 30;
    if (item.qrUrl) {
      item.modules = QRCode.create(item.qrUrl, { errorCorrectionLevel: "M" }).modules.size;
      size = Math.max(30, (item.modules + 8) * .35);
      const encoded = await QRCode.toDataURL(item.qrUrl, { errorCorrectionLevel: "M", margin: 4, scale: 8 });
      qr = `<div><a href="${esc(item.qrUrl)}"><img class="qr" data-source="${item.number}" style="width:${size}mm;height:${size}mm" src="${encoded}" alt="QR источника ${num(item.number)}"></a><div class="qr-caption">${esc(destination!.caption)}</div></div>`;
    }
    sourceCards.push(`<article class="source-card" style="--qr-size:${size}mm"><div><div class="source-number">ИСТОЧНИК ${num(item.number)}</div><div class="source-title">${esc(display(title).replaceAll("·", ","))}</div><div class="source-context">${esc((item.publisher.startsWith("Страницы ЖК") ? host : item.publisher).replaceAll("·", ","))}</div>${item.url ? `<a class="source-link" href="${esc(item.url)}">Открыть исходную страницу</a><br>` : ""}<a class="source-link" href="${esc(item.readerUrl)}">Сохранённая версия</a></div>${qr}</article>`);
  }
  const publicDir = existsSync(resolve("public/identity/saq-qurylys-crest.svg")) ? resolve("public") : resolve("apps/web/public");
  const styles = await readFile(join(publicDir, "../lib/project-pdf.css"), "utf8");
  let fonts = await readFile(join(publicDir, "fonts/fonts.css"), "utf8");
  for (const filename of new Set([...fonts.matchAll(/url\(([^)]+)\)/g)].map(match => match[1]!))) fonts = fonts.replaceAll(`url(${filename})`, `url(${uri("font/woff2", await readFile(join(publicDir, "fonts", filename)))})`);
  const logo = uri("image/svg+xml", await readFile(join(publicDir, "identity/saq-qurylys-mark.svg")));
  const owl = uri("image/svg+xml", await readFile(join(publicDir, "identity/saq-qurylys-crest.svg")));
  onPdfPhase?.("stamp");
  const artwork = await reportStampSvg(reportStamp);
  const stampMarkup = `<img class="report-stamp" src="${uri("image/svg+xml", Buffer.from(artwork))}" alt="Визуальный штамп экспорта" style="position:absolute;width:31.16mm;height:31.16mm;transform-origin:top left;z-index:3">`;
  const header = `<header class="header"><div class="brand"><img src="${logo}" alt="Логотип SAQ QURYLYS"><span class="wordmark">saq qurylys</span></div><div class="header-meta">${esc(project.name.length > 90 ? `${project.name.slice(0, 87)}…` : project.name)}<br><span class="subtitle"></span><br>Срез данных ${esc(new Intl.DateTimeFormat("ru-RU", { timeZone: "Asia/Almaty", dateStyle: "short" }).format(new Date(capturedAt)))}</div></header>`;
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${esc(project.name)} — SAQ QURYLYS</title><style>${fonts}\n${styles}</style></head><body><template id="page-template"><section class="sheet"><img class="watermark" src="${owl}" alt="">${header}<main class="content"></main><footer class="footer"><span>SAQ QURYLYS</span><span class="page-number"></span></footer></section></template><div id="saved-cover">${cover}</div><div id="saved-groups">${bodyGroups.filter(Boolean).map(group => `<section data-title="${esc(group.title)}">${group.blocks.join("")}</section>`).join("")}</div><div id="saved-photos">${photoBands.join("")}</div><div id="saved-sources">${sourceCards.join("")}</div><div id="saved-stamp" hidden>${stampMarkup}</div></body></html>`;
  const browser = await chromium.launch({ headless: true });
  let networkAttempts = 0;
  try {
    const tab = await browser.newPage({ viewport: { width: 794, height: 1123 }, serviceWorkers: "block" });
    await tab.route("**/*", async route => { networkAttempts++; await route.abort(); });
    await tab.setContent(html, { waitUntil: "load" });
    await tab.emulateMedia({ media: "print" });
    await tab.evaluate(async () => {
      // Hidden saved sections have not requested Cyrillic font subsets yet.
      // Measure only after every used face has loaded the actual document glyphs.
      const text = `${document.body.textContent ?? ""} SAQ QURYLYS Қазақ 0123456789`;
      await Promise.all(['10pt "Golos Text"', '500 10pt "Golos Text"', '600 10pt "Golos Text"', '700 23pt "Golos Text"', '19pt "PT Serif"', '700 27pt "PT Serif"'].map(font => document.fonts.load(font, text)));
      await document.fonts.ready;
      await Promise.all([...document.images].map(image => image.decode()));
    });
    await tab.evaluate(String.raw`(() => {
      const template = document.querySelector('#page-template');
      const photos = [...document.querySelector('#saved-photos').children];
      const page = (subtitle, className = '') => {
        const sheet = template.content.firstElementChild.cloneNode(true); sheet.classList.add(...className.split(' ').filter(Boolean));
        sheet.querySelector('.subtitle').textContent = subtitle; document.body.append(sheet); return sheet;
      };
      const fits = sheet => {
        const bounds = sheet.getBoundingClientRect(), footer = sheet.querySelector('footer').getBoundingClientRect();
        return [...sheet.querySelector('main').querySelectorAll('*')].every(element => { const r = element.getBoundingClientRect(); return !r.width || !r.height || r.left >= bounds.left + 48 && r.right <= bounds.right - 48 && r.bottom <= footer.top - 4; });
      };
      const cover = page('Паспорт и оценка'); cover.querySelector('main').append(...document.querySelector('#saved-cover').children);
      const overflowFactors = [];
      while (!fits(cover) && cover.querySelector('.factors tbody')?.children.length) {
        const row = cover.querySelector('.factors tbody').lastElementChild;
        overflowFactors.unshift(row); row.remove();
      }
      if (cover.querySelector('.factors tbody') && !cover.querySelector('.factors tbody').children.length) { cover.querySelector('.factors').remove(); cover.querySelector('.factor-heading').remove(); }
      const overflowPassport = [];
      while (!fits(cover) && cover.querySelector('.passport').children.length) { const row = cover.querySelector('.passport').lastElementChild; overflowPassport.unshift(row); row.remove(); }
      if (!fits(cover)) throw new Error('Паспорт не помещается на A4');
      let factorPage;
      for (const row of overflowFactors) {
        if (!factorPage) { factorPage = page('Оценка R1–R6'); const table = document.createElement('table'); table.className = 'factors'; table.innerHTML = '<thead><tr><th>Код</th><th>Фактор</th><th>Состояние оценки</th><th>Вес</th><th>Сведения по фактору</th></tr></thead><tbody></tbody>'; factorPage.querySelector('main').append(table); }
        factorPage.querySelector('tbody').append(row);
        if (!fits(factorPage)) { row.remove(); factorPage = page('Оценка R1–R6'); const table = document.createElement('table'); table.className = 'factors'; table.innerHTML = '<tbody></tbody>'; factorPage.querySelector('main').append(table); table.querySelector('tbody').append(row); if (!fits(factorPage)) throw new Error('Строка оценки не помещается на A4'); }
      }
      const groups = [...document.querySelector('#saved-groups').children];
      if (overflowPassport.length) { const group = document.createElement('section'); group.dataset.title = 'Паспорт, продолжение'; for (const row of overflowPassport) { const paragraph = document.createElement('p'); paragraph.className = 'claim'; paragraph.innerHTML = '<strong>' + row.querySelector('dt').innerHTML + ':</strong> ' + row.querySelector('dd').innerHTML; group.append(paragraph); } groups.unshift(group); }
      let spread = 0;
      const bodyPage = (title, withPhoto = true) => {
        const sheet = page('Сведения о проекте', 'body-page'); spread++;
        sheet.querySelector('main').innerHTML = '<div class="kicker">Сведения о проекте</div><div class="spread-title"><span class="number">' + String(spread).padStart(2, '0') + '</span><h2></h2></div><div class="summary-columns"></div>';
        sheet.querySelector('h2').textContent = title;
        if (withPhoto && photos.length) sheet.querySelector('main').append(photos.shift());
        return sheet;
      };
      const fitsBody = sheet => {
        if (!fits(sheet)) return false;
        const columns = sheet.querySelector('.summary-columns'), photo = sheet.querySelector('.landscape');
        return columns.getBoundingClientRect().bottom <= (photo ? photo.getBoundingClientRect().top - 10 : sheet.querySelector('main').getBoundingClientRect().bottom);
      };
      const splitParagraph = (sheet, block) => {
        const text = block.querySelector('p') || block;
        text.style.breakInside = 'auto';
        if (fitsBody(sheet)) return null;
        const nodes = [...text.childNodes].filter(node => node.nodeType === Node.TEXT_NODE);
        if (nodes.length !== 1) throw new Error('Сохранённый абзац не помещается на A4');
        const node = nodes[0], original = node.textContent, words = original.match(/\S+\s*/g) || [];
        let lo = 1, hi = words.length - 1, best = 0;
        while (lo <= hi) { const mid = (lo + hi) >> 1; node.textContent = words.slice(0, mid).join(''); if (fitsBody(sheet)) { best = mid; lo = mid + 1; } else hi = mid - 1; }
        if (!best) throw new Error('Сохранённый абзац не помещается на A4');
        const remainder = document.createElement('p'); remainder.className = 'claim'; remainder.append(document.createTextNode(words.slice(best).join('')));
        const citations = text.querySelector('.citations'); if (citations) remainder.append(citations.cloneNode(true)); node.textContent = words.slice(0, best).join(''); return remainder;
      };
      for (const group of groups) {
        let sheet = bodyPage(group.dataset.title), columns = sheet.querySelector('.summary-columns');
        const blocks = [...group.children];
        while (blocks.length) {
          const block = blocks.shift(); columns.append(block);
          if (fitsBody(sheet)) continue;
          block.remove();
          if (columns.children.length) { sheet = bodyPage(group.dataset.title); columns = sheet.querySelector('.summary-columns'); columns.append(block); }
          else columns.append(block);
          if (!fitsBody(sheet)) {
            const remainder = splitParagraph(sheet, block);
            if (remainder) { blocks.unshift(remainder); sheet = bodyPage(group.dataset.title); columns = sheet.querySelector('.summary-columns'); }
          }
        }
      }
      let imagePage;
      while (photos.length) {
        if (!imagePage) { imagePage = bodyPage('Изображения проекта', false); imagePage.classList.add('image-page'); }
        const photo = photos.shift(); imagePage.querySelector('main').append(photo);
        if (!fits(imagePage)) { photo.remove(); imagePage = bodyPage('Изображения проекта', false); imagePage.classList.add('image-page'); imagePage.querySelector('main').append(photo); }
      }
      let sourcePage, sourceGrid;
      for (const card of [...document.querySelector('#saved-sources').children]) {
        if (!sourcePage) { sourcePage = page('Источники и QR-коды'); sourcePage.querySelector('main').innerHTML = '<div class="kicker">Первоисточники</div><h2>Источники и QR-коды</h2><div class="source-grid"></div>'; sourceGrid = sourcePage.querySelector('.source-grid'); }
        sourceGrid.append(card);
        if (!fits(sourcePage)) { card.remove(); sourcePage = page('Источники и QR-коды'); sourcePage.querySelector('main').innerHTML = '<div class="kicker">Первоисточники</div><h2>Источники и QR-коды</h2><div class="source-grid"></div>'; sourceGrid = sourcePage.querySelector('.source-grid'); sourceGrid.append(card); if (!fits(sourcePage)) throw new Error('Карточка источника не помещается на A4'); }
      }
      for (const id of ['saved-cover', 'saved-groups', 'saved-photos', 'saved-sources']) document.getElementById(id).remove();
      const sheets = [...document.querySelectorAll('.sheet')]; for (const [index, sheet] of sheets.entries()) { sheet.dataset.page = index + 1; sheet.querySelector('.page-number').textContent = (index + 1) + ' из ' + sheets.length; }
    })()`);
    await tab.evaluate(async () => { await Promise.all([...document.images].map(image => image.decode())); });
    const stampZones = await tab.evaluate(() => {
      const sheets = [...document.querySelectorAll<HTMLElement>(".sheet")];
      const pxPerMm = sheets[0]!.getBoundingClientRect().width / 210;
      const cover = sheets[0]!;
      const coverPage = cover.getBoundingClientRect();
      const coverRect = cover.querySelector(".assessment-stamp-zone")?.getBoundingClientRect();
      const first = coverRect ? { x: 0, y: 0, width: coverRect.width / pxPerMm, height: coverRect.height / pxPerMm } : null;
      const last = sheets[sheets.length - 1]!;
      const page = last.getBoundingClientRect();
      const content = last.querySelector("main")!;
      const footer = last.querySelector("footer")!.getBoundingClientRect();
      const lastTextBottom = Math.max(content.getBoundingClientRect().top, ...[...content.children].map(element => element.getBoundingClientRect().bottom));
      const y = (lastTextBottom - page.top) / pxPerMm + 3;
      const bottom = (footer.top - page.top) / pxPerMm - 3;
      const height = bottom - y;
      const final = height >= 44.1
        ? { x: 13, y, width: 184, height, dedicated: false }
        : { x: 13, y: 230, width: 184, height: 50, dedicated: true };
      return { first, final };
    });
    onPdfPhase?.("stamp");
    const firstPlacement = stampZones.first ? await stampPlacement(reportStamp, stampZones.first) : null;
    const finalPlacement = await stampPlacement(reportStamp, stampZones.final);
    const placement = firstPlacement ? { ...finalPlacement, angle: firstPlacement.angle } : finalPlacement;
    await tab.evaluate(({ firstPlacement, placement, stampZones }) => {
      if (firstPlacement) {
        const firstZone = document.querySelector<HTMLElement>(".assessment-stamp-zone")!;
        const firstStamp = document.querySelector<HTMLImageElement>("#saved-stamp img")!.cloneNode(true) as HTMLImageElement;
        firstStamp.style.left = `${firstPlacement.x}mm`;
        firstStamp.style.top = `${firstPlacement.y}mm`;
        firstStamp.style.transform = `rotate(${firstPlacement.angle}deg)`;
        firstZone.append(firstStamp);
      }
      let sheet = [...document.querySelectorAll<HTMLElement>(".sheet")].at(-1)!;
      if (stampZones.final.dedicated) {
        const template = document.querySelector<HTMLTemplateElement>("#page-template")!;
        sheet = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
        sheet.classList.add("stamp-only");
        sheet.querySelector(".subtitle")!.textContent = "Визуальный штамп экспорта";
        sheet.querySelector(".watermark")!.remove();
        document.body.append(sheet);
      }
      const stamp = document.querySelector<HTMLImageElement>("#saved-stamp img")!.cloneNode(true) as HTMLImageElement;
      stamp.style.left = `${placement.x}mm`;
      stamp.style.top = `${placement.y}mm`;
      stamp.style.transform = `rotate(${placement.angle}deg)`;
      document.querySelector("#saved-stamp")!.remove();
      const sheets = [...document.querySelectorAll<HTMLElement>(".sheet")];
      for (const [index, page] of sheets.entries()) {
        page.dataset.page = String(index + 1);
        page.querySelector(".page-number")!.textContent = `${index + 1} из ${sheets.length}`;
      }
    }, { firstPlacement, placement, stampZones });
    onPdfPhase?.("render");
    const layout = await tab.evaluate(String.raw`(() => {
      const rect = element => { const r = element.getBoundingClientRect(); return { x:r.x,y:r.y,width:r.width,height:r.height,bottom:r.bottom,right:r.right }; };
      return { pages: [...document.querySelectorAll('.sheet')].map(sheet => { const page = rect(sheet), footer = rect(sheet.querySelector('footer')); return { number:Number(sheet.dataset.page), rect:page, outside:[...sheet.querySelectorAll('main *,header *, .report-stamp')].filter(element=> { const r=rect(element); return r.width>0 && r.height>0 && (r.x<page.x+47 || r.right>page.right-47 || r.bottom>footer.y-3); }).length }; }), qrs:[...document.querySelectorAll('.qr')].map(element=>({number:Number(element.dataset.source),page:Number(element.closest('.sheet').dataset.page),rect:rect(element),pageRect:rect(element.closest('.sheet'))})), factorStates:[...document.querySelectorAll('[data-factor]')].map(element=>({code:element.dataset.factor,state:element.dataset.state})), images:[...document.querySelectorAll('[data-project-image]')].map(element=>({id:element.dataset.projectImage,page:Number(element.closest('.sheet').dataset.page),contextDetail:element.classList.contains('context-detail'),rect:rect(element),naturalWidth:element.naturalWidth,naturalHeight:element.naturalHeight,objectFit:getComputedStyle(element).objectFit})), fonts:{golos:document.fonts.check('10pt "Golos Text"'),serif:document.fonts.check('700 16pt "PT Serif"')} };
    })()`) as { pages: { number: number; rect: { x: number; y: number; width: number; height: number }; outside: number }[]; qrs: { number: number; page: number; rect: { x: number; y: number; width: number; height: number }; pageRect: { x: number; y: number; width: number; height: number } }[]; factorStates: { code: string; state: string }[]; images: { id: string; page: number; contextDetail: boolean; rect: { x: number; y: number; width: number; height: number }; naturalWidth: number; naturalHeight: number; objectFit: string }[]; fonts: { golos: boolean; serif: boolean } };
    if (networkAttempts || !layout.fonts.golos || !layout.fonts.serif || layout.pages.some(page => page.outside)) throw new Error("Нарушены границы или загрузка шрифтов локального PDF");
    const pdf = await tab.pdf({ format: "A4", printBackground: true, preferCSSPageSize: true, displayHeaderFooter: false, tagged: true, outline: true });
    return { pdf, html: await tab.content(), layout, sources, displayEdits, networkAttempts, durationMs: Math.round(performance.now() - started) };
  } finally { await browser.close(); }
}

