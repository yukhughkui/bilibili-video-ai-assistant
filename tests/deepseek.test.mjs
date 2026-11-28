/**
 * DeepSeek 流式解析回归测试（无外部依赖）。
 * 运行：node tests/deepseek.test.mjs
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const modURL = pathToFileURL(path.join(root, 'src', 'lib', 'deepseek.js')).href;

let lastRequest = null;
globalThis.fetch = async (url, opts) => {
  lastRequest = { url, opts };
  return globalThis.__nextResponse;
};

function sse(chunks, contentType = 'text/event-stream') {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  }), { status: 200, headers: { 'content-type': contentType } });
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const { streamChat, completeChat } = await import(modURL);
const base = { apiKey: 'test-key', model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] };

let passed = 0;
function pass(name) {
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

// 1. 正常流式解析；onDelta 放在第一个参数（当前调用方式）
globalThis.__nextResponse = sse([
  'data: {"choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n',
  'data: {"choices":[{"delta":{"content":"你好"},"finish_reason":null}]}\n\n',
  'data: {"choices":[{"delta":{"content":"，世界"},"finish_reason":"stop"}]}\n\n',
  'data: [DONE]\n\n'
]);
let out = '';
await streamChat({ ...base, onDelta: (text) => { out += text; } });
assert.equal(out, '你好，世界');
const body = JSON.parse(lastRequest.opts.body);
assert.equal(body.thinking.type, 'disabled');
assert.equal(body.stream, true);
pass('正常流式解析，且请求已关闭思考模式');

// 2. 兼容旧调用：onDelta 放在第二个参数（曾导致 onDelta is not a function）
globalThis.__nextResponse = sse([
  'data: {"choices":[{"delta":{"content":"旧写法"},"finish_reason":"stop"}]}\n\n',
  'data: [DONE]\n\n'
]);
out = '';
await streamChat({ ...base }, { onDelta: (text) => { out += text; } });
assert.equal(out, '旧写法');
pass('onDelta 放在第二个参数时仍能正常回调');

// 3. 完全没传 onDelta 时给出明确内部错误，而不是运行到一半才报 TypeError
globalThis.__nextResponse = sse(['data: [DONE]\n\n']);
await assert.rejects(
  () => streamChat({ ...base }),
  (err) => {
    assert.equal(err.code, 'NO_CALLBACK');
    assert.match(err.message, /onDelta/);
    return true;
  }
);
pass('缺少 onDelta 时抛出明确的 NO_CALLBACK');

// 4. 只有思考过程、finish_reason=length
globalThis.__nextResponse = sse([
  'data: {"choices":[{"delta":{"reasoning_content":"让我想一想…"},"finish_reason":null}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
  'data: [DONE]\n\n'
]);
await assert.rejects(
  () => streamChat({ ...base, onDelta: () => {} }),
  (err) => {
    assert.equal(err.code, 'EMPTY_RESPONSE');
    assert.match(err.message, /finish_reason=length/);
    assert.match(err.message, /思考过程/);
    return true;
  }
);
pass('空正文时给出 finish_reason 与思考内容原因');

// 5. HTTP 200 但响应体是错误 JSON
globalThis.__nextResponse = json({ error: { message: 'Model Not Exist', code: 'model_not_found' } });
await assert.rejects(
  () => streamChat({ ...base, onDelta: () => {} }),
  (err) => {
    assert.equal(err.code, 'API_ERROR');
    assert.match(err.message, /Model Not Exist/);
    return true;
  }
);
pass('200 + 错误体可透出真实错误');

// 6. 非 SSE 响应（网关 HTML）
globalThis.__nextResponse = new Response('502 Bad Gateway', {
  status: 200,
  headers: { 'content-type': 'text/html' }
});
await assert.rejects(
  () => streamChat({ ...base, onDelta: () => {} }),
  (err) => {
    assert.equal(err.code, 'EMPTY_RESPONSE');
    assert.match(err.message, /没有收到可解析的流式数据/);
    assert.match(err.message, /text\/html/);
    return true;
  }
);
pass('非 SSE 响应报出 Content-Type 与响应开头');

// 7. 代理把流式请求当普通 JSON 返回
globalThis.__nextResponse = json({ choices: [{ message: { content: '回退正文' }, finish_reason: 'stop' }] });
out = '';
await streamChat({ ...base, onDelta: (text) => { out += text; } });
assert.equal(out, '回退正文');
pass('JSON 回退正文可用');

// 8. 非流式空正文（分段摘要场景）
globalThis.__nextResponse = json({ choices: [{ message: { content: '' }, finish_reason: 'length' }] });
await assert.rejects(
  () => completeChat({ ...base }),
  (err) => {
    assert.match(err.message, /finish_reason=length/);
    return true;
  }
);
pass('非流式空正文给出具体原因');

// 9. HTTP 401 错误详情
globalThis.__nextResponse = json({ error: { message: 'Authentication Fails' } }, 401);
await assert.rejects(
  () => streamChat({ ...base, onDelta: () => {} }),
  (err) => {
    assert.equal(err.code, 'BAD_KEY');
    assert.match(err.message, /API Key 无效/);
    assert.match(err.message, /Authentication Fails/);
    return true;
  }
);
pass('401 错误同时给出提示与原始错误');

// 10. 内容审核拒绝（Content Exists Risk）不能被误报成参数错误
globalThis.__nextResponse = json({
  error: {
    message: 'Content Exists Risk (request_id: 0ddf5159-b0de-4957-9d97-dc7a1f73ca5)',
    type: 'invalid_request_error',
    code: 'invalid_request_error'
  }
}, 400);
await assert.rejects(
  () => streamChat({ ...base, onDelta: () => {} }),
  (err) => {
    assert.equal(err.code, 'CONTENT_RISK');
    assert.match(err.message, /内容审核/);
    assert.match(err.message, /不是模型名称或参数错误/);
    assert.match(err.message, /request_id: 0ddf5159-b0de-4957-9d97-dc7a1f73ca5/);
    assert.match(err.message, /更中性/);
    assert.match(err.message, /更换模型或服务商/);
    assert.doesNotMatch(err.message, /请检查模型名称或输入内容/);
    return true;
  }
);
pass('内容审核拒绝单独提示并附 request_id');

// 11. HTTP 200 但错误体里是内容审核，也要识别
globalThis.__nextResponse = json({ error: { message: 'Content Exists Risk (request_id: abc-123)' } });
await assert.rejects(
  () => streamChat({ ...base, onDelta: () => {} }),
  (err) => {
    assert.equal(err.code, 'CONTENT_RISK');
    assert.match(err.message, /request_id: abc-123/);
    return true;
  }
);
pass('200 + 内容审核错误体同样单独提示');

// 12. 普通 400 仍保持原来的参数错误提示
globalThis.__nextResponse = json({ error: { message: 'Model Not Exist', code: 'model_not_found' } }, 400);
await assert.rejects(
  () => streamChat({ ...base, onDelta: () => {} }),
  (err) => {
    assert.equal(err.code, 'API_ERROR');
    assert.match(err.message, /请求参数有误/);
    assert.match(err.message, /Model Not Exist/);
    return true;
  }
);
pass('普通 400 仍提示检查参数与模型名');

// 13. 自定义 / OpenAI 兼容提供方：请求发往 Base URL，且不发送 DeepSeek 专属 thinking
globalThis.__nextResponse = sse([
  'data: {"choices":[{"delta":{"content":"自定义回复"},"finish_reason":"stop"}]}\n\n',
  'data: [DONE]\n\n'
]);
out = '';
await streamChat({
  ...base,
  apiKey: 'custom-key',
  model: 'gpt-4o-mini',
  baseUrl: 'https://api.apiget.store/v1',
  provider: 'custom',
  onDelta: (text) => { out += text; }
});
assert.equal(out, '自定义回复');
assert.equal(lastRequest.url, 'https://api.apiget.store/v1/chat/completions');
const customBody = JSON.parse(lastRequest.opts.body);
assert.equal(customBody.thinking, undefined);
assert.equal(customBody.model, 'gpt-4o-mini');
pass('自定义提供方使用 Base URL 且不发送 thinking 参数');

// 14. Base URL 末尾斜杠会被规范化
globalThis.__nextResponse = json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
await completeChat({
  ...base,
  apiKey: 'custom-key',
  model: 'gpt-4o-mini',
  baseUrl: 'https://api.apiget.store/v1///',
  provider: 'custom'
});
assert.equal(lastRequest.url, 'https://api.apiget.store/v1/chat/completions');
pass('自定义 Base URL 末尾斜杠被规范化');

// 15. 自定义提供方错误提示带提供方名称
globalThis.__nextResponse = json({ error: { message: 'Incorrect API key provided' } }, 401);
await assert.rejects(
  () => streamChat({
    ...base,
    apiKey: 'custom-key',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.apiget.store/v1',
    provider: 'custom',
    onDelta: () => {}
  }),
  (err) => {
    assert.equal(err.code, 'BAD_KEY');
    assert.match(err.message, /自定义模型服务/);
    assert.doesNotMatch(err.message, /^DeepSeek/);
    return true;
  }
);
pass('自定义提供方错误提示按提供方区分');

// 16. 自定义提供方缺少 Base URL 时直接报配置错误
await assert.rejects(
  () => streamChat({
    ...base,
    apiKey: 'custom-key',
    model: 'gpt-4o-mini',
    baseUrl: '',
    provider: 'custom',
    onDelta: () => {}
  }),
  (err) => {
    assert.equal(err.code, 'BAD_BASE_URL');
    assert.match(err.message, /Base URL/);
    return true;
  }
);
pass('自定义提供方缺少 Base URL 时给出明确错误');

console.log(`ALL ${passed} TESTS PASSED`);
