/**
 * 面板按键隔离接线测试（无外部依赖）。
 * 运行：node tests/keyboard-isolation.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const manifest = JSON.parse(read('manifest.json'));
const content = read('src/content.js');
const quick = read('src/lib/quick-settings.js');

let passed = 0;
function pass(name) {
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

const isolateBody = content.match(/function isolatePanelKeys\(event\) \{([^}]*)\}/);
assert.ok(isolateBody, '缺少 isolatePanelKeys');
assert.match(isolateBody[1], /stopPropagation/);
assert.doesNotMatch(
  isolateBody[1],
  /preventDefault/,
  '按键隔离只阻止冒泡，不能 preventDefault，否则空格输入与输入法选字会失效'
);
pass('面板按键在 Shadow DOM 内截断，且不影响输入默认行为');

for (const type of ['keydown', 'keyup', 'keypress']) {
  assert.match(
    content,
    new RegExp(`shadow\\.addEventListener\\('${type}', isolatePanelKeys\\)`),
    `缺少 ${type} 隔离`
  );
}
pass('keydown / keyup / keypress 都在影子根拦截，不会传给 B 站 / YouTube 页面');

assert.match(content, /<textarea id="input"/);
assert.match(content, /<textarea id="expand-input"/);
assert.match(content, /<div class="qs-layer" id="qs-layer"/);
pass('普通提问、展开小会话与快速设置都挂在这一个 Shadow DOM 里，统一受保护');

assert.match(quick, /if \(mode === 'popup'\) \{[\s\S]*?document\.addEventListener\('keydown', onKeyDown\);[\s\S]*?\} else \{[\s\S]*?wrap\.addEventListener\('keydown', onKeyDown\);[\s\S]*?\}/);
assert.match(quick, /wrap\.removeEventListener\('keydown', onKeyDown\)/);
pass('页内浮层把 Escape 监听挂在自身，不会被按键隔离挡住');

assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
assert.ok(manifest.version !== '1.3.0', '本次修复需要升级版本号');
pass(`版本已升级到 ${manifest.version}`);

console.log(`\n${passed} passed`);
