/**
 * 快速设置面板接线测试（无外部依赖）。
 * 运行：node tests/quick-settings.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const manifest = JSON.parse(read('manifest.json'));
const background = read('src/background.js');
const content = read('src/content.js');
const quick = read('src/lib/quick-settings.js');

let passed = 0;
function pass(name) {
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

assert.equal(manifest.action.default_popup, 'src/popup.html');
assert.ok(fs.existsSync(path.join(root, 'src/popup.html')));
assert.ok(fs.existsSync(path.join(root, 'src/popup.js')));
pass('工具栏 action 使用 popup，不再依赖新标签页');

assert.doesNotMatch(background, /chrome\.action\.onClicked/);
pass('后台已移除 action.onClicked 打开设置页逻辑');

for (const entry of manifest.content_scripts.filter((item) => item.js.includes('src/content.js'))) {
  const quickIndex = entry.js.indexOf('src/lib/quick-settings.js');
  const contentIndex = entry.js.indexOf('src/content.js');
  assert.ok(quickIndex >= 0 && quickIndex < contentIndex, '快速设置模块需先于 content.js 注入');
}
pass('B 站与 YouTube 内容脚本都先加载快速设置模块');

assert.match(background, /paused:\s*source\.paused === true/);
assert.match(content, /function openQuickSettings\(/);
assert.match(content, /function applyPaused\(/);
assert.doesNotMatch(content, /openOptions\(/);
assert.match(content, /if \(state\.paused\)/);
pass('暂停状态进入设置合并逻辑，页面入口可隐藏并在内容脚本内恢复');

assert.match(quick, /暂停扩展/);
assert.match(quick, /恢复扩展/);
assert.match(quick, /停止本地转写/);
assert.match(quick, /浏览器不允许扩展自我禁用/);
assert.match(quick, /OPEN_OPTIONS/);
pass('快速设置包含暂停说明、恢复、停止本地转写与完整设置入口');

console.log(`\n${passed} passed`);
