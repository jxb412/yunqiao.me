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

    def test_peer_canceled_github_stream_can_resume(self):
        with patch.object(self.github, '_request', side_effect=[
            RuntimeError('stream error: stream ID 1; CANCEL; received from peer'), {'ok': True}
        ]) as read:
            self.assertEqual(self.github.api('graphql', {'query': '{ viewer { login } }'}), {'ok': True})
        self.assertEqual(read.call_count, 2)
        self.sleep.assert_called_once_with(2)

    def test_release_bodies_only_requested_for_selected_publications(self):
        since = upstreams.parse('2026-12-01T00:00:00Z')
        until = upstreams.parse('2026-12-02T00:00:00Z')
        rows = [dict(id=str(i), name='n', tagName='v'+str(i), isDraft=False, isPrerelease=False,
                     url='https://github.com/example/r/releases/tag/v'+str(i),
                     publishedAt=f'2026-12-01T{i:02d}:00:00Z') for i in range(7)]
        rows += [dict(rows[0], isDraft=True, id='draft'), dict(rows[0], publishedAt='2025-05-01T00:00:00Z', id='old')]
        with patch.object(self.github, 'graph_pages', return_value=rows) as pages, patch.object(self.github, 'api') as detail:
            detail.side_effect = lambda _, payload: {'data': {'nodes': [
                {'id': i, 'description': 'Notes for '+i} for i in reversed(payload['variables']['ids'])]}}
            result = upstreams.release_sample(self.github, 'example/r', since, until, 'url')
            self.assertNotIn('description', pages.call_args.args[0])
            self.assertTrue(result['count_exact'])
            self.assertEqual(result['count'], 7)
            self.assertEqual(len(result['items']), upstreams.SAMPLE_SIZE)
            self.assertTrue(all(i['excerpt'] == 'Notes for '+i['id'] for i in result['items']))
            self.assertEqual(detail.call_count, 1)
            detail.side_effect = None
            detail.return_value = {'data': {'nodes': [None]}}
            self.assertEqual(upstreams.release_sample(self.github, 'example/r', since, until, 'url')['status'], 'error')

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
