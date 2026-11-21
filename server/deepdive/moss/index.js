// Фасад модуля MOSS-Audio: клиент + оценка аудио + строгий JSON + подсказки.
//
// Клиент и оценка живут в соседних файлах, но импортируются одним
// движением — так же, как это сделано в server/deepdive/refine.js.

export {
  MossError,
  MOSS_ERROR_CODES,
  mossHealth,
  mossShutdown,
  mossAnalyzeFile,
  mossAnalyzeBytes,
  MOSS_DEFAULT_BASE_URL,
  MOSS_DEFAULT_TIMEOUT_MS,
  MOSS_INVALID_JSON,
} from './client.js';

export {
  MUSIC_ANALYSIS_PROMPT,
  MIX_PROBLEM_PROMPT,
  SEMANTIC_FIELDS,
  assessAudio,
  diffAssessments,
  extractEstimates,
  normalizeAssessment,
  stripForbiddenEstimates,
  unavailableAssessment,
} from './assessment.js';

export {
  MOSS_INVALID_JSON as MOSS_INVALID_JSON_CODE,
  MossJsonError,
  parseJsonStrict,
  requireFields,
  tryParseJson,
} from './json.js';

export {
  MIX_ISSUE_RULES,
  deriveMixHints,
  hintsForPayload,
} from './hints.js';

export { guardedAssess, guardedHealth } from './service.js';
