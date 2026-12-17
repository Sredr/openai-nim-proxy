const express = require('express');
const router = express.Router();
const providersConfig = require('../../config/providers.json');
let routerConfig = { aliases: {} };
try {
  routerConfig = require('../../config/router.json');
} catch {
  // router.json is optional — if missing, no aliases, only exact model names work
}
const adapters = require('../adapters');
const { getKeyCandidates, markKeySuccess, markKeyFailure, fetchWithRetry, handleError, trackEndpoint, trackProvider, registerOutcome, sendError, stats, config, httpAgent, httpsAgent } = require('../utils/helpers');
const { randomUUID } = require('crypto');
const { log, safeErrorMessage } = require('../utils/logger');

function countStreamMetrics(chunk, metrics) {
  metrics.sseBuffer += chunk.toString('utf8');
  const events = metrics.sseBuffer.split(/\r?\n\r?\n/);
  metrics.sseBuffer = events.pop() ?? '';
  for (const event of events) {
    for (const line of event.split(/\r?\n/)) {
      if (!line.startsWith('data: ')) continue;
      try {
        const rawData = line.slice(6).trim();
        metrics.sseEvents++;
        if (rawData === '[DONE]') {
          metrics.sawDone = true;
          continue;
        }
        const data = JSON.parse(rawData);
        if (data.error) {
          const error = data.error;
          metrics.upstreamError = {
            message: safeErrorMessage(error.message ?? error),
            code: error.code ?? null,
            type: error.type ?? null,
          };
        }
        if (data.usage) {
          metrics.promptTokens = data.usage.prompt_tokens ?? metrics.promptTokens;
          metrics.completionTokens = data.usage.completion_tokens ?? metrics.completionTokens;
          metrics.totalTokens = data.usage.total_tokens ?? metrics.totalTokens;
        }
        for (const choice of data.choices ?? []) {
          const delta = choice.delta ?? {};
          if (choice.finish_reason != null) metrics.finishReason = choice.finish_reason;
          metrics.outputChars += String(delta.content ?? '').length;
          metrics.outputChars += String(delta.reasoning_content ?? '').length;
          for (const tool of delta.tool_calls ?? []) {
            metrics.toolCallCount++;
            metrics.outputChars += String(tool.function?.arguments ?? '').length;
          }
        }
      } catch { /* Ignore malformed or non-JSON SSE events. */ }
    }
  }
}

function estimatedTokens(chars) { return Math.ceil(chars / 4); }

function outputCharacterCount(data) {
  let chars = 0;
  for (const choice of data?.choices ?? []) {
    const message = choice.message ?? {};
    for (const value of [message.content, message.reasoning_content]) {
      if (typeof value === 'string') chars += value.length;
      else if (Array.isArray(value)) chars += value.reduce((sum, part) => sum + String(part.text ?? '').length, 0);
    }
    for (const tool of message.tool_calls ?? []) chars += String(tool.function?.arguments ?? '').length;
  }
  return chars;
}

function summarizeRequest(body) {
  const messageRoleCounts = (body?.messages ?? []).reduce((counts, message) => {
    counts[message.role] = (counts[message.role] ?? 0) + 1;
    return counts;
  }, {});
  return {
    fields: Object.keys(body ?? {}),
    toolCount: Array.isArray(body?.tools) ? body.tools.length : 0,
    toolNames: (body?.tools ?? []).map(tool => tool.function?.name).filter(Boolean),
    messageCount: body?.messages?.length ?? 0,
    messageRoleCounts,
    maxTokens: body?.max_tokens ?? null,
    maxCompletionTokens: body?.max_completion_tokens ?? null,
    streamOptions: body?.stream_options ?? null,
  };
}

function resolveModelChain(modelName, visited = new Set()) {
  if (visited.has(modelName)) return [];
  visited.add(modelName);
  
  const chain = routerConfig.aliases?.[modelName];
  if (chain) {
    let resolvedChain = [];
    for (const item of chain) resolvedChain.push(...resolveModelChain(item, visited));
    return resolvedChain;
  }
  
  return [modelName];
}

function mergeContent(c1, c2) {
  if (c1 == null) return c2;
  if (c2 == null) return c1;
  if (typeof c1 === 'string' && typeof c2 === 'string') {
    return c1 ? (c2 ? c1 + '\n\n' + c2 : c1) : c2;
  }
  const toParts = c => {
    if (Array.isArray(c)) return c;
    if (typeof c === 'string') return [{ type: 'text', text: c }];
    if (typeof c === 'object') return [c];
    return [{ type: 'text', text: String(c) }];
  };
  return [...toParts(c1), ...toParts(c2)];
}

function sanitizeMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  const sanitized = [];
  let systemMsg = null;

  for (const rawMsg of messages) {
    if (!rawMsg || typeof rawMsg !== 'object') continue;
    const msg = { ...rawMsg };

    if (msg.role === 'system') {
      if (!systemMsg) {
        systemMsg = msg;
      } else {
        systemMsg.content = mergeContent(systemMsg.content, msg.content);
      }
    } else {
      const last = sanitized[sanitized.length - 1];
      // Об'єднуємо ТІЛЬКИ звичайні повідомлення:
      // не чіпаємо 'tool' (мають унікальний tool_call_id) та повідомлення з tool_calls
      const canMerge = last &&
        last.role === msg.role &&
        msg.role !== 'tool' &&
        !last.tool_calls &&
        !msg.tool_calls;

      if (canMerge) {
        last.content = mergeContent(last.content, msg.content);
      } else {
        sanitized.push(msg);
      }
    }
  }

  if (systemMsg) {
    sanitized.unshift(systemMsg);
  }

  return sanitized;
}

// SSE-заголовки для стрімінгу через nginx (Render, Railway, Heroku тощо).
// X-Accel-Buffering: no — вимикає буферизацію nginx, без нього nginx
// накопичує весь стрім і відправляє одним шматком тільки після закриття з'єднання.
function setStreamHeaders(res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // ← КРИТИЧНО для Render/nginx
  // res.flush() тут не викликаємо — Node.js HTTP responses мають Nagle disabled
  // за замовчуванням, тому write() одразу йде в мережу без буферизації.
  // Надмірний flush() лише збільшує кількість дрібних TCP-пакетів.
}

// ── KEEPALIVE для thinking-моделей ───────────────────────────────────────────
// Render Free обриває з'єднання якщо 30с немає байт у відповіді.
// Thinking-моделі (DeepSeek-R1, Gemini-thinking, QwQ тощо) можуть мовчати
// 30-120с під час фази "роздумів" перш ніж почати стрімити.
// Рішення: надсилаємо SSE-comment кожні 20с — клієнти їх ігнорують,
// але Render/nginx бачать активність і не вбивають з'єднання.
function startKeepalive(res, intervalMs = 20000) {
  const timer = setInterval(() => {
    if (res.writableEnded) {
      clearInterval(timer);
      return;
    }
    try {
      // SSE comment — специфікація дозволяє, всі клієнти ігнорують
      res.write(': ping\n\n');
      if (res.flush) res.flush();
    } catch {
      clearInterval(timer);
    }
  }, intervalMs);
  return timer;
}

router.post('/chat/completions', async (req, res) => {
  const requestId = randomUUID();
  const requestStartedAt = Date.now();
  stats.total++; trackEndpoint('POST /v1/chat/completions');
  
  // ── Multi-model support: "model1,model2" OR ["model1","model2"] OR single ──
  let requestedModels = req.body.model || 'default';
  if (Array.isArray(requestedModels)) {
    // already array
  } else if (typeof requestedModels === 'string') {
    requestedModels = requestedModels.split(',').map(m => m.trim()).filter(Boolean);
  } else {
    requestedModels = ['default'];
  }
  // Build full chain: each requested model expands through aliases
  const modelChain = requestedModels.flatMap(m => resolveModelChain(m));

  if (req.body.messages) {
    req.body.messages = sanitizeMessages(req.body.messages);
  }

  const isStream = req.body.stream === true;
  log('info', 'request.start', { requestId, method: 'POST', path: '/v1/chat/completions', models: requestedModels, stream: isStream });

  let lastError = null;

  // Скасовуємо активні спроби, якщо клієнт відключився (Stop у клієнті,
  // закрита вкладка) — інакше ретраї молотять провайдера даремно.
  const abortController = new AbortController();
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      abortController.abort();
    }
  });

  // Провайдер, на якому зупинився ланцюжок — потрібен для статистики помилок по провайдерах
  let lastProviderName = 'nvidia';

  for (const actualModelPath of modelChain) {
    let keepaliveTimer = null;
    let requestBody = null;

    try {
      let providerName = 'nvidia'; 
      let pureModelName = actualModelPath;

      if (actualModelPath.includes('/')) {
        const parts = actualModelPath.split('/');
        const firstPart = parts[0].toLowerCase();
        
        if (providersConfig[firstPart]) {
          providerName = firstPart;
          pureModelName = parts.slice(1).join('/'); 
        } else {
          providerName = 'nvidia';
          pureModelName = actualModelPath;
        }
      }

      const provider = providersConfig[providerName] || providersConfig['nvidia'];
      lastProviderName = providerName;

      // ── Ключі: черга кандидатів замість одного ключа ─────────────────────
      // Ключі в cooldown/бані переміщуються в кінець черги, тому проблемний
      // ключ більше не «зʼїдає» запит — пробуємо наступний.
      const maxKeys = config.maxKeyAttempts !== undefined ? Math.max(1, config.maxKeyAttempts) : Infinity;
      const candidates = getKeyCandidates(req, providerName).slice(0, maxKeys);

      if (candidates.length === 0) { 
        log('warn', 'request.rejected', { requestId, provider: providerName, status: 401, reason: 'api_key_missing' });
        log('info', 'request.end', { requestId, status: 'error', totalMs: Date.now() - requestStartedAt });
        return sendError(res, 401, `API ключ для ${providerName} не знайдено`, providerName);
      }
      
      trackProvider(providerName);
      log('info', 'request.route', { requestId, provider: providerName, model: pureModelName, stream: isStream, availableKeys: candidates.length });

      const adapter = adapters[provider.type] || adapters.openai;
      requestBody = adapter.formatReq(req.body, pureModelName);

      // NVIDIA's Qwen NIM schema accepts max_tokens and does not document
      // OpenAI's stream_options. Cline sends stream_options.include_usage;
      // keep that field for other models, but omit unsupported Qwen fields.
      if (providerName === 'nvidia' && pureModelName.toLowerCase().startsWith('qwen/')) {
        const removedFields = [];
        if (requestBody.stream_options !== undefined) {
          delete requestBody.stream_options;
          removedFields.push('stream_options');
        }
        if (requestBody.max_completion_tokens !== undefined) {
          delete requestBody.max_completion_tokens;
          removedFields.push('max_completion_tokens');
        }
        if (removedFields.length) {
          log('info', 'request.compatibility', { requestId, provider: providerName, model: pureModelName, removedFields });
        }
      }

      if (config.enableThinking && providerName === 'nvidia') {
        requestBody.extra_body = { chat_template_kwargs: { thinking: true } };
      }

      let baseUrl = provider.baseUrl;
      if (baseUrl.includes('{CLOUDFLARE_ACCOUNT_ID}')) {
        baseUrl = baseUrl.replace('{CLOUDFLARE_ACCOUNT_ID}', process.env.CLOUDFLARE_ACCOUNT_ID || '');
      }
      // Тестова «щілина»: у тестах upstream підмінюється локальним фейком.
      // У проді змінна не задана, тому поведінка не змінюється.
      if (process.env.TEST_UPSTREAM_BASE) baseUrl = process.env.TEST_UPSTREAM_BASE;

      // ── ТАЙМАУТИ ──────────────────────────────────────────────────────────
      // Axios timeout для stream — це таймаут на з'єднання + перший байт даних
      // (тобто до отримання HTTP-headers від upstream). Після того як headers
      // прийшли — таймаут більше не діє, і стрім може тривати скільки завгодно.
      //
      // Для thinking-моделей: якщо upstream ще не почав відповідати (немає
      // навіть headers) за CONNECT_TIMEOUT — повертаємо помилку і пробуємо
      // наступну модель у chain.
      //
      // Після отримання headers keepalive-таймер тримає з'єднання живим.
      const connectTimeoutMs = isStream
        ? (config.streamConnectTimeoutMs ?? 120000) // 2хв на з'єднання для стрімів
        : config.timeoutMs;                          // 85с для звичайних запитів

      const t0 = Date.now();
      let response = null;
      let keyError = null;
      let lastRetryAfterMs = 0;
      let attemptsMade = 0;

      // ── Круги по ключах при 429/5xx ──────────────────────────────────────────
      // 429/5xx — це ліміт провайдера/моделі, а не провина ключа.
      // Тому:
      //   • між ключами паузи НЕМАЄ — одразу йдемо на наступний ключ;
      //   • пауза config.retry429DelayMs (3с) робиться МІЖ КРУГАМИ;
      //   • ключ після 429/5xx не блокується (лише позначається як щойно вживаний);
      //   • 401/403 — реальна проблема ключа: ключ вимикається, беремо наступний;
      //   • крутимо, доки не отримаємо відповідь, не вичерпаємо круги
      //     (адмінка: «Кількість кругів при 429») або поки клієнт не відключився.
      const rounds = Math.max(1, config.max429Retries || 1);
      
      // Дедлайн ТІЛЬКИ для 429 (де є Retry-After від провайдера).
      // Для 5xx/429 без Retry-After — робимо всі rounds повністю.
      let retryDeadline = 0;
      let hasRetryAfter = false;

      for (let round = 0; round < rounds && !response; round++) {
        if (round > 0) {
          // Пауза перед новим кругом.
          // Для 429: поважаємо Retry-After, але не більше retry429MaxWaitMs.
          // Для 5xx: просто retry429DelayMs (3с), дедлайну немає.
          const is429 = lastRetryAfterMs > 0;
          const waitMs = is429
            ? Math.max(config.retry429DelayMs, Math.min(lastRetryAfterMs, config.retry429MaxWaitMs))
            : config.retry429DelayMs;

          // Дедлайн ТІЛЬКИ для 429 (де є Retry-After від провайдера).
          // Якщо це перший 429 з Retry-After — ставимо дедлайн.
          if (is429 && !hasRetryAfter && lastRetryAfterMs > 0) {
            retryDeadline = Date.now() + Math.max(config.retry429DelayMs, config.retry429MaxWaitMs);
            hasRetryAfter = true;
          }

          // Перевірка дедлайну ТІЛЬКИ для 429 з Retry-After.
          if (hasRetryAfter && Date.now() + waitMs > retryDeadline) {
            log('warn', 'retry.budget_exhausted', { requestId, model: pureModelName, rounds: round, waitBudgetMs: config.retry429MaxWaitMs });
            break;
          }

          log('info', 'retry.round_wait', { requestId, model: pureModelName, round: round + 1, maxRounds: rounds, waitMs, candidateKeys: candidates.length });
          await new Promise(r => setTimeout(r, waitMs));
          if (abortController.signal.aborted) break;
        }

        let attemptsThisRound = 0;

        for (const candidate of candidates) {
          if (abortController.signal.aborted) break;
          const apiKey = candidate.value;

          // Валідація ключа: для nvidia перевіряємо формат, для інших — лише очевидний бред
          if (typeof apiKey === 'string') {
            const trimmed = apiKey.trim();
            const isNvidia = providerName === 'nvidia';
            const isInvalid = isNvidia
              ? (trimmed === 'nvapi-' || trimmed.endsWith('-') || trimmed.length < 10)
              : (trimmed === '' || trimmed.length < 5); // для інших провайдерів — лише порожній або надто короткий
            if (isInvalid) {
              log('warn', 'key.rejected_locally', { requestId, provider: providerName, reason: 'invalid_format' });
              markKeyFailure(providerName, apiKey, 401);
              keyError = Object.assign(new Error(`Невірний API ключ для ${providerName}`), { response: { status: 401 } });
              continue;
            }
          }

          let reqUrl = `${baseUrl}/chat/completions`;
          const headers = { 'Content-Type': 'application/json' };

          if (provider.type === 'gemini') {
            reqUrl = `${baseUrl}/${pureModelName}:generateContent?key=${apiKey}`;
          } else {
            headers['Authorization'] = `Bearer ${apiKey}`;
          }

          if (attemptsMade > 0) stats.retries++;   // кожна спроба після першої — повтор
          attemptsMade++;
          attemptsThisRound++;

          try {
            // max429Retries: 0 — 429 не ретраїмо всередині fetchWithRetry
            // maxRetries: 0 — 5xx теж не ретраїмо тут, chat.js крутить rounds по ключах
            response = await fetchWithRetry({
              method: 'post',
              url: reqUrl,
              data: requestBody,
              headers,
              responseType: isStream ? 'stream' : 'json',
              timeout: connectTimeoutMs,
              httpAgent,
              httpsAgent,
              signal: abortController.signal,
            }, { providerName, requestId, max429Retries: 0, maxRetries: 0 });

            if (attemptsMade > 1) stats.retriedOk++;
            markKeySuccess(providerName, apiKey);
            break;
          } catch (err) {
            // Клієнт відключився — не продовжуємо спроби
            if (abortController.signal.aborted) throw err;

            const status = err.response?.status;
            lastRetryAfterMs = parseInt(err.response?.headers?.['retry-after'] ?? '0') * 1000;
            const verdict = markKeyFailure(providerName, apiKey, status, lastRetryAfterMs);
            lastError = err;

            // Проблема не в ключі (5xx/мережа/таймаут/4xx) — не палимо інші
            // ключі, а йдемо на наступну модель у ланцюжку
            if (verdict === 'untouched') throw err;

            // 429 (rate-limited) або 401/403 (disabled) → наступний ключ без паузи
            keyError = err;
            log('warn', 'key.rotated', { requestId, provider: providerName, status: status ?? null, code: err.code ?? null, verdict });
          }
        }

        // Усі ключі виглядають невалідними — крутити далі немає сенсу
        if (attemptsThisRound === 0) break;
      }

      if (!response) {
        throw keyError ?? new Error(`Жоден ключ для ${providerName} не спрацював за ${rounds} круг(ів)`);
      }

      const ttfb = Date.now() - t0;
      log('info', 'upstream.connected', { requestId, provider: providerName, model: actualModelPath, ttfbMs: ttfb, attempts: attemptsMade });

      if (isStream) {
        setStreamHeaders(res);

        // Запускаємо keepalive ПІСЛЯ setStreamHeaders (щоб заголовки вже пішли)
        keepaliveTimer = startKeepalive(res);

        let bytesReceived = 0;
        let chunkCount = 0;
        const streamMetrics = { outputChars: 0, promptTokens: null, completionTokens: null, totalTokens: null, toolCallCount: 0, sseEvents: 0, sawDone: false, finishReason: null, upstreamError: null, sseBuffer: '' };
        let firstChunkAt = 0;         // ms від початку запиту до першого байта тіла
        let lastChunkAt = t0;
        let maxGapMs = 0;             // найбільша пауза між chunks (де upstream "думав")
        const streamStart = Date.now();
        log('info', 'stream.start', { requestId, model: actualModelPath, ttfbMs: ttfb });

        // Результат стріму фіксуємо РІВНО ОДИН раз: Node може віддати і 'end',
        // і 'error' для одного обірваного потоку — без цього запис мав би
        // одночасно +1 до success і +1 до failed.
        let streamOutcomeRecorded = false;
        const recordStreamOutcome = (err) => {
          if (streamOutcomeRecorded) return;
          streamOutcomeRecorded = true;
          // Клієнт сам натиснув Stop — це не помилка проксі
          if (!clientGone) registerOutcome(err, providerName);
        };

        response.data.on('data', chunk => {
          const now = Date.now();
          const gap = now - lastChunkAt;
          if (gap > maxGapMs) maxGapMs = gap;
          lastChunkAt = now;

          if (bytesReceived === 0) firstChunkAt = now - t0; // TTFB тіла (після headers)
          bytesReceived += chunk.length;
          chunkCount++;
          countStreamMetrics(chunk, streamMetrics);

          try {
            adapter.parseStream(chunk, res, config);
          } catch (parseErr) {
            log('error', 'stream.parse_error', { requestId, model: actualModelPath, message: safeErrorMessage(parseErr.message) });
          }
        });

        response.data.on('end', () => {
          clearInterval(keepaliveTimer);
          const totalMs = Date.now() - streamStart;
          const completionTokens = streamMetrics.completionTokens ?? estimatedTokens(streamMetrics.outputChars);
          const totalTokens = streamMetrics.totalTokens;
          const tokensPerSecond = totalMs > 0 ? Number((completionTokens / (totalMs / 1000)).toFixed(2)) : null;
          const bytesPerSecond = totalMs > 0 ? Number((bytesReceived / (totalMs / 1000)).toFixed(0)) : null;
          const emptyResponse = streamMetrics.outputChars === 0 && streamMetrics.toolCallCount === 0 && completionTokens === 0;
          const streamFailure = streamMetrics.upstreamError
            ? Object.assign(new Error(streamMetrics.upstreamError.message), { response: { status: 502 } })
            : emptyResponse
              ? Object.assign(new Error('Upstream completed the stream without text or tool calls'), { response: { status: 502 } })
              : null;
          if (!res.writableEnded) {
            if (adapter.flushBuffer) adapter.flushBuffer(res, config);
            res.end();
          }
          // Стрім дочитано до кінця — тільки тепер це справжній успіх
          recordStreamOutcome(streamFailure);
          log(streamFailure ? 'error' : 'info', 'stream.end', { requestId, status: streamMetrics.upstreamError ? 'upstream_error' : emptyResponse ? 'empty_response' : 'completed', model: actualModelPath, durationMs: totalMs, totalMs: Date.now() - requestStartedAt, ttfbMs: ttfb, firstBodyMs: firstChunkAt || null, chunks: chunkCount, bytes: bytesReceived, bytesPerSecond, sseEvents: streamMetrics.sseEvents, sawDone: streamMetrics.sawDone, finishReason: streamMetrics.finishReason, outputChars: streamMetrics.outputChars, toolCallCount: streamMetrics.toolCallCount, upstreamError: streamMetrics.upstreamError, request: summarizeRequest(requestBody), promptTokens: streamMetrics.promptTokens, completionTokens, completionTokensSource: streamMetrics.completionTokens == null ? 'estimated_chars_div_4' : 'provider_usage', totalTokens, completionTokensPerSecond: tokensPerSecond, maxChunkGapMs: maxGapMs });
        });

        response.data.on('error', (streamErr) => {
          clearInterval(keepaliveTimer);
          const durationMs = Date.now() - streamStart;
          // Обірваний посеред стріму потік — це помилка, а не успіх
          // (крім випадку, коли клієнт сам натиснув Stop — тоді це не наша помилка)
          recordStreamOutcome(streamErr);
          const completionTokens = streamMetrics.completionTokens ?? estimatedTokens(streamMetrics.outputChars);
          log('error', 'stream.end', { requestId, status: 'error', model: actualModelPath, durationMs, totalMs: Date.now() - requestStartedAt, ttfbMs: ttfb, chunks: chunkCount, bytes: bytesReceived, completionTokens, completionTokensSource: streamMetrics.completionTokens == null ? 'estimated_chars_div_4' : 'provider_usage', error: streamErr.message });
          // Якщо заголовки вже відправлені — не можемо змінити статус.
          // Надсилаємо SSE-error щоб клієнт знав що стрім обірвався.
          if (!res.writableEnded) {
            try {
              res.write(`data: ${JSON.stringify({ error: { message: streamErr.message, type: 'stream_error' } })}\n\n`);
              res.write('data: [DONE]\n\n');
            } catch {}
            res.end();
          }
        });

        // Обробка закриття з'єднання клієнтом (наприклад, SillyTavern натиснув Stop)
        req.on('close', () => {
          clearInterval(keepaliveTimer);
          if (!streamOutcomeRecorded) log('warn', 'client.disconnected', { requestId, model: actualModelPath, elapsedMs: Date.now() - requestStartedAt, chunks: chunkCount, bytes: bytesReceived });
          if (!response.data.destroyed) response.data.destroy();
        });

      } else {
        const finalData = adapter.formatRes(response.data, config);
        res.json(finalData);
        registerOutcome(null, providerName);
        const usage = finalData?.usage ?? response.data?.usage ?? {};
        const durationMs = Date.now() - requestStartedAt;
        const generationMs = Math.max(0, durationMs - ttfb);
        const completionTokens = usage.completion_tokens ?? estimatedTokens(outputCharacterCount(finalData));
        log('info', 'request.end', { requestId, status: 'completed', model: actualModelPath, totalMs: durationMs, ttfbMs: ttfb, promptTokens: usage.prompt_tokens ?? null, completionTokens, completionTokensSource: usage.completion_tokens == null ? 'estimated_chars_div_4' : 'provider_usage', totalTokens: usage.total_tokens ?? null, completionTokensPerSecond: generationMs > 0 ? Number((completionTokens / (generationMs / 1000)).toFixed(2)) : null, finishReason: finalData?.choices?.[0]?.finish_reason ?? null });
      }
      return; 

    } catch (error) {
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      lastError = error;
      const status = error.response?.status;
      const upstreamError = error.response?.data?.error ?? error.response?.data ?? {};
      log('error', 'upstream.error', { requestId, provider: lastProviderName, model: actualModelPath, status: status ?? null, code: error.code ?? null, message: safeErrorMessage(upstreamError.message ?? error.message), param: upstreamError.param ?? null, type: upstreamError.type ?? null, request: { ...summarizeRequest(requestBody), model: actualModelPath, stream: isStream } });
      const isTimeout = error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT';
      const isNetwork = error.code === 'ECONNRESET' || error.code === 'ENOTFOUND' || error.code === 'ECONNREFUSED';

      if (isTimeout || isNetwork) log('warn', 'upstream.transport_error', { requestId, model: actualModelPath, timeout: isTimeout, networkError: isNetwork, code: error.code ?? null });

      // 400 — невалідний запит, повторювати на іншій моделі марно.
      // 401 більше НЕ обриває ланцюжок: ключі вже перебрані вище, тож має сенс
      // спробувати іншого провайдера з власним ключем.
      if (status === 400) break;
      // Клієнт сам відключився — далі пробувати немає сенсу
      if (clientGone) break;
      // Таймаут при стрімі — пробуємо наступну модель
      // (інші помилки теж продовжують chain)
    }
  }
  // Клієнт відключився ще до відповіді — нема кому відповідати і нема що рахувати
  if (clientGone) {
    log('info', 'request.end', { requestId, status: 'client_disconnected', totalMs: Date.now() - requestStartedAt });
    return;
  }

  handleError(lastError || new Error('All models in chain are unavailable'), res, lastProviderName, {
    requestId,
    totalMs: Date.now() - requestStartedAt,
  });
});

router.sanitizeMessages = sanitizeMessages;

module.exports = router;
