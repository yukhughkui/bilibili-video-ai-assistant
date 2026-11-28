/**
 * 本地 Whisper 转写适配层。
 *
 * 约定（与 whisper-service/server.py 一致）：
 *   GET  {serviceUrl}/health          -> { ok, model, device, model_path, temp_dir }
 *   POST {serviceUrl}/jobs            -> { job_id }   请求体 { audio_url, referer, title }
 *   GET  {serviceUrl}/jobs/{job_id}   -> { status, stage, progress, text, error, duration, elapsed }
 *   POST {serviceUrl}/shutdown        -> { ok }       仅本机/扩展来源，任务中返回 BUSY
 *
 * 转写产生的音频与中间文件全部在本地服务侧完成并在任务结束后立即删除；
 * 扩展只接收最终文本，且只保存在当前页面内存里，不写入磁盘。
 */

export const DEFAULT_SERVICE_URL = 'http://127.0.0.1:8765';

function normalizeServiceUrl(settings) {
  const raw = settings && settings.transcription && settings.transcription.serviceUrl;
  return String(raw || DEFAULT_SERVICE_URL).replace(/\/+$/, '');
}

async function readJson(response) {
  try {
    return await response.json();
  } catch (e) {
    return null;
  }
}

function networkError(serviceUrl, err) {
  if (err && err.name === 'TimeoutError') {
    const error = new Error('本地 Whisper 服务响应超时，请查看服务窗口是否正常。');
    error.code = 'SERVICE_TIMEOUT';
    return error;
  }
  const error = new Error(`无法连接本地 Whisper 服务（${serviceUrl}），请先启动它（设置页有启动命令）。`);
  error.code = 'SERVICE_DOWN';
  return error;
}

export async function checkService(settings) {
  const serviceUrl = normalizeServiceUrl(settings);
  let response;
  try {
    response = await fetch(`${serviceUrl}/health`, {
      signal: AbortSignal.timeout(5000)
    });
  } catch (err) {
    throw networkError(serviceUrl, err);
  }
  const data = await readJson(response);
  if (!response.ok || !data || data.ok !== true) {
    const error = new Error('本地 Whisper 服务返回异常，请查看服务日志。');
    error.code = 'SERVICE_BAD';
    throw error;
  }
  return data;
}

export async function startTranscription(settings, payload) {
  const serviceUrl = normalizeServiceUrl(settings);
  let response;
  try {
    response = await fetch(`${serviceUrl}/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        audio_url: payload.audioUrl || '',
        page_url: payload.pageUrl || '',
        site: payload.site || '',
        referer: payload.referer || '',
        title: payload.title || ''
      }),
      signal: AbortSignal.timeout(15000)
    });
  } catch (err) {
    throw networkError(serviceUrl, err);
  }
  const data = await readJson(response);
  if (!response.ok || !data || !data.job_id) {
    const message = (data && data.error) || `转写任务创建失败（HTTP ${response.status}）`;
    const error = new Error(message);
    error.code = 'JOB_START_FAILED';
    throw error;
  }
  return data.job_id;
}

export async function getServiceConfig(settings) {
  const serviceUrl = normalizeServiceUrl(settings);
  let response;
  try {
    response = await fetch(`${serviceUrl}/config`, { signal: AbortSignal.timeout(5000) });
  } catch (err) {
    throw networkError(serviceUrl, err);
  }
  const data = await readJson(response);
  if (!response.ok || !data || !data.config) {
    const error = new Error('读取本地服务配置失败，请确认服务已更新并重启。');
    error.code = 'SERVICE_BAD';
    throw error;
  }
  return data.config;
}

export async function setServiceConfig(settings, patch) {
  const serviceUrl = normalizeServiceUrl(settings);
  let response;
  try {
    response = await fetch(`${serviceUrl}/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch || {}),
      signal: AbortSignal.timeout(8000)
    });
  } catch (err) {
    throw networkError(serviceUrl, err);
  }
  const data = await readJson(response);
  if (!response.ok || !data || !data.config) {
    const error = new Error((data && data.error) || '保存本地服务配置失败');
    error.code = 'SERVICE_BAD';
    throw error;
  }
  return data.config;
}

export async function stopService(settings) {
  const serviceUrl = normalizeServiceUrl(settings);
  let response;
  try {
    response = await fetch(`${serviceUrl}/shutdown`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(8000)
    });
  } catch (err) {
    throw networkError(serviceUrl, err);
  }
  const data = await readJson(response);
  if (!response.ok || !data || data.ok !== true) {
    const error = new Error((data && data.error) || `停止本地服务失败（HTTP ${response.status}）`);
    error.code = (data && data.code) || 'STOP_FAILED';
    throw error;
  }
  return data;
}

export async function getServiceStats(settings) {
  const serviceUrl = normalizeServiceUrl(settings);
  let response;
  try {
    response = await fetch(`${serviceUrl}/stats`, { signal: AbortSignal.timeout(5000) });
  } catch (err) {
    throw networkError(serviceUrl, err);
  }
  const data = await readJson(response);
  if (!response.ok || !data || data.ok !== true) {
    const error = new Error('读取耗时统计失败，请确认服务已更新并重启。');
    error.code = 'SERVICE_BAD';
    throw error;
  }
  return data;
}

export async function pollTranscription(settings, jobId) {
  const serviceUrl = normalizeServiceUrl(settings);
  let response;
  try {
    response = await fetch(`${serviceUrl}/jobs/${encodeURIComponent(jobId)}`, {
      signal: AbortSignal.timeout(10000)
    });
  } catch (err) {
    throw networkError(serviceUrl, err);
  }
  const data = await readJson(response);
  if (!response.ok || !data) {
    const error = new Error(`读取转写进度失败（HTTP ${response.status}）`);
    error.code = 'JOB_POLL_FAILED';
    throw error;
  }
  return data;
}
