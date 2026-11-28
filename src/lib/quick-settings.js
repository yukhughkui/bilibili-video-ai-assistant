/**
 * 快速设置面板：工具栏 action popup 与视频页内浮层共用。
 * 只依赖 chrome.runtime 消息，不直接读写 storage，保证和后台设置合并逻辑一致。
 */
(function () {
  'use strict';

  const CSS = `
    .qs-root, .qs-root * { box-sizing: border-box; }
    .qs-root {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 13px; line-height: 1.6; color: #e9edf2;
      --qs-bg: #15171c; --qs-line: rgba(255,255,255,.08);
      --qs-muted: #858f9f; --qs-blue: #2f6bff;
    }
    .qs-overlay {
      position: fixed; inset: 0; z-index: 2147483002;
      display: flex; align-items: center; justify-content: center;
      padding: 16px; background: rgba(8, 10, 14, .72);
    }
    .qs-popup .qs-overlay {
      position: static; display: block; padding: 0;
      background: #101216;
    }
    .qs-card {
      width: 360px; max-width: 100%; max-height: calc(100vh - 32px);
      display: flex; flex-direction: column; overflow: hidden;
      background: var(--qs-bg); border: 1px solid var(--qs-line);
      border-radius: 16px; box-shadow: 0 24px 64px rgba(0, 0, 0, .55);
    }
    .qs-popup .qs-card {
      width: 100%; max-height: 600px; border: 0; border-radius: 0;
      box-shadow: none;
    }
    .qs-head {
      display: flex; align-items: center; gap: 9px; padding: 10px 14px;
      border-bottom: 1px solid rgba(255,255,255,.07);
      background: linear-gradient(180deg, rgba(47,107,255,.10), transparent);
    }
    .qs-logo {
      width: 30px; height: 30px; flex: 0 0 auto; border-radius: 9px;
      display: flex; align-items: center; justify-content: center;
      background: linear-gradient(135deg, #00a1d6, #2f6bff);
      color: #fff; font-size: 12px; font-weight: 700;
    }
    .qs-brand { flex: 1; min-width: 0; display: flex; flex-direction: column; }
    .qs-brand strong { font-size: 13px; font-weight: 600; letter-spacing: .2px; }
    .qs-brand span { font-size: 10.5px; color: #7f8898; }
    .qs-close {
      flex: 0 0 auto; padding: 4px 9px; border: 1px solid rgba(255,255,255,.1);
      border-radius: 7px; background: transparent; color: #aeb7c6;
      font-family: inherit; font-size: 11.5px; cursor: pointer;
    }
    .qs-close:hover { color: #fff; border-color: rgba(255,255,255,.28); }
    .qs-body { overflow-y: auto; padding: 10px 14px 10px; }
    .qs-body::-webkit-scrollbar { width: 6px; }
    .qs-body::-webkit-scrollbar-thumb { background: rgba(255,255,255,.14); border-radius: 3px; }
    .qs-block + .qs-block {
      margin-top: 9px; padding-top: 10px; border-top: 1px solid rgba(255,255,255,.07);
    }
    .qs-block-head { display: flex; align-items: flex-start; gap: 8px; }
    .qs-block-title { flex: 1; min-width: 0; }
    .qs-title { font-size: 12.5px; font-weight: 600; color: #eef2f7; }
    .qs-sub { margin-top: 1px; font-size: 10.5px; color: #7f8898; }
    .qs-pill {
      flex: 0 0 auto; padding: 1px 8px; border-radius: 999px;
      border: 1px solid rgba(52,199,123,.28); background: rgba(52,199,123,.12);
      color: #8fe3b2; font-size: 10.5px; white-space: nowrap;
    }
    .qs-pill.paused {
      border-color: rgba(255,255,255,.14); background: rgba(255,255,255,.06);
      color: #9aa4b3;
    }
    .qs-note { margin: 7px 0 0; font-size: 10.5px; line-height: 1.55; color: #707a89; }
    .qs-row { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; margin-top: 7px; }
    .qs-field { display: block; margin-top: 8px; }
    .qs-field > span { display: block; margin-bottom: 4px; font-size: 11.5px; color: #c7d0de; }
    .qs-inline { display: flex; gap: 6px; }
    .qs-inline input { flex: 1; min-width: 0; }
    .qs-input {
      width: 100%; padding: 7px 9px; border-radius: 8px;
      border: 1px solid rgba(255,255,255,.1); background: #0f1116;
      color: #e9edf2; font-family: inherit; font-size: 12.5px; outline: none;
    }
    .qs-input:focus { border-color: rgba(47,107,255,.65); }
    .qs-input::placeholder { color: #66707f; }
    .qs-check {
      display: flex; align-items: center; gap: 6px; margin-top: 10px;
      font-size: 11.5px; color: #aeb7c6; cursor: pointer; user-select: none;
    }
    .qs-check input { width: 14px; height: 14px; margin: 0; accent-color: var(--qs-blue); cursor: pointer; }
    .qs-btn {
      border: 1px solid rgba(255,255,255,.12); background: rgba(255,255,255,.06);
      color: #dfe6f0; border-radius: 8px; padding: 5px 10px;
      font-family: inherit; font-size: 11.5px; line-height: 1.4;
      cursor: pointer; transition: all .15s ease;
    }
    .qs-btn:hover:not(:disabled) { border-color: rgba(255,255,255,.3); }
    .qs-btn:disabled { opacity: .45; cursor: not-allowed; }
    .qs-btn.primary {
      border-color: transparent; color: #fff; font-weight: 600;
      background: linear-gradient(135deg, #00a1d6, #2f6bff);
    }
    .qs-btn.primary:hover:not(:disabled) { filter: brightness(1.08); }
    .qs-btn.danger {
      color: #ffabab; border-color: rgba(255,107,107,.32);
      background: rgba(255,107,107,.08);
    }
    .qs-btn.advanced {
      width: 100%; margin-top: 10px; padding: 6px 10px;
      color: #9cbcff; border-color: rgba(47,107,255,.28);
      background: rgba(47,107,255,.08);
    }
    .qs-status { font-size: 11px; color: var(--qs-muted); }
    .qs-status.ok { color: #7fe0a8; }
    .qs-status.err { color: #ff9b9b; }
    .qs-dot {
      width: 7px; height: 7px; flex: 0 0 auto; border-radius: 50%;
      background: #6d7787; box-shadow: 0 0 0 3px rgba(109,119,135,.12);
    }
    .qs-dot.ok { background: #34c77b; box-shadow: 0 0 0 3px rgba(52,199,123,.14); }
    .qs-dot.err { background: #ff6b6b; box-shadow: 0 0 0 3px rgba(255,107,107,.12); }
    .qs-dot.pending { background: #6fa8ff; box-shadow: 0 0 0 3px rgba(111,168,255,.14); }
    .qs-svc-line { display: flex; align-items: center; gap: 7px; flex: 1; min-width: 120px; }
    .qs-foot {
      margin-top: 8px; padding-top: 7px; border-top: 1px solid rgba(255,255,255,.06);
      font-size: 10px; line-height: 1.55; color: #626c7b; text-align: center;
    }
    .qs-root[hidden], .qs-root [hidden] { display: none !important; }
  `;

  function sendMessage(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message || '扩展通信失败' });
            return;
          }
          resolve(response || { ok: false, error: '没有收到后台响应' });
        });
      } catch (e) {
        resolve({ ok: false, error: (e && e.message) || '扩展通信失败' });
      }
    });
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function normalizeSettings(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    return {
      deepseekApiKey: typeof source.deepseekApiKey === 'string' ? source.deepseekApiKey : '',
      model: typeof source.model === 'string' && source.model.trim() ? source.model.trim() : 'deepseek-flash',
      detailedMode: source.detailedMode === true,
      paused: source.paused === true
    };
  }

  function mount(root, options) {
    if (!root || !root.appendChild) throw new Error('快速设置缺少挂载节点');
    const opts = options || {};
    const mode = opts.mode === 'overlay' ? 'overlay' : 'popup';

    const wrap = document.createElement('div');
    wrap.className = 'qs-root qs-' + mode;
    wrap.innerHTML = `
      <style>${CSS}</style>
      <div class="qs-overlay">
        <div class="qs-card" role="dialog" aria-modal="${mode === 'overlay' ? 'true' : 'false'}" aria-label="视频 AI 助手快速设置">
          <div class="qs-head">
            <span class="qs-logo">AI</span>
            <div class="qs-brand">
              <strong>视频 AI 助手</strong>
              <span>快速设置 · 不改动当前页面</span>
            </div>
            <button type="button" class="qs-close" id="qs-close">关闭</button>
          </div>
          <div class="qs-body">
            <section class="qs-block">
              <div class="qs-block-head">
                <div class="qs-block-title">
                  <div class="qs-title">扩展状态</div>
                  <div class="qs-sub" id="qs-pause-desc">隐藏所有页面入口与面板，数据保留</div>
                </div>
                <span class="qs-pill" id="qs-pause-state">运行中</span>
              </div>
              <div class="qs-row">
                <button type="button" class="qs-btn" id="qs-pause">暂停扩展</button>
                <span class="qs-status" id="qs-pause-status"></span>
              </div>
              <p class="qs-note">浏览器不允许扩展自我禁用，所以这里是暂停：暂停后视频页的 AI 悬浮入口和面板全部隐藏，总结、设置等数据都会保留；点浏览器工具栏的 AI 图标可随时恢复。</p>
            </section>

            <section class="qs-block">
              <div class="qs-title">DeepSeek</div>
              <label class="qs-field">
                <span>API Key</span>
                <div class="qs-inline">
                  <input class="qs-input" id="qs-key" type="password" placeholder="sk-..." autocomplete="off" spellcheck="false">
                  <button type="button" class="qs-btn" id="qs-toggle-key">显示</button>
                </div>
              </label>
              <label class="qs-field">
                <span>模型</span>
                <input class="qs-input" id="qs-model" type="text" placeholder="deepseek-flash" autocomplete="off" spellcheck="false">
              </label>
              <label class="qs-check">
                <input type="checkbox" id="qs-detailed">
                <span>详细模式（更长的分段笔记）</span>
              </label>
              <div class="qs-row">
                <button type="button" class="qs-btn primary" id="qs-save">保存</button>
                <span class="qs-status" id="qs-save-status"></span>
              </div>
            </section>

            <section class="qs-block">
              <div class="qs-block-head">
                <div class="qs-block-title">
                  <div class="qs-title">本地转写</div>
                  <div class="qs-sub">Whisper 只在本机运行，音频不离开电脑</div>
                </div>
                <span class="qs-dot" id="qs-svc-dot"></span>
              </div>
              <div class="qs-row">
                <div class="qs-svc-line">
                  <span class="qs-status" id="qs-svc-status">检测中…</span>
                </div>
                <button type="button" class="qs-btn" id="qs-svc-refresh">刷新</button>
                <button type="button" class="qs-btn danger" id="qs-svc-stop" disabled title="先确认本地服务运行中">停止本地转写</button>
              </div>
            </section>

            <button type="button" class="qs-btn advanced" id="qs-advanced">打开完整设置 →</button>
            <div class="qs-foot">设置只保存在本机浏览器；暂停不会删除任何总结或配置。</div>
          </div>
        </div>
      </div>
    `;
    root.appendChild(wrap);

    const q = (selector) => wrap.querySelector(selector);
    const closeBtn = q('#qs-close');
    const pauseState = q('#qs-pause-state');
    const pauseDesc = q('#qs-pause-desc');
    const pauseBtn = q('#qs-pause');
    const pauseStatus = q('#qs-pause-status');
    const keyInput = q('#qs-key');
    const toggleKey = q('#qs-toggle-key');
    const modelInput = q('#qs-model');
    const detailedInput = q('#qs-detailed');
    const saveBtn = q('#qs-save');
    const saveStatus = q('#qs-save-status');
    const svcDot = q('#qs-svc-dot');
    const svcStatus = q('#qs-svc-status');
    const svcRefresh = q('#qs-svc-refresh');
    const svcStop = q('#qs-svc-stop');
    const advanced = q('#qs-advanced');
    const overlay = q('.qs-overlay');

    let settings = normalizeSettings(null);
    let settingsLoaded = false;
    let serviceRunning = false;
    let disposed = false;
    let visible = true;

    function setStatus(node, text, kind) {
      node.textContent = text || '';
      node.className = 'qs-status' + (kind ? ' ' + kind : '');
    }

    function updatePauseUI(paused) {
      pauseState.textContent = paused ? '已暂停' : '运行中';
      pauseState.classList.toggle('paused', paused);
      pauseDesc.textContent = paused
        ? '页面入口已隐藏，数据仍然保留'
        : '隐藏所有页面入口与面板，数据保留';
      pauseBtn.textContent = paused ? '恢复扩展' : '暂停扩展';
      pauseBtn.classList.toggle('primary', paused);
    }

    function setServiceState(kind, text) {
      svcDot.className = 'qs-dot' + (kind ? ' ' + kind : '');
      svcStatus.textContent = text;
      svcStatus.className = 'qs-status' + (kind === 'ok' ? ' ok' : kind === 'err' ? ' err' : '');
    }

    function setVisible(next) {
      visible = Boolean(next);
      wrap.hidden = !visible;
      if (visible) {
        loadSettings();
        refreshHealth();
      }
    }

    function close() {
      setVisible(false);
      if (typeof opts.onClose === 'function') opts.onClose();
      if (mode === 'popup') {
        try { window.close(); } catch (e) { /* ignore */ }
      }
    }

    async function loadSettings() {
      const result = await sendMessage({ type: 'GET_SETTINGS' });
      if (disposed || !visible) return;
      if (!result || !result.ok || !result.settings) {
        setStatus(saveStatus, (result && result.error) || '读取设置失败', 'err');
        return;
      }
      settings = normalizeSettings(result.settings);
      settingsLoaded = true;
      keyInput.value = settings.deepseekApiKey;
      modelInput.value = settings.model;
      detailedInput.checked = settings.detailedMode;
      updatePauseUI(settings.paused);
    }

    async function saveSettings() {
      if (!settingsLoaded) {
        setStatus(saveStatus, '设置还在读取，请稍后再试', 'err');
        return;
      }
      const patch = {
        deepseekApiKey: keyInput.value.trim(),
        model: modelInput.value.trim() || 'deepseek-flash',
        detailedMode: Boolean(detailedInput.checked)
      };
      saveBtn.disabled = true;
      setStatus(saveStatus, '保存中…');
      const result = await sendMessage({ type: 'SAVE_SETTINGS', patch });
      saveBtn.disabled = false;
      if (disposed) return;
      if (result && result.ok) {
        settings = normalizeSettings(result.settings);
        updatePauseUI(settings.paused);
        setStatus(saveStatus, '已保存', 'ok');
        setTimeout(() => {
          if (!disposed && saveStatus.classList.contains('ok')) setStatus(saveStatus, '');
        }, 2200);
      } else {
        setStatus(saveStatus, (result && result.error) || '保存失败', 'err');
      }
    }

    async function togglePause() {
      if (!settingsLoaded) {
        setStatus(pauseStatus, '设置还在读取，请稍后再试', 'err');
        return;
      }
      const target = !settings.paused;
      pauseBtn.disabled = true;
      setStatus(pauseStatus, target ? '正在暂停…' : '正在恢复…');
      const result = await sendMessage({ type: 'SAVE_SETTINGS', patch: { paused: target } });
      pauseBtn.disabled = false;
      if (disposed) return;
      if (result && result.ok) {
        settings = normalizeSettings(result.settings);
        updatePauseUI(settings.paused);
        setStatus(pauseStatus, settings.paused ? '已暂停' : '已恢复', 'ok');
        setTimeout(() => {
          if (!disposed && pauseStatus.classList.contains('ok')) setStatus(pauseStatus, '');
        }, 2200);
      } else {
        setStatus(pauseStatus, (result && result.error) || '操作失败', 'err');
      }
    }

    async function refreshHealth() {
      svcRefresh.disabled = true;
      svcStop.disabled = true;
      setServiceState('pending', '检测中…');
      const result = await sendMessage({ type: 'WHISPER_HEALTH' });
      if (disposed || !visible) return;
      svcRefresh.disabled = false;
      if (result && result.ok && result.health) {
        serviceRunning = true;
        setServiceState('ok', '运行中');
        svcStop.disabled = false;
        return;
      }
      serviceRunning = false;
      const down = result && result.code === 'SERVICE_DOWN';
      setServiceState('err', down ? '未运行' : ((result && result.error) || '无法连接'));
      svcStop.disabled = true;
    }

    async function stopService() {
      if (!serviceRunning) return;
      svcStop.disabled = true;
      svcRefresh.disabled = true;
      setServiceState('pending', '正在停止…');
      const result = await sendMessage({ type: 'WHISPER_STOP' });
      if (disposed) return;

      if (result && result.ok) {
        setServiceState('pending', '正在确认…');
        for (let i = 0; i < 5; i += 1) {
          await sleep(350);
          if (disposed) return;
          const health = await sendMessage({ type: 'WHISPER_HEALTH' });
          if (!health || !health.ok) {
            serviceRunning = false;
            setServiceState('ok', '已停止');
            svcRefresh.disabled = false;
            svcStop.disabled = true;
            return;
          }
        }
        serviceRunning = true;
        setServiceState('err', '停止请求已发送，但服务仍在运行');
        svcRefresh.disabled = false;
        svcStop.disabled = false;
        return;
      }

      svcRefresh.disabled = false;
      if (result && result.code === 'BUSY') {
        serviceRunning = true;
        setServiceState('err', result.error || '有转写任务进行中，暂不能停止');
        svcStop.disabled = false;
        return;
      }
      if (result && result.code === 'SERVICE_DOWN') {
        serviceRunning = false;
        setServiceState('err', '服务已停止或无法连接');
        svcStop.disabled = true;
        return;
      }
      serviceRunning = true;
      setServiceState('err', (result && result.error) || '停止失败，请查看服务窗口');
      svcStop.disabled = false;
    }

    closeBtn.addEventListener('click', close);
    pauseBtn.addEventListener('click', togglePause);
    saveBtn.addEventListener('click', saveSettings);
    toggleKey.addEventListener('click', () => {
      const showing = keyInput.type === 'text';
      keyInput.type = showing ? 'password' : 'text';
      toggleKey.textContent = showing ? '显示' : '隐藏';
    });
    svcRefresh.addEventListener('click', refreshHealth);
    svcStop.addEventListener('click', stopService);
    advanced.addEventListener('click', async () => {
      advanced.disabled = true;
      await sendMessage({ type: 'OPEN_OPTIONS' });
      advanced.disabled = false;
      close();
    });
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) close();
    });

    function onKeyDown(event) {
      if (!visible || event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    if (mode === 'popup') {
      document.addEventListener('keydown', onKeyDown);
    } else {
      // 页内浮层挂在 Shadow DOM 里，宿主页面会截断冒泡，所以监听挂在浮层自身
      wrap.addEventListener('keydown', onKeyDown);
    }

    function destroy() {
      if (disposed) return;
      disposed = true;
      if (mode === 'popup') {
        document.removeEventListener('keydown', onKeyDown);
      } else {
        wrap.removeEventListener('keydown', onKeyDown);
      }
      wrap.remove();
    }

    loadSettings();
    refreshHealth();

    return {
      setVisible,
      refresh: () => {
        setVisible(true);
      },
      close,
      destroy,
      isPaused: () => settings.paused
    };
  }

  globalThis.VSA_QUICK_SETTINGS = { mount };
})();
