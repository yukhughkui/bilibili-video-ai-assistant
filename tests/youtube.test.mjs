/**
 * YouTube 适配回归测试（无外部依赖）。
 * 运行：node tests/youtube.test.mjs
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const modURL = pathToFileURL(path.join(root, 'src', 'lib', 'youtube.js')).href;
await import(modURL);
const YT = globalThis.VSAYouTube;

let passed = 0;
function pass(name) {
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

assert.deepEqual(YT.parseVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), {
  videoId: 'dQw4w9WgXcQ'
});
assert.deepEqual(YT.parseVideoId('https://www.youtube.com/live/abc123DEF45?feature=share'), {
  videoId: 'abc123DEF45'
});
assert.deepEqual(YT.parseVideoId('https://youtu.be/dQw4w9WgXcQ?t=10'), {
  videoId: 'dQw4w9WgXcQ'
});
assert.equal(YT.parseVideoId('https://www.youtube.com/watch?list=PL123'), null);
assert.equal(YT.parseVideoId('https://www.bilibili.com/video/BV1xx411c7mD'), null);
pass('识别 watch / live / youtu.be，并拒绝非 YouTube 与无 v 参数页面');

const manualZh = {
  baseUrl: 'https://www.youtube.com/api/timedtext?v=x&lang=zh-Hans&fmt=srv3',
  languageCode: 'zh-Hans',
  kind: '',
  name: '中文'
};
const manualEn = {
  baseUrl: 'https://www.youtube.com/api/timedtext?v=x&lang=en&fmt=srv3',
  languageCode: 'en',
  kind: '',
  name: 'English'
};
const asrZh = {
  baseUrl: 'https://www.youtube.com/api/timedtext?v=x&lang=zh-Hans&kind=asr&fmt=srv3',
  languageCode: 'zh-Hans',
  kind: 'asr',
  name: '自动中文'
};
assert.equal(YT.pickCaption([asrZh, manualEn, manualZh]), manualZh);
assert.equal(YT.pickCaption([asrZh, manualEn]), manualEn);
assert.equal(YT.pickCaption([]), null);
pass('字幕轨优先人工，其次中文、英文，最后 ASR');

const json3 = JSON.stringify({
  events: [
    { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: '你好' }, { utf8: ' 世界' }] },
    { tStartMs: 4000, dDurationMs: 1500, segs: [{ utf8: '<i>下一句</i>' }] },
    { tStartMs: 6000, dDurationMs: 1000, segs: [{ utf8: '   ' }] }
  ]
});
assert.deepEqual(YT.parseCaptionBody(json3), [
  { from: 1, to: 3, content: '你好 世界' },
  { from: 4, to: 5.5, content: '下一句' }
]);
pass('解析 YouTube json3 字幕并清理空行');

const vtt = `WEBVTT

00:00:01.000 --> 00:00:03.000
你好，<c>世界</c>

00:00:04.500 --> 00:00:06.000 align:start
第二句
`;
assert.deepEqual(YT.parseCaptionBody(vtt), [
  { from: 1, to: 3, content: '你好，世界' },
  { from: 4.5, to: 6, content: '第二句' }
]);
pass('解析 WebVTT 字幕');

const xml = `<transcript><text start="1.2" dur="2.3">A &amp; B</text><text start="4" dur="1">第二句</text></transcript>`;
assert.deepEqual(YT.parseCaptionBody(xml), [
  { from: 1.2, to: 3.5, content: 'A & B' },
  { from: 4, to: 5, content: '第二句' }
]);
pass('解析 timedtext XML 字幕并还原实体');

const normalized = YT.withJson3('https://www.youtube.com/api/timedtext?v=abc&lang=en&fmt=srv3');
assert.match(normalized, /[?&]fmt=json3(?:&|$)/);
assert.match(normalized, /[?&]v=abc(?:&|$)/);
pass('强制 timedtext 使用 json3，同时保留视频参数');
