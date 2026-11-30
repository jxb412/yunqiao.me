"""Exercise GitHub CLI and public REST retries without external services."""
import io
import ssl
import subprocess
import unittest
from http.client import IncompleteRead
from unittest.mock import call, patch
from urllib.error import HTTPError, URLError

import nightly_upstreams as upstreams


class UpstreamReadTests(unittest.TestCase):
    def setUp(self):
        self.github = upstreams.GitHub.__new__(upstreams.GitHub)
        self.github.gh = 'gh'
        self.sleep = self.enterContext(patch.object(upstreams.time, 'sleep'))

    def test_graphql_replays_same_read_after_cli_and_tls_timeouts(self):
        run = self.enterContext(patch.object(upstreams.subprocess, 'run', side_effect=[
            subprocess.TimeoutExpired(['gh', 'api'], 70),
            subprocess.CompletedProcess([], 1, b'', b'net/http: TLS handshake timeout'),
            subprocess.CompletedProcess([], 0, b'{"data": {}}', b''),
        ]))
        self.assertEqual(self.github.api('graphql', {'query': '{ viewer { login } }'}), {'data': {}})
        self.assertEqual(run.call_args_list, [run.call_args] * 3)
        self.assertEqual(self.sleep.call_args_list, [call(2), call(4)])

    def test_cli_stops_after_three_attempts(self):
        result = subprocess.CompletedProcess([], 1, b'', b'read: connection reset by peer')
        with patch.object(upstreams.subprocess, 'run', return_value=result) as run:
            with self.assertRaisesRegex(RuntimeError, 'connection reset'):
                self.github.api('repos/owner/repo')
        self.assertEqual(run.call_count, 3)
        self.assertEqual(self.sleep.call_count, 2)

    def test_unavailable_service_retries_but_auth_error_stops_immediately(self):
        run = self.enterContext(patch.object(upstreams.subprocess, 'run', side_effect=[
            subprocess.CompletedProcess([], 1, b'', b'gh: Bad Gateway (HTTP 502)'),
            subprocess.CompletedProcess([], 1, b'', b'gh: Bad credentials (HTTP 401)'),
        ]))
        with self.assertRaisesRegex(RuntimeError, '401'):
            self.github.api('repos/owner/repo')
        self.assertEqual(run.call_count, 2)
        self.sleep.assert_called_once_with(2)

    def test_anonymous_rest_retries_reset_and_truncated_response(self):
        self.github.gh = None
        with patch.object(upstreams, 'urlopen', side_effect=[
            URLError(ConnectionResetError()), IncompleteRead(b'{'), io.BytesIO(b'{"ok": true}'),
        ]) as fetch:
            self.assertEqual(self.github.api('repos/owner/repo'), {'ok': True})
        self.assertEqual(fetch.call_count, 3)
        self.assertEqual(self.sleep.call_args_list, [call(2), call(4)])

    def test_anonymous_rest_does_not_retry_forbidden_or_invalid_certificate(self):
        self.github.gh = None
        for error in (HTTPError('https://api.github.com', 403, 'Forbidden', {}, None),
                      URLError(ssl.SSLCertVerificationError())):
            with self.subTest(error=type(error)), patch.object(upstreams, 'urlopen', side_effect=error) as fetch:
                with self.assertRaises(type(error)):
                    self.github.api('repos/owner/repo')
                fetch.assert_called_once()
                self.sleep.assert_not_called()


if __name__ == '__main__':
    unittest.main()
