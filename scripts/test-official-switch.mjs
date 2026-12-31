/** Desktop account switch on disposable, initially API-routed client profiles only. */
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parse as parseToml } from 'smol-toml';
import { parse as parseEnv } from 'dotenv';

const workspace = path.resolve(import.meta.dirname, '..');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-official-')));
const oldHome = process.env.AURORA_CLIENT_HOME;
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const aliases = ['codex-cli', 'chatgpt-desktop', 'codex-desktop'];
const targets = ['codex-cli', 'claude-code', 'claude-desktop', 'gemini-cli', 'copilot-cli'];
const clean = value => assert(!/fixture-(gateway|secret|token|private)/.test(JSON.stringify(value)));
let passed = 0;
const check = (label, fn) => { fn(); console.log('PASS ' + label); passed++; };
try {
  const bundle = path.join(scratch, 'switch.cjs');
  await build({ stdin: { resolveDir: workspace, loader: 'ts', contents: [
    "export * from './src/core/agents/officialSwitch.ts';", "export * from './src/core/agents/adapters.ts';",
    "export * from './src/core/store/index.ts';", "export { parse as jsonc } from 'jsonc-parser/lib/esm/main.js';",
  ].join('\n') }, outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  const { AuroraStore, getAdapter, officialSwitch, jsonc } = createRequire(import.meta.url)(bundle);
  function fixture(id, mode = 'gateway', { modelMap, authMode, contextWindow } = {}) {
    const home = fs.mkdtempSync(path.join(scratch, id + '-'));
    process.env.AURORA_CLIENT_HOME = home;
    const store = new AuroraStore(path.join(home, 'app'));
    store.saveSettings({ gatewayToken: 'fixture-gateway-token', gatewayPort: 3425, gatewayHost: '127.0.0.1' });
    const adapter = getAdapter(id), files = adapter.configPaths();
    const model = 'claude-sonnet-4-6';
    const provider = store.saveProvider({ name: 'fixture', format: adapter.protocol, baseUrl: 'https://fixture.invalid/v1', enabled: true,
      apiKeys: [{ id: 'test', label: 'test', key: 'fixture-secret', enabled: true, weight: 1 }],
      models: [model, ...Object.values(modelMap ?? {})].map(id => ({ id, contextWindow })) });
    const request = (revision, agentId = id) => {
      const result = officialSwitch(store, { agentId, revision });
      clean(result);
      return result;
    };
    const connect = () => {
      const result = adapter.connect({ provider, model, modelMap, mode, authMode,
        ...(authMode === 'coexist' ? { modelCatalogPath: path.join(store.dir, 'codex-model-catalog.json') } : {}),
        gatewayUrl: 'http://127.0.0.1:3425', token: 'fixture-gateway-token',
        historyProviderIds: ['previous'], ...(id === 'claude-code' ? { skipOnboarding: true } : {}) });
      assert(result.ok, result.message);
      store.saveAgents((id === 'codex-cli' ? aliases : [id]).map(agent => ({ id: agent, connected: true, providerId: provider.id, model,
        configPath: files[0], modelMap, mode, authMode, backupPath: result.backup })));
      return result.backup;
    };
    return { id, home, files, provider, store, connect, request };
  }
  function apply(f, id) {
    const before = f.files.map(file => fs.existsSync(file) ? read(file) : null);
    const previous = JSON.stringify(f.store.listAgents());
    const preview = f.request(undefined, id);
    assert(preview.ok && preview.needsSwitch && preview.revision, preview.message);
    assert.deepEqual(f.files.map(file => fs.existsSync(file) ? read(file) : null), before);
    assert.equal(JSON.stringify(f.store.listAgents()), previous);
    const done = f.request(preview.revision, id);
    assert(done.ok && done.configApplied && done.backup, done.message);
    const backups = json(done.backup).files;
    for (const entry of backups) assert.equal(read(entry.backup), before[f.files.indexOf(entry.path)]);
    for (const target of f.id === 'codex-cli' ? aliases : [f.id]) {
      const state = f.store.listAgents()[target];
      assert(!state.connected && !state.providerId && !state.pendingReapply);
    }
    assert.equal(f.store.getProvider(f.provider.id).apiKeys[0].key, 'fixture-secret');
    const again = f.request();
    assert(again.ok && !again.needsSwitch, again.message);
  }
  check('A relay shortcut survives restart without login, elevated privileges, API credentials or an active reference', () => {
    for (const id of ['codex-cli', 'claude-code']) {
      const roles = id === 'claude-code' ? { haiku: 'small' } : undefined;
      const f = fixture(id, 'direct', { modelMap: roles });
      f.connect();
      f.store.saveAgent({ id, connected: true, permissionMode: 'full-access', skipOnboarding: true });
      apply(f);
      const disk = new AuroraStore(f.store.dir);
      for (const target of id === 'codex-cli' ? aliases : [id]) {
        const record = disk.listAgents()[target];
        assert(!record.providerId && !record.backupPath && !record.permissionMode && !record.skipOnboarding);
        assert(fs.existsSync(record.officialSwitchBackup));
        assert.deepEqual(record.lastRelay, { providerId: f.provider.id, model: 'claude-sonnet-4-6', mode: 'direct', authMode: 'api',
          ...(roles ? { modelMap: roles } : {}) });
        clean(record.lastRelay);
      }
      const portable = disk.exportAll().agents[id];
      assert(!portable.lastRelay && !portable.officialSwitchBackup);
      const text = read(f.files[0]);
      disk.deleteProvider(f.provider.id);
      for (const agent of Object.values(new AuroraStore(f.store.dir).listAgents())) {
        assert(!agent.lastRelay && fs.existsSync(agent.officialSwitchBackup));
      }
      assert.equal(read(f.files[0]), text);
    }
  });
  for (const id of ['claude-code', 'gemini-cli']) {
    check(id + ' protects a verified direct destination even when the old supplier is still recorded', () => {
      const f = fixture(id, 'direct'), [settings, env] = f.files;
      const backup = f.connect();
      const provider = f.store.saveProvider({ name: 'Other', format: f.provider.format, enabled: true,
        baseUrl: 'https://other.invalid/v1', models: f.provider.models, apiKeys: f.provider.apiKeys });
      // The adapter wrote the new client files, but the connection record failed to save.
      const result = getAdapter(id).connect({ provider, model: provider.models[0].id, mode: 'direct',
        gatewayUrl: 'http://127.0.0.1:3425', token: 'fixture-gateway-token' });
      assert(result.ok, result.message);
      const blocked = key => assert.throws(() => f.store.deleteProvider(key), e => {
        clean(e.message); return /Claude Code|Gemini CLI/.test(e.message);
      });
      blocked(provider.id);
      const file = id === 'claude-code' ? settings : env, direct = read(file);
      write(file, direct.replace('fixture-secret', 'fixture-private'));
      blocked(f.provider.id);
      if (id === 'gemini-cli') {
        write(file, direct.replace('GOOGLE_GENAI_API_VERSION="v1"', 'GOOGLE_GENAI_API_VERSION="v2"'));
        assert.notEqual(read(file), direct);
        blocked(f.provider.id);
      }
      write(file, direct);
      const duplicate = f.store.saveProvider({ name: 'Duplicate', format: provider.format, enabled: true,
        baseUrl: provider.baseUrl, models: provider.models, apiKeys: provider.apiKeys });
      blocked(f.provider.id);
      f.store.saveProvider({ id: duplicate.id, baseUrl: 'https://duplicate.invalid/v1' });
      f.store.saveAgent({ id, pendingReapply: true });
      blocked(f.provider.id);
      f.store.saveAgent({ id, pendingReapply: false });
      const before = f.files.map(read);
      f.store.deleteProvider(f.provider.id);
      const disk = new AuroraStore(f.store.dir);
      assert(!disk.listAgents()[id].connected);
      assert.equal(disk.listAgents()[id].backupPath, backup);
      assert.throws(() => disk.deleteProvider(provider.id), /Claude Code|Gemini CLI/);
      assert.deepEqual(f.files.map(read), before);
    });
    for (const field of ['id', 'name', 'presetId']) {
      check(id + ' protects mixed gateway routes by ' + field + ' and clears them on account switch', () => {
        const f = fixture(id), [settings, env] = f.files;
        f.connect();
        const other = f.store.saveProvider({ name: 'Other', presetId: 'other-preset', enabled: true,
          format: f.provider.format, baseUrl: 'https://other.invalid/v1', models: f.provider.models, apiKeys: f.provider.apiKeys });
        const route = other[field] + '/second';
        if (id === 'claude-code') {
          const data = json(settings);
          data.env.ANTHROPIC_MODEL = route;
          data.env.ANTHROPIC_DEFAULT_SONNET_MODEL = route;
          data.env.CLAUDE_CODE_SUBAGENT_MODEL = route;
          data.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = 'personal/custom';
          write(settings, JSON.stringify(data));
        } else {
          write(settings, '// personal settings\n' + read(settings).replace(f.provider.id + '/claude-sonnet-4-6', route));
        }
        for (const key of [f.provider.id, other.id]) assert.throws(() => f.store.deleteProvider(key), /Claude Code|Gemini CLI/);
        apply(f);
        if (id === 'claude-code') {
          assert.deepEqual(json(settings).env, { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'personal/custom' });
        } else {
          assert.equal(jsonc(read(settings)).security.auth.selectedType, 'oauth-personal');
          assert.equal(jsonc(read(settings)).model?.name, undefined);
          assert(read(settings).includes('// personal settings'));
          assert(!parseEnv(read(env)).GEMINI_MODEL);
        }
      });
    }
    check(id + ' verifies the on-disk relay before deleting an old supplier, including all role and file overrides', () => {
      const f = fixture(id), [settings, env] = f.files;
      const backup = f.connect();
      const newProvider = f.store.saveProvider({ name: 'Other', format: f.provider.format, enabled: true,
        baseUrl: 'https://other.invalid/v1', models: f.provider.models, apiKeys: f.provider.apiKeys });
      const oldRoute = f.provider.id + '/claude-sonnet-4-6', newRoute = newProvider.id + '/claude-sonnet-4-6';
      const blocked = key => assert.throws(() => f.store.deleteProvider(key), e => {
        clean(e.message); return /Claude Code|Gemini CLI/.test(e.message);
      });
      if (id === 'claude-code') {
        const data = json(settings);
        for (const field of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL']) {
          data.env[field] = newRoute;
        }
        assert.equal(data.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, oldRoute);
        write(settings, JSON.stringify(data));
      } else {
        write(settings, '// personal settings\n' + read(settings).replace(oldRoute, newRoute));
        assert.equal(parseEnv(read(env)).GEMINI_MODEL, oldRoute);
      }
      blocked(newProvider.id); blocked(f.provider.id);
      const last = id === 'claude-code' ? settings : env;
      write(last, read(last).replaceAll(oldRoute, newRoute));
      const before = f.files.map(read);
      blocked(newProvider.id);
      f.store.deleteProvider(f.provider.id);
      const disk = new AuroraStore(f.store.dir);
      assert.equal(disk.getProvider(f.provider.id), undefined);
      assert(!disk.listAgents()[id].connected);
      assert.equal(disk.listAgents()[id].backupPath, backup);
      assert.throws(() => disk.deleteProvider(newProvider.id), /Claude Code|Gemini CLI/);
      assert.deepEqual(f.files.map(read), before);
    });
    check(id + ' does not discard the original binding based on unreadable, moved, foreign or pending configuration', () => {
      const f = fixture(id), [settings, env] = f.files;
      f.connect();
      const previous = read(settings);
      const protect = () => assert.throws(() => f.store.deleteProvider(f.provider.id), e => {
        clean(e.message); return /请/.test(e.message);
      });
      write(settings, '{fixture-private');
      protect();
      const tokenFile = id === 'claude-code' ? settings : env;
      write(settings, previous);
      write(tokenFile, read(tokenFile).replace('fixture-gateway-token', 'fixture-private'));
      protect();
      write(settings, id === 'claude-code' ? '{"theme":"dark"}' : '{"security":{"auth":{"selectedType":"oauth-personal"}}}');
      if (id === 'gemini-cli') write(env, 'CUSTOM=keep\n');
      f.store.saveAgent({ id, configPath: path.join(f.home, 'unrelated.json') });
      protect();
      f.store.saveAgent({ id, configPath: settings, connected: false, pendingReapply: true });
      protect();
      f.store.saveAgent({ id, connected: true, pendingReapply: false });
      f.store.deleteProvider(f.provider.id);
      assert(!f.store.getProvider(f.provider.id));
    });
  }
  check('Stale connections are cleared without offering a shortcut to an unverified relay', () => {
    const f = fixture('codex-cli');
    f.connect();
    write(f.files[0], 'model_provider="openai"\n');
    const preview = f.request(); assert(preview.ok && preview.needsSwitch && !preview.files.length);
    assert(f.request(preview.revision).ok);
    assert(Object.values(f.store.listAgents()).every(state => !state.lastRelay));
  });
  check('First-use login asks for no key, writes no client files and does not create a connection', () => {
    for (const id of targets) {
      const f = fixture(id);
      const result = f.request(); assert(result.ok && !result.needsSwitch, result.message);
      assert(f.files.every(file => !fs.existsSync(file)));
      assert.deepEqual(f.store.listAgents(), {});
    }
  });
  check('Codex restores personal context limits after a verified coexistence catalog removed them', () => {
    const f = fixture('codex-cli', 'gateway', { authMode: 'coexist', contextWindow: 272000 }), [file] = f.files;
    write(path.join(f.home, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture-token' } }));
    write(file, 'model_context_window=125000\nmodel_auto_compact_token_limit=110000\n');
    f.connect();
    assert.equal(parseToml(read(file)).model_context_window, undefined);
    apply(f);
    const current = parseToml(read(file));
    assert.equal(current.model_context_window, 125000);
    assert.equal(current.model_auto_compact_token_limit, 110000);
  });
  for (const mode of ['gateway', 'direct']) {
    check('Codex ' + mode + ' releases verified relay context limits and respects pre-existing settings', () => {
      for (const previous of ['', 'model_context_window=180000\n']) {
        const f = fixture('codex-cli', mode, { contextWindow: 272000 }), [file] = f.files;
        if (previous) write(file, previous);
        f.connect();
        assert.equal(parseToml(read(file)).model_auto_compact_token_limit, 244800);
        assert.match(f.request().message, /接入前的设置/);
        apply(f);
        const current = parseToml(read(file));
        assert.equal(current.model_context_window, previous ? 180000 : undefined);
        assert.equal(current.model_auto_compact_token_limit, undefined);
      }
    });
    check('Codex ' + mode + ' preserves newer limits and does not block switching if the backup is gone', () => {
      for (const edited of [true, false]) {
        const f = fixture('codex-cli', mode, { contextWindow: 272000 }), [file] = f.files;
        const manifest = f.connect(), preview = f.request();
        if (edited) write(file, read(file).replace('244800', '202000'));
        else fs.unlinkSync(manifest);
        assert(!f.request(preview.revision).ok);
        assert.match(f.request().message, /手动核对/);
        apply(f);
        assert.equal(parseToml(read(file)).model_auto_compact_token_limit, edited ? 202000 : 244800);
      }
    });
    const modelMap = { opus: 'opus-upstream', sonnet: 'sonnet-upstream', haiku: 'haiku-upstream' };
    check('Claude Code ' + mode + ' removes verified role mappings and keeps a newer manual override', () => {
      const f = fixture('claude-code', mode, { modelMap }), [file] = f.files;
      fs.unlinkSync(f.connect());
      const env = json(file).env;
      assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, (mode === 'direct' ? '' : f.provider.id + '/') + modelMap.opus);
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'chosen-by-user';
      env.OTHER = 'keep';
      write(file, JSON.stringify({ env }));
      apply(f);
      assert.deepEqual(json(file).env, { ANTHROPIC_DEFAULT_SONNET_MODEL: 'chosen-by-user', OTHER: 'keep' });
    });
    check('Claude Code ' + mode + ' removes managed models when endpoint and token were already removed', () => {
      const f = fixture('claude-code', mode, { modelMap }), [file] = f.files;
      f.connect();
      const env = json(file).env;
      delete env.ANTHROPIC_BASE_URL; delete env.ANTHROPIC_AUTH_TOKEN;
      env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'personal-opus';
      write(file, JSON.stringify({ env }));
      apply(f);
      assert.deepEqual(json(file).env, { ANTHROPIC_DEFAULT_OPUS_MODEL: 'personal-opus' });
    });
    check('Claude Code ' + mode + ' allows switching after a manual model change without deleting that choice', () => {
      const f = fixture('claude-code', mode, { modelMap }), [file] = f.files;
      f.connect();
      write(file, JSON.stringify({ env: { ...json(file).env, ANTHROPIC_MODEL: 'personal-claude' } }));
      apply(f);
      assert.deepEqual(json(file).env, { ANTHROPIC_MODEL: 'personal-claude' });
    });
    check('Gemini ' + mode + ' can finish a partial OAuth switch while preserving edits between attempts', () => {
      const f = fixture('gemini-cli', mode), [settings, env] = f.files;
      f.connect(); const preview = f.request(), previous = fs.renameSync, before = read(env);
      try {
        fs.renameSync = function(src, dest) {
          if (dest === env) throw Object.assign(new Error('fixture-private'), { code: 'EROFS' });
          return previous.call(this, src, dest);
        };
        const result = f.request(preview.revision);
        assert(!result.ok && result.partialConfig && fs.existsSync(result.backup), result.message);
        assert.deepEqual(result.appliedFiles, [settings]); assert.equal(result.failedFile, env);
        assert.equal(jsonc(read(settings)).security.auth.selectedType, 'oauth-personal');
        assert.equal(read(env), before);
      } finally { fs.renameSync = previous; }
      write(settings, JSON.stringify({ ...jsonc(read(settings)), theme: 'personal' }));
      fs.appendFileSync(env, '\nCUSTOM=keep\n');
      assert.deepEqual(f.request().files, [env]);
      apply(f);
      assert.deepEqual(parseEnv(read(env)), { CUSTOM: 'keep' });
      assert.equal(jsonc(read(settings)).theme, 'personal');
    });
    check('Codex ' + mode + ' clears shared routing and active profile without replaying an older relay', () => {
      const f = fixture('codex-cli', mode), [file] = f.files;
      write(file, 'profile="account"\nmodel_provider="old-relay"\nmodel="old"\napproval_policy="on-request"\n[profiles.account]\nmodel_provider="old-relay"\n[profiles.other]\nmodel="untouched"\n[mcp_servers.keep]\ncommand="fixture"\n');
      const auth = path.join(f.home, '.codex', 'auth.json'), history = path.join(f.home, '.codex', 'sessions', 'keep.jsonl');
      write(auth, 'fixture-token'); write(history, 'fixture-private');
      const manifest = f.connect();
      fs.unlinkSync(manifest);
      fs.appendFileSync(file, '\n[tools]\nkeep=true\n');
      apply(f, mode === 'gateway' ? 'chatgpt-desktop' : 'codex-desktop');
      const config = parseToml(read(file));
      assert(!config.model_provider && !config.model && !config.profiles.account.model_provider && !config.profiles.account.model);
      assert.equal(config.approval_policy, 'on-request'); assert.equal(config.profiles.other.model, 'untouched');
      assert(config.tools.keep && config.mcp_servers.keep.command === 'fixture');
      assert(!read(file).includes('yunqiao-history-provider:'));
      assert.equal(read(auth), 'fixture-token'); assert.equal(read(history), 'fixture-private');
    });
    check('Claude Code ' + mode + ' preserves onboarding, permissions, plugins and newer settings without the old backup', () => {
      const f = fixture('claude-code', mode), [file, onboarding] = f.files;
      write(file, '{"env":{"OTHER":"kept","ANTHROPIC_API_KEY":"fixture-private"},"permissions":{"defaultMode":"plan"}}');
      const manifest = f.connect(); fs.unlinkSync(manifest);
      const old = read(onboarding); write(file, JSON.stringify({ ...json(file), enabledPlugins: { custom: true } }));
      apply(f);
      assert.deepEqual(json(file), { env: { OTHER: 'kept' }, permissions: { defaultMode: 'plan' }, enabledPlugins: { custom: true } });
      assert.equal(read(onboarding), old);
    });
    check('Gemini ' + mode + ' selects personal OAuth, preserving JSONC comments and unrelated variables', () => {
      const f = fixture('gemini-cli', mode), [file, env] = f.files;
      write(file, '{\n// keep\n"model":{"name":"old","temperature":0.5},"other":true\n}');
      write(env, 'MY_CUSTOM="keep"\n# original\n');
      f.connect(); apply(f);
      assert(read(file).includes('// keep'));
      assert.deepEqual(jsonc(read(file)), { security: { auth: { selectedType: 'oauth-personal' } }, model: { temperature: 0.5 }, other: true });
      assert.deepEqual(parseEnv(read(env)), { MY_CUSTOM: 'keep' }); assert(read(env).includes('# original'));
    });
    check('Copilot ' + mode + ' drops only the selected managed provider and keeps the original name collision', () => {
      const f = fixture('copilot-cli', mode), [registry, settings] = f.files;
      write(registry, '{"providers":[{"name":"yunqiao"}],"models":[]}');
      write(settings, '{\n// keep\n"theme":"dark",\n}');
      f.connect(); apply(f);
      assert.deepEqual(json(registry), { providers: [{ name: 'yunqiao' }], models: [] });
      assert.deepEqual(jsonc(read(settings)), { theme: 'dark' }); assert(read(settings).includes('// keep'));
    });
  }
  check('Claude Desktop switches both 3p markers to 1p without editing inactive profiles or preferences', () => {
    const f = fixture('claude-desktop'), [regular, third, meta, profile] = f.files;
    write(regular, '{"deploymentMode":"3p","mcpServers":{"example":true}}');
    write(third, '{"deploymentMode":"3p","preferences":{"theme":"light"}}');
    f.connect(); const before = [read(meta), read(profile)]; apply(f);
    assert.deepEqual(json(regular), { deploymentMode: '1p', mcpServers: { example: true } });
    assert.deepEqual(json(third), { deploymentMode: '1p', preferences: { theme: 'light' } });
    assert.deepEqual([read(meta), read(profile)], before);
  });
  check('Coexistence detaches only the local endpoint and catalog, leaving files and accounts alone', () => {
    const f = fixture('codex-cli'), [file] = f.files;
    const catalog = path.join(f.store.dir, 'codex-model-catalog.json');
    write(catalog, 'fixture-private');
    write(file, 'model_provider="openai"\nmodel="official/gpt-5"\nopenai_base_url="http://127.0.0.1:3425/codex-coexist/v1"\nmodel_catalog_json=' + JSON.stringify(catalog) + '\n');
    const preview = f.request(); assert(preview.ok && preview.needsSwitch);
    assert(f.request(preview.revision).ok);
    assert.deepEqual(Object.keys(parseToml(read(file))), []); assert.equal(read(catalog), 'fixture-private');
  });
  for (const mode of ['direct', 'coexist']) {
    check('Codex ' + mode + ' detaches routing after selecting a personal profile, preserving native and inactive choices', () => {
      const f = mode === 'direct' ? fixture('codex-cli', mode) : fixture('codex-cli', 'gateway', { authMode: 'coexist' });
      const [file] = f.files, auth = path.join(f.home, '.codex', 'auth.json');
      write(auth, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture-token' } }));
      const originalAuth = read(auth);
      write(file, 'profile="work"\n[profiles.work]\nmodel="old"\n[profiles.personal]\nmodel_provider="openai"\nmodel="gpt-personal"\n');
      f.connect();
      const installed = parseToml(read(file));
      write(file, read(file).replace('profile="work"', 'profile="personal"'));
      apply(f);
      const cfg = parseToml(read(file));
      assert.equal(cfg.profile, 'personal');
      assert(!cfg.model && !cfg.model_provider && !cfg.openai_base_url && !cfg.model_catalog_json);
      assert.deepEqual(cfg.profiles.personal, installed.profiles.personal);
      assert.deepEqual(cfg.profiles.work, installed.profiles.work);
      assert.equal(read(auth), originalAuth);
    });
  }
  check('Codex direct removes a proven relay model when only model_provider was changed back to openai', () => {
    const f = fixture('codex-cli', 'direct'), [file] = f.files;
    f.connect();
    write(file, read(file).replace(/model_provider\s*=\s*"yunqiao"/, 'model_provider="openai"'));
    assert.equal(parseToml(read(file)).model_provider, 'openai');
    apply(f);
    const cfg = parseToml(read(file));
    assert(!cfg.model); assert.equal(cfg.model_provider, 'openai');
  });
  check('A shared bare model name alone cannot identify an old direct connection', () => {
    for (const id of ['codex-cli', 'claude-code']) {
      const f = fixture(id, 'direct'), [file] = f.files;
      f.connect();
      const personal = id === 'codex-cli' ? 'model_provider="openai"\nmodel="claude-sonnet-4-6"\n'
        : '{"env":{"ANTHROPIC_MODEL":"claude-sonnet-4-6"}}';
      write(file, personal);
      const preview = f.request();
      assert(preview.ok && preview.needsSwitch && !preview.files.length, preview.message);
      assert(f.request(preview.revision).ok);
      assert.equal(read(file), personal);
    }
  });
  check('Coexistence preserves an unrelated private model name that contains a slash', () => {
    const f = fixture('codex-cli'), [file] = f.files;
    f.connect();
    write(file, 'profile="personal"\nmodel="official/gpt-5"\nopenai_base_url="http://127.0.0.1:3425/codex-coexist/v1"\n' +
      '[profiles.personal]\nmodel_provider="openai"\nmodel="custom/gpt-personal"\n');
    apply(f);
    const cfg = parseToml(read(file));
    assert(!cfg.openai_base_url && !cfg.model);
    assert.equal(cfg.profiles.personal.model, 'custom/gpt-personal');
  });
  check('Stale previews, arbitrary client IDs, caller paths and unowned overrides are rejected', () => {
    const f = fixture('codex-cli'), [file] = f.files;
    f.connect();
    const before = read(file), first = f.request();
    assert(!officialSwitch(f.store, { agentId: f.id, revision: first.revision, path: file }).ok);
    assert(!officialSwitch(f.store, { agentId: 'custom' }).ok);
    assert(!f.request('bad').ok);
    assert.equal(read(file), before);
    write(file, 'model_provider="external"\n');
    assert(!f.request(first.revision).ok); assert(!f.request().ok);
    assert.equal(read(file), 'model_provider="external"\n'); assert(f.store.listAgents()[f.id].connected);
    write(file, before); const fresh = f.request();
    f.store.saveAgent({ id: 'gemini-cli', connected: true });
    assert(!f.request(fresh.revision).ok); assert.equal(read(file), before);
    process.env.AURORA_CLIENT_HOME = path.join(f.home, 'different-profile');
    assert(!f.request().ok); assert.equal(read(file), before);
    assert(f.store.listAgents()[f.id].connected);
  });
  check('Manual Claude credentials and API overrides are not cleared', () => {
    const f = fixture('claude-code'), [file] = f.files;
    f.connect();
    const env = { ...json(file).env, ANTHROPIC_BASE_URL: 'https://example.invalid', ANTHROPIC_AUTH_TOKEN: 'fixture-private' };
    write(file, JSON.stringify({ env }));
    assert(!f.request().ok); assert.deepEqual(json(file), { env });
  });
  check('Codex clears a routed model and catalog after manually changing only the provider', () => {
    const f = fixture('codex-cli'), [file] = f.files;
    f.connect();
    const catalog = path.join(f.store.dir, 'codex-api-model-catalog.json');
    write(file, 'model_provider="openai"\nmodel="' + f.provider.id + '/wrong"\nmodel_catalog_json=' + JSON.stringify(catalog) + '\n');
    apply(f);
    const cfg = parseToml(read(file));
    assert.equal(cfg.model_provider, 'openai'); assert(!cfg.model_catalog_json && !cfg.model);
  });
  check('Codex inherited provider clears routed overrides in the active profile only', () => {
    const f = fixture('codex-cli'), [file] = f.files;
    f.connect();
    write(file, 'profile="work"\n' + read(file) + '\n[profiles.work]\nmodel="relay"\n[profiles.keep]\nmodel="old"\n');
    apply(f);
    const cfg = parseToml(read(file)); assert(!cfg.profiles.work.model); assert.equal(cfg.profiles.keep.model, 'old');
  });
  check('Unrelated onboarding/account data is not loaded during Claude Code switch', () => {
    const f = fixture('claude-code'), [file, onboarding] = f.files;
    f.connect();
    const readFile = fs.readFileSync;
    let accessed = false;
    fs.readFileSync = function(filename, ...args) {
      if (filename === onboarding) accessed = true;
      return readFile.call(this, filename, ...args);
    };
    try {
      const preview = f.request(); assert(preview.ok && f.request(preview.revision).ok);
      assert(!accessed); assert(!json(file).env);
    } finally { fs.readFileSync = readFile; }
  });
  check('Gemini switches effective JSONC sections and accepts a BOM on the first managed .env assignment', () => {
    const f = fixture('gemini-cli'), [file, env] = f.files;
    write(file, '{"security":{"first":true},"security":{"second":true},"model":{"first":true},"model":{"second":true}}');
    f.connect(); write(env, '\uFEFF' + read(env));
    apply(f);
    assert.deepEqual(jsonc(read(file)), { security: { second: true, auth: { selectedType: 'oauth-personal' } }, model: { second: true } });
    assert.deepEqual(parseEnv(read(env)), {});
  });
  check('Copilot can finish cleanup after the registry file was locked on the first attempt', () => {
    const f = fixture('copilot-cli'), [registry, settings] = f.files;
    f.connect(); const preview = f.request(), previous = fs.renameSync;
    try {
      fs.renameSync = function(src, dest) {
        if (dest === registry) throw Object.assign(new Error('fixture-private'), { code: 'EROFS' });
        return previous.call(this, src, dest);
      };
      const result = f.request(preview.revision);
      assert(!result.ok && result.partialConfig); assert.equal(result.failedFile, registry);
      assert(!jsonc(read(settings)).model);
    } finally { fs.renameSync = previous; }
    apply(f);
    assert.deepEqual(json(registry), { providers: [], models: [] });
  });
  check('Partial file failure retains completed writes, returns the backup and can be retried', () => {
    const f = fixture('claude-desktop'), [first, second] = f.files;
    f.connect(); const preview = f.request(), previous = fs.renameSync;
    let result;
    try {
      fs.renameSync = function(src, dest) {
        if (dest === second) throw Object.assign(new Error('fixture-private'), { code: 'EROFS' });
        return previous.call(this, src, dest);
      };
      result = f.request(preview.revision);
    } finally { fs.renameSync = previous; }
    assert(!result.ok && result.configApplied && result.partialConfig);
    assert.deepEqual(result.appliedFiles, [first]); assert.equal(result.failedFile, second);
    assert(fs.existsSync(result.backup)); assert(f.store.listAgents()[f.id].connected);
    assert.equal(json(first).deploymentMode, '1p'); assert.equal(json(second).deploymentMode, '3p');
    apply(f);
  });
  check('State write failure keeps the file and offers to clear stale state on a new preview', () => {
    const f = fixture('codex-cli'), [file] = f.files;
    f.connect(); const preview = f.request(), previous = f.store.saveAgentsIfUnchanged;
    f.store.saveAgentsIfUnchanged = () => { throw new Error('fixture-private'); };
    const result = f.request(preview.revision);
    assert(!result.ok && result.configApplied && result.backup);
    assert(!parseToml(read(file)).model_provider);
    f.store.saveAgentsIfUnchanged = previous;
    const retry = f.request(); assert(retry.ok && retry.needsSwitch && !retry.files.length, retry.message);
    assert(f.request(retry.revision).ok); assert(!f.store.listAgents()[f.id].connected);
  });
  console.log('Official switch: ' + passed + ' checks passed.');
} finally {
  if (oldHome === undefined) delete process.env.AURORA_CLIENT_HOME; else process.env.AURORA_CLIENT_HOME = oldHome;
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
}
