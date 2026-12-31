"""Isolated usage-page polling, race and unknown-value checks.

Requires Python Playwright + Chromium. Compiles only this component to a temporary
directory; never builds or launches the application or reads a real data profile.
"""
import json
from datetime import datetime
from pathlib import Path
import subprocess
import tempfile

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]


def test_external_cleanup(browser, bundle):
    """Exercise the real component timers with an isolated clock and RPC fixture."""
    page = browser.new_page(timezone_id='Asia/Shanghai')
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    # Install before the component registers its actual 8-second interval. Advancing
    # this clock exercises the timer; the test never clicks Refresh or sends onUsage.
    page.clock.install(time=datetime.fromisoformat('2026-12-25T12:00:00+08:00'))
    page.set_content('<div id="root"></div>')
    page.evaluate("""() => {
      window.hiddenFixture=false;
      Object.defineProperty(document,'hidden',{configurable:true,get:()=>window.hiddenFixture});
      window.calls={summary:0,recent:0,live:0};
      window.failSummary=false;window.failRecent=false;
      const ts=new Date().toISOString(),day=ts.slice(0,10);
      window.populatedSummary={
        totals:{calls:153,cost:7.42,inputTokens:12000,outputTokens:3000,errors:0,
          cacheRead:2000,cacheWrite:0,cacheReports:72,cacheWriteReports:0,cacheRate:1/6,unpricedCalls:0},
        byDay:[{day,cost:7.42,tokens:15000,calls:153,unpricedCalls:0}],
        byProvider:[{id:'isolated-provider',name:'某某中转站',cost:7.42,tokens:15000,calls:153,unpricedCalls:0}],
        byModel:[{id:'Kimi',cost:7.42,tokens:15000,calls:153,unpricedCalls:0}],
        byAgent:[{id:'isolated-client',calls:153,tokens:15000}]
      };
      window.emptySummary={totals:{calls:0,cost:0,inputTokens:0,outputTokens:0,errors:0,
        cacheRead:0,cacheWrite:0,cacheReports:0,cacheWriteReports:0,cacheRate:0,unpricedCalls:0},
        byDay:[],byProvider:[],byModel:[],byAgent:[]};
      window.populatedRecent=Array.from({length:72},(_,i)=>({ts,requestId:'isolated-'+i,
        status:200,agent:'isolated-client',providerId:'isolated-provider',providerName:'某某中转站',
        model:'Kimi',requestModel:'Kimi',inputTokens:100,outputTokens:20,cacheRead:0,cacheWrite:0,
        latencyMs:10,cost:0.01,costKnown:true,attempts:1,reasoningEffort:i===0?'medium':undefined,
        reasoningTokens:i===0?8:i===1?0:undefined}));
      window.sourceSummary=structuredClone(window.populatedSummary);
      window.sourceRecent=structuredClone(window.populatedRecent);
      window.setPopulatedSource=()=>{window.sourceSummary=structuredClone(window.populatedSummary);window.sourceRecent=structuredClone(window.populatedRecent);};
      window.setEmptySource=()=>{window.sourceSummary=structuredClone(window.emptySummary);window.sourceRecent=[];};
      window.aurora={invoke:async(action)=>{
        if(action==='usage.summary'){window.calls.summary++;if(window.failSummary)throw new Error('统计读取失败');return structuredClone(window.sourceSummary);}
        if(action==='usage.recent'){window.calls.recent++;if(window.failRecent)throw new Error('日志读取失败');return structuredClone(window.sourceRecent);}
        if(action==='usage.live'){window.calls.live++;return [];}
        throw new Error('Unexpected action '+action);
      },onUsage:()=>()=>{}};
    }""")
    page.add_script_tag(path=bundle)
    stats = page.locator('.grid.cols-4').first.locator('.stat')

    def populated():
        expect(stats.nth(0)).to_have_text('已知价格估算$7.42')
        expect(stats.nth(2)).to_have_text('调用次数153')
        expect(page.get_by_role('button', name='请求日志 (72)', exact=True)).to_be_visible()
        expect(page.get_by_text('Kimi', exact=True)).to_be_visible()
        expect(page.get_by_text('某某中转站', exact=True)).to_be_visible()
        expect(page.locator('.bars .bar')).to_have_count(1)

    def incomplete():
        expect(stats.nth(0)).to_have_text('已知价格估算—')
        expect(stats.nth(1)).to_have_text('总 tokens—')
        expect(stats.nth(2)).to_have_text('调用次数—')
        expect(stats.nth(3)).to_have_text('失败请求—')
        expect(page.get_by_role('alert')).to_contain_text('部分用量日志无法读取')
        expect(page.get_by_text('统计不完整，暂不展示汇总图表')).to_have_count(4)
        expect(page.locator('.bars .bar')).to_have_count(0)

    def empty():
        expect(stats.nth(0)).to_have_text('已知价格估算$0')
        expect(stats.nth(1)).to_have_text('总 tokens0')
        expect(stats.nth(2)).to_have_text('调用次数0')
        expect(page.get_by_role('button', name='请求日志 (0)', exact=True)).to_be_visible()
        expect(page.get_by_text('Kimi', exact=True)).to_have_count(0)
        expect(page.get_by_text('某某中转站', exact=True)).to_have_count(0)
        expect(page.locator('.bars .bar')).to_have_count(0)
        expect(page.locator('.grid.cols-2 .list-row')).to_have_count(0)

    try:
        populated()
        page.evaluate("window.sourceSummary.readIncomplete=true;window.sourceSummary.readWarning='部分用量日志无法读取';window.sourceRecent=[]")
        page.clock.run_for(8000)
        incomplete()
        page.get_by_role('button', name='请求日志 (—)', exact=True).click()
        expect(page.get_by_text('请求记录读取不完整', exact=True)).to_be_visible()
        page.get_by_role('button', name='概览', exact=True).click()
        page.evaluate('window.setPopulatedSource()')
        page.clock.run_for(8000)
        populated()
        print('PASS Incomplete source logs display a warning and unknown totals without partial charts or a false empty-log message', flush=True)

        page.get_by_role('button', name='请求日志 (72)', exact=True).click()
        expect(page.get_by_text('medium', exact=True)).to_be_visible()
        expect(page.get_by_text('含推理 8', exact=True)).to_be_visible()
        expect(page.get_by_text('含推理 0', exact=True)).to_be_visible()
        expect(page.locator('td .hint').filter(has_text='含推理')).to_have_count(2)
        print('PASS Gateway rows keep reasoning detail within output and distinguish zero from unavailable', flush=True)
        page.evaluate('window.sourceRecent=Array.from({length:200},(_,i)=>({...window.populatedRecent[0],requestId:String(i)}));window.sourceSummary.totals.calls=250')
        page.clock.run_for(8000)
        expect(page.get_by_role('button', name='请求日志 (200)', exact=True)).to_be_visible()
        expect(page.get_by_text('仅显示所选时间范围内最近 200 条请求。', exact=True)).to_be_visible()
        expect(stats.nth(2)).to_have_text('调用次数250')
        print('PASS Capped logs show their row limit independently from the full request total', flush=True)
        page.get_by_role('button', name='概览', exact=True).click()
        baseline = page.evaluate('({...window.calls})')
        page.evaluate('window.setEmptySource()')
        page.clock.run_for(8000)
        empty()
        assert page.evaluate('window.calls.summary') == baseline['summary'] + 1
        assert page.evaluate('window.calls.recent') == baseline['recent'] + 1
        expect(page.get_by_role('alert')).to_have_count(0)
        print('PASS One automatic 8-second poll removes 153/$7.42, Kimi/provider/day groups and all 72 recent records after source cleanup', flush=True)

        page.evaluate('window.setPopulatedSource()')
        page.clock.run_for(8000)
        populated()
        baseline = page.evaluate('({...window.calls})')
        page.evaluate("window.hiddenFixture=true;document.dispatchEvent(new Event('visibilitychange'));window.setEmptySource()")
        page.clock.run_for(16000)
        assert page.evaluate('({...window.calls})') == baseline
        populated()
        page.evaluate("window.hiddenFixture=false;document.dispatchEvent(new Event('visibilitychange'))")
        empty()
        assert page.evaluate('window.calls.summary') == baseline['summary'] + 1
        assert page.evaluate('window.calls.recent') == baseline['recent'] + 1
        print('PASS Hidden pages pause summary/recent/live polling; visibility restoration immediately replaces stale billing state', flush=True)

        page.evaluate('window.setPopulatedSource()')
        page.clock.run_for(8000)
        populated()
        page.evaluate('window.setEmptySource();window.failSummary=true;window.failRecent=true')
        page.clock.run_for(8000)
        populated()
        expect(page.get_by_role('alert')).to_contain_text('用量统计：统计读取失败')
        expect(page.get_by_role('alert')).to_contain_text('请求日志：日志读取失败')
        page.evaluate('window.failSummary=false;window.failRecent=false')
        page.clock.run_for(8000)
        empty()
        expect(page.get_by_role('alert')).to_have_count(0)
        print('PASS Failed reads preserve the last valid billing state with visible errors; the next successful poll clears stale data', flush=True)
        test_local_usage(page)
        assert errors == [], errors
    finally:
        page.close()


def test_local_usage(page):
    """Use deferred replies so an old date range can finish after the active range."""
    page.evaluate("""() => {
      const invoke=window.aurora.invoke;
      window.localRequests=[];
      window.aurora.invoke=(action,payload)=>action==='usage.codexLocal'
        ? new Promise((resolve,reject)=>window.localRequests.push({payload,resolve,reject}))
        : invoke(action,payload);
      const main={calls:1,inputTokens:100,outputTokens:20,cacheRead:0,cacheReports:1,reasoningTokens:8,reasoningReports:1};
      const sub={calls:1,inputTokens:50,outputTokens:5,cacheRead:0,cacheReports:0,reasoningTokens:0,reasoningReports:0};
      const totals={...main,calls:2,inputTokens:150,outputTokens:25};
      window.localData={totals,byRole:[{...main,role:'main'},{...sub,role:'subagent'}],
        byModel:[{...totals,model:'local-test'}],byDay:[{...totals,day:'2026-12-25'}],
        readIncomplete:false,scannedFiles:3};
      window.localEmpty={totals:{calls:0},byRole:[],byModel:[],byDay:[],readIncomplete:false,scannedFiles:0};
    }""")
    button = lambda name: page.get_by_role('button', name=name, exact=True)
    row = lambda label: page.get_by_role('row').filter(has=page.get_by_role('cell', name=label, exact=True)).locator('td')
    button('本机 Codex').click()
    expect(button('扫描中…')).to_be_disabled()
    expect(page.get_by_text('已知价格估算', exact=True)).to_have_count(0)
    button('7 天').click()
    page.wait_for_function('window.localRequests.length===2')
    page.evaluate('window.localRequests[1].resolve(window.localData)')
    expect(page.locator('.stat')).to_have_text(['总 Token175', '输入（含缓存）150', '输出（含推理）25', '计量记录2'])
    page.evaluate('window.localRequests[0].resolve(window.localEmpty)')
    page.clock.run_for(100)
    expect(row('主会话')).to_have_text(['主会话', '1', '100', '0', '20', '8', '120'])
    expect(row('子代理')).to_have_text(['子代理', '1', '50', '—', '5', '—', '55'])
    for label in ['local-test', '2026-12-25']:
        expect(row(label)).to_have_text([label, '2', '150', '0（部分）', '25', '8（部分）', '175'])
    expect(page.get_by_text('请勿相加', exact=False)).to_be_visible()
    print('PASS Local date, model and role breakdowns use measured input and output, including partial and missing counters', flush=True)

    before = page.evaluate('({...window.calls})')
    page.clock.run_for(24000)
    page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
    page.clock.run_for(100)
    assert page.evaluate('({...window.calls})') == before
    assert page.evaluate('window.localRequests.map(r=>r.payload)') == [{'days': 14}, {'days': 7}]
    print('PASS Local view pauses gateway polling, ignores late date replies and avoids repeated scans within the same day', flush=True)

    button('30 天').click()
    expect(button('扫描中…')).to_be_disabled()
    page.evaluate("window.localRequests[2].resolve({...window.localData,readIncomplete:true,readWarning:'扫描上限'})")
    expect(page.get_by_role('alert')).to_contain_text('扫描上限')
    expect(row('local-test').last).to_have_text('175')
    button('刷新').click()
    expect(button('扫描中…')).to_be_disabled()
    page.evaluate("window.localRequests[3].reject(new Error('PRIVATE_PATH'))")
    expect(page.get_by_text('下方保留上次结果', exact=False)).to_be_visible()
    expect(page.get_by_text('PRIVATE_PATH', exact=False)).to_have_count(0)
    expect(row('local-test').last).to_have_text('175')
    button('昨天').click()
    expect(button('扫描中…')).to_be_disabled()
    page.evaluate("window.localRequests[4].resolve({...window.localEmpty,readIncomplete:true,readWarning:'读取受限'})")
    expect(page.get_by_role('alert')).to_contain_text('读取受限')
    expect(page.get_by_text('没有本机 Codex 计量记录', exact=False)).to_have_count(0)
    expect(page.locator('table')).to_have_count(0)
    button('刷新').click()
    expect(button('扫描中…')).to_be_disabled()
    page.evaluate('window.localRequests[5].resolve(window.localEmpty)')
    expect(page.get_by_text('没有本机 Codex 计量记录', exact=False)).to_be_visible()
    expect(page.get_by_role('alert')).to_have_count(0)
    assert page.evaluate('window.localRequests.map(r=>r.payload.days)') == [14, 7, 30, 30, 'yesterday', 'yesterday']
    button('7 天').click()
    expect(button('扫描中…')).to_be_disabled()
    button('网关请求').click()
    page.evaluate('window.localRequests[6].resolve(window.localData)')
    expect(page.get_by_text('已知价格估算', exact=True)).to_be_visible()
    expect(page.get_by_text('local-test', exact=True)).to_have_count(0)
    page.clock.run_for(8000)
    assert page.evaluate('window.calls.summary') >= before['summary'] + 2
    print('PASS Manual refresh preserves prior local results on failure, partial scans never appear empty and gateway polling resumes', flush=True)


def test_calendar_rollover(browser, bundle):
    """Both sources keep the same selected range and discard old readings on the next local date."""
    page = browser.new_page(timezone_id='Asia/Shanghai')
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.clock.install(time=datetime.fromisoformat('2026-12-31T23:58:00+08:00'))
    page.route('https://usage.fixture.test/', lambda route: route.fulfill(content_type='text/html', body='<div id="root"></div>'))
    page.goto('https://usage.fixture.test/')
    page.evaluate("""() => {
      localStorage.setItem('yunqiao.usage.range','not-a-range');
      window.dailyCalls=0; window.localCalls=[]; window.failToday=true;
      const summary=calls=>({totals:{calls,cost:0,inputTokens:1,outputTokens:1,errors:0},
        byDay:[],byProvider:[],byModel:[],byAgent:[]});
      window.aurora={
        invoke:async(action,payload)=>{
          if(action==='usage.today'){
            window.dailyCalls++;
            if(window.failToday)throw new Error('模拟失败');
            return {summary:summary(new Date().getDate()), recent:[]};
          }
          if(action==='usage.summary')return summary(payload.days);
          if(action==='usage.live'||action==='usage.recent')return [];
          if(action==='usage.codexLocal')return new Promise(resolve=>window.localCalls.push({days:payload.days,resolve}));
          throw new Error('Unexpected action '+action);
        },onUsage:()=>()=>{}
      };
    }""")
    page.add_script_tag(path=bundle)
    button = lambda name: page.get_by_role('button', name=name, exact=True)
    try:
        expect(button('14 天')).to_have_attribute('aria-pressed', 'true')
        button('今天').click()
        expect(page.get_by_role('alert')).to_contain_text('今日用量读取失败')
        page.evaluate('window.failToday=false')
        button('刷新').click()
        expect(page.locator('.stat').nth(2)).to_have_text('调用次数31')
        button('请求日志 (0)').click()
        expect(page.get_by_text('今天没有网关请求记录', exact=True)).to_be_visible()
        expect(page.locator('.card-title').filter(has_text='实时请求')).to_be_visible()
        page.evaluate('window.remountUsage()')
        expect(button('今天')).to_have_attribute('aria-pressed', 'true')
        expect(page.locator('.stat').nth(2)).to_have_text('调用次数31')
        page.clock.fast_forward(125_000)
        expect(page.locator('.stat').nth(2)).to_have_text('调用次数1')
        print('PASS Today preserves the explicit period, handles failed reads and refreshes gateway statistics at local midnight', flush=True)

        button('本机 Codex').click()
        page.wait_for_function('window.localCalls.length===1')
        page.clock.fast_forward(86_400_000)
        page.wait_for_function('window.localCalls.length===2')
        assert page.evaluate('window.localCalls.map(r=>r.days)') == ['today', 'today']
        page.evaluate("""() => {
          const result={totals:{calls:0},byRole:[],byModel:[],byDay:[],readIncomplete:false,scannedFiles:1};
          window.localCalls[1].resolve(result);
          window.localCalls[0].resolve({...result,scannedFiles:99});
        }""")
        expect(page.get_by_text('已扫描 1 个文件', exact=False)).to_be_visible()
        expect(page.get_by_text('已扫描 99 个文件', exact=False)).to_have_count(0)
        assert errors == [], errors
        print('PASS Local Codex refreshes on the next day and rejects the previous day’s delayed scan', flush=True)
    finally:
        page.close()


def main():
    with tempfile.TemporaryDirectory(prefix='yunqiao-usage-ui-') as temporary:
        bundle = str(Path(temporary) / 'usage.js')
        source = """import React from 'react';
import {createRoot} from 'react-dom/client';
import Usage from './ui/src/pages/Usage.tsx';
window.usageRoot=createRoot(document.getElementById('root'));
let generation=0;
window.remountUsage=()=>window.usageRoot.render(<Usage key={++generation} state={{}}/>);
window.remountUsage();"""
        build = "require('esbuild').buildSync(" + json.dumps({
            'stdin': {'contents': source, 'resolveDir': str(ROOT), 'loader': 'tsx'},
            'bundle': True, 'platform': 'browser', 'format': 'iife', 'outfile': bundle,
            'define': {'process.env.NODE_ENV': '"production"'},
        }) + ')'
        subprocess.run(['node', '-e', build], cwd=ROOT, check=True)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            page = browser.new_page()
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.set_content('<div id="root"></div>')
            page.evaluate("""() => {
              window.pending=[]; window.recentDays=[]; window.liveCalls=0; window.liveFailure=true; window.hiddenFixture=false;
              Object.defineProperty(document,'hidden',{configurable:true,get:()=>window.hiddenFixture});
              window.liveFixture=[{id:'active',model:'test-model',phase:'streaming',startedAtMs:Date.now(),cacheRead:0}];
              window.summaryFixture=(calls)=>({totals:{calls,cost:0,inputTokens:100,outputTokens:20,errors:0,cacheRead:0,cacheWrite:0,cacheReports:1,cacheWriteReports:0,cacheRate:0},byDay:[],byProvider:[],byModel:[],byAgent:[]});
              window.aurora={
                invoke:async(action,payload)=>{
                  if(action==='usage.summary') return await new Promise(resolve=>window.pending.push({days:payload.days,resolve}));
                  if(action==='usage.yesterday') {
                    if(window.failYesterday) throw new Error('模拟读取失败');
                    return {summary:window.summaryFixture(23),recent:[]};
                  }
                  if(action==='usage.recent') {
                    window.recentDays.push(payload.days);
                    return [{ts:new Date().toISOString(),requestId:'failed',status:0,agent:'test',model:'test-model',requestModel:'test-model',providerName:'test-provider',inputTokens:0,outputTokens:0,cacheRead:0,cacheWrite:0,latencyMs:0,cost:0}];
                  }
                  if(action==='usage.live'){window.liveCalls++;if(window.liveFailure)throw new Error('实时读取失败');return structuredClone(window.liveFixture);}
                  throw new Error('Unexpected action '+action);
                },onUsage:()=>()=>{}
              };
            }""")
            page.add_script_tag(path=bundle)
            expect(page.get_by_role('heading', name='用量统计')).to_be_visible()
            page.wait_for_function('window.pending.length===1')
            stats = page.locator('.grid.cols-4').first
            assert stats.inner_text().count('—') == 4
            print('PASS Pending statistics show unknown values instead of fabricated zeros', flush=True)

            page.get_by_role('button', name='7 天', exact=True).click()
            page.wait_for_function('window.pending.length===2')
            page.evaluate('window.pending[1].resolve(window.summaryFixture(7))')
            expect(stats).to_contain_text('7')
            page.evaluate('window.pending[0].resolve(window.summaryFixture(14))')
            page.wait_for_timeout(100)
            assert '14' not in stats.inner_text()
            expect(page.get_by_role('alert')).to_contain_text('实时读取失败')
            print('PASS Older range responses cannot overwrite a newer range or hide live polling errors', flush=True)

            page.evaluate('window.liveFailure=false')
            expect(page.get_by_text('输出 待返回', exact=True)).to_be_visible(timeout=3000)
            expect(page.get_by_text('缓存读 0', exact=True)).to_be_visible()
            expect(page.get_by_text('缓存写 未提供', exact=True)).to_be_visible()
            expect(page.get_by_role('alert')).to_have_count(0)
            page.evaluate('window.liveFixture[0].estimatedOutputTokens=0')
            expect(page.get_by_text('输出 约 0', exact=True)).to_be_visible(timeout=3000)
            print('PASS Reported zero, absent usage and output estimates remain distinct', flush=True)

            page.get_by_role('button', name='请求日志 (1)', exact=True).click()
            expect(page.locator('td .chip.bad')).to_have_text('ERR')
            print('PASS Transport failures use an error state in request logs', flush=True)

            page.get_by_role('button', name='30 天', exact=True).click()
            page.wait_for_function('window.pending.at(-1).days===30')
            assert page.evaluate('window.recentDays') == page.evaluate('window.pending.map(p=>p.days)')
            assert page.evaluate('[...new Set(window.recentDays)]') == [14, 7, 30]
            expect(page.get_by_role('button', name='请求日志 (—)', exact=True)).to_be_visible()
            expect(page.get_by_text('正在读取请求记录…', exact=True)).to_be_visible()
            page.evaluate('window.pending.at(-1).resolve(window.summaryFixture(30))')
            expect(stats).to_contain_text('调用次数30')
            print('PASS Request log queries follow each selected summary range', flush=True)

            page.evaluate('window.failYesterday=true')
            page.get_by_role('button', name='昨天', exact=True).click()
            expect(page.get_by_role('alert')).to_contain_text('昨日用量读取失败')
            expect(page.get_by_role('button', name='请求日志 (—)', exact=True)).to_be_visible()
            expect(page.get_by_text('请求记录读取不完整', exact=True)).to_be_visible()
            expect(page.get_by_text('昨天没有网关请求记录', exact=True)).to_have_count(0)
            page.evaluate('window.failYesterday=false')
            page.get_by_role('button', name='刷新', exact=True).click()
            expect(stats).to_contain_text('调用次数23')
            expect(page.get_by_role('alert')).to_have_count(0)
            print('PASS A failed Yesterday query is distinguished from empty data and can be retried', flush=True)
            expect(page.get_by_text('昨天没有网关请求记录', exact=True)).to_be_visible()
            expect(page.get_by_text('仅包含经过网关的请求，不包含直连请求。')).to_be_visible()
            expect(page.get_by_role('button', name='请求日志 (0)', exact=True)).to_be_visible()
            expect(page.locator('.card-title').filter(has_text='实时请求')).to_have_count(0)
            print('PASS Yesterday shows its own totals and replaces the previous recent requests', flush=True)
            page.get_by_role('button', name='7 天', exact=True).click()
            page.evaluate('window.pending.at(-1).resolve(window.summaryFixture(7))')

            before = page.evaluate('window.liveCalls')
            page.evaluate('window.hiddenFixture=true')
            page.wait_for_timeout(1700)
            assert page.evaluate('window.liveCalls') == before
            page.evaluate("window.hiddenFixture=false;document.dispatchEvent(new Event('visibilitychange'))")
            page.wait_for_function(f'window.liveCalls>{before}')
            print('PASS Hidden pages pause live polling and refresh immediately when visible', flush=True)

            page.evaluate('window.usageRoot.unmount()')
            page.evaluate('window.pending.forEach(p=>p.resolve(window.summaryFixture(999)))')
            assert errors == [], errors
            page.close()
            test_external_cleanup(browser, bundle)
            test_calendar_rollover(browser, bundle)
            browser.close()
            print('All usage-page browser checks passed.', flush=True)


if __name__ == '__main__':
    main()
