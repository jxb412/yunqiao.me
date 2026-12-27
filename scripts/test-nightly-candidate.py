"""Verify structured proposals and transactional application using only local Git and model fixtures."""
import json
from io import BytesIO
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import call, patch
from urllib.error import HTTPError

import nightly_candidate as c


FILE = 'src/core/modelContext.ts'
TEST = 'scripts/test-model-context.mjs'
ACTION = 'src/core/actions.ts'
RESEARCH = 'third_party/research/REFERENCE-RESEARCH.md'
URL = 'https://github.com/farion1231/cc-switch/issues/42'


def evidence(has_items=True):
    kinds = ('releases', 'commits', 'issues', 'issue_comments', 'discussions', 'discussion_comments')
    data = {repo: {'sources': {kind: {'items': []} for kind in kinds}} for repo in c.REPOSITORIES}
    if has_items:
        data[c.REPOSITORIES[0]]['sources']['issues']['items'].append(dict(title='缺省值', excerpt='兼容问题', url=URL))
    return {'complete': True, 'repositories': data}


class AssessmentTransportTests(unittest.TestCase):
    def request(self):
        with tempfile.TemporaryDirectory() as scratch, patch.object(Path, 'home', return_value=Path(scratch)):
            home = Path(scratch) / '.codex'
            home.mkdir()
            (home / 'config.toml').write_text(
                'model="test"\nmodel_provider="test"\n[model_providers.test]\n'
                'wire_api="responses"\nbase_url="https://test.invalid/v1"\n', encoding='utf-8')
            (home / 'auth.json').write_text('{"OPENAI_API_KEY":"placeholder"}', encoding='utf-8')
            return c.request_model('fixture', {'task': 'review'}, 500)

    @staticmethod
    def error(code):
        return HTTPError('https://test.invalid/v1/responses', code, 'private upstream detail', {}, BytesIO())

    @patch('time.sleep')
    @patch.object(c, 'build_opener')
    def test_temporary_gateway_failure_replays_only_the_same_request(self, opener, delay):
        body = {'status': 'completed', 'output': [{'type': 'message', 'role': 'assistant',
                'content': [{'type': 'output_text', 'text': '{"paths":[]}'}]}]}
        fetch = opener.return_value.open
        failures = [self.error(502), self.error(503)]
        fetch.side_effect = [*failures, BytesIO(json.dumps(body).encode())]
        self.assertEqual(self.request(), {'paths': []})
        self.assertEqual(delay.call_args_list, [call(30), call(90)])
        self.assertEqual(fetch.call_count, 3)
        self.assertTrue(all(exc.closed for exc in failures))
        attempts = [item.args[0] for item in fetch.call_args_list]
        self.assertEqual(len({(req.full_url, req.data) for req in attempts}), 1)
        self.assertEqual(json.loads(attempts[0].data)['tools'], [])

    @patch('time.sleep')
    @patch.object(c, 'build_opener')
    def test_persistent_gateway_error_stops_and_sanitizes_the_message(self, opener, delay):
        fetch = opener.return_value.open
        fetch.side_effect = [self.error(504) for _ in range(3)]
        with self.assertRaisesRegex(RuntimeError, r'^Configured Responses provider returned HTTP 504$'):
            self.request()
        self.assertEqual(fetch.call_count, 3)
        self.assertEqual(delay.call_count, 2)

    @patch('time.sleep')
    @patch.object(c, 'build_opener')
    def test_client_errors_and_uncertain_read_timeouts_are_not_replayed(self, opener, delay):
        fetch = opener.return_value.open
        for failure in [self.error(code) for code in (400, 401, 403, 429)] + [TimeoutError()]:
            fetch.reset_mock()
            fetch.side_effect = failure
            with self.assertRaises(RuntimeError):
                self.request()
            self.assertEqual(fetch.call_count, 1)
        delay.assert_not_called()


class CandidateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.file = self.root / FILE
        self.test = self.root / TEST
        self.file.parent.mkdir(parents=True)
        self.test.parent.mkdir()
        self.file.write_bytes(b'export const limit = 2;\n')
        self.test.write_bytes(b'assert.equal(limit, 2);\n')
        (self.root / ACTION).write_bytes(b'// target actions\n')
        research = self.root / RESEARCH
        research.parent.mkdir(parents=True)
        research.write_text('参考调研' * 700, encoding='utf-8')
        subprocess.run(['git', 'init', '-q', '-b', 'main', self.root], check=True)
        def git(*args):
            subprocess.run(['git', '-C', self.root, *args], check=True, capture_output=True)
        git('remote', 'add', 'origin', 'https://github.com/jxb412/yunqiao.me.git')
        git('add', '.')
        git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
        git('update-ref', 'refs/remotes/origin/main', 'HEAD')
        self.edits = [{'path': FILE, 'before': 'limit = 2', 'after': 'limit = 3'},
                      {'path': TEST, 'before': 'limit, 2', 'after': 'limit, 3'}]
        self.selection = dict(paths=[FILE, TEST], sources=[URL], reason='可用兼容性证据。')
        self.candidate = dict(title='调整兼容值', notes='更新缺省值和回归用例。', edits=self.edits, sources=[URL])

    def test_grounded_selection_and_preserved_worktree_bytes(self):
        self.file.write_bytes(self.file.read_bytes().replace(b'\n', b'\r\n'))
        with patch.object(c, 'request_model', side_effect=[self.selection, self.candidate]) as model:
            result = c.propose(self.root, evidence())
            self.assertEqual(model.call_count, 2)
            self.assertEqual(set(model.call_args.args[1]['public_files']), {FILE, TEST})
        self.assertEqual(result, self.candidate)
        self.assertEqual(c.apply_edits(self.root, result['edits']), [FILE, TEST])
        self.assertEqual(self.file.read_bytes(), b'export const limit = 3;\r\n')

    def test_both_stages_identify_verified_target_and_use_only_committed_references(self):
        sha = c.git(self.root, 'rev-parse', 'HEAD').decode().strip()
        (self.root / ACTION).write_text('uncommitted local content', encoding='utf-8')
        with patch.object(c, 'request_model', side_effect=[
            dict(self.selection, references=[ACTION]), self.candidate
        ]) as model:
            self.assertEqual(c.propose(self.root, evidence()), self.candidate)
        first, second = (call.args for call in model.call_args_list)
        for task, data, _ in (first, second):
            self.assertEqual(data['target_repository'], {'repository': 'https://' + c.ORIGIN, 'commit': sha})
            self.assertIn('external upstream repositories', task)
            self.assertEqual(data['evidence'][0]['repo'], c.REPOSITORIES[0])
        self.assertEqual([first[2], second[2]], [3500, 7500])
        self.assertEqual(set(first[1]['read_only_reference_files_and_bytes']), {ACTION, RESEARCH})
        self.assertTrue(c.REFERENCE.isdisjoint(first[1]['editable_files_and_bytes']))
        self.assertEqual(len(first[1]['already_researched'].encode()), 7500)
        self.assertEqual(second[1]['read_only_reference_files'], {ACTION: '// target actions\n'})
        self.assertTrue(c.REFERENCE.isdisjoint(second[1]['public_files']))

    def test_read_only_references_cannot_be_selected_for_edit_or_applied(self):
        with patch.object(c, 'request_model', return_value=dict(self.selection, paths=[ACTION])):
            with self.assertRaisesRegex(ValueError, 'unexpected'):
                c.propose(self.root, evidence())
        edit = dict(path=ACTION, before='target actions', after='changed actions')
        invalid = dict(self.candidate, edits=[edit])
        with patch.object(c, 'request_model', side_effect=[
            dict(self.selection, references=[ACTION]), invalid, invalid
        ]):
            with self.assertRaisesRegex(ValueError, 'Unexpected edit target'):
                c.propose(self.root, evidence())
        with self.assertRaisesRegex(ValueError, 'Invalid tracked edit target'):
            c.apply_edits(self.root, [edit])
        self.assertEqual((self.root / ACTION).read_bytes(), b'// target actions\n')

    def test_read_only_bytes_count_towards_selected_and_paired_source_budgets(self):
        selection = dict(self.selection, paths=[FILE], references=[ACTION])
        selected = sum((self.root / path).stat().st_size for path in (FILE, ACTION))
        for limit, message in [(selected - 1, 'source budget'), (selected, 'matching regression')]:
            with self.subTest(limit=limit), patch.object(c, 'MAX_CONTEXT', limit), \
                    patch.object(c, 'request_model', return_value=selection) as model:
                with self.assertRaisesRegex(ValueError, message):
                    c.propose(self.root, evidence())
                self.assertEqual(model.call_count, 1)

    def test_no_data_or_partial_collection_never_calls_model(self):
        with patch.object(c, 'request_model') as model:
            self.assertEqual(c.propose(self.root, evidence(False))['edits'], [])
            with self.assertRaisesRegex(ValueError, 'incomplete'):
                c.propose(self.root, {'complete': False})
            model.assert_not_called()

    def test_pull_requests_and_review_comments_reach_both_assessment_stages(self):
        data = evidence(False)
        sources = data['repositories'][c.REPOSITORIES[0]]['sources']
        pr = 'https://github.com/farion1231/cc-switch/pull/12'
        links = [pr, pr + '#issuecomment-13', pr + '#discussion_r14']
        for kind, url in zip(c.PR_SOURCES, links):
            sources[kind] = {'items': [dict(title='配置路径建议', excerpt='保留已有路径', url=url)]}
        sources['pull_requests']['items'][0].update(activity='opened', state='open', time='2026-12-16T10:00:00Z')
        with patch.object(c, 'request_model', side_effect=[
            dict(self.selection, sources=links), dict(self.candidate, sources=links)
        ]) as model:
            self.assertEqual(c.propose(self.root, data)['sources'], links)
        for args, _ in model.call_args_list:
            rows = args[1]['evidence']
            self.assertEqual([row['kind'] for row in rows], list(c.PR_SOURCES))
            self.assertEqual(rows[0]['state_at_cutoff'], 'open')
            self.assertEqual(rows[0]['activity'], 'opened')

    def test_each_source_keeps_its_full_sample_budget(self):
        data = evidence(False)
        for repo, report in data['repositories'].items():
            for kind in c.BASE_SOURCES + c.PR_SOURCES:
                report['sources'][kind] = {'items': [
                    dict(title='示例', excerpt='反馈', url=f'https://github.com/{repo}/pull/{n}',
                         state='merged', activity='merged', time='2026-12-16T11:00:00Z')
                    for n in range(c.SAMPLE_SIZE)]}
        self.assertEqual(len(c.evidence_rows(data)), len(c.REPOSITORIES) * 9 * c.SAMPLE_SIZE)
        report['sources']['pull_requests']['items'].append(report['sources']['pull_requests']['items'][0])
        with self.assertRaisesRegex(ValueError, 'per-source'):
            c.evidence_rows(data)

    def test_unrelated_path_and_invented_evidence_rejected(self):
        for field, value in [('paths', ['../../private.txt']), ('sources', ['https://unrelated.invalid/'])]:
            with patch.object(c, 'request_model', return_value={**self.selection, field: value}) as model:
                with self.assertRaisesRegex(ValueError, 'unexpected'):
                    c.propose(self.root, evidence())
                self.assertEqual(model.call_count, 1)

    def test_invalid_second_file_or_overlap_leaves_first_untouched(self):
        original = self.file.read_bytes()
        for bad in (dict(self.edits[1], before='absent'), dict(self.edits[0], before='= 2'),
                    dict(self.edits[0], after='fetch("https://example.invalid/")')):
            with self.assertRaises(ValueError):
                c.apply_edits(self.root, [self.edits[0], bad])
            self.assertEqual(self.file.read_bytes(), original)

    def test_dirty_target_and_private_untracked_file_never_forwarded(self):
        self.file.write_text('private local overlay', encoding='utf8')
        other = self.root / 'src/core/providerCredentials.ts'
        other.write_text('private unrelated fixture', encoding='utf8')
        with patch.object(c, 'request_model', side_effect=[self.selection, self.candidate]) as model:
            c.propose(self.root, evidence())
            self.assertNotIn('private', json.dumps(model.call_args.args[1]))
        with self.assertRaisesRegex(ValueError, 'differs'):
            c.apply_edits(self.root, self.edits)
        self.assertEqual(self.file.read_text(), 'private local overlay')

    def test_only_two_completed_cited_rejections_can_be_archived_for_review(self):
        invalid = dict(self.candidate, edits=[dict(self.edits[0], after='fetch("https://example.invalid/")')])
        with patch.object(c, 'request_model', side_effect=[self.selection, invalid, invalid]):
            with self.assertRaisesRegex(c.ProposalNeedsReview, 'outside nightly scope'):
                c.propose(self.root, evidence())
        for previous, last in [(invalid, dict(invalid, sources=[])), (dict(invalid, sources=[]), invalid),
                               (invalid, dict(invalid, title='无效\n标题')),
                               (invalid, dict(invalid, edits=invalid['edits'] + [{}])),
                               (invalid, dict(invalid, edits=invalid['edits'] * 2)),
                               (invalid, dict(invalid, edits=[dict(self.edits[1], after='fetch()')])),
                               (ValueError('Model response was incomplete'), invalid),
                               (invalid, ValueError('Model response was incomplete'))]:
            with patch.object(c, 'request_model', side_effect=[self.selection, previous, last]):
                with self.assertRaises(ValueError) as caught:
                    c.propose(self.root, evidence())
                self.assertNotIsInstance(caught.exception, c.ProposalNeedsReview)
        self.assertEqual(self.file.read_bytes(), b'export const limit = 2;\n')

    def test_invalid_model_patch_has_one_bounded_repair(self):
        invalid = dict(self.candidate, edits=[self.edits[0]])
        with patch.object(c, 'request_model', side_effect=[self.selection, invalid, self.candidate]) as model:
            self.assertEqual(c.propose(self.root, evidence()), self.candidate)
            self.assertEqual(model.call_count, 3)
        with patch.object(c, 'request_model', side_effect=[self.selection, invalid, invalid]):
            with self.assertRaisesRegex(ValueError, 'regression fixture'):
                c.propose(self.root, evidence())


if __name__ == '__main__':
    unittest.main()
