import { z } from "zod";

const id = z.string().min(1).max(240);
const text = z.string().min(1).max(12_000);
const date = z.string().min(4).max(40);
export const subjectSchema = z.object({ type: z.enum(["material", "project", "company"]), id }).strict();
export const scopeSchema = z.object({ projectId: id.nullable(), partIds: z.array(id).max(100), companyBins: z.array(z.string().regex(/^\d{12}$/)).max(100) }).strict();
export const citationSchema = z.object({ evidenceId: id, sourceVersionId: id, quote: text, start: z.number().int().nonnegative(), end: z.number().int().positive() }).strict();
export const legalCitationSchema = z.object({ chunkId: id, lawVersionId: id, quote: text, start: z.number().int().nonnegative(), end: z.number().int().positive(), applicableAt: date }).strict();
export const sourceFactSchema = z.object({
  key: id,
  value: text,
  unit: z.enum(["KZT", "KZT/m2", "%"]).optional(),
  scale: z.string().max(20).optional(),
  group: z.object({
    kind: z.enum(["source", "record", "registration", "building", "project_point", "land_parcel", "building_footprint", "cadastral_quarter", "planning_element", "inferred_construction_zone"]),
    index: z.number().int().nonnegative(),
  }).strict(),
  sourceId: id,
  materialId: id,
  materialVersionId: id,
  sourceVersionId: id,
  // A composed extraction recipe includes several content hashes; it is not an entity ID.
  extractionVersion: text,
  scope: scopeSchema,
  evidence: z.array(citationSchema).min(1).max(40),
}).strict();
export const homeportalRegistryCheckSchema = z.object({
  registry: z.literal("khc_housing_portal"),
  projectId: id,
  state: z.enum(["found", "not_found", "incomplete", "blocked", "failed", "not_checked"]),
  checkedAt: date.nullable(),
  sourceUrl: z.url().max(2000),
  query: z.string().max(2000).nullable(),
  cityId: z.string().regex(/^\d{1,8}$/u).nullable(),
  reason: text,
  provenance: z.object({
    materialId: id, materialVersionId: id, sourceVersionId: id,
    rawHash: z.string().regex(/^[a-f0-9]{64}$/u), locator: id,
  }).strict().nullable(),
}).strict();
export const constructionObservationSchema = z.object({
  state: z.enum(["ongoing_standstill", "works_in_progress", "commissioned", "unknown"]),
  temporal: z.enum(["current_at_source_date", "historical", "uncertain"]),
  extent: z.enum(["whole_project", "part_set", "unqualified"]),
  materialityBasis: z.string().min(1).max(2000),
}).strict();
export const findingSchema = z.object({
  id,
  type: z.enum(["source_fact", "author_claim", "analysis_inference", "uncertainty"]),
  subject: subjectSchema,
  scope: scopeSchema,
  event_at: date.nullable(),
  title: z.string().min(1).max(400),
  explanation: text,
  evidence: z.array(citationSchema).max(40),
  legal: z.array(legalCitationSchema).max(20),
  legal_conclusion: z.boolean(),
  extraction_confidence: z.enum(["high", "medium", "low"]).nullable(),
  constructionObservation: constructionObservationSchema.nullable().optional(),
}).strict();
export const statementSchema = z.object({ text, finding_ids: z.array(id).min(1).max(40) }).strict();
export const narrativeSchema = z.object({
  // Generate definitions before sections that reference them.
  findings: z.array(findingSchema).max(150),
  summary: z.array(statementSchema).max(20),
  timeline: z.array(z.object({ event_at: date.nullable(), text, finding_ids: z.array(id).min(1).max(30), resolves_finding_id: id.nullable() }).strict()).max(200),
  strengths: z.array(statementSchema).max(50),
  concerns: z.array(statementSchema).max(50),
  unknowns: z.array(statementSchema).max(50),
  contradictions: z.array(statementSchema).max(50),
  changes_since_previous: z.array(statementSchema).max(50),
  coverage: z.object({
    checked_source_version_ids: z.array(id).max(500),
    earliest_event_at: date.nullable(),
    gaps: z.array(text).max(80),
    extraction_complete: z.boolean(),
    legal_corpus_complete: z.boolean(),
  }).strict(),
}).strict();
export const reportSchema = narrativeSchema.extend({
  schema_version: z.literal("1.0"),
  subject: subjectSchema,
  scope: scopeSchema,
  language: z.enum(["ru", "kk"]),
  available_languages: z.array(z.enum(["ru", "kk"])).min(1).max(2),
  source_versions: z.array(id).max(500),
  source_facts: z.array(sourceFactSchema).optional(),
  registry_checks: z.array(homeportalRegistryCheckSchema).max(500).optional(),
  generated_at: date,
  observation_cutoff_at: date,
  rules_version: id,
  analysis_version: id,
  runner_version: id,
  authored_fixture: z.boolean(),
}).strict();
