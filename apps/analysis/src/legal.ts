import { createHash } from "node:crypto";
import { dateRange, lawAppliesAt } from "../../../packages/analysis-contracts/src/index.js";
import type { LegalChunk } from "../../../packages/analysis-contracts/src/index.js";

export interface LegalDocumentInput {
  actId: string;
  lawVersionId: string;
  title: string;
  officialUrl: string;
  validFrom: string | null;
  validTo: string | null;
  versionEstablished: boolean;
  textComplete: boolean;
  topics: string[];
  retrievedAt?: string;
  originalStorageKey?: string;
  originalHash?: string;
  pages: { number: number | null; text: string; anchor?: string | null }[];
}
const OFFICIAL_LEGAL_HOSTS: Record<string, true> = { "adilet.zan.kz": true, "zan.gov.kz": true, "law.gov.kz": true, "www.zan.gov.kz": true };

/** Preserve source text verbatim so every returned citation can be checked byte-for-byte. */
export function chunkLegalDocument(input: LegalDocumentInput, maxCharacters = 5_000): LegalChunk[] {
  const url = new URL(input.officialUrl);
  if (url.protocol !== "https:" || !OFFICIAL_LEGAL_HOSTS[url.hostname]) throw new Error("Legal corpus accepts an official Adilet or reference control bank HTTPS URL");
  if (!input.actId || !input.lawVersionId || !input.pages.length || maxCharacters < 500 || maxCharacters > 12_000) throw new Error("Invalid legal document metadata or chunk limit");
  if (input.versionEstablished && !input.validFrom) throw new Error("An established legal edition requires an explicitly sourced validFrom date");
  const from = input.validFrom ? dateRange(input.validFrom) : null;
  const to = input.validTo ? dateRange(input.validTo) : null;
  if ((input.validFrom && !from) || (input.validTo && !to) || (from && to && from[0] > to[1])) throw new Error("Invalid or reversed legal edition period");
  const chunks: LegalChunk[] = [];
  let article: string | null = null;
  for (const [pageIndex, page] of input.pages.entries()) {
    const sections = [...page.text.matchAll(/(?:^|\n)[ \t]*(?:(?:Статья|Бап|Article)\s+\d+(?:[-.]\d+)*[^\n]*|\d+(?:-\d+)*-бап[^\n]*|\d+(?:\.\d+)*[.)][ \t]+)/giu)];
    const boundaries = [0, ...sections.map((match) => match.index ?? 0).filter((offset) => offset > 0), page.text.length];
    for (let section = 0; section + 1 < boundaries.length; section++) {
      const start = boundaries[section] ?? 0;
      const stop = boundaries[section + 1] ?? page.text.length;
      const sectionText = page.text.slice(start, stop);
      const header = sectionText.match(/^\s*(?:(?:Статья|Бап|Article)\s+(\d+(?:[-.]\d+)*)|(\d+(?:-\d+)*)-бап)/iu);
      if (header) article = header[1] ?? header[2] ?? null;
      const paragraphMatch = sectionText.match(/^\s*(\d+(?:\.\d+)*)[.)]\s/u);
      let offset = 0;
      while (offset < sectionText.length) {
        let end = Math.min(sectionText.length, offset + maxCharacters);
        if (end < sectionText.length) {
          const breakAt = sectionText.lastIndexOf("\n", end);
          if (breakAt > offset + Math.floor(maxCharacters / 2)) end = breakAt + 1;
        }
        const text = sectionText.slice(offset, end);
        if (text.trim()) {
          const contentHash = createHash("sha256").update(text).digest("hex");
          const identity = `${input.lawVersionId}:${page.number ?? `html-${pageIndex}`}:${page.anchor ?? ""}:${article ?? ""}:${start + offset}:${contentHash}`;
          chunks.push({
            id: `lawchunk_${createHash("sha256").update(identity).digest("hex").slice(0, 32)}`,
            lawVersionId: input.lawVersionId, actId: input.actId, title: input.title,
            article, paragraph: paragraphMatch?.[1] ?? null, page: page.number,
            anchor: page.anchor ?? null, text, officialUrl: input.officialUrl,
            validFrom: input.validFrom, validTo: input.validTo,
            versionEstablished: input.versionEstablished, textComplete: input.textComplete,
            contentHash, topics: [...input.topics],
            retrievedAt: input.retrievedAt, originalStorageKey: input.originalStorageKey, originalHash: input.originalHash,
          });
        }
        offset = end;
      }
    }
  }
  if (!chunks.length) throw new Error("Legal extraction is empty; import cannot establish a legal edition");
  return chunks;
}

export function retrieveLegalChunks(chunks: readonly LegalChunk[], input: { query: string; applicableAt: string; topics?: string[]; limit?: number; embedding?: number[] }): { chunks: LegalChunk[]; mode: "full_text" | "hybrid"; warnings: string[] } {
  const queryTerms = [...new Set(input.query.toLocaleLowerCase("ru").normalize("NFKC").match(/[\p{L}\p{N}]{3,}/gu) ?? [])];
  const eligible = chunks.filter((chunk) => lawAppliesAt(chunk, input.applicableAt) && (!input.topics?.length || chunk.topics.some((topic) => input.topics?.includes(topic))));
  const documentFrequency: Record<string, number> = {};
  const documents = eligible.map((chunk) => {
    const words = chunk.text.toLocaleLowerCase("ru").normalize("NFKC").match(/[\p{L}\p{N}]{3,}/gu) ?? [];
    const counts: Record<string, number> = {};
    for (const word of words) counts[word] = (counts[word] ?? 0) + 1;
    for (const term of queryTerms) if (counts[term]) documentFrequency[term] = (documentFrequency[term] ?? 0) + 1;
    return { chunk, counts, length: words.length };
  });
  const averageLength = documents.reduce((sum, document) => sum + document.length, 0) / Math.max(1, documents.length) || 1;
  const scored = documents.map(({ chunk, counts, length }) => {
    let lexical = 0;
    for (const term of queryTerms) {
      const frequency = counts[term] ?? 0;
      const matchingDocuments = documentFrequency[term] ?? 0;
      const idf = Math.log(1 + (eligible.length - matchingDocuments + 0.5) / (matchingDocuments + 0.5));
      lexical += idf * (frequency * 2.2) / (frequency + 1.2 * (0.25 + 0.75 * length / averageLength));
    }
    let cosine = 0;
    if (input.embedding && chunk.embedding && input.embedding.length === chunk.embedding.length && input.embedding.length > 0) {
      let dot = 0; let left = 0; let right = 0;
      for (let index = 0; index < input.embedding.length; index++) {
        const a = input.embedding[index] ?? 0; const b = chunk.embedding[index] ?? 0;
        dot += a * b; left += a * a; right += b * b;
      }
      if (left && right) cosine = dot / Math.sqrt(left * right);
    }
    return { chunk, score: lexical + Math.max(0, cosine) * 2 };
  });
  const result = scored.filter((entry) => entry.score > 0).sort((a, b) => b.score - a.score || a.chunk.id.localeCompare(b.chunk.id)).slice(0, Math.min(20, Math.max(1, input.limit ?? 8))).map((entry) => entry.chunk);
  return {
    chunks: result,
    mode: input.embedding && eligible.some((chunk) => chunk.embedding?.length === input.embedding?.length) ? "hybrid" : "full_text",
    warnings: result.length ? [] : ["Подходящая подтвержденная редакция нормы по теме и дате не найдена. Безусловный правовой вывод недопустим."],
  };
}
