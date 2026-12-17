"""Exercise GitHub CLI and public REST retries without external services."""
import io
import ssl
import subprocess
import unittest
from http.client import IncompleteRead
from unittest.mock import call, patch
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit

import nightly_upstreams as upstreams


class PullRequestEvidenceTests(unittest.TestCase):
    since = upstreams.parse('2026-12-01T00:00:00Z')
    until = upstreams.parse('2026-12-02T00:00:00Z')
    repo = 'example/r'

    def test_pull_list_pages_by_update_and_distinguishes_window_events(self):
        old = '2025-01-01T00:00:00Z'
        after = '2026-12-03T12:00:00Z'
        start, end = map(upstreams.stamp, (self.since, self.until))

        def pull(n, created=old, updated=start, closed=None, merged=None):
            return dict(id=n, number=n, created_at=created, updated_at=updated, closed_at=closed, merged_at=merged,
                        state='closed' if closed else 'open', draft=False, title=f'PR {n}', body='Proposed change',
                        html_url=f'https://github.com/example/r/pull/{n}', user={'login': 'tester'})

        github = upstreams.GitHub.__new__(upstreams.GitHub)
        github.gh = None
        first = [pull(n, after, after) for n in range(1, 30)] + [pull(100, start, after, after, after)]
        second = [pull(101, updated=after, closed=end, merged=end), pull(102, updated=end, closed=end),
                  pull(103, updated=start), pull(103, updated=start), pull(104, start, start), pull(105, updated=old)]
        with patch.object(github, 'api', side_effect=[first, second]) as get:
            result = upstreams.sample(upstreams.pull_requests(github, self.repo, self.since, self.until), 'pulls')
        self.assertEqual(get.call_count, 2)
        for page, args in enumerate(get.call_args_list, 1):
            url = urlsplit(args.args[0])
            self.assertEqual(url.path, 'repos/example/r/pulls')
            self.assertEqual(parse_qs(url.query), dict(state=['all'], sort=['updated'], direction=['desc'],
                                                       per_page=['30'], page=[str(page)]))
        self.assertTrue(result['count_exact'])
        self.assertEqual(result['count'], 5)
        actual = {item['number']: (item['activity'], item['state']) for item in result['items']}
        self.assertEqual(actual, {100: ('opened', 'unknown'), 101: ('merged', 'merged'), 102: ('closed', 'closed'),
                                  103: ('updated', 'open'), 104: ('opened', 'open')})

    def test_graph_pull_sample_paginates_metadata_and_reads_only_retained_bodies(self):
        github = upstreams.GitHub.__new__(upstreams.GitHub)
        github.gh = 'gh'
        end = upstreams.stamp(self.until)
        def pull(n):
            return dict(id=f'PR_id{n}', number=n, created_at='2025-01-01T00:00:00Z', updated_at=end,
                        closed_at=None, merged_at=None, state='OPEN', draft=True, title=f'PR {n}',
                        html_url=f'https://github.com/example/r/pull/{n}', user=None)

        def reply(path, payload):
            self.assertEqual(path, 'graphql')
            if 'pullRequests(' in payload['query']:
                self.assertNotIn('body', payload['query'])
                self.assertIn('field:UPDATED_AT,direction:DESC', payload['query'])
                cursor = payload['variables']['cursor']
                self.assertIn(cursor, (None, 'next'))
                nodes = [pull(n) for n in range(1, 5)] if cursor is None else [pull(5), pull(6)]
                return {'data': {'repository': {'pullRequests': {'nodes': nodes, 'pageInfo': {
                    'hasNextPage': cursor is None, 'endCursor': 'next' if cursor is None else None}}}}}
            self.assertIn('... on PullRequest', payload['query'])
            ids = payload['variables']['ids']
            self.assertEqual(len(ids), upstreams.SAMPLE_SIZE)
            return {'data': {'nodes': [{'id': k, 'bodyText': 'Context of ' + k} for k in reversed(ids)]}}

        with patch.object(github, 'api', side_effect=reply) as api:
            result = upstreams.pull_request_sample(github, self.repo, self.since, self.until, 'pulls')
        self.assertEqual(api.call_count, 3)
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['count'], 6)
        for item in result['items']:
            self.assertEqual(item['state'], 'open')
            self.assertEqual(item['excerpt'], 'Context of ' + item['id'])
        for row in (None, {}, {'id': 'different', 'bodyText': 'mismatch'},
                    {'id': 'PR_id1'}, {'id': 'PR_id1', 'bodyText': None}):
            with self.subTest(row=row), patch.object(github, 'graph_pages', return_value=[pull(1)]), \
                    patch.object(github, 'api', return_value={'data': {'nodes': [row]}}):
                result = upstreams.pull_request_sample(github, self.repo, self.since, self.until, 'pulls')
                self.assertEqual(result['status'], 'error')
                self.assertEqual(result['count'], 1)

    def test_conversations_and_review_comments_have_separate_counts_and_samples(self):
        github = upstreams.GitHub.__new__(upstreams.GitHub)
        github.gh = None
        count = upstreams.SAMPLE_SIZE + 3
        when = '2026-12-01T11:00:00Z'

        def comment(n, url, **fields):
            return dict(id=n, created_at='2024-01-01T00:00:00Z', updated_at=when, body='Reader feedback',
                        html_url='https://github.com/example/r/' + url, **fields)

        issue = comment(10, 'issues/1#issuecomment-10', issue_url='repos/example/r/issues/1')
        regular = [comment(n, f'pull/9#issuecomment-{n}', issue_url='repos/example/r/issues/9') for n in range(count)]
        review = comment(10, 'pull/9#discussion_r10', pull_request_url='repos/example/r/pulls/9')
        ordinary_reads = []
        def pages(repo, endpoint, **query):
            if endpoint == 'issues/comments':
                ordinary_reads.append(query)
                return [issue, *regular, regular[-1]]
            if endpoint == 'pulls/comments':
                return [review]
            if endpoint == 'issues':
                return [dict(regular[0], pull_request={})]
            return []
        metadata = [{'default_branch': 'main', 'has_discussions': False}, {'commit': {'sha': 'x'}}]
        with patch.object(github, 'api', side_effect=metadata), patch.object(github, 'pages', side_effect=pages):
            data = upstreams.collect_repo(github, self.repo, self.since, self.until)['sources']
        self.assertEqual(len(ordinary_reads), 1)
        self.assertEqual(data['issues']['count'], 0)
        self.assertEqual(data['issue_comments']['count'], 1)
        self.assertEqual(data['pull_request_review_comments']['items'][0]['url'], review['html_url'])
        pr_comments = data['pull_request_comments']
        self.assertEqual((pr_comments['count'], len(pr_comments['items']), pr_comments['omitted']),
                         (count, upstreams.SAMPLE_SIZE, count - upstreams.SAMPLE_SIZE))
        self.assertTrue(pr_comments['count_exact'])
        self.assertTrue(pr_comments['truncated'])
        self.assertTrue(all(item['number'] == 9 for item in pr_comments['items']))

    def test_interrupted_shared_comment_stream_marks_both_counts_inexact(self):
        def interrupted():
            yield 'pull_request_comments', upstreams.record('a', self.since, 'url', 'PR #9', 'Feedback')
            raise RuntimeError('Page two failed')
        result = upstreams.grouped_samples(interrupted(), {'issue_comments': 'issues', 'pull_request_comments': 'pulls'})
        for group in result.values():
            self.assertEqual(group['status'], 'error')
            self.assertFalse(group['count_exact'])
        self.assertEqual(result['pull_request_comments']['count'], 1)
        self.assertEqual(result['issue_comments']['count'], 0)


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
            detail.side_effect = lambda _, payload: {'data': {'nodes': [
                {'id': i, 'description': None} for i in payload['variables']['ids']]}}
            empty = upstreams.release_sample(self.github, 'example/r', since, until, 'url')
            self.assertEqual(empty['status'], 'ok')
            self.assertTrue(all(i['excerpt'] == '' for i in empty['items']))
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
