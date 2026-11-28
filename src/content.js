/**
 * 视频页内容脚本（B 站 / YouTube）：字幕检测 + AI 助手面板。
 * 生成物原则：字幕/转写文本只在页面内存里使用，总结才写入扩展存储，且可在设置页查看与清理。
 */
(function () {
  'use strict';

  if (window.__VSA_CONTENT_LOADED__) return;
  window.__VSA_CONTENT_LOADED__ = true;

  const CORE = globalThis.VSA_CORE;
  const BILI = globalThis.VSABili || null;
  const YT = globalThis.VSAYouTube || null;
  if (!CORE || (!BILI && !YT)) return;

  const MAX_SUBTITLE_CHARS = 120000;
  const SUGGESTIONS = [
    '视频的主要结论是什么？',
    '里面有哪些具体的数据或案例？',
    '作者提到的注意事项有哪些？'
  ];

  const state = {
    routeKey: '',
    site: '',
    bvid: '',
    p: 1,
    aid: 0,
    cid: 0,
    loginRequired: false,
    title: '',
    langLabel: '',
    subtitleSource: '',
    text: '',
    loading: false,
    loadError: '',
    summary: '',
    summaryMode: 'normal',
    summaryState: 'idle',
    summaryStage: null,
    summaryCached: false,
    summarySaved: false,
    summaryBackup: null,
    detailedMode: false,
    paused: false,
    qa: [],
    qaStreaming: false,
    expand: null,
    transcribing: false,
    audioUrl: '',
    panelOpen: false,
    notice: null,
    port: null
  };

  const els = {};
  let host = null;
  let shadow = null;
  let quickSettingsController = null;
  let markdownTimer = 0;
  let chatTimer = 0;
  let expandTimer = 0;

  /** 页面主世界（page-bridge.js）回报的播放器状态，用于校正当前视频 ID 与时长 */
  const playerBridge = { state: null, ts: 0 };

  /* ------------------------------- 工具函数 ------------------------------- */

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sendMessage(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(response);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  /**
   * 面板内的按键只在 Shadow DOM 内处理。
   * Shadow DOM 会把事件目标重定向成宿主元素，B 站 / YouTube 会把面板里的空格
   * 误判成页面快捷键（播放/暂停），所以到影子根就截断，不再传给页面。
   * 只阻止冒泡、不 preventDefault，输入法选字、光标移动与输入默认行为不受影响。
   */
  function isolatePanelKeys(event) {
    event.stopPropagation();
  }

  function openQuickSettings() {
    if (state.paused) return;
    buildPanel();
    const layer = shadow && shadow.getElementById('qs-layer');
    if (!layer) return;
    if (!globalThis.VSA_QUICK_SETTINGS) {
      showNotice('error', '设置组件未加载，请刷新页面后重试。');
      return;
    }
    layer.hidden = false;
    if (!quickSettingsController) {
      quickSettingsController = globalThis.VSA_QUICK_SETTINGS.mount(layer, {
        mode: 'overlay',
        onClose: closeQuickSettings
      });
    } else {
      quickSettingsController.refresh();
    }
  }

  function closeQuickSettings() {
    if (quickSettingsController) quickSettingsController.setVisible(false);
    const layer = shadow && shadow.getElementById('qs-layer');
    if (layer) layer.hidden = true;
  }

  function renderInline(text) {
    return text
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  }

  /** 轻量 Markdown 渲染（先转义 HTML，避免注入） */
  function renderMarkdown(source) {
    const lines = escapeHtml(source || '').split('\n');
    let html = '';
    let inList = false;
    let inCode = false;
    let codeBuffer = [];

    const closeList = () => {
      if (inList) {
        html += '</ul>';
        inList = false;
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (/^```/.test(raw.trim())) {
        closeList();
        if (inCode) {
          html += '<pre><code>' + codeBuffer.join('\n') + '</code></pre>';
          codeBuffer = [];
          inCode = false;
        } else {
          inCode = true;
        }
        continue;
      }
      if (inCode) {
        codeBuffer.push(raw);
        continue;
      }
      const line = raw.trim();
      if (!line) {
        closeList();
        continue;
      }
      const heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        closeList();
        const level = Math.min(6, heading[1].length);
        html += '<h' + level + '>' + renderInline(heading[2]) + '</h' + level + '>';
        continue;
      }
      const bullet = line.match(/^[-*]\s+(.*)$/) || line.match(/^\d+[.)]\s+(.*)$/);
      if (bullet) {
        if (!inList) {
          html += '<ul>';
          inList = true;
        }
        html += '<li>' + renderInline(bullet[1]) + '</li>';
        continue;
      }
      closeList();
      if (/^>\s?/.test(line)) {
        html += '<blockquote>' + renderInline(line.replace(/^>\s?/, '')) + '</blockquote>';
        continue;
      }
      html += '<p>' + renderInline(line) + '</p>';
    }
    if (inCode && codeBuffer.length) {
      html += '<pre><code>' + codeBuffer.join('\n') + '</code></pre>';
    }
    closeList();
    return html;
  }

  function parseRoute() {
    const bili = BILI && BILI.parseBvid ? BILI.parseBvid(location.href) : null;
    if (bili) {
      return {
        site: 'bilibili',
        bvid: bili.bvid,
        p: bili.p,
        key: 'bilibili:' + bili.bvid + '#' + bili.p
      };
    }
    const youtube = YT && YT.parseVideoId ? YT.parseVideoId(location.href) : null;
    if (youtube) {
      return {
        site: 'youtube',
        bvid: youtube.videoId,
        p: 1,
        key: 'youtube:' + youtube.videoId
      };
    }
    return null;
  }

  /* --------------------------- 详细模式 / 展开 --------------------------- */

  function timeLabelToSeconds(label) {
    const parts = String(label || '').trim().split(':');
    if (parts.length !== 2 && parts.length !== 3) return null;
    const numbers = parts.map(Number);
    if (numbers.some((value) => !isFinite(value) || value < 0)) return null;
    if (numbers.length === 2) return numbers[0] * 60 + numbers[1];
    return numbers[0] * 3600 + numbers[1] * 60 + numbers[2];
  }

  function formatSecondsLabel(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
  }

  /** 解析 [00:00–05:20] 这类分段标签，返回起止秒数 */
  function parseRangeLabel(label) {
    const match = String(label || '').match(
      /(\d{1,2}:\d{2}(?::\d{2})?)\s*[–—~\-至]\s*(\d{1,2}:\d{2}(?::\d{2})?)/
    );
    if (!match) return null;
    const start = timeLabelToSeconds(match[1]);
    const end = timeLabelToSeconds(match[2]);
    if (start === null || end === null) return null;
    return { start: start, end: end };
  }

  /** 把总结里的 [12:30] 变成可点击的「展开」入口 */
  function decorateTimestamps(html) {
    return String(html || '')
      .split(/(<pre[\s\S]*?<\/pre>)/)
      .map((part, index) => {
        if (index % 2 === 1) return part;
        return part.replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g, (match, label) => {
          const seconds = timeLabelToSeconds(label);
          if (seconds === null) return match;
          return '<span class="time-ref">[' + label + ']</span>' +
            '<button type="button" class="expand-btn" data-time="' + seconds +
            '" data-label="' + label + '">展开</button>';
        });
      })
      .join('');
  }

  /** 详细模式：顶部总览照常渲染，#### 分段笔记渲染为可折叠区块 */
  function renderDetailedSummary(source) {
    const lines = String(source || '').split('\n');
    const top = [];
    const sections = [];
    let current = null;

    lines.forEach((line) => {
      const heading = line.match(/^####\s+(.+)$/);
      if (heading) {
        if (current) sections.push(current);
        current = { label: heading[1].trim(), body: [] };
        return;
      }
      if (current) current.body.push(line);
      else top.push(line);
    });
    if (current) sections.push(current);

    let html = decorateTimestamps(renderMarkdown(top.join('\n')));
    if (sections.length) {
      html += '<div class="sum-sections">';
      sections.forEach((section, index) => {
        const range = parseRangeLabel(section.label);
        const rangeAttrs = range
          ? ' data-start="' + range.start + '" data-end="' + range.end + '"'
          : '';
        html += '<details class="sum-sec" data-idx="' + index + '">' +
          '<summary>' +
          '<span class="seg-range">' + escapeHtml(section.label) + '</span>' +
          '<button type="button" class="expand-btn seg-expand"' + rangeAttrs +
          ' data-label="' + escapeHtml(section.label) + '">AI 展开</button>' +
          '</summary>' +
          '<div class="sum-sec-body">' +
          decorateTimestamps(renderMarkdown(section.body.join('\n'))) +
          '</div>' +
          '</details>';
      });
      html += '</div>';
    }
    return html;
  }

  function newExpandSession() {
    return {
      open: false,
      rangeLabel: '',
      windowText: '',
      summary: '',
      messages: [],
      streaming: false,
      port: null
    };
  }

  /** 从字幕文本里截取某个时间点附近的窗口（前后若干分钟） */
  function buildExpandWindow(startSeconds, endSeconds) {
    const text = String(state.text || '');
    const items = [];
    text.split('\n').forEach((line) => {
      const match = line.match(/^\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*(.*)$/);
      if (!match) {
        if (line.trim()) items.push({ sec: null, line: line });
        return;
      }
      items.push({ sec: timeLabelToSeconds(match[1]), line: line });
    });

    const timed = items.filter((item) => item.sec !== null);
    if (!timed.length) {
      return { text: text.slice(0, 12000), label: '全文' };
    }

    let start = Number.isFinite(startSeconds) ? startSeconds : timed[0].sec;
    let end = Number.isFinite(endSeconds) && endSeconds > start ? endSeconds : start + 240;

    let picked = timed.filter((item) => item.sec >= start - 20 && item.sec <= end + 20);
    if (picked.length < 3) {
      picked = timed.filter((item) => item.sec >= start - 120 && item.sec <= end + 180);
    }
    if (!picked.length) picked = timed.slice(0, 40);

    let out = '';
    for (let i = 0; i < picked.length; i++) {
      if (out.length + picked[i].line.length > 12000) {
        out += '\n…（片段已截断）';
        break;
      }
      out += (out ? '\n' : '') + picked[i].line;
    }
    return {
      text: out,
      label: '[' + formatSecondsLabel(start) + '–' + formatSecondsLabel(end) + ']'
    };
  }

  function installPlayerBridge() {
    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.__vsaPlayer !== true || !data.state || typeof data.state !== 'object') return;
      playerBridge.state = data.state;
      playerBridge.ts = Date.now();
    });
  }

  /** 取播放器真实状态；超过 maxAgeMs 视为过期（页面切视频后不会沿用旧值） */
  function getPlayerState(maxAgeMs) {
    if (!playerBridge.state) return null;
    if (Date.now() - playerBridge.ts > (maxAgeMs || 5000)) return null;
    return playerBridge.state;
  }

  /* ------------------------------ 面板构建 ------------------------------ */

  function buildPanel() {
    if (host && host.isConnected) return;
    if (quickSettingsController) {
      quickSettingsController.destroy();
      quickSettingsController = null;
    }
    if (host) host.remove();

    host = document.createElement('div');
    host.id = 'vsa-ai-host';
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>${PANEL_CSS}</style>
      <button type="button" class="fab" id="fab" title="打开视频 AI 助手">AI</button>
      <section class="panel" id="panel" hidden>
        <header class="head">
          <div class="brand">
            <span class="logo">AI</span>
            <span class="brand-text">
              <span class="brand-name">视频 AI 助手</span>
              <span class="brand-sub">DeepSeek 驱动 · 只看这个视频</span>
            </span>
          </div>
          <div class="head-actions">
            <button type="button" class="icon-btn" id="btn-settings" title="打开设置">设置</button>
            <button type="button" class="icon-btn" id="btn-close" title="收起面板">收起</button>
          </div>
        </header>
        <div class="body" id="body">
          <div class="video-card">
            <div class="video-title" id="video-title">正在读取视频信息…</div>
            <div class="video-meta" id="video-meta">—</div>
          </div>
          <div class="sub-actions">
            <button type="button" class="link-btn" id="btn-transcribe">没有字幕？改用语音转写</button>
          </div>
          <div class="notice" id="notice" hidden></div>
          <div class="section">
            <div class="section-head">
              <span>内容总结</span>
              <span class="section-hint" id="summary-hint"></span>
            </div>
            <div class="summary" id="summary"></div>
            <div class="row">
              <button type="button" class="btn primary" id="btn-summarize">生成总结</button>
              <button type="button" class="btn ghost" id="btn-copy" hidden>复制</button>
              <label class="mini-check" title="生成更详细的笔记（长视频按时间段分组）">
                <input type="checkbox" id="opt-detailed">
                <span>详细模式</span>
              </label>
            </div>
          </div>
          <div class="section">
            <div class="section-head">
              <span>就视频提问</span>
              <span class="section-hint" id="qa-hint">字幕优先，可补充知识</span>
            </div>
            <div class="chips" id="chips"></div>
            <div class="chat" id="chat"></div>
          </div>
        </div>
        <form class="composer" id="composer">
          <textarea id="input" rows="1" placeholder="先读取字幕，再向这个视频提问…"></textarea>
          <button type="submit" class="btn primary send" id="btn-send">发送</button>
        </form>
        <div class="foot">字幕优先，可补充知识 · 可能有识别误差 · 音频转写中间文件自动清理</div>
        <div class="qs-layer" id="qs-layer" hidden></div>
        <div class="expand-layer" id="expand-layer" hidden>
          <div class="expand-box">
            <div class="expand-head">
              <div class="expand-title" id="expand-title">展开这一段</div>
              <button type="button" class="icon-btn" id="expand-close">关闭</button>
            </div>
            <div class="expand-context" id="expand-context"></div>
            <div class="expand-chat" id="expand-chat"></div>
            <form class="expand-composer" id="expand-composer">
              <textarea id="expand-input" rows="1" placeholder="就这一段继续追问…"></textarea>
              <button type="submit" class="btn primary" id="expand-send">发送</button>
            </form>
          </div>
        </div>
      </section>
    `;

    shadow.addEventListener('keydown', isolatePanelKeys);
    shadow.addEventListener('keyup', isolatePanelKeys);
    shadow.addEventListener('keypress', isolatePanelKeys);

    document.body.appendChild(host);
    host.hidden = state.paused;

    els.fab = shadow.getElementById('fab');
    els.panel = shadow.getElementById('panel');
    els.body = shadow.getElementById('body');
    els.videoTitle = shadow.getElementById('video-title');
    els.videoMeta = shadow.getElementById('video-meta');
    els.transcribe = shadow.getElementById('btn-transcribe');
    els.notice = shadow.getElementById('notice');
    els.summary = shadow.getElementById('summary');
    els.summaryHint = shadow.getElementById('summary-hint');
    els.summarize = shadow.getElementById('btn-summarize');
    els.copy = shadow.getElementById('btn-copy');
    els.chips = shadow.getElementById('chips');
    els.chat = shadow.getElementById('chat');
    els.qaHint = shadow.getElementById('qa-hint');
    els.composer = shadow.getElementById('composer');
    els.input = shadow.getElementById('input');
    els.send = shadow.getElementById('btn-send');
    els.detailedToggle = shadow.getElementById('opt-detailed');
    els.expandLayer = shadow.getElementById('expand-layer');
    els.expandTitle = shadow.getElementById('expand-title');
    els.expandContext = shadow.getElementById('expand-context');
    els.expandChat = shadow.getElementById('expand-chat');
    els.expandComposer = shadow.getElementById('expand-composer');
    els.expandInput = shadow.getElementById('expand-input');
    els.expandSend = shadow.getElementById('expand-send');
    els.expandClose = shadow.getElementById('expand-close');
    els.detailedToggle.checked = state.detailedMode;

    els.fab.addEventListener('click', () => {
      state.panelOpen = true;
      els.panel.hidden = false;
      els.fab.hidden = true;
      if (!state.text && !state.loading && !state.loadError) loadContext();
      setTimeout(() => els.input.focus(), 50);
    });

    shadow.getElementById('btn-close').addEventListener('click', closePanel);
    shadow.getElementById('btn-settings').addEventListener('click', openQuickSettings);
    els.transcribe.addEventListener('click', () => {
      if (state.transcribing) return;
      if (state.summaryState === 'streaming' || state.qaStreaming) {
        showNotice('info', '等当前生成完成后再转写。');
        return;
      }
      if (state.subtitleSource === 'subtitle' && state.text) {
        if (!window.confirm('当前已经读到字幕，仍要改用语音转写覆盖吗？')) return;
      }
      startTranscription();
    });
    els.summarize.addEventListener('click', () => {
      if (state.summary) generateSummary(true);
      else generateSummary(false);
    });
    els.copy.addEventListener('click', copySummary);
    els.detailedToggle.addEventListener('change', toggleDetailedMode);
    els.summary.addEventListener('click', onSummaryClick);
    els.expandClose.addEventListener('click', closeExpand);
    els.expandComposer.addEventListener('submit', (event) => {
      event.preventDefault();
      const question = els.expandInput.value.trim();
      if (!question) return;
      els.expandInput.value = '';
      sendExpandQuestion(question);
    });
    els.expandInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        const question = els.expandInput.value.trim();
        if (!question) return;
        els.expandInput.value = '';
        sendExpandQuestion(question);
      }
    });
    els.composer.addEventListener('submit', (event) => {
      event.preventDefault();
      submitQuestion();
    });
    els.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        submitQuestion();
      }
    });
    els.input.addEventListener('input', () => {
      els.input.style.height = 'auto';
      els.input.style.height = Math.min(els.input.scrollHeight, 96) + 'px';
    });
    renderExpand();
  }

  function closePanel() {
    state.panelOpen = false;
    if (els.panel) els.panel.hidden = true;
    if (els.fab) els.fab.hidden = false;
    closeQuickSettings();
  }

  function applyRouteVisibility(isVideoPage) {
    if (!host) return;
    if (state.paused) {
      if (els.panel) els.panel.hidden = true;
      if (els.fab) els.fab.hidden = true;
      return;
    }
    if (!isVideoPage) {
      if (els.panel) els.panel.hidden = true;
      if (els.fab) els.fab.hidden = true;
      state.panelOpen = false;
      return;
    }
    if (els.panel) els.panel.hidden = !state.panelOpen;
    if (els.fab) els.fab.hidden = state.panelOpen;
  }

  /* ------------------------------ 渲染更新 ------------------------------ */

  function renderInfo() {
    if (!els.videoTitle) return;
    els.videoTitle.textContent = state.title || (state.loading ? '正在读取视频信息…' : '未命名视频');
    els.videoMeta.textContent = buildMetaText();
    els.summaryHint.textContent = summaryStageLabel();
    els.qaHint.textContent = state.qaStreaming ? '正在回答…' : '字幕优先，可补充知识';
  }

  function buildMetaText() {
    if (state.loading) return '正在读取字幕…';
    if (state.text) {
      const source = state.subtitleSource === 'audio'
        ? '本地 Whisper 转写'
        : '字幕' + (state.langLabel ? '：' + state.langLabel : '');
      const siteLabel = state.site === 'youtube' ? 'YouTube ' : '';
      return siteLabel + source + ' · ' + state.text.length.toLocaleString() + ' 字 · 仅当前页面使用';
    }
    if (state.loginRequired) return '需要登录或年龄验证，暂不支持';
    if (state.loadError) return '字幕读取失败';
    return '没有可用字幕';
  }

  function summaryStageLabel() {
    if (state.summaryState === 'streaming') {
      const stage = state.summaryStage;
      if (!stage) return '正在生成…';
      if (stage.stage === 'chunking') return '长视频：正在分段阅读字幕（共 ' + stage.total + ' 段）…';
      if (stage.stage === 'chunk-progress') return '已读完 ' + stage.completed + '/' + stage.total + ' 段…';
      if (stage.stage === 'merge') return '正在合并分段摘要…';
      if (stage.stage === 'overview') return '正在整理顶部总览…';
      return '正在生成…';
    }
    if (state.summaryState === 'done') {
      const modeTag = state.summaryMode === 'detailed' ? '详细 · ' : '';
      return modeTag + (state.summarySaved ? '已保存，可在设置中查看或清理' : '已完成');
    }
    if (state.summaryCached) return '已保存的总结';
    return '';
  }

  function renderSummary() {
    if (!els.summary) return;
    if (state.summaryMode === 'detailed' && state.summary) {
      els.summary.innerHTML = renderDetailedSummary(state.summary);
    } else {
      els.summary.innerHTML = decorateTimestamps(renderMarkdown(state.summary));
    }
    els.summary.classList.toggle('streaming', state.summaryState === 'streaming');
    if (state.summaryState === 'streaming' && !state.summary) {
      els.summary.classList.add('placeholder');
      els.summary.textContent = '正在阅读字幕…';
    } else {
      els.summary.classList.remove('placeholder');
    }
    els.copy.hidden = !state.summary;
  }

  function scheduleSummaryRender() {
    if (markdownTimer) return;
    markdownTimer = requestAnimationFrame(() => {
      markdownTimer = 0;
      renderSummary();
    });
  }

  function renderChat() {
    if (!els.chat) return;
    els.chat.innerHTML = state.qa.map((message) => {
      const role = message.role === 'user' ? 'user' : 'assistant';
      const text = message.content || (message.pending ? '正在回答…' : '');
      const body = role === 'user' ? escapeHtml(text) : renderMarkdown(text);
      const classes = ['msg', role];
      if (message.failed) classes.push('failed');
      if (message.pending) classes.push('pending');
      return '<div class="' + classes.join(' ') + '">' + body + '</div>';
    }).join('');
  }

  function scheduleChatRender() {
    if (chatTimer) return;
    chatTimer = requestAnimationFrame(() => {
      chatTimer = 0;
      renderChat();
    });
  }

  function scrollBodyToBottom(force) {
    if (!els.body) return;
    const distance = els.body.scrollHeight - els.body.scrollTop - els.body.clientHeight;
    if (force || distance < 160) {
      els.body.scrollTop = els.body.scrollHeight;
    }
  }

  function renderButtons() {
    if (!els.summarize) return;
    const summaryBusy = state.summaryState === 'streaming';
    els.summarize.disabled = !state.text || state.loading || summaryBusy || state.qaStreaming || state.transcribing;
    els.summarize.textContent = summaryBusy ? '生成中…' : (state.summary ? '重新生成' : '生成总结');
    els.copy.hidden = !state.summary;
    if (els.detailedToggle) {
      els.detailedToggle.disabled = Boolean(summaryBusy || state.transcribing);
    }
    if (els.transcribe) {
      els.transcribe.hidden = state.transcribing;
      els.transcribe.disabled = Boolean(
        summaryBusy || state.qaStreaming || !state.bvid || state.loginRequired
      );
      if (state.transcribing) {
        els.transcribe.textContent = '正在语音转写…';
      } else if (state.loginRequired) {
        els.transcribe.textContent = '该视频需要登录，暂不支持转写';
      } else {
        els.transcribe.textContent = '没有字幕？改用语音转写';
      }
    }

    const canAsk = Boolean(state.text || state.summary);
    els.send.disabled = !canAsk || state.qaStreaming || summaryBusy || state.transcribing;
    els.input.disabled = !canAsk || state.transcribing;
    els.input.placeholder = canAsk
      ? '问点什么，比如：这个视频的核心结论是什么？'
      : '先读取字幕或做语音转写，再提问…';
    renderChips(canAsk);
  }

  function renderChips(canAsk) {
    if (!els.chips) return;
    const show = canAsk && state.qa.length === 0;
    if (!show) {
      els.chips.innerHTML = '';
      els.chips.hidden = true;
      return;
    }
    if (els.chips.childElementCount) {
      els.chips.hidden = false;
      return;
    }
    els.chips.hidden = false;
    SUGGESTIONS.forEach((text) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'chip';
      button.textContent = text;
      button.addEventListener('click', () => {
        if (!els.input.disabled && !state.qaStreaming) sendQuestion(text);
      });
      els.chips.appendChild(button);
    });
  }

  function renderNotice() {
    if (!els.notice) return;
    const notice = state.notice;
    if (!notice || !notice.text) {
      els.notice.hidden = true;
      els.notice.innerHTML = '';
      return;
    }
    els.notice.hidden = false;
    els.notice.className = 'notice ' + (notice.kind || 'info');
    els.notice.innerHTML = '<span class="notice-text">' + escapeHtml(notice.text) + '</span>';
    if (notice.action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn small';
      button.textContent = notice.action.label;
      button.addEventListener('click', notice.action.onClick);
      els.notice.appendChild(button);
    }
  }

  function showNotice(kind, text, action) {
    state.notice = { kind: kind, text: text, action: action || null };
    renderNotice();
  }

  function clearNotice() {
    state.notice = null;
    renderNotice();
  }

  /* ------------------------------ 视频数据 ------------------------------ */

  async function biliJson(path) {
    const response = await fetch('https://api.bilibili.com' + path, {
      credentials: 'include',
      cache: 'no-store'
    });
    if (!response.ok) throw new Error('B 站接口请求失败（HTTP ' + response.status + '）');
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error('B 站接口返回异常，请刷新页面后重试。');
    }
  }

  function hasSubtitle(data) {
    return Boolean(data && data.subtitle && Array.isArray(data.subtitle.subtitles) && data.subtitle.subtitles.length);
  }

  /** 校验播放器信息确实属于请求的 aid/cid/bvid（接口若回显这些字段则严格比对） */
  function playerInfoMatches(info, aid, cid, bvid) {
    if (!info || typeof info !== 'object') return false;
    if (info.aid && Number(info.aid) !== Number(aid)) return false;
    if (info.cid && Number(info.cid) !== Number(cid)) return false;
    if (info.bvid && bvid && String(info.bvid) !== String(bvid)) return false;
    return true;
  }

  /**
   * 字幕合理性校验：时间轴覆盖时长、起始偏移、字/秒密度。
   * 明显对不上当前视频时返回 ok:false，调用方按“无字幕”处理。
   */
  function assessSubtitle(cues, durationHint) {
    if (!Array.isArray(cues) || !cues.length) return { ok: false, reason: '字幕内容为空' };
    let minFrom = Infinity;
    let maxTo = 0;
    let chars = 0;
    for (let i = 0; i < cues.length; i++) {
      const from = Number(cues[i].from) || 0;
      const to = Number(cues[i].to) || 0;
      if (from < minFrom) minFrom = from;
      if (to > maxTo) maxTo = to;
      chars += (cues[i].content || '').length;
    }
    if (!isFinite(minFrom)) minFrom = 0;
    const covered = Math.max(maxTo - minFrom, 0);
    const duration = Number(durationHint) || 0;

    if (duration >= 30) {
      const ratio = covered / duration;
      if (ratio < 0.35 || ratio > 1.8) {
        return {
          ok: false,
          reason: '字幕时长约 ' + Math.round(covered) + ' 秒，视频时长约 ' + Math.round(duration) + ' 秒'
        };
      }
      if (minFrom > duration * 0.6 && minFrom > 90) {
        return {
          ok: false,
          reason: '字幕从第 ' + Math.round(minFrom) + ' 秒才开始，明显晚于视频起点'
        };
      }
    } else if (duration > 0 && covered > duration + 60) {
      return {
        ok: false,
        reason: '字幕时长约 ' + Math.round(covered) + ' 秒，视频只有约 ' + Math.round(duration) + ' 秒'
      };
    }

    const perSecond = chars / Math.max(duration || covered, 1);
    if (perSecond > 11) {
      return {
        ok: false,
        reason: '字幕密度异常（约 ' + perSecond.toFixed(1) + ' 字/秒）'
      };
    }
    return { ok: true };
  }

  async function fetchPlayerInfo(aid, cid, bvid) {
    let signedData = null;
    try {
      const keys = await BILI.getWbiKeys();
      const query = BILI.encWbi({ aid: aid, cid: cid, bvid: bvid }, keys.imgKey, keys.subKey);
      const signed = await biliJson('/x/player/wbi/v2?' + query);
      if (signed.code === 0 && playerInfoMatches(signed.data, aid, cid, bvid)) {
        signedData = signed.data;
      }
    } catch (e) {
      // 签名接口失败时继续尝试旧接口
    }
    if (hasSubtitle(signedData)) return signedData;

    let legacy = null;
    try {
      legacy = await biliJson(
        '/x/player/v2?aid=' + aid + '&cid=' + cid +
        '&bvid=' + encodeURIComponent(bvid) + '&_=' + Date.now()
      );
    } catch (e) {
      legacy = null;
    }
    if (legacy && legacy.code === 0 && playerInfoMatches(legacy.data, aid, cid, bvid)) {
      if (hasSubtitle(legacy.data) || !signedData) return legacy.data;
    }
    if (signedData) return signedData;
    if (legacy && legacy.code === -101) {
      throw new Error('读取字幕需要登录 B 站账号，登录后刷新页面再试。');
    }
    throw new Error((legacy && legacy.message) || '读取字幕信息失败');
  }

  async function fetchSubtitleBody(url) {
    try {
      const response = await fetch(url, { credentials: 'omit', cache: 'no-store' });
      if (response.ok) return await response.json();
    } catch (e) {
      // 跨域失败时交给后台代取
    }
    const result = await sendMessage({ type: 'FETCH_SUBTITLE', url: url });
    if (!result || !result.ok) {
      throw new Error((result && result.error) || '字幕内容读取失败');
    }
    return result.data;
  }

  function resetForVideo(route) {
    if (state.port) {
      try { state.port.disconnect(); } catch (e) { /* ignore */ }
      state.port = null;
    }
    state.site = route.site || 'bilibili';
    state.bvid = route.bvid;
    state.p = route.p;
    state.aid = 0;
    state.cid = 0;
    state.loginRequired = false;
    state.title = '';
    state.langLabel = '';
    state.subtitleSource = '';
    state.text = '';
    state.loading = false;
    state.loadError = '';
    state.summary = '';
    state.summaryMode = 'normal';
    state.summaryState = 'idle';
    state.summaryStage = null;
    state.summaryCached = false;
    state.summarySaved = false;
    state.summaryBackup = null;
    if (state.expand && state.expand.port) {
      try { state.expand.port.disconnect(); } catch (e) { /* ignore */ }
    }
    state.expand = newExpandSession();
    state.qa = [];
    state.qaStreaming = false;
    state.transcribing = false;
    state.audioUrl = '';
    state.notice = null;
  }

  function currentMediaDuration() {
    const video = document.querySelector('video');
    return video && isFinite(video.duration) ? Number(video.duration) : 0;
  }

  /** 当前播放的真实分P：播放器状态优先，其次 URL 的 p，其次接口默认 cid */
  function resolvePage(pages, p, dataCid, bvid) {
    const player = getPlayerState();
    const playerCid = player && player.bvid === bvid && player.cid ? Number(player.cid) : 0;
    let page = null;
    if (playerCid && pages.length) {
      page = pages.find((item) => Number(item && item.cid) === playerCid) || null;
    }
    if (!page) {
      const index = Math.min(p - 1, Math.max(pages.length - 1, 0));
      page = pages[index] || null;
    }
    const cid = playerCid || (page && page.cid) || dataCid || 0;
    return { cid, page, playerCid };
  }

  async function loadContext() {
    if (state.paused || !state.bvid || state.loading) return;
    if (state.site === 'youtube') return loadYouTubeContext();
    return loadBilibiliContext();
  }

  async function loadBilibiliContext() {
    if (!state.bvid || state.loading) return;
    // 捕获本次加载的 ID；之后所有请求都用局部值，不再读取可变的 state
    const routeKey = state.routeKey;
    const bvid = state.bvid;
    const p = state.p;
    state.loading = true;
    state.loadError = '';
    renderInfo();
    renderButtons();
    renderNotice();

    const stale = () => routeKey !== state.routeKey || state.bvid !== bvid;

    try {
      const view = await biliJson('/x/web-interface/view?bvid=' + encodeURIComponent(bvid));
      if (stale()) return;
      if (view.code !== 0) throw new Error(view.message || '无法获取视频信息');

      const data = view.data || {};
      if (data.bvid && data.bvid !== bvid) {
        throw new Error('视频信息与当前页面不一致，请刷新页面后重试。');
      }
      const pages = Array.isArray(data.pages) ? data.pages : [];
      const resolved = resolvePage(pages, p, data.cid, bvid);
      const cid = resolved.cid;
      if (!cid) throw new Error('无法确定当前视频分P，请刷新页面后重试。');

      const apiDuration = (resolved.page && resolved.page.duration) || data.duration || 0;
      const player = getPlayerState();
      const playerDuration = player && player.bvid === bvid
        ? (Number(player.mediaDuration) || Number(player.duration) || 0)
        : 0;
      const videoDuration = currentMediaDuration() || playerDuration || Number(apiDuration) || 0;

      state.aid = data.aid;
      state.cid = cid;
      state.title = data.title || '未命名视频';
      if (pages.length > 1 && resolved.page && resolved.page.part) {
        state.title += ' · P' + resolved.page.page + ' ' + resolved.page.part;
      }
      renderInfo();

      const info = await fetchPlayerInfo(data.aid, cid, bvid);
      if (stale() || state.cid !== cid) return;

      const subtitle = BILI.pickSubtitle(info && info.subtitle && info.subtitle.subtitles);
      if (!subtitle) {
        state.subtitleSource = '';
        state.langLabel = '';
        showNotice(
          'info',
          '这个视频没有可用字幕。可以让本地 Whisper 把音频转成文字，再总结和提问（中间文件用完即删）。',
          { label: '语音转写', onClick: startTranscription }
        );
        return;
      }

      const body = await fetchSubtitleBody(BILI.normalizeUrl(subtitle.subtitle_url));
      if (stale() || state.cid !== cid) return;
      const cues = CORE.normalizeCues(body);
      const check = assessSubtitle(cues, videoDuration);
      if (!check.ok) {
        state.text = '';
        state.subtitleSource = '';
        state.langLabel = '';
        showNotice(
          'info',
          '读到的字幕和当前视频对不上（' + check.reason + '），已按无字幕处理。可以改用语音转写。',
          { label: '语音转写', onClick: startTranscription }
        );
        return;
      }
      const text = CORE.cuesToText(cues, { maxChars: MAX_SUBTITLE_CHARS });
      if (!text) throw new Error('该字幕内容为空。');

      state.text = text;
      state.langLabel = subtitle.lan_doc || subtitle.lan || '';
      state.subtitleSource = 'subtitle';
      clearNotice();
      await loadCachedSummary(cid, routeKey, textSignature(text));
      if (stale() || state.cid !== cid) return;
      state.loading = false;
      renderInfo();
      renderButtons();
    } catch (err) {
      if (stale()) return;
      state.loadError = (err && err.message) || '读取字幕失败';
      showNotice('error', state.loadError, {
        label: '重新读取',
        onClick: () => loadContext()
      });
    } finally {
      if (routeKey === state.routeKey && state.bvid === bvid) {
        state.loading = false;
        renderInfo();
        renderButtons();
        renderNotice();
        renderSummary();
      }
    }
  }

  /* --------------------------- YouTube 字幕 --------------------------- */

  function requestYouTubePlayerOnce(timeoutMs) {
    return new Promise((resolve) => {
      const id = 'yt-' + Date.now() + '-' + Math.random().toString(36).slice(2);
      let settled = false;
      const onMessage = (event) => {
        if (event.source !== window) return;
        const data = event.data;
        if (!data || data.__vsaYtResponse !== true || data.id !== id) return;
        if (settled) return;
        settled = true;
        window.removeEventListener('message', onMessage);
        resolve(data.data || null);
      };
      window.addEventListener('message', onMessage);
      window.postMessage({ __vsaYtRequest: true, id: id }, '*');
      setTimeout(() => {
        if (settled) return;
        settled = true;
        window.removeEventListener('message', onMessage);
        resolve(null);
      }, timeoutMs);
    });
  }

  async function requestYouTubePlayer() {
    for (let i = 0; i < 6; i += 1) {
      const info = await requestYouTubePlayerOnce(900);
      if (info && info.ok) return info;
      if (info && info.reason === 'not-watch') return info;
      await sleep(350);
    }
    return null;
  }

  async function fetchYouTubeCaption(url) {
    try {
      const response = await fetch(url, { credentials: 'omit', cache: 'no-store' });
      if (response.ok) {
        const text = await response.text();
        if (text) return text;
      }
    } catch (e) {
      // 跨域或网络失败时交给后台代取
    }
    const result = await sendMessage({ type: 'FETCH_CAPTION', url: url });
    if (!result || !result.ok) {
      throw new Error((result && result.error) || 'YouTube 字幕内容读取失败');
    }
    return result.text;
  }

  async function loadYouTubeContext() {
    const routeKey = state.routeKey;
    const videoId = state.bvid;
    state.loading = true;
    state.loadError = '';
    state.loginRequired = false;
    renderInfo();
    renderButtons();
    renderNotice();

    const stale = () => routeKey !== state.routeKey ||
      state.bvid !== videoId || state.site !== 'youtube';

    try {
      const info = await requestYouTubePlayer();
      if (stale()) return;
      if (!info || !info.ok) {
        throw new Error('读取 YouTube 播放器信息超时，请刷新页面后重试。');
      }

      state.title = info.title || state.title ||
        document.title.replace(/\s*-\s*YouTube\s*$/, '');
      state.cid = 0;
      renderInfo();

      if (info.loginRequired) {
        state.loginRequired = true;
        state.text = '';
        state.subtitleSource = '';
        state.langLabel = '';
        renderInfo();
        showNotice(
          'info',
          '该 YouTube 视频需要登录或年龄验证。扩展不读取浏览器 Cookie，暂不支持；请换一个公开视频。'
        );
        return;
      }

      if (info.isLive) {
        state.text = '';
        state.subtitleSource = '';
        state.langLabel = '';
        showNotice('info', 'YouTube 直播暂不支持字幕总结，请等直播结束或换一个普通视频。');
        return;
      }

      if (info.playabilityStatus && info.playabilityStatus !== 'OK') {
        state.text = '';
        state.subtitleSource = '';
        state.langLabel = '';
        showNotice(
          'info',
          '该 YouTube 视频当前不可播放（' +
            (info.playabilityReason || info.playabilityStatus) +
            '），无法读取字幕。'
        );
        return;
      }

      const caption = YT.pickCaption(info.captions);
      if (!caption) {
        state.subtitleSource = '';
        state.langLabel = '';
        showNotice(
          'info',
          '这个 YouTube 视频没有可用字幕。可以让本地 Whisper 用 yt-dlp 获取音频并转成文字（中间文件用完即删）。',
          { label: '语音转写', onClick: startTranscription }
        );
        return;
      }

      const body = await fetchYouTubeCaption(YT.withJson3(caption.baseUrl));
      if (stale()) return;
      const cues = YT.parseCaptionBody(body);
      const duration = Number(info.duration) || currentMediaDuration() || 0;
      const check = assessSubtitle(cues, duration);
      if (!check.ok) {
        state.text = '';
        state.subtitleSource = '';
        state.langLabel = '';
        showNotice(
          'info',
          '读到的字幕和当前视频对不上（' + check.reason + '），已按无字幕处理。可以改用语音转写。',
          { label: '语音转写', onClick: startTranscription }
        );
        return;
      }

      const text = CORE.cuesToText(cues, { maxChars: MAX_SUBTITLE_CHARS });
      if (!text) throw new Error('该字幕内容为空。');

      state.text = text;
      state.langLabel = caption.name || caption.languageCode || '';
      state.subtitleSource = 'subtitle';
      clearNotice();
      await loadCachedSummary('yt:' + videoId, routeKey, textSignature(text));
      if (stale()) return;
      state.loading = false;
      renderInfo();
      renderButtons();
    } catch (err) {
      if (stale()) return;
      state.loadError = (err && err.message) || '读取 YouTube 字幕失败';
      showNotice('error', state.loadError, {
        label: '重新读取',
        onClick: () => loadContext()
      });
    } finally {
      if (routeKey === state.routeKey && state.bvid === videoId && state.site === 'youtube') {
        state.loading = false;
        renderInfo();
        renderButtons();
        renderNotice();
        renderSummary();
      }
    }
  }

  /** 字幕文本指纹：用于确认缓存总结对应的是同一份字幕 */
  function textSignature(text) {
    const value = String(text || '');
    let hash = 0;
    for (let i = 0; i < value.length; i++) {
      hash = (hash * 31 + value.charCodeAt(i)) | 0;
    }
    return value.length + ':' + (hash >>> 0).toString(36);
  }

  async function loadCachedSummary(keySuffix, routeKey, textSig) {
    if (!keySuffix || !textSig || state.summary) return;
    const bvid = state.bvid;
    const cid = state.cid;
    const site = state.site;
    try {
      const key = 'vsa:summary:' + keySuffix;
      const stored = await chrome.storage.local.get(key);
      // 异步返回后必须确认仍是同一个视频，避免把别的视频的总结贴过来
      if (routeKey !== state.routeKey || state.cid !== cid ||
          state.bvid !== bvid || state.site !== site) return;
      const record = stored && stored[key];
      if (!record || !record.summary) return;
      if (record.site && record.site !== site) return;
      if (record.bvid && bvid && record.bvid !== bvid) return;
      if (record.cid && cid && Number(record.cid) !== Number(cid)) return;
      // 只复用同一份字幕生成的总结；旧版本无指纹的记录不再自动套用
      if (record.textSig !== textSig) return;
      state.summary = record.summary;
      state.summaryMode = record.mode === 'detailed' ? 'detailed' : 'normal';
      state.summaryState = 'done';
      state.summaryCached = true;
      state.summarySaved = true;
      renderSummary();
      renderButtons();
    } catch (e) {
      // 读缓存失败不影响主流程
    }
  }

  async function getAudioUrl(bvid, cid) {
    const params = { bvid: bvid, cid: cid, fnval: 16, fnver: 0, fourk: 1 };
    let json = null;
    try {
      const keys = await BILI.getWbiKeys();
      json = await biliJson('/x/player/wbi/playurl?' + BILI.encWbi(params, keys.imgKey, keys.subKey));
    } catch (e) {
      json = null;
    }
    if (!json || json.code !== 0) {
      json = await biliJson(
        '/x/player/playurl?bvid=' + encodeURIComponent(bvid) +
        '&cid=' + cid + '&fnval=16&fnver=0&fourk=1&_=' + Date.now()
      );
    }
    if (!json || json.code !== 0) {
      throw new Error((json && json.message) || '无法获取该视频的音频流。');
    }
    const audios = json.data && json.data.dash && json.data.dash.audio;
    if (!Array.isArray(audios) || !audios.length) {
      throw new Error('该视频没有可用的音频轨。');
    }
    const sorted = audios.slice().sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0));
    const url = sorted[0].baseUrl || sorted[0].base_url;
    if (!url) throw new Error('音频地址为空。');
    return url;
  }

  /** 转写前确定当前视频的真实 bvid/cid（手动点击转写时也适用） */
  async function ensureVideoIds(routeKey) {
    const bvid = state.bvid;
    const player = getPlayerState();
    const playerCid = player && player.bvid === bvid && player.cid ? Number(player.cid) : 0;
    const cid = playerCid || Number(state.cid) || 0;
    if (cid) return { bvid: bvid, cid: cid };
    const view = await biliJson('/x/web-interface/view?bvid=' + encodeURIComponent(bvid));
    if (routeKey !== state.routeKey) return null;
    if (view.code !== 0) throw new Error(view.message || '无法获取视频信息');
    const data = view.data || {};
    const pages = Array.isArray(data.pages) ? data.pages : [];
    const resolved = resolvePage(pages, state.p, data.cid, bvid);
    if (!resolved.cid) throw new Error('无法确定当前视频分P。');
    return { bvid: bvid, cid: resolved.cid };
  }

  function describeJob(job) {
    if (!job) return '正在转写…';
    if (job.status === 'queued') return '排队中，等待上一段音频处理完…';
    if (job.stage === 'preparing') return '正在下载音频并抽取音轨…';
    if (job.stage === 'loading') return '正在加载本地语音模型（首次较慢）…';
    if (job.stage === 'transcribing') {
      const percent = typeof job.progress === 'number' ? Math.round(job.progress * 100) : null;
      const elapsed = typeof job.elapsed === 'number' ? '，已用 ' + Math.round(job.elapsed) + ' 秒' : '';
      return percent === null ? '正在语音识别…' : '正在语音识别 ' + percent + '%' + elapsed;
    }
    if (job.stage === 'cleanup') return '正在清理中间文件…';
    return '正在转写…';
  }

  async function startTranscription() {
    if (state.paused || state.transcribing || !state.bvid || state.loginRequired) return;
    const routeKey = state.routeKey;
    state.transcribing = true;
    showNotice('info', '正在连接本地 Whisper 服务…');
    renderButtons();

    const stale = () => routeKey !== state.routeKey;

    try {
      let health = await sendMessage({ type: 'WHISPER_HEALTH' });
      if (!health || !health.ok) {
        if (stale()) return;
        showNotice('info', '本地服务未启动，正在通过启动助手拉起…');
        const launched = await sendMessage({ type: 'WHISPER_LAUNCH' });
        if (stale()) return;
        if (!launched || !launched.ok) {
          const installHint = (launched && launched.installHint) ||
            '扩展目录\\whisper-service\\install-native-host.cmd';
          const manualHint = (launched && launched.manualHint) ||
            '扩展目录\\whisper-service\\启动语音转写.cmd';
          if (launched && launched.code === 'NATIVE_HOST_MISSING') {
            throw new Error(
              '未安装本地启动助手。请先运行 ' + installHint +
              ' 安装（一次性，无需管理员），或手动双击 ' + manualHint + '。'
            );
          }
          throw new Error(
            ((launched && launched.error) || '启动本地服务失败') +
            '。也可以手动双击 ' + manualHint + '。'
          );
        }
        health = await sendMessage({ type: 'WHISPER_HEALTH' });
        if (stale()) return;
        if (!health || !health.ok) {
          throw new Error(
            '启动助手已执行，但本地服务仍未就绪。请手动双击 ' +
            '扩展目录\\whisper-service\\启动语音转写.cmd 查看窗口日志。'
          );
        }
      }
      if (stale()) return;

      let payload;
      if (state.site === 'youtube') {
        showNotice('info', '正在通过本地 yt-dlp 获取 YouTube 音频…');
        payload = {
          pageUrl: 'https://www.youtube.com/watch?v=' + encodeURIComponent(state.bvid),
          site: 'youtube',
          title: state.title
        };
      } else {
        const ids = await ensureVideoIds(routeKey);
        if (!ids || stale()) return;

        showNotice('info', '正在获取音频流…');
        const audioUrl = await getAudioUrl(ids.bvid, ids.cid);
        if (stale()) return;

        payload = {
          audioUrl: audioUrl,
          referer: 'https://www.bilibili.com/video/' + ids.bvid,
          site: 'bilibili',
          title: state.title
        };
      }

      const started = await sendMessage({
        type: 'WHISPER_START',
        payload: payload
      });
      if (!started || !started.ok) {
        throw new Error((started && started.error) || '创建转写任务失败');
      }

      const jobId = started.jobId;
      while (true) {
        if (routeKey !== state.routeKey) return;
        await sleep(2200);
        const polled = await sendMessage({ type: 'WHISPER_POLL', jobId: jobId });
        if (routeKey !== state.routeKey) return;
        if (!polled || !polled.ok) {
          throw new Error((polled && polled.error) || '读取转写进度失败');
        }
        const job = polled.job;
        if (job.status === 'error') throw new Error(job.error || '转写失败');
        if (job.status === 'done') {
          let text = String(job.text || '').trim();
          if (!text) throw new Error('没有识别到语音内容。');
          if (text.length > MAX_SUBTITLE_CHARS) {
            text = text.slice(0, MAX_SUBTITLE_CHARS) + '\n…（转写文本过长，已截断）';
          }
          state.text = text;
          state.subtitleSource = 'audio';
          state.langLabel = '本地 Whisper';
          state.qa = [];
          state.transcribing = false;
          state.audioUrl = '';
          showNotice('success', '转写完成，约 ' + text.length.toLocaleString() + ' 字。音频与中间文件已自动清理，转写文本只在本页面使用。');
          renderInfo();
          renderButtons();
          renderSummary();
          return;
        }
        showNotice('info', describeJob(job));
      }
    } catch (err) {
      if (routeKey !== state.routeKey) return;
      const message = (err && err.message) || '语音转写失败';
      showNotice('error', message, {
        label: '打开设置',
        onClick: openQuickSettings
      });
    } finally {
      if (routeKey === state.routeKey) {
        state.transcribing = false;
        state.audioUrl = '';
        renderButtons();
        renderInfo();
      }
    }
  }

  /* ------------------------------- 总结 ------------------------------- */

  function generateSummary() {
    if (state.paused || !state.text || state.summaryState === 'streaming' || state.transcribing) return;

    state.summaryBackup = state.summary
      ? {
          text: state.summary,
          mode: state.summaryMode,
          cached: state.summaryCached,
          saved: state.summarySaved
        }
      : null;
    state.summary = '';
    state.summaryMode = state.detailedMode ? 'detailed' : 'normal';
    state.summaryState = 'streaming';
    state.summaryStage = null;
    state.summaryCached = false;
    state.summarySaved = false;
    clearNotice();
    renderSummary();
    renderInfo();
    renderButtons();

    const routeKey = state.routeKey;
    let received = '';
    let port;
    try {
      port = chrome.runtime.connect({ name: 'vsa-ai' });
    } catch (e) {
      state.summaryState = 'idle';
      showNotice('error', '扩展已更新，请刷新页面后重试。');
      renderButtons();
      return;
    }
    state.port = port;

    port.onMessage.addListener((message) => {
      if (!message || routeKey !== state.routeKey) return;
      if (message.type === 'stage') {
        state.summaryStage = message;
        renderInfo();
      } else if (message.type === 'delta') {
        received += message.text || '';
        state.summary = received;
        scheduleSummaryRender();
      } else if (message.type === 'done') {
        finishSummary(received);
        try { port.disconnect(); } catch (e) { /* ignore */ }
      } else if (message.type === 'error') {
        failSummary(message);
        try { port.disconnect(); } catch (e) { /* ignore */ }
      }
    });

    port.onDisconnect.addListener(() => {
      if (routeKey !== state.routeKey) return;
      if (state.summaryState !== 'streaming') return;
      if (received.trim()) {
        finishSummary(received, '连接中断，总结可能不完整');
      } else {
        failSummary({ message: '与后台的连接中断，请重试。' });
      }
    });

    port.postMessage({
      type: 'start',
      kind: 'summary',
      payload: { title: state.title, text: state.text, detailed: state.summaryMode === 'detailed' }
    });
  }

  async function finishSummary(text, warning) {
    if (state.summaryState !== 'streaming') return;
    if (!String(text || '').trim()) {
      state.port = null;
      restoreSummaryBackup();
      state.summaryState = state.summary ? 'done' : 'idle';
      state.summaryStage = null;
      renderSummary();
      renderInfo();
      renderButtons();
      showNotice('error', 'DeepSeek 这次没有返回内容，请重试。');
      return;
    }
    state.summaryBackup = null;
    const bvid = state.bvid;
    const cid = state.cid;
    const site = state.site;
    const keySuffix = site === 'youtube' ? 'yt:' + bvid : cid;
    const title = state.title;
    const source = state.subtitleSource || 'subtitle';

    state.port = null;
    state.summaryState = 'done';
    state.summaryStage = null;
    state.summary = text;
    state.summarySaved = false;
    renderSummary();
    renderInfo();
    renderButtons();
    scrollBodyToBottom(false);

    if (warning) {
      showNotice('info', warning);
    }

    if (!text.trim()) return;
    const result = await sendMessage({
      type: 'SAVE_SUMMARY',
      payload: {
        bvid: bvid,
        cid: cid,
        keySuffix: keySuffix,
        site: site,
        videoId: bvid,
        title: title,
        summary: text,
        source: source,
        mode: state.summaryMode,
        textSig: textSignature(state.text)
      }
    });
    if (result && result.ok && state.cid === cid &&
        state.bvid === bvid && state.site === site) {
      state.summarySaved = true;
      renderInfo();
      if (!warning && state.summaryMode === 'detailed') {
        showNotice('info', '详细模式已生成约 ' + text.length.toLocaleString() + ' 字，已保存在本地，可在设置页查看或删除。');
      }
    }
  }

  function failSummary(message) {
    if (state.summaryState !== 'streaming') return;
    if (!state.summary) restoreSummaryBackup();
    state.port = null;
    state.summaryState = state.summary ? 'done' : 'idle';
    state.summaryStage = null;
    renderSummary();
    renderInfo();
    renderButtons();
    if (message && message.code === 'NO_KEY') {
      showNotice('error', message.message || '还没有配置 DeepSeek API Key。', {
        label: '打开设置',
        onClick: openQuickSettings
      });
    } else {
      showNotice('error', (message && message.message) || '生成总结失败，请重试。');
    }
  }

  function restoreSummaryBackup() {
    const backup = state.summaryBackup;
    state.summaryBackup = null;
    if (!backup) return;
    state.summary = backup.text;
    state.summaryMode = backup.mode || 'normal';
    state.summaryCached = backup.cached;
    state.summarySaved = backup.saved;
  }

  async function copySummary() {
    if (!state.summary) return;
    const original = els.copy.textContent;
    try {
      await navigator.clipboard.writeText(state.summary);
      els.copy.textContent = '已复制';
    } catch (e) {
      const area = document.createElement('textarea');
      area.value = state.summary;
      document.body.appendChild(area);
      area.select();
      try { document.execCommand('copy'); } catch (err) { /* ignore */ }
      area.remove();
      els.copy.textContent = '已复制';
    }
    setTimeout(() => { els.copy.textContent = original; }, 1500);
  }

  /* ------------------------------- 问答 ------------------------------- */

  function submitQuestion() {
    const question = els.input.value.trim();
    if (!question) return;
    els.input.value = '';
    els.input.style.height = 'auto';
    sendQuestion(question);
  }

  function askHistory() {
    return state.qa
      .filter((message) => message.role && message.content && !message.pending)
      .slice(-8)
      .map((message) => ({ role: message.role, content: message.content }));
  }

  function sendQuestion(question) {
    if (state.paused || !question || state.qaStreaming || state.transcribing) return;
    if (state.summaryState === 'streaming') {
      showNotice('info', '总结还在生成，稍等一下再提问。');
      return;
    }
    if (!state.text && !state.summary) {
      showNotice('info', '先读取字幕或完成语音转写，再提问。');
      return;
    }

    const history = askHistory();
    const routeKey = state.routeKey;
    state.qa.push({ role: 'user', content: question });
    const answer = { role: 'assistant', content: '', pending: true };
    state.qa.push(answer);
    state.qaStreaming = true;
    renderChat();
    renderButtons();
    scrollBodyToBottom(true);

    let port;
    try {
      port = chrome.runtime.connect({ name: 'vsa-ai' });
    } catch (e) {
      answer.pending = false;
      answer.failed = true;
      answer.content = '扩展已更新，请刷新页面后重试。';
      state.qaStreaming = false;
      renderChat();
      renderButtons();
      return;
    }
    state.port = port;

    port.onMessage.addListener((message) => {
      if (!message || routeKey !== state.routeKey) return;
      if (message.type === 'delta') {
        if (answer.pending) answer.pending = false;
        answer.content += message.text || '';
        scheduleChatRender();
        scrollBodyToBottom(false);
      } else if (message.type === 'done') {
        answer.pending = false;
        state.qaStreaming = false;
        if (!answer.content) answer.content = '（没有返回内容）';
        renderChat();
        renderButtons();
        try { port.disconnect(); } catch (e) { /* ignore */ }
      } else if (message.type === 'error') {
        answer.pending = false;
        answer.failed = true;
        if (message.code === 'NO_KEY') {
          answer.content = '还没有配置 DeepSeek API Key，请先在设置中填写。';
        } else {
          answer.content = answer.content
            ? answer.content + '\n\n（回答中断：' + (message.message || '请求失败') + '）'
            : '回答失败：' + (message.message || '请求失败');
        }
        state.qaStreaming = false;
        renderChat();
        renderButtons();
        try { port.disconnect(); } catch (e) { /* ignore */ }
      }
    });

    port.onDisconnect.addListener(() => {
      if (routeKey !== state.routeKey) return;
      if (!answer.pending) return;
      answer.pending = false;
      answer.failed = true;
      if (!answer.content) answer.content = '与后台的连接中断，请重试。';
      state.qaStreaming = false;
      renderChat();
      renderButtons();
    });

    port.postMessage({
      type: 'start',
      kind: 'qa',
      payload: {
        title: state.title,
        summary: state.summary,
        text: state.text,
        history: history,
        question: question
      }
    });
  }

  /* ------------------------- 详细模式 / 展开会话 ------------------------- */

  function toggleDetailedMode() {
    state.detailedMode = Boolean(els.detailedToggle.checked);
    sendMessage({ type: 'SAVE_SETTINGS', patch: { detailedMode: state.detailedMode } });
    if (state.summary) {
      showNotice(
        'info',
        state.detailedMode
          ? '详细模式已开启，重新生成即可得到更详细的笔记。'
          : '已切回普通模式，重新生成可恢复 3～6 条摘要。'
      );
    }
  }

  function onSummaryClick(event) {
    const button = event.target && event.target.closest ? event.target.closest('.expand-btn') : null;
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    const rawStart = button.getAttribute('data-time') || button.getAttribute('data-start');
    const rawEnd = button.getAttribute('data-end');
    if (rawStart === null) {
      showNotice('info', '这一段没有可定位的时间点，暂时无法展开。');
      return;
    }
    const start = Number(rawStart);
    const end = rawEnd === null ? null : Number(rawEnd);
    openExpand({
      start: Number.isFinite(start) ? start : null,
      end: Number.isFinite(end) ? end : null,
      label: button.getAttribute('data-label') || ''
    });
  }

  function openExpand(options) {
    if (state.paused || state.summaryState === 'streaming' || state.transcribing) return;
    if (!state.text && !state.summary) {
      showNotice('info', '先读取字幕或生成总结，再展开。');
      return;
    }
    const start = options && Number.isFinite(options.start) ? options.start : null;
    const end = options && Number.isFinite(options.end) ? options.end : null;
    const window = buildExpandWindow(start, end);
    const label = (options && options.label) || window.label;

    if (state.expand && state.expand.port) {
      try { state.expand.port.disconnect(); } catch (e) { /* ignore */ }
    }
    state.expand = newExpandSession();
    state.expand.open = true;
    state.expand.rangeLabel = label;
    state.expand.windowText = window.text;
    state.expand.summary = state.summary || '';
    renderExpand();

    const question = '请围绕 ' + label + ' 附近的内容展开讲讲：这一段在说什么？有哪些细节、数据、例子和结论？';
    sendExpandQuestion(question);
  }

  function renderExpand() {
    if (!els.expandLayer) return;
    const session = state.expand;
    const open = Boolean(session && session.open);
    els.expandLayer.hidden = !open;
    if (!open) return;

    els.expandTitle.textContent = '展开 ' + (session.rangeLabel || '');
    els.expandContext.textContent = '已带上该时间点附近约 ' +
      session.windowText.length.toLocaleString() + ' 字字幕' +
      (session.summary ? '与当前总结' : '') + '，可以继续追问。';
    els.expandChat.innerHTML = session.messages.map((message) => {
      const role = message.role === 'user' ? 'user' : 'assistant';
      const text = message.content || (message.pending ? '正在回答…' : '');
      const body = role === 'user' ? escapeHtml(text) : renderMarkdown(text);
      const classes = ['msg', role];
      if (message.failed) classes.push('failed');
      if (message.pending) classes.push('pending');
      return '<div class="' + classes.join(' ') + '">' + body + '</div>';
    }).join('');
    els.expandSend.disabled = session.streaming;
    els.expandInput.disabled = session.streaming;
    els.expandChat.scrollTop = els.expandChat.scrollHeight;
  }

  function scheduleExpandRender() {
    if (expandTimer) return;
    expandTimer = requestAnimationFrame(() => {
      expandTimer = 0;
      renderExpand();
    });
  }

  function closeExpand() {
    const session = state.expand;
    if (session && session.port) {
      try { session.port.disconnect(); } catch (e) { /* ignore */ }
    }
    state.expand = newExpandSession();
    renderExpand();
  }

  function sendExpandQuestion(question) {
    if (state.paused) return;
    const session = state.expand;
    if (!session || !session.open || session.streaming) return;
    if (!question) return;
    const routeKey = state.routeKey;
    const history = session.messages
      .filter((message) => message.role && message.content && !message.pending)
      .slice(-10)
      .map((message) => ({ role: message.role, content: message.content }));

    session.messages.push({ role: 'user', content: question });
    const answer = { role: 'assistant', content: '', pending: true };
    session.messages.push(answer);
    session.streaming = true;
    renderExpand();

    let port;
    try {
      port = chrome.runtime.connect({ name: 'vsa-ai' });
    } catch (e) {
      answer.pending = false;
      answer.failed = true;
      answer.content = '扩展已更新，请刷新页面后重试。';
      session.streaming = false;
      renderExpand();
      return;
    }
    session.port = port;

    const stale = () => routeKey !== state.routeKey || state.expand !== session;

    port.onMessage.addListener((message) => {
      if (!message || stale()) return;
      if (message.type === 'delta') {
        if (answer.pending) answer.pending = false;
        answer.content += message.text || '';
        scheduleExpandRender();
      } else if (message.type === 'done') {
        answer.pending = false;
        session.streaming = false;
        if (!answer.content) answer.content = '（没有返回内容）';
        renderExpand();
        try { port.disconnect(); } catch (e) { /* ignore */ }
      } else if (message.type === 'error') {
        answer.pending = false;
        answer.failed = true;
        if (message.code === 'NO_KEY') {
          answer.content = '还没有配置 DeepSeek API Key，请先在设置中填写。';
        } else {
          answer.content = answer.content
            ? answer.content + '\n\n（回答中断：' + (message.message || '请求失败') + '）'
            : '回答失败：' + (message.message || '请求失败');
        }
        session.streaming = false;
        renderExpand();
        try { port.disconnect(); } catch (e) { /* ignore */ }
      }
    });

    port.onDisconnect.addListener(() => {
      if (stale() || !answer.pending) return;
      answer.pending = false;
      answer.failed = true;
      if (!answer.content) answer.content = '与后台的连接中断，请重试。';
      session.streaming = false;
      renderExpand();
    });

    port.postMessage({
      type: 'start',
      kind: 'expand',
      payload: {
        title: state.title,
        summary: session.summary,
        windowText: session.windowText,
        rangeLabel: session.rangeLabel,
        history: history,
        question: question
      }
    });
  }

  function applyPaused(paused) {
    state.paused = paused === true;
    if (!host) return;
    if (state.paused) {
      closeQuickSettings();
      closeExpand();
      state.panelOpen = false;
      if (els.panel) els.panel.hidden = true;
      host.hidden = true;
      return;
    }
    host.hidden = false;
    applyRouteVisibility(Boolean(parseRoute()));
  }

  async function loadContentSettings() {
    try {
      const stored = await chrome.storage.local.get('settings');
      const settings = stored && stored.settings ? stored.settings : {};
      state.detailedMode = settings.detailedMode === true;
      if (els.detailedToggle) els.detailedToggle.checked = state.detailedMode;
      applyPaused(settings.paused === true);
    } catch (e) {
      // 读取失败时保持默认（普通模式、未暂停）
    }
  }

  /* ------------------------------ 路由与启动 ------------------------------ */

  function syncRoute() {
    const route = parseRoute();
    if (!route) {
      applyRouteVisibility(false);
      state.routeKey = '';
      return;
    }
    buildPanel();
    applyRouteVisibility(true);
    const key = route.key || (route.bvid + '#' + route.p);
    if (key === state.routeKey) return;
    state.routeKey = key;
    resetForVideo(route);
    renderInfo();
    renderSummary();
    renderChat();
    renderExpand();
    renderButtons();
    renderNotice();
    if (state.panelOpen) loadContext();
  }

  installPlayerBridge();
  loadContentSettings();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    const next = changes.settings.newValue || {};
    state.detailedMode = next.detailedMode === true;
    if (els.detailedToggle) els.detailedToggle.checked = state.detailedMode;
    applyPaused(next.paused === true);
  });

  const POLL_MS = 800;
  let lastHref = '';
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      syncRoute();
      return;
    }
    // 页面结构变化导致面板节点被移除时，重新挂载
    if (parseRoute() && (!host || !host.isConnected)) {
      buildPanel();
      applyRouteVisibility(true);
    }
  }, POLL_MS);

  /* -------------------------------- 样式 -------------------------------- */

  const PANEL_CSS = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    button { font-family: inherit; }
    .fab {
      position: fixed; right: 24px; bottom: 160px; width: 52px; height: 52px;
      border: 0; border-radius: 50%; cursor: pointer;
      background: linear-gradient(135deg, #00a1d6 0%, #2f6bff 100%);
      color: #fff; font-size: 14px; font-weight: 700; letter-spacing: .5px;
      box-shadow: 0 10px 26px rgba(0, 90, 214, .38);
      z-index: 2147483000; transition: transform .15s ease, box-shadow .15s ease;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .fab:hover { transform: translateY(-1px) scale(1.05); box-shadow: 0 14px 30px rgba(0, 90, 214, .45); }
    .panel {
      position: fixed; right: 24px; bottom: 24px;
      width: 392px; max-width: calc(100vw - 32px);
      height: min(660px, calc(100vh - 48px));
      display: flex; flex-direction: column;
      background: #15171c; color: #e9edf2;
      border: 1px solid rgba(255, 255, 255, .08); border-radius: 16px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, .55);
      z-index: 2147483001; overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 13px; line-height: 1.65;
    }
    .panel[hidden], .fab[hidden], .notice[hidden], .chips[hidden], .qs-layer[hidden] { display: none !important; }
    .head {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 12px 14px; border-bottom: 1px solid rgba(255, 255, 255, .07);
      background: linear-gradient(180deg, rgba(47, 107, 255, .10), transparent);
    }
    .brand { display: flex; align-items: center; gap: 9px; min-width: 0; }
    .logo {
      width: 30px; height: 30px; border-radius: 9px; flex: 0 0 auto;
      display: flex; align-items: center; justify-content: center;
      background: linear-gradient(135deg, #00a1d6, #2f6bff);
      font-size: 12px; font-weight: 700; color: #fff;
    }
    .brand-text { display: flex; flex-direction: column; min-width: 0; }
    .brand-name { font-size: 13px; font-weight: 600; letter-spacing: .2px; }
    .brand-sub { font-size: 10.5px; color: #7f8898; }
    .head-actions { display: flex; gap: 6px; flex: 0 0 auto; }
    .icon-btn {
      background: transparent; border: 1px solid rgba(255, 255, 255, .1);
      color: #aeb7c6; border-radius: 7px; padding: 4px 9px; font-size: 11.5px;
      cursor: pointer; transition: all .15s ease;
    }
    .icon-btn:hover { color: #fff; border-color: rgba(255, 255, 255, .28); }
    .body { flex: 1; min-height: 0; overflow-y: auto; padding: 12px 14px 4px; }
    .body::-webkit-scrollbar { width: 6px; }
    .body::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, .14); border-radius: 3px; }
    .video-card {
      background: rgba(255, 255, 255, .04); border: 1px solid rgba(255, 255, 255, .05);
      border-radius: 10px; padding: 9px 11px;
    }
    .video-title {
      font-size: 12.5px; font-weight: 600; color: #eef2f7;
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
      word-break: break-word;
    }
    .video-meta { margin-top: 3px; font-size: 11px; color: #828b9b; }
    .sub-actions { display: flex; justify-content: flex-end; margin-top: 5px; }
    .link-btn {
      background: none; border: 0; padding: 2px 0; cursor: pointer;
      color: #6fa8ff; font-size: 11px; font-family: inherit;
    }
    .link-btn:hover:not(:disabled) { text-decoration: underline; }
    .link-btn:disabled { opacity: .45; cursor: not-allowed; }
    .notice {
      margin-top: 10px; padding: 8px 10px; border-radius: 9px;
      font-size: 11.5px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
      word-break: break-word;
    }
    .notice-text { flex: 1; min-width: 140px; overflow-wrap: anywhere; }
    .notice.info { background: rgba(0, 161, 214, .12); color: #8fd6ea; }
    .notice.error { background: rgba(255, 90, 90, .12); color: #ffabab; }
    .notice.success { background: rgba(52, 199, 123, .12); color: #93e3b4; }
    .section { margin-top: 14px; }
    .section-head {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      font-size: 12px; font-weight: 600; color: #cdd5e0; margin-bottom: 6px;
    }
    .section-hint { font-size: 10.5px; font-weight: 400; color: #75808f; text-align: right; }
    .summary { font-size: 12.5px; color: #d8dee8; word-break: break-word; }
    .summary.placeholder { color: #7d8797; }
    .summary.streaming::after {
      content: '▍'; color: #4f8cff; margin-left: 2px;
      animation: vsa-blink 1s steps(1) infinite;
    }
    @keyframes vsa-blink { 0%, 49% { opacity: 1; } 50%, 100% { opacity: 0; } }
    .summary p { margin: 5px 0; }
    .summary h1, .summary h2, .summary h3, .summary h4 {
      font-size: 12.5px; font-weight: 600; color: #eef2f7; margin: 11px 0 4px;
    }
    .summary h1:first-child, .summary h2:first-child, .summary h3:first-child { margin-top: 2px; }
    .summary ul { margin: 4px 0; padding-left: 17px; }
    .summary li { margin: 2px 0; }
    .summary code {
      background: rgba(255, 255, 255, .09); border-radius: 4px; padding: 1px 4px;
      font-family: Consolas, Monaco, monospace; font-size: 11.5px;
    }
    .summary pre {
      background: #0e1014; border: 1px solid rgba(255, 255, 255, .06);
      border-radius: 7px; padding: 8px 10px; overflow-x: auto; margin: 6px 0;
    }
    .summary pre code { background: none; padding: 0; }
    .summary blockquote {
      margin: 6px 0; padding-left: 9px; border-left: 2px solid #2f6bff; color: #aab4c3;
    }
    .row { display: flex; gap: 8px; margin-top: 9px; }
    .btn {
      border: 1px solid rgba(255, 255, 255, .12); background: rgba(255, 255, 255, .06);
      color: #dfe6f0; border-radius: 8px; padding: 6px 12px; font-size: 12px;
      cursor: pointer; transition: all .15s ease; line-height: 1.4;
    }
    .btn:hover:not(:disabled) { border-color: rgba(255, 255, 255, .3); }
    .btn:disabled { opacity: .45; cursor: not-allowed; }
    .btn.primary {
      background: linear-gradient(135deg, #00a1d6, #2f6bff); border-color: transparent;
      color: #fff; font-weight: 600;
    }
    .btn.primary:hover:not(:disabled) { filter: brightness(1.08); }
    .btn.ghost { background: transparent; color: #aab4c3; }
    .btn.small { padding: 3px 9px; font-size: 11px; border-radius: 6px; }
    .mini-check {
      display: flex; align-items: center; gap: 5px; margin-left: auto;
      font-size: 11px; color: #8b95a5; cursor: pointer; user-select: none;
    }
    .mini-check input { width: 13px; height: 13px; margin: 0; accent-color: #2f6bff; cursor: pointer; }
    .time-ref { color: #6fa8ff; font-variant-numeric: tabular-nums; }
    .expand-btn {
      margin-left: 4px; padding: 0 5px; border-radius: 5px; line-height: 16px;
      border: 1px solid rgba(47, 107, 255, .35); background: rgba(47, 107, 255, .12);
      color: #9cbcff; font-size: 10px; cursor: pointer; vertical-align: baseline;
    }
    .expand-btn:hover { background: rgba(47, 107, 255, .24); color: #d5e3ff; }
    .sum-sections { margin-top: 6px; }
    .sum-sec {
      margin: 7px 0; border: 1px solid rgba(255, 255, 255, .07); border-radius: 8px;
      background: rgba(255, 255, 255, .025); overflow: hidden;
    }
    .sum-sec > summary {
      display: flex; align-items: center; gap: 6px; cursor: pointer;
      padding: 6px 9px; font-size: 11.5px; color: #b9c4d4; list-style: none;
    }
    .sum-sec > summary::-webkit-details-marker { display: none; }
    .sum-sec > summary::before {
      content: '▸'; color: #6fa8ff; font-size: 10px; transition: transform .15s ease;
    }
    .sum-sec[open] > summary::before { transform: rotate(90deg); }
    .seg-range { flex: 1; min-width: 0; font-weight: 600; color: #cfe0ff; }
    .sum-sec-body { padding: 0 10px 8px; font-size: 12px; }
    .sum-sec-body p { margin: 4px 0; }
    .sum-sec-body ul { margin: 3px 0; padding-left: 16px; }
    .expand-layer {
      position: absolute; inset: 0; z-index: 6; display: flex;
      background: rgba(8, 10, 14, .72);
    }
    .expand-layer[hidden] { display: none !important; }
    .expand-box {
      margin: auto; width: calc(100% - 24px); max-height: calc(100% - 24px);
      display: flex; flex-direction: column; overflow: hidden;
      background: #181b21; border: 1px solid rgba(255, 255, 255, .1);
      border-radius: 12px; box-shadow: 0 18px 48px rgba(0, 0, 0, .5);
    }
    .expand-head {
      display: flex; align-items: center; gap: 8px; padding: 8px 10px;
      border-bottom: 1px solid rgba(255, 255, 255, .07);
    }
    .expand-title { flex: 1; min-width: 0; font-size: 12.5px; font-weight: 600; color: #eef2f7; }
    .expand-context {
      padding: 6px 10px; font-size: 10.5px; line-height: 1.5; color: #7f8898;
      border-bottom: 1px solid rgba(255, 255, 255, .06); max-height: 58px; overflow-y: auto;
    }
    .expand-chat {
      flex: 1; min-height: 120px; overflow-y: auto; padding: 10px;
      display: flex; flex-direction: column; gap: 8px;
    }
    .expand-chat::-webkit-scrollbar { width: 6px; }
    .expand-chat::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, .14); border-radius: 3px; }
    .expand-composer {
      display: flex; gap: 6px; align-items: flex-end; padding: 8px 10px;
      border-top: 1px solid rgba(255, 255, 255, .07); background: #13151a;
    }
    #expand-input {
      flex: 1; min-height: 32px; max-height: 80px; resize: none;
      background: #0f1116; border: 1px solid rgba(255, 255, 255, .1); border-radius: 9px;
      color: #e9edf2; padding: 6px 9px; font-size: 12.5px; line-height: 1.5;
      font-family: inherit; outline: none;
    }
    #expand-input:focus { border-color: rgba(47, 107, 255, .65); }
    #expand-input::placeholder { color: #66707f; }
    #expand-input:disabled { opacity: .55; }
    #expand-send { padding: 6px 12px; flex: 0 0 auto; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
    .chip {
      border: 1px solid rgba(255, 255, 255, .1); background: rgba(255, 255, 255, .04);
      color: #9fa9b8; border-radius: 999px; padding: 3px 10px; font-size: 11px;
      cursor: pointer; transition: all .15s ease; max-width: 100%;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .chip:hover { color: #dfe6f0; border-color: rgba(47, 107, 255, .55); background: rgba(47, 107, 255, .12); }
    .chat { display: flex; flex-direction: column; gap: 8px; }
    .msg {
      max-width: 88%; padding: 7px 11px; border-radius: 11px;
      font-size: 12.5px; word-break: break-word;
    }
    .msg.user {
      align-self: flex-end; background: #2f6bff; color: #fff;
      border-bottom-right-radius: 3px; white-space: pre-wrap;
    }
    .msg.assistant {
      align-self: flex-start; background: rgba(255, 255, 255, .055);
      border: 1px solid rgba(255, 255, 255, .05); border-bottom-left-radius: 3px;
      color: #d8dee8;
    }
    .msg.assistant p { margin: 4px 0; }
    .msg.assistant p:first-child { margin-top: 0; }
    .msg.assistant p:last-child { margin-bottom: 0; }
    .msg.assistant ul { margin: 4px 0; padding-left: 16px; }
    .msg.assistant code {
      background: rgba(255, 255, 255, .1); border-radius: 4px; padding: 0 4px;
      font-family: Consolas, Monaco, monospace; font-size: 11.5px;
    }
    .msg.pending { color: #8b95a5; }
    .msg.failed { border-color: rgba(255, 90, 90, .35); }
    .composer {
      display: flex; gap: 8px; align-items: flex-end;
      padding: 9px 12px; border-top: 1px solid rgba(255, 255, 255, .07);
      background: #13151a;
    }
    #input {
      flex: 1; min-height: 34px; max-height: 96px; resize: none;
      background: #0f1116; border: 1px solid rgba(255, 255, 255, .1); border-radius: 9px;
      color: #e9edf2; padding: 7px 10px; font-size: 12.5px; line-height: 1.5;
      font-family: inherit; outline: none; transition: border-color .15s ease;
    }
    #input:focus { border-color: rgba(47, 107, 255, .65); }
    #input::placeholder { color: #66707f; }
    #input:disabled { opacity: .55; }
    .send { padding: 7px 14px; flex: 0 0 auto; }
    .foot {
      padding: 0 14px 9px; font-size: 10px; color: #626c7b; text-align: center;
      background: #13151a;
    }
    @media (max-width: 480px) {
      .panel { right: 8px; bottom: 8px; width: calc(100vw - 16px); height: calc(100vh - 16px); }
      .fab { right: 16px; bottom: 110px; }
    }
  `;

  // YouTube 是 SPA：URL 轮询之外，再监听它自己的导航事件，尽快切换视频上下文
  document.addEventListener('yt-navigate-finish', () => syncRoute());
  window.addEventListener('yt-page-data-updated', () => syncRoute());

  syncRoute();
})();
