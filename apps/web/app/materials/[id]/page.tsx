import Link from "next/link";
import { notFound } from "next/navigation";
import { getCompany, getMaterial, getProject, getReport } from "@saq/db";
import { Badge, Metadata, Panel, Timeline } from "@saq/ui";
import { StoredReport } from "../../../components/stored-report";
import { SourceReader } from "../../../components/source-reader";
import { BackLink } from "../../../components/document-ui";
import { date, dictionary, href, label, language, one, type SearchValues } from "../../../lib/i18n";
import { externalUrl, loadMaterials, materialContextViews, materialReport, sourcedDate, timelineViews } from "../../../lib/present";

export default async function MaterialPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchValues> }) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const lang = language(query.lang); const t = dictionary(lang); const versionId = one(query.version);
  const material = await getMaterial(id); if (!material) notFound();
  const version = material.versions.find(item => item.id === (versionId || material.currentVersionId) || (versionId && item.sourceVersionId === versionId));
  if (versionId && !version) notFound();
  const selectedReport = version ? await materialReport(material, version.sourceVersionId) : null;
  const linkedReport = one(query.report) ? await getReport(one(query.report)) : null;
  const contextReport = linkedReport && version && linkedReport.inputVersionIds.includes(version.sourceVersionId) ? linkedReport : selectedReport;
  const materials = await loadMaterials([material.id], selectedReport?.id);
  const related = (await Promise.all(material.links.map(async link => {
    const subject = link.subject.type === "project" ? await getProject(link.subject.id) : link.subject.type === "company" ? await getCompany(link.subject.id) : await getMaterial(link.subject.id);
    if (link.subject.type === "project" && (!subject || !("identityStatus" in subject) || subject.identityStatus !== "confirmed")) return null;
    const name = subject && "name" in subject ? subject.name : subject && "title" in subject ? subject.title : link.subject.id;
    return { link, name };
  }))).filter(item => item !== null);
  const original = externalUrl(material.url);
  const publicText = material.rights === "public";
  const isNews = material.kind === "news";
  const publicFragments = publicText ? version?.fragments.filter(fragment => fragment.public) ?? [] : [];
  const hasPublicNewsText = publicText && Boolean(version && (publicFragments.some(fragment => fragment.text.trim()) || version.text.trim()));
  const displayDate = (value: NonNullable<typeof version>["publishedAt"]) => isNews
    ? `${date(value.value, lang)}${value.end ? ` — ${date(value.end, lang)}` : ""}`
    : sourcedDate(value, lang);
  const contexts = materialContextViews(material, version?.id, lang);
  const reportHref = contextReport ? href(`/reports/${encodeURIComponent(contextReport.id)}`, lang) : undefined;
  const projection = version?.metadata?.publicProjection;
  const rawAuthors = projection && typeof projection === "object" && "authors" in projection ? projection.authors : version?.metadata?.authors;
  const authors = Array.isArray(rawAuthors) ? rawAuthors.filter((author): author is string => typeof author === "string" && Boolean(author.trim())) : [];
  const author = authors.length ? authors.join(", ") : version?.id === material.currentVersionId ? material.author : null;
  const metadata = [
    ...(author ? [{ label: t.actor, value: author }] : []),
    ...(version?.publishedAt.value ? [{ label: t.publicationDate, value: displayDate(version.publishedAt) }] : []),
    ...(version?.sourceCreatedAt.value ? [{ label: t.issuedDate, value: displayDate(version.sourceCreatedAt) }] : []),
    ...(version ? [{ label: t.fetchedDate, value: date(version.fetchedAt, lang) }, { label: t.extraction, value: label(version.extractionStatus, lang) }] : []),
    ...(material.language === "kk" || material.language === "ru" ? [{ label: t.reportLanguage, value: material.language === "kk" ? "Қазақша" : "Русский" }] : []),
  ];
  const fileHref = !isNews && version?.publicFileAvailable === true ? href(`/api/materials/${encodeURIComponent(material.id)}/file`, lang, { version: version.id }) : null;
  return <main id="main" className="source-page" lang={lang === "kz" ? "kk" : "ru"}>
    <BackLink to={reportHref ?? href("/", lang)}>{reportHref ? (lang === "kz" ? "Есепке оралу" : "Вернуться в отчёт") : t.catalogue}</BackLink>
    <div className="page-heading source-heading"><div><h1>{version?.title ?? material.title}</h1><div className="page-meta"><span>{material.sourceName}</span><span>{label(material.kind, lang)}</span>{version && <span>{t.version} {version.version}</span>}{material.synthetic && <Badge tone="demo">{t.synthetic}</Badge>}</div></div><div className="actions">{fileHref && <a className="button secondary" href={fileHref}>{lang === "kz" ? "Түпнұсқаны жүктеу" : "Скачать оригинал"}</a>}{original && <a className="button secondary" href={original} target="_blank" rel="noreferrer">{t.original} ↗</a>}</div></div>
    {material.versions.length > 1 && <nav className="part-switch" aria-label={t.versions}>{material.versions.map(item => <Link key={item.id} href={href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: item.id, ...(contextReport?.inputVersionIds.includes(item.sourceVersionId) ? { report: contextReport.id } : {}) })} aria-current={item.id === version?.id ? "page" : undefined}>{t.version} {item.version} — {date(item.fetchedAt, lang)}</Link>)}</nav>}
    {isNews ? <div className={hasPublicNewsText ? "source-layout" : undefined}>
      {hasPublicNewsText && <figure className="evidence">
        {publicFragments.length ? publicFragments.map(fragment => <blockquote id={`fragment-${fragment.id}`} key={fragment.id}>{fragment.text}</blockquote>) : <blockquote>{version!.text}</blockquote>}
        <figcaption>{original ? <a href={original} target="_blank" rel="noreferrer">{material.sourceName} ↗</a> : material.sourceName}</figcaption>
      </figure>}
      <aside className="source-aside"><Metadata rows={metadata} />{reportHref && <Link href={reportHref}>{t.report} →</Link>}</aside>
    </div> : publicText && version && (publicFragments.length || version.text) ? <SourceReader key={version.id} fragments={publicFragments} fullText={version.text} terms={version.terms} metadata={metadata} reportHref={reportHref} lang={lang} /> : <div className="source-layout"><div className="empty-state"><h2>{publicText ? t.noText : t.originalRestricted}</h2>{!fileHref && !original && <p>{t.originalMissing}</p>}</div><aside className="source-aside"><Metadata rows={metadata} />{reportHref && <Link href={reportHref}>{t.report} →</Link>}</aside></div>}
    {contexts.map(context => <Panel key={context.title} title={context.title}><Metadata rows={context.rows} />{context.note && <p className="muted">{context.note}</p>}</Panel>)}
    {!!related.length && <Panel title={t.related}>{related.map(({ link, name }) => <article className="finding" key={link.id}><h3><Link href={href(`/${link.subject.type === "company" ? "companies" : link.subject.type === "material" ? "materials" : "projects"}/${encodeURIComponent(link.subject.id)}`, lang)}>{name} →</Link></h3><p>{link.basis}</p><Metadata rows={[{ label: t.scope, value: link.partIds.join(", ") || t.project }, { label: t.state, value: label(link.confirmed ? "confirmed" : "unverified", lang) }, { label: t.period, value: `${link.validFrom ?? t.notEstablished} — ${link.validTo ?? t.notEstablished}` }]} /></article>)}</Panel>}
    {(material.originalPublicationId || material.repostIds.length > 0) && <Panel title={t.attribution}>{material.originalPublicationId && <p>{t.original}: <Link href={href(`/materials/${encodeURIComponent(material.originalPublicationId)}`, lang)}>{material.originalPublicationId}</Link></p>}{material.repostIds.length > 0 && <ul>{material.repostIds.map(repost => <li key={repost}><Link href={href(`/materials/${encodeURIComponent(repost)}`, lang)}>{repost}</Link></li>)}</ul>}</Panel>}
    {!!material.timeline.length && <Panel title={t.timeline}><Timeline items={timelineViews(material.timeline, lang)} labels={t} /></Panel>}{selectedReport && <StoredReport state={material.report} selected={selectedReport} materials={materials} lang={lang} />}
  </main>;
}
