import { NextResponse } from "next/server";
import { addMaterial, addProjectPart, cancelJob, controlProjectResearch, createProject, createRegion, DataError, enableAllKazakhstan, getRegions, getSources, importGeometry, linkMaterial, mergeProjects, rejectMaterialLink, rejectMaterialRiskBasis, requestRefresh, resolveIdentityCandidate, retryJob, reviewSignal, setDemoVisibility, splitProject, updateRegion, updateSource } from "@saq/db";
import { recordViewedVersion } from "@saq/db";
import { readOpenedVersionToken } from "./view-receipts";
import type { Geometry, JobKind, MaterialKind, Role, SourceCoverage, Stage, SubjectType } from "@saq/domain";
import { assertCsrf, assertSameOrigin, readRequestSession, requestOrigin } from "./auth";
import { isAdminHost } from "./host-policy";
import { InputError, readForm } from "./http";
import { externalUrl } from "./present";
import { safeAccessDestination } from "./private-perimeter";

const permissions: Record<string, Role> = { "demo-visibility": "admin", "version-seen": "analyst", "region": "admin", "region-create": "admin", "regions-enable-all": "admin", "source": "admin", "project-create": "admin", "project-part-add": "admin", "project-stop": "admin", "project-archive": "admin", "material-add": "analyst", "material-link": "analyst", "material-reject-link": "analyst", "material-reject-basis": "analyst", "identity-resolve": "admin", "project-merge": "admin", "project-split": "admin", "geometry-import": "admin", "job-retry": "admin", "job-cancel": "admin", "refresh": "analyst", "signal-review": "analyst" };
const materialKinds: MaterialKind[] = ["document", "advertisement", "news", "telegram", "court_act", "official_notice", "law", "observation"];
const stages: Stage[] = ["announced", "design", "construction", "paused", "commissioned", "cancelled", "unknown"];

export async function handleFormAction(request: Request, action: string, surface: "admin" | "work") {
  if (surface === "admin" && !isAdminHost(request.headers)) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!Object.hasOwn(permissions, action) || permissions[action] !== (surface === "admin" ? "admin" : "analyst")) return NextResponse.json({ error: "not_found" }, { status: 404 });
  try { assertSameOrigin(request); } catch { return NextResponse.json({ error: "forbidden" }, { status: 403 }); }
  const actor = await readRequestSession(request);
  if (!actor) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (surface === "admin" && actor.role !== "admin") return NextResponse.json({ error: "forbidden" }, { status: 403 });
  let returnTo = surface === "admin" ? "/admin" : "/work/materials";
  let lang = "ru";
  let createdMaterialId: string | undefined;
  try {
    const form = await readForm(request);
    try { assertCsrf(form.get("csrf"), actor); } catch { return NextResponse.json({ error: "forbidden" }, { status: 403 }); }
    const field = (key: string, required = false, maxLength = 200): string => {
      const raw = form.get(key);
      if (raw !== null && typeof raw !== "string") throw new InputError(`Недопустимое поле: ${key}`);
      const value = (raw ?? "").trim();
      if (value.length > maxLength || (required && !value)) throw new InputError(`Проверьте поле: ${key}`);
      return value;
    };
    if (action === "version-seen") {
      const target = readOpenedVersionToken(actor, field("token", true, 4000));
      if (!target) return NextResponse.json({ error: "forbidden" }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
      await recordViewedVersion(actor, target);
      return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
    }
    lang = field("lang") === "kz" ? "kz" : "ru";
    const desiredReturn = field("returnTo", false, 500);
    const safeReturnDestination = safeAccessDestination(desiredReturn);
    if (!safeReturnDestination.startsWith("/admin") || (actor.role === "admin" && isAdminHost(request.headers))) returnTo = safeReturnDestination;
    let reason = field("reason", action !== "material-add", 2000);
    const list = (key: string): string[] => form.getAll(key).flatMap(raw => typeof raw === "string" ? raw.split(/[\n,]/) : []).map(value => value.trim()).filter(Boolean);
    const number = (key: string, minimum: number, maximum: number): number => {
      const value = Number(field(key, true));
      if (!Number.isInteger(value) || value < minimum || value > maximum) throw new InputError(`Проверьте число: ${key}`);
      return value;
    };
    const json = (key: string, maxLength: number): unknown => {
      const value = field(key, false, maxLength);
      if (!value) return undefined;
      try { return JSON.parse(value); } catch { throw new InputError(`Некорректный JSON: ${key}`); }
    };
    const subject = (): { type: SubjectType; id: string } => {
      const type = field("subjectType") || "project";
      if (!["project", "company", "material"].includes(type)) throw new InputError("Неизвестный тип субъекта");
      return { type: type as SubjectType, id: field("subjectId", true) };
    };
    switch (action) {
      case "demo-visibility": await setDemoVisibility(form.has("visible")); break;
      case "region-create": {
        const kind = field("kind") || "city";
        if (kind !== "city" && kind !== "region") throw new InputError("Неизвестный вид региона");
        const externalIds = json("externalIds", 16000);
        if (externalIds !== undefined && (!externalIds || typeof externalIds !== "object" || Array.isArray(externalIds) || Object.values(externalIds).some(value => typeof value !== "string" && (typeof value !== "number" || !Number.isFinite(value))))) throw new InputError("Внешние коды должны быть объектом со строковыми или числовыми значениями");
        await createRegion(actor, { id: field("id") || undefined, name: field("name", true), nameKk: field("nameKk", true), parentId: field("parentId", true), kind, externalIds: externalIds as Record<string, string | number> | undefined, reason }); break;
      }
      case "region": {
        const externalIds = json("externalIds", 16000);
        if (externalIds !== undefined && (!externalIds || typeof externalIds !== "object" || Array.isArray(externalIds) || Object.values(externalIds).some(value => typeof value !== "string" && (typeof value !== "number" || !Number.isFinite(value))))) throw new InputError("Внешние коды должны быть объектом со строковыми или числовыми значениями");
        await updateRegion(actor, { id: field("id", true), discoveryEnabled: form.has("discoveryEnabled"), publicEnabled: form.has("publicEnabled"), schedulesEnabled: form.has("schedulesEnabled"), externalIds: externalIds as Record<string, string | number> | undefined, reason }); break;
      }
      case "regions-enable-all": await enableAllKazakhstan(actor, { reason }); break;
      case "source": {
        const coverage = json("coverage", 64000);
        const config = json("config", 32000);
        if (coverage !== undefined && !Array.isArray(coverage)) throw new InputError("Покрытие должно быть массивом регионов");
        if (config !== undefined && (!config || typeof config !== "object" || Array.isArray(config))) throw new InputError("Настройки должны быть объектом JSON");
        await updateSource(actor, { id: field("id", true), enabled: form.has("enabled"), discoveryEnabled: form.has("discoveryEnabled"), coverage: coverage as SourceCoverage[] | undefined, config: config as Record<string, unknown> | undefined, schedule: { intervalHours: number("intervalHours", 1, 8760), analysisHour: number("analysisHour", 0, 23), concurrency: number("concurrency", 1, 8), minDelayMs: number("minDelayMs", 250, 3600000), maxRequestsPerRun: number("maxRequestsPerRun", 1, 10000), timezone: field("timezone", true) }, reason }); break;
      }
      case "project-create": {
        const stage = field("stage") || "unknown";
        if (!stages.includes(stage as Stage)) throw new InputError("Неизвестная стадия");
        const sourceUrls = field("sourceUrls", false, 8000).split(/\n/).map(value => value.trim()).filter(Boolean);
        if (sourceUrls.some(url => !externalUrl(url))) throw new InputError("Укажите полные HTTP или HTTPS ссылки без паролей");
        await createProject(actor, { name: field("name", true), address: field("address", true, 500), regionId: field("regionId", true), cityId: field("cityId", true), stage: stage as Stage, description: field("description", false, 5000), companyId: field("companyId") || null, sourceUrls, reason }); break;
      }
      case "project-part-add": {
        const stage = field("stage") || "unknown";
        if (!stages.includes(stage as Stage)) throw new InputError("Неизвестная стадия");
        await addProjectPart(actor, { projectId: field("projectId", true), name: field("name", true), stage: stage as Stage, reason }); break;
      }
      case "project-stop":
      case "project-archive": await controlProjectResearch(actor, { projectId: field("projectId", true), action: action === "project-archive" ? "archive" : "stop", reason }); break;
      case "material-add": {
        const kind = field("kind") || "document";
        if (!materialKinds.includes(kind as MaterialKind)) throw new InputError("Неизвестный тип материала");
        const url = field("url", false, 3000);
        if (url && !externalUrl(url)) throw new InputError("Укажите полный HTTP или HTTPS адрес без пароля");
        const upload = form.get("file");
        let bytes: Uint8Array | undefined; let filename: string | undefined; let contentType: string | undefined;
        if (upload instanceof File && upload.size > 0) {
          if (upload.size > 15 * 1024 * 1024) throw new InputError("Файл превышает 15 МБ");
          const extension = upload.name.split(".").pop()?.toLowerCase();
          const allowed: Record<string, string> = { pdf: "application/pdf", txt: "text/plain" };
          if (!extension || !Object.hasOwn(allowed, extension)) throw new InputError("Поддерживаются PDF и TXT. GeoJSON добавляется в разделе объектов.");
          bytes = new Uint8Array(await upload.arrayBuffer());
          if (extension === "pdf" && Buffer.from(bytes.subarray(0, 5)).toString() !== "%PDF-") throw new InputError("Файл не является PDF");
          filename = upload.name.replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 150);
          contentType = allowed[extension];
        }
        const text = field("text", false, 500000);
        if (!text && !url && !bytes) throw new InputError("Добавьте текст, ссылку или файл");
        const enteredTitle = field("title", false, 500);
        const titleFromFilename = filename ? (filename.replace(/\.[^.]+$/u, "").trim() || filename) : "";
        const titleFromText = text.split(/\r?\n/u).map(line => line.trim()).find(Boolean)?.slice(0, 500) || "";
        let titleFromUrl = "";
        if (url) {
          const parsedUrl = new URL(url);
          const lastSegment = parsedUrl.pathname.split("/").filter(Boolean).at(-1) || "";
          try { titleFromUrl = decodeURIComponent(lastSegment).slice(0, 500); } catch { titleFromUrl = lastSegment.slice(0, 500); }
          if (!titleFromUrl) titleFromUrl = parsedUrl.hostname;
        }
        const title = enteredTitle || titleFromFilename || titleFromText || titleFromUrl;
        if (!title) throw new InputError("Добавьте название или материал с которого его можно определить");
        const subjectId = field("subjectId");
        const targetSubject = subjectId ? subject() : undefined;
        const projectReason = targetSubject?.type === "project"
          ? (lang === "kz" ? "Материал ЖК-ге қосылды" : "Материал добавлен к ЖК")
          : "";
        const basis = field("basis", false, 2000) || projectReason;
        if (targetSubject?.type === "project") reason = projectReason;
        else if (!reason) reason = lang === "kz" ? "Қызметкердің материалды қолмен қосуы" : "Добавление материала сотрудником через обычную форму";
        const rights = "metadata_only";
        const issued = field("sourceCreatedAt"); const published = field("publishedAt");
        for (const value of [issued, published]) if (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)) throw new InputError("Проверьте дату");
        const enteredFields = (fields: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(fields).filter(([, value]) => value));
        const court: Record<string, unknown> = enteredFields({ caseNumber: field("courtCaseNumber", false, 200), companyRole: field("courtCompanyRole", false, 200), subject: field("courtSubject", false, 1000), instance: field("courtInstance", false, 200), outcome: field("courtOutcome", false, 1000), appeal: field("courtAppeal", false, 500) });
        const effective = field("courtEffective");
        if (effective === "true") court.effective = true;
        if (effective === "false") court.effective = false;
        const procedure = enteredFields({ authority: field("procedureAuthority", false, 500), procedure: field("procedureType", false, 500), projectName: field("procedureProjectName", false, 500), parcel: field("procedureParcel", false, 500), result: field("procedureResult", false, 1000) });
        const publication = enteredFields({ account: field("publicationAccount", false, 500), externalId: field("publicationExternalId", false, 500), messageType: field("publicationMessageType", false, 200), firstShownAt: field("publicationFirstShownAt", false, 100), lastShownAt: field("publicationLastShownAt", false, 100), activeObservedAt: field("publicationActiveObservedAt", false, 100) });
        const metadata = { ...(Object.keys(court).length ? { court } : {}), ...(Object.keys(procedure).length ? { procedure } : {}), ...(Object.keys(publication).length ? { publication } : {}) };
        const savedMaterial = await addMaterial(actor, { materialId: field("materialId") || undefined, title, kind: kind as MaterialKind, text: bytes ? undefined : text || undefined, manualContext: bytes && text ? text : undefined, url: url || undefined, bytes, filename, contentType, sourceId: field("sourceId") || undefined, author: field("author", false, 300) || undefined, language: field("language") === "kk" ? "kk" : "ru", rights: rights as "public" | "metadata_only" | "restricted", sourceCreatedAt: { value: issued || null, precision: issued ? "day" : "unknown", provenance: "Ввод сотрудника" }, publishedAt: { value: published || null, precision: published ? "day" : "unknown", provenance: "Ввод сотрудника" }, subject: targetSubject, partIds: list("partIds"), legalEntityId: field("legalEntityId") || undefined, basis, metadata: Object.keys(metadata).length ? metadata : undefined, reason });
        createdMaterialId = savedMaterial.id;
        break;
      }
      case "material-link": await linkMaterial(actor, { materialId: field("materialId", true), subject: subject(), partIds: list("partIds"), legalEntityId: field("legalEntityId") || null, basis: field("basis", true, 2000), confirmed: form.has("confirmed"), reason, replaceLinkId: field("replaceLinkId") || undefined }); break;
      case "material-reject-link": await rejectMaterialLink(actor, { materialId: field("materialId", true), linkId: field("linkId", true), reason }); break;
      case "material-reject-basis": {
        const [projectId, factor, extra] = field("choice", true).split("|");
        if (extra || !projectId || !["R1","R2","R3","R4","R5","R6"].includes(factor ?? "")) throw new InputError("Выберите основание риска");
        await rejectMaterialRiskBasis(actor, { materialId: field("materialId", true), projectId, versionId: field("versionId", true), factor: factor as "R1"|"R2"|"R3"|"R4"|"R5"|"R6", reason }); break;
      }
      case "identity-resolve": {
        const decision = field("decision");
        if (decision !== "confirm" && decision !== "dismiss") throw new InputError("Неизвестное решение по идентичности");
        await resolveIdentityCandidate(actor, { id: field("id", true), action: decision, reason }); break;
      }
      case "project-merge": await mergeProjects(actor, { fromId: field("fromId", true), toId: field("toId", true), reason }); break;
      case "project-split": await splitProject(actor, { projectId: field("projectId", true), name: field("name", true), partIds: list("partIds"), materialIds: list("materialIds"), reason }); break;
      case "geometry-import": {
        let geojson: unknown;
        const geometryFile = form.get("geometryFile");
        let geometryText = field("geojson", false, 3000000);
        if (geometryFile instanceof File && geometryFile.size > 0) {
          geometryText = await geometryFile.text();
        }
        try { geojson = JSON.parse(geometryText); } catch { throw new InputError("Некорректный GeoJSON"); }
        const kind = field("kind"); const accuracy = field("accuracy"); const relation = field("relation");
        if (!["project_point", "land_parcel", "building_footprint", "cadastral_quarter", "planning_element", "inferred_construction_zone"].includes(kind) || !["official", "measured", "approximate"].includes(accuracy) || !["confirmed", "candidate"].includes(relation)) throw new InputError("Проверьте тип и происхождение геометрии");
        await importGeometry(actor, { projectId: field("projectId", true), partId: field("partId") || undefined, kind: kind as Geometry["kind"], geojson: geojson as Geometry["geojson"], sourceCrs: field("sourceCrs", true), sourceId: field("sourceId", true), accuracy: accuracy as Geometry["accuracy"], method: field("method", true, 2000), relation: relation as Geometry["relation"], reason }); break;
      }
      case "job-retry": await retryJob(actor, field("id", true), reason); break;
      case "job-cancel": await cancelJob(actor, field("id", true), reason); break;
      case "refresh": {
        const kind = field("kind") || "analysis";
        if (!["discovery", "fetch", "extract", "analysis", "history", "nightly"].includes(kind)) throw new InputError("Неизвестный тип задачи");
        const sourceChoice = field("sourceName");
        const sourceOptions = sourceChoice ? (await getSources()).filter(source => source.name === sourceChoice) : [];
        if (sourceChoice && sourceOptions.length !== 1) throw new InputError(sourceOptions.length ? "Уточните источник: найдено несколько совпадений" : "Выберите источник из списка");
        const regionChoice = field("regionName");
        const regions = regionChoice ? await getRegions() : [];
        const regionLabel = (region: (typeof regions)[number], useKk: boolean) => {
          const parent = regions.find(item => item.id === region.parentId);
          const ownName = useKk ? region.nameKk : region.name;
          const parentName = parent ? (useKk ? parent.nameKk : parent.name) : "";
          return parentName ? `${ownName} — ${parentName}` : ownName;
        };
        const regionOptions = regionChoice ? regions.filter(region => regionLabel(region, lang === "kz") === regionChoice) : [];
        if (regionChoice && regionOptions.length !== 1) throw new InputError(regionOptions.length ? "Уточните регион: найдено несколько совпадений" : "Выберите регион из списка");
        const target = field("subjectId") ? subject() : undefined;
        if (kind === "analysis" && (!target || target.type === "project")) throw new InputError("Анализ доступен только для материала или компании. Сведения ЖК обновляются по сохраненным источникам.");
        await requestRefresh(actor, { kind: kind as JobKind, subject: target, sourceId: sourceOptions[0]?.id || field("sourceId") || undefined, regionId: regionOptions[0]?.id || field("regionId") || undefined, reason }); break;
      }
      case "signal-review": {
        const decision = field("decision");
        if (decision !== "confirm" && decision !== "return") throw new InputError("Неизвестное решение");
        await reviewSignal(actor, { signalId: field("signalId", true), versionId: field("versionId", true), action: decision, reason }); break;
      }
    }
    const destination = new URL(returnTo, requestOrigin(request));
    destination.searchParams.set("lang", lang);
    destination.searchParams.set("notice", "saved");
    if (createdMaterialId) destination.searchParams.set("material", createdMaterialId);
    return NextResponse.redirect(destination, 303);
  } catch (error) {
    const expected = error instanceof InputError || error instanceof DataError;
    if (!expected) {
      const details = error && typeof error === "object" ? error as { code?: unknown } : {};
      const errorType = error instanceof Error && /^[A-Za-z0-9_.-]{1,64}$/.test(error.constructor.name)
        ? error.constructor.name
        : error instanceof Error ? "Error" : typeof error;
      const code = typeof details.code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(details.code) ? details.code : undefined;
      console.error("Form action failed", { action, errorType, ...(code ? { code } : {}) });
    }
    const message = error instanceof InputError || error instanceof DataError ? error.message : "Изменение не сохранено. Проверьте сведения и состояние задания в журнале.";
    const destination = new URL(returnTo, requestOrigin(request));
    destination.searchParams.set("lang", lang);
    destination.searchParams.set("notice", "error");
    destination.searchParams.set("message", message);
    return NextResponse.redirect(destination, 303);
  }
}
