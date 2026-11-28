/**
 * YouTube 页面主世界桥接（MAIN world）：只读播放器状态与字幕轨信息。
 * 不读取 Cookie，不修改页面；内容脚本通过 postMessage 请求。
 */
(function () {
  'use strict';

  if (window.__VSA_YT_BRIDGE__) return;
  window.__VSA_YT_BRIDGE__ = true;

  function currentVideoId() {
    try {
      var url = new URL(location.href);
      if (url.pathname === '/watch') return url.searchParams.get('v') || '';
      var match = url.pathname.match(/^\/(?:live|shorts|embed)\/([0-9A-Za-z_-]{6,})/);
      return match ? match[1] : '';
    } catch (e) {
      return '';
    }
  }

  function playerElement() {
    return document.getElementById('movie_player');
  }

  function matchesVideo(candidate, videoId) {
    return Boolean(candidate && candidate.videoDetails &&
      String(candidate.videoDetails.videoId || '') === videoId);
  }

  function responseFrom(candidate, videoId) {
    if (matchesVideo(candidate, videoId)) return candidate;
    if (candidate && matchesVideo(candidate.playerResponse, videoId)) {
      return candidate.playerResponse;
    }
    return null;
  }

  function playerResponse() {
    var videoId = currentVideoId();
    var player = playerElement();
    if (player) {
      try {
        if (typeof player.getPlayerResponse === 'function') {
          var liveResponse = player.getPlayerResponse();
          if (matchesVideo(liveResponse, videoId)) return liveResponse;
        }
      } catch (e) {
        // 播放器切换过程中可能短暂抛错，继续尝试其他来源
      }
    }

    // YouTube SPA 切换后，ytd-watch-flexy 上通常保留当前播放器的 playerData
    var flexy = document.querySelector('ytd-watch-flexy');
    if (flexy) {
      var candidates = [
        flexy.playerData,
        flexy.__data && flexy.__data.playerData,
        flexy.data && flexy.data.playerData
      ];
      for (var i = 0; i < candidates.length; i += 1) {
        var found = responseFrom(candidates[i], videoId);
        if (found) return found;
      }
    }

    var initial = window.ytInitialPlayerResponse;
    if (matchesVideo(initial, videoId)) return initial;

    try {
      var args = window.ytplayer && window.ytplayer.config && window.ytplayer.config.args;
      if (args && args.player_response) {
        var parsed = JSON.parse(args.player_response);
        if (parsed && parsed.videoDetails &&
            String(parsed.videoDetails.videoId || '') === videoId) {
          return parsed;
        }
      }
    } catch (e) {
      // ignore
    }
    return null;
  }

  function textOfName(name) {
    if (!name) return '';
    if (name.simpleText) return String(name.simpleText);
    if (Array.isArray(name.runs)) {
      return name.runs.map(function (run) { return String((run && run.text) || ''); }).join('');
    }
    return '';
  }

  function pickState() {
    var videoId = currentVideoId();
    if (!videoId) return { ok: false, reason: 'not-watch' };
    var response = playerResponse();
    if (!response || !response.videoDetails) return { ok: false, reason: 'not-ready' };

    var details = response.videoDetails || {};
    var player = playerElement();
    var videoData = null;
    try {
      if (player && typeof player.getVideoData === 'function') videoData = player.getVideoData();
    } catch (e) {
      videoData = null;
    }

    var renderer = response.captions &&
      response.captions.playerCaptionsTracklistRenderer;
    var rawTracks = renderer && Array.isArray(renderer.captionTracks)
      ? renderer.captionTracks
      : [];
    var tracks = [];
    for (var i = 0; i < rawTracks.length; i += 1) {
      var track = rawTracks[i];
      if (!track || !track.baseUrl) continue;
      tracks.push({
        baseUrl: String(track.baseUrl),
        languageCode: String(track.languageCode || ''),
        name: textOfName(track.name),
        kind: String(track.kind || ''),
        vssId: String(track.vssId || ''),
        isTranslatable: track.isTranslatable === true
      });
    }

    var status = String(
      (response.playabilityStatus && response.playabilityStatus.status) || ''
    );
    var reason = String(
      (response.playabilityStatus && response.playabilityStatus.reason) || ''
    );
    var loginRequired = /LOGIN_REQUIRED|AGE_VERIFICATION_REQUIRED|AGE_CHECK_REQUIRED|CONTENT_CHECK_REQUIRED/.test(status);

    var duration = Number(details.lengthSeconds) || 0;
    if (!duration && player && typeof player.getDuration === 'function') {
      try { duration = Number(player.getDuration()) || 0; } catch (e) { duration = 0; }
    }

    return {
      ok: true,
      videoId: videoId,
      title: String(details.title || (videoData && videoData.title) || document.title || ''),
      duration: duration,
      isLive: details.isLive === true || Boolean(videoData && videoData.isLive),
      playabilityStatus: status,
      playabilityReason: reason,
      loginRequired: loginRequired,
      captions: tracks
    };
  }

  function report() {
    try {
      var state = pickState();
      if (!state.ok) return;
      var video = document.querySelector('video');
      window.postMessage({
        __vsaPlayer: true,
        state: {
          site: 'youtube',
          videoId: state.videoId,
          bvid: state.videoId,
          title: state.title,
          duration: state.duration,
          mediaDuration: video && isFinite(video.duration) ? Number(video.duration) : 0,
          href: location.href,
          ts: Date.now()
        }
      }, '*');
    } catch (e) {
      // 静默失败，内容脚本会重试
    }
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || data.__vsaYtRequest !== true) return;
    var state;
    try {
      state = pickState();
    } catch (e) {
      state = { ok: false, reason: 'error' };
    }
    window.postMessage({ __vsaYtResponse: true, id: data.id, data: state }, '*');
  });

  window.addEventListener('yt-navigate-finish', report);
  document.addEventListener('yt-navigate-finish', report);
  window.addEventListener('yt-page-data-updated', report);
  window.addEventListener('load', report);
  document.addEventListener('DOMContentLoaded', report);
  document.addEventListener('loadedmetadata', report, true);
  document.addEventListener('durationchange', report, true);
  document.addEventListener('play', report, true);
  setInterval(report, 1500);
  report();
})();
