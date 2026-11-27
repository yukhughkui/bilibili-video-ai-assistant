/**
 * 页面主世界桥接（MAIN world）：读取 B 站播放器真实状态，回传给内容脚本。
 * 内容脚本无法访问页面的 window.__INITIAL_STATE__，所以由这里读取后 postMessage。
 * 只做只读状态上报，不修改页面。
 */
(function () {
  'use strict';

  if (window.__VSA_PAGE_BRIDGE__) return;
  window.__VSA_PAGE_BRIDGE__ = true;

  function pickState() {
    var state = window.__INITIAL_STATE__;
    if (!state || typeof state !== 'object') return null;

    var video = state.videoData || {};
    var ep = state.epInfo || {};
    var pages = Array.isArray(video.pages) ? video.pages : [];

    var bvid = video.bvid || ep.bvid || '';
    var aid = Number(video.aid) || Number(ep.aid) || 0;
    // video.cid 是服务端按当前分P渲染的，最可信
    var cid = Number(video.cid) || Number(ep.cid) || 0;
    var p = Number(state.p) || Number(video.p) || 1;
    var duration = Number(video.duration) || Number(ep.duration) || 0;

    if (pages.length) {
      var page = null;
      if (cid) {
        for (var i = 0; i < pages.length; i++) {
          if (pages[i] && Number(pages[i].cid) === cid) {
            page = pages[i];
            break;
          }
        }
      }
      if (!page) {
        var index = Math.min(Math.max(p, 1), pages.length) - 1;
        page = pages[index] || pages[0] || null;
      }
      if (page) {
        if (!cid) cid = Number(page.cid) || 0;
        if (Number(page.duration)) duration = Number(page.duration);
        if (page.page) p = Number(page.page) || p;
      }
    }

    if (!bvid || !cid) return null;
    return {
      bvid: bvid,
      aid: aid,
      cid: cid,
      p: p,
      duration: duration,
      title: video.title || ep.title || ''
    };
  }

  function report() {
    try {
      var data = pickState();
      if (!data) return;
      var video = document.querySelector('video');
      data.mediaDuration = video && isFinite(video.duration) ? Number(video.duration) : 0;
      data.href = location.href;
      data.ts = Date.now();
      window.postMessage({ __vsaPlayer: true, state: data }, '*');
    } catch (e) {
      // 读取失败时静默，内容脚本会回退到 URL + view 接口
    }
  }

  window.addEventListener('DOMContentLoaded', report);
  window.addEventListener('load', report);
  window.addEventListener('popstate', report);
  document.addEventListener('loadedmetadata', report, true);
  document.addEventListener('durationchange', report, true);
  document.addEventListener('play', report, true);

  // B 站切视频时用 history.pushState，没有标准事件，靠定时与 video 事件兜底
  setInterval(report, 1500);
  report();
})();
