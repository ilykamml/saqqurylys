import Link from "next/link";
import type { ProjectSummary } from "@saq/domain";
import { Badge } from "@saq/ui";
import { date, dictionary, href, label, type Language } from "../lib/i18n";
import { CompareToggle } from "./comparison-selection";
import { ProjectCover, Score } from "./document-ui";
import type { UnseenUpdates } from "@saq/db";

export function CatalogueCard({ project, unseen, image, imageWidth, imageHeight, lang, from }: { project: ProjectSummary; unseen?: UnseenUpdates; image?: string | null; imageWidth?: number; imageHeight?: number; lang: Language; from?: string }) {
  const t = dictionary(lang);
  const projectHref = href(`/projects/${encodeURIComponent(project.id)}`, lang, from ? { from } : {});
  const needsReview = project.identityStatus === "needs_review" || project.identityStatus === "draft";
  return <article className="catalogue-card" id={`catalogue-${project.id}`} data-project-id={project.id} data-reveal>
    <Link className={`cover-link${image ? "" : " cover-link-empty"}`} href={projectHref} prefetch={true} style={image && imageWidth && imageHeight ? { aspectRatio: `${imageWidth} / ${imageHeight}` } : undefined}><ProjectCover id={project.id} name={project.name} src={image} /></Link>
    <div className="card-heading"><h2><Link href={projectHref}>{project.name}</Link></h2><Score value={project.score} zone={project.zone} unknownCount={project.unknownCount} lang={lang} /></div>
    <p className="card-address">{project.address || project.city}</p>
    {project.companyId ? <Link className="company-link" href={href(`/companies/${encodeURIComponent(project.companyId)}`, lang, { from })}>{project.companyName} →</Link> : project.companyName && <span className="company-link">{project.companyName}</span>}
    {(unseen?.assessment || unseen?.material) && <div className="card-updates">{unseen.assessment && <Badge>{lang === "kz" ? "Жаңа бағалау" : "Новая оценка"}</Badge>}{unseen.material && <Badge>{lang === "kz" ? "Жаңа материал" : "Новый материал"}</Badge>}</div>}
    {needsReview && <div><Badge>{lang === "kz" ? "Жоба сәйкестігі тексерілуде" : "Принадлежность проекта проверяется"}</Badge></div>}
    {project.synthetic && <div><Badge tone="demo">{t.synthetic}</Badge></div>}
    <div className="card-bottom">{!needsReview && <CompareToggle id={project.id} name={project.name} lang={lang} compact />}<small>{project.reportAt ? date(project.reportAt, lang) : label(project.updateStatus, lang)}</small></div>
  </article>;
}
