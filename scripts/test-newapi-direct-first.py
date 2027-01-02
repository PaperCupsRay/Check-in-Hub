"""Offline tests: token-free NewAPI POST must precede all captcha work."""
import contextlib
import importlib.util
import json
import pathlib
import unittest
from unittest.mock import AsyncMock, patch

spec = importlib.util.spec_from_file_location('browser_checkin', pathlib.Path(__file__).with_name('browser-checkin.py'))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class Page:
    def __init__(self):
        self.context = self
        self.evaluations = []

    async def goto(self, *args, **kwargs):
        pass

    async def wait_for_timeout(self, *args):
        pass

    async def add_cookies(self, *args):
        pass

    async def evaluate(self, expression, *args):
        self.evaluations.append(expression)
        if 'rendered: !!window._tsRendered' in expression:
            return {'rendered': True}
        if 'turnstile_site_key' in expression:
            return {'key': 'fixture-sitekey', 'src': 'api'}
        return {}


class DirectFirst(unittest.IsolatedAsyncioTestCase):
    async def run_case(self, replies, *, site_status=None, already=False, options=None, future=False, confirmed_after=False):
        page = Page()

        @contextlib.asynccontextmanager
        async def browser_page(proxy):
            yield page

        mocks = {
            'browser_page': browser_page,
            'seed_localstorage_auth': AsyncMock(),
            'confirm_checked_in': AsyncMock(return_value={'ok': True} if already else None),
            'inpage_checkin': AsyncMock(side_effect=replies),
            'attach_quota': AsyncMock(),
            'captcha_status_enabled': AsyncMock(return_value=None),
            'read_site_status': AsyncMock(return_value=(site_status or {'turnstile_check': True}, '')),
            'detect_recaptcha': AsyncMock(return_value=''),
            'wait_any_token': AsyncMock(return_value=('fresh-token', 'self')),
            'selfmounted_captcha_checkin': AsyncMock(return_value={'ok': True}),
            'recaptcha_site_ui_checkin': AsyncMock(return_value={'ok': True}),
            'captcha_checkin': AsyncMock(return_value={'ok': True}),
            'log': lambda *args: None,
        }
        channel = {'name': 'future', 'baseUrl': 'https://future.example.test',
                   'auth': {'cookie': 'session=fixture'}, 'options': {'turnstileSiteKey': 'fixture-key', **(options or {})}}
        if future:
            channel.update(type='newapi', baseUrl='https://api.futureppo.top', options={'runner': 'gha_browser'})
        if confirmed_after:
            mocks['confirm_checked_in'].side_effect = [None, {'ok': True}]
        with patch.multiple(mod, **mocks):
            result = await mod.checkin_one(channel)
        return result, page, mocks

    async def test_requests_keep_channel_id_without_page_storage(self):
        page = Page()
        requests = []

        @contextlib.asynccontextmanager
        async def browser_page(proxy):
            yield page

        async def evaluate(expression, args):
            if '/api/user/self' in expression:
                requests.append(('balance', json.loads(args)))
                return {'quota': 99}
            if '/api/user/checkin?month=' in expression:
                requests.append(('status', json.loads(args[0])))
                return {'ok': True, 'checkedInToday': False}
            requests.append(('checkin', json.loads(args[1])))
            return {'status': 200, 'body': {'success': True}}

        page.evaluate = evaluate
        for auth in [{'userId': 42, 'token': 'fixture'}, {'newApiUser': ' 42 ', 'cookie': 'session=fixture'}]:
            requests.clear()
            with patch.object(mod, 'browser_page', browser_page), patch.object(mod, 'seed_localstorage_auth', AsyncMock()), \
                    patch.object(mod, 'log', lambda *_: None):
                result = await mod.checkin_one({'name': 'future', 'baseUrl': 'https://future.example.test', 'auth': auth})
            self.assertTrue(result['ok'])
            expected = {'New-Api-User': '42'}
            if 'token' in auth:
                expected['Authorization'] = 'Bearer fixture'
            self.assertEqual(requests, [(step, expected) for step in ('status', 'checkin', 'balance')])
        for uid in ['', '0', 'bad', '42\r\nX-Other: test']:
            self.assertEqual(json.loads(mod.auth_headers_js('', uid)), {})

    async def test_future_uses_checkin_evidence_not_global_verification(self):
        # 非验证类失败：不得挂验证码组件，也不得触发 Turnstile 流程。
        for status, body in [
            (200, {'success': False, 'message': '登录需要 Turnstile'}),
            (200, {'success': False, 'message': 'turnstile_check: true'}),
            (200, {'success': False, 'message': '余额不足', 'data': {'checkin_date': '2026-01-01'}}),
            (401, {'message': 'Unauthorized'}),
            (429, {'message': 'Turnstile required'}),
            (503, {'message': 'Turnstile service failed'}),
        ]:
            with self.subTest(status=status, body=body):
                result, page, mocks = await self.run_case([{'status': status, 'body': body}], future=True)
                self.assertFalse(result['ok'])
                self.assertNotIn('手动完成签到', result.get('message', ''))
                self.assertEqual(mocks['inpage_checkin'].await_count, 1)
                self.assertIsNone(mocks['inpage_checkin'].await_args.args[2])
                for method in ['read_site_status', 'selfmounted_captcha_checkin', 'captcha_checkin', 'wait_any_token']:
                    mocks[method].assert_not_awaited()
                self.assertEqual(page.evaluations, [])

        # 明确的人机验证拒绝：先复查今日状态，再走“获取 token 后重试”的挑战流程，
        # 不能像 v1.1.36 那样直接判死（那会让 Future 每天都失败）。
        for status, body in [
            (200, {'success': False, 'message': 'Turnstile token 为空'}),
            (403, {'message': 'Rejected', 'code': 'TURNSTILE_REQUIRED'}),
        ]:
            with self.subTest(status=status, body=body):
                result, page, mocks = await self.run_case([
                    {'status': status, 'body': body},
                    {'status': 200, 'body': {'success': True}},
                ], future=True)
                self.assertTrue(result['ok'])
                self.assertEqual([c.args[2] for c in mocks['inpage_checkin'].await_args_list], [None, 'fresh-token'])
                mocks['wait_any_token'].assert_awaited_once()
                self.assertEqual(mocks['inpage_checkin'].await_count, 2)
                mocks['read_site_status'].assert_awaited_once()
                self.assertTrue(page.evaluations)

        # 已签到：复查状态即可确认成功，不再发第二次 POST。
        result, _, mocks = await self.run_case([{'status': 200, 'body': {'message': 'Turnstile token 为空'}}],
                                              future=True, confirmed_after=True)
        self.assertTrue(result['ok'])
        self.assertEqual(mocks['inpage_checkin'].await_count, 1)

        # 直接成功/已签到仍跳过一切验证流程。
        for status, body in [
            (200, {'success': True, 'data': {'turnstile_check': True}}),
            (409, {'success': False, 'data': {'already_checked_in': True}}),
        ]:
            with self.subTest(status=status, body=body):
                result, page, mocks = await self.run_case([{'status': status, 'body': body}], future=True)
                self.assertTrue(result['ok'])
                self.assertEqual(mocks['inpage_checkin'].await_count, 1)
                self.assertIsNone(mocks['inpage_checkin'].await_args.args[2])
                mocks['wait_any_token'].assert_not_awaited()
                mocks['read_site_status'].assert_not_awaited()
                self.assertEqual(page.evaluations, [])

    async def test_direct_success_skips_even_declared_captcha(self):
        for flags in [{'turnstile_check': True}, {'checkin_turnstile_check': True, 'checkin_hcaptcha_check': True}]:
            result, page, mocks = await self.run_case([{'status': 200, 'body': {'success': True}}], site_status=flags)
            self.assertTrue(result['ok'])
            self.assertEqual(mocks['inpage_checkin'].await_args.args[2], None)
            mocks['read_site_status'].assert_not_awaited()
            mocks['wait_any_token'].assert_not_awaited()
            mocks['selfmounted_captcha_checkin'].assert_not_awaited()
            self.assertEqual(page.evaluations, [])

    async def test_turnstile_refusal_then_token_retry(self):
        for refusal in [{'message': 'Turnstile token 为空'}, {'message': 'Turnstile 校验失败'}, {'code': 'TURNSTILE_REQUIRED'}]:
            result, page, mocks = await self.run_case([
                {'status': 200, 'body': {'success': False, **refusal}},
                {'status': 200, 'body': {'success': True}},
            ])
            self.assertTrue(result['ok'])
            self.assertEqual([c.args[2] for c in mocks['inpage_checkin'].await_args_list], [None, 'fresh-token'])
            mocks['wait_any_token'].assert_awaited_once()
            mocks['selfmounted_captcha_checkin'].assert_not_awaited()
            self.assertTrue(page.evaluations)

    async def test_non_captcha_errors_skip_widgets(self):
        for status, msg in [(401, 'Unauthorized'), (429, 'Too many requests'), (503, 'Unavailable'), (200, '余额不足')]:
            result, page, mocks = await self.run_case([{'status': status, 'body': {'success': False, 'message': msg}}])
            self.assertFalse(result['ok'])
            self.assertEqual(mocks['inpage_checkin'].await_count, 1)
            mocks['wait_any_token'].assert_not_awaited()
            mocks['read_site_status'].assert_not_awaited()
            self.assertEqual(page.evaluations, [])

    async def test_known_checked_in_does_not_post(self):
        result, _, mocks = await self.run_case([], already=True)
        self.assertTrue(result['ok'])
        mocks['inpage_checkin'].assert_not_awaited()

    async def test_post_already_checked_in_does_not_retry(self):
        result, _, mocks = await self.run_case([{'status': 200, 'body': {'success': False, 'message': '今日已签到'}}])
        self.assertTrue(result['ok'])
        self.assertEqual(mocks['inpage_checkin'].await_count, 1)
        mocks['wait_any_token'].assert_not_awaited()

    async def test_real_other_captcha_keeps_existing_handlers(self):
        for msg, handler in [('人机验证 token 为空', 'selfmounted_captcha_checkin'),
                             ('reCAPTCHA required', 'recaptcha_site_ui_checkin'),
                             ('请输入验证码', 'captcha_checkin')]:
            result, _, mocks = await self.run_case([{'status': 200, 'body': {'success': False, 'message': msg}}])
            self.assertTrue(result['ok'])
            mocks[handler].assert_awaited_once()
            self.assertEqual(mocks['inpage_checkin'].await_count, 1)

    async def test_turnstile_named_captcha_does_not_request_image(self):
        for flags in [{'turnstile_check': True}, {'checkin_turnstile_check': True}]:
            result, _, mocks = await self.run_case([
                {'status': 200, 'body': {'success': False, 'message': 'Turnstile 验证码不能为空'}},
                {'status': 200, 'body': {'success': True}},
            ], site_status=flags, options={'captchaCheckin': False})
            self.assertTrue(result['ok'])
            mocks['captcha_checkin'].assert_not_awaited()
            self.assertEqual(mocks['inpage_checkin'].await_args_list[0].args[2], None)
            if flags.get('checkin_turnstile_check'):
                mocks['selfmounted_captcha_checkin'].assert_awaited_once()
            else:
                mocks['wait_any_token'].assert_awaited_once()

    async def test_generic_human_refusal_preserves_configured_recaptcha(self):
        result, _, mocks = await self.run_case([
            {'status': 200, 'body': {'success': False, 'message': '人机验证 token 为空'}},
        ], options={'recaptchaSiteKey': 'recaptcha-fixture'})
        self.assertTrue(result['ok'])
        mocks['recaptcha_site_ui_checkin'].assert_awaited_once()
        mocks['selfmounted_captcha_checkin'].assert_not_awaited()


if __name__ == '__main__':
    unittest.main()
