/* 设置页逻辑 */
(function () {
  'use strict';

  const els = {
    provider: document.getElementById('provider'),
    deepseekFields: document.getElementById('deepseek-fields'),
    customFields: document.getElementById('custom-fields'),
    customBaseUrl: document.getElementById('custom-base-url'),
    customApiKey: document.getElementById('custom-api-key'),
    toggleCustomKey: document.getElementById('toggle-custom-key'),
    customModel: document.getElementById('custom-model'),
    apiKey: document.getElementById('api-key'),
    toggleKey: document.getElementById('toggle-key'),
    model: document.getElementById('model'),
    detailedMode: document.getElementById('detailed-mode'),
    save: document.getElementById('save'),
    test: document.getElementById('test'),
    saveStatus: document.getElementById('save-status'),
    serviceUrl: document.getElementById('service-url'),
    checkService: document.getElementById('check-service'),
    serviceStatus: document.getElementById('service-status'),
    serviceInfo: document.getElementById('service-info'),
    launchService: document.getElementById('launch-service'),
    launchStatus: document.getElementById('launch-status'),
    stopService: document.getElementById('stop-service'),
    stopStatus: document.getElementById('stop-status'),
    speedMode: document.getElementById('speed-mode'),
    batchSize: document.getElementById('batch-size'),
    keepAlive: document.getElementById('keep-alive'),
    idleExit: document.getElementById('idle-exit'),
    saveServiceConfig: document.getElementById('save-service-config'),
    configStatus: document.getElementById('config-status'),
    loadStats: document.getElementById('load-stats'),
    statsStatus: document.getElementById('stats-status'),
    statsBox: document.getElementById('stats-box'),
    storageSize: document.getElementById('storage-size'),
    summaryList: document.getElementById('summary-list'),
    clearSummaries: document.getElementById('clear-summaries')
  };

  let serviceRunning = false;
  const DEFAULT_CUSTOM_BASE = 'https://api.apiget.store/v1';

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function setServiceRunning(running, hint) {
    serviceRunning = Boolean(running);
    els.stopService.disabled = !serviceRunning;
    els.stopService.title = serviceRunning
      ? '停止本地 Whisper 服务（任务进行中会拒绝）'
      : '先检测或启动本地服务，确认运行后可停止';
    if (hint) setStatus(els.stopStatus, hint, serviceRunning ? '' : 'err');
  }

  function sendMessage(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(response);
      });
    });
  }

  function setStatus(element, text, kind) {
    element.textContent = text || '';
    element.className = 'status' + (kind ? ' ' + kind : '');
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1024 / 1024).toFixed(2) + ' MB';
  }

  function formatDate(timestamp) {
    if (!timestamp) return '';
    const date = new Date(timestamp);
    const pad = (n) => String(n).padStart(2, '0');
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
      ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  function originPattern(baseUrl) {
    try {
      const url = new URL(String(baseUrl || '').trim());
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
      return url.origin + '/*';
    } catch (e) {
      return '';
    }
  }

  function requestOriginPermission(pattern) {
    return new Promise((resolve) => {
      try {
        chrome.permissions.request({ origins: [pattern] }, (granted) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message || '无法请求域名权限' });
            return;
          }
          resolve(granted ? { ok: true } : { ok: false, error: '未授权该域名，无法请求自定义服务。' });
        });
      } catch (e) {
        resolve({ ok: false, error: (e && e.message) || '无法请求域名权限' });
      }
    });
  }

  function ensureOriginPermission(baseUrl) {
    const pattern = originPattern(baseUrl);
    if (!pattern) return Promise.resolve({ ok: false, error: 'Base URL 需为 http(s) 地址。' });
    return requestOriginPermission(pattern);
  }

  function updateProviderUI() {
    const isCustom = els.provider.value === 'custom';
    // 只显示当前提供方需要的字段，切换时保留另一组已填的值
    els.deepseekFields.hidden = isCustom;
    els.customFields.hidden = !isCustom;
  }

  function validateCustom(settings) {
    if (!originPattern(settings.customBaseUrl)) {
      return 'Base URL 需为 http(s) 地址，例如 ' + DEFAULT_CUSTOM_BASE + '。';
    }
    if (!settings.customApiKey) return '请填写自定义服务的 API Key。';
    if (!settings.customModel) return '请填写自定义服务的模型名。';
    return '';
  }

  function currentSettings() {
    return {
      provider: els.provider.value === 'custom' ? 'custom' : 'deepseek',
      deepseekApiKey: els.apiKey.value.trim(),
      model: els.model.value.trim() || 'deepseek-flash',
      customBaseUrl: els.customBaseUrl.value.trim() || DEFAULT_CUSTOM_BASE,
      customApiKey: els.customApiKey.value.trim(),
      customModel: els.customModel.value.trim(),
      detailedMode: Boolean(els.detailedMode.checked),
      transcription: {
        serviceUrl: els.serviceUrl.value.trim() || 'http://127.0.0.1:8765'
      }
    };
  }

  async function loadSettings() {
    const result = await sendMessage({ type: 'GET_SETTINGS' });
    if (!result || !result.ok) {
      setStatus(els.saveStatus, '读取设置失败，请刷新页面重试。', 'err');
      return;
    }
    const settings = result.settings || {};
    els.provider.value = settings.provider === 'custom' ? 'custom' : 'deepseek';
    els.apiKey.value = settings.deepseekApiKey || '';
    els.model.value = settings.model || 'deepseek-flash';
    els.customBaseUrl.value = settings.customBaseUrl || DEFAULT_CUSTOM_BASE;
    els.customApiKey.value = settings.customApiKey || '';
    els.customModel.value = settings.customModel || '';
    els.detailedMode.checked = settings.detailedMode === true;
    els.serviceUrl.value = (settings.transcription && settings.transcription.serviceUrl) || 'http://127.0.0.1:8765';
    updateProviderUI();
  }

  async function saveSettings() {
    const settings = currentSettings();
    let serviceUrl;
    try {
      serviceUrl = new URL(settings.transcription.serviceUrl);
    } catch (e) {
      serviceUrl = null;
    }
    if (!serviceUrl || serviceUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(serviceUrl.hostname)) {
      setStatus(els.saveStatus, '本地服务地址需为 http://127.0.0.1:端口 或 http://localhost:端口。', 'err');
      return;
    }
    if (settings.provider === 'custom') {
      const invalid = validateCustom(settings);
      if (invalid) {
        setStatus(els.saveStatus, invalid, 'err');
        return;
      }
      const permission = await ensureOriginPermission(settings.customBaseUrl);
      if (!permission.ok) {
        setStatus(els.saveStatus, permission.error, 'err');
        return;
      }
    }

    els.save.disabled = true;
    setStatus(els.saveStatus, '保存中…');
    const result = await sendMessage({ type: 'SAVE_SETTINGS', patch: settings });
    els.save.disabled = false;
    if (result && result.ok) {
      setStatus(els.saveStatus, '已保存', 'ok');
      setTimeout(() => {
        if (els.saveStatus.classList.contains('ok')) setStatus(els.saveStatus, '');
      }, 2500);
    } else {
      setStatus(els.saveStatus, (result && result.error) || '保存失败', 'err');
    }
  }

  els.provider.addEventListener('change', updateProviderUI);

  els.toggleKey.addEventListener('click', () => {
    const showing = els.apiKey.type === 'text';
    els.apiKey.type = showing ? 'password' : 'text';
    els.toggleKey.textContent = showing ? '显示' : '隐藏';
  });

  els.toggleCustomKey.addEventListener('click', () => {
    const showing = els.customApiKey.type === 'text';
    els.customApiKey.type = showing ? 'password' : 'text';
    els.toggleCustomKey.textContent = showing ? '显示' : '隐藏';
  });

  els.save.addEventListener('click', saveSettings);

  els.test.addEventListener('click', async () => {
    const settings = currentSettings();
    const isCustom = settings.provider === 'custom';
    if (isCustom) {
      const invalid = validateCustom(settings);
      if (invalid) {
        setStatus(els.saveStatus, invalid, 'err');
        return;
      }
      const permission = await ensureOriginPermission(settings.customBaseUrl);
      if (!permission.ok) {
        setStatus(els.saveStatus, permission.error, 'err');
        return;
      }
    } else if (!settings.deepseekApiKey) {
      setStatus(els.saveStatus, '先填写 DeepSeek API Key 再测试。', 'err');
      return;
    }
    els.test.disabled = true;
    setStatus(els.saveStatus, '正在连接' + (isCustom ? '自定义模型服务' : 'DeepSeek') + '…');
    const result = await sendMessage({
      type: 'TEST_DEEPSEEK',
      provider: settings.provider,
      apiKey: isCustom ? settings.customApiKey : settings.deepseekApiKey,
      model: isCustom ? settings.customModel : settings.model,
      baseUrl: isCustom ? settings.customBaseUrl : ''
    });
    els.test.disabled = false;
    if (result && result.ok) {
      setStatus(els.saveStatus, '连接正常：' + (result.reply || 'OK'), 'ok');
    } else {
      setStatus(els.saveStatus, (result && result.error) || '连接失败', 'err');
    }
  });

  function applyConfigToForm(config) {
    if (!config) return;
    els.speedMode.checked = Boolean(config.speed_mode);
    els.batchSize.value = config.batch_size;
    els.keepAlive.value = config.keep_alive_minutes;
    els.idleExit.value = config.idle_exit_minutes;
  }

  async function loadServiceConfig(silent) {
    const result = await sendMessage({ type: 'WHISPER_CONFIG_GET' });
    if (!result || !result.ok || !result.config) {
      if (!silent) {
        setStatus(els.configStatus, (result && result.error) || '无法连接本地服务', 'err');
      }
      return null;
    }
    applyConfigToForm(result.config);
    if (!silent) setStatus(els.configStatus, '已读取服务当前配置', 'ok');
    return result.config;
  }

  els.saveServiceConfig.addEventListener('click', async () => {
    const batch = parseInt(els.batchSize.value, 10);
    const keep = parseFloat(els.keepAlive.value);
    const idleExit = parseInt(els.idleExit.value, 10);
    if (!Number.isFinite(batch) || batch < 1 || batch > 16) {
      setStatus(els.configStatus, '批大小需为 1～16 的整数。', 'err');
      return;
    }
    if (!Number.isFinite(keep) || keep < 0 || keep > 1440) {
      setStatus(els.configStatus, '保活时间需为 0～1440 分钟。', 'err');
      return;
    }
    if (!Number.isFinite(idleExit) || idleExit < 0 || idleExit > 1440) {
      setStatus(els.configStatus, '自动退出时间需为 0～1440 的整数分钟。', 'err');
      return;
    }
    els.saveServiceConfig.disabled = true;
    setStatus(els.configStatus, '保存中…');
    const result = await sendMessage({
      type: 'WHISPER_CONFIG_SET',
      patch: {
        speed_mode: els.speedMode.checked,
        batch_size: batch,
        keep_alive_minutes: keep,
        idle_exit_minutes: idleExit
      }
    });
    els.saveServiceConfig.disabled = false;
    if (result && result.ok && result.config) {
      applyConfigToForm(result.config);
      setStatus(els.configStatus, '已保存，下一次转写立即生效', 'ok');
      setTimeout(() => {
        if (els.configStatus.classList.contains('ok')) setStatus(els.configStatus, '');
      }, 3000);
    } else {
      setStatus(els.configStatus, (result && result.error) || '保存失败，请确认本地服务已启动', 'err');
    }
  });

  function fmtSeconds(value) {
    if (value === null || value === undefined || value === '') return '—';
    return Number(value).toFixed(1) + 's';
  }

  function fmtDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return m + ':' + String(s).padStart(2, '0');
  }

  function renderStats(stats) {
    els.statsBox.hidden = false;
    els.statsBox.innerHTML = '';

    const averages = stats.averages || {};
    const summary = document.createElement('p');
    summary.className = 'hint';
    const parts = [];
    ['speed', 'normal'].forEach((mode) => {
      const item = averages[mode];
      if (!item) return;
      parts.push(
        (mode === 'speed' ? '速度模式' : '普通模式') + '：' +
        item.runs + ' 次，平均转写 ' + fmtSeconds(item.transcribe) +
        '，总 ' + fmtSeconds(item.total) +
        '，实时倍率 ' + (item.realtime_factor ? item.realtime_factor + 'x' : '—')
      );
    });
    summary.textContent = parts.length ? parts.join('；') : '还没有已完成的转写记录。';
    els.statsBox.appendChild(summary);

    const recent = (stats.recent || []).slice(0, 10);
    if (!recent.length) return;

    const table = document.createElement('table');
    table.className = 'stats-table';
    const head = document.createElement('thead');
    const headRow = document.createElement('tr');
    ['时间', '标题', '音频', '下载/解码', '模型加载', '转写', '总耗时', '模式'].forEach((label) => {
      const th = document.createElement('th');
      th.textContent = label;
      headRow.appendChild(th);
    });
    head.appendChild(headRow);
    table.appendChild(head);

    const body = document.createElement('tbody');
    recent.forEach((entry) => {
      const t = entry.timings || {};
      const tr = document.createElement('tr');
      const mode = entry.speed_mode
        ? '速度 batch=' + entry.batch_size + ' beam=' + entry.beam_size
        : '普通 beam=' + entry.beam_size;
      const cells = [
        (entry.time || '').slice(5),
        entry.title || '未命名',
        fmtDuration(entry.duration),
        fmtSeconds(t.download_decode),
        fmtSeconds(t.model_load),
        fmtSeconds(t.transcribe),
        fmtSeconds(t.total),
        mode + (entry.fallback ? '（' + entry.fallback + '）' : '')
      ];
      cells.forEach((value) => {
        const td = document.createElement('td');
        td.textContent = value;
        tr.appendChild(td);
      });
      if (entry.status !== 'done') tr.className = 'failed';
      body.appendChild(tr);
    });
    table.appendChild(body);
    els.statsBox.appendChild(table);
  }

  els.launchService.addEventListener('click', async () => {
    els.launchService.disabled = true;
    setStatus(els.launchStatus, '正在启动本地服务…');
    const result = await sendMessage({ type: 'WHISPER_LAUNCH' });
    els.launchService.disabled = false;
    if (result && result.ok) {
      setStatus(els.launchStatus, result.already ? '服务已在运行' : '服务已启动', 'ok');
      const health = await sendMessage({ type: 'WHISPER_HEALTH' });
      if (health && health.ok && health.health) {
        setServiceRunning(true, '服务运行中，可停止');
        setStatus(els.serviceStatus, '服务运行中', 'ok');
        renderServiceInfo(health.health);
        loadServiceConfig(true);
      }
      return;
    }
    if (result && result.code === 'NATIVE_HOST_MISSING') {
      setStatus(
        els.launchStatus,
        '未安装启动助手，请先双击运行：' +
          (result.installHint || '扩展目录\\whisper-service\\install-native-host.cmd') +
          '（也可手动启动服务）。',
        'err'
      );
      return;
    }
    setStatus(
      els.launchStatus,
      ((result && result.error) || '启动失败') +
        '。可手动双击扩展目录\\whisper-service\\启动语音转写.cmd。',
      'err'
    );
  });

  els.stopService.addEventListener('click', async () => {
    if (!serviceRunning) return;
    els.stopService.disabled = true;
    els.launchService.disabled = true;
    setStatus(els.stopStatus, '正在停止本地服务…');

    const result = await sendMessage({ type: 'WHISPER_STOP' });
    els.launchService.disabled = false;

    if (result && result.ok) {
      setServiceRunning(false, '已发送停止请求，正在确认…');
      for (let i = 0; i < 5; i += 1) {
        await sleep(350);
        const health = await sendMessage({ type: 'WHISPER_HEALTH' });
        if (!health || !health.ok) {
          els.serviceInfo.hidden = true;
          els.serviceInfo.innerHTML = '';
          setStatus(els.serviceStatus, '服务未运行');
          setServiceRunning(false, '服务已停止');
          return;
        }
      }
      setServiceRunning(true, '停止请求已发送，但服务仍在运行，请查看服务窗口');
      return;
    }

    if (result && result.code === 'BUSY') {
      setServiceRunning(true, (result && result.error) || '有转写任务正在进行，暂不能停止');
      return;
    }

    if (result && result.code === 'SERVICE_DOWN') {
      els.serviceInfo.hidden = true;
      els.serviceInfo.innerHTML = '';
      setStatus(els.serviceStatus, '服务未运行');
      setServiceRunning(false, '服务已停止或无法连接');
      return;
    }

    setServiceRunning(true, (result && result.error) || '停止失败，请查看服务窗口');
  });

  setStatus(els.stopStatus, '未检测服务状态');
  setServiceRunning(false);

  els.loadStats.addEventListener('click', async () => {
    els.loadStats.disabled = true;
    setStatus(els.statsStatus, '正在读取…');
    const result = await sendMessage({ type: 'WHISPER_STATS' });
    els.loadStats.disabled = false;
    if (result && result.ok && result.stats) {
      setStatus(els.statsStatus, '');
      renderStats(result.stats);
    } else {
      setStatus(els.statsStatus, (result && result.error) || '读取失败，请确认本地服务已启动', 'err');
    }
  });

  function renderServiceInfo(health) {
    els.serviceInfo.hidden = false;
    els.serviceInfo.innerHTML = '';

    const config = health.config || {};
    const rows = [
      ['版本', health.version || '—'],
      ['模型', health.model || '—'],
      ['设备', health.device || '—'],
      ['状态', health.loaded ? '已加载' : '未加载（首次转写会自动加载）'],
      ['速度模式', config.speed_mode
        ? '开启（batch ' + config.batch_size + '，beam ' + config.speed_beam_size + '）'
        : '关闭（beam ' + config.beam_size + '）'],
      ['模型保活', config.keep_alive_minutes ? config.keep_alive_minutes + ' 分钟' : '常驻不卸载'],
      ['自动退出', config.idle_exit_minutes ? config.idle_exit_minutes + ' 分钟无任务后退出' : '不自动退出'],
      ['模型位置', health.model_path || '—'],
      ['临时目录', (health.temp_dir || '—') + '（任务结束自动清理）']
    ];
    rows.forEach(([label, value]) => {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      els.serviceInfo.appendChild(dt);
      els.serviceInfo.appendChild(dd);
    });
  }

  async function detectService() {
    const result = await sendMessage({ type: 'WHISPER_HEALTH' });
    if (result && result.ok && result.health) {
      setStatus(els.serviceStatus, '服务运行中', 'ok');
      setServiceRunning(true, '服务运行中，可停止');
      renderServiceInfo(result.health);
      loadServiceConfig(true);
      return;
    }
    els.serviceInfo.hidden = true;
    els.serviceInfo.innerHTML = '';
    setStatus(els.serviceStatus, '服务未运行');
    setServiceRunning(false, '服务未运行');
  }

  els.checkService.addEventListener('click', async () => {
    els.checkService.disabled = true;
    els.serviceInfo.hidden = true;
    setStatus(els.serviceStatus, '正在检测本地服务…');
    // 先保存地址，避免检测用的地址和实际使用的不一致
    await saveSettings();
    const result = await sendMessage({
      type: 'WHISPER_HEALTH',
      serviceUrl: els.serviceUrl.value.trim()
    });
    els.checkService.disabled = false;
    if (result && result.ok && result.health) {
      setStatus(els.serviceStatus, '服务运行中', 'ok');
      setServiceRunning(true, '服务运行中，可停止');
      renderServiceInfo(result.health);
      loadServiceConfig(true);
      return;
    }
    const message = (result && result.error) || '无法连接本地服务';
    setStatus(els.serviceStatus, message, 'err');
    setServiceRunning(false, '服务未运行');
  });

  let expanded = {};

  async function togglePreview(record, item) {
    if (expanded[record.key]) {
      expanded[record.key].remove();
      expanded[record.key] = null;
      return;
    }
    const stored = await chrome.storage.local.get(record.key);
    const value = stored && stored[record.key];
    if (!value || !value.summary) return;
    const pre = document.createElement('pre');
    pre.className = 'summary-preview';
    pre.textContent = value.summary;
    item.appendChild(pre);
    expanded[record.key] = pre;
  }

  function summarySite(record) {
    // 旧记录可能没有 site 字段，key 前缀最可靠
    if (String(record.key || '').startsWith('vsa:summary:yt:')) return 'youtube';
    if (record.site === 'youtube') return 'youtube';
    return 'bilibili';
  }

  function createSummaryItem(record) {
    const item = document.createElement('div');
    item.className = 'summary-item';

    const head = document.createElement('div');
    head.className = 'summary-item-head';

    const title = document.createElement('div');
    title.className = 'summary-title';
    title.textContent = record.title || '未命名视频';
    title.title = record.title || '';

    const meta = document.createElement('div');
    meta.className = 'summary-meta';
    const site = summarySite(record) === 'youtube' ? 'YouTube' : 'B站';
    meta.textContent = (record.mode === 'detailed' ? '详细 · ' : '') +
      site + ' · ' + (record.videoId || record.bvid || '') + ' · ' +
      record.chars + ' 字 · ' + formatDate(record.createdAt);

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'icon-btn';
    toggle.textContent = '查看';
    toggle.addEventListener('click', () => togglePreview(record, item));

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'icon-btn';
    remove.textContent = '删除';
    remove.addEventListener('click', async () => {
      await chrome.storage.local.remove(record.key);
      refreshSummaries();
    });

    head.appendChild(title);
    head.appendChild(meta);
    head.appendChild(toggle);
    head.appendChild(remove);
    item.appendChild(head);
    return item;
  }

  function createSummaryGroup(title, records) {
    const group = document.createElement('section');
    group.className = 'summary-group';

    const head = document.createElement('div');
    head.className = 'summary-group-head';
    const label = document.createElement('span');
    label.className = 'summary-group-title';
    label.textContent = title;
    const count = document.createElement('span');
    count.className = 'summary-group-count';
    count.textContent = records.length + ' 条';
    head.appendChild(label);
    head.appendChild(count);
    group.appendChild(head);

    const list = document.createElement('div');
    list.className = 'summary-group-list';
    if (!records.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '还没有 ' + title + ' 总结。';
      list.appendChild(empty);
    } else {
      records.forEach((record) => list.appendChild(createSummaryItem(record)));
    }
    group.appendChild(list);
    return group;
  }

  async function refreshSummaries() {
    const result = await sendMessage({ type: 'LIST_SUMMARIES' });
    if (!result || !result.ok) {
      els.storageSize.textContent = '读取失败';
      return;
    }
    const records = result.records || [];
    els.storageSize.textContent = records.length
      ? records.length + ' 条 · ' + formatBytes(result.bytes)
      : '暂无';
    expanded = {};
    els.summaryList.innerHTML = '';

    const groups = { bilibili: [], youtube: [] };
    records.forEach((record) => {
      groups[summarySite(record)].push(record);
    });

    els.summaryList.appendChild(createSummaryGroup('B 站', groups.bilibili));
    els.summaryList.appendChild(createSummaryGroup('YouTube', groups.youtube));
  }

  els.clearSummaries.addEventListener('click', async () => {
    if (!confirm('确定清空所有本地保存的总结吗？此操作无法撤销。')) return;
    els.clearSummaries.disabled = true;
    const result = await sendMessage({ type: 'CLEAR_SUMMARIES' });
    els.clearSummaries.disabled = false;
    if (result && result.ok) {
      els.storageSize.textContent = '已清空';
      refreshSummaries();
    }
  });

  loadSettings().then(() => {
    refreshSummaries();
    detectService();
  });
  const versionEl = document.getElementById('ext-version');
  if (versionEl) {
    versionEl.textContent = '扩展版本 v' + chrome.runtime.getManifest().version + '（如果这里不是最新版本，请到 edge://extensions 重新加载扩展）';
  }
})();
