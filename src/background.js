import './lib/core.js';
import { streamChat, completeChat } from './lib/deepseek.js';
import {
  checkService,
  startTranscription,
  pollTranscription,
  stopService,
  getServiceConfig,
  setServiceConfig,
  getServiceStats
} from './lib/transcription.js';

const CORE = globalThis.VSA_CORE;

const SUMMARY_PREFIX = 'vsa:summary:';
const MAX_STORED_SUMMARIES = 50;
const SUMMARY_CHUNK_THRESHOLD = 30000;
const SUMMARY_CHUNK_SIZE = 16000;
const MAX_SUMMARY_CHUNKS = 8;
const QA_CORPUS_LIMIT = 30000;
const QA_CHUNK_SIZE = 10000;

const DEFAULT_SETTINGS = {
  provider: 'deepseek',
  deepseekApiKey: '',
  model: 'deepseek-flash',
  customBaseUrl: CORE.DEFAULT_CUSTOM_BASE_URL,
  customApiKey: '',
  customModel: '',
  detailedMode: false,
  paused: false,
  transcription: {
    serviceUrl: 'http://127.0.0.1:8765'
  }
};

const NATIVE_HOST = 'com.vsa.whisper_launcher';
const NATIVE_INSTALL_HINT = '扩展目录\\whisper-service\\install-native-host.cmd';
const MANUAL_START_HINT = '扩展目录\\whisper-service\\启动语音转写.cmd';

function mergeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const transcription = source.transcription && typeof source.transcription === 'object'
    ? source.transcription
    : {};
  return {
    provider: source.provider === 'custom' ? 'custom' : 'deepseek',
    deepseekApiKey: typeof source.deepseekApiKey === 'string' ? source.deepseekApiKey.trim() : '',
    model: typeof source.model === 'string' && source.model.trim() ? source.model.trim() : DEFAULT_SETTINGS.model,
    customBaseUrl: typeof source.customBaseUrl === 'string' && source.customBaseUrl.trim()
      ? source.customBaseUrl.trim().replace(/\/+$/, '')
      : DEFAULT_SETTINGS.customBaseUrl,
    customApiKey: typeof source.customApiKey === 'string' ? source.customApiKey.trim() : '',
    customModel: typeof source.customModel === 'string' ? source.customModel.trim() : '',
    detailedMode: source.detailedMode === true,
    paused: source.paused === true,
    transcription: {
      serviceUrl: typeof transcription.serviceUrl === 'string' && transcription.serviceUrl.trim()
        ? transcription.serviceUrl.trim().replace(/\/+$/, '')
        : DEFAULT_SETTINGS.transcription.serviceUrl
    }
  };
}

async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  return mergeSettings(stored.settings);
}

async function saveSettings(patch) {
  const current = await getSettings();
  const next = mergeSettings({
    ...current,
    ...patch,
    transcription: {
      ...current.transcription,
      ...(patch && patch.transcription ? patch.transcription : {})
    }
  });
  await chrome.storage.local.set({ settings: next });
  return next;
}

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get('settings');
  if (!stored.settings) {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  }
});

/* 工具栏图标使用 default_popup（src/popup.html），不再在 onClicked 里打开设置页。 */

/* ------------------------- 总结记录（唯一长期保存的生成物） ------------------------- */

async function listSummaryRecords() {
  const all = await chrome.storage.local.get(null);
  const records = [];
  let bytes = 0;
  Object.keys(all).forEach((key) => {
    if (!key.startsWith(SUMMARY_PREFIX)) return;
    const value = all[key];
    if (!value || typeof value !== 'object') return;
    records.push({
      key,
      bvid: value.bvid || '',
      cid: value.cid || 0,
      site: value.site || 'bilibili',
      videoId: value.videoId || value.bvid || '',
      title: value.title || '未命名视频',
      createdAt: value.createdAt || 0,
      chars: value.summary ? value.summary.length : 0,
      source: value.source || 'subtitle',
      mode: value.mode === 'detailed' ? 'detailed' : 'normal'
    });
    bytes += new Blob([value.summary || '']).size + 96;
  });
  records.sort((a, b) => b.createdAt - a.createdAt);
  return { records, bytes };
}

async function saveSummaryRecord(payload) {
  const suffix = payload.keySuffix || payload.cid || payload.bvid;
  if (!suffix) throw new Error('缺少视频标识，无法保存总结。');
  const key = SUMMARY_PREFIX + suffix;
  await chrome.storage.local.set({
    [key]: {
      bvid: payload.bvid || '',
      cid: payload.cid || 0,
      site: payload.site || 'bilibili',
      videoId: payload.videoId || payload.bvid || '',
      title: payload.title || '',
      summary: payload.summary || '',
      source: payload.source || 'subtitle',
      mode: payload.mode === 'detailed' ? 'detailed' : 'normal',
      textSig: payload.textSig || '',
      createdAt: Date.now()
    }
  });

  const { records } = await listSummaryRecords();
  if (records.length > MAX_STORED_SUMMARIES) {
    const stale = records.slice(MAX_STORED_SUMMARIES);
    await chrome.storage.local.remove(stale.map((item) => item.key));
  }
  return { key };
}

/* ------------------------------- 消息处理 ------------------------------- */

function isAllowedSubtitleUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname;
    return host === 'api.bilibili.com' || host.endsWith('.hdslb.com');
  } catch (e) {
    return false;
  }
}

async function fetchSubtitleJson(url) {
  if (!isAllowedSubtitleUrl(url)) {
    throw new Error('字幕地址不在允许范围内');
  }
  const response = await fetch(url, {
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error(`字幕下载失败（HTTP ${response.status}）`);
  const text = await response.text();
  if (text.length > 8 * 1024 * 1024) throw new Error('字幕文件过大');
  return JSON.parse(text);
}

function isAllowedCaptionUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname !== 'www.youtube.com' && parsed.hostname !== 'youtube.com') {
      return false;
    }
    return parsed.pathname === '/api/timedtext';
  } catch (e) {
    return false;
  }
}

async function fetchCaptionText(url) {
  if (!isAllowedCaptionUrl(url)) {
    throw new Error('字幕地址不在允许范围内');
  }
  const response = await fetch(url, {
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error(`字幕下载失败（HTTP ${response.status}）`);
  const text = await response.text();
  if (text.length > 8 * 1024 * 1024) throw new Error('字幕文件过大');
  return text;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 通过 nativeMessaging host 拉起本地服务；host 只负责启动，启动后立即退出 */
function launchNativeHost() {
  return new Promise((resolve) => {
    let port = null;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        if (port) port.disconnect();
      } catch (e) {
        // ignore
      }
      resolve(result);
    };

    try {
      port = chrome.runtime.connectNative(NATIVE_HOST);
    } catch (err) {
      finish({
        ok: false,
        code: 'NATIVE_HOST_MISSING',
        error: '无法连接本地启动助手'
      });
      return;
    }

    const timer = setTimeout(() => finish({ ok: true, note: 'host 未回复，继续等待服务' }), 8000);

    port.onMessage.addListener((message) => {
      clearTimeout(timer);
      if (message && message.ok === false) {
        finish({
          ok: false,
          code: 'LAUNCH_FAILED',
          error: message.error || '启动助手返回失败'
        });
      } else {
        finish({ ok: true });
      }
    });

    port.onDisconnect.addListener(() => {
      clearTimeout(timer);
      const lastError = chrome.runtime.lastError;
      const text = (lastError && lastError.message) || '';
      if (!text || /exited|disconnected/i.test(text)) {
        // host 正常退出：服务是否起来交给后面的健康检查判断
        finish({ ok: true });
        return;
      }
      if (/not found|not registered|forbidden|access|denied|找不到|拒绝/i.test(text)) {
        finish({ ok: false, code: 'NATIVE_HOST_MISSING', error: text });
        return;
      }
      finish({ ok: false, code: 'LAUNCH_FAILED', error: text });
    });
  });
}

async function waitForService(serviceUrl, attempts, intervalMs) {
  const base = String(serviceUrl || '').replace(/\/+$/, '');
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(base + '/health', { signal: AbortSignal.timeout(2000) });
      if (response.ok) {
        const data = await response.json();
        if (data && data.ok === true) return true;
      }
    } catch (e) {
      // 服务还没起来，继续等
    }
    await sleep(intervalMs);
  }
  return false;
}

async function startServiceOnDemand(settings) {
  try {
    const health = await checkService(settings);
    if (health && health.ok) return { ok: true, already: true };
  } catch (e) {
    // 离线，走启动助手
  }

  const launched = await launchNativeHost();
  if (!launched.ok) {
    return {
      ok: false,
      code: launched.code,
      error: launched.error,
      installHint: NATIVE_INSTALL_HINT,
      manualHint: MANUAL_START_HINT
    };
  }

  const ready = await waitForService(settings.transcription.serviceUrl, 30, 1000);
  if (!ready) {
    return {
      ok: false,
      code: 'SERVICE_NOT_READY',
      error: '启动助手已执行，但本地服务 30 秒内没有就绪',
      installHint: NATIVE_INSTALL_HINT,
      manualHint: MANUAL_START_HINT
    };
  }
  return { ok: true, installHint: NATIVE_INSTALL_HINT, manualHint: MANUAL_START_HINT };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handle = async () => {
    switch (message && message.type) {
      case 'OPEN_OPTIONS':
        chrome.runtime.openOptionsPage();
        return { ok: true };

      case 'GET_PUBLIC_SETTINGS': {
        const settings = await getSettings();
        const ai = CORE.resolveProviderSettings(settings);
        return {
          ok: true,
          provider: ai.provider,
          label: ai.label,
          hasKey: Boolean(ai.apiKey),
          model: ai.model,
          customBaseUrl: settings.customBaseUrl,
          detailedMode: settings.detailedMode,
          paused: settings.paused,
          serviceUrl: settings.transcription.serviceUrl
        };
      }

      case 'GET_SETTINGS':
        return { ok: true, settings: await getSettings() };

      case 'SAVE_SETTINGS':
        return { ok: true, settings: await saveSettings(message.patch || {}) };

      case 'TEST_DEEPSEEK': {
        const settings = await getSettings();
        const provider = message.provider === 'custom'
          ? 'custom'
          : (message.provider === 'deepseek' ? 'deepseek' : settings.provider);
        const ai = CORE.resolveProviderSettings({
          ...settings,
          provider,
          deepseekApiKey: provider === 'deepseek' && typeof message.apiKey === 'string'
            ? message.apiKey
            : settings.deepseekApiKey,
          model: provider === 'deepseek' && typeof message.model === 'string'
            ? message.model
            : settings.model,
          customApiKey: provider === 'custom' && typeof message.apiKey === 'string'
            ? message.apiKey
            : settings.customApiKey,
          customModel: provider === 'custom' && typeof message.model === 'string'
            ? message.model
            : settings.customModel,
          customBaseUrl: provider === 'custom' && typeof message.baseUrl === 'string'
            ? message.baseUrl
            : settings.customBaseUrl
        });
        const reply = await completeChat({
          apiKey: ai.apiKey,
          model: ai.model,
          baseUrl: ai.baseUrl,
          provider: ai.provider,
          messages: [{ role: 'user', content: '请只回复：连接正常' }],
          temperature: 0,
          maxTokens: 16
        }, { timeoutMs: 30000 });
        return { ok: true, reply, provider: ai.provider };
      }

      case 'REQUEST_ORIGIN_PERMISSION': {
        const pattern = String(message.pattern || '').trim();
        if (!/^https?:\/\/[^\s/]+\/\*$/.test(pattern)) {
          return { ok: false, error: '域名权限格式不正确。' };
        }
        try {
          const granted = await chrome.permissions.request({ origins: [pattern] });
          return granted
            ? { ok: true, granted: true }
            : { ok: false, granted: false, error: '未授权该域名，无法请求自定义服务。' };
        } catch (err) {
          return {
            ok: false,
            code: 'PERMISSION_FAILED',
            error: (err && err.message) || '无法请求域名权限，请在扩展弹窗或设置页重试。'
          };
        }
      }

      case 'FETCH_SUBTITLE':
        return { ok: true, data: await fetchSubtitleJson(message.url) };

      case 'FETCH_CAPTION':
        return { ok: true, text: await fetchCaptionText(message.url) };

      case 'WHISPER_HEALTH': {
        const settings = await getSettings();
        if (message.serviceUrl) {
          settings.transcription.serviceUrl = String(message.serviceUrl).trim().replace(/\/+$/, '');
        }
        return { ok: true, health: await checkService(settings) };
      }

      case 'WHISPER_START': {
        const settings = await getSettings();
        const jobId = await startTranscription(settings, message.payload || {});
        return { ok: true, jobId };
      }

      case 'WHISPER_POLL': {
        const settings = await getSettings();
        return { ok: true, job: await pollTranscription(settings, message.jobId) };
      }

      case 'WHISPER_STOP': {
        const settings = await getSettings();
        return { ok: true, ...(await stopService(settings)) };
      }

      case 'WHISPER_CONFIG_GET': {
        const settings = await getSettings();
        return { ok: true, config: await getServiceConfig(settings) };
      }

      case 'WHISPER_CONFIG_SET': {
        const settings = await getSettings();
        return { ok: true, config: await setServiceConfig(settings, message.patch || {}) };
      }

      case 'WHISPER_LAUNCH': {
        const settings = await getSettings();
        return startServiceOnDemand(settings);
      }

      case 'WHISPER_STATS': {
        const settings = await getSettings();
        return { ok: true, stats: await getServiceStats(settings) };
      }

      case 'LIST_SUMMARIES':
        return { ok: true, ...(await listSummaryRecords()) };

      case 'SAVE_SUMMARY':
        return { ok: true, ...(await saveSummaryRecord(message.payload || {})) };

      case 'DELETE_SUMMARY':
        await chrome.storage.local.remove(message.key);
        return { ok: true };

      case 'CLEAR_SUMMARIES': {
        const { records } = await listSummaryRecords();
        await chrome.storage.local.remove(records.map((item) => item.key));
        return { ok: true, removed: records.length };
      }

      default:
        return { ok: false, error: '未知的请求类型' };
    }
  };

  handle()
    .then(sendResponse)
    .catch((err) => {
      sendResponse({
        ok: false,
        error: (err && err.message) || '操作失败',
        code: (err && err.code) || 'ERROR'
      });
    });
  return true;
});

/* --------------------------- 流式 AI（总结 / 问答） --------------------------- */

function safePost(port, message) {
  try {
    port.postMessage(message);
    return true;
  } catch (e) {
    return false;
  }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(null).map(async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

async function runSummary(port, payload, settings, signal) {
  const title = payload.title || '未命名视频';
  const text = String(payload.text || '');
  const detailed = Boolean(payload.detailed);
  if (!text) throw new Error('没有可用于总结的字幕文本。');
  const ai = CORE.resolveProviderSettings(settings);

  let chunks = [text];
  if (text.length > SUMMARY_CHUNK_THRESHOLD) {
    chunks = CORE.splitIntoChunks(text, SUMMARY_CHUNK_SIZE).slice(0, MAX_SUMMARY_CHUNKS);
  }

  if (chunks.length === 1) {
    safePost(port, { type: 'stage', stage: 'summary' });
    if (detailed) {
      await streamChat({
        apiKey: ai.apiKey,
        model: ai.model,
        baseUrl: ai.baseUrl,
        provider: ai.provider,
        messages: CORE.buildDetailedSummaryMessages({ title, text: chunks[0] }),
        temperature: 0.3,
        maxTokens: 3200,
        signal,
        onDelta: (delta) => safePost(port, { type: 'delta', text: delta })
      });
      return;
    }
    await streamChat({
      apiKey: ai.apiKey,
      model: ai.model,
      baseUrl: ai.baseUrl,
      provider: ai.provider,
      messages: CORE.buildSummaryMessages({ title, text: chunks[0] }),
      temperature: 0.3,
      signal,
      onDelta: (delta) => safePost(port, { type: 'delta', text: delta })
    });
    return;
  }

  if (!detailed) {
    safePost(port, { type: 'stage', stage: 'chunking', total: chunks.length });
    let completed = 0;
    const notes = await mapLimit(chunks, 2, async (chunk, index) => {
      if (signal.aborted) throw new Error('已取消');
      const note = await completeChat({
        apiKey: ai.apiKey,
        model: ai.model,
        baseUrl: ai.baseUrl,
        provider: ai.provider,
        messages: CORE.buildChunkSummaryMessages({
          title,
          index: index + 1,
          total: chunks.length,
          text: chunk
        }),
        maxTokens: 700,
        signal
      });
      completed += 1;
      safePost(port, { type: 'stage', stage: 'chunk-progress', completed, total: chunks.length });
      return note || `（第 ${index + 1} 段无有效内容）`;
    });

    safePost(port, { type: 'stage', stage: 'merge' });
    await streamChat({
      apiKey: ai.apiKey,
      model: ai.model,
      baseUrl: ai.baseUrl,
      provider: ai.provider,
      messages: CORE.buildMergeMessages({ title, notes }),
      temperature: 0.2,
      signal,
      onDelta: (delta) => safePost(port, { type: 'delta', text: delta })
    });
    return;
  }

  // 详细模式 + 长字幕：保留每段 3～8 条笔记，按时间段分组，顶部单独给总览
  safePost(port, { type: 'stage', stage: 'chunking', total: chunks.length });
  let completed = 0;
  const sections = await mapLimit(chunks, 2, async (chunk, index) => {
    if (signal.aborted) throw new Error('已取消');
    const note = await completeChat({
      apiKey: ai.apiKey,
      model: ai.model,
      baseUrl: ai.baseUrl,
      provider: ai.provider,
      messages: CORE.buildDetailedChunkMessages({
        title,
        index: index + 1,
        total: chunks.length,
        text: chunk
      }),
      maxTokens: 1000,
      signal
    });
    completed += 1;
    safePost(port, { type: 'stage', stage: 'chunk-progress', completed, total: chunks.length });
    return {
      note: String(note || '').trim(),
      range: CORE.extractTimeRange(chunk)
    };
  });

  safePost(port, { type: 'stage', stage: 'overview' });
  let overview = '';
  try {
    overview = await completeChat({
      apiKey: ai.apiKey,
      model: ai.model,
      baseUrl: ai.baseUrl,
      provider: ai.provider,
      messages: CORE.buildDetailedOverviewMessages({
        title,
        notes: sections.map((section) => section.note || '（本段无有效内容）')
      }),
      maxTokens: 900,
      signal
    });
  } catch (err) {
    if (signal.aborted) throw err;
    overview = '### 总览\n- 分段笔记已生成，详见下方时间轴。';
  }

  const parts = [String(overview || '').trim(), '### 分段时间轴'];
  sections.forEach((section, index) => {
    const label = section.range
      ? '[' + section.range.startLabel + '–' + section.range.endLabel + ']'
      : '[第 ' + (index + 1) + ' 段]';
    parts.push('', '#### ' + label, '', section.note || '- （本段无有效内容）');
  });
  safePost(port, { type: 'delta', text: parts.join('\n') });
}

async function runQa(port, payload, settings, signal) {
  const question = String(payload.question || '').trim();
  if (!question) throw new Error('问题不能为空。');
  const text = String(payload.text || '');
  const ai = CORE.resolveProviderSettings(settings);

  let corpus = '';
  if (text) {
    if (text.length <= QA_CORPUS_LIMIT) {
      corpus = text;
    } else {
      const chunks = CORE.splitIntoChunks(text, QA_CHUNK_SIZE);
      corpus = CORE.selectRelevantChunks(chunks, question, QA_CORPUS_LIMIT);
    }
  }

  safePost(port, { type: 'stage', stage: 'answering' });
  await streamChat({
    apiKey: ai.apiKey,
    model: ai.model,
    baseUrl: ai.baseUrl,
    provider: ai.provider,
    messages: CORE.buildQaMessages({
      title: payload.title || '未命名视频',
      summary: payload.summary || '',
      corpus,
      history: payload.history || [],
      question
    }),
    temperature: 0.3,
    signal,
    onDelta: (delta) => safePost(port, { type: 'delta', text: delta })
  });
}

async function runExpand(port, payload, settings, signal) {
  const question = String(payload.question || '').trim();
  if (!question) throw new Error('问题不能为空。');
  const windowText = String(payload.windowText || '').slice(0, 16000);
  const ai = CORE.resolveProviderSettings(settings);

  safePost(port, { type: 'stage', stage: 'answering' });
  await streamChat({
    apiKey: ai.apiKey,
    model: ai.model,
    baseUrl: ai.baseUrl,
    provider: ai.provider,
    messages: CORE.buildExpandMessages({
      title: payload.title || '未命名视频',
      summary: String(payload.summary || '').slice(0, 8000),
      windowText,
      rangeLabel: payload.rangeLabel || '',
      history: payload.history || [],
      question
    }),
    temperature: 0.3,
    maxTokens: 1400,
    signal,
    onDelta: (delta) => safePost(port, { type: 'delta', text: delta })
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'vsa-ai') return;

  const controller = new AbortController();
  let started = false;

  port.onDisconnect.addListener(() => {
    controller.abort();
  });

  port.onMessage.addListener(async (message) => {
    if (!message || message.type !== 'start' || started) return;
    started = true;

    // 长视频分段总结耗时较久，定时触发扩展 API 防止 Service Worker 休眠
    const keepAlive = setInterval(() => {
      try { chrome.runtime.getPlatformInfo(function () {}); } catch (e) { /* ignore */ }
    }, 20000);

    try {
      const settings = await getSettings();
      const ai = CORE.resolveProviderSettings(settings);
      if (!ai.apiKey) {
        safePost(port, {
          type: 'error',
          code: 'NO_KEY',
          message: `还没有配置${ai.label} API Key，请打开扩展设置填写。`
        });
        return;
      }
      if (message.kind === 'summary') {
        await runSummary(port, message.payload || {}, settings, controller.signal);
      } else if (message.kind === 'qa') {
        await runQa(port, message.payload || {}, settings, controller.signal);
      } else if (message.kind === 'expand') {
        await runExpand(port, message.payload || {}, settings, controller.signal);
      } else {
        throw new Error('未知的 AI 请求类型');
      }
      safePost(port, { type: 'done' });
    } catch (err) {
      if (controller.signal.aborted) return;
      safePost(port, {
        type: 'error',
        code: (err && err.code) || 'ERROR',
        message: (err && err.message) || '请求失败，请稍后重试。'
      });
    } finally {
      clearInterval(keepAlive);
    }
  });
});
