"""Offline regression checks for nightly release preparation, verification and recovery."""
from contextlib import redirect_stdout
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import MagicMock, patch
import zipfile

import nightly_release as release


ROOT = Path(__file__).resolve().parents[1]
SHA = 'a' * 40
VERSION = '1.2.3'


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)

    def test_prepare_preserves_release_history_and_utf8(self):
        for name in ['package.json', 'README.md', 'INSTALLATION.md']:
            shutil.copy(ROOT / name, self.path / name)
        current = json.loads((self.path / 'package.json').read_bytes())['version']
        history = (self.path / 'README.md').read_text(encoding='utf-8')
        old_links = set(re.findall(r'\[[\d.]+\]\(docs/RELEASE-[\d.]+\.md\)', history))
        (self.path / 'docs').mkdir()
        notes = self.path / 'notes.txt'
        notes.write_text('修复桌面应用连接。', encoding='utf-8')
        with redirect_stdout(io.StringIO()):
            release.prepare(self.path, notes)
        new = json.loads((self.path / 'package.json').read_bytes())['version']
        self.assertNotEqual(new, current)
        readme = (self.path / 'README.md').read_text(encoding='utf-8')
        self.assertTrue(all(link in readme for link in old_links))
        self.assertIn('/tag/v' + new, readme)
        self.assertIn(f'[下载 {new}]', readme)
        self.assertNotIn('/tag/v' + current, (self.path / 'INSTALLATION.md').read_text(encoding='utf-8'))
        self.assertIn('修复桌面应用连接。', (self.path / 'docs' / f'RELEASE-{new}.md').read_text(encoding='utf-8'))

    def artifacts(self, tamper=False):
        artifacts, windows = [], {}
        for i, (name, (_, plat, suffixes)) in enumerate(release.PLATFORMS.items()):
            files = {f'YunQiaoAI-{VERSION}-{s}': s.encode() for s in suffixes}
            checks = ''.join(f'{hashlib.sha256(b).hexdigest()}  ./{n}\n' for n, b in files.items())
            path = self.path / (name + '.zip')
            with zipfile.ZipFile(path, 'w') as z:
                for n, b in files.items():
                    z.writestr(n, b + b'x' if tamper and i == 0 else b)
                z.writestr('SHA256SUMS-' + plat + '.txt', checks)
            artifacts.append({'id': i, 'name': name, 'expired': False, 'size_in_bytes': path.stat().st_size,
                              'digest': 'sha256:' + release.sha256(path), 'created_at': '02',
                              'workflow_run': {'id': 7, 'head_sha': SHA, 'head_branch': 'main'}})
            windows[name] = ('01', '03')
        return artifacts, windows

    def test_collect_reuse_and_validate_for_existing_publish_helpers(self):
        artifacts, windows = self.artifacts()
        with patch.object(release, 'api', return_value={'artifacts': artifacts}):
            payload = release.collect(self.path, 7, windows, SHA, VERSION)
        with patch.object(release, 'api', side_effect=AssertionError('Unexpected API request')):
            self.assertEqual(payload, release.collect(self.path, 7, windows, SHA, VERSION))
        package = self.path / 'package.json'
        package.write_text(json.dumps({'version': VERSION}))
        version, records = release.mirror.prepare_files(payload, package)
        self.assertEqual(version, VERSION)
        self.assertEqual(len(records), 10)
        update, _ = release.update.prepare_release(payload, 'notes', package)
        self.assertEqual(set(update['files']), set(release.update.TARGETS))

    def test_collect_rejects_mismatched_platform_checksum(self):
        artifacts, windows = self.artifacts(tamper=True)
        with patch.object(release, 'api', return_value={'artifacts': artifacts}):
            with self.assertRaisesRegex(ValueError, 'checksum mismatch'):
                release.collect(self.path, 7, windows, SHA, VERSION)

    def test_collect_rejects_unrelated_build(self):
        artifacts, windows = self.artifacts()
        artifacts[0]['workflow_run']['head_sha'] = 'b' * 40
        with patch.object(release, 'api', return_value={'artifacts': artifacts}):
            with self.assertRaisesRegex(ValueError, 'provenance mismatch'):
                release.collect(self.path, 7, windows, SHA, VERSION)

    def build_run(self, attempt=1, conclusion='failure'):
        return dict(id=7, run_attempt=attempt, head_branch='main', event='push', head_sha=SHA,
                    path=release.WORKFLOW, head_repository={'full_name': release.REPO},
                    status='completed', conclusion=conclusion)

    def test_exact_failed_push_reruns_once_and_reuses_other_successful_jobs(self):
        failed = self.build_run()
        jobs = [dict(name=job, run_attempt=1, status='completed',
                     conclusion='failure' if job == 'Windows' else 'success',
                     started_at='01', completed_at='02') for job, _, _ in release.PLATFORMS.values()]
        jobs.append(dict(name='Windows', run_attempt=2, status='completed', conclusion='success',
                         started_at='03', completed_at='04'))
        progress = {}
        calls = [{'workflow_runs': [failed]}, failed, self.build_run(2, 'success'), {'jobs': jobs}]
        with patch.object(release, 'api', side_effect=calls), patch.object(release, 'gh') as gh, \
             patch.object(release.time, 'sleep'):
            run, windows = release.wait_build(SHA, self.path, 120, progress)
        self.assertEqual(run, 7)
        self.assertEqual(progress['attempt'], 2)
        self.assertEqual(windows['yunqiao-windows'], ('03', '04'))
        self.assertEqual(windows['yunqiao-macos-arm64'], ('01', '02'))
        gh.assert_called_once_with('api', '--method', 'POST', release.API + '/actions/runs/7/rerun-failed-jobs')

    def test_persistently_failed_build_is_held_for_review_without_another_rerun(self):
        failed = self.build_run(2)
        with patch.object(release, 'api', return_value={'workflow_runs': [failed]}), patch.object(release, 'gh') as gh:
            with self.assertRaises(release.BuildNeedsReview) as raised:
                release.wait_build(SHA, self.path, 0, {})
        gh.assert_not_called()
        outcome = release.publication_failure(raised.exception, {'stage': 'main_build'})
        self.assertEqual(outcome, dict(status='needs_review', reason='main_build_unsuccessful', build=7,
                                       attempt=2, stage='main_build', url=release.GITHUB + '/actions/runs/7'))

    def test_interrupted_rerun_request_preserves_deduplication_after_restart(self):
        failed = self.build_run()
        with patch.object(release.time, 'time', return_value=100), patch.object(release, 'gh', side_effect=TimeoutError):
            with self.assertRaises(TimeoutError):
                release.retry_failed_build(self.path, failed)
        with patch.object(release.time, 'time', return_value=500), patch.object(release, 'api', return_value=failed), \
             patch.object(release, 'gh') as gh:
            with self.assertRaises(release.BuildNeedsReview) as raised:
                release.wait_build(SHA, self.path, 0, {})
        self.assertEqual(raised.exception.reason, 'main_build_rerun_unconfirmed')
        gh.assert_not_called()

    def test_unrelated_workflow_is_never_rerun_and_raw_errors_are_not_reported(self):
        other = dict(self.build_run(), head_branch='feature')
        with patch.object(release, 'api', return_value={'workflow_runs': [other]}), patch.object(release, 'gh') as gh:
            with self.assertRaisesRegex(ValueError, 'provenance mismatch'):
                release.wait_build(SHA, self.path, 0, {})
        gh.assert_not_called()
        report = release.publication_failure(OSError('private remote setting'), {'stage': 'official_mirror_upload'})
        self.assertEqual(report, dict(status='failed', stage='official_mirror_upload', reason='connection_or_io_error'))
        report = release.publication_failure(RuntimeError('gh api failed (exit 1, HTTP 403)'), {'stage': 'main_build'})
        self.assertEqual(report['http_status'], 403)

    def test_draft_recovery_only_deletes_empty_starter(self):
        record = {'file': 'package', 'sha256': 'b' * 64, 'bytes': 4}
        asset = {'id': 77, 'name': 'package', 'state': 'starter', 'size': 0}
        draft = {'id': 22, 'tag_name': 'v' + VERSION, 'prerelease': False, 'draft': True, 'assets': [asset],
                 'body': f'<!-- yunqiao-nightly-release {SHA} -->', 'target_commitish': SHA}
        ready = {**asset, 'state': 'uploaded', 'size': 4, 'digest': 'sha256:' + record['sha256']}
        with patch.object(release, 'tag_commit', return_value=SHA), patch.object(release, 'find_release', return_value=draft), \
             patch.object(release, 'api', side_effect=[{**draft, 'assets': []}, {**draft, 'assets': [ready]}]), \
             patch.object(release, 'gh') as gh:
            release.stage_github(self.path, self.path, 'note', [record], SHA, VERSION, MagicMock())
            self.assertEqual(gh.call_args_list[0].args[-1], release.API + '/releases/assets/77')
            self.assertEqual(gh.call_args_list[1].args[:2], ('release', 'upload'))
        for details in [{'draft': False}, {'body': 'unrelated'},
                        {'assets': [{**ready, 'digest': 'sha256:' + 'c' * 64}]}]:
            with self.subTest(details=details), patch.object(release, 'tag_commit', return_value=SHA), \
                 patch.object(release, 'find_release', return_value={**draft, **details}), patch.object(release, 'gh') as gh:
                with self.assertRaises(ValueError):
                    release.stage_github(self.path, self.path, 'note', [record], SHA, VERSION, MagicMock())
                gh.assert_not_called()

    def test_downgrade_skips_mutation(self):
        with patch.object(release, 'newer_public_version', return_value='2.0.0'), patch.object(release, 'gh') as gh:
            result = release.publish(SHA, VERSION, self.path, 0)
            self.assertEqual(result['status'], 'superseded')
            gh.assert_not_called()

    def test_official_version_collision_before_upload(self):
        manifest = {'version': VERSION, 'commit': 'b' * 40}
        with patch.object(release, 'existing_manifest', return_value=manifest), patch.object(release.mirror, 'upload_files') as upload:
            with self.assertRaisesRegex(ValueError, 'different build'):
                release.mirror_release(MagicMock(), '/site', self.path, [], SHA, VERSION, MagicMock())
            upload.assert_not_called()

    def lock_client(self, replies):
        client = MagicMock()
        stdin, stdout, stderr = MagicMock(), MagicMock(), MagicMock()
        stdout.channel.closed = False
        stdout.readline.side_effect = replies
        client.exec_command.return_value = (stdin, stdout, stderr)
        return client, stdout.channel

    def test_official_lock_heartbeats_during_idle_and_acknowledges_unlock(self):
        heartbeat = threading.Event()
        replies = iter(['locked\n', 'held\n'])
        client, channel = self.lock_client(None)
        def reply():
            if channel.sendall.call_args and channel.sendall.call_args.args[0] == b'X':
                return 'released\n'
            value = next(replies, 'held\n')
            if value == 'held\n':
                heartbeat.set()
            return value
        client.exec_command.return_value[1].readline.side_effect = reply
        with patch.object(release, 'LOCK_HEARTBEAT', 0.01), release.official_lock(client, '/site'):
            self.assertTrue(heartbeat.wait(2))
        self.assertEqual(channel.sendall.call_args.args, (b'X',))
        channel.shutdown_write.assert_called_once()
        channel.close.assert_called_once()
        client.close.assert_not_called()

    def test_remote_lock_contention_or_channel_loss_stops_publication(self):
        client, channel = self.lock_client(['busy\n'])
        with self.assertRaises(release.PublicationLockBusy), release.official_lock(client, '/site'):
            self.fail('Concurrent publisher entered the critical section')
        channel.sendall.assert_not_called()
        client, channel = self.lock_client(['locked\n', TimeoutError('unavailable')])
        with self.assertRaises(release.PublicationLockLost), release.official_lock(client, '/site') as confirm:
            confirm()
            self.fail('Publisher continued after losing the remote lock')
        client.close.assert_called_once()
        self.assertEqual(channel.sendall.call_count, 1)

    def test_github_upload_must_hold_current_lease(self):
        draft = dict(id=22, tag_name='v' + VERSION, prerelease=False, draft=True, assets=[],
                     target_commitish=SHA, body=f'<!-- yunqiao-nightly-release {SHA} -->')
        with patch.object(release, 'find_release', return_value=draft), patch.object(release, 'tag_commit', return_value=SHA), \
             patch.object(release, 'gh') as gh:
            with self.assertRaises(release.PublicationLockLost):
                release.stage_github(self.path, self.path, 'note', [{'file': 'package'}], SHA, VERSION,
                                     MagicMock(side_effect=release.PublicationLockLost))
        gh.assert_not_called()

    @unittest.skipIf(os.name != 'posix', 'The official SSH host uses a POSIX directory flock')
    def test_server_releases_kernel_lock_on_disconnect_timeout_and_explicit_release(self):
        import fcntl
        fd = os.open(self.path, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        for mode in ('eof', 'idle', 'release'):
            with self.subTest(mode=mode):
                p = subprocess.Popen([sys.executable, '-u', '-c', release.LOCK_SERVER, str(self.path), '0.5'],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
                try:
                    self.assertEqual(p.stdout.readline().strip(), 'locked')
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    p.stdin.write('P')
                    p.stdin.flush()
                    self.assertEqual(p.stdout.readline().strip(), 'held')
                    if mode == 'eof':
                        p.stdin.close()
                    if mode == 'release':
                        p.stdin.write('X')
                        p.stdin.flush()
                    self.assertEqual(p.wait(timeout=3), 0)
                    self.assertEqual(p.stdout.read().strip(), 'released')
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    fcntl.flock(fd, fcntl.LOCK_UN)
                finally:
                    if p.poll() is None:
                        p.kill()
                        p.wait()
                    p.stdin.close()
                    p.stdout.close()

    def test_new_mirror_package_never_replaces_concurrent_upload(self):
        client = MagicMock()
        sftp = client.open_sftp.return_value.__enter__.return_value
        sftp.rename.side_effect = FileExistsError('Concurrent publisher created package')
        record = {'file': 'package', 'bytes': 2, 'sha256': 'a' * 64}
        with patch.object(release.mirror, 'remote_record', side_effect=[None, record, None]), \
             patch.object(release.mirror, 'execute'), redirect_stdout(io.StringIO()):
            with self.assertRaises(FileExistsError):
                release.mirror.upload_files(client, self.path, [record], '/site')
        sftp.posix_rename.assert_not_called()


if __name__ == '__main__':
    unittest.main()
