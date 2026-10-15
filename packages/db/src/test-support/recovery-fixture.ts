import type { AnalysisLimits, AnalysisResult, PreparedAnalysis } from '../../../analysis-contracts/src/types.js';

export const recoveryLimits: AnalysisLimits = { maxDurationMs: 180_000, maxInputTokens: 120_000, maxOutputTokens: 12_000, maxCostUsd: 2, inputUsdPerMillion: 0, outputUsdPerMillion: 0, maxToolCalls: 12, maxToolCharacters: 40_000, maxMaterialCharacters: 24_000, maxMaterials: 100 };

/** A bounded recorded response for synthetic, isolated test documents, never a model call. */
export function recordedResult(prepared: PreparedAnalysis, sessionId = 'recorded-session'): Extract<AnalysisResult, { status: 'succeeded' }> {
  const context = prepared.context;
  const fragment = context.evidence[0];
  if (!fragment || fragment.text.length > 1_000) throw new Error('Recovery fixture requires one short evidence fragment');
  const version = context.sourceVersions.find(version => version.id === fragment.sourceVersionId);
  if (!version) throw new Error('Recovery fixture evidence requires its source version');
  const scope = { ...context.scope, projectId: version.scope.projectId, partIds: context.scope.partIds.filter(id => version.scope.partIds.includes(id)),
    companyBins: context.scope.companyBins.filter(bin => version.scope.companyBins.includes(bin)) };
  return {
    status: 'succeeded', sessionId, model: 'gpt-6-luna', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0, toolCalls: 0 },
    narrative: {
      summary: [{ text: 'Сохранен фрагмент тестового документа.', finding_ids: ['recorded-fact'] }],
      findings: [{ id: 'recorded-fact', type: 'source_fact', subject: context.subject, scope, event_at: null, title: 'Текст документа сохранен', explanation: 'Приведена точная цитата из неизменяемой версии.', evidence: [{ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote: fragment.text, start: 0, end: fragment.text.length }], legal: [], legal_conclusion: false, extraction_confidence: 'high' }],
      timeline: [], strengths: [], concerns: [], unknowns: [{ text: 'Дата события и применимая редакция закона не установлены.', finding_ids: ['recorded-fact'] }], contradictions: [], changes_since_previous: [],
      coverage: { checked_source_version_ids: context.sourceVersions.map(version => version.id), earliest_event_at: null, gaps: ['Изолированный тест, не результат проверки реального объекта.'], extraction_complete: context.sourceVersions.every(version => version.extractionStatus === 'ready'), legal_corpus_complete: false },
    },
  };
}
