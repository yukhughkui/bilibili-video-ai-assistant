/**
 * 模型提供方接线测试：DeepSeek 官方 + 自定义 / OpenAI 兼容。
 * 运行：node tests/providers.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const manifest = JSON.parse(read('manifest.json'));
const background = read('src/background.js');
const optionsHtml = read('src/options.html');
const optionsJs = read('src/options.js');
const quick = read('src/lib/quick-settings.js');

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(read('src/lib/core.js'), sandbox);
const CORE = sandbox.VSA_CORE;

let passed = 0;
function pass(name) {
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

const deep = CORE.resolveProviderSettings({});
assert.equal(deep.provider, 'deepseek');
assert.equal(deep.label, 'DeepSeek');
assert.equal(deep.baseUrl, 'https://api.deepseek.com');
assert.equal(deep.model, 'deepseek-flash');

const custom = CORE.resolveProviderSettings({
  provider: 'custom',
  customApiKey: '  custom-key  ',
  customModel: ' gpt-4o-mini ',
  customBaseUrl: 'https://api.apiget.store/v1///'
});
assert.equal(custom.provider, 'custom');
assert.equal(custom.label, '自定义模型服务');
assert.equal(custom.apiKey, 'custom-key');
assert.equal(custom.model, 'gpt-4o-mini');
assert.equal(custom.baseUrl, 'https://api.apiget.store/v1');
pass('core 能把统一设置解析成两种提供方配置');

const fallback = CORE.resolveProviderSettings({ provider: 'custom' });
assert.equal(fallback.baseUrl, CORE.DEFAULT_CUSTOM_BASE_URL);
assert.equal(CORE.DEFAULT_CUSTOM_BASE_URL, 'https://api.apiget.store/v1');
pass('自定义 Base URL 缺省时回退到默认中转地址');

assert.match(background, /provider: 'deepseek'/);
assert.match(background, /customBaseUrl: CORE\.DEFAULT_CUSTOM_BASE_URL/);
assert.match(background, /customApiKey/);
assert.match(background, /customModel/);
assert.equal((background.match(/baseUrl: ai\.baseUrl/g) || []).length >= 6, true);
assert.match(background, /case 'REQUEST_ORIGIN_PERMISSION'/);
assert.match(background, /case 'TEST_DEEPSEEK'[\s\S]*?provider/);
pass('后台合并提供方设置，所有 AI 请求都带上 baseUrl / provider');

assert.ok(Array.isArray(manifest.optional_host_permissions));
assert.ok(manifest.optional_host_permissions.includes('https://*/*'));
assert.ok(manifest.optional_host_permissions.includes('http://*/*'));
assert.equal(manifest.host_permissions.includes('https://*/*'), false);
assert.ok(manifest.host_permissions.includes('https://api.deepseek.com/*'));
pass('自定义域名走 optional host permissions，没有默认申请所有站点');

assert.match(optionsHtml, /id="provider"/);
assert.match(optionsHtml, /id="custom-base-url"/);
assert.match(optionsHtml, /id="custom-api-key"/);
assert.match(optionsHtml, /id="custom-model"/);
assert.match(optionsJs, /ensureOriginPermission/);
assert.match(optionsJs, /chrome\.permissions\.request/);
assert.match(optionsJs, /type: 'TEST_DEEPSEEK'[\s\S]*?provider/);
assert.match(optionsJs, /els\.deepseekFields\.hidden = isCustom;/);
assert.match(optionsJs, /els\.customFields\.hidden = !isCustom;/);
assert.doesNotMatch(optionsJs, /els\.deepseekFields\.hidden = !isCustom/);
assert.doesNotMatch(optionsJs, /els\.customFields\.hidden = isCustom/);
pass('设置页可以选择提供方、填写自定义字段并申请域名权限');

assert.match(quick, /id="qs-provider"/);
assert.match(quick, /id="qs-custom-base"/);
assert.match(quick, /id="qs-custom-key"/);
assert.match(quick, /id="qs-custom-model"/);
assert.match(quick, /id="qs-test"/);
assert.match(quick, /ensureOriginPermission/);
assert.match(quick, /REQUEST_ORIGIN_PERMISSION/);
assert.match(quick, /deepseekFields\.hidden = isCustom;/);
assert.match(quick, /customFields\.hidden = !isCustom;/);
assert.doesNotMatch(quick, /deepseekFields\.hidden = !isCustom/);
assert.match(
  quick,
  /validateCustom\(\{\s*baseUrl: patch\.customBaseUrl,\s*apiKey: patch\.customApiKey,\s*model: patch\.customModel\s*\}\)/,
  '保存时要用 customXxx 字段做自定义服务校验'
);
pass('快速设置 / 弹窗同样支持提供方切换、自定义字段与测试连接');

const optionsUpdate = optionsJs.match(/function updateProviderUI\(\) \{([\s\S]*?)\n  \}/);
const quickUpdate = quick.match(/function updateProviderUI\(\) \{([\s\S]*?)\n    \}/);
assert.ok(optionsUpdate && optionsUpdate[1]);
assert.ok(quickUpdate && quickUpdate[1]);
assert.doesNotMatch(optionsUpdate[1], /\.value\s*=(?!=)/, '切换提供方时不能清空或覆盖已填值');
assert.doesNotMatch(quickUpdate[1], /\.value\s*=(?!=)/, '切换提供方时不能清空或覆盖已填值');
pass('切换提供方只切换显示，不覆盖两组已填配置');

assert.equal(manifest.version, '1.5.2');
pass('版本已升级到 1.5.2');

console.log(`\n${passed} passed`);
