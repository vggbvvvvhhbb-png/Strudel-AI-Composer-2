// Фасад сервиса MOSS: сторож состояния + оценка звука.
//
// ЗАЧЕМ ФАСАД. Клиент (client.js) умеет говорить по HTTP, менеджер
// процесса (process-manager.mjs) — управлять сервисом, оценка
// (assessment.js) — превращать ответ в оценку. Ни один из них по
// отдельности не отвечает на вопрос, который задаёт вызывающий:
// «сервис вообще готов к тому, чтобы я позвонил?».
//
// ПРАВИЛО ФАСАДА. Перед разбором аудио — проверка состояния:
//   • сервис не отвечает → «нет данных» (вызывающий решает: 503 или
//     «правки без оценки»);
//   • VRAM выше потолка → сервис перезапускается ДО запроса, потому что
//     после длинной сессии модель падает с OOM (см. process-manager.mjs).
// Ни в одном из случаев вызывающий не получает «успешный, но пустой» ответ.

import { assessAudio, unavailableAssessment } from './assessment.js';
import { ensureMossService } from './process-manager.mjs';

/**
 * Оценка звука со сторожем состояния сервиса.
 *
 * @param {object} input {path} либо {channels, sampleRate}
 * @param {object} [options] {role, prompt, maxNewTokens, baseUrl, timeoutMs}
 * @returns {Promise<object>} оценка; при недоступности — {available:false, reason}
 */
export async function guardedAssess(input, options = {}) {
  const role = options.role || 'unknown';
  const guard = await ensureMossService({ autoStart: false });
  if (!guard.ready) {
    return unavailableAssessment(`сервис MOSS не отвечает: ${guard.reason || 'нет данных'}`, { role });
  }
  const assessment = await assessAudio(input, options);
  // Сторож может перезапустить сервис: это видно в оценке, чтобы отчёт не
  // выглядел так, будто всё шло гладко.
  if (guard.restarted && assessment.available) {
    return { ...assessment, service_restarted: true, service_note: guard.reason || 'сервис перезапущен' };
  }
  if (guard.restarted) {
    return { ...assessment, service_restarted: true, service_note: guard.reason || 'сервис перезапущен' };
  }
  return assessment;
}

/**
 * Состояние сервиса для маршрута: готово ли, сколько VRAM, был ли
 * heartbeat. Никогда не бросает.
 */
export async function guardedHealth() {
  const guard = await ensureMossService({ autoStart: false });
  return {
    ready: guard.ready,
    vram_alloc_mb: guard.vram_alloc_mb ?? null,
    vram_limit_mb: guard.limit_mb ?? null,
    vram_exceeded: Boolean(guard.vram_exceeded),
    restarted: Boolean(guard.restarted),
    reason: guard.reason ?? null,
    health: guard.health ?? null,
  };
}

export default { guardedAssess, guardedHealth };
