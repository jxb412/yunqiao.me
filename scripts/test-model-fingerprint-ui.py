"""Isolated visual and consent checks for the model probe. Chromium has no network access."""
import json
from pathlib import Path
import subprocess
import tempfile
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]


def main():
    with tempfile.TemporaryDirectory(prefix='yq-probe-ui-') as temporary:
        source = """
import React from 'react';
import {createRoot} from 'react-dom/client';
import ModelFingerprint from './ui/src/pages/ModelFingerprint.tsx';
const root = createRoot(document.getElementById('root'));
window.render = () => root.render(<div className="page-head"><div className="actions"><ModelFingerprint state={window.state}/></div></div>);
window.render();
"""
        bundle = Path(temporary) / 'test.js'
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
                window.calls=[]; window.pending=[];
                window.aurora={invoke:async(action,payload)=>{
                  window.calls.push({action,payload});
                  return await new Promise((resolve,reject)=>window.pending.push({resolve,reject}));
                }};
                const one = { id:'a',name:'甲供应商',updatedAt:'rev-a',enabled:true,format:'openai-responses',
                  baseUrl:'https://provider.invalid/fixture-private-path?v=fixture-token',
                  apiKeys:[{key:'fixture-secret',enabled:true}],
                  models:[...Array.from({length:500},(_,idx)=>({id:'m-'+idx})),{id:'target',displayName:'特殊模型'}] };
                window.providers = [one,
                  {...one,id:'b',updatedAt:'rev-b',name:'乙供应商',format:'gemini',models:[{id:'gemini-fixture'}]},
                  {...one,id:'c',name:'官方登录',official:true},
                  {...one,id:'d',name:'已停用',enabled:false},
                  {...one,id:'e',name:'未同步',models:[]}
                ];
                window.state={providers:window.providers};
                window.result={providerId:'a',model:'target',effort:'high',decision:'scored',message:'已按相似度排序',
                  reportedModels:['上游标识'],matches:[{id:'1',name:'候选甲',family:'系列甲',score:1.7345,probability:.93}],
                  reference:'本地参考数据',
                  samples:[{accepted:true,expected:300,parsed:300,latencyMs:329,inputTokens:52,outputTokens:370,reasoningTokens:0},
                    {accepted:true,expected:300,parsed:296,latencyMs:210,inputTokens:52,outputTokens:340},
                    {accepted:true,expected:300,parsed:299,latencyMs:250,inputTokens:52,outputTokens:344}]};
            }""")
            page.add_script_tag(path=str(bundle))
            dialog = page.get_by_role('dialog')
            def button(name):
                return page.get_by_role('button', name=name, exact=True)
            def calls():
                return page.evaluate('window.calls')
            def check_width():
                assert dialog.evaluate('d => d.scrollWidth <= d.clientWidth + 1')
                assert dialog.evaluate('d => d.getBoundingClientRect().right <= innerWidth + 1')
            button('模型指纹探测').click()
            expect(dialog.get_by_label('探测供应商').locator('option')).to_have_count(2)
            expect(dialog).to_contain_text('最多 3 次')
            expect(dialog).to_contain_text('4096')
            expect(dialog).to_contain_text('可能计费')
            expect(dialog).not_to_contain_text('fixture-')
            dialog.get_by_label('搜索供应商或模型').fill('找不到')
            expect(button('核对请求')).to_be_disabled()
            dialog.get_by_label('搜索供应商或模型').fill('特殊模型')
            expect(dialog.get_by_label('探测模型')).to_have_value('target')
            dialog.get_by_label('请求推理强度').select_option('high')
            button('核对请求').click()
            expect(dialog).to_contain_text('provider.invalid')
            expect(dialog).not_to_contain_text('fixture-')
            assert not calls()
            page.evaluate("window.providers[0].updatedAt='rev-a2'; window.render()")
            expect(dialog.get_by_role('alert')).to_contain_text('已变化')
            expect(button('确认并探测')).to_have_count(0)
            button('重新选择').click()
            button('核对请求').click()
            assert not calls()
            print('PASS Search, disabled and official accounts, stale review and explicit billing consent')

            button('确认并探测').evaluate('(b) => { b.click(); b.click(); }')
            expect(dialog.get_by_role('status')).to_contain_text('正在采样')
            assert calls() == [{'action':'model.fingerprint', 'payload':{'providerId':'a','providerUpdatedAt':'rev-a2',
                             'model':'target', 'effort':'high','confirmed':True}}]
            button('后台等待').click()
            expect(dialog).to_have_count(0)
            button('模型探测中…').click()
            expect(dialog.get_by_role('status')).to_contain_text('正在采样')
            assert len(calls()) == 1
            page.evaluate('window.pending.shift().resolve(window.result)')
            expect(dialog).to_contain_text('上游自报模型')
            expect(dialog).to_contain_text('上游标识')
            expect(dialog).to_contain_text('本地比对')
            expect(dialog).to_contain_text('候选甲')
            expect(dialog).to_contain_text('无法证明')
            expect(dialog).not_to_contain_text('93%')
            dialog.locator('summary').click()
            expect(dialog.get_by_text('推理 0', exact=False)).to_be_visible()
            expect(dialog.get_by_text('推理 —', exact=False)).to_have_count(2)
            check_width()
            print('PASS One IPC, no secret fields, pending reopen, model evidence and distinct zero vs unknown reasoning')

            button('重新选择').click()
            dialog.get_by_label('搜索供应商或模型').fill('乙供应商')
            expect(dialog.get_by_label('请求推理强度')).to_be_disabled()
            button('核对请求').click()
            button('确认并探测').click()
            assert 'effort' not in calls()[1]['payload']
            page.evaluate("""window.pending.shift().resolve({...window.result,providerId:'b',model:'gemini-fixture',
              effort:undefined,decision:'unknown',reportedModels:[],message:'模式不匹配',samples:[]})""")
            expect(dialog).to_contain_text('证据不足')
            expect(dialog).to_contain_text('未提供')
            expect(dialog).not_to_contain_text('候选甲')
            button('对比近期探测（2）').click()
            expect(dialog.locator('tbody tr')).to_have_count(2)
            expect(dialog.locator('tbody tr').first).to_contain_text('未知')
            expect(dialog.locator('tbody tr').last).to_contain_text('0（部分上报）')
            expect(dialog.locator('tbody tr').last).to_contain_text('high')
            expect(dialog.locator('tbody tr').last).to_contain_text('候选甲')
            assert len(calls()) == 2
            button('清空对比').click()
            expect(dialog.locator('table')).to_have_count(0)
            print('PASS Local comparison preserves reported zeros, counts incomplete samples, clears without network calls')
            print('PASS Unsupported effort omitted and unknown outcome never implies a classification')

            page.set_viewport_size({'width': 360, 'height': 640})
            page.evaluate("""document.documentElement.dataset.theme='dark';
              window.providers[1].name='乙供应商'+'P'.repeat(180);
              window.providers[1].models[0].id='G'.repeat(200); window.render()""")
            button('重新选择').click()
            check_width()
            button('核对请求').click()
            check_width()
            button('确认并探测').click()
            page.evaluate("""window.pending.shift().resolve({...window.result,providerId:'b',model:'G'.repeat(200),
              effort:undefined,decision:'partial',message:'仅一轮有效',reportedModels:['X'.repeat(150)],
              samples:[window.result.samples[0],{accepted:false,parsed:0,expected:309,latencyMs:5,error:'采样超时'}]})""")
            expect(dialog).to_contain_text('样本不完整')
            expect(dialog).to_contain_text('采样超时')
            button('对比近期探测（1）').click()
            expect(dialog.locator('tbody tr').first).to_contain_text('部分样本')
            check_width()
            button('重新选择').click()
            button('核对请求').click()
            button('确认并探测').click()
            page.evaluate("window.pending.shift().reject(Error('fixture-secret'))")
            expect(dialog.get_by_role('alert')).to_contain_text('探测未完成')
            expect(dialog).not_to_contain_text('fixture-secret')
            assert len(calls()) == 4
            print('PASS Narrow dark view with long labels, partial samples, safe error and no automatic retry')

            button('重新选择').click()
            button('核对请求').click()
            button('确认并探测').click()
            page.evaluate("window.pending.shift().resolve({error:'本机正在探测，请等待本轮完成。'})")
            expect(dialog.get_by_role('alert')).to_contain_text('本机正在探测')
            assert len(calls()) == 5
            print('PASS Recognized client errors provide actionable messages')

            button('关闭').click()
            page.evaluate("window.state={providers:[]};window.render()")
            button('模型指纹探测').click()
            expect(dialog).to_contain_text('请先在')
            expect(button('核对请求')).to_be_disabled()
            button('关闭').click()
            page.evaluate("window.aurora=undefined;window.render()")
            expect(button('模型指纹探测')).to_have_count(0)
            assert len(calls()) == 5 and not errors, errors
            print('PASS Empty supplier list and no probe action for web viewers')
            browser.close()


if __name__ == '__main__':
    main()
