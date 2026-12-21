// Дневной дайджест: единственное, что владелец видит из отпуска. Чистая сборка текста —
// состояние читает и в Telegram шлёт слушатель, здесь ни файлов, ни сети.

// Куда попадает каждое действие из mentions.json. Неизвестное действие не теряется: идёт в «прочее».
const GROUPS = {
  question: 'replied',
  declined: 'replied',
  'task-not-started': 'replied',
  'deploy-unclear': 'replied',
  limit: 'replied',
  deploy: 'deployed',
  'urgent-fix': 'fixed',
  failed: 'failed',
  'deploy-failed': 'failed',
  fyi: 'quiet',
};

// Первые четыре строки есть всегда: ноль в них — тоже ответ на вопрос «чем занимался».
const ALWAYS = [['replied', 'Ответил'], ['deployed', 'Выкатил'], ['fixed', 'Поправил'], ['failed', 'Не вышло']];
const EXTRA = [['quiet', 'Прочитал без ответа'], ['other', 'Прочее']];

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

export function buildDigest(state, { from, to, paused = false, tokenDead = false } = {}) {
  const counts = { replied: 0, deployed: 0, fixed: 0, failed: 0, quiet: 0, other: 0 };
  let total = 0;
  for (const entry of Object.values(state.handled ?? {})) {
    const at = entry?.at ?? 0;
    if (at <= from || at > to) continue;
    // Начатый и упавший фикс помечен failed: в «поправил» он не идёт, иначе дайджест врёт.
    counts[entry.failed ? 'failed' : (GROUPS[entry.action] ?? 'other')]++;
    total++;
  }

  const lines = [];
  lines.push(total
    ? `Дайджест ${stamp(from)} - ${stamp(to)}: разобрал ${total} ${plural(total, 'упоминание', 'упоминания', 'упоминаний')}.`
    : `Дайджест ${stamp(from)} - ${stamp(to)}: тихо, ни одного упоминания.`);

  if (tokenDead) lines.push('Чат отвалился: Mattermost не принимает токен. Нужен `fsh mm login` и перезапуск `fsh up`.');
  if (paused) lines.push('Стоп-файл поднят: пишущие действия не стартуют. Снять: `fsh auto resume`.');

  if (total) {
    for (const [key, label] of ALWAYS) lines.push(`${label}: ${counts[key]}`);
    for (const [key, label] of EXTRA) if (counts[key]) lines.push(`${label}: ${counts[key]}`);
  }
  return lines.join('\n');
}
