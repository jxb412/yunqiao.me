"""Exercise the production one-click client setup screen with isolated IPC."""
import json
from pathlib import Path
import subprocess
import tempfile

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]

HARNESS = """import React from 'react';
import {createRoot} from 'react-dom/client';
import Agents from './ui/src/pages/Agents.tsx';
import {ToastHost} from './ui/src/components/ui.tsx';
const root=createRoot(document.getElementById('root'));
window.renderAgents=()=>root.render(<ToastHost key={window.generation}>
  <Agents state={structuredClone(window.state)} reload={async()=>{window.renderAgents();return true;}} go={()=>{}}/>
</ToastHost>);
"""

FIXTURE = """() => {
 window.generation=0;
 window.unexpected=[];
 window.reset=options=>{
   window.generation++;
   window.calls=[];
   window.pending=[];
   window.options=options;
   const provider=id=>({id,name:'Provider '+id,baseUrl:'https://'+id+'.invalid/v1',format:'openai-responses',
     enabled:true,apiKeys:[],models:[{id:id+'-local'}]});
   const agent=options.multipleClaude
     ? {id:'claude-desktop',vendor:'Anthropic',name:'Claude 桌面版',protocol:'anthropic'}
     : {id:'chatgpt-desktop',vendor:'OpenAI',name:'ChatGPT 桌面版',protocol:'openai-responses'};
   window.state={platform:'win32',settings:{gatewayHost:options.host||'127.0.0.1',lanShare:!!options.lan},
     gateway:{running:!options.stopped},presets:[],agents:{},
     providers:['main','alpha','beta'].map(provider),
     detected:{[agent.id]:{installed:false,configured:true,configPath:'C:/Fixture/config.toml',evidence:[]}},
     agentCatalog:[{...agent,support:'automatic',category:'desktop',description:'Test desktop'}],
     codexCoexist:{identity:{available:!!options.official},warnings:[],
       models:options.official?[{official:true,upstreamModel:'gpt-official',displayName:'官方模型'}]:[]}};
   if(options.multipleClaude)window.state.providers[0].models=[{id:'claude-sonnet-4-6'}];
   if(options.emptyMain)window.state.providers[0].models=[];
   if(options.emptyAlpha)window.state.providers[1].models=[];
   window.renderAgents();
 };
 window.payloads=action=>window.calls.filter(c=>c.action===action).map(c=>c.payload);
 window.waitForRelease=label=>new Promise(resolve=>window.pending.push({label,resolve}));
 window.release=async label=>{
   const i=window.pending.findIndex(p=>p.label===label);
   if(i<0)throw Error('No pending IPC: '+label);
   window.pending.splice(i,1)[0].resolve();
   await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
 };
 window.aurora={invoke:async(action,payload={})=>{
   window.calls.push({action,payload:structuredClone(payload)});
   const opts=window.options;
   const provider=window.state.providers.find(p=>p.id===payload.providerId);
   if(action==='gateway.start' && opts.stopped){
     if(opts.offline)throw Error('Local gateway unavailable');
     return {running:true};
   }
   if(action==='agent.history.retry' && opts.historyBusy){
     return {ok:true,history:{status:'completed',backedUp:3,indexBackedUp:1,repaired:1,unchanged:2}};
   }
   if(action==='provider.models' && provider && payload.previewOnly===true){
     const n=window.payloads(action).filter(p=>p.providerId===provider.id).length;
     const key=provider.id+'-'+n;
     const local=structuredClone(provider.models);
     if(opts.delay?.includes(provider.id))await window.waitForRelease(key);
     if(opts.fail===provider.id)return {ok:false,message:'模型列表暂不可用',models:local};
     const candidateIds=[key+'-first',key+'-second'];
     return {ok:true,models:local.concat(candidateIds.map(id=>({id,contextWindow:128000}))),
       candidateIds,discoveryToken:'discovery-'+key,added:candidateIds.length,updated:0};
   }
   if(action==='provider.model.add' && provider){
     if(!provider.models.some(m=>m.id===payload.modelId))provider.models.push({id:payload.modelId});
     return {ok:true};
   }
   if(action==='agent.preview'){
     if(opts.holdPreview)await window.waitForRelease('preview');
     if(opts.multipleClaude && !payload.claudeLocation)return {ok:false,message:'请选择 Claude 配置目录',
       claudeLocations:[{id:'standard',source:'standard',root:'C:/Local'},{id:'msix',source:'msix',root:'C:/Packages/Claude'}]};
     if(opts.damaged && !payload.backupRecoveryToken)return {ok:false,message:'原配置无法合并',
       canRebuildConfig:true,backupRecoveryToken:'rebuild-offer'};
     if(opts.expired && payload.backupRecoveryToken)return {ok:false,message:'恢复点已变化，请重新预览'};
     return {ok:true,revision:payload.backupRecoveryToken?'revision-rebuilt':'revision-normal',
       files:[{path:'C:/Fixture/config.toml',existed:true,before:'old',after:'new',rebuilt:!!opts.damaged}],
       warnings:[],requiresRestart:true};
   }
   if(action==='agent.connect'){
     if(opts.conflict && !payload.backupRecoveryToken)return {ok:false,message:'原备份已变化',
       canRebaseConfigBackup:true,backupRecoveryToken:'fresh-backup'};
     if(opts.partial)return {ok:false,message:'第二个配置文件写入失败',configApplied:true,partialConfig:true,
       appliedFiles:['C:/Fixture/first.json'],failedFile:'C:/Fixture/second.json',backup:'C:/Fixture/backup.json'};
     return {ok:true,message:'配置已保存',backup:'C:/Fixture/backup.json',path:'C:/Fixture/config.toml',
       history:{status:'deferred',message:'客户端正在运行，历史保持不变',
         ...(opts.historyBusy?{code:'CLIENT_HISTORY_BUSY',retryToken:'history-retry'}:{})}};
   }
   window.unexpected.push(action);
   throw Error('Unexpected IPC: '+action);
 }};
}"""


def main():
    checks, errors, network = [], [], []
    with tempfile.TemporaryDirectory(prefix='yunqiao-quick-setup-') as temporary:
        bundle = Path(temporary) / 'ui.js'
        options = {'stdin': {'contents': HARNESS, 'resolveDir': str(ROOT), 'loader': 'tsx'},
                   'outfile': str(bundle), 'bundle': True, 'platform': 'browser', 'format': 'iife',
                   'define': {'process.env.NODE_ENV': '"production"'}}
        subprocess.run(['node', '-e', 'require("esbuild").buildSync(' + json.dumps(options) + ')'], cwd=ROOT, check=True)
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            page = browser.new_page(viewport={'width': 1340, 'height': 920})
            page.set_default_timeout(6000)
            page.clock.install()
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.route('**/*', lambda route: (network.append(route.request.url), route.abort()))
            page.set_content('<html data-theme="light"><main id="root" style="padding:24px"></main></html>')
            for css in [bundle.with_suffix('.css'), ROOT / 'ui/src/styles/app.css', ROOT / 'ui/src/styles/workspace.css']:
                page.add_style_tag(path=str(css))
            page.evaluate(FIXTURE)
            page.add_script_tag(path=str(bundle))

            def passed(label):
                assert not errors and not network, (errors, network)
                assert page.evaluate('window.unexpected') == [], page.evaluate('window.unexpected')
                assert page.evaluate('window.pending.map(p=>p.label)') == []
                checks.append(label)
                print('PASS', label, flush=True)

            def open_setup(**options):
                page.evaluate('options=>window.reset(options)', options)
                page.get_by_role('button', name='开始配置 →', exact=True).click()
                name = 'Claude 桌面版' if options.get('multipleClaude') else 'ChatGPT 桌面版'
                expect(page.get_by_role('dialog', name='配置 ' + name, exact=True)).to_be_visible()

            def calls(action):
                return page.evaluate('action=>window.payloads(action)', action)

            def choose(provider):
                dialog.locator('.provider-choice').filter(has=page.get_by_text('Provider ' + provider, exact=True)).click()

            def wait_pending(label):
                page.wait_for_function('key=>window.pending.some(p=>p.label===key)', arg=label)

            def release(label):
                page.evaluate('key=>window.release(key)', label)

            def saved():
                expect(dialog.get_by_role('heading', name='配置已保存，重启客户端后生效', exact=True)).to_be_visible()
                assert len(calls('agent.connect')) == 1
                return calls('agent.connect')[0]

            dialog = page.get_by_role('dialog')
            save = dialog.get_by_role('button', name='保存并应用', exact=True)
            model = dialog.get_by_label('选择模型', exact=True)
            open_setup(holdPreview=True)
            expect(model).to_have_value('main-local')
            assert not calls('agent.preview') and not calls('agent.connect') and not calls('provider.model.add') and not calls('provider.models')
            save.click()
            wait_pending('preview')
            saving = dialog.get_by_role('button', name='正在保存配置…', exact=True)
            expect(saving).to_be_disabled()
            saving.evaluate('node=>{node.click();node.click()}')
            preview, = calls('agent.preview')
            assert preview['quickSetup'] is True and preview['agentId'] == 'chatgpt-desktop'
            assert preview['providerId'] == 'main' and preview['model'] == 'main-local'
            assert preview['mode'] == 'gateway' and preview['authMode'] == 'api'
            assert preview['permissionMode'] == 'preserve' and preview['skipOnboarding'] is False
            assert not calls('agent.connect')
            release('preview')
            applied = saved()
            assert applied['revision'] == 'revision-normal'
            for field in ('agentId', 'providerId', 'model', 'authMode', 'mode', 'permissionMode', 'skipOnboarding'):
                assert applied[field] == preview[field], field
            assert not calls('provider.model.add') and not calls('agent.test')
            expect(dialog.get_by_text('历史稍后处理 · 配置已保存', exact=True)).to_be_visible()
            passed('Initial local model applies with one click, a reviewed revision and no connectivity test or elevated permissions')

            open_setup(emptyMain=True, delay=['main'])
            wait_pending('main-1')
            expect(save).to_be_disabled()
            release('main-1')
            expect(model).to_have_value('main-1-first')
            assert calls('provider.models') == [{'providerId': 'main', 'previewOnly': True}]
            assert not calls('provider.model.add') and not calls('agent.connect')
            save.click()
            assert saved()['model'] == 'main-1-first'
            assert calls('provider.model.add') == [{'providerId': 'main', 'modelId': 'main-1-first', 'discoveryToken': 'discovery-main-1'}]
            passed('An initially empty catalog discovers models on opening without saving any candidates before confirmation')

            open_setup(delay=['alpha', 'beta'])
            for provider, request in [('alpha', 'alpha-1'), ('beta', 'beta-1'), ('alpha', 'alpha-2')]:
                choose(provider)
                wait_pending(request)
            assert [p['providerId'] for p in calls('provider.models') if p['providerId'] != 'main'] == ['alpha', 'beta', 'alpha']
            assert all(p['previewOnly'] is True for p in calls('provider.models'))
            release('alpha-2')
            model.select_option('alpha-2-second')
            release('beta-1')
            release('alpha-1')
            expect(model).to_have_value('alpha-2-second')
            assert not any(x.startswith(('alpha-1-', 'beta-')) for x in model.locator('option').evaluate_all('nodes=>nodes.map(n=>n.value)'))
            assert not calls('provider.model.add') and not calls('agent.connect')
            save.click()
            applied = saved()
            assert calls('provider.model.add') == [{'providerId': 'alpha', 'modelId': 'alpha-2-second', 'discoveryToken': 'discovery-alpha-2'}]
            assert applied['providerId'] == 'alpha' and applied['model'] == 'alpha-2-second'
            assert page.evaluate("window.calls.map(c=>c.action).filter(a=>a!=='provider.models')") == [
                'provider.model.add', 'agent.preview', 'agent.connect']
            passed('Out-of-order A-B-A responses cannot replace the latest selection, and only the chosen candidate is saved with its discovery token')

            open_setup(delay=['alpha'], emptyAlpha=True)
            choose('alpha')
            wait_pending('alpha-1')
            manual = dialog.get_by_label('手动模型 ID', exact=True)
            manual.fill('custom-model')
            release('alpha-1')
            expect(manual).to_have_value('custom-model')
            save.click()
            assert saved()['model'] == 'custom-model'
            assert calls('provider.model.add') == [{'providerId': 'alpha', 'modelId': 'custom-model'}]
            passed('Discovery arriving after manual input keeps the typed model and never attaches an unrelated discovery token')

            open_setup()
            choose('alpha')
            model.select_option('alpha-1-second')
            dialog.get_by_role('button', name='手动输入其他模型 ID', exact=True).click()
            manual.fill('not-applying')
            dialog.get_by_role('button', name='返回模型列表', exact=True).click()
            expect(model).to_have_value('alpha-1-second')
            save.click()
            assert saved()['model'] == 'alpha-1-second'
            assert calls('provider.model.add') == [{'providerId': 'alpha', 'modelId': 'alpha-1-second', 'discoveryToken': 'discovery-alpha-1'}]
            passed('Returning from a manual draft restores the selected catalog model, not the first option')

            open_setup()
            choose('alpha')
            model.select_option('alpha-1-second')
            dialog.get_by_role('button', name='获取模型列表', exact=True).click()
            expect(model.locator('option[value="alpha-2-first"]')).to_have_count(1)
            expect(model).to_have_value('')
            expect(save).to_be_disabled()
            expect(dialog).to_contain_text('所选模型已不在列表中')
            model.select_option('alpha-2-second')
            save.click()
            assert saved()['model'] == 'alpha-2-second'
            assert calls('provider.model.add') == [{'providerId': 'alpha', 'modelId': 'alpha-2-second', 'discoveryToken': 'discovery-alpha-2'}]
            passed('Refreshing a removed selection requires choosing a replacement and uses the latest discovery token')

            open_setup(fail='alpha')
            choose('alpha')
            expect(model).to_have_value('alpha-local')
            expect(dialog).to_contain_text('模型列表暂不可用')
            save.click()
            assert saved()['model'] == 'alpha-local' and not calls('provider.model.add')
            passed('A failed model discovery leaves the local model usable')

            open_setup(holdPreview=True)
            save.click()
            wait_pending('preview')
            page.evaluate("""() => {
               window.state.providers[0].name='Changed provider';
               window.state.providers[0].baseUrl='https://changed.invalid/v1';
               window.renderAgents();
            }""")
            expect(dialog).to_contain_text('Changed provider')
            release('preview')
            expect(dialog).to_contain_text('连接参数已变化')
            assert not calls('agent.connect')
            passed('A provider edit while preview is pending invalidates the obsolete quick-save selection')

            open_setup(damaged=True)
            save.click()
            applied = saved()
            first, retry = calls('agent.preview')
            assert first['quickSetup'] is True and 'backupRecoveryToken' not in first
            assert retry == {**first, 'backupRecoveryToken': 'rebuild-offer'}
            assert applied['backupRecoveryToken'] == 'rebuild-offer' and applied['revision'] == 'revision-rebuilt'
            expect(dialog).to_contain_text('已备份并重建无法合并的文件')
            passed('A damaged configuration obtains a new preview with the recovery token and applies only its bound revision')

            open_setup(damaged=True)
            dialog.get_by_role('checkbox', name='先备份，无法合并的文件按新配置重建', exact=True).uncheck()
            save.click()
            expect(dialog.get_by_role('button', name='预览全新配置', exact=True)).to_be_visible()
            assert len(calls('agent.preview')) == 1 and not calls('agent.connect')
            passed('Opting out of automatic rebuild stops after the first preview and offers manual review')

            open_setup(conflict=True)
            save.click()
            review_backup = dialog.get_by_role('button', name='备份当前配置并重新预览', exact=True)
            expect(review_backup).to_be_enabled()
            assert len(calls('agent.preview')) == len(calls('agent.connect')) == 1
            review_backup.click()
            expect(dialog.get_by_role('button', name='保存配置', exact=True)).to_be_enabled()
            assert calls('agent.preview')[-1]['backupRecoveryToken'] == 'fresh-backup'
            assert len(calls('agent.connect')) == 1
            passed('An existing restore point conflict offers explicit review and never automatically submits another write')

            open_setup(damaged=True, expired=True)
            save.click()
            expect(dialog).to_contain_text('恢复点已变化')
            assert len(calls('agent.preview')) == 2 and not calls('agent.connect')
            passed('An expired recovery offer stops the operation before any client writes')

            open_setup(partial=True)
            save.click()
            expect(dialog).to_contain_text('C:/Fixture/second.json')
            expect(dialog).to_contain_text('C:/Fixture/backup.json')
            expect(save).to_be_disabled()
            expect(dialog.get_by_role('heading', name='配置已保存，重启客户端后生效', exact=True)).to_have_count(0)
            assert len(calls('agent.preview')) == len(calls('agent.connect')) == 1
            passed('Partial writes show the failing path and backup without retry or a false success')

            open_setup(official=True)
            choose('alpha')
            expect(dialog.get_by_label('保留官方账号并与第三方模型共存', exact=True)).to_be_checked()
            save.click()
            applied = saved()
            assert applied['providerId'] == 'alpha' and applied['mode'] == 'gateway' and applied['authMode'] == 'coexist'
            assert all(p['providerId'] != 'official' for p in calls('provider.models'))
            passed('An available official identity keeps coexistence when selecting a third-party provider')

            open_setup(official=True, holdPreview=True)
            choose('alpha')
            save.click()
            wait_pending('preview')
            page.evaluate("""() => {
              window.state.codexCoexist={identity:{available:false},warnings:[],models:[]};
              window.renderAgents();
            }""")
            coexist = dialog.get_by_label('保留官方账号并与第三方模型共存', exact=True)
            expect(dialog).to_contain_text('官方登录或模型列表已不可用')
            release('preview')
            assert not calls('agent.connect')
            expect(save).to_be_disabled()
            expect(coexist).to_be_checked()
            # Once the user leaves coexistence there is no official login to offer.
            coexist.click()
            expect(coexist).to_have_count(0)
            page.evaluate('window.options.holdPreview=false')
            save.click()
            assert saved()['authMode'] == 'api'
            passed('An expired official login cancels a pending coexistence save and lets the user explicitly choose API mode')

            open_setup(official=True)
            expect(model).to_have_value('gpt-official')
            expect(dialog.get_by_role('button', name='获取模型列表', exact=True)).to_have_count(0)
            save.click()
            applied = saved()
            assert applied['providerId'] == 'official' and applied['authMode'] == 'coexist'
            assert not calls('provider.models') and not calls('provider.model.add')
            passed('Selecting the official route never fetches or persists a third-party model')

            open_setup(multipleClaude=True)
            save.click()
            location = dialog.get_by_label('Claude 配置位置', exact=True)
            expect(location).to_be_visible()
            assert not calls('agent.connect')
            location.select_option('msix')
            save.click()
            applied = saved()
            assert applied['claudeLocation'] == 'msix' and calls('agent.preview')[-1]['claudeLocation'] == 'msix'
            passed('Claude with multiple installations requires an explicit location and carries it through preview and save')

            for opts in [{'stopped': True}, {'stopped': True, 'offline': True}, {'stopped': True, 'lan': True},
                         {'stopped': True, 'host': '0.0.0.0'}]:
                open_setup(**opts)
                safe = not opts.get('lan') and not opts.get('host')
                expect(dialog).to_contain_text('保存时将尝试启动本机网关' if safe else '请在运行概览手动启动网关')
                save.click()
                assert saved()['mode'] == 'gateway'
                assert calls('gateway.start') == ([{'localOnlyIfStopped': True}] if safe else [])
            passed('Quick setup only starts a stopped loopback gateway, and a failed start leaves ordinary API configuration usable')

            # Freeze browser time before the write and advance only the history timer.
            open_setup(historyBusy=True)
            page.clock.pause_at((page.evaluate('Date.now()') + 60_000) / 1000)
            save.click()
            saved()
            page.clock.fast_forward(4999)
            assert not calls('agent.history.retry')
            page.clock.fast_forward(1)
            history = dialog.locator('details[aria-label="历史会话处理结果"]')
            expect(history).to_contain_text('历史处理已完成')
            expect(history).to_contain_text('已修复 1 个会话，2 个无需修改')
            page.clock.fast_forward(60_000)
            assert calls('agent.history.retry') == [{'agentId': 'chatgpt-desktop', 'retryToken': 'history-retry'}]
            assert len(calls('agent.preview')) == len(calls('agent.connect')) == 1
            passed('A busy client retries only history after five seconds and stops on success without reapplying configuration')

            open_setup(historyBusy=True)
            save.click()
            saved()
            dialog.get_by_role('button', name='完成', exact=True).click()
            expect(dialog).to_have_count(0)
            page.clock.fast_forward(60_000)
            assert not calls('agent.history.retry') and len(calls('agent.connect')) == 1
            passed('Closing the result cancels the outstanding history timer and leaves the saved configuration alone')
            browser.close()
    print(json.dumps({'ok': True, 'count': len(checks), 'checks': checks}, ensure_ascii=True))


if __name__ == '__main__':
    main()
