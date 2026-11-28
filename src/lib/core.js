/**
 * 共享纯逻辑：字幕解析、文本分块、提示词构造。
 * 不依赖 chrome / DOM，内容脚本（经典脚本）与后台 Service Worker（模块导入）共用。
 */
var VSA_CORE = (function () {
  'use strict';

  var SUMMARY_SYSTEM_PROMPT = [
    '你是一位严谨的视频内容分析师。用户会提供 B 站视频的字幕文本（带 [分:秒] 时间戳，可能存在语音识别错误、口语重复或标点缺失）。',
    '',
    '要求：',
    '1. 只依据字幕内容作答，不要引入字幕之外的事实，也不要猜测。',
    '2. 若字幕信息不完整或识别质量较差，请在末尾用一句话说明。',
    '3. 使用简体中文，语言精炼，不要写空话和套话。',
    '4. 严格按以下 Markdown 结构输出（标题原样保留）：',
    '### 一句话概括',
    '### 核心要点',
    '- 3～6 条，每条包含关键信息、数据、观点或论证；能定位到时间点的，附 [12:30]',
    '### 值得注意的结论',
    '- 视频中的结论、建议或反直觉观点；没有则写“无明显结论”',
    '### 适合谁看',
    '- 一句话'
  ].join('\n');

  var CHUNK_SYSTEM_PROMPT = [
    '你是一位视频内容分析师。用户会给出一个长视频字幕的其中一段（带 [分:秒] 时间戳）。',
    '请只依据该段内容，提炼其中的关键信息、观点、数据、案例与结论，用简体中文输出 3～8 条要点，每条附时间点（如 [12:30]）。',
    '不要写开场白、不要总结成文章，只输出要点列表。'
  ].join('\n');

  var MERGE_SYSTEM_PROMPT = [
    '你是一位严谨的视频内容分析师。用户会给出同一个长视频各段的要点笔记。',
    '请合并成一份完整总结：删除重复内容、保留关键时间点、不要新增字幕之外的信息。',
    '使用简体中文，严格按以下 Markdown 结构输出（标题原样保留）：',
    '### 一句话概括',
    '### 核心要点',
    '- 3～6 条，必要时附 [12:30]',
    '### 值得注意的结论',
    '- 没有明显结论则写“无明显结论”',
    '### 适合谁看',
    '- 一句话'
  ].join('\n');

  var QA_SYSTEM_PROMPT = [
    '你是一个视频问答助手，用户正在观看一个 B 站视频。下面会提供视频总结与相关字幕片段。',
    '回答规则：',
    '1. 字幕和总结里有的内容优先：先给结论，再给依据；能引用时间点时写成 [12:30]。',
    '2. 视频里的具体细节（人物、数据、观点、事件）必须以字幕为准；字幕没有提到的，直接说明“字幕中没有提到”，不要当成视频内容。',
    '3. 字幕不足以回答时，可以用你自己的知识补充解释、背景、概念或推论，但补充内容必须单独成段，并以“以下是补充知识，不是视频里的内容：”开头，不能把补充知识说成视频里讲过。',
    '4. 用简体中文，控制在 200 字以内，除非用户要求展开。',
    '5. 问题与视频完全无关时，简短说明并引导用户回到视频内容。'
  ].join('\n');

  var DETAILED_SUMMARY_SYSTEM_PROMPT = [
    '你是一位严谨的视频内容分析师。用户会提供 B 站视频的完整字幕（带 [分:秒] 时间戳，可能存在识别错误、口语重复或标点缺失）。',
    '',
    '要求：',
    '1. 只依据字幕内容作答，不要引入字幕之外的事实，也不要猜测。',
    '2. 使用简体中文，语言准确具体，不要写空话和套话。',
    '3. 输出详细笔记：要点更多、每条 2～4 句，尽量保留 [12:30] 这样的时间点。',
    '4. 若字幕信息不完整或识别质量较差，请在末尾用一句话说明。',
    '5. 严格按以下 Markdown 结构输出（标题原样保留）：',
    '### 总览',
    '- 用 2～4 句话概括视频主题、结构和最重要的结论',
    '### 核心要点',
    '- 8～15 条；每条包含关键信息、数据、案例、论证或结论，每条 2～4 句，能定位到时间点的附 [12:30]',
    '### 值得注意的结论',
    '- 视频中的结论、建议或反直觉观点；没有则写“无明显结论”',
    '### 适合谁看',
    '- 一句话'
  ].join('\n');

  var DETAILED_CHUNK_SYSTEM_PROMPT = [
    '你是一位视频内容分析师。用户会给出一个长视频字幕的其中一段（带 [分:秒] 时间戳）。',
    '请只依据该段内容，输出 3～8 条详细笔记：每条 1～3 句，保留关键时间点（如 [12:30]），写清细节、数据、例子与结论。',
    '不要写开场白、不要写成段落文章，只输出 Markdown 要点列表。'
  ].join('\n');

  var DETAILED_OVERVIEW_SYSTEM_PROMPT = [
    '你是一位严谨的视频内容分析师。用户会给出同一个长视频各段的详细笔记。',
    '请只依据这些笔记，写一份给人快速浏览的顶部总览，不要新增字幕之外的信息。',
    '使用简体中文，严格按以下 Markdown 结构输出（标题原样保留）：',
    '### 总览',
    '- 用 2～4 句话概括视频主题、整体结构和最重要的结论',
    '### 值得注意的结论',
    '- 2～4 条整个视频最值得注意的结论、建议或反直觉观点；没有则写“无明显结论”',
    '不要复述各段的具体细节。'
  ].join('\n');

  var EXPAND_SYSTEM_PROMPT = [
    '你是一个视频内容讲解助手。用户点击了视频总结中的某个时间点，想深入了解那一段。',
    '下面会提供视频总结，以及该时间点附近的字幕片段。',
    '回答规则：',
    '1. 这一段的具体内容（人物、数据、观点、例子、与前后文的关系）以提供的总结与字幕片段为准；能引用时间点时写成 [12:30]。',
    '2. 字幕没有提到的视频细节，要明确说“字幕中没有提到”，不要猜测或编造。',
    '3. 需要背景、概念解释或推论时，可以用你自己的知识补充，但补充内容必须单独成段，并以“以下是补充知识，不是视频里的内容：”开头，不能把补充知识说成视频里讲过。',
    '4. 先说明这一段在讲什么，再展开细节；用简体中文，先给结论再展开，条理清晰；默认 200～400 字，用户要求更多时再详细。',
    '5. 用户追问的内容超出片段范围时，说明可能需要查看其他时间段。'
  ].join('\n');

  var STOP_TERMS = [
    '什么', '怎么', '为什么', '这个', '那个', '视频', '里面', '一下', '可以', '以及', '哪些',
    '是否', '多少', '如何', '内容', '总结', '讲了', '说的', '就是', '还是', '或者', '因为',
    '所以', '但是', '如果', '时候', '一个', '一种', '一些', '其中', '主要', '具体', '有没',
    '是不', '不是', '我们', '你们', '他们', '她们', '它们', '自己', '这样', '那样', '然后',
    '问题', '提到', '作者', 'up主', 'UP主'
  ];

  var DEFAULT_CUSTOM_BASE_URL = 'https://api.apiget.store/v1';

  function providerLabel(provider) {
    return provider === 'custom' ? '自定义模型服务' : 'DeepSeek';
  }

  function normalizeBaseUrl(value) {
    var text = String(value || '').trim();
    return text ? text.replace(/\/+$/, '') : '';
  }

  /**
   * 把统一设置解析成当前使用的提供方配置。
   * DeepSeek 固定请求官方地址；自定义提供方使用用户填写的 Base URL。
   */
  function resolveProviderSettings(settings) {
    var source = settings && typeof settings === 'object' ? settings : {};
    if (source.provider === 'custom') {
      return {
        provider: 'custom',
        label: providerLabel('custom'),
        apiKey: String(source.customApiKey || '').trim(),
        model: String(source.customModel || '').trim(),
        baseUrl: normalizeBaseUrl(source.customBaseUrl) || DEFAULT_CUSTOM_BASE_URL
      };
    }
    return {
      provider: 'deepseek',
      label: providerLabel('deepseek'),
      apiKey: String(source.deepseekApiKey || '').trim(),
      model: String(source.model || '').trim() || 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com'
    };
  }

  function normalizeCues(body) {
    var list = body && Array.isArray(body.body) ? body.body : [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item || typeof item.content !== 'string') continue;
      var content = item.content.replace(/\s+/g, ' ').trim();
      if (!content) continue;
      out.push({
        from: Number(item.from) || 0,
        to: Number(item.to) || 0,
        content: content
      });
    }
    return out;
  }

  function formatTime(seconds) {
    var total = Math.max(0, Math.floor(Number(seconds) || 0));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    var mm = String(m).padStart(2, '0');
    var ss = String(s).padStart(2, '0');
    return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
  }

  /** 把 [12:30] / [1:02:30] 这样的时间标签转成秒；无法解析返回 null */
  function parseTimeLabel(label) {
    var parts = String(label || '').trim().split(':');
    if (parts.length !== 2 && parts.length !== 3) return null;
    var numbers = [];
    for (var i = 0; i < parts.length; i++) {
      var value = Number(parts[i]);
      if (!isFinite(value) || value < 0) return null;
      numbers.push(value);
    }
    if (parts.length === 2) return numbers[0] * 60 + numbers[1];
    return numbers[0] * 3600 + numbers[1] * 60 + numbers[2];
  }

  /** 取一段带时间戳文本的首尾时间范围，用于分段笔记的时间轴标签 */
  function extractTimeRange(text) {
    var lines = String(text || '').split('\n');
    var times = [];
    for (var i = 0; i < lines.length; i++) {
      var match = lines[i].match(/^\[(\d{1,2}:\d{2}(?::\d{2})?)\]/);
      if (!match) continue;
      var seconds = parseTimeLabel(match[1]);
      if (seconds !== null) times.push(seconds);
    }
    if (!times.length) return null;
    return {
      start: times[0],
      end: times[times.length - 1],
      startLabel: formatTime(times[0]),
      endLabel: formatTime(times[times.length - 1])
    };
  }

  /**
   * 把字幕 cue 列表合并成带时间戳的文本；相邻同文去重，按长度控制上限。
   */
  function cuesToText(cues, options) {
    var maxChars = (options && options.maxChars) || 120000;
    var lines = [];
    var buffer = '';
    var bufferStart = 0;
    var lastContent = null;
    var lastEnd = 0;

    function flush() {
      if (!buffer) return;
      lines.push('[' + formatTime(bufferStart) + '] ' + buffer);
      buffer = '';
    }

    for (var i = 0; i < cues.length; i++) {
      var cue = cues[i];
      if (!cue || !cue.content) continue;
      if (cue.content === lastContent) continue;
      lastContent = cue.content;
      if (buffer && cue.from - lastEnd >= 20) flush();
      if (!buffer) bufferStart = cue.from;
      buffer += (buffer ? ' ' : '') + cue.content;
      lastEnd = cue.to || cue.from;
      if (buffer.length >= 90) flush();
    }
    flush();

    var result = '';
    for (var j = 0; j < lines.length; j++) {
      if (result.length + lines[j].length + 1 > maxChars) {
        return result + '\n…（字幕过长，已截断）';
      }
      result += (result ? '\n' : '') + lines[j];
    }
    return result;
  }

  function estimateTokens(text) {
    if (!text) return 0;
    // DeepSeek 中文约 0.6 token/字，这里做粗略估算用于界面展示
    return Math.ceil(String(text).length * 0.6);
  }

  function splitIntoChunks(text, maxChars) {
    var size = maxChars || 12000;
    var lines = String(text || '').split('\n');
    var chunks = [];
    var current = '';

    function pushCurrent() {
      if (current.trim()) chunks.push(current);
      current = '';
    }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line) continue;
      if (line.length > size) {
        pushCurrent();
        for (var p = 0; p < line.length; p += size) {
          chunks.push(line.slice(p, p + size));
        }
        continue;
      }
      if (current.length + line.length + 1 > size) pushCurrent();
      current += (current ? '\n' : '') + line;
    }
    pushCurrent();
    return chunks.length ? chunks : [''];
  }

  function countOccurrences(text, term) {
    var count = 0;
    var from = 0;
    while (count < 5) {
      var idx = text.indexOf(term, from);
      if (idx === -1) break;
      count += 1;
      from = idx + term.length;
    }
    return count;
  }

  function queryTerms(query) {
    var text = String(query || '');
    var terms = [];
    var seen = {};
    var cjkRuns = text.match(/[\u4e00-\u9fa5]+/g) || [];

    for (var i = 0; i < cjkRuns.length; i++) {
      var run = cjkRuns[i];
      if (run.length >= 2 && run.length <= 8) addTerm(run);
      for (var j = 0; j + 2 <= run.length; j++) addTerm(run.slice(j, j + 2));
    }
    var words = text.toLowerCase().match(/[a-z0-9]{2,}/g) || [];
    for (var k = 0; k < words.length; k++) addTerm(words[k]);

    function addTerm(term) {
      if (!term || term.length < 2) return;
      if (STOP_TERMS.indexOf(term) !== -1) return;
      if (seen[term]) return;
      seen[term] = true;
      terms.push(term);
    }

    return terms.slice(0, 24);
  }

  function takeFirst(chunks, maxChars) {
    var picked = [];
    var total = 0;
    for (var i = 0; i < chunks.length; i++) {
      if (total + chunks[i].length > maxChars) break;
      picked.push(chunks[i]);
      total += chunks[i].length;
    }
    if (!picked.length && chunks.length) picked.push(chunks[0].slice(0, maxChars));
    return picked.join('\n\n');
  }

  /**
   * 按关键词重合度为问题挑选最相关的字幕片段，控制送入模型的内容长度。
   */
  function selectRelevantChunks(chunks, query, maxChars) {
    var limit = maxChars || 30000;
    var terms = queryTerms(query);
    if (!terms.length) return takeFirst(chunks, limit);

    var scored = [];
    for (var i = 0; i < chunks.length; i++) {
      var chunk = chunks[i];
      var score = 0;
      for (var t = 0; t < terms.length; t++) {
        var hit = countOccurrences(chunk, terms[t]);
        if (hit) score += hit * (terms[t].length >= 3 ? 3 : 2);
      }
      if (score > 0) scored.push({ index: i, chunk: chunk, score: score });
    }

    if (!scored.length) return takeFirst(chunks, limit);

    scored.sort(function (a, b) { return b.score - a.score; });

    var picked = [];
    var total = 0;
    for (var s = 0; s < scored.length && picked.length < 6; s++) {
      if (total + scored[s].chunk.length > limit) continue;
      picked.push(scored[s]);
      total += scored[s].chunk.length;
    }
    if (!picked.length) return takeFirst(chunks, limit);

    picked.sort(function (a, b) { return a.index - b.index; });
    return picked.map(function (item) { return item.chunk; }).join('\n\n');
  }

  function buildSummaryMessages(input) {
    var title = input.title || '未命名视频';
    var text = input.text || '';
    return [
      { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
      {
        role: 'user',
        content: '视频标题：' + title + '\n\n以下是该视频的完整字幕（带时间戳）：\n\n' + text + '\n\n请按要求总结这个视频。'
      }
    ];
  }

  function buildChunkSummaryMessages(input) {
    var title = input.title || '未命名视频';
    return [
      { role: 'system', content: CHUNK_SYSTEM_PROMPT },
      {
        role: 'user',
        content: '视频标题：' + title + '\n这是第 ' + input.index + '/' + input.total + ' 段字幕：\n\n' + input.text
      }
    ];
  }

  function buildMergeMessages(input) {
    var notes = (input.notes || []).map(function (note, i) {
      return '第 ' + (i + 1) + ' 段要点：\n' + note;
    }).join('\n\n');
    return [
      { role: 'system', content: MERGE_SYSTEM_PROMPT },
      {
        role: 'user',
        content: '视频标题：' + (input.title || '未命名视频') + '\n\n' + notes + '\n\n请合并成一份完整总结。'
      }
    ];
  }

  function buildDetailedSummaryMessages(input) {
    return [
      { role: 'system', content: DETAILED_SUMMARY_SYSTEM_PROMPT },
      {
        role: 'user',
        content: '视频标题：' + (input.title || '未命名视频') +
          '\n\n以下是该视频的完整字幕（带时间戳）：\n\n' + (input.text || '') +
          '\n\n请输出详细笔记。'
      }
    ];
  }

  function buildDetailedChunkMessages(input) {
    return [
      { role: 'system', content: DETAILED_CHUNK_SYSTEM_PROMPT },
      {
        role: 'user',
        content: '视频标题：' + (input.title || '未命名视频') +
          '\n这是第 ' + input.index + '/' + input.total + ' 段字幕：\n\n' + (input.text || '') +
          '\n\n请输出这一段的 3～8 条详细笔记。'
      }
    ];
  }

  function buildDetailedOverviewMessages(input) {
    var notes = (input.notes || []).map(function (note, i) {
      return '第 ' + (i + 1) + ' 段笔记：\n' + note;
    }).join('\n\n');
    return [
      { role: 'system', content: DETAILED_OVERVIEW_SYSTEM_PROMPT },
      {
        role: 'user',
        content: '视频标题：' + (input.title || '未命名视频') + '\n\n' + notes +
          '\n\n请写出顶部总览与最值得注意的结论。'
      }
    ];
  }

  function buildExpandMessages(input) {
    var parts = [
      EXPAND_SYSTEM_PROMPT,
      '',
      '视频标题：' + (input.title || '未命名视频')
    ];
    if (input.rangeLabel) parts.push('', '用户关注的时间段：' + input.rangeLabel);
    if (input.summary) {
      parts.push('', '【当前视频总结】', input.summary);
    }
    parts.push('', '【该时间点附近的字幕片段】', input.windowText || '（无）');

    var messages = [{ role: 'system', content: parts.join('\n') }];
    var history = Array.isArray(input.history) ? input.history.slice(-10) : [];
    for (var i = 0; i < history.length; i++) {
      var item = history[i];
      if (!item || !item.content) continue;
      if (item.role !== 'user' && item.role !== 'assistant') continue;
      messages.push({ role: item.role, content: String(item.content) });
    }
    messages.push({ role: 'user', content: String(input.question || '') });
    return messages;
  }

  function buildQaMessages(input) {
    var parts = [
      QA_SYSTEM_PROMPT,
      '',
      '视频标题：' + (input.title || '未命名视频')
    ];
    if (input.summary) {
      parts.push('', '【视频总结】', input.summary);
    }
    parts.push('', '【相关字幕片段】', input.corpus || '（无）');

    var messages = [{ role: 'system', content: parts.join('\n') }];
    var history = Array.isArray(input.history) ? input.history.slice(-8) : [];
    for (var i = 0; i < history.length; i++) {
      var item = history[i];
      if (!item || !item.content) continue;
      if (item.role !== 'user' && item.role !== 'assistant') continue;
      messages.push({ role: item.role, content: String(item.content) });
    }
    messages.push({ role: 'user', content: String(input.question || '') });
    return messages;
  }

  return {
    DEFAULT_MODEL: 'deepseek-flash',
    DEFAULT_CUSTOM_BASE_URL: DEFAULT_CUSTOM_BASE_URL,
    providerLabel: providerLabel,
    normalizeBaseUrl: normalizeBaseUrl,
    resolveProviderSettings: resolveProviderSettings,
    normalizeCues: normalizeCues,
    formatTime: formatTime,
    parseTimeLabel: parseTimeLabel,
    extractTimeRange: extractTimeRange,
    cuesToText: cuesToText,
    estimateTokens: estimateTokens,
    splitIntoChunks: splitIntoChunks,
    selectRelevantChunks: selectRelevantChunks,
    buildSummaryMessages: buildSummaryMessages,
    buildChunkSummaryMessages: buildChunkSummaryMessages,
    buildMergeMessages: buildMergeMessages,
    buildDetailedSummaryMessages: buildDetailedSummaryMessages,
    buildDetailedChunkMessages: buildDetailedChunkMessages,
    buildDetailedOverviewMessages: buildDetailedOverviewMessages,
    buildQaMessages: buildQaMessages,
    buildExpandMessages: buildExpandMessages
  };
})();

globalThis.VSA_CORE = VSA_CORE;
