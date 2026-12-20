# PURPOSE: Read the real TypeScript ZIP writer with Python's independent ZIP reader, entirely in RAM.
"""python -B -X utf8 -m unittest discover -s tools -p test_export_zip.py"""
import binascii
import io
import shutil
import struct
import subprocess
import unittest
import zipfile

if __package__:
    from . import run_tests
else:
    import run_tests


U32 = (1 << 32) - 1
NODE = shutil.which('node')
PREAMBLE = r"""
const assert = require('node:assert/strict');
const {ExportZip, ArchiveLimit, maxArchiveBytes, zipEnd, checksum} =
    require('./src/lib/ozon-export/zip.ts');
const stop = new AbortController();
const chunks = [];
let written = 0;
async function append(bytes) {
    written += bytes.byteLength;
    assert.ok(written <= 8 * 1024 * 1024, 'synthetic output exceeded 8 MiB');
    chunks.push(bytes);
}
(async () => {
"""
END = """
    process.stdout.write('ZIP-TEST-OK:');
    process.stdout.write(Buffer.concat(chunks));
})().catch(error => { console.error(error); process.exitCode = 1; });
"""


def node(script):
    """One bounded child, fixed inline fixtures, no package manager, file output or application env."""
    if not NODE:
        raise AssertionError('The offline ZIP test needs local Node and tsx')
    env = run_tests.environment()
    env['TSX_DISABLE_CACHE'] = '1'
    # Windows Node shims can lose multiline -e input with exit code zero. Use stdin
    # and an explicit completion marker even for negative cases with no ZIP bytes.
    proc = subprocess.run(
        [NODE, '--max-old-space-size=128', '--import', 'tsx', '-'],
        cwd=run_tests.ROOT, env=env, capture_output=True, timeout=30,
        input=(PREAMBLE + script + END).encode('utf8'),
    )
    if proc.returncode:
        raise AssertionError(proc.stderr[:2000].decode('utf8', 'replace'))
    if not proc.stdout.startswith(b'ZIP-TEST-OK:'):
        raise AssertionError('Missing ZIP fixture completion marker')
    return proc.stdout.removeprefix(b'ZIP-TEST-OK:')


class VirtualTail(io.BytesIO):
    """Seek in a small archive whose first local header has an arbitrary absolute offset."""

    def __init__(self, prefix, payload):
        super().__init__(payload)
        self.prefix = prefix

    def tell(self):
        return super().tell() + self.prefix

    def seek(self, offset, whence=io.SEEK_SET):
        if whence == io.SEEK_SET:
            offset -= self.prefix
        return super().seek(offset, whence) + self.prefix


class ExportZipTests(unittest.TestCase):
    def test_empty_archive_and_closed_writer(self):
        payload = node("""
            const zip = new ExportZip(append, stop.signal, 22);
            await zip.close();
            assert.equal(zip.bytes, 22);
            await assert.rejects(zip.close());
            await assert.rejects(zip.add('late.txt','x'));
        """)
        self.assertEqual(payload, b'PK\x05\x06' + bytes(18))
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            self.assertEqual(archive.namelist(), [])
            self.assertIsNone(archive.testzip())

    def test_utf8_deflate_stored_media_and_crc(self):
        payload = node(r"""
            const zip = new ExportZip(append, stop.signal);
            const zlib = require('node:zlib');
            const probe = Buffer.from('123456789');
            assert.equal(checksum(probe), 0xcbf43926);
            // Also exercise the Node 20 fallback inside this short-lived process.
            zlib.crc32 = undefined;
            assert.equal(checksum(probe), 0xcbf43926);
            await zip.add('site/products.json', 'Карточка 📦\n'.repeat(120));
            await zip.add('tables/reviews.csv','\ufeffОценка,Текст\r\n5,Отлично\r\n');
            await zip.add('site/media/1.mp4', Buffer.from(Array.from({length:768},(_,i)=>i%256)));
            await zip.add('site/short.txt','x'.repeat(255));
            await zip.add('site/long.txt','я'.repeat(128));
            await zip.add('empty.txt','');
            await zip.close();
            assert.equal(zip.bytes, written);
        """)
        expected = {
            'site/products.json': ('Карточка 📦\n' * 120).encode(),
            'tables/reviews.csv': '\ufeffОценка,Текст\r\n5,Отлично\r\n'.encode(),
            'site/media/1.mp4': bytes(range(256)) * 3,
            'site/short.txt': bytes([120]) * 255,
            'site/long.txt': ('я' * 128).encode(),
            'empty.txt': b'',
        }
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            self.assertEqual(archive.namelist(), list(expected))
            self.assertIsNone(archive.testzip())
            for entry in archive.infolist():
                original = expected[entry.filename]
                compressed = entry.filename in ('site/products.json', 'site/long.txt')
                self.assertEqual(entry.compress_type, zipfile.ZIP_DEFLATED if compressed else zipfile.ZIP_STORED)
                self.assertTrue(entry.flag_bits & 0x800)
                self.assertEqual(entry.CRC, binascii.crc32(original))
                self.assertEqual(archive.read(entry), original)
        corrupt = bytearray(payload)
        corrupt[payload.index(expected['site/media/1.mp4'])] ^= 1
        with zipfile.ZipFile(io.BytesIO(corrupt)) as archive:
            self.assertEqual(archive.testzip(), 'site/media/1.mp4')

    def test_invalid_names_and_duplicates_leave_no_entries(self):
        payload = node(r"""
            const zip = new ExportZip(append, stop.signal);
            await zip.add('site/item-1.txt', 'first');
            const before = written;
            for (const name of ['site/item-1.txt','../x.txt','site/../x.txt','/x.txt','a//x.txt',
                'site\\file.txt','a/./x.txt','c:/x.txt','file.txt:stream','x\0.txt','x.txt\n',
                'aux.json','site/con.txt','nul.bin','com1.mp4','site/lpt9/x.txt','prn.png',
                'b'.repeat(177)+'.txt']) {
                await assert.rejects(zip.add(name, 'forbidden'), {name:'Error'}, name);
                assert.equal(written,before);
            }
            await zip.add('site/console.txt','second');
            await zip.close();
        """)
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            self.assertEqual(archive.namelist(), ['site/item-1.txt', 'site/console.txt'])
            self.assertEqual(archive.read('site/item-1.txt'), b'first')
            self.assertIsNone(archive.testzip())

    def test_quota_rejection_is_atomic_and_respects_directory_size(self):
        payload = node("""
            assert.equal(maxArchiveBytes, 8 * 1024 ** 3);
            await assert.rejects(new ExportZip(append, stop.signal, 21).close(), ArchiveLimit);
            assert.equal(written, 0);
            const zip = new ExportZip(append, stop.signal, 256);
            await assert.rejects(zip.add('data.bin', Buffer.alloc(1000)), ArchiveLimit);
            assert.equal(zip.bytes, 0);
            assert.equal(written, 0);
            await zip.add('data.bin', Buffer.from('ok'));
            await zip.close();
            let size = 0;
            const short = new ExportZip(async b => { size += b.length; }, stop.signal, written - 1);
            await short.add('data.bin',Buffer.from('ok'));
            await assert.rejects(short.close(), ArchiveLimit);
            assert.ok(size < written);
        """)
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            self.assertEqual(archive.namelist(), ['data.bin'])
            self.assertEqual(archive.read('data.bin'), b'ok')

    def test_abort_and_sink_failure_do_not_finalize_partial_output(self):
        payload = node("""
            const cancelled = new AbortController();
            cancelled.abort();
            const inactive = new ExportZip(append, cancelled.signal);
            await assert.rejects(inactive.add('x.bin','x'), {name:'AbortError'});
            await assert.rejects(inactive.close(), {name:'AbortError'});
            const partial = new ExportZip(async () => stop.abort(), stop.signal);
            await assert.rejects(partial.add('x.bin','x'), {name:'AbortError'});
            await assert.rejects(partial.close());
            let calls = 0;
            const broken = new ExportZip(async () => {
                if (++calls===2) throw new Error('sink unavailable');
            }, new AbortController().signal);
            await assert.rejects(broken.add('x.bin','x'), /sink unavailable/);
            await assert.rejects(broken.close());
            await assert.rejects(broken.add('y.bin','y'));
            assert.equal(calls, 2);
        """)
        self.assertEqual(payload, b'')

    def test_more_than_65535_files(self):
        payload = node("""
            const zip = new ExportZip(append, stop.signal);
            for(let n=0; n<65536; n++) await zip.add('p/'+n+'.txt','');
            await zip.close();
            assert.equal(written, zip.bytes);
        """)
        self.assertLess(len(payload), 8 * 1024 ** 2)
        self.assertEqual(payload[-98:-94], b'PK\x06\x06')
        self.assertEqual(struct.unpack_from('<QQ', payload, len(payload) - 74), (65536, 65536))
        self.assertEqual(struct.unpack_from('<HH', payload, len(payload) - 14), (65535, 65535))
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            self.assertEqual(len(archive.infolist()), 65536)
            self.assertEqual(archive.read('p/0.txt'), b'')
            self.assertEqual(archive.read('p/65535.txt'), b'')
            self.assertIsNone(archive.testzip())

    def test_zip64_local_offsets_across_four_gibibytes(self):
        # The TypeScript private offset is a runtime field. Set only that counter in the test
        # process. The child emits three tiny entries, and neither process allocates the prefix.
        prefix = U32 - 36  # len('a.txt') + local header + one-byte payload
        payload = node(f"""
            const zip = new ExportZip(append, stop.signal);
            zip.offset = {prefix};
            for (const name of ['a.txt','b.txt','c.txt']) await zip.add(name,'x');
            await zip.close();
            assert.equal(zip.bytes, written + {prefix});
        """)
        self.assertLess(len(payload), 1024)
        self.assertEqual(payload[-42:-38], b'PK\x06\x07')
        self.assertEqual(struct.unpack_from('<Q', payload, len(payload) - 34)[0], prefix + len(payload) - 98)
        with zipfile.ZipFile(VirtualTail(prefix, payload)) as archive:
            self.assertIsNone(archive.testzip())
            self.assertEqual(archive.namelist(), ['a.txt', 'b.txt', 'c.txt'])
            for index, entry in enumerate(archive.infolist()):
                offset = prefix + 36 * index
                self.assertEqual(entry.header_offset, offset)
                self.assertEqual(archive.read(entry), b'x')
                if offset >= U32:
                    self.assertEqual(entry.extract_version, 45)
                    self.assertEqual(struct.unpack('<HHQ', entry.extra), (1, 8, offset))
                else:
                    self.assertEqual(entry.extra, b'')

    def test_synthetic_zip64_directory_length_and_count_boundaries(self):
        payload = node("""
            assert.equal(zipEnd(65534,1,1).length,22);
            assert.equal(zipEnd(65535,1,1).length,98);
            await append(zipEnd(2, 2**32+7, 300));
        """)
        self.assertEqual(len(payload), 98)
        self.assertEqual(struct.unpack_from('<QQQQ', payload, 24), (2, 2, 2**32 + 7, 300))
        self.assertEqual(struct.unpack_from('<II', payload, 88), (U32, 300))
        self.assertEqual(struct.unpack_from('<Q', payload, 64), (2**32 + 307,))


if __name__ == '__main__':
    unittest.main()
