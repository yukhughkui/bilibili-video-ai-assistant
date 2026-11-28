/**
 * YouTube 页面桥接测试：用最小 DOM 模拟验证播放器响应与字幕轨提取。
 * 运行：node tests/youtube-bridge.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const code = fs.readFileSync(path.join(root, 'src', 'youtube-bridge.js'), 'utf8');

const playerResponse = {
  videoDetails: {
    videoId: 'dQw4w9WgXcQ',
    title: 'Bridge Test Video',
    lengthSeconds: '300',
    isLive: false
  },
  playabilityStatus: {
    status: 'OK',
    reason: ''
  },
  captions: {
    playerCaptionsTracklistRenderer: {
      captionTracks: [
        {
          baseUrl: 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&fmt=srv3',
          languageCode: 'en',
          name: { simpleText: 'English' },
          kind: '',
          vssId: '.en',
          isTranslatable: true
        }
      ]
    }
  }
};

const messageListeners = [];
const posted = [];
const player = {
  getPlayerResponse: () => playerResponse,
  getVideoData: () => ({ video_id: 'dQw4w9WgXcQ', title: 'Bridge Test Video', isLive: false }),
  getDuration: () => 300
};
const windowObject = {
  location: { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
  ytInitialPlayerResponse: playerResponse,
  addEventListener: (type, handler) => {
    if (type === 'message') messageListeners.push(handler);
  },
  postMessage: (data) => posted.push(data)
};
const documentObject = {
  title: 'Bridge Test Video - YouTube',
  getElementById: () => player,
  querySelector: (selector) => {
    if (selector === 'video') return { duration: 300 };
    return null;
  },
  addEventListener: () => {}
};

const sandbox = {
  window: windowObject,
  document: documentObject,
  location: windowObject.location,
  URL,
  setInterval: () => 1,
  clearInterval: () => {},
  setTimeout,
  clearTimeout,
  console
};
vm.runInNewContext(code, sandbox);

function requestPlayer(id) {
  const before = posted.length;
  assert.equal(messageListeners.length, 1);
  messageListeners[0]({
    source: windowObject,
    data: { __vsaYtRequest: true, id }
  });
  const response = posted.slice(before).find((item) => item.__vsaYtResponse === true);
  assert.ok(response, 'missing __vsaYtResponse');
  return response.data;
}

const state = requestPlayer('req-1');
assert.equal(state.ok, true);
assert.equal(state.videoId, 'dQw4w9WgXcQ');
assert.equal(state.title, 'Bridge Test Video');
assert.equal(state.duration, 300);
assert.equal(state.loginRequired, false);
assert.equal(state.captions.length, 1);
assert.equal(state.captions[0].languageCode, 'en');
assert.equal(state.captions[0].name, 'English');
assert.match(state.captions[0].baseUrl, /fmt=srv3/);
console.log('PASS 从播放器响应提取标题、时长与字幕轨');

playerResponse.playabilityStatus.status = 'LOGIN_REQUIRED';
playerResponse.playabilityStatus.reason = 'Sign in to confirm your age';
const loginState = requestPlayer('req-2');
assert.equal(loginState.ok, true);
assert.equal(loginState.loginRequired, true);
assert.equal(loginState.playabilityStatus, 'LOGIN_REQUIRED');
console.log('PASS 识别 YouTube 登录/年龄限制');

playerResponse.videoDetails.videoId = 'otherVideo1';
const staleState = requestPlayer('req-3');
assert.equal(staleState.ok, false);
assert.equal(staleState.reason, 'not-ready');
console.log('PASS 播放器响应与当前 URL 不一致时不返回旧视频数据');
