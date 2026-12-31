/** Protocol/escaping regression checks for copy-only client recipes. No real files or requests. */
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { parse } from 'smol-toml';

const result = await build({ entryPoints: ['src/core/agents/manualGuides.ts'], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' });
const { buildManualGuide: guide, manualChatEndpoint, manualGuideVariants, manualGuideParameters, MANUAL_TOKEN_PLACEHOLDER: placeholder } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
const base = { protocol: 'openai-chat', platform: 'win32', parameters: { baseUrl: 'http://127.0.0.1:3425/v1', model: 'fixture-provider/qwen-3' } };
const make = (agentId, extra = {}, token) => guide({ ...base, agentId, ...extra }, token);
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`PASS ${name}`); };

check('WorkBuddy uses a verified visual custom-provider flow and complete Chat URL', () => {
  const g = make('workbuddy');
  assert.equal(g.fields[0].value, 'http://127.0.0.1:3425/v1/chat/completions');
  assert.equal(g.path, undefined); assert.equal(g.document, undefined);
  assert(g.steps.some(step => step.includes('Custom')));
  assert(!manualGuideParameters(g).includes('fixture-secret'));
  assert(manualGuideParameters(g).includes(placeholder));
  for (const url of ['http://localhost:3425/v1/', 'http://localhost:3425/v1/chat/completions', 'http://localhost:3425/v1/chat/completions/']) assert.equal(manualChatEndpoint(url), 'http://localhost:3425/v1/chat/completions');
});
check('WorkBuddy Responses requires explicit selection on a gateway and keeps the routed model intact', () => {
  const mode = 'gateway', variant = 'workbuddy-responses';
  assert.deepEqual(manualGuideVariants('workbuddy', mode).map(v => v.value), ['workbuddy', variant, 'codebuddy-cli', 'codebuddy-ide']);
  assert.equal(make('workbuddy', { mode }).protocolLabel, 'OpenAI Chat Completions');
  assert.throws(() => make('workbuddy', { mode: 'direct', variant }), /版本不匹配/);
  assert.throws(() => make('cline', { mode, variant }), /版本不匹配/);
  for (const platform of ['win32', 'darwin', 'linux']) {
    for (const suffix of ['', '/v1/', '/v1/chat/completions', '/v1/responses/']) {
      const parameters = { baseUrl: 'http://localhost:3425/proxy' + suffix, model: 'fixture-provider/team/model' };
      const g = make('workbuddy', { mode, variant, parameters, platform });
      assert.equal(g.protocolLabel, 'OpenAI Responses');
      assert.deepEqual(g.fields.map(f => f.value), ['http://localhost:3425/proxy/v1/responses', parameters.model, placeholder]);
      assert.equal(g.path, undefined); assert.equal(g.document, undefined); assert.equal(g.command, undefined);
      assert(g.steps.some(s => s.includes('明确支持 OpenAI Responses')));
      assert(g.notices.some(n => n.includes('开关只控制 URL') && n.includes('Chat Completions')));
      assert(manualGuideParameters(g).startsWith('协议: OpenAI Responses\n'));
    }
  }
});
check('ZCode desktop exposes its native Chat Completions fields and retains the routed model ID', () => {
  const g = make('zcode-desktop');
  assert.deepEqual(g.fields.map(field => field.value), [base.parameters.baseUrl, base.parameters.model, placeholder]);
  assert(g.steps.some(step => step.includes('创建自定义供应商')));
  assert(g.steps.some(step => step.includes('Chat Completions (/chat/completions)')));
  assert.equal(g.document, undefined);
  assert.equal(g.command, undefined);
});
check('Chat recipes match each client’s settings, URL semantics and model selection', () => {
  const recipes = [
    ['copilot-app', 'baseUrl', 'Model providers', 'Add provider', 'docs.github.com'],
    ['vscode-copilot', 'endpoint', 'Custom Endpoint', 'chatLanguageModels.json', 'code.visualstudio.com'],
    ['trae-cn', 'endpoint', '完整 URL', 'OpenAI Chat Completions', 'docs.trae.cn'],
    ['jetbrains-ai', 'baseUrl', 'Providers & API keys', 'Test Connection', 'www.jetbrains.com'],
    ['qoder-desktop', 'baseUrl', 'Validate and add model', 'Chat Completions API', 'docs.qoder.com'],
    ['cherry-studio', 'baseUrl', '添加服务商', '获取模型列表', 'cherryai.com.cn'],
    ['cline', 'baseUrl', 'OpenAI Compatible', 'API Provider', 'docs.cline.bot'],
  ];
  const baseUrl = 'http://127.0.0.1:3425/proxy/v1';
  const model = 'fixture-provider/namespace/model-v2';
  const parameters = { baseUrl: baseUrl + '/', model, apiKey: 'fixture-preview-value' };
  for (const [id, field, setting, action, host] of recipes) {
    for (const platform of ['win32', 'darwin']) {
      const g = make(id, { parameters, platform });
      assert.equal(g.protocolLabel, 'OpenAI Chat Completions');
      assert.deepEqual(g.fields.map(f => [f.id, f.value]), [
        [field, field === 'endpoint' ? baseUrl + '/chat/completions' : baseUrl], ['model', model], ['apiKey', placeholder],
      ]);
      for (const text of [setting, action, '发送一条消息验证']) assert(g.steps.join(' ').includes(text), `${id}: ${text}`);
      assert(g.docs.some(doc => new URL(doc.url).hostname === host));
      assert.equal(g.document, undefined);
      assert.equal(g.command, undefined);
      assert(!JSON.stringify(g).includes(parameters.apiKey));
      const copied = make(id, { parameters, platform }, 'fixture-clipboard-token');
      assert(manualGuideParameters(copied).includes('fixture-clipboard-token'));
      assert(!JSON.stringify([copied.steps, copied.notices]).includes('fixture-clipboard-token'));
    }
    assert.throws(() => make(id, { protocol: 'openai-responses' }), /Chat Completions/);
  }
});
check('Cline CLI uses a separate interactive recipe and never puts a credential in a shell command', () => {
  assert.deepEqual(manualGuideVariants('cline').map(v => v.value), ['cline-extension', 'cline-cli']);
  assert.equal(make('cline').title, make('cline', { variant: 'cline-extension' }).title);
  const extra = { variant: 'cline-cli', parameters: { ...base.parameters, apiKey: 'fixture-preview-value' } };
  for (const token of [undefined, 'fixture-clipboard-token']) {
    const g = make('cline', extra, token);
    assert.equal(g.command.content, 'cline auth');
    assert.deepEqual(g.fields.map(f => f.value), [base.parameters.baseUrl, base.parameters.model, token ?? placeholder]);
    assert(g.steps.some(step => step.includes('API Key 输入提示')));
    assert(g.steps.some(step => step.includes('发送一条消息验证')));
    assert(g.docs.some(doc => doc.url === 'https://docs.cline.bot/cli/cli-reference'));
    assert(!JSON.stringify(g).includes(extra.parameters.apiKey));
  }
  assert.throws(() => make('copilot-app', { variant: 'cline-cli' }), /版本不匹配/);
});
check('CodeBuddy variants preserve exact model routing, paths, and optional capabilities', () => {
  for (const variant of ['codebuddy-cli', 'codebuddy-ide']) {
    const g = make('workbuddy', { variant }), config = JSON.parse(g.document.content);
    assert.equal(g.path, '%USERPROFILE%\\.codebuddy\\models.json');
    assert.equal(config.models[0].id, base.parameters.model);
    assert.equal(config.models[0].url, base.parameters.baseUrl + '/chat/completions');
    assert.equal(config.models[0].apiKey, placeholder);
    assert(!('availableModels' in config));
    assert(!('supportsToolCall' in config.models[0]));
    assert(g.steps.some(step => step.includes('availableModels')));
    assert.equal(make('workbuddy', { variant, platform: 'darwin' }).path, '~/.codebuddy/models.json');
  }
});
check('Kimi requires known context and uses current Chat provider type and explicit config file', () => {
  for (const contextWindow of [undefined, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '128000']) {
    const g = make('kimi-code', { contextWindow }); assert(g.blockingReason); assert.equal(g.document, undefined);
  }
  const g = make('kimi-code', { contextWindow: 128000 });
  const config = parse(g.document.content);
  assert.equal(config.providers.yunqiao.type, 'openai_legacy');
  assert.equal(config.providers.yunqiao.base_url, base.parameters.baseUrl);
  assert.equal(config.models.yunqiao.max_context_size, 128000);
  assert.equal(config.models.yunqiao.model, base.parameters.model);
  assert.equal(config.providers.yunqiao.api_key, placeholder);
  assert.equal(g.command.content, 'kimi --config-file "$env:USERPROFILE\\.kimi\\yunqiao.toml"');
  assert.equal(make('kimi-code', { platform: 'darwin', contextWindow: 128000 }).command.content, 'kimi --config-file "$HOME/.kimi/yunqiao.toml"');
  assert(make('kimi-code', { contextWindow: 32000 }).notices.some(note => note.includes('reserved_context_size')));
});
check('OpenCode V1 and V2 map a safe selector to the full upstream model ID', () => {
  const v1 = JSON.parse(make('opencode').document.content);
  assert.equal(v1.model, 'yunqiao/current'); assert.equal(v1.provider.yunqiao.npm, '@ai-sdk/openai-compatible');
  assert.equal(v1.provider.yunqiao.models.current.id, base.parameters.model);
  assert.equal(v1.provider.yunqiao.options.apiKey, placeholder); assert.equal(v1.providers, undefined);
  const v2 = JSON.parse(make('opencode', { variant: 'opencode-v2' }).document.content);
  assert.equal(v2.providers.yunqiao.package, '@opencode/ai/providers/openai-compatible');
  assert.equal(v2.providers.yunqiao.models.current.modelID, base.parameters.model);
  assert.equal(v2.providers.yunqiao.settings.baseURL, base.parameters.baseUrl); assert.equal(v2.provider, undefined);
});
check('OpenCode Desktop shares both configuration formats without requiring a standalone CLI', () => {
  const variants = manualGuideVariants('opencode');
  assert.deepEqual(variants.map(item => item.value), ['opencode-v1', 'opencode-v2', 'opencode-desktop-v1', 'opencode-desktop-v2']);
  assert(variants.slice(2).every(item => item.label.includes('桌面版')));
  assert.deepEqual(make('opencode'), make('opencode', { variant: 'opencode-v1' }));
  for (const platform of ['win32', 'darwin', 'linux']) {
    for (const version of ['v1', 'v2']) {
      const cli = make('opencode', { platform, variant: `opencode-${version}` });
      const desktop = make('opencode', { platform, variant: `opencode-desktop-${version}` });
      assert.equal(cli.command.content, 'opencode');
      assert(cli.steps.some(step => step.includes('--version')));
      assert(cli.steps.some(step => step.includes('OpenCode 桌面版') && step.includes('无需运行命令')));
      assert.equal(desktop.command, undefined);
      assert.match(desktop.title, /桌面版/);
      assert(!desktop.steps.some(step => step.includes('--version') || step.includes('/models')));
      assert(desktop.steps.some(step => step.includes('无需另装 CLI')));
      assert(desktop.steps.some(step => step.includes('模型选择器') && step.includes('验证')));
      assert(desktop.notices.some(note => note.includes('共用用户配置') && note.includes('不代表桌面版未安装')));
      assert(desktop.steps.some(step => step.includes('备份') && step.includes('合并')));
      assert.equal(desktop.path, platform === 'win32' ? '%USERPROFILE%\\.config\\opencode\\opencode.json' : '~/.config/opencode/opencode.json');
      assert.match(desktop.pathNote, /opencode\.jsonc/);
      assert.equal(desktop.path, cli.path);
      assert.deepEqual(desktop.document, cli.document);
      assert.deepEqual(desktop.fields, cli.fields);
      assert(desktop.document.content.includes(placeholder));
      const copied = make('opencode', { platform, variant: `opencode-desktop-${version}` }, 'fixture-clipboard-token');
      assert(copied.document.content.includes('fixture-clipboard-token'));
      assert(!JSON.stringify([copied.steps, copied.notices]).includes('fixture-clipboard-token'));
      assert.equal(copied.command, undefined);
    }
  }
  assert.throws(() => make('workbuddy', { variant: 'opencode-desktop-v1' }), /版本不匹配/);
});
check('Qwen explicitly selects Chat Completions and its credential environment key', () => {
  const c = JSON.parse(make('qwen-code').document.content);
  const model = c.modelProviders.openai[0];
  assert.equal(model.wireApi, 'chat-completions'); assert.equal(model.id, base.parameters.model);
  assert.equal(c.security.auth.selectedType, 'openai'); assert.equal(c.model.name, model.id);
  assert.equal(c.env[model.envKey], placeholder);
});
check('JSON and TOML values round-trip punctuation without executable shell interpolation', () => {
  const model = '厂商/a"b\\c\'d`$([payload])🙂';
  const token = 'fixture-"token\\\'`$(never-run)🙂';
  const extra = { parameters: { ...base.parameters, model }, contextWindow: 64000 };
  for (const agentId of ['kimi-code', 'qwen-code', 'opencode']) {
    const g = make(agentId, extra, token);
    if (agentId === 'kimi-code') {
      const c = parse(g.document.content); assert.equal(c.providers.yunqiao.api_key, token); assert.equal(c.models.yunqiao.model, model);
    } else {
      const c = JSON.parse(g.document.content);
      assert.equal(agentId === 'qwen-code' ? c.env.YUNQIAO_API_KEY : c.provider.yunqiao.options.apiKey, token);
    }
    assert(!g.command.content.includes(token)); assert(!g.command.content.includes(model));
    assert(!JSON.stringify(make(agentId, extra)).includes(token));
  }
});
check('Unsupported protocols, invalid fields, and cross-client variants fail without leaking input', () => {
  for (const protocol of ['anthropic', 'openai-responses', 'gemini', 'unknown']) assert.throws(() => make('kimi-code', { protocol }), /Chat Completions/);
  for (const baseUrl of ['file:///tmp/private', 'https://user:secret@example.com/v1', 'https://example.com/v1?key=secret', 'https://example.com/v1#secret', 'http://localhost/\nsecret']) {
    assert.throws(() => make('workbuddy', { parameters: { baseUrl, model: 'model' } }), error => !error.message.includes('secret'));
  }
  assert.throws(() => make('workbuddy', { variant: 'opencode-v2' }), /版本不匹配/);
  assert.throws(() => make('kimi-code', { parameters: { ...base.parameters, model: 'bad\nsecret' } }), /模型 ID无效/);
  assert.throws(() => make('opencode', {}, 'bad\nsecret'), /访问令牌无效/);
  assert.deepEqual(manualGuideVariants('zcode'), []);
  const generic = make('deepseek'); assert.equal(generic.document, undefined);
  assert(generic.notices.some(note => note.includes('不会替换 DeepSeek 官方网页')));
});
check('Only the Linux Codex guide explains the limits of PATH detection', () => {
  const notice = 'ChatGPT 桌面版可能自带 Codex CLI。在 PATH 中找不到 codex，不代表桌面版未安装，也不能据此判断能否沿用桌面版的登录状态。';
  assert(make('codex', { platform: 'linux' }).notices.includes(notice));
  for (const platform of ['win32', 'darwin']) assert(!make('codex', { platform }).notices.includes(notice));
  assert(!make('opencode', { platform: 'linux' }).notices.includes(notice));
});
console.log(`${passed} manual guide checks passed`);
