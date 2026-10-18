import type { AnalysisScope, EvidenceCitation, EvidenceFragment, SourceFact, SourceFactGroup } from "./types.js";
import { redactSensitiveText } from "./validation.js";

/** Tool-extracted web post, not a native structured registry response. Shared with browser readers. */
export const INSTAGRAM_POST_TYPE = "application/vnd.saq.instagram-post+json";

type Language = "ru" | "kk";
type FieldLabel = readonly [string, string];
const fields: Record<string, FieldLabel> = {
  "payment_offer": ["Предложение оплаты или платного бронирования", "Төлем немесе ақылы брондау ұсынысы"],
  "progress.readyPercent": ["Готовность, %", "Дайындық, %"],
  "progress.measuredAt": ["Дата измерения готовности", "Дайындықты өлшеу күні"],
  "progress.metricLabel": ["Показатель готовности", "Дайындық көрсеткіші"],
  "progress.denominatorLabel": ["Что принято за 100%", "100% ретінде не алынған"],
  "progress.objectLabel": ["Объект измерения", "Өлшеу нысаны"],
  "progress.partLabel": ["Часть объекта", "Нысан бөлігі"],
  "progress.attributionLabel": ["Источник измерения или заявления", "Өлшеу немесе мәлімдеме көзі"],
  "progress.role": ["Роль источника измерения", "Өлшеу көзінің рөлі"],
  "basicData.name": ["Название объекта", "Нысан атауы"],
  "basicData.address": ["Адрес объекта", "Нысан мекенжайы"],
  "basicData.warranty_number": ["Номер разрешения или гарантии в источнике", "Дереккөздегі рұқсат немесе кепілдік нөмірі"],
  "basicData.authority.name": ["Основание в источнике", "Дереккөздегі негіз"],
  "basicData.act_number": ["Номер акта ввода в источнике", "Дереккөздегі пайдалануға беру актісінің нөмірі"],
  "basicData.act_registration_number": ["Регистрационный номер акта", "Актінің тіркеу нөмірі"],
  "basicData.name_of_stb.name_ru": ["Банк, указанный источником", "Дереккөзде көрсетілген банк"],
  "basicData.name_of_stb.name_kz": ["Банк, указанный источником на казахском", "Дереккөзде қазақша көрсетілген банк"],
  "locationData.cadastral_number": ["Кадастровый номер", "Кадастрлық нөмір"],
  "objectData.no_of_houses": ["Количество зданий", "Ғимараттар саны"],
  "objectData.no_of_floors": ["Количество этажей", "Қабаттар саны"],
  "objectData.comfort_class": ["Класс жилья", "Тұрғын үй класы"],
  "objectData.ceiling_height": ["Высота потолков, м", "Төбе биіктігі, м"],
  "objectData.building_type": ["Тип здания", "Ғимарат түрі"],
  "objectData.wall_filling": ["Материал стен", "Қабырға материалы"],
  "objectData.facade_finishing": ["Отделка фасада", "Қасбет әрлеуі"],
  "objectData.first_floor_non_residential": ["Нежилой первый этаж", "Тұрғын емес бірінші қабат"],
  "objectData.is_commercial": ["Коммерческие помещения", "Коммерциялық үй-жайлар"],
  "objectData.number_of_entrances": ["Количество подъездов", "Кіреберістер саны"],
  "objectData.bike_lanes": ["Велодорожки", "Веложолдар"],
  "objectData.playgrounds": ["Детские площадки", "Балалар алаңдары"],
  "objectData.sports_fields": ["Спортивные площадки", "Спорт алаңдары"],
  "objectData.garbage_collection_sites_field": ["Места сбора отходов", "Қоқыс жинау орындары"],
  "objectData.amount_of_parking_places": ["Количество парковочных мест", "Тұрақ орындарының саны"],
  "objectData.amount_of_guest_places_in_the_local_area": ["Гостевые парковочные места", "Қонақтарға арналған тұрақ орындары"],
  "objectData.ramp": ["Пандусы", "Пандустар"],
  "objectData.invalid_lifts": ["Лифты для маломобильных людей", "Қозғалысы шектеулі адамдарға арналған лифтілер"],
  "objectData.passenger_elevators_in_the_entrance": ["Пассажирские лифты", "Жолаушылар лифтілері"],
  "objectData.freight_elevators_at_the_entrance": ["Грузовые лифты", "Жүк лифтілері"],
  spot_number: ["Здание или очередь", "Ғимарат немесе кезек"],
  interior_finishing: ["Отделка квартир", "Пәтер әрлеуі"],
  no_of_apartments: ["Количество квартир", "Пәтерлер саны"],
  no_of_apartments_sold: ["Продано квартир по данным источника", "Дереккөз бойынша сатылған пәтерлер"],
  developer: ["Застройщик", "Құрылыс салушы"],
  authorized_company: ["Уполномоченная компания", "Уәкілетті компания"],
  general_contractor: ["Генеральный подрядчик", "Бас мердігер"],
  customer: ["Заказчик", "Тапсырыс беруші"],
  designer_supervisor: ["Авторский надзор", "Авторлық қадағалау"],
  technical_supervisor: ["Технический надзор", "Техникалық қадағалау"],
  issued_at: ["Дата выдачи основания", "Негіздің берілген күні"],
  source_reported_start: ["Начало строительства по данным источника", "Дереккөз бойынша құрылыс басталуы"],
  planned_completion: ["Плановое завершение строительства", "Құрылыстың жоспарлы аяқталуы"],
  commissioning_act_date: ["Дата акта ввода в источнике", "Дереккөздегі пайдалануға беру актісінің күні"],
  act_registered_at: ["Дата регистрации акта", "Актінің тіркелген күні"],
  company_registered_at: ["Дата регистрации компании", "Компанияның тіркелген күні"],
  source_modified_at: ["Изменено в источнике", "Дереккөзде өзгертілгені"],
  dataset_loaded_at: ["Дата загрузки среза", "Деректер кесіндісін жүктеу күні"],
  published_at: ["Дата публикации", "Жарияланған күні"],
  source_date: ["Дата в источнике", "Дереккөздегі күн"],
  bin: ["БИН", "БСН"],
  name: ["Наименование", "Атауы"],
  title: ["Наименование", "Атауы"],
  address: ["Адрес", "Мекенжай"],
  nameru: ["Наименование на русском", "Орысша атауы"],
  namekz: ["Наименование на казахском", "Қазақша атауы"],
  datereg: ["Дата регистрации", "Тіркелген күні"],
  okedru: ["Вид деятельности на русском", "Орысша қызмет түрі"],
  okedkz: ["Вид деятельности на казахском", "Қазақша қызмет түрі"],
  statusru: ["Статус в реестре на русском", "Тізілімдегі орысша мәртебесі"],
  statuskz: ["Статус в реестре на казахском", "Тізілімдегі қазақша мәртебесі"],
  id: ["Номер записи в источнике", "Дереккөздегі жазба нөмірі"],
  object_name: ["Название объекта", "Нысан атауы"],
  builder_name: ["Застройщик", "Құрылыс салушы"],
  auth_org_name: ["Уполномоченная компания", "Уәкілетті компания"],
  address_name: ["Адрес объекта", "Нысан мекенжайы"],
  number: ["Номер разрешения или гарантии в источнике", "Дереккөздегі рұқсат немесе кепілдік нөмірі"],
  date_start: ["Начало строительства по данным источника", "Дереккөз бойынша құрылыс басталуы"],
  date_end: ["Плановое завершение строительства", "Құрылыстың жоспарлы аяқталуы"],
  time_modif: ["Изменено в источнике", "Дереккөзде өзгертілгені"],
  sdu_load_date: ["Дата загрузки среза", "Деректер кесіндісін жүктеу күні"],
  region: ["Город или регион", "Қала немесе өңір"],
  stateText: ["Статус строительства в источнике", "Дереккөздегі құрылыс мәртебесі"],
  priceSquareFrom: ["Минимальная цена за м² в источнике", "Дереккөздегі бір м² ең төмен баға"],
  nativeId: ["Номер карточки в источнике", "Дереккөздегі карточка нөмірі"],
  cadastralId: ["Кадастровый номер", "Кадастрлық нөмір"],
  purpose: ["Назначение", "Мақсаты"],
  purposeKk: ["Назначение", "Мақсаты"],
  polygonAreaM2: ["Площадь контура по расчёту, м²", "Контурдың есептелген ауданы, м²"],
  statedAreaM2: ["Площадь, указанная в источнике, м²", "Дереккөзде көрсетілген аудан, м²"],
  "commercial.price": ["Цена в источнике", "Дереккөздегі баға"],
  "commercial.deposit": ["Первоначальный взнос в источнике", "Дереккөздегі бастапқы жарна"],
  "commercial.installment": ["Рассрочка в источнике", "Дереккөздегі бөліп төлеу"],
  "commercial.mortgage": ["Ипотека в источнике", "Дереккөздегі ипотека"],
  "commercial.rate": ["Ставка в источнике", "Дереккөздегі мөлшерлеме"],
  "building.floors": ["Количество этажей", "Қабаттар саны"],
  "building.apartments": ["Количество квартир", "Пәтерлер саны"],
  "building.ceiling_height": ["Высота потолков, м", "Төбе биіктігі, м"],
  "building.class": ["Класс жилья", "Тұрғын үй класы"],
  "layout.planned_completion": ["Плановая сдача в описании планировки", "Жоспарлама сипаттамасындағы жоспарлы мерзім"],
  "parameter.housingClass": ["Класс жилья", "Тұрғын үй класы"],
  "parameter.count.of.floors": ["Количество этажей", "Қабаттар саны"],
  "parameter.ceilings.height": ["Высота потолков", "Төбе биіктігі"],
  "parameter.home.type": ["Тип здания", "Ғимарат түрі"],
  "parameter.facing.type": ["Отделка", "Әрлеу"],
  "parameter.count.of.apartments": ["Количество квартир", "Пәтерлер саны"],
  "parameter.parking": ["Парковка", "Тұрақ"],
  "parameter.heating": ["Отопление", "Жылыту"],
  "parameter.lifts": ["Лифты", "Лифтілер"],
};
const dateFields: Record<string, true> = { issued_at: true, source_reported_start: true, planned_completion: true, commissioning_act_date: true, act_registered_at: true, company_registered_at: true, source_modified_at: true, dataset_loaded_at: true, published_at: true, source_date: true, datereg: true, date_start: true, date_end: true, time_modif: true, sdu_load_date: true, "layout.planned_completion": true };
const operationalFields: Record<string, true> = { id: true, nativeId: true, source_modified_at: true, dataset_loaded_at: true, time_modif: true, sdu_load_date: true };
const geometryTitles: Partial<Record<SourceFactGroup["kind"], FieldLabel>> = {
  project_point: ["Расположение объекта", "Нысан орналасқан жер"], land_parcel: ["Земельный участок", "Жер учаскесі"],
  building_footprint: ["Контур здания", "Ғимарат контуры"], cadastral_quarter: ["Кадастровый квартал", "Кадастрлық орам"],
  planning_element: ["Территория детальной планировки", "Егжей-тегжейлі жоспарлау аумағы"],
  inferred_construction_zone: ["Предполагаемая зона строительства", "Болжамды құрылыс аймағы"],
};
export type StructuredFactRow = { key: string; value: string; unit?: "KZT" | "KZT/m2" | "%"; scale?: string; quotes: string[] };
export type StructuredFactSection = SourceFactGroup & { rows: StructuredFactRow[]; parseFailure?: boolean };
export type StructuredFactInput = { sourceId: string; contentType: string; extractionVersion: string; text: string; metadata?: Record<string, unknown> };

export function isDocumentContentType(contentType: string): boolean {
  return ["application/pdf", "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.oasis.opendocument.text", "application/rtf", "text/rtf", "image/jpeg", "image/png", "image/webp", "image/tiff", "image/bmp", "image/heic"].includes(contentType.split(";")[0]!.trim().toLowerCase());
}
export function isStructuredFactInput(input: StructuredFactInput): boolean {
  if (isDocumentContentType(input.contentType)) return false;
  const media = input.contentType.split(";")[0]!.trim().toLowerCase();
  if (media === INSTAGRAM_POST_TYPE) return false;
  return /(?:json|csv|xml)(?:$|\+)/.test(media) || /^(?:homeportal-json|data-egov-gbd-ul|equrylys-organization|kazreestr-mio-csv)-/.test(input.extractionVersion)
    || ["homeportal-search", "homeportal-detail", "homeportal-flagged", "data-egov", "equrylys", "ashyq-mio", "qazreestr"].includes(input.sourceId)
    || input.metadata?.publicTextOnly === true && /(?:^|\n)\s*(?:\{\s*"|\[\s*(?:\{|"))/.test(input.text);
}
export function structuredFactLabel(key: string, lang: Language): string | null {
  const known = fields[key];
  if (known) return known[lang === "kk" ? 1 : 0];
  const apartments = /^(area_of|amount_of)_([1-9]\d*)_room_ap(?:_(min|max|sold))?$/.exec(key);
  if (!apartments) return null;
  const [, kind, rooms, bound] = apartments;
  if (kind === "area_of" && (bound === "min" || bound === "max")) return lang === "kk" ? `${rooms} бөлмелі пәтер ауданы (${bound === "min" ? "ең аз" : "ең көп"}), м²` : `Площадь ${rooms}-комнатной квартиры (${bound === "min" ? "мин." : "макс."}), м²`;
  if (kind === "amount_of" && (!bound || bound === "sold")) return lang === "kk" ? `${rooms} бөлмелі пәтерлер${bound ? ", дереккөз бойынша сатылғаны" : " саны"}` : `${rooms}-комнатные квартиры${bound ? ", продано по данным источника" : ", количество"}`;
  return null;
}
export function isStructuredDateKey(key: string): boolean { return dateFields[key] === true; }
export function isReportFactKey(key: string): boolean { return !operationalFields[key] && structuredFactLabel(key, "ru") !== null; }
export function structuredFactGroupTitle(group: SourceFactGroup, lang: Language): string {
  const title = geometryTitles[group.kind];
  if (title) return title[lang === "kk" ? 1 : 0];
  if (group.kind === "building") return lang === "kk" ? `Ғимарат немесе кезек ${group.index + 1}` : `Здание или очередь ${group.index + 1}`;
  if (group.kind === "record") return lang === "kk" ? `Дереккөз жазбасы ${group.index + 1}` : `Запись источника ${group.index + 1}`;
  if (group.kind === "registration") return lang === "kk" ? `Тіркеу жазбасы ${group.index + 1}` : `Регистрационная запись ${group.index + 1}`;
  return lang === "kk" ? "Дереккөз мәліметтері" : "Сведения источника";
}
export function localizedStructuredRows<T extends { key: string }>(rows: readonly T[], lang: Language): T[] {
  const primary = rows.some(row => row.key === "purpose");
  const translated = rows.some(row => row.key === "purposeKk");
  return rows.filter(row => row.key !== (lang === "kk" && translated ? "purpose" : primary ? "purposeKk" : ""));
}
export function structuredFactValue(fact: Pick<StructuredFactRow, "key" | "value" | "unit" | "scale">, lang: Language): string {
  const unit = fact.unit ?? (fact.key === "priceSquareFrom" ? "KZT/m2" : undefined);
  const numeric = ["statedAreaM2", "polygonAreaM2", "priceSquareFrom"].includes(fact.key) || !!unit;
  const value = numeric && Number.isFinite(Number(fact.value)) ? new Intl.NumberFormat(lang === "kk" ? "kk-KZ" : "ru-RU", { maximumFractionDigits: 2 }).format(Number(fact.value)) : fact.value;
  if (fact.key === "building.class") {
    const classes: Record<string, FieldLabel> = { business: ["Бизнес", "Бизнес"], comfort: ["Комфорт", "Комфорт"], economy: ["Эконом", "Эконом"], premium: ["Премиум", "Премиум"], elite: ["Элитный", "Элиталық"] };
    return classes[value]?.[lang === "kk" ? 1 : 0] ?? value;
  }
  return [value, fact.scale, unit === "KZT/m2" ? (lang === "kk" ? "₸, бір м² үшін" : "₸ за м²") : unit === "KZT" ? "₸" : unit].filter(Boolean).join(" ");
}

type CsvCell = { value: string; quote: string };
function csvRows(text: string): CsvCell[][] {
  const rows: CsvCell[][] = [];
  let row: CsvCell[] = [];
  let value = "";
  let quoted = false;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === '"') {
      if (quoted && text[index + 1] === '"') { value += '"'; index++; }
      else if (quoted || !value) quoted = !quoted;
      else throw new Error("Unexpected quote in structured CSV");
    } else if (!quoted && char === ",") { row.push({ value, quote: text.slice(start, index) }); value = ""; start = index + 1; }
    else if (!quoted && (char === "\r" || char === "\n")) {
      row.push({ value, quote: text.slice(start, index) });
      if (char === "\r" && text[index + 1] === "\n") index++;
      rows.push(row); row = []; value = ""; start = index + 1;
    } else value += char;
  }
  if (quoted) throw new Error("Unterminated quoted CSV field");
  if (value || row.length) { row.push({ value, quote: text.slice(start) }); rows.push(row); }
  return rows;
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** One whitelist reads already-normalized public fields for both material pages and immutable reports. */
export function readStructuredFacts(input: StructuredFactInput): StructuredFactSection[] {
  if (!isStructuredFactInput(input)) return [];
  const groups: StructuredFactSection[] = [{ kind: "source", index: 0, rows: [] }];
  let current = groups[0]!;
  const failure = (): StructuredFactSection[] => [{ kind: "source", index: 0, rows: [], parseFailure: true }];
  // These tokens locate exact public scalar quotations; they do not infer or admit additional fields.
  const tokens = new Map<string, { value: unknown; quote: string }[]>();
  for (const match of input.text.matchAll(/(?<=[{,])\s*("(?:\\.|[^"\\])*")\s*:\s*("(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/gu)) {
    try {
      const key = JSON.parse(match[1]!) as string;
      const values = tokens.get(key) ?? [];
      values.push({ value: JSON.parse(match[2]!), quote: match[0].trim() }); tokens.set(key, values);
    } catch { /* The complete JSON parse below determines validity. */ }
  }
  const quote = (key: string, value: unknown): string[] => {
    const token = tokens.get(key)?.find(token => token.value === value);
    return token ? [token.quote] : [];
  };
  const add = (rawKey: string, rawValue: unknown, quotes?: string[], extras: Pick<StructuredFactRow, "unit" | "scale"> = {}) => {
    if (rawValue === null || rawValue === undefined || typeof rawValue === "object") return;
    const value = String(rawValue).trim();
    if (!value) return;
    const apartment = /^apartmentData\[(\d+)\]\.(.+)$/.exec(rawKey);
    const key = apartment?.[2] ?? rawKey;
    if (!structuredFactLabel(key, "ru")) return;
    let group = current;
    if (apartment) {
      group = groups.find(group => group.kind === "building" && group.index === Number(apartment[1])) ?? { kind: "building", index: Number(apartment[1]), rows: [] };
      if (!groups.includes(group)) groups.push(group);
    }
    group.rows.push({ key, value, ...extras, quotes: quotes ?? quote(rawKey.split(".").at(-1)!, rawValue) });
  };
  const text = input.text.trim();
  const jsonStart = text.search(/(?:^|\n)\s*[\[{]/);
  if (jsonStart >= 0) {
    let parsed: unknown;
    try { parsed = JSON.parse(text.slice(jsonStart).trim()); }
    catch { return failure(); }
    if (input.sourceId === "egkn" && object(parsed) && Array.isArray(parsed.features)) {
      for (const [index, feature] of parsed.features.entries()) {
        if (!object(feature) || typeof feature.layerRole !== "string" || !Object.hasOwn(geometryTitles, feature.layerRole)) continue;
        current = { kind: feature.layerRole as SourceFactGroup["kind"], index, rows: [] }; groups.push(current);
        for (const key of ["cadastralId", "address", "purpose", "purposeKk"]) add(key, feature[key]);
        for (const key of ["polygonAreaM2", "statedAreaM2"]) if (typeof feature[key] === "number" && Number.isFinite(feature[key]) && feature[key] >= 0) add(key, feature[key]);
      }
      return groups.filter(group => group.rows.length);
    }
    const visit = (value: unknown, prefix = "") => {
      if (Array.isArray(value)) {
        value.forEach((item, index) => {
          if (!prefix && value.length > 1) { current = { kind: "record", index, rows: [] }; groups.push(current); }
          visit(item, prefix === "apartmentData" ? `apartmentData[${index}]` : prefix);
        });
        return;
      }
      if (!object(value)) return;
      for (const [key, scalar] of Object.entries(value)) {
        const path = prefix ? `${prefix}.${key}` : key;
        if (typeof scalar !== "object" || scalar === null) add(path, scalar);
        else if (["data", "records", "items", "results"].includes(key)) visit(scalar);
        else if (["basicData", "objectData", "locationData", "apartmentData"].includes(key) || path === "basicData.authority" || path === "basicData.name_of_stb") visit(scalar, path);
      }
      if (object(value.paymentOffer) && typeof value.paymentOffer.quote === "string") add("payment_offer", value.paymentOffer.quote, quote("quote", value.paymentOffer.quote));
      if (Array.isArray(value.progressMeasurements)) for (const [index, measurement] of value.progressMeasurements.entries()) {
        if (!object(measurement) || typeof measurement.id !== "string") continue;
        // One exact, uniquely identified measurement header keeps equal percentages in different reports apart.
        const serialized = JSON.stringify(measurement);
        const provenanceStart = serialized.indexOf(',"provenance":');
        const header = provenanceStart < 0 ? serialized : serialized.slice(0, provenanceStart);
        if (!input.text.includes(header)) continue;
        const previous = current;
        current = { kind: "record", index, rows: [] }; groups.push(current);
        for (const key of ["readyPercent", "measuredAt", "metricLabel", "denominatorLabel", "objectLabel", "partLabel", "attributionLabel", "role"]) {
          add(`progress.${key}`, measurement[key], [header]);
        }
        current = previous;
      }
      if (typeof value.kind === "string" && typeof value.value === "string" && dateFields[value.kind]) add(value.kind, value.value, quote("value", value.value));
      if (Array.isArray(value.dates)) value.dates.forEach(item => visit(item));
      if (Array.isArray(value.participants)) for (const participant of value.participants) {
        if (!object(participant) || typeof participant.role !== "string" || !fields[participant.role]) continue;
        const parts = [participant.name, participant.bin ? `БИН ${participant.bin}` : null].filter(Boolean).join(", ");
        add(participant.role, parts, [...quote("name", participant.name), ...quote("bin", participant.bin)]);
      }
      if (Array.isArray(value.commercial)) for (const fact of value.commercial) {
        if (!object(fact) || typeof fact.value !== "number" || !Number.isFinite(fact.value)) continue;
        const kinds: Record<string, string> = { price: "price", "первоначальный взнос": "deposit", "бастапқы жарна": "deposit", рассрочка: "installment", рассрочки: "installment", ипотека: "mortgage", ипотеки: "mortgage", ставка: "rate", ставки: "rate" };
        const kind = typeof fact.kind === "string" ? kinds[fact.kind] : undefined;
        if (!kind || !["KZT", "KZT/m2", "%"].includes(String(fact.unit))) continue;
        add(`commercial.${kind}`, fact.value, [...quote("value", fact.value), ...quote("unit", fact.unit), ...quote("scale", fact.scale)], { unit: fact.unit as StructuredFactRow["unit"], ...(typeof fact.scale === "string" && /^(?:млн|тыс\.?)$/u.test(fact.scale) ? { scale: fact.scale } : {}) });
      }
      if (Array.isArray(value.parameters)) for (const parameter of value.parameters) {
        if (object(parameter) && typeof parameter.key === "string") add(`parameter.${parameter.key}`, parameter.value, quote("value", parameter.value));
      }
      if (object(value.completion)) add("planned_completion", value.completion.value, quote("value", value.completion.value));
      for (const key of ["building", "projectFacts"]) if (Array.isArray(value[key])) for (const fact of value[key]) {
        if (!object(fact) || typeof fact.kind !== "string") continue;
        const canonical = fact.kind === "address" ? "address" : fact.kind === "planned_completion" ? (fact.scope === "apartment_layout" ? "layout.planned_completion" : "planned_completion") : `building.${fact.kind}`;
        add(canonical, fact.value, quote("value", fact.value));
      }
    };
    visit(parsed);
  } else if (/(?:^|\/)csv(?:;|$)/i.test(input.contentType)) {
    let rows: CsvCell[][];
    try { rows = csvRows(text); }
    catch { return failure(); }
    const [header, ...records] = rows;
    if (!header || records.some(row => row.length !== header.length)) return failure();
    for (const [index, row] of records.entries()) {
      current = { kind: "record", index, rows: [] }; groups.push(current);
      header.forEach((key, column) => add(key.value.trim(), row[column]!.value, [row[column]!.quote]));
    }
  } else {
    for (const line of text.split(/\r?\n/)) {
      if (/^Запись ГБД ЮЛ [a-f0-9]+:$/.test(line)) {
        current = { kind: "registration", index: groups.filter(group => group.rows.length).length, rows: [] }; groups.push(current); continue;
      }
      const separator = line.indexOf(":");
      if (separator > 0) add(line.slice(0, separator).trim(), line.slice(separator + 1), [line.trim()]);
    }
  }
  return groups.filter(group => group.rows.length);
}

export type SourceFactSnapshotInput = StructuredFactInput & {
  materialId: string;
  materialVersionId: string;
  sourceVersionId: string;
  scope: AnalysisScope;
  evidence: readonly EvidenceFragment[];
  companyBins: readonly string[];
};

/** Snapshot only whitelisted public values with exact citations in the selected extraction. */
export function snapshotSourceFacts(input: SourceFactSnapshotInput): SourceFact[] {
  const fragments = input.evidence.filter(fragment => fragment.materialId === input.materialId
    && fragment.sourceVersionId === input.sourceVersionId && fragment.extractionVersion === input.extractionVersion
    && fragment.origin !== "article_quotation");
  if (!fragments.length) return [];
  const facts: SourceFact[] = [];
  const seen = new Set<string>();
  for (const section of readStructuredFacts(input)) for (const row of section.rows) {
    if (!isReportFactKey(row.key) || !row.quotes.length) continue;
    // A published cadastral number is not a personal IIN; other fields keep the normal privacy rule.
    const identifiers = ["cadastralId", "locationData.cadastral_number"].includes(row.key) && /^[\d: -]+$/u.test(row.value)
      ? [...input.companyBins, row.value] : input.companyBins;
    if ([row.value, ...row.quotes].some(text => redactSensitiveText(text, identifiers) !== text)) continue;
    const quotes = new Set(row.quotes);
    const evidence: EvidenceCitation[] = [];
    for (const quote of quotes) {
      const fragment = fragments.find(fragment => fragment.text.includes(quote));
      if (!fragment) break;
      const start = fragment.text.indexOf(quote);
      evidence.push({ evidenceId: fragment.id, sourceVersionId: input.sourceVersionId, quote, start, end: start + quote.length });
    }
    if (evidence.length !== quotes.size) continue;
    const key = JSON.stringify([section.kind, section.index, row.key, row.value, row.unit, row.scale]);
    if (seen.has(key)) continue;
    seen.add(key);
    const { quotes: _quotes, ...value } = row;
    facts.push({
      ...value, group: { kind: section.kind, index: section.index },
      sourceId: input.sourceId, materialId: input.materialId, materialVersionId: input.materialVersionId,
      sourceVersionId: input.sourceVersionId, extractionVersion: input.extractionVersion,
      scope: { projectId: input.scope.projectId, partIds: [...input.scope.partIds], companyBins: [...input.scope.companyBins] },
      evidence,
    });
  }
  return facts;
}
