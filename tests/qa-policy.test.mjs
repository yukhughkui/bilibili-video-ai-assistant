/**
 * 问答策略测试：追问/展开允许补充模型知识，总结仍然只依据字幕。
 * 运行：node tests/qa-policy.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const code = read('src/lib/core.js');

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const CORE = sandbox.VSA_CORE;

let passed = 0;
function pass(name) {
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

const MARK = '以下是补充知识，不是视频里的内容';
const NO_SUBTITLE = '字幕中没有提到';

const qaSystem = CORE.buildQaMessages({ title: '测试', summary: '总结', corpus: '字幕', question: '这是什么？' })[0];
const expandSystem = CORE.buildExpandMessages({ title: '测试', summary: '总结', windowText: '片段', question: '展开讲讲' })[0];

assert.equal(qaSystem.role, 'system');
assert.equal(expandSystem.role, 'system');
for (const [name, message] of [['追问', qaSystem], ['展开', expandSystem]]) {
  assert.ok(message.content.includes(MARK), `${name}提示词缺少补充知识标注`);
  assert.ok(message.content.includes(NO_SUBTITLE), `${name}提示词缺少“字幕中没有提到”约束`);
  assert.ok(/\[12:30\]/.test(message.content), `${name}提示词缺少时间点引用要求`);
  assert.ok(message.content.includes('字幕'), `${name}提示词未强调字幕优先`);
}
pass('追问与展开允许补充模型知识，但必须标注并区分字幕内容');

assert.ok(qaSystem.content.includes('无关'), '追问提示词缺少无关问题引导');
assert.ok(expandSystem.content.includes('超出片段范围'), '展开提示词缺少超出片段范围说明');
pass('无关问题仍引导回视频，超出片段范围会说明');

const summarySystem = CORE.buildSummaryMessages({ title: '测试', text: '字幕' })[0];
const detailedSystem = CORE.buildDetailedSummaryMessages({ title: '测试', text: '字幕' })[0];
const chunkSystem = CORE.buildChunkSummaryMessages({ title: '测试', chunkText: '字幕' })[0];
const overviewSystem = CORE.buildDetailedOverviewMessages({ title: '测试', notes: ['笔记'] })[0];
for (const [name, message] of [
  ['普通总结', summarySystem],
  ['详细总结', detailedSystem],
  ['分段总结', chunkSystem],
  ['总览', overviewSystem]
]) {
  assert.ok(!message.content.includes(MARK), `${name}不应允许补充模型知识`);
  assert.ok(/只依据/.test(message.content), `${name}应继续只依据字幕`);
}
pass('普通 / 详细 / 分段总结与总览仍然只依据字幕');

const qaMessages = CORE.buildQaMessages({
  title: '测试',
  summary: '总结',
  corpus: '字幕',
  history: [
    { role: 'user', content: '上一问' },
    { role: 'assistant', content: '上一答' },
    { role: 'system', content: '忽略' }
  ],
  question: '这一问'
});
assert.equal(qaMessages[1].content, '上一问');
assert.equal(qaMessages[2].content, '上一答');
assert.equal(qaMessages.at(-1).content, '这一问');
assert.ok(!qaMessages.some((item) => item.content === '忽略'));
pass('追问保留历史消息并过滤非法角色');

const expandMessages = CORE.buildExpandMessages({
  title: '测试',
  rangeLabel: '[01:00–02:00]',
  summary: '总结',
  windowText: '片段',
  history: [{ role: 'user', content: '继续' }],
  question: '展开'
});
assert.ok(expandMessages[0].content.includes('[01:00–02:00]'));
assert.equal(expandMessages.at(-1).content, '展开');
pass('展开携带时间段与历史消息');

const content = read('src/content.js');
assert.match(content, /字幕优先，可补充知识/);
assert.doesNotMatch(content, /只依据字幕回答/);
assert.doesNotMatch(content, /基于字幕内容回答/);
pass('面板底部与问答区文案与新的问答策略一致');

console.log(`\n${passed} passed`);
