# PURPOSE: Check staged guard coverage and redaction with synthetic byte strings, no Git mutations.
import io
import unittest
from contextlib import redirect_stdout, redirect_stderr
from unittest.mock import patch

if __package__:
    from . import check_staged
else:
    import check_staged


class StagedTests(unittest.TestCase):
    def test_names_are_nul_delimited(self):
        paths = [b'.env.local', b'notes.local.md', b'x/.local/files', b'of-backup-x.tar',
                 b'ozon-products-example.zip', b'new\nname.pem', b'src/lib/env.ts']
        self.assertEqual(check_staged.inspect_index(b'\0'.join(paths), b''), (7, 6, 0))

    def test_reports_counts_only(self):
        value=b'PRIVATE_SENTINEL' + b'0'*12
        lines=b'+apiKey: "'+value+b'"\n-previous token: "'+value+b'"\n'
        output=io.StringIO()
        with patch.object(check_staged,'git',side_effect=[value+b'.pem\0', lines]), \
                redirect_stdout(output),redirect_stderr(output):
            self.assertEqual(check_staged.main(),1)
        self.assertIn('Suspect additions: 1',output.getvalue())
        self.assertNotIn('PRIVATE_SENTINEL',output.getvalue())

    def test_no_output_from_errors(self):
        out=io.StringIO()
        with patch.object(check_staged,'git',side_effect=OSError('PRIVATE_SENTINEL')), redirect_stderr(out):
            self.assertEqual(check_staged.main(),2)
        self.assertNotIn('PRIVATE_SENTINEL',out.getvalue())


if __name__=='__main__':
    unittest.main()
