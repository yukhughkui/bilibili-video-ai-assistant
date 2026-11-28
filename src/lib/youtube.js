/**
 * YouTube 适配工具：URL 识别、字幕轨选择、字幕内容归一化。
 * 以经典脚本形式在内容脚本中加载，挂到 globalThis.VSAYouTube。
 * 这里只做纯解析，不读取 Cookie、不访问页面私有状态。
 */
var VSAYouTube = (function () {
  'use strict';

  function parseVideoId(href) {
    try {
      var url = new URL(href);
      var host = String(url.hostname || '').toLowerCase();
      if (host === 'youtu.be') {
        var shortId = url.pathname.replace(/^\/+/, '').split('/')[0];
        return /^[0-9A-Za-z_-]{6,}$/.test(shortId) ? { videoId: shortId } : null;
      }
      if (!/(^|\.)youtube\.com$/.test(host)) return null;

      var id = '';
      if (url.pathname === '/watch') {
        id = url.searchParams.get('v') || '';
      } else {
        var match = url.pathname.match(/^\/(?:live|shorts|embed)\/([0-9A-Za-z_-]{6,})/);
        if (match) id = match[1];
      }
      if (!/^[0-9A-Za-z_-]{6,}$/.test(id)) return null;
      return { videoId: id };
    } catch (e) {
      return null;
    }
  }

  function captionScore(track) {
    if (!track || !track.baseUrl) return -1;
    var lang = String(track.languageCode || '').toLowerCase();
    var manual = String(track.kind || '').toLowerCase() !== 'asr';
    var score = manual ? 100 : 40;
    if (/^zh/.test(lang)) score += 30;
    else if (/^en/.test(lang)) score += 20;
    if (track.isTranslatable) score += 1;
    return score;
  }

  /** 从 YouTube 字幕轨中挑一条：人工字幕优先，其次中文、英文，最后 ASR。 */
  function pickCaption(tracks) {
    if (!Array.isArray(tracks) || !tracks.length) return null;
    var best = null;
    var bestScore = -1;
    for (var i = 0; i < tracks.length; i += 1) {
      var score = captionScore(tracks[i]);
      if (score > bestScore) {
        best = tracks[i];
        bestScore = score;
      }
    }
    return best;
  }

  /** 在 timedtext 地址上强制使用 json3；失败时原样返回。 */
  function withJson3(url) {
    try {
      var value = String(url || '');
      if (value.indexOf('//') === 0) value = 'https:' + value;
      else if (value.charAt(0) === '/') value = 'https://www.youtube.com' + value;
      var parsed = new URL(value);
      parsed.searchParams.set('fmt', 'json3');
      return parsed.toString();
    } catch (e) {
      return url;
    }
  }

  function decodeEntities(value) {
    return String(value || '')
      .replace(/&#x([0-9a-f]+);/gi, function (_, hex) {
        return String.fromCharCode(parseInt(hex, 16));
      })
      .replace(/&#(\d+);/g, function (_, dec) {
        return String.fromCharCode(parseInt(dec, 10));
      })
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'");
  }

  function cleanCaptionText(value) {
    return decodeEntities(String(value || '').replace(/<[^>]*>/g, ''))
      .replace(/\{\\[^}]+\}/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parseJson3(text) {
    var data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return [];
    }
    var events = Array.isArray(data && data.events) ? data.events : [];
    var cues = [];
    for (var i = 0; i < events.length; i += 1) {
      var event = events[i];
      if (!event || !Array.isArray(event.segs)) continue;
      var content = '';
      for (var j = 0; j < event.segs.length; j += 1) {
        content += String((event.segs[j] && event.segs[j].utf8) || '');
      }
      content = cleanCaptionText(content);
      if (!content) continue;
      var from = (Number(event.tStartMs) || 0) / 1000;
      var to = from + (Number(event.dDurationMs) || 0) / 1000;
      cues.push({ from: from, to: to, content: content });
    }
    return cues;
  }

  function parseVttTime(value) {
    var match = String(value || '').trim().match(
      /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/
    );
    if (!match) return null;
    var hours = Number(match[1] || 0);
    var minutes = Number(match[2]);
    var seconds = Number(match[3]);
    var millis = Number((match[4] + '00').slice(0, 3));
    return hours * 3600 + minutes * 60 + seconds + millis / 1000;
  }

  function parseVtt(text) {
    var blocks = String(text || '').replace(/\r/g, '').split(/\n{2,}/);
    var cues = [];
    for (var i = 0; i < blocks.length; i += 1) {
      var lines = blocks[i].split('\n');
      var timingIndex = -1;
      for (var j = 0; j < lines.length; j += 1) {
        if (lines[j].indexOf('-->') !== -1) {
          timingIndex = j;
          break;
        }
      }
      if (timingIndex === -1) continue;
      var timing = lines[timingIndex].match(
        /((?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3})/
      );
      if (!timing) continue;
      var from = parseVttTime(timing[1]);
      var to = parseVttTime(timing[2]);
      if (from === null || to === null) continue;
      var content = cleanCaptionText(lines.slice(timingIndex + 1).join(' '));
      if (!content) continue;
      cues.push({ from: from, to: to, content: content });
    }
    return cues;
  }

  function parseXml(text) {
    var source = String(text || '');
    var cues = [];
    var re = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    var match;
    while ((match = re.exec(source))) {
      var attrs = match[1] || '';
      var startMatch = attrs.match(/\bstart="([^"]+)"/i);
      var durMatch = attrs.match(/\bdur="([^"]+)"/i);
      if (!startMatch) continue;
      var from = Number(startMatch[1]);
      var dur = durMatch ? Number(durMatch[1]) : 0;
      if (!isFinite(from)) continue;
      var content = cleanCaptionText(match[2]);
      if (!content) continue;
      cues.push({
        from: from,
        to: from + (isFinite(dur) ? dur : 0),
        content: content
      });
    }
    return cues;
  }

  /** 兼容 json3、WebVTT、timedtext XML 三种常见字幕响应。 */
  function parseCaptionBody(text) {
    var raw = String(text || '').trim();
    if (!raw) return [];
    var cues = [];
    if (raw.charAt(0) === '{' || raw.charAt(0) === '[') {
      cues = parseJson3(raw);
    } else if (/^WEBVTT/i.test(raw)) {
      cues = parseVtt(raw);
    } else if (raw.charAt(0) === '<') {
      cues = parseXml(raw);
    }
    cues.sort(function (a, b) { return a.from - b.from; });
    return cues;
  }

  return {
    parseVideoId: parseVideoId,
    pickCaption: pickCaption,
    withJson3: withJson3,
    parseCaptionBody: parseCaptionBody
  };
})();

globalThis.VSAYouTube = VSAYouTube;
