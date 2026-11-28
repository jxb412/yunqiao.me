import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'aurora-extension-test-'));
process.env.AURORA_CLIENT_HOME=path.join(tmp,'client');
await build({stdin:{contents:`export * from './src/core/extensions/index.ts';export * from './src/core/extensions/models.ts';export * from './src/core/extensions/catalog.ts';export * from './src/core/extensions/market.ts';export * from './src/core/extensions/runtime.ts';export * from './src/core/extensions/usage.ts';export * from './src/core/extensions/sessions.ts';export * from './src/core/extensions/nativeModules.ts';export * from './src/core/extensions/nativeCapture.ts';export * from './src/core/extensions/operations.ts';export * from './src/core/extensions/workView.ts';export * from './src/core/extensions/theme.ts';export * from './src/core/extensions/dictation.ts';export * from './src/core/extensions/stepwise.ts';export * from './src/core/gateway/liveUsage.ts';export * from './src/core/injector.ts';export {AuroraStore} from './src/core/store/index.ts';`,resolveDir:process.cwd(),loader:'ts'},bundle:true,platform:'node',format:'cjs',outfile:path.join(tmp,'bundle.cjs'),logLevel:'silent'});
// Match packaged main's CommonJS context and adjacent worker layout.
await Promise.all([
  ['src/core/readOnlyWorker.ts','read-only-worker.cjs'],
  ['src/core/agents/detectionWorker.ts','detection-worker.cjs'],
].map(([entry,outfile])=>build({entryPoints:[entry],bundle:true,platform:'node',format:'cjs',outfile:path.join(tmp,outfile),logLevel:'silent'})));
const m=createRequire(import.meta.url)(path.join(tmp,'bundle.cjs'));
const store=new m.AuroraStore(path.join(tmp,'store'));
let passed=0;function test(name,fn){fn();passed++;console.log(`✓ ${name}`);}async function atest(name,fn){await fn();passed++;console.log(`✓ ${name}`);}
test('desktop model catalogs recognize new and legacy managed providers and report the actual native identifier',()=>{
  const isolated=new m.AuroraStore(path.join(tmp,'model-catalog-store')),file=path.join(process.env.AURORA_CLIENT_HOME,'.codex','config.toml');
  const before=fs.existsSync(file)?fs.readFileSync(file):undefined;fs.mkdirSync(path.dirname(file),{recursive:true});
  const provider=isolated.saveProvider({name:'Catalog fixture',format:'openai-responses',baseUrl:'https://fixture.test/v1',models:[{id:'first-model'},{id:'profile-model'}]});
  isolated.saveAgent({id:'chatgpt-desktop',connected:true,providerId:provider.id,model:'first-model',mode:'gateway',authMode:'api'});
  try{
    const fingerprints=[];
    for(const managed of ['yunqiao','aurora']){
      const root=`model_provider = "${managed}"\nmodel = "first-model"\n[model_providers.${managed}]\nbase_url = "http://127.0.0.1:3425/v1"\nrequires_openai_auth = false\n`;
      fs.writeFileSync(file,root);
      let catalog=m.desktopModelCatalog(isolated);
      assert.equal(catalog.status,'ok');assert.equal(catalog.model_provider,managed);assert.equal(catalog.codex_model_provider,managed);assert.equal(catalog.sources[0].id,`${managed}:${provider.id}`);assert.deepEqual(catalog.models,['first-model','profile-model']);
      fingerprints.push(m.modelCatalogFingerprint(isolated));assert.equal(fs.readFileSync(file,'utf8'),root);
      const inherited='profile = "工作.默认"\n'+root+'\n[profiles."工作.默认"]\nmodel = "profile-model"\n';
      fs.writeFileSync(file,inherited);catalog=m.desktopModelCatalog(isolated);assert.equal(catalog.codex_model_provider,managed);assert.equal(catalog.default_model,'profile-model');assert.equal(fs.readFileSync(file,'utf8'),inherited);
      const selected=`profile = "工作.默认"\nmodel_provider = "foreign"\n[profiles."工作.默认"]\nmodel_provider = "${managed}"\nmodel = "profile-model"\n[profiles."工作.默认".model_providers.${managed}]\nbase_url = "http://127.0.0.1:3425/v1"\n`;
      fs.writeFileSync(file,selected);catalog=m.desktopModelCatalog(isolated);assert.equal(catalog.codex_model_provider,managed);assert.equal(catalog.default_model,'profile-model');assert.equal(fs.readFileSync(file,'utf8'),selected);
    }
    assert.notEqual(...fingerprints);
    for(const unrelated of ['model_provider = "other"\n','profile = "missing"\nmodel_provider = "yunqiao"\n','model_provider = "yunqiao"\nsecret = "fixture-invalid-secret\n']){
      fs.writeFileSync(file,unrelated);const catalog=m.desktopModelCatalog(isolated);assert.equal(catalog.status,'not_configured');assert(!JSON.stringify(catalog).includes('fixture-invalid-secret'));assert.equal(fs.readFileSync(file,'utf8'),unrelated);
    }
  }finally{if(before)fs.writeFileSync(file,before);else fs.unlinkSync(file);}
});
test('32 upstream builtins and 5 real bundled packages',()=>{assert.equal(m.BUILTINS.length,32);assert.equal(m.BUNDLED.length,5);for(const id of m.BUNDLED)assert.ok(m.manifest(id).renderer.length);});
test('plugin catalogs pinned to public repositories',()=>{assert.equal(m.loadIndex(store,'public').plugins.length,520);assert.equal(m.loadIndex(store,'full').plugins.length,5491);assert.throws(()=>m.validateIndex({schemaVersion:1,repository:'evil/repo',revision:'f'.repeat(40),plugins:[]},'public'));});
await atest('corrupt native install records never become an empty registry or get overwritten on reinstall',async()=>{
  const isolatedStore=new m.AuroraStore(path.join(tmp,'corrupt-plugin-store')),file=path.join(isolatedStore.dir,'extension-native.json'),item=m.loadIndex(isolatedStore,'public').plugins[0],fetch=globalThis.fetch;let requests=0;globalThis.fetch=async()=>{requests++;throw new Error('unexpected network request');};
  try{for(const invalid of ['{"public:previous":{"name":"FIXTURE_SECRET',JSON.stringify({'public:bad':{source:'public',id:'bad',name:'bad',version:'1.0.0',tree:'a'.repeat(40),revision:'b'.repeat(40),enabled:'false'}})]){fs.writeFileSync(file,invalid);assert.throws(()=>m.installedPlugins(isolatedStore),error=>!/FIXTURE_SECRET/.test(error.message));await assert.rejects(()=>m.installNative(isolatedStore,'public',item.id),error=>!/FIXTURE_SECRET/.test(error.message));assert.equal(fs.readFileSync(file,'utf8'),invalid);}assert.equal(requests,0);}finally{globalThis.fetch=fetch;}
});
test('reject traversal, Windows device paths, links and environment secrets',()=>{for(const p of ['../x','a/../x','C:/x','a\\b','/root','a/.git/hooks','a/NUL.txt','.env','x/.env.production','a.','a/'])assert.throws(()=>m.safeRelative(p));assert.equal(m.safeRelative('skills/demo/.env.example'),'skills/demo/.env.example');assert.throws(()=>m.verifyTree([{path:'link',mode:'120000',type:'blob',sha:'f'.repeat(40),size:2}],'f'.repeat(40)));});
test('verify complete git tree and content hashes',()=>{const data=Buffer.from('hello\n'),sha=m.gitBlobHash(data);assert.equal(sha,'ce013625030ba8dba906f756967f9e9ca394464a');const body=Buffer.concat([Buffer.from('100644 hello.txt\0'),Buffer.from(sha,'hex')]),tree=createHash('sha1').update(Buffer.from(`tree ${body.length}\0`)).update(body).digest('hex');assert.equal(m.verifyTree([{path:'hello.txt',mode:'100644',type:'blob',sha,size:6}],tree).length,1);assert.throws(()=>m.verifyTree([{path:'hello.txt',mode:'100644',type:'blob',sha,size:6}],'f'.repeat(40)));});
test('token counts distinguish unknown cached usage from zero',()=>{const rows=[{type:'event_msg',payload:{type:'task_started',turn_id:'turn-1'}},{type:'event_msg',timestamp:'2026-11-15T10:00:00Z',payload:{type:'token_count',info:{last_token_usage:{input_tokens:100,output_tokens:20,total_tokens:120},total_token_usage:{output_tokens:20},model_context_window:1000}}},{type:'event_msg',timestamp:'2026-11-15T10:00:03Z',payload:{type:'token_count',info:{last_token_usage:{input_tokens:200,cached_input_tokens:0,cache_creation_input_tokens:45,output_tokens:30,total_tokens:230},total_token_usage:{output_tokens:50},model_context_window:1000}}}];const events=m.parseUsageLines(rows.map(x=>JSON.stringify(x)).join('\n'));assert.equal(events[0].cached_input_tokens,null);assert.equal(events[0].cache_write_tokens,null);assert.equal(events[1].cached_input_tokens,0);assert.equal(events[1].cache_write_tokens,45);assert.equal(events[1].turn_id,'turn-1');});
test('session lookup verifies ID from actual native metadata',()=>{const id='12345678-1234-1234-1234-123456789012',dir=path.join(process.env.AURORA_CLIENT_HOME,'.codex','sessions','2026');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,`rollout-${id}.jsonl`),JSON.stringify({type:'session_meta',payload:{id}})+'\n'+JSON.stringify({type:'event_msg',payload:{type:'token_count',info:{last_token_usage:{input_tokens:5,output_tokens:2,total_tokens:7}}}}));assert.equal(m.threadUsage(id).events[0].input_tokens,5);assert.throws(()=>m.threadUsage('../../secrets'));});
test('rollout cache isolates client roots and revalidates replaced metadata',()=>{
  const original=process.env.AURORA_CLIENT_HOME,id='12345678-1234-1234-1234-123456789012';const first=m.resolveRollout(id);assert.ok(first);
  try{process.env.AURORA_CLIENT_HOME=path.join(tmp,'other-client');assert.equal(m.resolveRollout(id),null);const dir=path.join(process.env.AURORA_CLIENT_HOME,'.codex','sessions');fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,`rollout-${id}.jsonl`);fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id}}));assert.equal(m.resolveRollout(id),file);fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:'different-session'}}));assert.equal(m.resolveRollout(id),null);}finally{process.env.AURORA_CLIENT_HOME=original;}
});
test('whole renderer and five bundled packages compile without source changes',()=>{const state=m.loadState(store);for(const id of m.BUNDLED)state.entries[`bundled:${id}`]={installed:true,enabled:true};const code=m.buildRuntimeSource(store,state,'');new Function(code);assert.ok(code.includes('缓存读'));assert.ok(code.includes('whale-engine')||code.includes('codexPlusWhaleEngine'));});
test('configuration validates schema and persists false and zero',()=>{assert.deepEqual(m.validateConfig({a:{type:'boolean'},n:{type:'number',min:0,max:1}},{a:false,n:0}),{a:false,n:0});assert.throws(()=>m.validateConfig({n:{type:'number',min:0,max:1}},{n:2}));assert.throws(()=>m.validateConfig({},JSON.parse('{"__proto__":{"polluted":true}}')));});
test('desktop detection stays inside test client directory',()=>{assert.equal(m.detectCodingDesktop().installed,false);const exe=path.join(process.env.AURORA_CLIENT_HOME,'AppData','Local','Programs','ChatGPT','ChatGPT.exe');fs.mkdirSync(path.join(path.dirname(exe),'resources'),{recursive:true});fs.writeFileSync(exe,'fixture');fs.writeFileSync(path.join(path.dirname(exe),'resources','codex.exe'),'fixture');fs.mkdirSync(path.join(path.dirname(exe),'resources','app'));fs.writeFileSync(path.join(path.dirname(exe),'resources','app','package.json'),'{"main":"index.js"}');fs.writeFileSync(path.join(path.dirname(exe),'resources','app','index.js'),'require("electron");');const d=m.inspectCodingDesktop(exe,{platform:'win32',isolatedHome:process.env.AURORA_CLIENT_HOME});assert.equal(d.supportsCodexConfig,true);assert.equal(d.productName,'ChatGPT');});
await atest('management actions install/configure/remove actual package state',async()=>{await m.runExtensionAction({store},'extension.remove',{id:'bundled:typing-effects'});assert.equal(m.effectiveEntry(m.loadState(store),'bundled:typing-effects').installed,false);await m.runExtensionAction({store},'extension.install',{id:'bundled:typing-effects'});await m.runExtensionAction({store},'extension.config',{id:'bundled:typing-effects',config:{effect:'stars'}});assert.equal(m.effectiveEntry(m.loadState(store),'bundled:typing-effects').config.effect,'stars');await assert.rejects(()=>m.runExtensionAction({store},'extension.toggle',{id:'builtin:weixin-desktop-sync',enabled:true}),/微信/);});
await atest('bridge reports actual loading and configuration, and refuses unimplemented mutations',async()=>{const rt=m.runtimeFor(store);const settings=await rt.route('/settings/get',{});assert.equal(settings.providerSyncEnabled,false);assert.equal(settings.codexAppPluginMarketplaceUnlock,true);await assert.rejects(()=>rt.route('/delete',{session_id:'arbitrary'}),/请先连接/);await assert.rejects(()=>rt.route('/settings/set',{gatewayToken:'leak'}),/尚未开放/);const scripts=await rt.route('/user-scripts/list',{});assert.ok(scripts.scripts.every(s=>s.status!=='loaded'));const original=m.loadState(store),state=structuredClone(original);for(const id of ['dictation','stepwise'])state.entries[`builtin:${id}`]={installed:true,enabled:true,config:{}};m.saveState(store,state);try{const list=await m.listExtensions(store,{source:'builtin'});for(const id of ['dictation','stepwise']){const item=list.items.find(x=>x.id===`builtin:${id}`);assert.equal(item.status,'installed');assert.match(item.reason,/供应商/);}}finally{m.saveState(store,original);}});

test('native module plan rejects remote sources and incomplete entries',()=>{assert.throws(()=>m.validateNativeModulePlan({ok:true,modules:[{url:'https://example.test/a.js',patchedSource:'window.__codexPlusNativeFastCompiled="v1";'}]}));assert.throws(()=>m.validateNativeModulePlan({ok:true,modules:[{url:'app://-/assets/a.js',patchedSource:'console.log(1)'}]}));m.validateNativeModulePlan({ok:true,modules:[{url:'app://-/assets/a.js',patchedSource:'window.__codexPlusNativeFastCompiled="v1";'}]});});
await atest('runtime failure cannot report active, and stale history completion stays cancelled',async()=>{
  const rt=new m.ExtensionRuntime(store);let resolveHistory;rt.cdp={connected:true,target:{title:'fixture',url:'app://-/index.html'},replaceScripts:async()=>{},evaluate:async expression=>expression.includes('HistoryTurnRecoveryRuntime')?new Promise(resolve=>{resolveHistory=resolve;}):({ready:false,error:'fixture injection failure',scripts:[{key:'bundled:typing-effects',status:'loaded'}],builtins:[{id:'paste-fix',active:true}]})};
  await assert.rejects(()=>rt.apply(),/fixture injection failure/);const status=await rt.status();assert.deepEqual(status.applied,[]);assert.ok(status.errors.some(e=>e.id==='runtime'));
  rt.startHistory();rt.stopHistory();resolveHistory({status:'unavailable',reason:'stale fixture'});await new Promise(r=>setImmediate(r));assert.equal(rt.historyError,'');
});
await atest('stopping constructor capture waits for in-flight debugger enable and disables it',async()=>{
  let resolveEnable;const calls=[];const cdp={connected:true,evaluate:async()=>({location:{urlRegex:'app://-/assets/fixture.js',lineNumber:1,columnNumber:0}}),send:async method=>{calls.push(method);if(method==='Debugger.enable')await new Promise(resolve=>{resolveEnable=resolve;});return{};}};
  const stop=m.captureNativeClient(cdp);await new Promise(r=>setImmediate(r));assert.ok(resolveEnable);const stopping=stop();resolveEnable();await stopping;assert.deepEqual(calls,['Debugger.enable','Debugger.disable']);
});
await atest('settings bridge and UI serialize mutations, and unsupported package settings fail honestly',async()=>{
  const rt=m.runtimeFor(store);let release;const held=m.extensionOperation(store,()=>new Promise(resolve=>{release=resolve;}));await assert.rejects(()=>rt.route('/settings/set',{codexAppPasteFix:false}),/正在进行/);await assert.rejects(()=>rt.route('/user-scripts/set-config',{key:'bundled:typing-effects',values:{effect:'stars'}}),/正在进行/);release();await held;
  await assert.rejects(()=>m.runExtensionAction({store},'extension.config',{id:'bundled:agent-pet',config:{soundSet:'custom'}}),/尚未接入/);await assert.rejects(()=>rt.route('/user-scripts/set-config',{key:'bundled:agent-pet',values:{codexAppWhaleBalanceProtocol:'custom'}}),/尚未接入/);assert.throws(()=>m.validateConfig({x:{type:'unknown'}},{x:123}),/不支持/);
});
test('all four real upstream themes compile with materialized artwork',()=>{for(const theme of ['dream','snow','glass','tiger'])new Function(m.dreamThemeSource({theme}));});
await atest('gateway live requests stay assigned to the correct thread and preserve unknown cache',async()=>{const rt=m.runtimeFor(store),id='12345678-1234-1234-1234-123456789012';m.trackRequest(store,{id:'live-test',threadId:id,agent:'codex-cli',phase:'streaming',model:'fixture',startedAtMs:Date.now(),attempts:1,autoRetries:0,inputTokens:100,outputTokens:6,cacheRead:0});m.trackRequest(store,{id:'unknown-thread',agent:'codex-cli',phase:'streaming',model:'fixture',startedAtMs:Date.now(),attempts:1,autoRetries:0});const active=await rt.route('/proxy-status',{});assert.equal(active.requests.length,1);assert.equal(active.requests[0].phase,'generating');const events=(await rt.route('/thread-usage-live',{session_id:id})).events;assert.equal(events.at(-1).cached_input_tokens,0);assert.equal(events.at(-1).cache_write_tokens,null);m.finishRequest(store,'live-test');m.finishRequest(store,'unknown-thread');});
await atest('native archive and undo require confirmed IDs and use native API without editing logs',async()=>{const calls=[];const cdp={connected:true,evaluate:async expression=>{const args=JSON.parse('['+expression.slice(expression.indexOf('(')+1,-1)+']');calls.push(args);if(args[0]==='thread/read')return{thread:{id:args[1].threadId,status:'idle'}};return{};}};const id='12345678-1234-1234-1234-123456789012',result=await m.sessionRoute(store,cdp,'/delete',{session_id:id});assert.equal(result.status,'local_deleted');assert.equal(calls[1][0],'thread/archive');const undone=await m.sessionRoute(store,cdp,'/undo',{undo_token:result.undo_token});assert.equal(undone.status,'undone');assert.equal(calls.at(-1)[0],'thread/unarchive');await assert.rejects(()=>m.sessionRoute(store,cdp,'/delete',{session_id:'../secret'}));});
await atest('archive never runs if durable undo record cannot be saved',async()=>{
  const id='12345678-1234-1234-1234-123456789012',original=store.writeExtra,calls=[];store.writeExtra=()=>{throw new Error('fixture disk full');};const cdp={connected:true,evaluate:async expression=>{calls.push(expression);return{thread:{id,status:'idle'}};}};
  try{await assert.rejects(()=>m.sessionRoute(store,cdp,'/delete',{session_id:id}),/fixture disk full/);assert.equal(calls.length,1);assert.ok(calls[0].includes('thread/read'));await assert.rejects(()=>m.sessionRoute(store,cdp,'/undo',{undo_token:'__proto__'}),/撤销记录不存在/);assert.equal(calls.length,1);}finally{store.writeExtra=original;}
});
await atest('selected plugin downloads verify every git object, preserve config, and reinstall retained cache',async()=>{
  const fileMap={'.codex-plugin/plugin.json':Buffer.from(JSON.stringify({name:'fixture-plugin',version:'1.0.0'})),'skills/demo/SKILL.md':Buffer.from('# Fixture\nDo not execute during install.\n'),'bin/tool.sh':Buffer.from('#!/bin/sh\nprintf fixture\n')};
  const entries=[];function tree(prefix=''){const direct=new Map();for(const [file,data]of Object.entries(fileMap)){if(!file.startsWith(prefix))continue;const rest=file.slice(prefix.length),slash=rest.indexOf('/');if(slash<0)direct.set(rest,{path:file,mode:file.endsWith('.sh')?'100755':'100644',type:'blob',sha:m.gitBlobHash(data),size:data.length});else direct.set(rest.slice(0,slash),null);}const local=[];for(const[name,item]of direct){if(item)local.push(item);else local.push({path:prefix+name,mode:'040000',type:'tree',sha:tree(prefix+name+'/')});}local.sort((a,b)=>Buffer.compare(Buffer.from(path.posix.basename(a.path)+(a.type==='tree'?'/':'')),Buffer.from(path.posix.basename(b.path)+(b.type==='tree'?'/':''))));entries.push(...local);const payload=Buffer.concat(local.map(e=>Buffer.concat([Buffer.from(`${e.type==='tree'?'40000':e.mode} ${path.posix.basename(e.path)}\0`.replace('\\0','\0')),Buffer.from(e.sha,'hex')])));return createHash('sha1').update(Buffer.from(`tree ${payload.length}\0`.replace('\\0','\0'))).update(payload).digest('hex');}
  // The git object header has a literal NUL separator.
  entries.length=0;const rootHash=tree();
  const item={id:'fixture',name:'fixture-plugin',displayName:'Fixture',description:'fixture',version:'1.0.0',author:'test',tags:[],license:'MIT',path:'plugins/fixture',tree:rootHash,bytes:100,skills:1,requiresAuth:false};
  const index={schemaVersion:1,repository:m.REPOSITORIES.public,revision:'1'.repeat(40),updatedAt:'2026-11-15',plugins:[item]};store.writeExtra('extension-catalog-public.json',index);
  const originalFetch=globalThis.fetch;let corrupt=false;globalThis.fetch=async value=>{const u=new URL(value);if(u.hostname==='api.github.com')return new Response(JSON.stringify({sha:rootHash,truncated:false,tree:entries}));const relative=decodeURIComponent(u.pathname.split('/plugins/fixture/')[1]||'');const data=fileMap[relative];assert.ok(data,relative);return new Response(corrupt?Buffer.from('bad'):data);};
  const config=path.join(process.env.AURORA_CLIENT_HOME,'.codex','config.toml');fs.mkdirSync(path.dirname(config),{recursive:true});const original='# retained comment\nmodel = "fixture-model"\n\n[model_providers.existing]\nbase_url = "https://example.test/v1"\n\n[plugins."other@user"]\nenabled = true\n';fs.writeFileSync(config,original);
  try{
    corrupt=true;await assert.rejects(()=>m.installNative(store,'public','fixture'),/校验失败/);assert.equal(fs.readFileSync(config,'utf8'),original);
    corrupt=false;const installed=await m.installNative(store,'public','fixture');assert.equal(installed.enabled,false);const changed=fs.readFileSync(config,'utf8');assert.ok(changed.includes('# retained comment'));assert.ok(changed.includes('[model_providers.existing]'));assert.ok(changed.includes('[plugins."other@user"]'));assert.ok(changed.includes('enabled = false'));assert.ok(fs.existsSync(path.join(m.packageRoot(store,installed),'skills','demo','SKILL.md')));assert.equal(m.nativeInstallStatus(store,'public','fixture').stage,'complete');if(process.platform!=='win32')assert.equal(fs.statSync(path.join(m.packageRoot(store,installed),'bin','tool.sh')).mode&0o777,0o700);
    const recordFile=path.join(store.dir,'extension-native.json'),beforeRecords=fs.readFileSync(recordFile,'utf8'),rename=fs.renameSync;
    fs.renameSync=(from,to)=>{if(path.resolve(to)===path.resolve(recordFile))throw new Error('fixture record write failed');return rename(from,to);};
    try{assert.throws(()=>m.toggleNative(store,'public','fixture',true),/已撤回本次写入/);assert.equal(fs.readFileSync(config,'utf8'),changed);assert.equal(fs.readFileSync(recordFile,'utf8'),beforeRecords);assert.throws(()=>m.removeNative(store,'public','fixture'),/已撤回本次写入/);assert.equal(fs.readFileSync(config,'utf8'),changed);}finally{fs.renameSync=rename;}
    fs.renameSync=(from,to)=>{if(path.resolve(to)===path.resolve(recordFile)){fs.appendFileSync(config,'\n# external edit during transaction\n');throw new Error('fixture record write failed');}return rename(from,to);};
    try{assert.throws(()=>m.toggleNative(store,'public','fixture',true),/手动检查/);assert.ok(fs.readFileSync(config,'utf8').includes('# external edit during transaction'));assert.equal(fs.readFileSync(recordFile,'utf8'),beforeRecords);}finally{fs.renameSync=rename;fs.writeFileSync(config,changed);}
    const packageDir=m.packageRoot(store,installed),skill=path.join(packageDir,'skills','demo','SKILL.md'),skillContent=fs.readFileSync(skill);fs.writeFileSync(skill,'tampered');await assert.rejects(()=>m.installNative(store,'public','fixture'),/缓存与目录校验不一致/);fs.writeFileSync(skill,skillContent);
    const market=m.marketName('public','fixture'),authoritative=path.join(path.dirname(config),'plugins','cache',market,'fixture-plugin','1.0.0');
    const marketFile=path.join(store.dir,'extensions','native',market,'.agents','plugins','marketplace.json');
    assert.equal(JSON.parse(fs.readFileSync(marketFile)).plugins[0].source.path,'./packages/fixture-plugin/1.0.0');
    const nativeSkill=path.join(authoritative,'skills','demo','SKILL.md');
    assert.deepEqual(fs.readFileSync(nativeSkill),skillContent);
    fs.writeFileSync(nativeSkill,'customer changed this file');
    await assert.rejects(()=>m.installNative(store,'public','fixture'),/缓存与目录校验不一致/);
    assert.equal(fs.readFileSync(nativeSkill,'utf8'),'customer changed this file');fs.writeFileSync(nativeSkill,skillContent);
    const sourceProfile=process.env.AURORA_CLIENT_HOME;
    try {
      process.env.AURORA_CLIENT_HOME=path.join(tmp,'other user');
      assert.throws(()=>m.removeNative(store,'public','fixture'),/另一份 CODEX_HOME/);
      assert(fs.existsSync(recordFile));assert(!fs.existsSync(path.join(process.env.AURORA_CLIENT_HOME,'.codex','config.toml')));
    } finally { process.env.AURORA_CLIENT_HOME=sourceProfile; }
    const marketParent=path.dirname(path.dirname(authoritative)),preserved=marketParent+'-preserved',external=path.join(tmp,'user-owned cache');
    fs.mkdirSync(external);fs.renameSync(marketParent,preserved);fs.symlinkSync(external,marketParent,process.platform==='win32'?'junction':'dir');
    try {
      await assert.rejects(()=>m.installNative(store,'public','fixture'),/重定向/);
      assert.deepEqual(fs.readdirSync(external),[]);
    } finally { fs.unlinkSync(marketParent);fs.renameSync(preserved,marketParent); }
    const anotherVersion=path.join(path.dirname(authoritative),'2.0.0');fs.mkdirSync(anotherVersion);
    try { await assert.rejects(()=>m.installNative(store,'public','fixture'),/其他版本/);assert(fs.existsSync(anotherVersion)); }
    finally { fs.rmdirSync(anotherVersion); }
    m.toggleNative(store,'public','fixture',true);m.removeNative(store,'public','fixture');assert.ok(!m.installedPlugins(store)['public:fixture']);
    const removed=fs.readFileSync(config,'utf8');assert(!removed.includes(market));assert(removed.includes('[plugins."other@user"]'));
    await m.installNative(store,'public','fixture');assert.equal(m.nativeInstallStatus(store,'public','fixture').stage,'complete');
    store.writeExtra('extension-catalog-public.json',{...index,plugins:[{...item,version:'2.0.0',tree:'a'.repeat(40)}]});let listed=(await m.listExtensions(store,{source:'public'})).items[0];assert.equal(listed.version,'1.0.0');assert.equal(listed.availableVersion,'2.0.0');assert.equal(listed.updateAvailable,true);
    store.writeExtra('extension-catalog-public.json',{...index,plugins:[]});listed=(await m.listExtensions(store,{source:'public'})).items[0];assert.equal(listed.catalogMissing,true);assert.equal(listed.installed,true);assert.equal(listed.version,'1.0.0');
    const native=(await m.nativeRequest(store,{source:'public',method:'installed-plugins'})).marketplaces[0].plugins[0];assert.equal(native.catalogMissing,true);assert.equal(native.source.type,'local');assert.equal((await m.nativeRequest(store,{source:'public',method:'read-plugin',params:{id:'fixture'}})).plugin.summary.installed,true);assert.equal((await m.runtimeFor(store).route('/plugin-market/list',{source:'public'})).plugins[0].catalogMissing,true);
    const manifestFile=path.join(packageDir,'.codex-plugin','plugin.json'),manifestContent=fs.readFileSync(manifestFile);fs.writeFileSync(manifestFile,'{"name":"wrong"}');listed=(await m.listExtensions(store,{source:'public'})).items[0];assert.equal(listed.missingFiles,true);assert.equal(m.nativeInstallStatus(store,'public','fixture').status,'failed');fs.writeFileSync(manifestFile,manifestContent);
    fs.renameSync(packageDir,packageDir+'.fixture-hidden');try{listed=(await m.listExtensions(store,{source:'public'})).items[0];assert.equal(listed.missingFiles,true);assert.equal(listed.installed,true);m.toggleNative(store,'public','fixture',false);assert.throws(()=>m.toggleNative(store,'public','fixture',true),/文件已丢失/);}finally{fs.renameSync(packageDir+'.fixture-hidden',packageDir);}
    store.writeExtra('extension-catalog-public.json',index);let releaseDownload;const fixtureFetch=globalThis.fetch;globalThis.fetch=async value=>{if(new URL(value).hostname==='api.github.com')await new Promise(resolve=>{releaseDownload=resolve;});return fixtureFetch(value);};
    const pending=m.installNative(store,'public','fixture');assert.throws(()=>m.removeNative(store,'public','fixture'),/正在安装/);assert.throws(()=>m.toggleNative(store,'public','fixture',true),/正在安装/);releaseDownload();await pending;
    globalThis.fetch=async value=>{assert.ok(String(value).endsWith('/main/plugin-index.json'));return new Response(JSON.stringify({...index,updatedAt:'fixture-refreshed'}));};const refreshed=await m.runtimeFor(store).route('/plugin-market/list',{source:'public',refresh:true});assert.equal(refreshed.updatedAt,'fixture-refreshed');assert.equal(refreshed.plugins[0].installedVersion,'1.0.0');assert.equal(refreshed.plugins[0].updateAvailable,false);
    m.toggleNative(store,'public','fixture',true);
    const pluginSection=new RegExp('(\\[plugins\\."fixture-plugin@'+market+'"\\]\\s*)enabled = true');
    const enabledText=fs.readFileSync(config,'utf8');assert(pluginSection.test(enabledText));
    fs.writeFileSync(config,enabledText.replace(pluginSection,'$1enabled = false'));
    assert.equal(m.installedPlugins(store)['public:fixture'].enabled,true);
    const oldEntries=[...entries];fileMap['.codex-plugin/plugin.json']=Buffer.from(JSON.stringify({name:'fixture-plugin',version:'2.0.0'}));
    entries.length=0;const newHash=tree();
    store.writeExtra('extension-catalog-public.json',{...index,plugins:[{...item,tree:newHash,version:'2.0.0'}]});
    globalThis.fetch=async value=>{
      const u=new URL(value);
      if(u.hostname==='api.github.com'){
        const old=u.pathname.endsWith(rootHash);
        return new Response(JSON.stringify({sha:old?rootHash:newHash,tree:old?oldEntries:entries,truncated:false}));
      }
      return new Response(fileMap[decodeURIComponent(u.pathname.split('/plugins/fixture/')[1])]);
    };
    const newer=path.join(path.dirname(authoritative),'2.0.0');
    fs.writeFileSync(nativeSkill,'user-edited old version');
    await assert.rejects(()=>m.installNative(store,'public','fixture'),/缓存与目录校验不一致/);
    assert(!fs.existsSync(newer));assert.equal(fs.readFileSync(nativeSkill,'utf8'),'user-edited old version');fs.writeFileSync(nativeSkill,skillContent);
    fs.renameSync=(from,to)=>{if(path.resolve(to)===path.resolve(recordFile))throw new Error('fixture record write failed');return rename(from,to);};
    try { await assert.rejects(()=>m.installNative(store,'public','fixture'));assert(fs.existsSync(nativeSkill));assert(!fs.existsSync(newer)); }
    finally { fs.renameSync=rename; }
    const upgraded=await m.installNative(store,'public','fixture');
    assert.equal(upgraded.version,'2.0.0');assert.equal(upgraded.enabled,false);
    assert.deepEqual(fs.readdirSync(path.dirname(authoritative)),['2.0.0']);
    assert.deepEqual(fs.readFileSync(path.join(newer,'skills','demo','SKILL.md')),skillContent);
    m.removeNative(store,'public','fixture');
    assert(!fs.readFileSync(config,'utf8').includes(market));assert.deepEqual(fs.readFileSync(path.join(packageDir,'skills','demo','SKILL.md')),skillContent);
  }finally{globalThis.fetch=originalFetch;fs.unlinkSync(path.join(store.dir,'extension-catalog-public.json'));}
});
test('work view changes only owned preference and restores while preserving later edits',()=>{const file=path.join(process.env.AURORA_CLIENT_HOME,'.codex','config.toml');fs.writeFileSync(file,'model_provider = "aurora"\n[model_providers.aurora]\nrequires_openai_auth = false\nbase_url = "https://example.test/v1"\n[desktop]\nconversationDetailMode = "STEPS_PROSE"\nother = true\n');m.setWorkViewDisabled(store,true);assert.ok(fs.readFileSync(file,'utf8').includes('STEPS_COMMANDS'));fs.appendFileSync(file,'\n[user]\nkeep = true\n');m.setWorkViewDisabled(store,false);const restored=fs.readFileSync(file,'utf8');assert.ok(restored.includes('STEPS_PROSE'));assert.ok(restored.includes('[user]\nkeep = true'));});
test('desktop extensions resolve inherited and quoted profile providers with safe TOML errors',()=>{
  const file=path.join(process.env.AURORA_CLIENT_HOME,'.codex','config.toml'),before=fs.readFileSync(file,'utf8');
  try{
    for(const config of [
      'profile = "工作.默认"\nmodel_provider = "云桥.国内"\n[profiles."工作.默认"]\nmodel = "fixture"\n[model_providers."云桥.国内"]\nbase_url = "https://example.test/v1"\nrequires_openai_auth = false\n',
      'profile = "工作.默认"\nmodel_provider = "openai"\n[profiles."工作.默认"]\nmodel_provider = "云桥.国内"\n[profiles."工作.默认".model_providers."云桥.国内"]\nbase_url = "https://example.test/v1"\nrequires_openai_auth = false\n',
      'profile = "工作.默认"\nmodel_provider = "云桥.国内"\n[model_providers."云桥.国内"]\nbase_url = "https://example.test/v1"\nrequires_openai_auth = true\n[profiles."工作.默认"]\nmodel = "fixture"\n[profiles."工作.默认".model_providers."云桥.国内"]\nname = "国内供应商"\nrequires_openai_auth = false\n',
    ]){
      fs.writeFileSync(file,config);const settings=m.backendSettings(store,m.loadState(store));assert.equal(settings.nativeFastLocalApiConfigured,true);assert.equal(settings.nativePredictionsLocalApiConfigured,true);m.setWorkViewDisabled(store,true);assert.ok(fs.readFileSync(file,'utf8').includes('STEPS_COMMANDS'));m.setWorkViewDisabled(store,false);assert.ok(!fs.readFileSync(file,'utf8').includes('STEPS_COMMANDS'));assert.ok(fs.readFileSync(file,'utf8').includes('[profiles."工作.默认"]'));
    }
    for(const invalid of ['profile = "missing"\nmodel_provider = "aurora"\n[model_providers.aurora]\nbase_url = "https://example.test/v1"\nrequires_openai_auth = false\n','model_provider = "aurora"\nsecret = "FIXTURE_SECRET\n']){
      fs.writeFileSync(file,invalid);const settings=m.backendSettings(store,m.loadState(store));assert.equal(settings.nativeFastLocalApiConfigured,false);assert.ok(settings.nativeLocalApiConfigurationError);assert.ok(!settings.nativeLocalApiConfigurationError.includes('FIXTURE_SECRET'));assert.throws(()=>m.setWorkViewDisabled(store,true));assert.equal(fs.readFileSync(file,'utf8'),invalid);
    }
  }finally{fs.writeFileSync(file,before);}
});
await atest('work view rolls client preference and recovery record back when extension state fails',async()=>{
  const file=path.join(process.env.AURORA_CLIENT_HOME,'.codex','config.toml'),sidecar=path.join(store.dir,'extension-work-view.json'),before=fs.readFileSync(file,'utf8'),saved=fs.readFileSync(sidecar,'utf8'),rename=fs.renameSync;
  fs.renameSync=(from,to)=>{if(path.resolve(to)===path.join(store.dir,'extensions.json'))throw new Error('fixture extension state failed');return rename(from,to);};
  try{await assert.rejects(()=>m.runExtensionAction({store},'extension.toggle',{id:'builtin:disable-work-view',enabled:true}),/已撤回本次写入/);assert.equal(fs.readFileSync(file,'utf8'),before);assert.equal(fs.readFileSync(sidecar,'utf8'),saved);assert.equal(m.effectiveEntry(m.loadState(store),'builtin:disable-work-view').enabled,false);}finally{fs.renameSync=rename;}
});
test('work view restoration stays bound to its original client and refuses damaged or unbound records',()=>{
  const originalHome=process.env.AURORA_CLIENT_HOME,file=path.join(originalHome,'.codex','config.toml'),before=fs.readFileSync(file,'utf8'),isolatedStore=new m.AuroraStore(path.join(tmp,'work-view-bound-store')),record=path.join(isolatedStore.dir,'extension-work-view.json');
  try{
    m.setWorkViewDisabled(isolatedStore,true);const saved=fs.readFileSync(record,'utf8');assert.equal(JSON.parse(saved).configPath,fs.realpathSync(file));
    process.env.AURORA_CLIENT_HOME=path.join(tmp,'work-view-other-client');const other=path.join(process.env.AURORA_CLIENT_HOME,'.codex','config.toml');fs.mkdirSync(path.dirname(other),{recursive:true});const unrelated='model_provider = "other"\n[desktop]\nconversationDetailMode = "STEPS_COMMANDS"\nkeep = "other-client"\n';fs.writeFileSync(other,unrelated);
    assert.throws(()=>m.setWorkViewDisabled(isolatedStore,false),/另一个客户端目录/);assert.throws(()=>m.setWorkViewDisabled(isolatedStore,true),/另一个客户端目录/);assert.equal(fs.readFileSync(other,'utf8'),unrelated);assert.equal(fs.readFileSync(record,'utf8'),saved);
    process.env.AURORA_CLIENT_HOME=originalHome;const applied=fs.readFileSync(file,'utf8');fs.writeFileSync(file,applied.replace('STEPS_COMMANDS','EXTERNAL_VIEW'));assert.throws(()=>m.setWorkViewDisabled(isolatedStore,true),/其他程序修改/);assert.ok(fs.readFileSync(file,'utf8').includes('EXTERNAL_VIEW'));fs.writeFileSync(file,applied);m.setWorkViewDisabled(isolatedStore,false);assert.ok(fs.readFileSync(file,'utf8').includes('STEPS_PROSE'));
    for(const invalid of ['{"changed":true,"previous":"FIXTURE_SECRET',JSON.stringify({changed:true,previous:'STEPS_PROSE'})]){fs.writeFileSync(record,invalid);const unchanged=fs.readFileSync(file,'utf8');assert.throws(()=>m.setWorkViewDisabled(isolatedStore,true),error=>!/FIXTURE_SECRET/.test(error.message));assert.equal(fs.readFileSync(file,'utf8'),unchanged);assert.equal(fs.readFileSync(record,'utf8'),invalid);}
  }finally{process.env.AURORA_CLIENT_HOME=originalHome;fs.writeFileSync(file,before);}
});


await atest('ASR bridge validates session token and sends binary multipart only to configured supplier',async()=>{
  const provider=store.saveProvider({name:'ASR Fixture',baseUrl:'https://asr-fixture.invalid/v1',format:'openai-chat',enabled:true,models:[{id:'fixture-model'}],apiKeys:[{id:'fixture',label:'fixture',key:'fixture-test-key',enabled:true,weight:1}]});const state=m.loadState(store);state.entries['builtin:dictation']={installed:true,enabled:true,config:{providerId:provider.id,model:'fixture-asr',language:'zh'}};state.entries['builtin:stepwise']={installed:true,enabled:true,config:{providerId:provider.id,model:'fixture-model',generationMode:'manual'}};m.saveState(store,state);
  const bridge=new m.DictationBridge(store),status=await bridge.route('/dictation/status',{}),audio=Buffer.from('fixture-audio');let calls=0;const originalFetch=globalThis.fetch;
  globalThis.fetch=async(url,options)=>{calls++;assert.equal(String(url),'https://asr-fixture.invalid/v1/audio/transcriptions');assert.equal(options.headers.Authorization,'Bearer fixture-test-key');assert.equal(options.body.get('model'),'fixture-asr');assert.deepEqual(Buffer.from(await options.body.get('file').arrayBuffer()),audio);return new Response(JSON.stringify({text:'这是测试转写'}));};
  try{assert.equal(status.configured,true);const request={requestId:'fixture-audio-123',helperToken:status.helperToken,audioBase64:audio.toString('base64'),mimeType:'audio/webm'};await assert.rejects(()=>bridge.route('/dictation/transcribe',{...request,helperToken:'wrong'}),/凭证无效/);assert.equal(calls,0);assert.equal((await bridge.route('/dictation/transcribe',request)).text,'这是测试转写');assert.equal(calls,1);globalThis.fetch=async(_url,options)=>new Promise((_resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));const pending=bridge.route('/dictation/transcribe',{...request,requestId:'fixture-cancel-123'});assert.equal((await bridge.route('/dictation/cancel',{requestId:'fixture-cancel-123',helperToken:status.helperToken})).cancelled,true);assert.equal((await pending).status,'cancelled');}finally{bridge.cancelAll();globalThis.fetch=originalFetch;}
});
await atest('next-step suggestions use bounded snippets and explicit provider through local gateway',async()=>{const originalFetch=globalThis.fetch;globalThis.fetch=async(url,options)=>{assert.ok(String(url).startsWith('http://127.0.0.1:'));const body=JSON.parse(options.body);assert.equal(body.stream,false);assert.ok(body.model.endsWith('/fixture-model'));const supplied=JSON.parse(body.messages[1].content);assert.equal(supplied.lastUserMessage.length,2400);assert.equal(supplied.lastAssistantMessage.length,5200);return new Response(JSON.stringify({choices:[{message:{content:'{"items":[{"label":"补充测试","summary":"覆盖边界","prompt":"请为刚才的改动补充边界测试"}]}'}}]}));};try{const result=await m.generateSuggestions(store,{request:{lastUserMessage:'a'.repeat(9000),lastAssistantMessage:'b'.repeat(9000)}});assert.equal(result.items[0].label,'补充测试');assert.throws(()=>m.parseSuggestions('not json'),/JSON/);}finally{globalThis.fetch=originalFetch;const state=m.loadState(store);state.entries['builtin:dictation'].enabled=false;state.entries['builtin:stepwise'].enabled=false;m.saveState(store,state);}});

if(process.argv.includes('--renderer'))await atest('actual CDP connects only verified app renderer, loads packages and removes scripts on disconnect',async()=>{
  const require=createRequire(import.meta.url),electron=require('electron'),port=29300+Math.floor(Math.random()*600);
  const preload=path.join(tmp,'preload.cjs'),main=path.join(tmp,'electron.cjs');
  fs.writeFileSync(preload,`window.electronBridge={};Object.defineProperty(document,'hidden',{get:()=>false});window.__fixtureSystemCursor=require('electron').ipcRenderer.sendSync('fixture-cursor');`);
  fs.writeFileSync(main,`const {app,BrowserWindow,protocol,ipcMain,screen}=require('electron');app.setPath('userData',${JSON.stringify(path.join(tmp,'renderer-profile'))});protocol.registerSchemesAsPrivileged([{scheme:'app',privileges:{standard:true,secure:true,supportFetchAPI:true}}]);app.commandLine.appendSwitch('remote-debugging-port','${port}');app.commandLine.appendSwitch('remote-debugging-address','127.0.0.1');app.whenReady().then(async()=>{ipcMain.on('fixture-cursor',event=>{event.returnValue=screen.getCursorScreenPoint();});protocol.handle('app',()=>new Response('<html lang="zh-CN"><head><title>ChatGPT Fixture</title></head><body><main><div data-codex-composer-root data-composer-placement="thread"><span data-above-composer-conversation-id="12345678-1234-1234-1234-123456789012"></span><div data-composer-surface-variant="default"><div class="ProseMirror" contenteditable="true" role="textbox"></div></div></div></main></body></html>',{headers:{'Content-Type':'text/html'}}));const win=new BrowserWindow({show:false,width:1000,height:800,webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:false,nodeIntegration:false,sandbox:false}});await win.loadURL('app://-/index.html');const avatar=new BrowserWindow({show:false,width:300,height:300,webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:false,nodeIntegration:false,sandbox:false}});await avatar.loadURL('app://-/avatar-overlay-composition-surface.html');});setTimeout(()=>app.quit(),60000);`);
  const childEnv={...process.env};delete childEnv.ELECTRON_RUN_AS_NODE;const child=spawn(electron,[main],{stdio:['ignore','pipe','pipe'],windowsHide:true,env:childEnv});let output='';child.stdout.on('data',x=>output+=x);child.stderr.on('data',x=>output+=x);
  try{
    let open=false;for(let i=0;i<40;i++){if(await m.debugPortOpen(port)){open=true;break;}await new Promise(r=>setTimeout(r,250));}assert.ok(open,output);
    const state=m.loadState(store);state.connection.port=port;for(const id of m.BUNDLED)state.entries[`bundled:${id}`]={installed:true,enabled:true};state.entries['bundled:typing-effects'].config={effect:'stars'};state.entries['bundled:image-overlay'].config={imagePath:path.join(process.cwd(),'third_party','codexplusplus','assets','inject','upstream','whale-widget','DSniang1.png')};state.entries['builtin:dream-skin']={installed:true,enabled:true,config:{theme:'dream'}};state.entries['builtin:answer-outline']={installed:true,enabled:true};m.saveState(store,state);
    const connected=await m.runExtensionAction({store},'extension.connect',{});assert.equal(connected.ok,true);
    const rt=m.runtimeFor(store),status=await rt.status();assert.equal(status.connected,true);assert.deepEqual(status.errors,[]);assert.equal(await rt.cdp.evaluate('!!window.__CODEX_DREAM_SKIN_STATE__'),true);for(const id of m.BUNDLED)assert.ok(status.applied.includes(`bundled:${id}`),JSON.stringify(status));
    await new Promise(r=>setTimeout(r,1000));const usage=await rt.cdp.evaluate('document.querySelector("[data-aurora-usage-details]")?.textContent || null');assert.ok(usage?.includes('缓存读'),String(usage));
    assert.equal(await rt.cdp.evaluate('!!document.querySelector("img[data-codex-plus-ext=agent-pet]")?.naturalWidth'),true);
    assert.equal(await rt.cdp.evaluate('window.__codexPlusImageOverlayReady'),true);
    // Windows CI can request reduced motion; this fixture explicitly tests animations enabled.
    // Input composition may restore its caret on a later frame, so await the real canvas.
    const slowRenderer=process.argv.includes('--slow-renderer');
    if(slowRenderer){await rt.cdp.send('Emulation.setCPUThrottlingRate',{rate:6});await rt.cdp.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});assert.equal(await rt.cdp.evaluate('matchMedia("(prefers-reduced-motion: reduce)").matches'),true);}
    await rt.cdp.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
    await rt.cdp.evaluate(`(()=>{window.__fixtureTypingInputs=[];document.addEventListener('input',event=>{window.__fixtureTypingInputs.push({trusted:event.isTrusted,type:event.inputType,data:event.data});},{capture:true});const editor=document.querySelector('.ProseMirror');editor.style.minHeight='80px';editor.focus();})()`);
    await rt.cdp.send('Input.insertText',{text:'扩展测试'});
    let typingSnapshot,typingTimer,typingExpired=false;
    try{
      await Promise.race([
        (async()=>{while(!typingExpired){typingSnapshot=await rt.cdp.evaluate(`(()=>{const editor=document.querySelector('.ProseMirror'),canvas=document.querySelector('canvas[data-codex-plus-ext=typing-effects]'),selection=getSelection(),rect=editor.getBoundingClientRect();return {canvas:!!canvas?.isConnected,width:canvas?.width||0,height:canvas?.height||0,text:editor.textContent,focused:document.activeElement===editor,hidden:document.hidden,reducedMotion:matchMedia('(prefers-reduced-motion: reduce)').matches,editorWidth:rect.width,editorHeight:rect.height,selectionInEditor:!!selection?.rangeCount&&editor.contains(selection.anchorNode)&&editor.contains(selection.focusNode),inputs:window.__fixtureTypingInputs};})()`);if(typingSnapshot.canvas&&typingSnapshot.width>0&&typingSnapshot.height>0&&typingSnapshot.inputs.some(event=>event.trusted&&event.data==='扩展测试'))return;await new Promise(resolve=>setTimeout(resolve,25));}})(),
        new Promise((_,reject)=>{typingTimer=setTimeout(()=>{typingExpired=true;reject(new Error('Typing effect did not render within 8000 ms: '+JSON.stringify(typingSnapshot)+'\nElectron: '+output.slice(-2000)));},8000);}),
      ]);
      assert.equal(typingSnapshot.canvas,true,JSON.stringify(typingSnapshot));assert.equal(typingSnapshot.text,'扩展测试');assert.equal(typingSnapshot.reducedMotion,false);
      if(slowRenderer)console.log('✓ real typing canvas with trusted input at 6x CPU slowdown after reduced-motion override');
    }finally{typingExpired=true;clearTimeout(typingTimer);if(slowRenderer)await rt.cdp.send('Emulation.setCPUThrottlingRate',{rate:1});}
    m.trackRequest(store,{id:'renderer-live',threadId:'12345678-1234-1234-1234-123456789012',agent:'codex-cli',phase:'streaming',model:'renderer-fixture',startedAtMs:Date.now(),attempts:1,autoRetries:0});
    let proxy='';for(let i=0;i<25;i++){proxy=await rt.cdp.evaluate('document.querySelector("#codex-plus-proxy-request-status[data-hidden=false]")?.textContent || ""');if(proxy.includes('renderer-fixture'))break;await new Promise(r=>setTimeout(r,100));}assert.ok(proxy.includes('renderer-fixture'),proxy);m.finishRequest(store,'renderer-live');

    await rt.route('/settings/set',{codexAppAnswerOutlineEnabled:false});await new Promise(r=>setTimeout(r,1000));assert.equal(m.effectiveEntry(m.loadState(store),'builtin:answer-outline').enabled,false);assert.equal(await rt.cdp.evaluate('window.__codexPlusBuiltinInactive.has("answer-outline")'),true);

    let untrustedCalls=0;const originalRoute=rt.route.bind(rt);rt.route=async(route,payload)=>{if(payload?.marker==='untrusted')untrustedCalls++;return originalRoute(route,payload);};
    const attack=`window.electronBridge={};const bindings=Object.getOwnPropertyNames(window).filter(k=>k.startsWith('__auroraBridge_'));window.__fixtureBindingCount=bindings.length;for(const key of bindings)window[key](JSON.stringify({id:'untrusted-1',route:'/diagnostics/log',payload:{marker:'untrusted'}}));parent.postMessage({fixtureBindings:bindings.length},'*');`;
    await rt.cdp.evaluate(`(()=>{window.__iframeBindings=-1;window.addEventListener('message',event=>{if(typeof event.data?.fixtureBindings==='number')window.__iframeBindings=event.data.fixtureBindings});const frame=document.createElement('iframe');frame.sandbox='allow-scripts allow-same-origin';frame.srcdoc=${JSON.stringify('<script>'+attack+'</script>')};document.body.appendChild(frame);})()`);await new Promise(r=>setTimeout(r,300));assert.ok(await rt.cdp.evaluate('window.__iframeBindings>=1'));assert.equal(untrustedCalls,0);
    await rt.cdp.send('Page.navigate',{url:'data:text/html,'+encodeURIComponent('<script>'+attack+'</script>')});await new Promise(r=>setTimeout(r,300));await rt.cdp.send('Runtime.addBinding',{name:rt.cdp.binding});await rt.cdp.evaluate('(()=>{'+attack+'})()');assert.ok(await rt.cdp.evaluate('window.__fixtureBindingCount>=1'));assert.equal(untrustedCalls,0);
    await rt.cdp.send('Page.navigate',{url:'app://-/index.html'});for(let i=0;i<30;i++){if(await rt.cdp.evaluate('!!window.__auroraExtensionReady').catch(()=>false))break;await new Promise(r=>setTimeout(r,100));}assert.equal((await rt.status()).connected,true);
    const avatar=await m.DesktopCdp.connect(port,'avatar');assert.ok(avatar.target.url.includes('avatar-overlay'));await avatar.evaluate(fs.readFileSync(path.join(process.cwd(),'third_party/codexplusplus/assets/inject/pet-real-mouse-inject.js'),'utf8'));const cursorResult=await avatar.evaluate('({point:window.__fixtureSystemCursor,accepted:window.__codexPlusPetRealMouseLook.updateScreenPoint(window.__fixtureSystemCursor)})');assert.equal(typeof cursorResult.point.x,'number');assert.equal(cursorResult.accepted,true);await avatar.evaluate('window.__codexPlusPetRealMouseLook.stop()');avatar.close();
    await m.runExtensionAction({store},'extension.toggle',{id:'builtin:native-fast-unlock',enabled:true});const nativeStatus=await rt.status();assert.ok(nativeStatus.errors.some(e=>e.id==='builtin:native-fast-unlock'));assert.ok(!nativeStatus.applied.includes('builtin:native-fast-unlock'));await m.runExtensionAction({store},'extension.toggle',{id:'builtin:native-fast-unlock',enabled:false});

    await m.runExtensionAction({store},'extension.toggle',{id:'bundled:typing-effects',enabled:false});assert.ok(!(await rt.status()).applied.includes('bundled:typing-effects'));
    await m.runExtensionAction({store},'extension.disconnect',{});assert.equal((await rt.status()).connected,false);
    const probe=await m.DesktopCdp.connect(port);assert.equal(await probe.evaluate('!!window.__auroraExtensionReady'),false);probe.close();
  }finally{child.kill();}
});
console.log(`Extensions: ${passed} tests passed`);
// The fixture root is unique and resolved beneath the system temp directory.
if(path.resolve(tmp).startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(tmp).startsWith('aurora-extension-test-'))fs.rmSync(tmp,{recursive:true,force:true});
