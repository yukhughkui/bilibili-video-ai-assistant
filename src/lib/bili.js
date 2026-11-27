/**
 * B 站相关工具：Wbi 签名、字幕挑选与 URL 处理。
 * 以经典脚本形式在内容脚本中加载，挂到 globalThis.VSABili。
 */
var VSABili = (function () {
  'use strict';

  var MIXIN_KEY_ENC_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
    27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
    37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
    22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52
  ];

  var SUBTITLE_PRIORITY = ['zh-Hans', 'zh-CN', 'zh', 'zh-Hant', 'zh-TW', 'zh-HK'];
  var WBI_CACHE_MS = 10 * 60 * 1000;
  var wbiCache = null;

  function rotl(x, c) {
    return (x << c) | (x >>> (32 - c));
  }

  function toHexLE(value) {
    var out = '';
    for (var i = 0; i < 4; i++) {
      out += ((value >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
    }
    return out;
  }

  /** MD5（用于 Wbi 签名中的 w_rid） */
  function md5(input) {
    var bytes = new TextEncoder().encode(String(input));
    var len = bytes.length;
    var paddedLength = (((len + 8) >> 6) + 1) * 64;
    var padded = new Uint8Array(paddedLength);
    padded.set(bytes);
    padded[len] = 0x80;

    var view = new DataView(padded.buffer);
    var bitLen = len * 8;
    view.setUint32(paddedLength - 8, bitLen >>> 0, true);
    view.setUint32(paddedLength - 4, Math.floor(bitLen / 4294967296), true);

    var k = new Int32Array(64);
    for (var i = 0; i < 64; i++) {
      k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
    }
    var s = [
      7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
      5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
      4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
      6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
    ];

    var a0 = 0x67452301;
    var b0 = 0xefcdab89;
    var c0 = 0x98badcfe;
    var d0 = 0x10325476;

    for (var offset = 0; offset < paddedLength; offset += 64) {
      var m = new Int32Array(16);
      for (var j = 0; j < 16; j++) {
        m[j] = view.getUint32(offset + j * 4, true) | 0;
      }
      var a = a0;
      var b = b0;
      var c = c0;
      var d = d0;

      for (var step = 0; step < 64; step++) {
        var f;
        var g;
        if (step < 16) {
          f = (b & c) | (~b & d);
          g = step;
        } else if (step < 32) {
          f = (d & b) | (~d & c);
          g = (5 * step + 1) % 16;
        } else if (step < 48) {
          f = b ^ c ^ d;
          g = (3 * step + 5) % 16;
        } else {
          f = c ^ (b | ~d);
          g = (7 * step) % 16;
        }
        var tmp = d;
        d = c;
        c = b;
        b = (b + rotl((a + f + k[step] + m[g]) | 0, s[step])) | 0;
        a = tmp;
      }

      a0 = (a0 + a) | 0;
      b0 = (b0 + b) | 0;
      c0 = (c0 + c) | 0;
      d0 = (d0 + d) | 0;
    }

    return toHexLE(a0) + toHexLE(b0) + toHexLE(c0) + toHexLE(d0);
  }

  function getMixinKey(orig) {
    var out = '';
    for (var i = 0; i < MIXIN_KEY_ENC_TAB.length; i++) {
      out += orig.charAt(MIXIN_KEY_ENC_TAB[i]);
    }
    return out.slice(0, 32);
  }

  /** 返回带 wts / w_rid 的完整 query 字符串 */
  function encWbi(params, imgKey, subKey) {
    var mixinKey = getMixinKey(imgKey + subKey);
    var keys = Object.keys(params).sort();
    var query = '';
    var i;
    for (i = 0; i < keys.length; i++) {
      var key = keys[i];
      var value = params[key];
      if (value === undefined || value === null) continue;
      query += (query ? '&' : '') +
        encodeURIComponent(key) + '=' +
        encodeURIComponent(String(value).replace(/[!'()*]/g, ''));
    }
    query += (query ? '&' : '') + 'wts=' + Math.round(Date.now() / 1000);
    var wRid = md5(query + mixinKey);
    return query + '&w_rid=' + wRid;
  }

  function extractKey(url) {
    if (!url) return '';
    var name = String(url).split('/').pop();
    return name.split('.')[0];
  }

  /** 获取并缓存 Wbi 密钥（img_key + sub_key） */
  async function getWbiKeys() {
    if (wbiCache && Date.now() - wbiCache.ts < WBI_CACHE_MS) return wbiCache;
    var res = await fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' });
    var json = await res.json();
    var imgKey = extractKey(json && json.data && json.data.wbi_img && json.data.wbi_img.img_url);
    var subKey = extractKey(json && json.data && json.data.wbi_img && json.data.wbi_img.sub_url);
    if (!imgKey || !subKey) throw new Error('获取 Wbi 签名密钥失败');
    wbiCache = { imgKey: imgKey, subKey: subKey, ts: Date.now() };
    return wbiCache;
  }

  function normalizeUrl(url) {
    if (!url) return '';
    var value = String(url);
    if (value.indexOf('//') === 0) return 'https:' + value;
    if (/^https?:/i.test(value)) return value;
    return 'https://www.bilibili.com' + (value.charAt(0) === '/' ? '' : '/') + value;
  }

  function subtitleScore(lan) {
    if (lan === 'ai-zh') return 150;
    var index = SUBTITLE_PRIORITY.indexOf(lan);
    if (index !== -1) return 200 - index * 5;
    if (/^zh/i.test(lan)) return 120;
    if (/^ai-/i.test(lan)) return 100;
    if (/^en/i.test(lan)) return 60;
    return 40;
  }

  /**
   * 从字幕列表中挑一条：优先人工中文，其次 AI 中文，再其次其他语言。
   */
  function pickSubtitle(subtitles) {
    if (!Array.isArray(subtitles) || !subtitles.length) return null;
    var best = null;
    var bestScore = -1;
    for (var i = 0; i < subtitles.length; i++) {
      var item = subtitles[i];
      if (!item || !item.subtitle_url) continue;
      var lan = item.lan || '';
      var score = subtitleScore(lan);
      if (score > bestScore) {
        best = item;
        bestScore = score;
      }
    }
    return best;
  }

  function parseBvid(href) {
    try {
      var url = new URL(href);
      var match = url.pathname.match(/^\/video\/(BV[0-9A-Za-z]+)/);
      if (!match) return null;
      var p = parseInt(url.searchParams.get('p') || '1', 10);
      return { bvid: match[1], p: !p || p < 1 ? 1 : p };
    } catch (e) {
      return null;
    }
  }

  return {
    md5: md5,
    encWbi: encWbi,
    getWbiKeys: getWbiKeys,
    pickSubtitle: pickSubtitle,
    normalizeUrl: normalizeUrl,
    parseBvid: parseBvid
  };
})();

globalThis.VSABili = VSABili;
