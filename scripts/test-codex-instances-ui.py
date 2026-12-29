"""Exercise Codex instance management through the desktop workspace with mocked IPC."""
import json
from pathlib import Path
import subprocess
import tempfile

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
SOURCE = """
import React from 'react';
import {createRoot} from 'react-dom/client';
import App from './ui/src/App';
createRoot(document.getElementById('root')).render(<App/>);
"""
MOCK = """
const state = {
  platform: 'win32', version: 'test', providers: [], groups: [], plugins: [], settings: {theme: 'light'},
  agents: {}, detected: {}, presets: [], agentCatalog: [], gateway: {running: false},
  gatewayUrl: 'http://127.0.0.1', localClients: {sources: [], accounts: [], warnings: []}
};
window.catalog = [
  {id:'p1', name:'团队供应商', models:['model-a','model-b'], keys:[{id:'k1',label:'开发'},{id:'k2',label:'生产'}]},
  {id:'p2', name:'个人供应商', models:[], keys:[{id:'k3',label:'个人'}]}
];
window.instances = [];
window.calls = [];
window.aurora = {
  onGateway: () => () => {},
  invoke: async (action, payload = {}) => {
    window.calls.push({action, payload: structuredClone(payload)});
    switch (action) {
      case 'state.get': return state;
      case 'codex.assets': return {assets: []};
      case 'usage.recent': return [];
      case 'codexInstances.list':
        if (window.failList) throw Error('实例读取失败');
        return structuredClone({instances: window.instances, providers: window.catalog, warnings: window.warnings});
      case 'codexInstances.save': {
        if (window.failSave) return {error:'所选密钥槽已停用'};
        const saved = {...payload, id:payload.id || 'instance-' + (window.instances.length + 1)};
        window.instances = [...window.instances.filter(item => item.id !== saved.id), saved];
        return structuredClone(saved);
      }
      case 'codexInstances.launch':
        if (window.holdLaunch && payload.id === 'instance-1') {
          await new Promise(resolve => window.finishLaunch = resolve);
        }
        return window.failLaunch ? {ok:false, message:'未检测到桌面客户端'} : {ok:true, message:'已启动 ' + payload.id};
      default: throw Error('Unexpected action ' + action);
    }
  }
};
"""


def main():
    with tempfile.TemporaryDirectory(prefix='yunqiao-instances-ui-') as directory:
        bundle = Path(directory) / 'app.js'
        options = {
            'stdin': {'contents': SOURCE, 'resolveDir': str(ROOT), 'loader': 'tsx'},
            'outfile': str(bundle), 'bundle': True, 'platform': 'browser', 'format': 'iife',
            'define': {'process.env.NODE_ENV': '"production"'},
        }
        subprocess.run(['node', '-e', 'require("esbuild").buildSync(' + json.dumps(options) + ')'], cwd=ROOT, check=True)
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            page = browser.new_page(viewport={'width': 1280, 'height': 900})
            page.set_default_timeout(5000)
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.route('**/*', lambda route: route.fulfill(content_type='text/html', body='<main id="root"></main>')
                       if route.request.is_navigation_request() else route.abort())
            page.goto('http://fixture.test/#agents')
            page.add_script_tag(content=MOCK)
            for stylesheet in (ROOT / 'ui/src/styles/app.css', ROOT / 'ui/src/styles/workspace.css', bundle.with_suffix('.css')):
                page.add_style_tag(path=str(stylesheet))
            page.add_script_tag(path=str(bundle))
            button = lambda name: page.get_by_role('button', name=name, exact=True)
            dialog = page.get_by_role('dialog')
            tab = button('Codex 多开')
            page.get_by_role('navigation').get_by_role('button', name='桌面工作台').click()
            page.evaluate('window.failList = true')
            tab.click()
            expect(page.get_by_role('alert')).to_have_text('实例读取失败')
            page.evaluate('window.failList = false')
            button('刷新列表').click()
            button('新建实例').click()
            name = dialog.get_by_role('textbox', name='实例名称')
            provider = dialog.get_by_role('combobox', name='供应商')
            api_key = dialog.get_by_role('combobox', name='API Key')
            model = dialog.get_by_role('combobox', name='模型', exact=True)
            custom_model = dialog.get_by_role('textbox', name='模型 ID')

            expect(button('保存实例')).to_be_disabled()
            name.fill('工作')
            api_key.select_option('k2')
            model.select_option('model-b')
            button('保存实例').click()
            work = page.get_by_role('article', name='工作', exact=True)
            expect(work).to_contain_text('生产')
            expect(work).to_contain_text('model-b')
            button('新建实例').click()
            name.fill('个人')
            provider.select_option('p2')
            expect(api_key).to_have_value('k3')
            expect(api_key.get_by_role('option', name='生产')).to_have_count(0)
            expect(custom_model).to_have_value('')
            custom_model.fill('company/custom')
            button('保存实例').click()
            personal = page.get_by_role('article', name='个人', exact=True)
            expect(personal).to_contain_text('company/custom')

            def payloads(action):
                return page.evaluate('(action) => window.calls.filter(c => c.action === action).map(c => c.payload)', action)

            assert payloads('codexInstances.save') == [
                {'name': '工作', 'providerId': 'p1', 'keyId': 'k2', 'model': 'model-b'},
                {'name': '个人', 'providerId': 'p2', 'keyId': 'k3', 'model': 'company/custom'},
            ]
            page.evaluate('window.holdLaunch = true')
            work.get_by_role('button', name='启动实例').click()
            expect(work.get_by_role('button', name='启动中…')).to_be_disabled()
            personal.get_by_role('button', name='启动实例').click()
            expect(personal.get_by_role('status')).to_have_text('已启动 instance-2')
            page.evaluate('window.finishLaunch()')
            expect(work.get_by_role('status')).to_have_text('已启动 instance-1')
            assert payloads('codexInstances.launch') == [{'id': 'instance-1'}, {'id': 'instance-2'}]

            page.evaluate('window.failLaunch = true')
            personal.get_by_role('button', name='启动实例').click()
            expect(personal.get_by_role('alert')).to_have_text('未检测到桌面客户端')
            page.evaluate('window.failLaunch = false')
            personal.get_by_role('button', name='启动实例').click()
            expect(personal.get_by_role('status')).to_have_text('已启动 instance-2')
            personal.get_by_role('button', name='编辑').click()
            expect(custom_model).to_have_value('company/custom')
            provider.select_option('p1')
            expect(api_key).to_have_value('k1')
            model.select_option('')
            custom_model.fill('custom/new')
            page.evaluate('window.failSave = true')
            button('保存实例').click()
            expect(dialog.get_by_role('alert')).to_have_text('所选密钥槽已停用')
            page.evaluate('window.failSave = false')
            button('保存实例').click()
            expect(personal).to_contain_text('custom/new')
            assert payloads('codexInstances.save')[-1] == {
                'id': 'instance-2', 'name': '个人', 'providerId': 'p1', 'keyId': 'k1', 'model': 'custom/new',
            }
            button('资源库').click()
            page.evaluate("window.warnings=['有一份实例配置损坏，已跳过。']")
            tab.click()
            expect(page.get_by_role('article')).to_have_count(2)
            expect(page.get_by_role('alert')).to_have_text('有一份实例配置损坏，已跳过。')
            expect(work).to_contain_text('生产')
            expect(personal).to_contain_text('开发')
            page.evaluate('window.warnings=[]; window.catalog[0].keys.pop()')
            button('刷新列表').click()
            expect(work.get_by_role('button', name='启动实例')).to_be_disabled()
            expect(work.get_by_role('alert')).to_contain_text('已不可用')
            work.get_by_role('button', name='编辑').click()
            expect(button('保存实例')).to_be_disabled()
            api_key.select_option('k1')
            button('保存实例').click()
            expect(work.get_by_role('button', name='启动实例')).to_be_enabled()
            page.set_viewport_size({'width': 390, 'height': 844})
            expect(work.get_by_role('button', name='启动实例')).to_be_in_viewport()
            assert page.evaluate('document.querySelector("main.main").scrollWidth <= document.querySelector("main.main").clientWidth + 1')
            button('资源库').click()
            page.evaluate("state.platform='linux'")
            tab.click()
            expect(work.get_by_role('button', name='启动实例')).to_be_disabled()
            expect(page.get_by_role('status')).to_have_text('桌面实例启动支持 Windows 和 macOS。')
            page.evaluate('window.catalog=[]')
            button('刷新列表').click()
            expect(button('新建实例')).to_be_disabled()
            expect(button('管理供应商')).to_be_visible()
            button('资源库').click()
            reads = len(payloads('codexInstances.list'))
            # Switch the fixture and dispatch the click in the same browser task.
            # A pending asset refresh can otherwise hide the button between calls.
            tab.evaluate('button => { delete window.aurora; button.click(); }')
            expect(page.get_by_text('在电脑客户端管理本地资源')).to_be_visible()
            expect(tab).to_have_count(0)
            assert len(payloads('codexInstances.list')) == reads
            assert not errors, errors
            browser.close()
    print('PASS Codex instances: desktop navigation, multiple bindings, model entry, per-instance launch, retry, rebinding and narrow layout')


if __name__ == '__main__':
    main()
