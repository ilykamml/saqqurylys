import { z } from "zod";
import {
  materialDigestSchema,
  type MaterialDigest,
  type MaterialTextInput,
} from "../../../packages/analysis-contracts/src/index.js";

type MaterialScope = MaterialTextInput["object"]["scope"];
type AliasTable = { wireValues: string[]; originalByWire: Map<string, string> };
type MaterialWireMap = {
  segmentRefs: Map<string, string>;
  projectIds: Map<string, string>;
  partIds: Map<string, string>;
  companyBins: Map<string, string>;
};

export const WIRE_INPUT_KEY = "00";
const WIRE_SOURCE_REF = "01";
const WIRE_ALIAS_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const wireAliasSchema = z.string().regex(/^[0-9a-zA-Z]{2}$/u);
const wireScopeSchema = z.object({
  projectId: wireAliasSchema.nullable(),
  partIds: z.array(wireAliasSchema).max(100),
  companyBins: z.array(wireAliasSchema).max(100),
}).strict();
export const wireMaterialDigestSchema = materialDigestSchema.extend({
  statements: z.array(materialDigestSchema.shape.statements.element.extend({ scope: wireScopeSchema })).max(30),
});
type WireMaterialDigest = z.infer<typeof wireMaterialDigestSchema>;

function compactAlias(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= WIRE_ALIAS_ALPHABET.length ** 2) {
    throw new Error("MICRO_MATERIAL_LIMIT: provider wire alias capacity exceeded");
  }
  const first = WIRE_ALIAS_ALPHABET[Math.floor(index / WIRE_ALIAS_ALPHABET.length)]!;
  const second = WIRE_ALIAS_ALPHABET[index % WIRE_ALIAS_ALPHABET.length]!;
  return `${first}${second}`;
}

function aliases(values: readonly string[]): AliasTable {
  const wireByOriginal = new Map<string, string>();
  const originalByWire = new Map<string, string>();
  for (const value of values) {
    if (!wireByOriginal.has(value)) {
      const wire = compactAlias(wireByOriginal.size);
      wireByOriginal.set(value, wire);
      originalByWire.set(wire, value);
    }
  }
  return { wireValues: values.map((value) => wireByOriginal.get(value)!), originalByWire };
}

export function toWireInput(input: MaterialTextInput): { input: MaterialTextInput; map: MaterialWireMap } {
  const scope = input.object.scope;
  const project = aliases(scope.projectId === null ? [] : [scope.projectId]);
  const parts = aliases(scope.partIds);
  const companies = aliases(scope.companyBins);
  const segmentRefs = new Map<string, string>();
  const segments = input.segments.map((segment, index) => {
    const ref = compactAlias(index);
    segmentRefs.set(ref, segment.ref);
    return { ...segment, ref };
  });
  return {
    input: {
      ...input,
      key: WIRE_INPUT_KEY,
      source: { ...input.source, ref: WIRE_SOURCE_REF },
      object: {
        ...input.object,
        scope: {
          projectId: scope.projectId === null ? null : project.wireValues[0]!,
          partIds: parts.wireValues,
          companyBins: companies.wireValues,
        },
      },
      segments,
    },
    map: {
      segmentRefs,
      projectIds: project.originalByWire,
      partIds: parts.originalByWire,
      companyBins: companies.originalByWire,
    },
  };
}

function restoreAlias(value: string, map: Map<string, string>, kind: string): string {
  const original = map.get(value);
  if (original === undefined) throw new Error(`MICRO_MATERIAL_OUTPUT: unknown ${kind} alias ${value}`);
  return original;
}

export function restoreWireDigest(digest: WireMaterialDigest, input: MaterialTextInput, map: MaterialWireMap): MaterialDigest {
  if (digest.inputKey !== WIRE_INPUT_KEY) throw new Error("MICRO_MATERIAL_OUTPUT: inputKey does not match dispatched material");
  const restoreRefs = (references: string[]) => references.map((ref) => restoreAlias(ref, map.segmentRefs, "segment reference"));
  const restoreScope = (scope: MaterialScope) => ({
    projectId: scope.projectId === null ? null : restoreAlias(scope.projectId, map.projectIds, "project scope"),
    partIds: scope.partIds.map((id) => restoreAlias(id, map.partIds, "part scope")),
    companyBins: scope.companyBins.map((id) => restoreAlias(id, map.companyBins, "company scope")),
  });
  return {
    ...digest,
    inputKey: input.key,
    recommendations: digest.recommendations.map((item) => ({ ...item, references: restoreRefs(item.references) })),
    reportImpact: { ...digest.reportImpact, references: restoreRefs(digest.reportImpact.references) },
    statements: digest.statements.map((statement) => ({
      ...statement,
      references: restoreRefs(statement.references),
      scope: restoreScope(statement.scope),
    })),
  };
}
