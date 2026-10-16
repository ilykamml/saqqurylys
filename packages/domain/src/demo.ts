import { createHash } from 'node:crypto';
import type { AuditEntry, BrandRelation, Company, Coverage, DurableJob, Evidence, Finding, Geometry, IdentityCandidate, LegalBasis, LegalEntity, Material, MaterialKind, MaterialVersion, Participation, Project, ProjectPart, Region, ReportBody, ReportState, ReportVersion, RiskAssessment, RiskFactor, Signal, Source, SourceCoverage, SourceVersion, SourcedDate, Stage, TimelineEvent } from './index.js';
import { FACTOR_WEIGHTS, riskZone } from './index.js';
import { createSources } from './sources.js';
import { DEMO_ASSET_SETS, DEMO_IMAGE_NOTICE } from './demo-assets.js';

export const DEMO_TIMESTAMP = '2026-10-15T06:00:00.000Z';
export const UNKNOWN_DATE: SourcedDate = { value: null, precision: 'unknown', provenance: 'Дата в источнике не установлена' };
export const DEMO_NOTICE = 'Учебные данные. Компании, объекты и события вымышлены. Это не сведения о реальных застройщиках.';
export interface DemoData { regions: Region[]; projects: Project[]; companies: Company[]; materials: Material[]; sourceVersions: SourceVersion[]; sources: Source[]; jobs: DurableJob[]; signals: Signal[]; audit: AuditEntry[]; identityQueue: IdentityCandidate[]; archivedReports?:ReportVersion[] }

export function createRegions(): Region[] {
  const common = { schedulesEnabled: false, fillStatus: 'disabled' as const, timezone: 'Asia/Almaty', externalIds: {} };
  const regions: Region[] = [
    { ...common, id: 'kz', name: 'Казахстан', nameKk: 'Қазақстан', kind: 'country', parentId: null, discoveryEnabled: false, publicEnabled: true },
    { ...common, id: 'vko', name: 'Восточно-Казахстанская область', nameKk: 'Шығыс Қазақстан облысы', kind: 'region', parentId: 'kz', discoveryEnabled: true, publicEnabled: true, schedulesEnabled: true, fillStatus: 'partial' },
    { ...common, id: 'oskemen', name: 'Оскемен', nameKk: 'Өскемен', kind: 'city', parentId: 'vko', discoveryEnabled: true, publicEnabled: true, schedulesEnabled: true, fillStatus: 'partial', externalIds: { 'homeportal-search': 73 } },
  ];
  const rest = [
    ['abay', 'Область Абай', 'Абай облысы'], ['akmola', 'Акмолинская область', 'Ақмола облысы'], ['aktobe', 'Актюбинская область', 'Ақтөбе облысы'], ['almaty-region', 'Алматинская область', 'Алматы облысы'], ['atyrau', 'Атырауская область', 'Атырау облысы'], ['west-kazakhstan', 'Западно-Казахстанская область', 'Батыс Қазақстан облысы'], ['zhambyl', 'Жамбылская область', 'Жамбыл облысы'], ['zhetysu', 'Область Жетісу', 'Жетісу облысы'], ['karaganda', 'Карагандинская область', 'Қарағанды облысы'], ['kostanay', 'Костанайская область', 'Қостанай облысы'], ['kyzylorda', 'Кызылординская область', 'Қызылорда облысы'], ['mangystau', 'Мангистауская область', 'Маңғыстау облысы'], ['pavlodar', 'Павлодарская область', 'Павлодар облысы'], ['north-kazakhstan', 'Северо-Казахстанская область', 'Солтүстік Қазақстан облысы'], ['turkistan', 'Туркестанская область', 'Түркістан облысы'], ['ulytau', 'Область Ұлытау', 'Ұлытау облысы'],
  ];
  for (const [id, name, nameKk] of rest) regions.push({ ...common, id: id!, name: name!, nameKk: nameKk!, kind: 'region', parentId: 'kz', discoveryEnabled: false, publicEnabled: false });
  for (const [id, name, nameKk] of [['astana', 'Астана', 'Астана'], ['almaty', 'Алматы', 'Алматы'], ['shymkent', 'Шымкент', 'Шымкент']]) regions.push({ ...common, id: id!, name: name!, nameKk: nameKk!, kind: 'city', parentId: 'kz', discoveryEnabled: false, publicEnabled: false });
  return regions;
}


export function createDemoData(options: { cardsOnly?: boolean } = {}): DemoData {
  if (options.cardsOnly) {
    const projects: Project[] = DEMO_ASSET_SETS.map(set => ({
      id: set.projectId, name: set.name, formerNames: [], address: set.address,
      regionId: 'vko', cityId: 'oskemen', city: 'Оскемен', stage: 'construction',
      companyId: null, companyName: 'ТОО «Алтай Демо Макет» (вымышленная компания)',
      score: null, zone: null, unknownCount: 6, highlights: ['Вымышленный ЖК', 'Изображения созданы ИИ'],
      reportAt: null, updateStatus: 'missing', point: [...set.point], basisKinds: [],
      dataAvailability: 'missing', synthetic: true, dataset: 'demo', description: DEMO_IMAGE_NOTICE,
      parts: [], participants: [], geometries: [{
        id: `${set.projectId}-point`, kind: 'project_point',
        geojson: { type: 'Point', coordinates: [...set.point] }, sourceCrs: 'EPSG:4326',
        sourceId: 'document-import', accuracy: 'approximate',
        method: 'Условная точка вымышленного ЖК для демонстрации карты, не проверенный адрес', relation: 'candidate',
      }],
      deadlines: [], bases: [], materialIds: [], timeline: [],
      report: { status: 'missing', lastError: null, report: null, history: [] }, risk: null,
      sourceUrls: [], identityStatus: 'confirmed', redirectedTo: null,
      createdAt: DEMO_TIMESTAMP, updatedAt: DEMO_TIMESTAMP,
    }));
    return { regions: createRegions(), sources: [], projects, companies: [], materials: [], sourceVersions: [], signals: [], jobs: [], audit: [], identityQueue: [], archivedReports: [] };
  }
  const regions = createRegions();
  const sources = createSources();
  const materials: Material[] = [];
  const sourceVersions: SourceVersion[] = [];
  const projects: Project[] = [];
  const companies: Company[] = [];
  const signals: Signal[] = [];
  const demoDate = (value: string, precision: SourcedDate['precision'] = 'day'): SourcedDate => ({ value, precision, provenance: 'Явно вымышленный учебный документ' });
  const coverage: Coverage = { checkedSources: ['document-import'], earliestEventAt: '1994-06-01', checkedAt: DEMO_TIMESTAMP, gaps: ['Это учебная подборка, а не полный архив реальных источников.', 'Казахский перевод отчета пока не подготовлен.'], period: 'Учебная история с 1994 по 2026 год', complete: false };
  const blankReport = (): ReportState => ({ status: 'missing', lastError: null, report: null, history: [] });
  const specs: { id: string; name: string; company: number; stage: Stage; scoreFactors: RiskFactor['code'][]; unknown: RiskFactor['code'][]; description: string; point: [number, number] | null; highlights: string[] }[] = [
    { id: 'demo-samal', name: 'Учебный Самал', company: 0, stage: 'construction', scoreFactors: ['R2', 'R3'], unknown: ['R1', 'R4', 'R5', 'R6'], description: 'Сценарий платной брони при неизвестном основании. Отсутствие документа в подборке не является установленным отсутствием разрешения.', point: [82.615, 49.956], highlights: ['В рекламе есть платная бронь', 'Основание по второму блоку не установлено'] },
    { id: 'demo-burkit', name: 'Учебный Бүркіт', company: 1, stage: 'construction', scoreFactors: ['R1', 'R2', 'R3'], unknown: ['R4', 'R5', 'R6'], description: 'Полностью вымышленный красный сценарий: учебным актом установлено отсутствие применимого основания, а учебное объявление предлагает внесение денег.', point: [82.628, 49.948], highlights: ['Учебный акт об отсутствии основания', 'Подтверждено предложение оплаты'] },
    { id: 'demo-arly', name: 'Учебный Арлы', company: 2, stage: 'construction', scoreFactors: ['R3'], unknown: ['R4', 'R5', 'R6'], description: 'Сценарий с действующей учебной гарантией по первому блоку и обычной рекламой. Гарантия не распространяется на соседний блок.', point: [82.642, 49.961], highlights: ['Гарантия относится только к блоку А', 'Реклама не содержит подтвержденного предложения денег'] },
    { id: 'demo-bastau', name: 'Учебный Бастау', company: 0, stage: 'paused', scoreFactors: ['R3', 'R6'], unknown: ['R1', 'R2', 'R4', 'R5'], description: 'Первоначальный и измененный сроки сохранены отдельно. Фактический ввод не установлен.', point: [82.602, 49.941], highlights: ['Срок изменен с 2025 на 2026 год', 'Подтвержден учебный простой'] },
    { id: 'demo-orman', name: 'Учебный Орман', company: 3, stage: 'design', scoreFactors: [], unknown: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'], description: 'Проектируется. Координаты не установлены, но карточка остается в каталоге. Низкий балл при пробелах не означает высокую надежность.', point: null, highlights: ['Координаты не установлены', 'Недостаточно сведений для большинства факторов'] },
    { id: 'demo-koktem', name: 'Учебный Көктем', company: 2, stage: 'announced', scoreFactors: [], unknown: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'], description: 'Анонс проекта. Земельный квартал показан только как контекст, а не как участок застройщика.', point: [82.655, 49.936], highlights: ['Анонс не подтверждает начало строительства', 'Квартал не является участком ЖК'] },
    { id: 'demo-eski', name: 'Учебный Ескі қала', company: 0, stage: 'commissioned', scoreFactors: [], unknown: ['R4', 'R5'], description: 'Прежний проект за пределами ВКО. Старое учебное событие 1994 года и его разрешение в 1996 году сохранены.', point: [76.91, 43.24], highlights: ['История компании в другом регионе', 'Старое событие и его разрешение показаны вместе'] },
    { id: 'demo-zharqyn', name: 'Учебный Жарқын', company: 3, stage: 'construction', scoreFactors: ['R3'], unknown: ['R1', 'R2', 'R4', 'R5', 'R6'], description: 'Вымышленное юридическое лицо с похожим названием, но другим БИН. Учебное судебное дело: компания выступает истцом; нарушение не установлено.', point: [82.588, 49.966], highlights: ['Компания в учебном деле является истцом', 'Схожее имя не подтверждает тождество юрлиц'] },
  ];
  const brandNames = ['Учебный Тау Құрылыс', 'Учебный Алтын Макет', 'Учебный Арқа Демо', 'Учебный Тау Құрылыс Восток'];
  const entities: LegalEntity[] = brandNames.map((name, index) => ({ id: `demo-legal-${index + 1}`, bin: `00000000010${index + 1}`, name: `ТОО «${name}»`, formerNames: index === 0 ? ['ТОО «Учебный Тау 1994»'] : [], registrationEvents: [], dataset: 'demo' }));
  const addMaterial = (projectId: string, title: string, kind: MaterialKind, text: string, index: number, version = 1): Material => {
    const id = `demo-material-${index}`;
    const sourceVersionId = `${id}-source-v${version}`;
    const hash = createHash('sha256').update(text).digest('hex');
    const evidence: Evidence = { id: `${id}-e${version}`, materialId: id, sourceVersionId, extractionVersion: 'demo-authored-1', page: 1, locator: 'Учебная страница 1, абзац 1', text, public: true };
    const materialVersion: MaterialVersion = { id: `${id}-v${version}`, sourceVersionId, version, title, text, extractionVersion: 'demo-authored-1', extractionStatus: 'ready', fragments: [evidence], createdAt: DEMO_TIMESTAMP, sourceCreatedAt: index === 5 || index === 15 ? UNKNOWN_DATE : demoDate('2026-10-01'), publishedAt: demoDate('2026-10-02'), fetchedAt: DEMO_TIMESTAMP, storageKey: null, publicStorageKey: null, contentType: 'text/plain; charset=utf-8', rawHash: hash, significantHash: hash, terms: [] };
    const existing = materials.find(m => m.id === id);
    sourceVersions.push({ id: sourceVersionId, sourceRecordId: `${id}-record`, sourceId: 'document-import', externalId: id, url: `https://example.invalid/${id}`, rawHash: hash, significantHash: hash, normalizedHash: hash, storageKey: null, publicStorageKey: null, contentType: 'text/plain; charset=utf-8', byteLength: Buffer.byteLength(text), fetchedAt: DEMO_TIMESTAMP, sourceCreatedAt: materialVersion.sourceCreatedAt, publishedAt: materialVersion.publishedAt, sourceModifiedAt: UNKNOWN_DATE, status: 'available', metadata: { synthetic: true } });
    if (existing) { existing.versions.push(materialVersion); existing.currentVersionId = materialVersion.id; return existing; }
    const material: Material = { id, title, kind, sourceId: 'document-import', sourceName: 'Учебный импорт', url: null, author: 'Вымышленный учебный автор', language: 'ru', rights: 'public', versions: [materialVersion], currentVersionId: materialVersion.id, links: [{ id: `${id}-link`, subject: { type: 'project', id: projectId }, partIds: [], legalEntityId: null, basis: 'Явная учебная связь по стабильному ID', confirmed: true, validFrom: null, validTo: null }], report: blankReport(), timeline: [], synthetic: true, dataset: 'demo', originalPublicationId: null, repostIds: [], metadata: { notice: DEMO_NOTICE } };
    materials.push(material);
    return material;
  };
  // Exactly twelve publications. Additional materials below are documents, not publications.
  const publications = [
    ['demo-samal', 'Учебная реклама платной брони', 'advertisement', 'Учебный Самал: внесите 100 000 тенге за бронь квартиры. Это вымышленное предложение для проверки R2 и R3.'],
    ['demo-burkit', 'Учебная реклама с внесением денег', 'advertisement', 'Учебный Бүркіт: внесите первоначальный платеж 20 процентов. Учебный рекламодатель: ТОО «Учебный Алтын Макет».'],
    ['demo-arly', 'Учебное объявление без предложения оплаты', 'advertisement', 'Учебный Арлы: строящийся дом, ознакомление с планировками. В этом фрагменте нет предложения перечислить деньги.'],
    ['demo-bastau', 'Учебная публикация о сроке', 'news', 'Учебный Бастау: первоначально объявлялся ввод в декабре 2025 года, затем срок изменен на декабрь 2026 года. Фактический ввод неизвестен.'],
    ['demo-orman', 'Учебный анонс проекта', 'news', 'Учебный Орман находится на стадии проектирования. Координаты и срок ввода пока не опубликованы.'],
    ['demo-koktem', 'Учебное сообщение об анонсе', 'official_notice', 'Обсуждается проект Учебный Көктем. Анонс не подтверждает получение всех необходимых оснований.'],
    ['demo-zharqyn', 'Учебное сообщение компании', 'news', 'ТОО «Учебный Тау Құрылыс Восток», БИН 000000000104, сообщает о подаче иска к поставщику. Судебный исход еще неизвестен.'],
    ['demo-samal', 'Учебный Telegram-пост с мнением', 'telegram', 'Мнение вымышленного автора о проекте Учебный Самал. Непроверенное сообщение жителя не является подтвержденным коллективным обращением.'],
    ['demo-samal', 'Учебный репост исходного мнения', 'telegram', 'Переслано исходное мнение о проекте Учебный Самал. Это не второе независимое подтверждение.'],
    ['demo-bastau', 'Учебное наблюдение простоя', 'news', 'Сопоставимые учебные акты от июня и сентября 2026 года фиксируют отсутствие работ по блоку А. Это учебное основание R6.'],
    ['demo-eski', 'Учебная архивная заметка', 'news', 'Архивный учебный проект в Алматы. Подтвержденный ввод в 1997 году; события 1994 и 1996 годов сохранены в хронологии.'],
    ['demo-zharqyn', 'Учебная реклама отдельного юрлица', 'advertisement', 'Учебный Жарқын: рекламное объявление ТОО «Учебный Тау Құрылыс Восток». Связь с другой похожей компанией не установлена.'],
  ] as const;
  publications.forEach(([id, title, kind, text], i) => addMaterial(id, title, kind, text, i + 1));
  materials[8]!.originalPublicationId = materials[7]!.id;
  materials[7]!.repostIds = [materials[8]!.id];
  addMaterial('demo-burkit', 'Учебный акт проверки основания', 'document', 'Вымышленный уполномоченный орган проверил все применимые маршруты привлечения денег по блоку А Учебного Бүркіта. Применимое правовое основание отсутствует. Это специально созданный учебный акт, не реальное обвинение.', 13);
  addMaterial('demo-arly', 'Учебная гарантия только блока А', 'document', 'Учебная гарантия № DEMO-001 действует для блока А проекта Учебный Арлы. Блок Б в этой гарантии не указан. Срок действия: с 01.01.2026 по 31.12.2027.', 14);
  addMaterial('demo-samal', 'Учебный договор, прежняя редакция', 'document', 'Блок А, Учебный Самал. Бронь 100 000 тенге. Возврат платежа производится в течение 90 календарных дней с удержанием 30 процентов. Дата создания файла не установлена.', 15);
  addMaterial('demo-samal', 'Учебный договор, новая редакция', 'document', 'Блок А, Учебный Самал. Бронь 100 000 тенге. Возврат платежа производится полностью в течение 10 календарных дней. Это новая редакция: прежнее удержание отменено.', 15, 2);
  materials.find(m => m.id === 'demo-material-15')!.title = 'Учебный договор: две редакции возврата';
  addMaterial('demo-zharqyn', 'Учебное судебное определение', 'court_act', 'Учебное дело DEMO-2026-01. ТОО «Учебный Тау Құрылыс Восток», БИН 000000000104, является истцом по спору о поставке. Производство продолжается. Решение о нарушении со стороны истца не выносилось.', 16);
  materials.find(m=>m.id==='demo-material-16')!.metadata.court={caseNumber:'DEMO-2026-01',companyRole:'claimant',subject:'Учебный спор о поставке',instance:'Первая инстанция',outcome:null,effective:null,appeal:null};
  addMaterial('demo-eski', 'Учебный архивный акт и отмена', 'document', '01.06.1994: учебным актом зафиксировано нарушение на вымышленном объекте. 15.03.1996: нарушение устранено, прежний акт отменен. История должна показывать оба события без нижней границы по году.', 17);
  for (const [index, spec] of specs.entries()) {
    const linked = materials.filter(m => m.links.some(l => l.subject.id === spec.id));
    const entity = entities[spec.company]!;
    const companyId = `demo-company-${spec.company + 1}`;
    const partA = `${spec.id}-a`;
    const partB = `${spec.id}-b`;
    const factorEvidence: Partial<Record<RiskFactor['code'], string[]>> = { R1: spec.id === 'demo-burkit' ? ['demo-material-13-e1'] : [], R2: linked.filter(m => m.kind === 'advertisement').slice(0, 1).flatMap(m => m.versions[0]!.fragments.map(f => f.id)), R3: linked.filter(m => m.kind === 'advertisement').flatMap(m => m.versions[0]!.fragments.map(f => f.id)), R6: spec.id === 'demo-bastau' ? ['demo-material-10-e1'] : [] };
    const factors: RiskFactor[] = Object.entries(FACTOR_WEIGHTS).map(([code, weight]) => ({ code: code as RiskFactor['code'], weight, state: spec.scoreFactors.includes(code as RiskFactor['code']) ? 'confirmed' : spec.unknown.includes(code as RiskFactor['code']) ? 'unknown' : 'refuted', explanation: spec.scoreFactors.includes(code as RiskFactor['code']) ? `Подтверждено специально написанным учебным фрагментом ${code}.` : spec.unknown.includes(code as RiskFactor['code']) ? 'Достаточные сведения не установлены; в сумму не включается.' : 'В доступном учебном сценарии фактор не подтвержден.', evidenceIds: factorEvidence[code as RiskFactor['code']] || [] }));
    const score = Math.min(100, factors.reduce((total, f) => total + (f.state === 'confirmed' ? f.weight : 0), 0));
    const risk: RiskAssessment = { id: `${spec.id}-risk-1`, rulesVersion: 'r1-r6-2026-10-15', score, zone: riskZone(score, factors), factors, unknownCount: factors.filter(f => f.state === 'unknown').length, calculatedAt: DEMO_TIMESTAMP, scope: { projectId: spec.id, partIds: [partA] } };
    const basis: LegalBasis = { id: `${spec.id}-basis`, kind: spec.id === 'demo-arly' ? 'guarantee' : 'unknown', status: spec.id === 'demo-arly' ? 'confirmed' : spec.id === 'demo-burkit' ? 'absent_verified' : 'unknown', title: spec.id === 'demo-arly' ? 'Учебная гарантия блока А' : spec.id === 'demo-burkit' ? 'Учебная проверка отсутствия основания блока А' : 'Применимое основание пока не установлено', partIds: [partA], validFrom: spec.id === 'demo-arly' ? '2026-01-01' : null, validTo: spec.id === 'demo-arly' ? '2027-12-31' : null, materialId: spec.id === 'demo-arly' ? 'demo-material-14' : spec.id === 'demo-burkit' ? 'demo-material-13' : null, evidenceIds: spec.id === 'demo-arly' ? ['demo-material-14-e1'] : spec.id === 'demo-burkit' ? ['demo-material-13-e1'] : [], explanation: 'Область действия ограничена блоком А. На блок Б не переносится.' };
    const geometry: Geometry[] = spec.point ? [{ id: `${spec.id}-point`, kind: 'project_point', geojson: { type: 'Point', coordinates: spec.point }, sourceCrs: 'EPSG:4326', sourceId: 'document-import', accuracy: 'approximate', method: 'Вымышленная точка для демонстрации карты, не границы участка', relation: 'candidate' }] : [];
    if (spec.id === 'demo-koktem') geometry.push({ id: `${spec.id}-quarter`, kind: 'cadastral_quarter', geojson: { type: 'Polygon', coordinates: [[[82.651, 49.933], [82.66, 49.933], [82.66, 49.94], [82.651, 49.94], [82.651, 49.933]]] }, sourceCrs: 'EPSG:4326', sourceId: 'document-import', accuracy: 'approximate', method: 'Учебный контекстный квартал; не участок и не доказательство прав', relation: 'candidate' });
    const deadlines: Project['deadlines'] = spec.id === 'demo-bastau' ? [
      { id: `${spec.id}-d1`, kind: 'advertised', date: demoDate('2025-12', 'month'), partIds: [partA], evidenceIds: ['demo-material-4-e1'], supersedesId: null },
      { id: `${spec.id}-d2`, kind: 'revised', date: demoDate('2026-12', 'month'), partIds: [partA], evidenceIds: ['demo-material-4-e1'], supersedesId: `${spec.id}-d1` },
    ] : spec.id === 'demo-eski' ? [{ id: `${spec.id}-d1`, kind: 'actual', date: demoDate('1997-06', 'month'), partIds: [partA], evidenceIds: ['demo-material-11-e1'], supersedesId: null }] : spec.id === 'demo-orman' ? [] : [{ id: `${spec.id}-d1`, kind: 'project', date: demoDate('2027-12', 'month'), partIds: [partA], evidenceIds: [], supersedesId: null }];
    const participants: Participation[] = [{ id: `${spec.id}-participation`, legalEntityId: entity.id, legalEntityName: entity.name, bin: entity.bin, role: 'developer', projectId: spec.id, partIds: [partA, partB], validFrom: '1994-01-01', validTo: null, evidenceIds: linked[0]?.versions[0]?.fragments.map(f => f.id) || [], basis: 'Явная связь вымышленных сущностей в учебном наборе', confirmed: true }];
    const parts: ProjectPart[] = [{ id: partA, name: 'Блок А', stage: spec.stage, deadlines, bases: [basis], geometries: [] }, { id: partB, name: 'Блок Б', stage: spec.id === 'demo-arly' ? 'design' : spec.stage, deadlines: [], bases: [{ ...basis, id: `${basis.id}-b`, kind: 'unknown', status: 'unknown', title: 'Основание блока Б не установлено', partIds: [partB], validFrom: null, validTo: null, materialId: null, evidenceIds: [] }], geometries: [] }];
    const timeline: TimelineEvent[] = linked.map(m => ({ id: `${m.id}-event`, title: m.title, description: m.versions.at(-1)!.text, eventDate: m.versions.at(-1)!.sourceCreatedAt, publishedAt: m.versions.at(-1)!.publishedAt.value, observedAt: DEMO_TIMESTAMP, kind: m.kind === 'court_act' ? 'court' : m.kind === 'document' ? 'document' : 'publication', status: 'Учебное событие', materialIds: [m.id], evidenceIds: m.versions.at(-1)!.fragments.map(f => f.id), legalEntityId: entity.id, partIds: [partA], resolvesEventId: null }));
    if (spec.id === 'demo-eski') timeline.push(
      { id: 'demo-event-1994', title: 'Учебное нарушение в 1994 году', description: 'Вымышленный архивный акт. Последующее устранение сохранено.', eventDate: demoDate('1994-06-01'), publishedAt: null, observedAt: DEMO_TIMESTAMP, kind: 'official', status: 'Позже устранено', materialIds: ['demo-material-17'], evidenceIds: ['demo-material-17-e1'], legalEntityId: entity.id, partIds: [partA], resolvesEventId: null },
      { id: 'demo-event-1996', title: 'Учебное устранение и отмена акта', description: 'В 1996 году учебная проблема устранена, акт отменен.', eventDate: demoDate('1996-03-15'), publishedAt: null, observedAt: DEMO_TIMESTAMP, kind: 'official', status: 'Устранено, акт отменен', materialIds: ['demo-material-17'], evidenceIds: ['demo-material-17-e1'], legalEntityId: entity.id, partIds: [partA], resolvesEventId: 'demo-event-1994' },
    );
    if (spec.id === 'demo-zharqyn') timeline.find(t => t.id === 'demo-material-16-event')!.court = { caseNumber: 'DEMO-2026-01', role: 'claimant', instance: 'Первая инстанция', subject: 'Учебный спор о поставке', outcome: null, effective: null };
    const findings: Finding[] = linked.map(m => ({ id: `${m.id}-finding`, kind: m.kind === 'telegram' || m.kind === 'advertisement' ? 'author_claim' : 'source_fact', text: m.title, explanation: m.versions.at(-1)!.text, subject: { type: 'project', id: spec.id }, projectId: spec.id, partIds: [partA], eventDate: m.versions.at(-1)!.sourceCreatedAt, evidenceIds: m.versions.at(-1)!.fragments.map(f => f.id), lawReferences: [] }));
    const body: ReportBody = { subject: { type: 'project', id: spec.id }, scope: { partIds: [partA, partB], legalEntityIds: [entity.id] }, summary: `${spec.description} ${DEMO_NOTICE}`, findings, timeline, strengths: spec.id === 'demo-arly' ? ['По блоку А есть учебная действующая гарантия с точной областью действия.'] : spec.id === 'demo-samal' ? ['Новая редакция учебного договора отменяет удержание при возврате.'] : [], concerns: spec.scoreFactors.includes('R1') ? ['Учебным актом установлено отсутствие основания по блоку А.'] : spec.id === 'demo-bastau' ? ['Первоначальный срок изменен; фактический ввод не установлен.'] : [], unknowns: [{ text: 'Архив неполный; отсутствие записи не доказывает отсутствие события.', finding_ids: [] }, ...(spec.point ? [] : [{ text: 'Координаты не установлены.', finding_ids: [] }]), { text: 'Основание блока Б не установлено.', finding_ids: [] }], contradictions: spec.id === 'demo-bastau' ? ['Первоначальный и новый рекламные сроки различаются.'] : [], changes_since_previous: spec.id === 'demo-samal' ? ['Возврат в новой редакции: полностью в течение 10 дней вместо 90 дней с удержанием 30 процентов.'] : ['Первая подготовленная учебная версия.'], coverage, source_versions: linked.flatMap(m => m.versions.map(v => v.sourceVersionId)), generated_at: DEMO_TIMESTAMP, observation_cutoff_at: DEMO_TIMESTAMP, language: 'ru', availableLanguages: ['ru'] };
    const report: ReportVersion = { id: `${spec.id}-report-1`, subject: body.subject, version: 1, inputVersionIds: body.source_versions, rulesVersion: risk.rulesVersion, runnerVersion: 'authored-demo-fixture', body, generatedAt: DEMO_TIMESTAMP, publishedAt: DEMO_TIMESTAMP, observationCutoffAt: DEMO_TIMESTAMP, authoredFixture: true, dataset: 'demo' };
    projects.push({ id: spec.id, name: spec.name, formerNames: index === 0 ? ['Учебный Ветер'] : [], address: spec.id === 'demo-eski' ? 'Алматы, вымышленный учебный адрес 7' : `Оскемен, вымышленная учебная улица, ${index + 1}`, regionId: spec.id === 'demo-eski' ? 'almaty' : 'vko', cityId: spec.id === 'demo-eski' ? 'almaty' : 'oskemen', city: spec.id === 'demo-eski' ? 'Алматы' : 'Оскемен', stage: spec.stage, companyId, companyName: brandNames[spec.company]!, score: risk.score, zone: risk.zone, unknownCount: risk.unknownCount, highlights: spec.highlights, reportAt: DEMO_TIMESTAMP, updateStatus: 'ready', point: spec.point, basisKinds: [basis.kind], dataAvailability: spec.id === 'demo-orman' ? 'missing' : 'partial', synthetic: true, dataset: 'demo', description: spec.description, parts, participants, geometries: geometry, deadlines, bases: [basis], materialIds: linked.map(m => m.id), timeline, report: { status: 'ready', lastError: null, report, history: [{ id: report.id, version: 1, publishedAt: DEMO_TIMESTAMP }] }, risk, sourceUrls: [], identityStatus: 'confirmed', redirectedTo: null, createdAt: DEMO_TIMESTAMP, updatedAt: DEMO_TIMESTAMP });
    if (index < 3) signals.push({ id: `${spec.id}-signal`, projectId: spec.id, projectName: spec.name, partIds: [partA], status: 'new', currentVersionId: `${spec.id}-signal-v1`, versions: [{ id: `${spec.id}-signal-v1`, version: 1, risk, reportVersionId: report.id, evidence: linked.flatMap(m => m.versions.flatMap(v => v.fragments)), createdAt: DEMO_TIMESTAMP }], decisions: [], synthetic: true });
  }
  for (const [index, name] of brandNames.entries()) {
    const entity = entities[index]!;
    const owned = projects.filter(p => p.companyId === `demo-company-${index + 1}`);
    const relation: BrandRelation = { legalEntityId: entity.id, role: 'Подтвержденная учебная связь бренда', validFrom: '1994-01-01', validTo: null, basis: 'Явно задано авторами безопасного учебного набора', evidenceIds: [], confirmed: true };
    const body: ReportBody = { subject: { type: 'company', id: `demo-company-${index + 1}` }, scope: { partIds: owned.flatMap(p => p.parts.map(part => part.id)), legalEntityIds: [entity.id] }, summary: `${name}: ${owned.length} учебных проектов. События относятся только к указанному БИН ${entity.bin}. ${DEMO_NOTICE}`, findings: owned.flatMap(p => p.report.report!.body.findings), timeline: owned.flatMap(p => p.timeline), strengths: owned.flatMap(p => p.report.report!.body.strengths), concerns: owned.flatMap(p => p.report.report!.body.concerns), unknowns: [{ text: 'Неполная учебная история не позволяет считать неизвестные сроки нулевой задержкой.', finding_ids: [] }], contradictions: [], changes_since_previous: ['Первая учебная версия.'], coverage, source_versions: owned.flatMap(p => p.report.report!.inputVersionIds), generated_at: DEMO_TIMESTAMP, observation_cutoff_at: DEMO_TIMESTAMP, language: 'ru', availableLanguages: ['ru'] };
    const report: ReportVersion = { id: `${body.subject.id}-report-1`, subject: body.subject, version: 1, inputVersionIds: body.source_versions, rulesVersion: 'r1-r6-2026-10-15', runnerVersion: 'authored-demo-fixture', body, generatedAt: DEMO_TIMESTAMP, publishedAt: DEMO_TIMESTAMP, observationCutoffAt: DEMO_TIMESTAMP, authoredFixture: true, dataset: 'demo' };
    companies.push({ id: body.subject.id, name, formerNames: [], description: DEMO_NOTICE, legalEntities: [entity], relations: [relation], projectIds: owned.map(p => p.id), projects: owned, timeline: body.timeline, materialIds: owned.flatMap(p => p.materialIds), metrics: [{ key: 'commissioned', label: 'Подтвержденные учебные вводы', value: owned.filter(p => p.stage === 'commissioned' && p.deadlines.some(d => d.kind === 'actual')).length, unit: 'проектов', formula: 'Число проектов с учебным документом фактического ввода; не доля всех неизвестных исходов', numerator: owned.filter(p => p.stage === 'commissioned').length, denominator: owned.length, period: 'Вся найденная учебная история', coverage: `${owned.length} учебных проектов; сведения о сроках неполны`, projectIds: owned.map(p => p.id) }], report: { status: 'ready', lastError: null, report, history: [{ id: report.id, version: 1, publishedAt: DEMO_TIMESTAMP }] }, synthetic: true, dataset: 'demo' });
  }
  const archivedReports:ReportVersion[]=[];
  for (const material of materials) {
    const history:ReportState['history']=[];
    for(const [index,version] of material.versions.entries()){
      version.metadata=structuredClone(material.metadata);
      const oldContract=material.id==='demo-material-15'&&index===0;const newContract=material.id==='demo-material-15'&&index>0;
      const body: ReportBody = { subject:{type:'material',id:material.id},scope:{partIds:[],legalEntityIds:[]},summary:`${version.title}. ${DEMO_NOTICE}`,findings:[{id:`${version.id}-own-finding`,kind:material.kind==='advertisement'||material.kind==='telegram'?'author_claim':'source_fact',text:version.title,explanation:version.text,subject:{type:'material',id:material.id},projectId:null,partIds:[],eventDate:version.sourceCreatedAt,evidenceIds:version.fragments.map(f=>f.id),lawReferences:[]}],timeline:[],strengths:newContract?['Возврат полный в течение 10 календарных дней.']:[],concerns:oldContract?['Удержание 30 процентов и ожидание 90 календарных дней.']:[],unknowns:[{text:version.sourceCreatedAt.value?'Подлинность реального документа этим учебным текстом не подтверждается.':'Дата создания неизвестна; дата загрузки не подменяет ее.',finding_ids:[]}],contradictions:[],changes_since_previous:newContract?['Удержание отменено, срок возврата сокращен до 10 дней. Прежняя редакция сохранена.']:['Первая учебная версия.'],coverage,source_versions:[version.sourceVersionId],generated_at:DEMO_TIMESTAMP,observation_cutoff_at:DEMO_TIMESTAMP,language:'ru',availableLanguages:['ru']};
      const report:ReportVersion={id:`${material.id}-report-${index+1}`,subject:body.subject,version:index+1,inputVersionIds:body.source_versions,rulesVersion:'r1-r6-2026-10-15',runnerVersion:'authored-demo-fixture',body,generatedAt:DEMO_TIMESTAMP,publishedAt:DEMO_TIMESTAMP,observationCutoffAt:DEMO_TIMESTAMP,authoredFixture:true,dataset:'demo'};
      history.push({id:report.id,version:report.version,publishedAt:report.publishedAt});
      if(index===material.versions.length-1)material.report={status:'ready',lastError:null,report,history};else archivedReports.push(report);
    }
  }
  for(const project of projects){const {report,...snapshot}=project;if(report.report)report.report.body.projectSnapshot=structuredClone(snapshot);}
  return { regions, sources, projects, companies, materials, sourceVersions, signals, jobs: [], audit: [], identityQueue: [], archivedReports };
}
