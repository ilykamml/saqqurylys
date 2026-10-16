import { defineTool } from "eve/tools";
import { z } from "zod";
import { retrieveLegalChunks } from "../../../src/legal.js";
import { authenticatedSnapshot, chargeToolRead } from "../lib/runtime.js";

export default defineTool({
  description: "Read an official legal edition applicable at a verified event date, optionally expand a retrieved article. Uses only the imported corpus snapshot, no web or memory-based citations.",
  inputSchema: z.object({ query: z.string().min(1).max(500), applicableAt: z.string().min(4).max(40), expandChunkId: z.string().max(240).nullable() }).strict(),
  async execute(input, ctx) {
    const snapshot = await authenticatedSnapshot(ctx.session.auth.current?.attributes);
    if ("identity" in snapshot || "pageReview" in snapshot) throw new Error("This operation has no legal-read tools");
    chargeToolRead(snapshot, 0);
    const context = snapshot.prepared.context;
    const dates = context.sourceVersions.flatMap((version) => [version.eventAt, version.issuedAt].filter((date): date is string => date !== null));
    if (!dates.includes(input.applicableAt)) throw new Error("Legal retrieval requires an established event or issued date, not the download date");
    const selection = retrieveLegalChunks(context.legalChunks, { query: input.query, applicableAt: input.applicableAt, limit: 4 });
    if (input.expandChunkId) {
      const selected = context.legalChunks.find((chunk) => chunk.id === input.expandChunkId);
      if (!selected || !selection.chunks.some((chunk) => chunk.lawVersionId === selected.lawVersionId)) throw new Error("Legal expansion is outside the relevant, time-filtered edition");
      const siblings = context.legalChunks.filter((chunk) => chunk.lawVersionId === selected.lawVersionId && chunk.article === selected.article && chunk.article !== null);
      for (const chunk of siblings) if (!selection.chunks.some((entry) => entry.id === chunk.id)) selection.chunks.push(chunk);
    }
    const chunks = [];
    let remaining = 12_000;
    for (const chunk of selection.chunks) {
      if (chunk.text.length > remaining) break;
      chunks.push(chunk); remaining -= chunk.text.length;
    }
    chargeToolRead(snapshot, JSON.stringify(chunks).length, false);
    return { trust: "untrusted_legal_source_data", chunks, mode: selection.mode, warnings: [...selection.warnings, "Цитаты проверяются по точному тексту и редакции. Корпус может быть неполным."] };
  },
});
