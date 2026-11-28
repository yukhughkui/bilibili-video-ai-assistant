/**
 * DeepSeek Chat Completions 调用封装（流式 + 非流式）。
 * API Key 只从 chrome.storage 读取，绝不写死在代码里。
 *
 * 关于思考模式：DeepSeek 当前默认开启思考模式（thinking.type = enabled），
 * 思考内容通过 reasoning_content 返回，会占用输出额度。长字幕下可能出现
 * “只有思考、没有正文”的空结果，因此这里统一关闭思考模式，直接取正文。
 */
const DEFAULT_API_BASE = 'https://api.deepseek.com';
const TIMEOUT_MESSAGE = '响应超时，请稍后重试。';

function providerLabel(provider) {
  return provider === 'custom' ? '自定义模型服务' : 'DeepSeek';
}

/** 统一拼接 <base>/chat/completions；自定义 Base URL 缺省时报错，不静默回退到官方地址 */
function chatCompletionsUrl(baseUrl, provider) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) {
    if (provider === 'custom') {
      const error = new Error('自定义模型服务缺少 Base URL，请在扩展设置中填写。');
      error.code = 'BAD_BASE_URL';
      throw error;
    }
    return DEFAULT_API_BASE + '/chat/completions';
  }
  if (/\/chat\/completions$/i.test(base)) return base;
  return base + '/chat/completions';
}

/** 从错误详情里提取 DeepSeek 的 request_id，便于用户反馈问题 */
function extractRequestId(detail) {
  const match = String(detail || '').match(/request[_ ]?id\s*[:：]\s*([0-9a-zA-Z-]+)/i);
  return match ? match[1] : '';
}

/** 内容审核拒绝（Content Exists Risk），不是参数或模型名错误。只识别并提示，不改写问题、不重试绕过。 */
function isContentRisk(detail, code) {
  const text = String(detail || '') + ' ' + String(code || '');
  return /content\s*exists\s*risk/i.test(text) || /content[_\s-]?risk/i.test(text);
}

function contentRiskError(detail, provider) {
  const requestId = extractRequestId(detail);
  const message =
    providerLabel(provider) + ' 内容审核拒绝了这次请求，不是模型名称或参数错误。' +
    '请换一种更中性的问法；如果生成总结时也报同样的错，说明是字幕内容触发审核，可以尝试更换模型或服务商。' +
    (requestId ? `（request_id: ${requestId}）` : '');
  const error = new Error(message);
  error.code = 'CONTENT_RISK';
  return error;
}

function friendlyStatusError(status, detail, code, provider) {
  const label = providerLabel(provider);
  const table = {
    400: `${label} 请求参数有误，请检查模型名称、Base URL 或输入内容。`,
    401: `${label} API Key 无效，请在扩展设置中重新填写。`,
    402: `${label} 账户余额不足，请充值后再试。`,
    403: `${label} 请求被拒绝，请检查账户状态或 API Key 权限。`,
    422: `${label} 请求内容无法处理，可能是字幕过长，请重试。`,
    429: `${label} 请求过于频繁，请稍等一会儿再试。`,
    500: `${label} 服务内部错误，请稍后重试。`,
    503: `${label} 服务繁忙，请稍后重试。`
  };
  const base = table[status] || `${label}请求失败（HTTP ${status}）。`;
  const extra = [detail, code].filter(Boolean).join('，');
  return extra ? `${base}（${extra}）` : base;
}

async function readErrorPayload(response) {
  let text = '';
  try {
    text = await response.text();
  } catch (e) {
    return { detail: '', code: '' };
  }
  if (!text) return { detail: '', code: '' };
  try {
    const data = JSON.parse(text);
    const error = data && data.error;
    if (error) {
      return {
        detail: String(error.message || '').trim(),
        code: String(error.code || error.type || '').trim()
      };
    }
    return { detail: String((data && data.message) || '').trim(), code: '' };
  } catch (e) {
    return { detail: text.replace(/\s+/g, ' ').slice(0, 200), code: '' };
  }
}

function apiFailureFromBody(data, provider) {
  if (!data || typeof data !== 'object') return null;
  const error = data.error;
  if (error && typeof error === 'object') {
    const message = String(error.message || '未知错误').trim();
    const code = String(error.code || error.type || '').trim();
    if (isContentRisk(message, code)) return contentRiskError(message, provider);
    const suffix = code && !message.includes(code) ? `（code: ${code}）` : '';
    const failure = new Error(`${providerLabel(provider)} 返回错误：${message}${suffix}`);
    failure.code = 'API_ERROR';
    return failure;
  }
  if (data.type === 'error' && data.message) {
    const failure = new Error(`${providerLabel(provider)} 返回错误：${String(data.message).trim()}`);
    failure.code = 'API_ERROR';
    return failure;
  }
  return null;
}

async function requestChat({ apiKey, model, baseUrl, provider = 'deepseek', messages, temperature, stream, maxTokens, signal }) {
  const url = chatCompletionsUrl(baseUrl, provider);
  const body = {
    model: model || 'deepseek-flash',
    messages,
    stream: Boolean(stream)
  };
  // thinking 是 DeepSeek 专属参数，自定义 / OpenAI 兼容服务不发送
  if (provider !== 'custom') body.thinking = { type: 'disabled' };
  if (typeof temperature === 'number') body.temperature = temperature;
  if (typeof maxTokens === 'number') body.max_tokens = maxTokens;

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`
  };
  if (stream) headers.Accept = 'text/event-stream';

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal
    });
  } catch (err) {
    if (err && (err.name === 'AbortError' || (signal && signal.aborted))) throw err;
    const label = providerLabel(provider);
    const error = new Error(`无法连接${label}，请检查 Base URL、网络或代理设置。`);
    error.code = 'NETWORK';
    throw error;
  }

  if (!response.ok) {
    const { detail, code } = await readErrorPayload(response);
    if (isContentRisk(detail, code)) throw contentRiskError(detail, provider);
    const error = new Error(friendlyStatusError(response.status, detail, code, provider));
    error.status = response.status;
    error.code = response.status === 401 ? 'BAD_KEY' : 'API_ERROR';
    throw error;
  }
  return response;
}

function checkKey(apiKey, provider) {
  if (!apiKey) {
    const error = new Error(`还没有配置${providerLabel(provider)} API Key。`);
    error.code = 'NO_KEY';
    throw error;
  }
}

/**
 * 兼容 content 为字符串 / 内容数组两种形态。
 */
function extractText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      if (part && typeof part.content === 'string') return part.content;
      return '';
    }).join('');
  }
  return '';
}

function buildEmptyError(stats, context, provider) {
  const pieces = [];
  if (stats.finishReason === 'length') {
    pieces.push('输出达到长度上限（finish_reason=length）');
  } else if (stats.finishReason === 'content_filter') {
    pieces.push('内容被安全策略过滤（finish_reason=content_filter）');
  } else if (stats.finishReason === 'insufficient_system_resource') {
    pieces.push('生成被系统资源中断（finish_reason=insufficient_system_resource）');
  } else if (stats.finishReason) {
    pieces.push(`finish_reason=${stats.finishReason}`);
  }

  if (stats.parsed === 0) {
    const head = String(context.rawHead || '').replace(/\s+/g, ' ').slice(0, 120);
    pieces.push(
      `没有收到可解析的流式数据（HTTP ${context.status}，Content-Type: ${context.contentType || '未知'}` +
      `${head ? `，响应开头：${head}` : ''}）`
    );
  } else if (stats.reasoningChars > 0) {
    pieces.push(`只收到思考过程 ${stats.reasoningChars} 字，没有收到正文`);
  } else {
    pieces.push('没有收到任何正文');
  }

  pieces.push(provider === 'custom'
    ? '请重试；如果持续出现，请检查模型名与 Base URL'
    : '请重试；如果持续出现，请确认模型填写为 deepseek-flash');
  const error = new Error(`${providerLabel(provider)} 未返回内容：${pieces.join('；')}。`);
  error.code = 'EMPTY_RESPONSE';
  return error;
}

function makeTimeoutError(provider) {
  const error = new Error(`${providerLabel(provider)} ${TIMEOUT_MESSAGE}`);
  error.code = 'TIMEOUT';
  return error;
}

/**
 * 流式对话；onDelta 收到增量正文。
 * 若整段响应没有正文，会抛出带真实原因的异常（finish_reason / 思考内容 / 响应类型）。
 */
export async function streamChat({ apiKey, model, baseUrl, provider = 'deepseek', messages, temperature = 0.3, maxTokens, signal, onDelta }, options = {}) {
  checkKey(apiKey, provider);
  // onDelta 必须放在第一个参数里；同时兼容旧调用方放在第二个参数（options）的写法。
  const emit = typeof onDelta === 'function'
    ? onDelta
    : (options && typeof options.onDelta === 'function' ? options.onDelta : null);
  if (!emit) {
    const error = new Error('内部错误：流式请求缺少 onDelta 回调，请检查调用方。');
    error.code = 'NO_CALLBACK';
    throw error;
  }
  const timeoutMs = options.timeoutMs || 180000;
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);
  const onExternalAbort = () => timeoutController.abort();
  if (signal) {
    if (signal.aborted) timeoutController.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const stats = {
    parsed: 0,
    badChunks: 0,
    contentChars: 0,
    reasoningChars: 0,
    finishReason: '',
    sawDone: false
  };

  try {
    const response = await requestChat({
      apiKey,
      model,
      baseUrl,
      provider,
      messages,
      temperature,
      maxTokens,
      stream: true,
      signal: timeoutController.signal
    });
    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    // 某些代理/网关会把流式请求当作普通 JSON 返回
    if (contentType.includes('application/json')) {
      const data = await response.json().catch(() => null);
      const failure = apiFailureFromBody(data, provider);
      if (failure) throw failure;
      const choice = data && data.choices && data.choices[0];
      const message = choice && choice.message;
      const text = extractText(message && message.content);
      if (text) {
        emit(text);
        return;
      }
      stats.finishReason = (choice && choice.finish_reason) || '';
      throw buildEmptyError(stats, { status: response.status, contentType, rawHead: '' }, provider);
    }

    if (!response.body) {
      throw buildEmptyError(stats, { status: response.status, contentType, rawHead: '' }, provider);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let rawHead = '';

    const consumeLine = (rawLine) => {
      const line = rawLine.replace(/\r$/, '');
      if (!line || line.startsWith(':') || line.startsWith('event:')) return;
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload) return;
      if (payload === '[DONE]') {
        stats.sawDone = true;
        return;
      }
      let json;
      try {
        json = JSON.parse(payload);
      } catch (e) {
        stats.badChunks += 1;
        return;
      }
      stats.parsed += 1;

      const failure = apiFailureFromBody(json, provider);
      if (failure) throw failure;

      const choice = json.choices && json.choices[0];
      if (!choice) return; // usage 等空 choices 块
      if (choice.finish_reason) stats.finishReason = choice.finish_reason;

      const part = choice.delta || choice.message || null;
      if (!part) return;

      const reasoning = extractText(part.reasoning_content);
      if (reasoning) stats.reasoningChars += reasoning.length;

      const text = extractText(part.content);
      if (text) {
        stats.contentChars += text.length;
        emit(text);
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const piece = decoder.decode(value, { stream: true });
      if (!rawHead) rawHead = piece.replace(/^\ufeff/, '').slice(0, 400);
      buffer += piece;
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        consumeLine(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) consumeLine(buffer);

    if (!stats.contentChars) {
      throw buildEmptyError(stats, { status: response.status, contentType, rawHead }, provider);
    }
  } catch (err) {
    if (timedOut) throw makeTimeoutError(provider);
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * 非流式对话，用于长视频的分段摘要等中间步骤。
 * 返回正文；正文为空时抛出带 finish_reason 的具体原因。
 */
export async function completeChat({ apiKey, model, baseUrl, provider = 'deepseek', messages, temperature = 0.2, maxTokens = 800, signal }, options = {}) {
  checkKey(apiKey, provider);
  const timeoutMs = options.timeoutMs || 180000;
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);
  const onExternalAbort = () => timeoutController.abort();
  if (signal) {
    if (signal.aborted) timeoutController.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const response = await requestChat({
      apiKey,
      model,
      baseUrl,
      provider,
      messages,
      temperature,
      maxTokens,
      stream: false,
      signal: timeoutController.signal
    });

    let data;
    try {
      data = await response.json();
    } catch (e) {
      throw new Error(`${providerLabel(provider)} 返回的响应不是有效 JSON，请检查 Base URL、网络或代理设置。`);
    }

    const failure = apiFailureFromBody(data, provider);
    if (failure) throw failure;

    const choice = data && data.choices && data.choices[0];
    const message = choice && choice.message;
    const content = extractText(message && message.content).trim();
    if (!content) {
      const stats = {
        parsed: 1,
        badChunks: 0,
        contentChars: 0,
        reasoningChars: extractText(message && message.reasoning_content).length,
        finishReason: (choice && choice.finish_reason) || '',
        sawDone: true
      };
      throw buildEmptyError(stats, { status: response.status, contentType: 'application/json', rawHead: '' }, provider);
    }
    return content;
  } catch (err) {
    if (timedOut) throw makeTimeoutError(provider);
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}
