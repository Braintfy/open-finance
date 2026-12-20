# PURPOSE: Exercise KB routing, hook privacy and validation without editing the project's generated files.
"""Run with python -B -X utf8 -m unittest discover -s tools -p test_kb.py."""
import datetime as dt
import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

if __package__:
    from . import kb, run_tests
else:
    import kb
    import run_tests


class RoutingTests(unittest.TestCase):
    """Read-only integration checks on real source paths. No seller or database calls."""

    def cli(self, *args, event=None, module=False, expected=0, stdin=''):
        program = ['-m', 'tools.kb'] if module else ['tools/kb.py']
        data = json.dumps(event) if event is not None else stdin
        result = subprocess.run([sys.executable, '-B', '-X', 'utf8', *program, *args],
                                input=data, cwd=kb.ROOT, text=True, encoding='utf8',
                                capture_output=True, timeout=15)
        self.assertEqual(result.returncode, expected, result.stderr)
        self.assertEqual(result.stderr, '')
        return result.stdout

    def test_private_page_query_does_not_echo_fragment_or_query(self):
        out = self.cli('where', '/app/marketplaces/transfer/?hidden=value#detail')
        self.assertIn('Source src/app/app/marketplaces/transfer/page.tsx', out)
        for ref in ('kb/areas/catalog.md', 'kb/runbooks/transfer.md', 'marketplaces.mdc',
                    'transfer-planner'):
            self.assertIn(ref, out)
        self.assertNotIn('hidden', out)
        self.assertNotIn('detail', out)

    def test_dynamic_pages_and_nested_api_params(self):
        for route, target in [
            ('/app/boards/example-board', 'src/app/app/boards/[boardId]/page.tsx'),
            ('/api/marketplaces/accounts/example-store/jobs/example-job?no=echo',
             'src/app/api/marketplaces/accounts/[id]/jobs/[jobId]/route.ts'),
            ('/api/marketplaces/accounts/[id]/sync', 'src/app/api/marketplaces/accounts/[id]/sync/route.ts'),
        ]:
            with self.subTest(route=route):
                out = self.cli('where', route)
                self.assertIn('Source ' + target, out)
                self.assertNotIn('example-', out)

    def test_windows_absolute_paths_overlap_and_tests(self):
        suffix = r'src\lib\workspaces\scope.ts'
        root = kb.ROOT.as_posix().replace('/', '\\')
        absolute = root.swapcase() + '\\' + suffix
        out = self.cli('where', absolute)
        self.assertEqual(out, self.cli('where', '.\\' + suffix))
        for ref in ('kb/areas/storage.md', 'kb/areas/hub.md', 'kb/runbooks/db.md',
                    'kb/runbooks/page.md', 'drizzle.mdc', 'blocks.mdc'):
            self.assertIn(ref, out)
        tests = self.cli('tests', absolute, module=True)
        self.assertEqual(tests, out.splitlines(keepends=True)[-1])
        self.assertEqual(tests.count('workspace-templates'), 1)
        self.assertNotIn('Rules', tests)

    def test_tags_offline_inventory_and_direct_scripts(self):
        self.assertIn('kb/runbooks/transfer.md', self.cli('where', 'ДЕКЛАРАЦИЯ'))
        self.assertIn('transfer-planner', self.cli('tests', 'transfer'))
        self.assertEqual(self.cli('tests', 'scripts/test-transfer-wb.ts').strip(),
                         'python -X utf8 tools/run_tests.py transfer-wb')
        for name in run_tests.MANUAL:
            self.assertNotIn('tools/run_tests.py', self.cli('tests', f'scripts/test-{name}.ts'))

    def test_onboarding_aliases_route_to_procedures_and_tests(self):
        for term, guide, suite in [('Ozon → WB', 'transfer', 'transfer-planner'),
                                   ('ozon->wb', 'transfer', 'transfer-draft'),
                                   ('fieldsForBlock', 'block', 'source-binding')]:
            with self.subTest(term=term):
                out = self.cli('where', term)
                self.assertIn(f'kb/runbooks/{guide}.md', out)
                self.assertIn(suite, out)

    def test_python_suggestions_alongside_existing_suites(self):
        for query, scripts, suite in [
            ('удержания Озона', ['test_mac_sync'], 'ozon-finance-reports'),
            ('сверка удержаний', ['test_mac_sync'], 'analytics-overview'),
            ('Mac', ['test_mac_status', 'test_mac_sync'], 'ozon-sync-diff'),
            ('deploy/macos/status.sh', ['test_mac_status', 'test_mac_sync'], 'transfer-credentials'),
            ('release', ['test_mac_status', 'test_mac_sync'], 'ozon-sync-diff'),
            ('src/lib/ozon-export/zip.ts', ['test_export_zip'], 'ozon-export-csv'),
            ('выгрузка отзывов', ['test_export_zip'], 'ozon-export-reviews'),
            ('Отзывы с фото', ['test_export_zip'], 'ozon-export-media'),
            ('все карточки', ['test_export_zip'], 'ozon-export-products'),
            ('harness', ['test_kb', 'test_staged', 'test_run_tests'], None),
            ('tools/test_kb.py', ['test_kb'], None),
        ]:
            with self.subTest(query=query):
                out = self.cli('tests', query)
                self.assertTrue(self.cli('where', query).endswith(out))
                self.assertNotIn('No automatic test', out)
                if suite:
                    self.assertIn(suite, out)
                self.assertEqual([line for line in out.splitlines() if line.startswith('python -B')],
                                 [f'python -B -X utf8 tools/{s}.py' for s in scripts])
                for script in scripts:
                    self.assertTrue((kb.ROOT / 'tools' / f'{script}.py').is_file())

    def test_python_suggestions_never_copy_untrusted_arguments(self):
        for query in ['tools/test_unknown.py', 'tools/test_kb.py && private.py',
                      'tools/test_kb.py --private.py']:
            with self.subTest(query=query):
                out = self.cli('where', query)
                self.assertNotIn('python -', out)
                self.assertNotIn('private', out)
        out = self.cli('where', 'deploy/macos/status.sh; private')
        self.assertNotIn('private', out)
        self.assertIn('python -B -X utf8 tools/test_mac_status.py', out)

    def test_hook_stdin_emits_only_distinct_static_pointers(self):
        event = {'session_id': 'private-session', 'tool_input': {
            'file_path': r'src\lib\workspaces\private-module.ts', 'content': 'private-content'}}
        out = self.cli('hook', event=event)
        self.assertNotIn('private-', out)
        body = json.loads(out)['hookSpecificOutput']
        self.assertEqual(body['hookEventName'], 'PreToolUse')
        self.assertEqual(set(body), {'hookEventName', 'additionalContext'})
        for ref in ('kb/runbooks/db.md', 'kb/runbooks/page.md', 'blocks.mdc', 'drizzle.mdc'):
            self.assertEqual(body['additionalContext'].count(ref), 1)

    def test_hook_ignores_invalid_payloads_and_unknown_files(self):
        self.assertEqual(self.cli('hook', stdin='{"session_id":"private"'), '')
        for payload in ([], {'tool_input': 'invalid'}, {'tool_input': {'file_path': 45}},
                        {'tool_input': {'file_path': 'unknown/file.ignore'}}):
            with self.subTest(payload=payload):
                self.assertEqual(self.cli('hook', event=payload), '')

    def test_untrusted_paths_have_no_match_and_no_hint(self):
        cards = kb.load_cards()
        for path in ('src/lib/workspaces/../outside.ts', 'src/lib/workspaces/..\\outside.ts',
                     'src/lib/workspaces/%2e%2e/outside.ts', 'src/lib/workspaces/x\0.ts',
                     'src/lib/workspaces/x\n.ts', 'src/lib/workspaces/x\x1b.ts',
                     r'\\external\share\src\lib\workspaces\a.ts', r'Q:\other\src\lib\workspaces\a.ts',
                     'src/lib/workspaces/component.ts:stream', '/api/../private'):
            with self.subTest(path=path):
                self.assertEqual(kb.lookup(cards, path), ('', []))
                self.assertEqual(kb.hint({'tool_input': {'file_path': path}}), {})
        self.assertNotIn('private', self.cli('where', '../private', expected=1))
        self.assertEqual(self.cli('hook', event={'tool_input': {'file_path': 'src/lib/ai/../x'}}), '')

    def test_glob_segments_and_literal_brackets(self):
        self.assertTrue(kb.glob('src/[id]/route.ts', 'src/[id]/*.ts'))
        self.assertFalse(kb.glob('src/i/route.ts', 'src/[id]/*.ts'))
        self.assertFalse(kb.glob('src/dir/child/file.ts', 'src/dir/*.ts'))
        self.assertTrue(kb.glob('src/dir/child/file.ts', 'src/dir/**'))


class ValidationTests(unittest.TestCase):
    """Every file mutation is confined to one tiny disposable fixture."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=kb.ROOT, prefix='.kb-check-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / 'fixture'
        settings = ((kb, 'ROOT', self.root), (kb, 'KB', self.root / 'kb'),
                    (run_tests, 'ROOT', self.root), (run_tests, 'OFFLINE', ('sample',)),
                    (run_tests, 'MANUAL', ()))
        for module, name, value in settings:
            mocked = patch.object(module, name, value)
            mocked.start()
            self.addCleanup(mocked.stop)
        self.write('AGENTS.md', '# Entry')
        self.write('CLAUDE.md', '@AGENTS.md')
        self.write('docs/source.md', 'Reference')
        self.write('scripts/test-sample.ts', '// fixture')
        self.write('src/tile.ts', '// fixture')
        self.write('drizzle/0000_initial.sql', '-- fixture')
        self.write('drizzle/meta/_journal.json',
                   '{"entries":[{"idx":0,"tag":"0000_initial","when":10}]}')
        self.write('kb/docs-status.json', '{"docs/source.md":["live","tile"]}')
        self.write('kb/receipts/one.json', json.dumps({
            'date': '2026-01-01', 'release': '1', 'summary': 'Sample',
            'checks': 'Unit', 'rollback': 'Restore'}))
        self.card = self.write('kb/areas/tile.md', '\n'.join([
            '---', 'id: tile', 'title: Tile', 'read_when: Edit a tile',
            'owns: ["src/*.ts","scripts/*.ts","drizzle/*.sql"]',
            'sources: ["src/tile.ts"]', 'guides: ["add"]', 'tests: ["sam*"]',
            'updated: ' + dt.date.today().isoformat(), '---', '[Guide](../runbooks/add.md#start)']))
        self.guide = self.write('kb/runbooks/add.md', '\n'.join([
            '---', 'id: add', 'title: Add', 'read_when: New tile', 'owns: []',
            'sources: ["docs/source.md"]', 'updated: ' + dt.date.today().isoformat(), '---',
            '[Source](../../docs/source.md)']))
        for cmd in ('index', 'docs-index', 'changelog'):
            self.invoke(cmd)

    def write(self, filename, content):
        path = self.root / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding='utf8', newline='\n')
        return path

    def invoke(self, *args, status=0):
        with redirect_stdout(io.StringIO()) as out, redirect_stderr(io.StringIO()) as err:
            code = kb.main(list(args))
        self.assertEqual(code, status, out.getvalue() + err.getvalue())
        return err.getvalue() if status else out.getvalue()

    def test_all_indexes_are_reproducible_and_checked(self):
        self.assertIn('OK 2 cards', self.invoke('check'))
        self.assertIn('kb/runbooks/add.md', self.invoke('where', 'src/tile.ts'))
        self.assertIn('tools/run_tests.py sample', self.invoke('tests', 'src/tile.ts'))
        for index, action in [('INDEX.md', 'index'), ('docs.md', 'docs-index'),
                              ('changelog.md', 'changelog')]:
            dest = self.root / 'kb' / index
            original = dest.read_bytes()
            self.write('kb/' + index, 'stale')
            self.assertIn('Regenerate kb/' + index, self.invoke('check', status=1))
            self.invoke(action)
            self.assertEqual(dest.read_bytes(), original)

    def test_dead_sources_links_guides_and_tests_are_reported(self):
        source = self.card.read_text(encoding='utf8')
        self.write('kb/areas/tile.md', source.replace('src/tile.ts', 'src/gone.ts')
                   .replace('["add"]', '["missing"]')
                   .replace('["sam*"]', '["unknown-test"]') +
                   '\n[Missing](gone.md)\n[Outside](../../../AGENTS.md)')
        errors = self.invoke('check', status=1)
        for reason in ('missing or external source', 'unknown guide', 'unmatched offline test',
                       'broken link gone.md', 'broken link ../../../AGENTS.md'):
            self.assertIn(reason, errors)

    def test_coverage_classification_and_journal_drift(self):
        self.write('src/nested/unowned.css', '/* sample */')
        self.write('docs/unclassified.md', 'New reference')
        self.write('drizzle/0001_add.sql', '-- fixture')
        errors = self.invoke('check', status=1)
        for reason in ('Unowned: src/nested/unowned.css', 'Missing doc or classification',
                       'migration files and journal disagree'):
            self.assertIn(reason, errors)
        self.write('drizzle/meta/_journal.json',
                   '{"entries":[{"idx":0,"tag":"0000_initial","when":10},'
                   '{"idx":1,"tag":"0001_add","when":10}]}')
        self.assertEqual(list(kb.check_journal()), ['Drizzle journal ordering at entry 1'])

    def test_dead_owner_and_invalid_document_status(self):
        original = self.card.read_text(encoding='utf8')
        self.write('kb/areas/tile.md', original.replace('["src/*.ts"',
                   '["src/retired/**","src/gone.ts","src/*.ts"'))
        self.write('kb/docs-status.json', '{"docs/source.md":["retired","tile"]}')
        errors = self.invoke('check', status=1)
        for reason in ('unmatched ownership src/retired/**', 'unmatched ownership src/gone.ts',
                       'Invalid classification docs/source.md'):
            self.assertIn(reason, errors)

    def test_block_external_paths_before_disk_access(self):
        cards = kb.load_cards()
        paths = ['../outside.md', r'\\outside\share\file.md', r'Q:\other\file.md', '/outside']
        card = dict(cards['tile'], owns=[], sources=paths)
        # Even a metadata lookup on a Windows UNC path could make a network request.
        with patch.object(Path, 'is_file', side_effect=AssertionError('external stat')), \
                patch.object(Path, 'resolve', side_effect=AssertionError('external lookup')):
            errors = list(kb.check_card(card, cards, run_tests.OFFLINE, dt.date.today()))
            self.assertEqual(len(errors), len(paths))
            for path in paths:
                self.assertTrue(list(kb.check_links('AGENTS.md', f'[Unsafe]({path})')))

    def test_budgets_use_utf8_bytes_and_sensitive_values_are_redacted(self):
        self.write('AGENTS.md', 'ы' * 2048)
        self.assertIn('OK', self.invoke('check'))
        marker = 'sk-' + 'a' * 25
        self.write('CLAUDE.md', marker + '\x00' + 'x' * 1024)
        self.write('kb/INDEX.md', 'x' * 3073)
        self.write('AGENTS.md', 'ы' * 2049)
        for path in (self.card, self.guide):
            self.write(path.relative_to(self.root), path.read_text(encoding='utf8') + '\n' + 'ы' * 4097)
        errors = self.invoke('check', status=1)
        for reason in ('AGENTS.md over budget (4098 bytes)', 'CLAUDE.md: possible secret or NUL',
                       'tile.md over budget', 'add.md over budget', 'CLAUDE.md over budget',
                       'kb/INDEX.md over budget'):
            self.assertIn(reason, errors)
        self.assertNotIn(marker, errors)

    def test_stale_cards_and_invalid_metadata(self):
        original = self.card.read_text(encoding='utf8')
        for days in (-181, 1):
            date = dt.date.today() + dt.timedelta(days=days)
            self.write('kb/areas/tile.md', original.replace(dt.date.today().isoformat(), date.isoformat()))
            self.assertIn('invalid date', self.invoke('check', status=1))
        for broken in (original.replace('id: tile', 'id: wrong'),
                       original.replace('id: tile', 'id: tile\nid: tile'),
                       original.replace('["sam*"]', '[false]'),
                       original.removeprefix('---\n')):
            self.write('kb/areas/tile.md', broken)
            with self.assertRaises(ValueError):
                kb.load_cards()

    def test_duplicate_id_and_incomplete_receipt(self):
        self.write('kb/runbooks/tile.md', self.card.read_text(encoding='utf8'))
        with self.assertRaisesRegex(ValueError, 'Duplicate card'):
            kb.load_cards()
        self.write('kb/receipts/one.json', '{}')
        with self.assertRaisesRegex(ValueError, 'incomplete receipt'):
            kb.releases()


if __name__ == '__main__':
    unittest.main()
