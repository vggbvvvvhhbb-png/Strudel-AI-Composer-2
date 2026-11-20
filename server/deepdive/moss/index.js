// Фасад модуля MOSS-Audio: клиент + оценка аудио.
//
// Клиент и оценка живут в соседних файлах, но импортируются одним
// движением — так же, как это сделано в server/deepdive/refine.js.

export {
  MossError,
  mossHealth,
  mossAnalyzeFile,
  mossAnalyzeBytes,
  MOSS_DEFAULT_BASE_URL,
  MOSS_DEFAULT_TIMEOUT_MS,
} from './client.js';

export {
  MUSIC_ANALYSIS_PROMPT,
  MIX_PROBLEM_PROMPT,
  assessAudio,
  diffAssessments,
  extractEstimates,
  normalizeAssessment,
  unavailableAssessment,
} from './assessment.js';
