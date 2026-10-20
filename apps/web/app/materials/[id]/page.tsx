import Link from "next/link";
import type { Evidence } from "@saq/domain";
import { notFound } from "next/navigation";
import { DataError, getCompany, getMaterial, getProject, getDocumentPreview, getPublicMaterialFileMetadata, getReport, listAcceptedProjectImages, listMaterialAdvertisementImages, listMaterialFacebookPhotos, type AcceptedProjectImage } from "@saq/db";
import { AdminForm, Badge, EvidenceList, Field, Metadata, Panel, Timeline } from "@saq/ui";
import { StoredReport } from "../../../components/stored-report";
import { SourceReader } from "../../../components/source-reader";
import { MaterialReturnLink } from "../../../components/material-return-link";
import { DocumentEvidence, DocumentPreview } from "../../../components/document-preview";
import { DocumentContents } from "../../../components/document-ui";
import { CollectionRefresh } from "../../../components/collection-refresh";
import { date, dictionary, href, label, language, one, type SearchValues } from "../../../lib/i18n";
import { catalogueOrigin, documentReturnLocation } from "../../../lib/catalogue-location";
import { externalUrl, loadMaterials, materialContextViews, materialReport, publicMaterialCitation, sourcedDate, timelineViews } from "../../../lib/present";
import { isDocumentMedia, isStructuredMaterial, mapStructuredMaterialFields } from "../../../lib/structured-material";
import { requireStaff } from "../../../lib/auth";
import { DEMO_BANNERS } from "../../../../../packages/domain/src/demo-assets";
import { OpenedVersion } from "../../../components/opened-version";
import { openedVersionToken } from "../../../lib/view-receipts";
import { NativeAdReading } from "../../../components/native-ad-reading";

import { ReasonField } from "../../../components/admin-fields";
function materialReadingMetadata(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const reading = value as Record<string, unknown>;
  if (!["pending", "reviewed", "partial", "unavailable", "fetch_failed"].includes(String(reading.status))) return null;
  const groups = Array.isArray(reading.groups) ? reading.groups.filter((group): group is { label: string; text: string } =>
    !!group && typeof group === "object" && typeof group.label === "string" && typeof group.text === "string" && !!group.text.trim()) : [];
  const statements = Array.isArray(reading.statements) ? reading.statements.filter((text): text is string => typeof text === "string" && !!text.trim()) : [];
  const visualPages = Array.isArray(reading.visualPages) ? reading.visualPages.filter((page): page is number => typeof page === "number" && Number.isInteger(page) && page > 0) : [];
  const title = typeof reading.title === "string" && reading.title.trim() ? reading.title : null;
  const rawCoverage = reading.coverage && typeof reading.coverage === "object" && !Array.isArray(reading.coverage) ? reading.coverage as Record<string, unknown> : null;
  const coverage = rawCoverage && typeof rawCoverage.totalBlocks === "number" && Number.isInteger(rawCoverage.totalBlocks) && rawCoverage.totalBlocks >= 0
    && typeof rawCoverage.processedBlocks === "number" && Number.isInteger(rawCoverage.processedBlocks) && rawCoverage.processedBlocks >= 0 && rawCoverage.processedBlocks <= rawCoverage.totalBlocks
    ? {
      totalBlocks: rawCoverage.totalBlocks,
      processedBlocks: rawCoverage.processedBlocks,
      processedPages: Array.isArray(rawCoverage.processedPages) ? rawCoverage.processedPages.filter((page): page is number => typeof page === "number" && Number.isInteger(page) && page > 0) : [],
      missingTextPages: Array.isArray(rawCoverage.missingTextPages) ? rawCoverage.missingTextPages.filter((page): page is number => typeof page === "number" && Number.isInteger(page) && page > 0) : [],
    } : null;
  return { status: String(reading.status), title, textOrigin: typeof reading.textOrigin === "string" ? reading.textOrigin : null, summary: typeof reading.summary === "string" ? reading.summary : null, groups, statements, coverage, visualPages, visualPageCount: typeof reading.visualPageCount === "number" && Number.isInteger(reading.visualPageCount) && reading.visualPageCount > 0 ? reading.visualPageCount : null };
}

function saleListingMetadata(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const listing = value as Record<string, unknown>;
  const sourceUrl = typeof listing.sourceUrl === "string" ? externalUrl(listing.sourceUrl) : null;
  if (!sourceUrl) return null;
  const price = listing.price && typeof listing.price === "object" ? listing.price as Record<string, unknown> : null;
  return {
    sourceUrl,
    price: price && typeof price.amount === "number" && Number.isFinite(price.amount) && price.amount > 0
      && typeof price.currency === "string" && /^[A-Z]{3}$/.test(price.currency)
      ? { amount: price.amount, currency: price.currency } : null,
    description: typeof listing.description === "string" && listing.description.trim() ? listing.description : null,
  };
}

function legacySaleListing(value: string | null): boolean {
  if (!value) return false;
  const url = new URL(value);
  return ["krisha.kz", "www.krisha.kz"].includes(url.hostname) && /^\/a\/show\/\d+\/?$/.test(url.pathname);
}

async function materialImages(projectIds: string[], sourceUrls: string[]): Promise<AcceptedProjectImage[]> {
  const images = new Map<string, AcceptedProjectImage>();
  for (const projectId of projectIds) {
    let page = 1;
    for (;;) {
      const result = await listAcceptedProjectImages(projectId, { page, pageSize: 100 });
      for (const image of result.items) {
        if (image.imageUrl && image.origins.some(origin => origin.sourceUrl && sourceUrls.includes(origin.sourceUrl))) images.set(image.id, image);
      }
      if (result.page * result.pageSize >= result.total) break;
      page++;
    }
  }
  return [...images.values()];
}

export default async function MaterialPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchValues> }) {
  const staff = await requireStaff();
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const lang = language(query.lang); const t = dictionary(lang); const versionId = one(query.version);
  const from = documentReturnLocation(one(query.from), `/materials/${encodeURIComponent(id)}`);
  const catalogueFrom = catalogueOrigin(from ?? "");
  const material = await getMaterial(id, { versionId, includeReading: true, readingActor: staff }).catch(error => {
    if (error instanceof DataError && error.status === 404) return null;
    throw error;
  }); if (!material) notFound();
  const version = material.versions.find(item => item.id === (versionId || material.currentVersionId) || (versionId && item.sourceVersionId === versionId));
  if (versionId && !version) notFound();
  const reading = materialReadingMetadata(version?.metadata?.materialReading);
  const internalDescriptor = version?.metadata?.internalSourceReading as { versionId?: unknown; fragments?: Evidence[] } | undefined;
  const internalFragments = internalDescriptor?.versionId === version?.id && Array.isArray(internalDescriptor?.fragments)
    ? internalDescriptor.fragments : [];
  const selectedReport = version ? await materialReport(material, version.id) : null;
  const linkedReport = one(query.report) ? await getReport(one(query.report)) : null;
  const contextReport = linkedReport && version && linkedReport.inputVersionIds.includes(version.sourceVersionId) ? linkedReport : selectedReport;
  const materials = await loadMaterials([material.id], selectedReport?.id);
  const related = (await Promise.all(material.links.map(async link => {
    const subject = link.subject.type === "project" ? await getProject(link.subject.id) : link.subject.type === "company" ? await getCompany(link.subject.id) : await getMaterial(link.subject.id, { readingActor: staff });
    if (!subject) return null;
    if (link.subject.type === "project" && (!("identityStatus" in subject) || subject.identityStatus !== "confirmed")) return null;
    const name = "name" in subject ? subject.name : "title" in subject ? subject.title : null;
    if (!name) return null;
    const scope = "parts" in subject ? subject.parts.filter(part => link.partIds.includes(part.id)).map(part => part.name).join(", ") : "";
    return { link, name, scope, risk: "risk" in subject ? subject.risk : null };
  }))).filter(item => item !== null);
  const factorNames = { R1: "Основания привлечения денег", R2: "Предложение оплаты", R3: "Реклама строящегося жилья", R4: "Коллективное обращение", R5: "Расхождение готовности", R6: "Срыв сроков или простой" } as const;
  const basisChoices = version ? related.flatMap(item => item.link.subject.type === "project" && item.risk
    ? item.risk.factors.filter(factor => factor.state === "confirmed" && factor.evidenceIds.some(id => version.fragments.some(fragment => fragment.id === id)))
      .map(factor => ({ value: `${item.link.subject.id}|${factor.code}`, label: `${item.name} — ${lang === "kz" ? factor.code : factorNames[factor.code]}` }))
    : []) : [];
  const attribution = version?.fragments.find(fragment => fragment.attribution)?.attribution;
  const original = externalUrl(attribution?.sourceUrl ?? material.url);
  const isNativeAdvertisement = material.kind === "advertisement" && ["google-ads", "meta-ads"].includes(material.sourceId);
  // Demo creatives come only from the authored asset allowlist, never a material-supplied URL.
  const demoBanner = material.synthetic && material.dataset === "demo" && material.kind === "advertisement"
    && version?.extractionVersion === "demo-authored-1" && version.id === `${material.id}-v1`
    && version.sourceVersionId === `${material.id}-source-v1`
    ? DEMO_BANNERS.find(banner => material.id === `demo-material-${banner.materialIndex}`
      && material.links.some(link => link.confirmed && link.subject.type === "project" && link.subject.id === banner.projectId))
    : undefined;
  const saleListing = saleListingMetadata(version?.metadata?.saleListing);
  const isListing = Boolean(saleListing) || legacySaleListing(original);
  const isDocument = Boolean(version && isDocumentMedia(version));
  const isStructured = Boolean(version && (isNativeAdvertisement || isStructuredMaterial(material, version)));
  const structuredGroups = version && isStructured ? mapStructuredMaterialFields(material, version, lang) : [];
  const isPublication = !isDocument && !isStructured;
  const sourceFragments = version?.fragments ?? [];
  const advertisementQuotations = isNativeAdvertisement && version ? sourceFragments.filter(fragment =>
    (fragment.locator.startsWith("public-native-ad-quotation:text:") || fragment.locator.startsWith("public-native-ad-image-quotation:")) && fragment.attribution
    && fragment.sourceVersionId === version.sourceVersionId && fragment.extractionVersion === version.extractionVersion) : [];
  const structuredCitationAnchors = isStructured && version && contextReport ? new Set<string>() : null;
  if (structuredCitationAnchors && version && contextReport) for (const finding of contextReport.body.findings) {
    for (const citation of finding.evidenceCitations ?? []) {
      if (!finding.evidenceIds.includes(citation.evidenceId)) continue;
      const visible = publicMaterialCitation(material, version, citation);
      if (visible) structuredCitationAnchors.add(visible.anchor);
    }
  }
  const citedVersions = version && contextReport ? material.versions.flatMap(candidate => {
    if (candidate.id === version.id || candidate.sourceVersionId !== version.sourceVersionId) return [];
    const citation = contextReport.body.findings.flatMap(finding => (finding.evidenceCitations ?? [])
      .filter(citation => finding.evidenceIds.includes(citation.evidenceId)))
      .find(citation => publicMaterialCitation(material, candidate, citation));
    return citation ? [{ version: candidate, fragmentId: citation.evidenceId }] : [];
  }) : [];
  const hasPublicPublicationText = Boolean(version && (sourceFragments.some(fragment => fragment.text.trim()) || version.text.trim()));
  const images = isListing && !material.synthetic && material.dataset === "production"
    ? await materialImages([...new Set(related.filter(item => item.link.confirmed && item.link.subject.type === "project").map(item => item.link.subject.id))], [original, saleListing?.sourceUrl].filter((url): url is string => Boolean(url)))
    : [];
  const advertisementImages = material.kind === "advertisement" && !isListing && version && !material.synthetic && material.dataset === "production"
    ? await listMaterialAdvertisementImages(material.id, version.id)
    : [];
  const facebookPhotos = version && version.metadata?.facebookPhoto && !material.synthetic
    ? await listMaterialFacebookPhotos(staff, material.id, version.id) : [];
  const documentPreview = version && version.contentType.split(";")[0].trim().toLowerCase() === "application/pdf" && !material.synthetic && material.dataset === "production"
    ? await getDocumentPreview(material.id, version.id, staff)
    : null;
  const dateSources = [...new Set([version?.publishedAt, version?.sourceCreatedAt].flatMap(value => value?.value ? [...value.provenance.matchAll(/https?:\/\/[^\s,<>"]+/g)].map(match => externalUrl(match[0])).filter((url): url is string => Boolean(url)) : []))].filter(url => url !== original);
  const contexts = materialContextViews(material, version?.id, lang);
  const materialHref = href(`/materials/${encodeURIComponent(material.id)}`, lang, { ...(version ? { version: version.id } : {}), ...(from ? { from } : {}), ...(contextReport ? { report: contextReport.id } : {}) });
  const reportHref = contextReport ? contextReport.subject.type === "project"
    ? `${href(`/projects/${encodeURIComponent(contextReport.subject.id)}`, lang, { report: contextReport.id })}#report`
    : href(`/reports/${encodeURIComponent(contextReport.id)}`, lang, { from: materialHref }) : undefined;
  const rawAuthors = version?.metadata?.authors;
  const authors = (attribution?.authors ?? (Array.isArray(rawAuthors) ? rawAuthors : [])).filter((author): author is string => typeof author === "string" && Boolean(author.trim()));
  const fallbackAuthor = version?.id === material.currentVersionId ? material.author : null;
  const author = authors.length ? authors.join(", ") : fallbackAuthor;
  const metadata = [
    ...(saleListing?.price ? [{ label: lang === "kz" ? "Бағасы" : "Цена", value: `${new Intl.NumberFormat(lang === "kz" ? "kk-KZ" : "ru-KZ").format(saleListing.price.amount)} ${saleListing.price.currency}` }] : []),
    ...(isDocument && typeof version?.metadata?.filename === "string" && version.metadata.filename.trim() ? [{ label: lang === "kz" ? "Түпнұсқа файл атауы" : "Исходное имя файла", value: version.metadata.filename }] : []),
    ...(reading?.title && attribution?.title && attribution.title !== reading.title ? [{ label: lang === "kz" ? "Дереккөз тақырыбы" : "Заголовок источника", value: attribution.title }] : []),
    ...(author ? [{ label: t.actor, value: author }] : []),
    ...(version && (version.publishedAt.value || isPublication) ? [{ label: t.publicationDate, value: sourcedDate(version.publishedAt, lang) }] : []),
    ...(version?.sourceCreatedAt.value ? [{ label: t.issuedDate, value: sourcedDate(version.sourceCreatedAt, lang) }] : []),
    ...(version ? [{ label: t.fetchedDate, value: date(version.fetchedAt, lang) }, { label: t.extraction, value: label(version.extractionStatus, lang) }] : []),
    { label: lang === "kz" ? "Материал бойынша есеп" : "Отчёт по материалу", value: label(selectedReport ? material.report.status : material.report.report ? "missing" : material.report.status, lang) },
    ...(material.language === "kk" || material.language === "ru" ? [{ label: t.reportLanguage, value: material.language === "kk" ? "Қазақша" : "Русский" }] : []),
  ];
  const savedFile = version ? await getPublicMaterialFileMetadata(material.id, version.id, staff) : null;
  const fileHref = savedFile && version ? href(`/api/materials/${encodeURIComponent(material.id)}/file`, lang, { version: version.id }) : null;
  const textNotice = version?.extractionStatus === "failed" ? (lang === "kz" ? "Мәтінді алу қатемен аяқталды." : "Извлечение текста завершилось ошибкой.")
    : version?.extractionStatus === "needs_ocr" ? (lang === "kz" ? "Сканды тану қажет." : "Для текста требуется распознавание скана.")
      : (lang === "kz" ? "Бұл нұсқада сақталған мәтін немесе дәйексөз жоқ." : "В этой версии нет сохранённого текста или цитат.");
  const imageFigures = images.map(image => <figure key={image.id}><img src={image.imageUrl!} alt={version?.title ?? material.title} width={image.width} height={image.height} loading="lazy" style={{ maxWidth: "100%", height: "auto" }} />{image.origins.filter(origin => origin.sourceUrl && [original, saleListing?.sourceUrl].includes(origin.sourceUrl)).map((origin, index) => <figcaption key={`${origin.sourceId}-${index}`}><a href={origin.sourceUrl!} target="_blank" rel="noreferrer">{origin.sourceName} ↗</a></figcaption>)}</figure>);
  return <main id="main" className="source-page" lang={lang === "kz" ? "kk" : "ru"}>
    <CollectionRefresh active={!versionId && reading?.status === "pending"} />
    {version && <OpenedVersion csrf={staff.csrf} token={openedVersionToken(staff, { kind: "material", subjectId: material.id, versionId: version.id })} />}
    <MaterialReturnLink fallback={from ?? reportHref ?? href("/", lang)} lang={lang}>{reportHref ? (lang === "kz" ? "Есепке оралу" : "Вернуться в отчёт") : t.catalogue}</MaterialReturnLink>
    <div className="page-heading source-heading"><div><h1>{reading?.title ?? attribution?.title ?? version?.title ?? material.title}</h1><div className="page-meta"><span>{isListing ? `${lang === "kz" ? "Жинау көзі" : "Источник сбора"}: ${material.sourceName}` : attribution?.publisher ?? material.sourceName}</span><span>{isListing ? (lang === "kz" ? "Хабарландыру" : "Объявление") : label(material.kind, lang)}</span>{version && <span>{t.version} {version.version}</span>}{material.synthetic && <Badge tone="demo">{t.synthetic}</Badge>}</div></div><div className="actions">{fileHref && <a className="button secondary" href={fileHref}>{lang === "kz" ? "Түпнұсқаны жүктеу" : "Скачать оригинал"}</a>}{original && <a className="button secondary" href={original} target="_blank" rel="noreferrer">{t.original} ↗</a>}</div></div>
    {staff && version && related.some(item => item.link.subject.type === "project" && item.link.confirmed) && <div className="material-review-actions">
      <AdminForm endpoint="/api/work" action="material-reject-link" csrf={staff.csrf} returnTo={href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: version.id, ...(from ? { from } : {}) })} lang={lang} submitLabel={lang === "kz" ? "Материалды ЖК талдауынан шығару" : "Отклонить материал"}>
        <input type="hidden" name="materialId" value={material.id} />
        <Field label={lang === "kz" ? "Тұрғын үй кешенімен байланыс" : "Связь с ЖК"}><select name="linkId" required defaultValue=""><option value="">{lang === "kz" ? "ЖК таңдаңыз" : "Выберите ЖК"}</option>{related.filter(item => item.link.subject.type === "project" && item.link.confirmed).map(item => <option key={item.link.id} value={item.link.id}>{item.name}{item.scope ? ` — ${item.scope}` : ""}</option>)}</select></Field>
        <ReasonField lang={lang} />
      </AdminForm>
      {basisChoices.length > 0 && <AdminForm endpoint="/api/work" action="material-reject-basis" csrf={staff.csrf} returnTo={href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: version.id, ...(from ? { from } : {}) })} lang={lang} submitLabel={lang === "kz" ? "Ұпай негізін қабылдамау" : "Отклонить основание балла"}>
        <input type="hidden" name="materialId" value={material.id} /><input type="hidden" name="versionId" value={version.id} />
        <Field label={lang === "kz" ? "ЖК және тәуекел факторы" : "ЖК и фактор риска"}><select name="choice" required defaultValue=""><option value="">{lang === "kz" ? "Негізді таңдаңыз" : "Выберите основание"}</option>{basisChoices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}</select></Field>
        <ReasonField lang={lang} />
      </AdminForm>}
    </div>}
    {material.versions.length > 1 && <nav className="part-switch" aria-label={t.versions}>{material.versions.map(item => <Link replace key={item.id} href={href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: item.id, ...(from ? { from } : {}), ...(contextReport?.inputVersionIds.includes(item.sourceVersionId) ? { report: contextReport.id } : {}) })} aria-current={item.id === version?.id ? "page" : undefined}>{t.version} {item.version} — {date(item.fetchedAt, lang)}</Link>)}</nav>}
    {citedVersions.length > 0 && contextReport && <aside className="notice">
      <p>{lang === "kz" ? "Бұл есепте дереккөздің басқа нұсқасы пайдаланылған. Оның жарияланған негіздерін дәл сол нұсқадан ашыңыз." : "В этом отчёте использована другая версия источника. Опубликованные основания отчёта доступны в той версии."}</p>
      {citedVersions.map(item => <p key={item.version.id}><Link href={`${href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: item.version.id, report: contextReport.id, ...(from ? { from } : {}) })}#fragment-${encodeURIComponent(item.fragmentId)}`}>{t.version} {item.version.version} — {lang === "kz" ? "есепте пайдаланылған фрагмент" : "фрагмент, использованный в отчёте"} →</Link></p>)}
    </aside>}
    {documentPreview && version && <DocumentPreview key={version.id} preview={documentPreview} title={reading?.title ?? version.title ?? material.title} lang={lang} />}
    {demoBanner && <section aria-label={lang === "kz" ? "Оқу жарнамасының макеті" : "Макет учебной рекламы"}>
      <h2>{lang === "kz" ? "Оқу жарнамасының макеті" : "Макет учебной рекламы"}</h2>
      <figure><img src={`/demo-assets/${demoBanner.file}`} alt={demoBanner.text.replaceAll("\n", " ")} width={demoBanner.width} height={demoBanner.height} loading="lazy" style={{ maxWidth: "100%", height: "auto" }} />
        <figcaption>{lang === "kz" ? "Ойдан шығарылған жарнама. Суреттегі мәтін:" : "Вымышленная реклама. Текст изображения:"}<p className="preserve-lines">{demoBanner.text}</p></figcaption>
      </figure>
      <p className="muted">{lang === "kz" ? "Төлем шарттары суреттен алынбаған: олар оқу хабарландыруының ілеспе мәтінінде бөлек көрсетілген. Бұл жаңа ЖИ талдауы емес." : "Условия оплаты не извлечены из изображения: они отдельно указаны в сопроводительном тексте учебного объявления. Это не новый ИИ-анализ."}</p>
    </section>}
    {advertisementImages.length > 0 && <section aria-label={lang === "kz" ? "Жарнаманы алдын ала қарау" : "Предпросмотр рекламы"}><h2>{lang === "kz" ? "Жарнаманы алдын ала қарау" : "Предпросмотр рекламы"}</h2>{advertisementImages.map(image => <figure key={image.imageId}><img src={image.imageUrl} alt={`${lang === "kz" ? "Жарнамалық креатив" : "Рекламный креатив"}: ${material.sourceName}`} width={image.width} height={image.height} loading="lazy" style={{ maxWidth: "100%", height: "auto" }} /><figcaption>{material.sourceName}</figcaption></figure>)}</section>}
    {facebookPhotos.length > 0 && <section aria-label={lang === "kz" ? "Facebook альбомының түпнұсқасы" : "Оригинал фотоальбома Facebook"}>
      <h2>{lang === "kz" ? "Facebook альбомының түпнұсқасы" : "Оригинал фотоальбома Facebook"}</h2>
      {facebookPhotos.map(image => <figure key={image.imageId}><img src={image.imageUrl} alt={`${material.sourceName}: ${lang === "kz" ? "альбом суреті" : "фото из альбома"}`} width={image.width} height={image.height} loading="lazy" style={{ maxWidth: "100%", height: "auto" }} /></figure>)}
      <p className="muted">{lang === "kz" ? "Бұл альбом суретінің түпнұсқасы, толық қабырға жарияланымы емес. Мәтін, сурет және ЖК-ге тиесілік бөлек тексеріледі." : "Получен оригинал фотографии альбома, не полная публикация стены. Текст, изображение и принадлежность ЖК проверяются отдельно."}</p>
    </section>}
    {reading && <section><p className="eyebrow">{lang === "kz" ? "Қысқаша сипаттама" : "Краткое описание"}</p>
      {reading.summary && <p style={{ whiteSpace: "pre-wrap" }}>{reading.summary}</p>}
      {!!reading.visualPages.length && <p className="muted">{lang === "kz" ? `Көрнекі сипаттама ${reading.visualPageCount ?? "?"} беттің ${reading.visualPages.join(", ")} беттеріне негізделген. Бұл мәтіннің дәйексөзі емес.` : `Визуальное описание основано на страницах ${reading.visualPages.join(", ")} из ${reading.visualPageCount ?? "?"}. Это не дословная цитата текста.`}</p>}
      {reading.status === "pending" ? <p className="muted" role="status">{lang === "kz" ? "Материал алынды. Қысқаша сипаттама дайындалуда; бет автоматты түрде жаңартылады." : "Материал получен. Готовим краткое описание; страница обновится автоматически."}</p>
        : reading.status === "fetch_failed" ? <p className="muted" role="status">{lang === "kz" ? "Түпнұсқа алынбады; материал оқылмады. Сақталған іздеу үзіндісі толық мәтін емес." : "Оригинал не получен; материал не прочитан. Сохранённый поисковый фрагмент не является полным текстом."}</p>
        : reading.status === "unavailable" ? <p className="muted" role="status">{lang === "kz" ? "Материалдың мазмұндық оқылуы аяқталмады; оны оқылған деп санауға болмайды." : "Содержательное чтение материала не завершено; считать его прочитанным нельзя."}</p>
        : reading.textOrigin === "index_only" ? <p className="muted" role="status">{lang === "kz" ? "Тек іздеу үзіндісі оқылды; жарияланымның толық мәтіні алынбаған." : "Прочитан только поисковый фрагмент; полный текст публикации не получен."}</p>
          : reading.status === "partial" && <p className="muted" role="status">{lang === "kz" ? "Материал ішінара оқылды; сипаттама тек алынған мазмұнға негізделген." : "Материал прочитан частично; описание относится только к полученному содержимому."}</p>}
      {reading.coverage && <div className="muted">
        <p>{lang === "kz" ? `Оқылған мәтін блоктары: ${reading.coverage.processedBlocks} / ${reading.coverage.totalBlocks}.` : `Прочитано текстовых блоков: ${reading.coverage.processedBlocks} из ${reading.coverage.totalBlocks}.`}</p>
        {!!reading.coverage.processedPages.length && <p>{lang === "kz" ? `Мәтіні оқылған беттер: ${reading.coverage.processedPages.join(", ")}.` : `Страницы с прочитанным текстом: ${reading.coverage.processedPages.join(", ")}.`}</p>}
        {!!reading.coverage.missingTextPages.length && <p>{lang === "kz" ? `Мәтіні жоқ немесе толық емес беттер: ${reading.coverage.missingTextPages.join(", ")}.` : `Страницы с отсутствующим или неполным текстом: ${reading.coverage.missingTextPages.join(", ")}.`}</p>}
      </div>}
      {original && <p><a href={original} target="_blank" rel="noreferrer">{material.sourceName} ↗</a></p>}
    </section>}
    {reading && isDocument && <DocumentContents groups={reading.groups} statements={reading.statements} lang={lang} />}
    {internalFragments.length > 0 && !isStructured ? <DocumentEvidence citationOnly fragmentIds={internalFragments.map(fragment => fragment.id)} lang={lang}><section aria-label={lang === "kz" ? "Ішкі оқуға арналған сақталған мәтін" : "Сохранённый текст для внутреннего чтения"}>
      <h2>{lang === "kz" ? "Ішкі оқуға арналған сақталған мәтін" : "Сохранённый текст для внутреннего чтения"}</h2>
      <p className="muted">{lang === "kz" ? "Таңдалған нұсқаның алынған мәтіні. Бұл жаңа талдау немесе жария дәйексөз емес." : "Полученный текст выбранной версии. Это не новый разбор и не публичная цитата."}</p>
      <SourceReader key={version!.id} fragments={internalFragments} fullText={internalFragments.map(fragment => fragment.text).join("\n\n")} terms={[]} metadata={metadata} reportHref={reportHref} lang={lang} />
    </section></DocumentEvidence> : isStructured ? <div className="source-layout"><div>
      {sourceFragments.map(fragment => <span id={`fragment-${fragment.id}`} key={fragment.id} />)}
      {structuredCitationAnchors && Array.from(structuredCitationAnchors, anchor => <span id={anchor} key={anchor} />)}
      {isNativeAdvertisement && material.sourceId === "meta-ads" && version && <NativeAdReading version={version} lang={lang} />}
      {advertisementQuotations.length > 0 && <section><h2>{lang === "kz" ? "Жарнамадан жарияланған үзінділер" : "Опубликованные цитаты из рекламы"}</h2><EvidenceList title={t.evidence} items={advertisementQuotations.map(fragment => ({
        id: fragment.id, quote: fragment.text, title: fragment.attribution!.title, publisher: fragment.attribution!.publisher,
        sourceUrl: externalUrl(fragment.attribution!.sourceUrl) ?? undefined, authors: fragment.attribution!.authors,
        locator: lang === "kz" ? "Жарнамадан үзінді" : "Цитата из рекламы", version: `${t.version} ${version!.version}`,
        href: `${materialHref}#fragment-${encodeURIComponent(fragment.id)}`,
      }))} /></section>}
      {imageFigures}
      {structuredGroups.length ? structuredGroups.map((group, index) => <section key={`${group.title}-${index}`}><h2>{group.title}</h2>{group.notice && <p role="status">{group.notice}</p>}{group.rows.length > 0 && <Metadata rows={group.rows} />}</section>) : !reading?.statements.length && <p className="muted">{lang === "kz" ? "Бұл форматта танылған өрістер әзірге жоқ." : "Для этого формата пока нет распознанных полей."}</p>}
      {original && <p><a href={original} target="_blank" rel="noreferrer">{material.sourceName} ↗</a></p>}
    </div><aside className="source-aside"><Metadata rows={metadata} />{dateSources.map(url => <p key={url}><a href={url} target="_blank" rel="noreferrer">{lang === "kz" ? "Күн туралы дереккөз" : "Источник сведений о дате"} ↗</a></p>)}{reportHref && <Link href={reportHref}>{t.report} →</Link>}</aside></div> : isPublication ? <div className="source-layout">
      <div className="evidence">
        {imageFigures}
        {hasPublicPublicationText && <DocumentEvidence citationOnly fragmentIds={sourceFragments.map(fragment => fragment.id)} lang={lang}>{sourceFragments.length ? sourceFragments.map(fragment => <blockquote id={`fragment-${fragment.id}`} key={fragment.id}>{fragment.text}</blockquote>) : <blockquote>{version!.text}</blockquote>}</DocumentEvidence>}
        {(hasPublicPublicationText || !!reading?.summary) && <p>{original ? <a href={original} target="_blank" rel="noreferrer">{attribution?.publisher ?? material.sourceName} ↗</a> : attribution?.publisher ?? material.sourceName}</p>}
        {!hasPublicPublicationText && !reading?.summary && reading?.status !== "pending" && images.length === 0 && <p className="muted">{textNotice}</p>}
      </div>
      <aside className="source-aside"><Metadata rows={metadata} />{dateSources.map(url => <p key={url}><a href={url} target="_blank" rel="noreferrer">{lang === "kz" ? "Күн туралы дереккөз" : "Источник сведений о дате"} ↗</a></p>)}{reportHref && <Link href={reportHref}>{t.report} →</Link>}</aside>
    </div> : version && (sourceFragments.length || version.text) ? <DocumentEvidence citationOnly fragmentIds={sourceFragments.map(fragment => fragment.id)} lang={lang}><SourceReader key={version.id} fragments={sourceFragments} fullText={version.text} terms={version.terms} metadata={metadata} reportHref={reportHref} lang={lang} /></DocumentEvidence> : <div className="source-layout"><div className="empty-state"><h2>{t.noText}</h2><p>{textNotice}</p>{fileHref ? <p><a href={fileHref}>{lang === "kz" ? "Сақталған түпнұсқаны жүктеу" : "Скачать сохранённый оригинал"} →</a></p> : original ? <p>{lang === "kz" ? "Сақталған файл қолжетімсіз. Түпнұсқаны дереккөзден ашуға болады." : "Сохранённый файл недоступен. Оригинал можно открыть у источника."}</p> : <p>{t.originalMissing}</p>}</div><aside className="source-aside"><Metadata rows={metadata} />{reportHref && <Link href={reportHref}>{t.report} →</Link>}</aside></div>}
    {contexts.map(context => <Panel key={context.title} title={context.title}><Metadata rows={context.rows} />{context.note && <p className="muted">{context.note}</p>}</Panel>)}
    {!!related.length && <Panel title={t.related}>{related.map(({ link, name, scope }) => <article className="finding" key={link.id}><h3><Link href={href(`/${link.subject.type === "company" ? "companies" : link.subject.type === "material" ? "materials" : "projects"}/${encodeURIComponent(link.subject.id)}`, lang, link.subject.type === "project" && catalogueFrom ? { from: catalogueFrom } : link.subject.type === "material" ? { from: materialHref } : {})}>{name} →</Link></h3><Metadata rows={[...(scope ? [{ label: t.scope, value: scope }] : []), { label: t.state, value: label(link.confirmed ? "confirmed" : "unverified", lang) }, ...(link.validFrom || link.validTo ? [{ label: t.period, value: `${link.validFrom ? date(link.validFrom, lang) : t.notEstablished} — ${link.validTo ? date(link.validTo, lang) : t.notEstablished}` }] : [])]} /></article>)}</Panel>}
    {(material.originalPublicationId || material.repostIds.length > 0) && <Panel title={t.attribution}>{material.originalPublicationId && <p>{t.original}: <Link href={href(`/materials/${encodeURIComponent(material.originalPublicationId)}`, lang, { from: materialHref })}>{material.originalPublicationId}</Link></p>}{material.repostIds.length > 0 && <ul>{material.repostIds.map(repost => <li key={repost}><Link href={href(`/materials/${encodeURIComponent(repost)}`, lang, { from: materialHref })}>{repost}</Link></li>)}</ul>}</Panel>}
    {!!material.timeline.length && <Panel title={t.timeline}><Timeline items={timelineViews(material.timeline, lang, materials, materialHref)} labels={t} /></Panel>}{selectedReport ? <StoredReport state={material.report} selected={selectedReport} materials={materials} lang={lang} from={materialHref} /> : <Panel title={lang === "kz" ? "Материал бойынша есеп" : "Отчёт по материалу"}><p className="muted">{t.noReport}</p>{material.report.status !== "missing" && <p>{t.state}: {label(material.report.status, lang)}</p>}</Panel>}
  </main>;
}
