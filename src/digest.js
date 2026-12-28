// Дневной дайджест: единственное, что владелец видит из отпуска. Чистая сборка текста —
// состояние читает и в Telegram шлёт слушатель, здесь ни файлов, ни сети.

// Куда попадает каждое действие из mentions.json. Неизвестное действие не теряется: идёт в «прочее».
const GROUPS = {
  question: 'replied',
  declined: 'replied',
  'task-not-started': 'replied',
  'deploy-unclear': 'replied',
  'review-unclear': 'replied',
  limit: 'replied',
  deploy: 'deployed',
  'urgent-fix': 'fixed',
  failed: 'failed',
  'deploy-failed': 'failed',
  fyi: 'quiet',
  'to-owner': 'quiet',
  answered: 'quiet',
};
// В автономном режиме просьбу делает очередь: чат её только взял, итог считаем по делу.
const QUEUED = new Set(['deploy', 'urgent-fix', 'review', 'task', 'question-draft']);

// Первые четыре строки есть всегда: ноль в них — тоже ответ на вопрос «чем занимался».
const ALWAYS = [['replied', 'Ответил'], ['deployed', 'Выкатил'], ['fixed', 'Поправил'], ['failed', 'Не вышло']];
const EXTRA = [['taken', 'Взял в работу из чата'], ['quiet', 'Прочитал без ответа'], ['other', 'Прочее']];

const two = (n) => String(n).padStart(2, '0');
// Местное время, как и граница суток у лимита фиксов: дайджест читает человек, а не UTC.
const stamp = (ts) => {
  const d = new Date(ts);
  return `${two(d.getDate())}.${two(d.getMonth() + 1)} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

const plural = (n, one, few, many) => {
  if (n % 100 >= 11 && n % 100 <= 14) return many;
  if (n % 10 === 1) return one;
  if (n % 10 >= 2 && n % 10 <= 4) return few;
  return many;
};

// Единственное число: 1 и 21 просьба ждёт, 11 просьб ждут.
const singular = (n) => n % 10 === 1 && n % 100 !== 11;

const mentions = (n) => `${n} ${plural(n, 'упоминание', 'упоминания', 'упоминаний')}`;
const requests = (n) => `${singular(n) ? 'ждёт' : 'ждут'} ${n} ${plural(n, 'просьба', 'просьбы', 'просьб')}`;

// Итог первой строкой. На паузе «тихо» сказать нельзя: просьбы копятся без ответа, и это
// ровно тот случай, когда владелец по дайджесту решает, жив ли бот.
// waiting === null — ждущих ещё не считали (дайджест ушёл до первого опроса чата).
function headline(total, paused, waiting) {
  if (!paused) return total ? `разобрал ${mentions(total)}.` : 'тихо, ни одного упоминания.';
  const parts = ['на паузе'];
  if (waiting === null) parts.push('ждущие просьбы не посчитаны');
  else if (waiting) parts.push(requests(waiting));
  if (total) parts.push(`разобрал ${mentions(total)}`);
  if (parts.length === 1) parts.push('новых просьб не было');
  return `${parts.join(', ')}.`;
}

// work - итог очереди автономного режима (autoWork), null - человек за машиной.
export function buildDigest(state, { from, to, paused = false, tokenDead = false, waiting = 0, work = null } = {}) {
  const counts = { replied: 0, deployed: 0, fixed: 0, failed: 0, taken: 0, quiet: 0, other: 0, ...work?.counts };
  // Фиксы, у которых кросс-ревью не прогналось: счёт и причины (одинаковые не повторяем).
  let noReview = 0;
  const reasons = new Set();
  // Что уехало в origin: §F требует строку «что запушено»; печатается она после счётчиков.
  // Ключ — ссылка: iid уникален только внутри репозитория, а фиксы бывают в разных.
  const pushed = new Map();
  let total = 0;
  for (const entry of Object.values(state.handled ?? {})) {
    // Записи приходят с диска: порченую пропускаем, но дайджест из-за неё не теряем.
    const at = entry?.at;
    if (!Number.isFinite(at) || at <= from || at > to) continue;
    // Начатый и упавший фикс помечен failed: в «поправил» он не идёт, иначе дайджест врёт.
    counts[entry.failed ? 'failed' : work && QUEUED.has(entry.action) ? 'taken' : (GROUPS[entry.action] ?? 'other')]++;
    total++;
    // Запись пришла с диска и могла пережить смену версии: без обоих полей ссылки нет.
    const mr = entry.fix?.mr;
    if (mr?.iid && mr.web_url) pushed.set(mr.web_url, `!${mr.iid} ${mr.web_url}`);
    if (entry.fix?.crossReviewSkipped) {
      noReview++;
      // Причина — хвост stderr: в скобки дайджеста она идёт одной строкой. Пустая причина
      // (пробелы, объект) скобок не получает: «(...; )» хуже, чем голый счётчик.
      const reason = String(entry.fix.crossReviewSkipped).replace(/\s+/g, ' ').trim();
      if (reason && reason !== '[object Object]') reasons.add(reason);
    }
  }

  const lines = [`Дайджест ${stamp(from)} - ${stamp(to)}: ${headline(total, paused, waiting)}`];

  if (tokenDead) lines.push('Чат отвалился: Mattermost не принимает токен. Нужен `fsh mm login` и перезапуск `fsh up`.');
  if (paused) lines.push('Стоп-файл поднят: пишущие действия не стартуют. Снять: `fsh auto resume`.');

  if (total || work?.lines.length) {
    for (const [key, label] of ALWAYS) lines.push(`${label}: ${counts[key]}`);
    for (const [key, label] of EXTRA) if (counts[key]) lines.push(`${label}: ${counts[key]}`);
  }
  if (pushed.size) lines.push(`Запушено: ${[...pushed.values()].join(', ')}`);
  if (noReview) lines.push(`Кросс-ревью не прогнано: ${noReview}${reasons.size ? ` (${[...reasons].join('; ')})` : ''}.`);
  lines.push(...(work?.lines ?? []));
  return lines.join('\n');
}
