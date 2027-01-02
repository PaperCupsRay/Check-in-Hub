"""Offline browser executor retry tests, no browsers or network."""
import importlib.util
import copy
import json
import pathlib
import time
import unittest
from unittest.mock import AsyncMock, patch, mock_open

spec=importlib.util.spec_from_file_location('browser_checkin', pathlib.Path(__file__).with_name('browser-checkin.py'))
mod=importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class LiziBrowser(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.page = unittest.mock.MagicMock(url=mod.LIZI_ORIGIN + '/checkin/')
        self.page.goto = AsyncMock(return_value=self.response({}))
        self.page.locator.return_value.count = AsyncMock(return_value=1)
        self.page.request.post = AsyncMock()
        self.ready = self.page.locator.return_value.first.wait_for = AsyncMock()
        self.click = self.page.locator.return_value.click = AsyncMock()
        self.channel = {'name': 'lizi', 'type': 'sub2api', 'baseUrl': mod.LIZI_ORIGIN,
                        'auth': {'accessToken': 'Bearer fixture', 'refreshToken': 'original'}}

    def response(self, data, status=200):
        return unittest.mock.Mock(status=status, ok=status == 200, headers={}, json=AsyncMock(return_value=data))

    async def run_lizi(self, *responses):
        with patch.object(mod, 'browser_page') as browser, patch.object(mod, 'lizi_boot', side_effect=responses) as boot:
            browser.return_value.__aenter__.return_value = self.page
            result = await mod.sub2api_login_checkin(self.channel)
            self.assertEqual(boot.await_args_list[0].args[1], 'fixture')
            self.page.goto.assert_awaited_once()
            return result

    async def test_lizi_token_only_refresh_and_already_checked_in(self):
        self.page.request.post.return_value = self.response({'code': 0, 'data': {'access_token': 'fresh', 'refresh_token': 'next'}})
        result = await self.run_lizi(self.response({}, 401), self.response({'ok': True, 'me': {
            'ok': True, 'checkedIn': True, 'entry': {'amount': 0.1}, 'user': {'balance': 5}}}))
        self.assertTrue(result['ok'])
        self.assertIn('今日已签到', result['message'])
        self.assertEqual(result['newTokens'], {'accessToken': 'fresh', 'refreshToken': 'next'})
        self.assertEqual(result['quotaInfo'], {'balance': 5, 'lastReward': 0.1})
        self.assertEqual(self.page.request.post.await_args.args[0], mod.LIZI_ORIGIN + '/api/v1/auth/refresh')
        self.click.assert_not_awaited()

    async def test_lizi_verification_timeout_requires_user_and_never_posts(self):
        self.ready.side_effect = TimeoutError()
        result = await self.run_lizi(self.response({'ok': True, 'me': {'ok': True, 'checkedIn': False, 'user': {'balance': 0}}}))
        self.assertEqual(result['quotaInfo'], {'balance': 0})
        self.assertFalse(result['ok'])
        self.assertFalse(mod.browser_retryable(result))
        self.assertIn('手动签到', result['message'])
        self.assertIn('已检测到验证组件', result['message'])
        self.assertEqual(result['diagnostic']['code'], 'WAF_CHALLENGE')
        self.click.assert_not_awaited()

    async def test_lizi_widget_not_loaded_is_not_a_rejected_checkin(self):
        self.ready.side_effect = TimeoutError()
        self.page.locator.return_value.count.return_value = 0
        result = await self.run_lizi(self.response({'ok': True, 'me': {'ok': True, 'checkedIn': False}}))
        self.assertIn('未能确认验证组件是否就绪', result['message'])
        self.assertEqual(result['diagnostic']['verification'], 'turnstile')
        self.assertFalse(result['retryable'])
        self.click.assert_not_awaited()

    async def test_lizi_explicit_challenge_header_is_not_an_origin_outage(self):
        response = self.response({}, 503)
        response.headers['cf-mitigated'] = 'challenge'
        result = await self.run_lizi(response)
        self.assertEqual(result['diagnostic']['code'], 'WAF_CHALLENGE')
        self.assertIn('查询签到状态', result['message'])
        self.assertFalse(result['retryable'])
        self.click.assert_not_awaited()

    async def test_lizi_5xx_does_not_report_invalid_credentials_or_challenge(self):
        self.page.goto.return_value = self.response({}, 526)
        result = await mod.lizi_browser_checkin(self.page, 'lizi', self.channel['auth'], None)
        self.assertEqual(result['httpStatus'], 526)
        self.assertEqual(result['diagnostic']['code'], 'UPSTREAM_ERROR')
        self.page.goto = AsyncMock(return_value=self.response({}))
        self.page.request.post.return_value = self.response({}, 502)
        result = await self.run_lizi(self.response({}, 401))
        self.assertEqual(result['httpStatus'], 502)
        self.assertEqual(result['diagnostic']['stage'], 'refresh')
        self.assertNotIn('凭证无效', result['message'])
        self.ready.assert_not_awaited()
        self.click.assert_not_awaited()

    async def test_lizi_only_retries_confirmed_script_network_failure_before_widget_load(self):
        for error, frames, retry in [('net::ERR_CONNECTION_RESET', 0, True), ('NS_ERROR_NET_TIMEOUT', 0, True),
                                     ('net::ERR_CONNECTION_RESET', 1, False), ('net::ERR_ABORTED', 0, False)]:
            with self.subTest(error=error, frames=frames):
                self.page.locator.return_value.count = AsyncMock(return_value=frames)
                def fail_wait(**kwargs):
                    listener = self.page.on.call_args.args[1]
                    listener(unittest.mock.Mock(resource_type='script', failure=error,
                                                url='https://challenges.cloudflare.com/turnstile/v0/api.js'))
                    raise TimeoutError()
                self.ready.side_effect = fail_wait
                self.page.goto.reset_mock()
                result = await self.run_lizi(self.response({'ok': True, 'me': {'ok': True, 'checkedIn': False}}))
                self.assertEqual(mod.browser_retryable(result), retry)
                self.assertFalse(result['ok'])
                self.click.assert_not_awaited()

    async def test_lizi_bad_boot_is_not_success(self):
        result = await self.run_lizi(self.response({'ok': True, 'me': {'ok': True}}))
        self.assertFalse(result['ok'])
        self.click.assert_not_awaited()


class BrowserRetry(unittest.IsolatedAsyncioTestCase):
    async def run_case(self, replies, *, retry=None, proxies=None, deadline=None):
        ch={'name':'fixture','type':'newapi','auth':{'token':'old'},'options':{}}
        if retry is not None:ch['options']['retryCount']=retry
        run=AsyncMock(side_effect=replies)
        sleep=AsyncMock()
        with patch.object(mod,'log',lambda *args:None):
            result=await mod.run_browser_channel(ch, proxies or [], deadline if deadline is not None else time.monotonic()+1000,run=run,sleep=sleep)
        return result,run,sleep,ch

    async def test_special_claim_hosts_never_use_the_generic_sub2api_browser_endpoint(self):
        for host in ('jarvisai.to', 'openminds.one'):
            ch = {'type': 'sub2api', 'name': host, 'baseUrl': f'https://{host}/', 'options': {'runner': 'gha_browser'}}
            self.assertEqual(mod.select_browser_channels([ch], [host], ['gha_api', 'gha_browser']), [])
            with patch.object(mod, 'browser_page') as browser:
                result = await mod.sub2api_login_checkin(ch)
                browser.assert_not_called()
            self.assertFalse(result['retryable'])
            self.assertIn('专用签到接口', result['message'])
    async def test_sub2api_browser_uses_saved_token_before_login_page(self):
        page = unittest.mock.MagicMock()
        page.goto = AsyncMock()
        page.wait_for_timeout = AsyncMock()
        page.evaluate = AsyncMock(return_value={'status': 200, 'body': {'code': 0, 'message': 'success',
            'data': {'amount': 2.5, 'balance_after': 18.75}}})
        browser = unittest.mock.MagicMock()
        browser.__aenter__ = AsyncMock(return_value=page)
        browser.__aexit__ = AsyncMock(return_value=None)
        channel = {'name': '星驰2', 'type': 'sub2api', 'baseUrl': 'https://xingchiapi.com',
                   'auth': {'email': 'fixture@example.invalid', 'password': 'fixture-password',
                            'accessToken': 'fresh-access-token', 'refreshToken': 'fixture-refresh'}, 'options': {}}
        with patch.object(mod, 'browser_page', return_value=browser), patch.object(mod, 'log'):
            result = await mod.sub2api_login_checkin(channel)
        self.assertTrue(result['ok'])
        self.assertIn('2.5', result['message'])
        paths = [call.args[0] for call in page.goto.await_args_list]
        self.assertEqual(paths, ['https://xingchiapi.com/'])
        self.assertFalse(any('/login' in path for path in paths))
        self.assertGreaterEqual(page.evaluate.await_count, 1)

    async def test_sub2api_browser_refreshes_expired_token_without_login_turnstile(self):
        page = unittest.mock.MagicMock()
        page.goto = AsyncMock()
        page.wait_for_timeout = AsyncMock()
        responses = [
            {'status': 401, 'body': {'code': 'TOKEN_EXPIRED', 'message': 'token expired'}},
            {'status': 200, 'body': {'code': 0, 'data': {'access_token': 'rotated-token', 'refresh_token': 'rotated-refresh'}}},
            {'status': 200, 'body': {'code': 0, 'message': 'success', 'data': {'amount': 3, 'balance_after': 20}}},
        ]
        page.evaluate = AsyncMock(side_effect=responses)
        browser = unittest.mock.MagicMock()
        browser.__aenter__ = AsyncMock(return_value=page)
        browser.__aexit__ = AsyncMock(return_value=None)
        channel = {'name': '星驰2', 'type': 'sub2api', 'baseUrl': 'https://xingchiapi.com',
                   'auth': {'email': 'fixture@example.invalid', 'password': 'fixture-password',
                            'accessToken': 'expired-access-token', 'refreshToken': 'fixture-refresh'}, 'options': {}}
        with patch.object(mod, 'browser_page', return_value=browser), patch.object(mod, 'log'):
            result = await mod.sub2api_login_checkin(channel)
        self.assertTrue(result['ok'])
        self.assertEqual(result['newTokens']['accessToken'], 'rotated-token')
        self.assertEqual(result['newTokens']['refreshToken'], 'rotated-refresh')
        paths = [call.args[0] for call in page.goto.await_args_list]
        self.assertEqual(paths, ['https://xingchiapi.com/'])
        self.assertFalse(any('/login' in path for path in paths))

    async def test_sub2api_browser_falls_back_to_login_only_after_tokens_fail(self):
        page = unittest.mock.MagicMock()
        page.goto = AsyncMock()
        page.wait_for_timeout = AsyncMock()
        page.evaluate = AsyncMock(side_effect=[
            {'status': 401, 'body': {'code': 'TOKEN_EXPIRED'}},
            {'status': 401, 'body': {'code': 'TOKEN_EXPIRED'}},
            {'ok': False},
        ])
        browser = unittest.mock.MagicMock()
        browser.__aenter__ = AsyncMock(return_value=page)
        browser.__aexit__ = AsyncMock(return_value=None)
        channel = {'name': '星驰2', 'type': 'sub2api', 'baseUrl': 'https://xingchiapi.com',
                   'auth': {'email': 'fixture@example.invalid', 'password': 'fixture-password',
                            'accessToken': 'expired-access-token', 'refreshToken': 'expired-refresh'}, 'options': {}}
        with patch.object(mod, 'browser_page', return_value=browser), patch.object(mod, 'log'):
            result = await mod.sub2api_login_checkin(channel)
        self.assertFalse(result['ok'])
        paths = [call.args[0] for call in page.goto.await_args_list]
        self.assertEqual(paths, ['https://xingchiapi.com/', 'https://xingchiapi.com/login'])

    async def test_sub2api_browser_without_password_reports_expired_token(self):
        channel = {'name': '星驰2', 'type': 'sub2api', 'baseUrl': 'https://xingchiapi.com',
                   'auth': {'accessToken': 'fixture', 'refreshToken': 'fixture'}, 'options': {}}
        page = unittest.mock.MagicMock()
        page.goto = AsyncMock()
        page.wait_for_timeout = AsyncMock()
        page.evaluate = AsyncMock(side_effect=[
            {'status': 401, 'body': {'code': 'TOKEN_EXPIRED'}},
            {'status': 401, 'body': {'code': 'TOKEN_EXPIRED'}},
        ])
        browser = unittest.mock.MagicMock()
        browser.__aenter__ = AsyncMock(return_value=page)
        browser.__aexit__ = AsyncMock(return_value=None)
        with patch.object(mod, 'browser_page', return_value=browser), patch.object(mod, 'log'):
            result = await mod.sub2api_login_checkin(channel)
        self.assertFalse(result['ok'])
        self.assertFalse(result['retryable'])
        self.assertIn('令牌', result['message'])


    def test_config_matches_js(self):
        for value in [None,'',' ',True,False,[],{},'bad',float('nan'),float('inf'),-1,1.5]:
            self.assertEqual(mod.retry_count({'options':{'retryCount':value}}),2)
        self.assertEqual(mod.retry_count({'options':{'retryCount':'0'}}),0)
        self.assertEqual(mod.retry_count({'options':{'retryCount':99}}),5)
        self.assertEqual(mod.browser_attempt_plan({'options':{}},['https://safe:443']),[None,'https://safe:443','https://safe:443'])

    async def test_success_with_captcha_words_stops_immediately(self):
        r,run,sleep,_=await self.run_case([{'name':'fixture','ok':True,'message':'Turnstile/hCaptcha 签到成功'}])
        self.assertTrue(r['ok']);self.assertEqual(run.await_count,1);sleep.assert_not_awaited();self.assertEqual(r['attempts'],1)

    async def test_incompatible_browser_options_do_not_rotate_proxies(self):
        message = 'humanize=0.6: the browser does not humanize input: each Playwright call is one event.'
        for failure in [ValueError(message), {'ok':False,'retryable':True,'message':f'异常: {message}'}]:
            result, run, sleep, _ = await self.run_case([failure], proxies=['https://safe:443'])
            self.assertFalse(result['ok'])
            self.assertFalse(result['retryable'])
            self.assertEqual(run.await_count, 1)
            sleep.assert_not_awaited()

    async def test_startup_check_uses_pinned_options_without_site_requests(self):
        from contextlib import asynccontextmanager
        browser = unittest.mock.MagicMock()
        page = unittest.mock.MagicMock()
        page.evaluate = AsyncMock(return_value=2)
        browser.new_page = AsyncMock(return_value=page)
        calls = []
        @asynccontextmanager
        async def launch(**kwargs):
            calls.append(kwargs)
            yield browser
        camoufox = unittest.mock.MagicMock(AsyncCamoufox=launch)
        with patch.dict('sys.modules', {'camoufox.async_api': camoufox}), \
             patch.object(mod, 'ENGINE', 'camoufox'), patch.object(mod, 'IN_CI', True), \
             patch.object(mod, 'HEADLESS', False), patch.object(mod, 'log'):
            await mod.check_browser_startup()
        self.assertEqual(calls[0]['headless'], 'virtual')
        self.assertIs(calls[0]['humanize'], True)
        browser.new_page.assert_awaited_once_with(ignore_https_errors=False)
        page.goto.assert_not_called()

    async def test_execution_snapshot_is_echoed_without_recomputing_after_refresh(self):
        context={'id':'12345678-1234-1234-1234-123456789abc','at':1795912200000,'fingerprint':'a'*64}
        for mode in ('success','error','invalid-proxy','budget'):
            with self.subTest(mode=mode):
                ch={'id':'fixture-id','name':'fixture','type':'newapi','auth':{},'options':{'retryCount':0},'executionContext':context}
                if mode=='invalid-proxy':ch['options']['proxyUrl']='ftp://invalid'
                run=AsyncMock(side_effect=OSError('network error')) if mode=='error' else AsyncMock(return_value={'ok':True,'newTokens':{'accessToken':'rotated'}})
                with patch.object(mod,'log',lambda *args:None):
                    result=await mod.run_browser_channel(ch,[],time.monotonic()+(-1 if mode=='budget' else 1000),run=run,sleep=AsyncMock())
                self.assertEqual(result['executionContext'],context)
                self.assertEqual(result['channelId'],'fixture-id')
                if mode in ('invalid-proxy','budget'):run.assert_not_awaited()
                self.assertEqual(ch['auth'],{})

    def test_both_channel_fetches_request_a_bound_snapshot(self):
        with patch.object(mod,'hub_session_headers',return_value={}), patch.object(mod,'hub_api',return_value={'ok':True,'channels':[]}) as request:
            mod.fetch_browser_channels()
            mod.fetch_all_channels()
        self.assertEqual([call.args[0] for call in request.call_args_list],['/api/kv/channels?execution=checkin']*2)

    async def test_lizi_sync_reads_confirmed_status_and_reuses_only_the_verified_node(self):
        import hashlib
        proxy = 'https://selected.invalid:443'
        proxy_id = hashlib.sha256(proxy.encode()).hexdigest()
        snapshot = {'id': '12345678-1234-1234-1234-123456789abc', 'at': 12345, 'fingerprint': 'f'*64}
        channel = {'name': 'LIZI', 'baseUrl': mod.LIZI_ORIGIN, 'type': 'sub2api', 'executionContext': snapshot,
                   'options': {'runner': 'gha_browser'}, 'auth': {'accessToken':'fixture', 'refreshToken':'private'}}
        entry = {'name':'LIZI', 'executionContext':snapshot, 'liziProxyId':proxy_id}
        run = AsyncMock(return_value={'ok': True, 'message':'already', 'name':'LIZI'})
        page = unittest.mock.MagicMock()
        profile = {'ok':True, 'checkedIn':True, 'entry':{'amount':10}, 'user':{'balance':60}}
        page.request.get = AsyncMock(return_value=unittest.mock.Mock(ok=True, json=AsyncMock(return_value=profile)))
        with patch.object(mod, 'HUB', 'https://hub.invalid'), patch.object(mod, 'ALLOW_MITM_PROXY', False), \
             patch.object(mod, 'fetch_all_channels', return_value=[channel]), patch.object(mod, 'requested_names', return_value=['LIZI']), \
             patch.object(mod, 'requested_continuations', return_value=[entry]) as requests, patch.object(mod, 'requested_runners', return_value=['gha_browser']), \
             patch.object(mod, 'browser_page') as browser, patch('builtins.open', mock_open()), \
             patch.object(mod, 'load_api_fallback_targets', return_value=[]), patch.object(mod, 'fetch_proxies', return_value=['https://other.invalid:443',proxy]), \
             patch.object(mod, '_peer_cert_sha256', return_value='direct'), patch.object(mod, 'proxy_is_safe', return_value=(True,'')) as safety, \
             patch.object(mod, 'run_browser_channel',run), patch.object(mod, 'log'), patch.object(mod, 'report_results') as report:
            browser.return_value.__aenter__.return_value = page
            await mod.main()
            safety.assert_called_once_with(proxy, 'tokenrouter.cv', 'direct')
            run.assert_not_awaited()
            browser.assert_called_once_with(proxy)
            page.request.get.assert_awaited_once()
            self.assertEqual(page.request.get.await_args.args, (mod.LIZI_ORIGIN + '/checkin/api/me',))
            page.request.post.assert_not_called()
            result = report.call_args.args[0][0]
            self.assertEqual(result['quotaInfo'], {'lastReward':10, 'balance':60})
            self.assertEqual(result['liziProxyId'], proxy_id)
            self.assertNotIn('private', str(result))
            profile['checkedIn'] = False
            with self.assertRaises(ValueError): await mod.main()
            safety.return_value = (False, 'mismatch')
            with self.assertRaises(ValueError): await mod.main()
            entry['liziProxyId'] = 'unknown'
            with self.assertRaises(ValueError): await mod.main()
            entry['executionContext'] = {**snapshot, 'fingerprint':'a'*64}
            with self.assertRaises(ValueError): await mod.main()
            report.assert_called_once()
            requests.return_value = []
            channel['lastCheckinResult'] = {'ok':True,'liziProxyId':proxy_id}
            safety.return_value = (True, '')
            await mod.main()
            active = run.await_args.args[0]
            self.assertEqual(mod.browser_attempt_plan(active, run.await_args.args[1]), [proxy, None, 'https://other.invalid:443'])
            self.assertNotIn('proxyUrl', channel['options'])
            channel['options']['proxyUrl'] = 'https://fixed.invalid:443'
            await mod.main()
            self.assertEqual(run.await_args.args[0]['options']['proxyUrl'], 'https://fixed.invalid:443')
            self.assertIsNone(mod.lizi_pool_proxy([], proxy_id))

    async def test_combined_workflow_keeps_api_successes_out_of_the_browser_job(self):
        channels=[{'name':name,'type':'newapi','baseUrl':'https://fixture.invalid','options':{'runner':runner}} for name,runner in
                  [('API success','gha_api'),('API fallback','gha_api'),('Browser','gha_browser')]]
        run=AsyncMock(side_effect=lambda ch,*args:{'name':ch['name'],'ok':True,'message':'signed'})
        with patch.object(mod,'HUB','https://hub.invalid'), patch.object(mod,'fetch_all_channels',return_value=channels), \
             patch.object(mod,'fetch_browser_channels',return_value=[channels[2]]), \
             patch.object(mod,'requested_names',return_value=[ch['name'] for ch in channels]), \
             patch.dict(mod.os.environ,{'RUNNERS':'gha_api,gha_browser'}), \
             patch.object(mod,'load_api_fallback_targets',return_value=[{'name':'API fallback'}]), \
             patch.object(mod,'requested_continuations',return_value=[]), \
             patch.object(mod,'fetch_proxies',return_value=[]), patch.object(mod,'run_browser_channel',run), \
             patch.object(mod,'report_results'), patch.object(mod,'log'), patch('builtins.open',mock_open()):
            await mod.main()
        self.assertEqual({call.args[0]['name'] for call in run.await_args_list},{'API fallback','Browser'})

    async def test_empty_browser_selection_does_not_send_an_empty_report(self):
        with patch.object(mod,'HUB','https://hub.invalid'), patch.object(mod,'fetch_all_channels',return_value=[]), \
             patch.object(mod,'fetch_browser_channels',return_value=[]), patch.object(mod,'requested_names',return_value=None), \
             patch.object(mod,'load_api_fallback_targets',return_value=[]), patch.object(mod,'fetch_proxies',return_value=[]), \
             patch.object(mod,'requested_continuations',return_value=[]), \
             patch.object(mod,'report_results') as report, patch.object(mod,'log'), patch('builtins.open',mock_open()):
            await mod.main()
        report.assert_not_called()

    def test_browser_selection_keeps_overrides_empty_lists_and_fallbacks_within_scope(self):
        channels=[{'name':name,'type':'newapi','baseUrl':'https://fixture.invalid','options':{'runner':runner}} for name,runner in
                  [('API','gha_api'),('Browser','gha_browser'),('Other','gha_api')]]
        choose=lambda names,runners,fallbacks=():[ch['name'] for ch in mod.select_browser_channels(channels,names,runners,fallbacks)]
        both=['gha_api','gha_browser']
        self.assertEqual(choose(['API'],['gha_browser']),['API'])
        self.assertEqual(choose(['API'],both,[{'name':'Other'}]),[])
        self.assertEqual(choose([],both,[{'name':'API'}]),[])
        self.assertEqual(choose(None,both,[{'name':'API'}]),['API','Browser'])
        self.assertEqual(choose(None,['gha_api']),[])
        with patch.dict(mod.os.environ,{'CHECKIN_NAMES':'[]'}):self.assertEqual(mod.requested_names(),[])
        with patch.dict(mod.os.environ,{'CHECKIN_NAMES':'["channel, with comma"]'}):self.assertEqual(mod.requested_names(),['channel, with comma'])

    def test_queued_continuations_recheck_configuration_dates_and_new_results(self):
        at=1795912200000
        context={'id':'12345678-1234-1234-1234-123456789abc','at':at,'fingerprint':'a'*64}
        channel={'name':'API','type':'newapi','baseUrl':'https://fixture.invalid','options':{'runner':'gha_api'},
                 'executionContext':{**context,'at':at+2000},'lastResult':{'ok':False,'pending':True,'action':'checkin','at':at+1000}}
        entry={'name':'API','executionContext':context}
        for mode in ('valid','edited','next-day','new-success','finished','query-only','failure-then-query','same-ms-finished'):
            with self.subTest(mode=mode):
                active=copy.deepcopy(channel)
                if mode=='edited':active['executionContext']['fingerprint']='b'*64
                elif mode=='next-day':active['executionContext']['at']+=86400000
                elif mode=='new-success':active['lastCheckinResult']={'ok':True,'action':'checkin','at':at+1500}
                elif mode=='finished':active['lastResult']={'ok':False,'action':'checkin','at':at+1500,'execution':{'id':context['id']}}
                elif mode=='query-only':active['lastResult']={'ok':True,'action':'me','at':at+1500}
                elif mode in ('failure-then-query','same-ms-finished'):
                    active['lastResult']={'ok':True,'action':'me','at':at+1500}
                    active['lastCheckinAttempt']={'ok':False,'action':'checkin','at':at if mode=='same-ms-finished' else at+1000,
                                                  'execution':{'id':context['id']}}
                expected=mode in ('valid','query-only')
                self.assertEqual(mod.browser_continuation_matches(active,context),expected)
                self.assertEqual(bool(mod.select_browser_channels([active],['API'],['gha_browser'],continuations=[entry])),expected)
                self.assertEqual(bool(mod.select_browser_channels([active],['API'],['gha_api','gha_browser'],fallbacks=[entry])),expected)

    def test_fallback_artifacts_accept_bound_targets_and_legacy_names(self):
        context={'id':'12345678-1234-1234-1234-123456789abc','at':1795912200000,'fingerprint':'a'*64}
        entry={'name':'bound','executionContext':context}
        with patch('builtins.open',mock_open(read_data=json.dumps(['legacy',entry,42,{},None]))):
            self.assertEqual(mod.load_api_fallback_targets(),[{'name':'legacy'},entry])
        with patch.dict(mod.os.environ,{'CHECKIN_CONTINUATIONS':'null'}):self.assertEqual(mod.requested_continuations(),[])
        with patch.dict(mod.os.environ,{'CHECKIN_CONTINUATIONS':'{}'}):
            with self.assertRaises(ValueError):mod.requested_continuations()

    async def test_browser_main_checks_the_handoff_then_reports_its_own_execution_snapshot(self):
        at=1795912200000
        expected={'id':'12345678-1234-1234-1234-123456789abc','at':at,'fingerprint':'a'*64}
        snapshot={**expected,'id':'87654321-4321-4321-4321-cba987654321','at':at+2000}
        target={'name':'API','type':'newapi','baseUrl':'https://fixture.invalid','auth':{},'options':{'runner':'gha_api'},'executionContext':snapshot}
        for changed in (False,True):
            active=copy.deepcopy(target)
            if changed:active['executionContext']['fingerprint']='b'*64
            checkin=AsyncMock(return_value={'name':'API','ok':True,'message':'signed'})
            with patch.object(mod,'HUB','https://hub.invalid'), patch.object(mod,'fetch_all_channels',return_value=[active]), \
                 patch.object(mod,'requested_names',return_value=['API']), patch.object(mod,'requested_runners',return_value=['gha_browser']), \
                 patch.object(mod,'requested_continuations',return_value=[{'name':'API','executionContext':expected}]), \
                 patch.object(mod,'load_api_fallback_targets',return_value=[]), patch.object(mod,'fetch_proxies',return_value=[]), \
                 patch.object(mod,'checkin_one',checkin), patch.object(mod,'report_results') as report, \
                 patch.object(mod,'log'), patch('builtins.open',mock_open()):
                await mod.main()
            if changed:
                checkin.assert_not_awaited();report.assert_not_called()
            else:
                checkin.assert_awaited_once()
                self.assertEqual(report.call_args.args[0][0]['executionContext'],snapshot)

    def test_legacy_receipt_matches_only_the_same_confirmed_attempt_and_enabled_node(self):
        known = 'https://known.invalid:443'
        last = {'ok':True, 'action':'checkin', 'at':100, 'summary':f'gha: 成功（第 2/3 次尝试，经代理 {known}）'}
        channel = {'lastCheckinResult':{'ok':True,'at':100},'lastResult':last}
        self.assertEqual(mod.browser_attempt_plan(channel,[known]),[known,None,None])
        self.assertEqual(mod.browser_attempt_plan(channel,[]),[None]*3)
        for patch in ({'at':101},{'ok':False},{'pending':True},{'action':'me'}):
            self.assertIsNone(mod.previous_proxy_id({**channel,'lastResult':{**last,**patch}},[known]))

    async def test_fixed_proxy_never_uses_direct_or_pool_exits(self):
        ch={'name':'fixture','type':'newapi','auth':{},'options':{'proxyUrl':'http://fixed.invalid:8080'}}
        failed={'name':'fixture','ok':False,'retryable':True,'message':'network error'}
        run=AsyncMock(side_effect=[dict(failed),dict(failed),{'name':'fixture','ok':True}])
        with patch.object(mod,'log',lambda *args:None):
            result=await mod.run_browser_channel(ch,['http://pool.invalid:80'],time.monotonic()+1000,run=run,sleep=AsyncMock())
        self.assertTrue(result['ok'])
        self.assertEqual([call.args[1] for call in run.await_args_list],['http://fixed.invalid:8080']*3)
        self.assertEqual(mod.browser_attempt_plan({'options':{'proxyUrl':'http://fixed.invalid'}},[]),['http://fixed.invalid:8080']*3)
        self.assertEqual(mod.fixed_browser_proxy({'options':{'proxyUrl':'socks5h://[2001:db8::1]:1080'}}),'socks5://[2001:db8::1]:1080')

    async def test_selected_node_never_goes_direct_and_stops_if_missing_or_tls_fails(self):
        proxy = 'https://choice.invalid:443'
        channel = {'name':'test', 'type':'newapi', 'baseUrl':'https://target.invalid', 'selectedProxyUrl': proxy,
                   'options':{'proxyId': mod.proxy_id_for(proxy), 'runner':'gha_browser'}}
        run = AsyncMock(return_value={'ok': True, 'name': 'test'})
        with patch.object(mod, '_proxy_tunnel_socket') as tunnel, patch.object(mod, '_tls_wrap') as tls, \
             patch.object(mod, '_peer_cert_sha256', side_effect=AssertionError('no direct probe')):
            result = await mod.run_browser_channel(channel, [], time.monotonic()+1000, run=run)
            self.assertEqual(result['proxyRoute'], 'fixed')
            self.assertEqual(result['proxyId'], channel['options']['proxyId'])
            self.assertEqual(run.await_args.args[1], proxy)
            tunnel.assert_called_once_with('target.invalid',443,proxy=proxy,verify_proxy=True)
            self.assertTrue(tls.call_args.args[2].check_hostname)
            run.reset_mock()
            tls.side_effect = OSError('certificate')
            for url in (proxy, '', 'https://changed.invalid:443'):
                result = await mod.run_browser_channel({**channel,'selectedProxyUrl':url}, [], time.monotonic()+1000, run=run)
                self.assertFalse(result['ok'])
                self.assertIn('阻止直连', result['message'])
                run.assert_not_awaited()

    async def test_auto_pool_preference_is_per_channel_and_does_not_change_retry_limit(self):
        a, b = 'https://a.invalid:443', 'https://b.invalid:443'
        result, _, _, _ = await self.run_case([{'name':'fixture', 'ok':False, 'retryable':True},
            {'name':'fixture','ok':True,'message':'signed'}],proxies=[b])
        self.assertEqual(result['proxyRoute'], 'pool')
        self.assertEqual(result['proxyId'], mod.proxy_id_for(b))
        channel = {'name':'fixture','type':'newapi','options':{}, 'lastCheckinResult':result}
        self.assertEqual(mod.browser_channel_runner(channel),'gha_browser')
        self.assertEqual(mod.browser_attempt_plan(channel,[a,b,b]),[b,None,a])
        self.assertEqual(mod.browser_attempt_plan(channel,[a]),[None,a,a])
        self.assertEqual(mod.browser_attempt_plan({**channel,'options':{'retryCount':0}},[a,b]),[b])
        self.assertEqual(mod.browser_attempt_plan({**channel,'options':{'proxyUrl':a}},[a,b]),[a]*3)
        self.assertEqual(mod.browser_channel_runner({**channel,'options':{'apiOnly':True}}),'worker')
        run = AsyncMock(side_effect=[{'ok':False,'retryable':True}, {'ok':True}])
        with patch.object(mod,'log'):
            direct = await mod.run_browser_channel(channel,[a,b],time.monotonic()+1000,run=run,sleep=AsyncMock())
        self.assertEqual([c.args[1] for c in run.await_args_list], [b,None])
        self.assertEqual(direct['proxyRoute'],'direct')
        self.assertNotIn('proxyId',direct)

    async def test_invalid_fixed_proxy_and_unsupported_auth_fail_without_running(self):
        for proxy in ['ftp://bad.invalid:80','http://fixed.invalid:0','http://fixed.invalid/path','socks5://user:fixture-pass@fixed.invalid:1080']:
            run=AsyncMock()
            result=await mod.run_browser_channel({'name':'fixture','options':{'proxyUrl':proxy}},[],time.monotonic()+100,run=run,sleep=AsyncMock())
            run.assert_not_awaited()
            self.assertFalse(result['ok']);self.assertFalse(result['retryable']);self.assertEqual(result['attempts'],0)

    async def test_socks_fast_path_does_not_send_a_direct_post(self):
        ch={'name':'fixture','type':'nodeseek','auth':{'cookie':'session=fixture'},'options':{}}
        with patch.object(mod,'nodeseek_http_checkin_sync',side_effect=AssertionError('must use browser proxy')):
            self.assertIsNone(await mod.nodeseek_http_checkin(ch,proxy='socks5://fixed.invalid:1080'))
        with self.assertRaisesRegex(ValueError,'已阻止'):
            mod.nodeseek_http_checkin_sync(ch,proxy='socks5://fixed.invalid:1080')

    async def test_browser_credential_aliases_always_use_the_latest_patch(self):
        ch={'name':'fixture','type':'newapi','auth':{'token':'old','auth_session':'stale'},'options':{}}
        run=AsyncMock(side_effect=[
            {'ok':False,'retryable':True,'newTokens':{'accessToken':'first','userId':1}},
            {'ok':True,'newTokens':{'token':'latest','newApiUser':2,'authSession':None,'ignored':'discard'}},
        ])
        with patch.object(mod,'log',lambda *args:None):
            result=await mod.run_browser_channel(ch,[],time.monotonic()+1000,run=run,sleep=AsyncMock())
        self.assertEqual(result['newTokens'],{'token':'latest','accessToken':'latest','userId':2,'newApiUser':2,'authSession':''})

    def test_encoded_http_proxy_auth_and_ipv6_survive_browser_conversion(self):
        proxy='http://alice:p%40ss%3Aword@[2001:db8::1]:8080'
        options=mod.camoufox_proxy(proxy)
        self.assertEqual(options['server'],'http://[2001:db8::1]:8080')
        self.assertEqual(options['username'],'alice')
        self.assertEqual(options['password'],'p@ss:word')
        self.assertEqual(mod.proxy_url_for_browser(proxy),proxy)

    async def test_no_proxy_still_retries_transient_failure_three_rounds(self):
        failed={'name':'fixture','ok':False,'message':'Too many requests','retryable':True}
        r,run,sleep,_=await self.run_case([dict(failed),dict(failed),dict(failed)])
        self.assertFalse(r['ok']);self.assertEqual(run.await_count,3);self.assertEqual([c.args[0] for c in sleep.await_args_list],[2,5])
        self.assertEqual(r['attempts'],3)

    async def test_zero_and_permanent_stop(self):
        for kwargs, failure in [({'retry':0},{'ok':False,'message':'network-error','retryable':True}),
                                ({},{'ok':False,'message':'Turnstile refused','retryable':False}),
                                ({},{'ok':False,'message':'Unauthorized','retryable':True})]:
            r,run,sleep,_=await self.run_case([{'name':'fixture',**failure}],**kwargs)
            self.assertFalse(r['ok']);self.assertEqual(run.await_count,1);sleep.assert_not_awaited()

    async def test_exception_retries_and_fresh_tokens_are_retained(self):
        seen=[]
        async def runner(ch, proxy):
            seen.append((dict(ch['auth']),proxy))
            if len(seen)==1:raise OSError('network error')
            if len(seen)==2:return {'name':'fixture','ok':False,'retryable':True,'message':'network-error','newTokens':{'accessToken':'fresh','cookie':'new'}}
            return {'name':'fixture','ok':True,'message':'signed'}
        ch={'name':'fixture','type':'newapi','auth':{'token':'old'},'options':{}}
        with patch.object(mod,'log',lambda *args:None):
            r=await mod.run_browser_channel(ch,['https://safe1:443','https://safe2:443'],time.monotonic()+1000,run=runner,sleep=AsyncMock())
        self.assertTrue(r['ok']);self.assertEqual(r['attempts'],3);self.assertEqual(r['newTokens']['accessToken'],'fresh')
        self.assertEqual(seen[2][0]['token'],'fresh');self.assertEqual(seen[2][0]['cookie'],'new');self.assertEqual(ch['auth'],{'token':'old'})
        self.assertEqual([x[1] for x in seen],[None,'https://safe1:443','https://safe2:443'])

    async def test_exhausted_job_budget_does_not_start(self):
        r,run,_,_=await self.run_case([],deadline=time.monotonic()-1)
        run.assert_not_awaited();self.assertFalse(r['ok']);self.assertEqual(r['attempts'],0)

    async def test_timeout_respects_remaining_job_budget(self):
        limits=[]
        async def limited(coro,timeout):
            limits.append(timeout);return await coro
        with patch.object(mod.asyncio,'wait_for',limited):
            r,_,_,_=await self.run_case([{'name':'fixture','ok':True,'message':'signed'}],deadline=time.monotonic()+20)
        self.assertTrue(r['ok']);self.assertGreater(limits[0],0);self.assertLessEqual(limits[0],20)

if __name__=='__main__':unittest.main()
