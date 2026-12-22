import { execFile } from 'node:child_process';
import { CliError } from './errors.js';

// Все обращения к GitLab идут через `glab api` (JSON). exec инжектируется для тестов.
export function createGlab(run = defaultRun, { sleepMs = 1000, host } = {}) {
  const api = async (repo, path, { method = 'GET', retries = method === 'GET' ? 5 : 2, input, raw = false, signal, timeout } = {}) => {
    const args = ['api'];
    if (host) args.push('--hostname', host);
    // repo=null — путь не проектный (например /user): подставлять projects/ туда нельзя.
    args.push(repo ? `projects/${encodeURIComponent(repo)}${path}` : path.replace(/^\//, ''));
    if (method !== 'GET') args.push('-X', method);
    // Тело только через stdin: --field ломает многострочный markdown, а на GET
    // уходит в query независимо от --input, что нам как раз не надо.
    // Content-Type обязателен: glab с --input - его не ставит, и GitLab отвечает 415
    // («provided content-type '' is not supported») на POST заметок и MR.
    if (input !== undefined) args.push('-H', 'Content-Type: application/json', '--input', '-');
    let lastErr;
    for (let attempt = 1; attempt <= retries; attempt++) {
      let out;
      try {
        out = await run('glab', args, { input, signal, timeout });
      } catch (err) {
        lastErr = err;
        const stderr = String(err.stderr || err.message || '').trim();
        if (attempt < retries) {
          const delay = 1000 * 2 ** (attempt - 1); // 1с, 2с, 4с, 8с
          process.stderr.write(`\r\x1b[K⏳ GitLab ответил ошибкой (${stderr.split('\n')[0]}), попытка ${attempt}/${retries}, повтор через ${delay / 1000}с…\n`);
          await sleep((delay * sleepMs) / 1000);
          continue;
        }
        const hint = stderr ? `\n  glab: ${stderr.split('\n').slice(-3).join('\n  ')}` : '';
        throw new CliError(`glab api ${method} ${path.replace(/\?.*$/, '')} не удался${hint}`, 1, 'api_failed');
      }
      // Не всё в API — JSON: /jobs/:id/trace отдаёт text/plain, и JSON.parse съел бы
      // весь лог, вернув null. raw отдаёт тело как есть.
      if (raw) return out;
      try {
        return JSON.parse(out);
      } catch {
        return null;
      }
    }
    const stderr = String(lastErr?.stderr || '').trim();
    throw new CliError(`glab api ${method} ${path.replace(/\?.*$/, '')} не удался\n  glab: ${stderr}`);
  };

  return {
    api,

    // Сырой ответ, без JSON.parse.
    apiRaw: (repo, path, opts = {}) => api(repo, path, { ...opts, raw: true }),

    // Фильтры уходят в API как есть: серверная фильтрация дешевле выкачивания сотни MR.
    listOpenMRs: (repo, params = {}) => {
      const q = new URLSearchParams({ state: 'opened', per_page: '100', order_by: 'updated_at', sort: 'desc' });
      for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '') q.set(k, String(v));
      return api(repo, `/merge_requests?${q}`) || [];
    },

    me: () => api(null, '/user'),

    getMR: (repo, iid) => api(repo, `/merge_requests/${iid}`),

    // Все MR-пайплайны (source=merge_request_event), отсортированы по id desc.
    listMRPipelines: (repo) => api(repo, '/pipelines?source=merge_request_event&per_page=100') || [],

    getDiscussions: (repo, iid) => api(repo, `/merge_requests/${iid}/discussions?per_page=100`),

    getApprovals: (repo, iid) => api(repo, `/merge_requests/${iid}/approvals`),

    // Дифф MR берём из API, а не из локального git: review работает в живом
    // чекауте и не имеет права фетчить чужие ветки.
    getMRChanges: (repo, iid) => api(repo, `/merge_requests/${iid}/changes`),

    getPipeline: (repo, pid) => api(repo, `/pipelines/${pid}`),

    getJobs: (repo, pid) => api(repo, `/pipelines/${pid}/jobs?per_page=100`) || [],

    getJob: (repo, jid) => api(repo, `/jobs/${jid}`),

    playJob: (repo, jid) => api(repo, `/jobs/${jid}/play`, { method: 'POST' }),

    retryJob: (repo, jid) => api(repo, `/jobs/${jid}/retry`, { method: 'POST' }),

    // Лог джобы: text/plain, поэтому только через raw.
    getJobTrace: (repo, jid) => api(repo, `/jobs/${jid}/trace`, { raw: true }),

    createMRPipeline: (repo, iid) => api(repo, `/merge_requests/${iid}/pipelines`, { method: 'POST' }),

    // Создание MR. Ответ — сам MR: iid и web_url нужны сразу после создания.
    createMR: (repo, fields) => api(repo, '/merge_requests', { method: 'POST', input: JSON.stringify(fields) }),

    // Правка полей MR одним PUT. Тело только через stdin: description многострочный.
    updateMR: (repo, iid, fields) => api(repo, `/merge_requests/${iid}`, { method: 'PUT', input: JSON.stringify(fields) }),

    // Мерж MR. sha - голова, которую проверили: ветка уехала дальше - GitLab откажет.
    // Без повтора: второй запрос после обрыва связи пришёл бы в уже влитый MR.
    async mergeMR(repo, iid, sha) {
      const mr = await api(repo, `/merge_requests/${iid}/merge`, { method: 'PUT', retries: 1, input: JSON.stringify({ sha }) });
      if (mr?.state !== 'merged') throw new CliError(`GitLab не влил !${iid}: статус ${mr?.state ?? 'неизвестен'}.`, 1, 'api_failed');
      return mr;
    },

    // Участники и ветки — варианты для assignee, reviewers и target branch.
    members: (repo) => api(repo, '/members/all?per_page=100'),

    branches: (repo) => api(repo, '/repository/branches?per_page=100'),

    // Создание треда (дискуссии) в MR. С position — inline к строке диффа, без него — общий тред.
    createDiscussion: (repo, iid, fields) => api(repo, `/merge_requests/${iid}/discussions`, { method: 'POST', input: JSON.stringify(fields) }),

    // Заметка (комментарий) к MR.
    createNote: (repo, iid, body) => api(repo, `/merge_requests/${iid}/notes`, { method: 'POST', input: JSON.stringify({ body }) }),

    // Ответ в тред. Read-back обязателен: тихо потерянный ответ хуже явной ошибки.
    async replyDiscussion(repo, iid, discussionId, body) {
      const note = await api(repo, `/merge_requests/${iid}/discussions/${discussionId}/notes`, {
        method: 'POST',
        input: JSON.stringify({ body }),
      });
      if (!note?.id) throw new CliError(`Ответ в тред ${discussionId} не создан: GitLab не вернул заметку.`, 1, 'api_failed');
      const back = await api(repo, `/merge_requests/${iid}/discussions/${discussionId}`);
      if (!back?.notes?.some((n) => n.id === note.id)) {
        throw new CliError(`Ответ в тред ${discussionId} отправлен, но при перечитывании его там нет.`, 1, 'api_failed');
      }
      return note;
    },

    // Резолв только query-параметром: --field resolved=true уходит в тело, GitLab его
    // игнорирует и возвращает exit 0 — молчаливый no-op.
    async resolveDiscussion(repo, iid, discussionId) {
      await api(repo, `/merge_requests/${iid}/discussions/${discussionId}?resolved=true`, { method: 'PUT' });
      const back = await api(repo, `/merge_requests/${iid}/discussions/${discussionId}`);
      const resolved = back?.notes?.every((n) => n.system || n.resolved);
      if (!resolved) throw new CliError(`Тред ${discussionId} не зарезолвился: после PUT он всё ещё открыт.`, 1, 'api_failed');
      return back;
    },
  };
}

// input — тело запроса в stdin (для `glab api --input -`): многострочный markdown
// иначе не проходит через --field.
// Асинхронно, и это принципиально: execFileSync держит event loop, а с ним TUI не
// перерисовывается и не слышит клавиш — экран выглядит зависшим на всё время запроса.
export function defaultRun(bin, args, { input, timeout = 60_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout, signal }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve(stdout);
    });
    child.stdin?.end(input ?? '');
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
