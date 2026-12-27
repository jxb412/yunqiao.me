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
        notes = (self.path / 'docs' / f'RELEASE-{new}.md').read_text(encoding='utf-8')
        self.assertIn('修复桌面应用连接。', notes)
        install = (self.path / 'INSTALLATION.md').read_text(encoding='utf-8')
        for anchor in ('macos-first-open', 'install-from-git'):
            self.assertIn(f'id="{anchor}"', install)
            self.assertIn(f'/blob/v{new}/INSTALLATION.md#{anchor}', notes)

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

    @staticmethod
    def response(status, body=b'', **headers):
        response = io.BytesIO(body)
        response.status = status
        response.headers = headers
        return response

    def test_range_download_resumes_after_short_response_and_interrupted_write(self):
        data = b'abcdefghij'
        artifact = dict(id=7, name='yunqiao-windows', expired=False, size_in_bytes=len(data),
                        digest='sha256:' + hashlib.sha256(data).hexdigest())
        requests = []
        fail = True

        def respond(request):
            self.assertFalse(request.has_header('Authorization'))
            bounds = request.get_header('Range').removeprefix('bytes=')
            start, end = map(int, bounds.split('-'))
            requests.append(start)
            body = data[start:end + 1]
            if start == 4 and fail:
                body = body[:-1]
            return self.response(206, body, **{'Content-Range': f'bytes {bounds}/{len(data)}'})

        with patch.object(release, 'ARTIFACT_CHUNK', 4), patch.object(release, 'ARTIFACT_WORKERS', 1), \
             patch.object(release, 'artifact_location', return_value='https://download.blob.core.windows.net/pkg'), \
             patch.object(release, 'artifact_request', side_effect=respond), patch.object(release.time, 'sleep'):
            with self.assertRaisesRegex(ValueError, 'range length mismatch'):
                release.checked_archive(self.path, artifact)
            self.assertEqual(requests, [0, 4, 4, 4])
            part, = self.path.glob('*.part')
            self.assertEqual(part.read_bytes(), data[:4])
            with part.open('ab') as stream:
                stream.write(b'X')
            fail = False
            file = release.checked_archive(self.path, artifact)
            self.assertEqual(file.read_bytes(), data)
            self.assertEqual(requests, [0, 4, 4, 4, 4, 8])
            self.assertFalse(part.exists())

    def test_range_rejects_wrong_offsets_oversize_body_and_storage_redirect(self):
        for response in [self.response(206, b'abc', **{'Content-Range': 'bytes 1-3/4'}),
                         self.response(206, b'abcd', **{'Content-Range': 'bytes 0-2/3'}),
                         self.response(302, Location='https://elsewhere.example/private')]:
            with self.subTest(status=response.status), patch.object(release, 'artifact_request', return_value=response), \
                 self.assertRaisesRegex(ValueError, 'artifact range|range length'):
                release.artifact_range('https://example.blob.core.windows.net/pkg', 0, 3, float('inf'))

    def test_transfer_deadline_expires_before_another_request(self):
        with patch.object(release, 'artifact_request') as send, self.assertRaises(TimeoutError):
            release.artifact_range('https://example.blob.core.windows.net/pkg', 0, 3, 0)
        send.assert_not_called()

    def test_complete_range_checksum_mismatch_is_discarded_and_retried(self):
        data = b'correct'
        artifact = dict(id=7, name='yunqiao-windows', expired=False, size_in_bytes=len(data),
                        digest='sha256:' + hashlib.sha256(data).hexdigest())
        with patch.object(release, 'artifact_location', return_value='https://example.blob.core.windows.net/pkg'), \
             patch.object(release, 'artifact_range', return_value=b'corrupt') as fetch, patch.object(release.time, 'sleep'):
            with self.assertRaisesRegex(ValueError, 'archive failed verification'):
                release.checked_archive(self.path, artifact)
            self.assertEqual(fetch.call_count, 3)
            self.assertEqual(list(self.path.iterdir()), [])

    def test_storage_redirect_keeps_auth_at_github_and_unsupported_ranges_use_cli(self):
        data = b'package'
        location = 'https://ci.blob.core.windows.net/pkg?sig=private'
        artifact = dict(id=7, name='yunqiao-windows', expired=False, size_in_bytes=len(data),
                        digest='sha256:' + hashlib.sha256(data).hexdigest())
        endpoint = release.API + '/actions/artifacts/7/zip'

        def gh(*args, **kwargs):
            if args == ('auth', 'token', '--hostname', 'github.com'):
                return b'example-token'
            self.assertEqual(args, ('api', endpoint))
            kwargs['output'].write(data)

        with patch.object(release, 'gh', side_effect=gh), patch.object(release, 'artifact_request', side_effect=[
                self.response(302, Location=location), self.response(200)]) as send:
            self.assertEqual(release.checked_archive(self.path, artifact).read_bytes(), data)
        first, second = [call.args[0] for call in send.call_args_list]
        self.assertTrue(first.full_url.startswith('https://api.github.com/' + endpoint + '?'))
        self.assertEqual(first.get_header('Authorization'), 'Bearer example-token')
        self.assertNotIn('Authorization', first.headers)
        self.assertEqual(second.full_url, location)
        self.assertFalse(second.has_header('Authorization'))
        self.assertEqual(second.get_header('Range'), 'bytes=0-6')
        self.assertEqual(list(self.path.glob('*.part')), [])

    def test_untrusted_storage_location_is_rejected_before_second_request(self):
        for location in ['http://ci.blob.core.windows.net/pkg', 'https://ci.blob.core.windows.net.evil.example/pkg',
                         'https://user@ci.blob.core.windows.net/pkg', 'https://ci.blob.core.windows.net:444/pkg']:
            with self.subTest(location=location), patch.object(release, 'gh', return_value=b'token'), \
                 patch.object(release, 'artifact_request', return_value=self.response(302, Location=location)) as send, \
                 self.assertRaisesRegex(ValueError, '^Unexpected artifact storage URL$'):
                release.artifact_location(release.API + '/actions/artifacts/7/zip')
            send.assert_called_once()

    def test_http_opener_does_not_follow_storage_redirects_or_forward_credentials(self):
        endpoint = release.API + '/actions/artifacts/7/zip'
        storage = 'https://build.blob.core.windows.net/pkg?sig=private'
        replies = [self.response(302, Location=storage), self.response(302, Location='https://other.example/pkg')]
        with patch.object(release, 'gh', return_value=b'example-token'), \
             patch.object(release.urllib.request.HTTPSHandler, 'https_open', side_effect=replies) as transport:
            location = release.artifact_location(endpoint)
            with self.assertRaisesRegex(ValueError, '^Unexpected artifact range$'):
                release.artifact_range(location, 0, 3, float('inf'))
        api_request, storage_request = [call.args[0] for call in transport.call_args_list]
        self.assertEqual(api_request.unredirected_hdrs['Authorization'], 'Bearer example-token')
        self.assertEqual(storage_request.full_url, storage)
        self.assertFalse(storage_request.has_header('Authorization'))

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

    def test_public_rate_limit_still_requires_visible_page_and_identical_assets(self):
        from urllib.error import HTTPError
        record = {'file': 'package', 'bytes': 4, 'sha256': 'b' * 64}
        asset = {'name': 'package', 'state': 'uploaded', 'size': 4, 'digest': 'sha256:' + record['sha256']}
        metadata = dict(draft=False, prerelease=False, tag_name='v' + VERSION, assets=[asset])
        public_url = release.GITHUB + '/releases/tag/v' + VERSION
        page = MagicMock()
        page.__enter__.return_value.status = 200
        page.__enter__.return_value.geturl.return_value = public_url
        def quota(code=403, remaining='0'):
            return HTTPError('https://api.github.com/', code, 'error', {'X-RateLimit-Remaining': remaining}, None)
        with patch.object(release, 'public_bytes', side_effect=quota()) as read, \
             patch.object(release.urllib.request, 'urlopen', return_value=page) as visible, \
             patch.object(release, 'api', return_value=metadata) as api, \
             patch.object(release, 'tag_commit', return_value=SHA) as tag:
            release.public_github(SHA, VERSION, [record])
            api.assert_called_once_with('releases/tags/v' + VERSION)
            self.assertFalse(visible.call_args.args[0].has_header('Authorization'))
            for delta in [dict(draft=True), dict(prerelease=True), dict(assets=[]),
                          dict(assets=[dict(asset, size=1)]), dict(tag_name='v2.0.0')]:
                api.return_value = dict(metadata, **delta)
                with self.assertRaises(ValueError):
                    release.public_github(SHA, VERSION, [record])
            api.return_value = metadata
            tag.return_value = 'c' * 40
            with self.assertRaisesRegex(ValueError, 'tag changed'):
                release.public_github(SHA, VERSION, [record])
            api.reset_mock()
            page.__enter__.return_value.geturl.return_value = release.GITHUB + '/login'
            with self.assertRaisesRegex(ValueError, 'page unavailable'):
                release.public_github(SHA, VERSION, [record])
            for error in [quota(403, '3'), quota(404), quota(503), HTTPError('https://api.github.com/', 403, '', None, None)]:
                read.side_effect = error
                with self.assertRaises(HTTPError):
                    release.public_github(SHA, VERSION, [record])
            api.assert_not_called()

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
