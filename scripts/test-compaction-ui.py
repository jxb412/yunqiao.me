"""Isolated Codex compaction controls with synthetic account data and no network access."""
import json
from pathlib import Path
import subprocess
import tempfile
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]


def main():
    with tempfile.TemporaryDirectory(prefix='yunqiao-compaction-ui-') as temporary:
        source = """
import React from 'react';
import {createRoot} from 'react-dom/client';
import CodexCompaction from './ui/src/pages/CodexCompaction.tsx';
const root = createRoot(document.getElementById('root'));
window.render = () => root.render(<CodexCompaction state={window.state}/>);
window.render();
"""
        bundle = Path(temporary) / 'compaction.js'
        options = {'stdin': {'contents': source, 'resolveDir': str(ROOT), 'loader': 'tsx'},
                   'outfile': str(bundle), 'bundle': True, 'platform': 'browser', 'format': 'iife',
                   'define': {'process.env.NODE_ENV': '"production"'}}
        subprocess.run(['node', '-e', 'require("esbuild").buildSync(' + json.dumps(options) + ')'], cwd=ROOT, check=True)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            page = browser.new_page(viewport={'width': 1100, 'height': 840})
            page.route('**/*', lambda route: route.abort())
            page.set_default_timeout(4000)
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.set_content('<html data-theme="light"><div id="root"></div></html>')
            for style in ['app.css', 'workspace.css']:
                page.add_style_tag(path=str(ROOT / 'ui/src/styles' / style))
            page.evaluate("""() => {
              const source = {id:'source',name:'来源服务',enabled:true,format:'openai-responses',
                baseUrl:'https://source.invalid/v1',apiKeys:[{id:'slot',key:'fixture-private-key',enabled:true}],
                headers:{'x-secret':'fixture-private-header'},updatedAt:'first',models:[
                  {id:'source-main',contextWindow:272000},{id:'source-alt',contextWindow:128000}]};
              const target = {...source,id:'target',name:'摘要服务',format:'openai-chat',
                baseUrl:'https://target.invalid/v1',models:[
                  {id:'target-cheap',contextWindow:65536},{id:'target-alt',contextWindow:524288}]};
              window.state={mode:'desktop',settings:{gatewayToken:'fixture-private-gateway'},providers:[
                source,target,{...source,id:'official',official:true,name:'不可选官方账号'},
                {...source,id:'disabled',enabled:false,name:'不可选停用供应商'}]};
              window.saved={enabled:false,reportedUsage:false};
              window.calls=[]; window.hold=false; window.fail=false; window.failFlags=false;
              window.aurora={invoke:async(action,payload)=>{
                window.calls.push({action,payload:structuredClone(payload)});
                if(action==='codex.flags'){
                  if(window.failFlags) throw Error('fixture-private-config-path');
                  return {ok:true,flags:{model_context_window:'272000',model_auto_compact_token_limit:'244800'}};
                }
                if(action==='codex.compaction.get')return structuredClone(window.saved);
                if(action==='codex.compaction.save'){
                  if(window.hold)await new Promise(resolve=>window.finish=resolve);
                  if(window.fail)return {error:'压缩地址已变化，请刷新后重新选择。'};
                  const {enabled,reportedUsage,sourceId,sourceModel,targetId,targetModel}=payload;
                  window.saved=enabled?{enabled,reportedUsage,sourceId,sourceModel,targetId,targetModel}:{enabled,reportedUsage};
                  return structuredClone(window.saved);
                }
                throw Error('Unexpected action '+action);
              }};
            }""")
            page.add_script_tag(path=str(bundle))
            trigger = page.get_by_role('button', name='自动压缩', exact=True)
            dialog = page.get_by_role('dialog', name='自动压缩', exact=True)
            save = dialog.get_by_role('button', name='保存设置', exact=True)
            def field(label):
                return dialog.get_by_label(label, exact=True)
            def saves():
                return page.evaluate("window.calls.filter(c=>c.action==='codex.compaction.save').map(c=>c.payload)")
            def launch():
                trigger.click()
                expect(dialog).to_be_visible()
                expect(field('按上报用量判断压缩')).to_be_enabled()
            def close():
                page.keyboard.press('Escape')
                expect(dialog).to_have_count(0)
            def choose():
                field('指定压缩模型').check()
                field('原供应商').select_option('source')
                field('原模型').select_option('source-main')
                field('压缩供应商').select_option('target')
                field('压缩模型').select_option('target-cheap')
            def private():
                expect(dialog).not_to_contain_text('fixture-private')
                assert 'fixture-private' not in json.dumps(saves())
            def check_width():
                assert dialog.evaluate('d=>d.scrollWidth<=d.clientWidth+1')
                assert dialog.evaluate('d=>d.getBoundingClientRect().right<=innerWidth+1')
            consent = field('确认发送会话内容')
            launch()
            expect(field('按上报用量判断压缩')).not_to_be_checked()
            expect(field('指定压缩模型')).not_to_be_checked()
            text = dialog.inner_text().replace(',', '')
            assert '272000' in text and '244800' in text
            private()
            close()
            assert not saves()
            print('PASS Explicitly disabled defaults, current threshold preview and zero writes on dismissal')

            launch()
            field('按上报用量判断压缩').check()
            save.click()
            expect(dialog).to_have_count(0)
            assert saves()[-1]['reportedUsage'] is True and saves()[-1]['enabled'] is False
            print('PASS Using reported usage independently cannot opt into a second supplier')

            launch()
            expect(field('按上报用量判断压缩')).to_be_checked()
            choose()
            field('压缩供应商').select_option('source')
            expect(dialog).to_contain_text('请选择不同的压缩模型')
            expect(consent).to_have_count(0)
            expect(save).to_be_disabled()
            field('压缩供应商').select_option('target')
            for label in ['原供应商', '压缩供应商']:
                expect(field(label)).not_to_contain_text('不可选')
            expect(consent).not_to_be_checked()
            warning = dialog.locator('.notice.warning').filter(has_text='target.invalid')
            expect(warning).to_contain_text('工具参数')
            expect(warning).to_contain_text('计费')
            expect(warning).to_contain_text('明文')
            expect(save).to_be_disabled()
            consent.check()
            expect(save).to_be_enabled()
            page.evaluate("window.providers=window.state.providers;window.providers[1].baseUrl='https://changed.invalid/v1';window.render()")
            expect(consent).not_to_be_checked()
            expect(save).to_be_disabled()
            expect(dialog.locator('.notice.warning')).to_contain_text('changed.invalid')
            page.evaluate("window.providers[1].baseUrl='https://target.invalid/v1';window.render()")
            expect(warning).to_contain_text('target.invalid')
            consent.check()
            print('PASS Same model cannot be a target, and a changed recipient requires matching consent')
            field('压缩模型').select_option('target-alt')
            expect(consent).not_to_be_checked()
            expect(save).to_be_disabled()
            consent.check()
            field('原模型').select_option('source-alt')
            expect(consent).not_to_be_checked()
            expect(save).to_be_disabled()
            assert '115200' in dialog.inner_text().replace(',', '')
            consent.check()
            private()
            check_width()
            assert len(saves()) == 1
            print('PASS API providers only, visible recipient, two-way consent reset and per-model threshold')

            page.evaluate('window.hold=true; window.fail=true')
            save.evaluate('(b)=>{ b.click(); b.click(); }')
            page.wait_for_function("typeof window.finish==='function'")
            assert len(saves()) == 2
            page.keyboard.press('Escape')
            expect(dialog).to_be_visible()
            page.evaluate("window.hold=false;window.finish()")
            expect(dialog).to_contain_text('压缩地址已变化')
            expect(field('压缩模型')).to_have_value('target-alt')
            page.evaluate("window.fail=false")
            consent.check()
            save.click()
            expect(dialog).to_have_count(0)
            payload = saves()[-1]
            assert len(saves()) == 3 and payload['confirmed'] is True and payload['enabled'] is True
            assert (payload['sourceId'], payload['sourceModel']) == ('source', 'source-alt')
            assert payload['sourceUrl'] == 'https://source.invalid/v1'
            assert (payload['targetId'], payload['targetModel'], payload['targetUrl']) == ('target', 'target-alt', 'https://target.invalid/v1')
            assert 'fixture-private' not in json.dumps(payload)
            print('PASS Single-flight save retains selection on failure, submits only the reviewed route and hides credentials')

            page.evaluate("window.state.plugins=[{id:'filter',enabled:true}];window.render()")
            launch()
            expect(field('指定压缩模型')).to_be_checked()
            expect(field('压缩模型')).to_have_value('target-alt')
            expect(consent).not_to_be_checked()
            expect(save).to_be_disabled()
            expect(dialog).to_contain_text('中间件')
            expect(dialog).to_contain_text('暂停')
            close()
            page.evaluate("window.state.plugins=[];window.render()")
            print('PASS Existing route is visible without reusing consent and active middleware suspension is explained')

            page.set_viewport_size({'width': 375, 'height': 700})
            page.evaluate("""document.documentElement.dataset.theme='dark';
                window.saved={...window.saved,enabled:false,warning:'旧规则已暂停，请核对后重新保存。',
                  last:{at:'2026-12-27T01:12:00Z',message:'已保留原模型处理。'}};
                window.state.providers[1].name='摘要服务'+'x'.repeat(170);window.render()""")
            launch()
            expect(dialog).to_contain_text('旧规则已暂停')
            expect(dialog).to_contain_text('已保留原模型处理')
            expect(field('指定压缩模型')).not_to_be_checked()
            choose()
            expect(consent).not_to_be_checked()
            expect(save).to_be_disabled()
            check_width()
            private()
            close()
            assert len(saves()) == 3
            print('PASS Paused rules and fallback status remain visible, no silent reactivation on a narrow dark display')

            page.evaluate("window.failFlags=true;window.saved.enabled=true;window.saved.warning=undefined;window.state.providers=[];window.render()")
            launch()
            expect(dialog).to_contain_text('由模型决定')
            expect(dialog).to_contain_text('启用 API 供应商')
            expect(save).to_be_disabled()
            private()
            field('指定压缩模型').uncheck()
            save.click()
            expect(dialog).to_have_count(0)
            assert saves()[-1] == {'enabled':False, 'reportedUsage':True}
            print('PASS Missing config and removed providers still allow disabling without resubmitting stale bindings')

            page.evaluate("window.state.mode='web';window.aurora=undefined;window.render()")
            page.wait_for_function("!Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='自动压缩'&&!b.disabled)")
            assert len(saves()) == 4
            assert all(a in ['codex.compaction.get','codex.flags','codex.compaction.save'] for a in page.evaluate("window.calls.map(c=>c.action)"))
            assert not errors, errors
            print('PASS Web view cannot enable cross-provider compaction or make a sample request')
            browser.close()


if __name__ == '__main__':
    main()
