# PURPOSE: Resolve a hub question to source, checks and procedures. Generate and validate short indexes.
"""Stdlib only. From the repo: python -X utf8 tools/kb.py where /app/marketplaces/transfer"""
import argparse
import datetime as dt
import json
import os
import re
import sys
from fnmatch import fnmatchcase
from pathlib import Path, PureWindowsPath

if __package__:
    from . import run_tests
else:
    import run_tests

ROOT = Path(__file__).resolve().parent.parent
KB = ROOT / 'kb'
ARRAYS = {'owns', 'sources', 'tests', 'guides', 'tags'}
REQUIRED = {'id', 'title', 'read_when', 'owns', 'sources', 'updated'}
STATUSES = ('live', 'done', 'historical', 'research')
# Only reviewed offline scripts may appear in a suggested Python command.
PYTHON_TESTS = {
    'tools/test_mac_status.py': ('operations', 'release'),
    'tools/test_mac_sync.py': ('operations', 'release', 'ozon', 'sellers'),
    'tools/test_export_zip.py': ('ozon-export',),
    'tools/test_kb.py': ('harness',),
    'tools/test_staged.py': ('harness','finish'),
    'tools/test_run_tests.py': ('harness', 'testing'),
}
SENSITIVE = re.compile(
    r'(?i)(?:-----BEGIN [A-Z ]*PRIVATE KEY|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{8,}|'
    r'postgres(?:ql)?://[^/\s]+:[^/\s]+@|gh[pousr]_[\w-]{20,}|sk-[\w-]{24,}|'
    r'(?:password|token|api[_ -]?key|secret)\s*[:=]\s*["\x27][\w+=/-]{12,})'
)


def relative(path):
    return path.relative_to(ROOT).as_posix()


def glob(path, pattern):
    """A single star never crosses a slash. Next.js [param] segments remain literal."""
    if not any(x in pattern for x in '*?'):
        return path == pattern
    parts = path.split('/')
    mask = pattern.split('/')
    if mask[-1] == '**':
        mask = mask[:-1]
        if len(parts) < len(mask):
            return False
    elif len(mask) != len(parts):
        return False
    return all(fnmatchcase(p, m.replace('[', '[[]')) for p, m in zip(parts, mask))


def domain_rules(path):
    result = []
    for source in sorted((ROOT / '.cursor/rules').glob('*.mdc')):
        header = source.read_text(encoding='utf-8').split('---', 2)[1]
        if any(glob(path, g) for g in re.findall(r'^\s*-\s*"([^"]+)"', header, re.M)):
            result.append(relative(source))
    return result


def parse_card(source):
    raw = source.read_text(encoding='utf-8')
    front, sep, body = raw.removeprefix('---\n').partition('\n---\n')
    if not raw.startswith('---\n') or not sep or not body.strip():
        raise ValueError(f'{source.name}: expected frontmatter and body')
    card = {}
    for line in front.splitlines():
        key, colon, text = line.partition(':')
        text = text.strip()
        if not colon or key in card or key not in REQUIRED | ARRAYS or not text:
            raise ValueError(f'{source.name}: invalid or duplicate field {key}')
        if key in ARRAYS:
            items = json.loads(text)
            if not isinstance(items, list) or not all(isinstance(s, str) and s for s in items):
                raise ValueError(f'{source.name}: {key} must be a string list')
            card[key] = items
        else:
            card[key] = text
    if not REQUIRED <= card.keys() or card['id'] != source.stem or not card['sources']:
        raise ValueError(f'{source.name}: incomplete card or id mismatch')
    return dict(card, body=body, path=relative(source))


def load_cards():
    cards = {}
    for source in sorted(KB.glob('*/*.md')):
        if source.stem in cards:
            raise ValueError(f'Duplicate card {source.stem}')
        cards[source.stem] = parse_card(source)
    if not cards:
        raise ValueError('No cards')
    return cards


def owners(cards, path):
    found = []
    for key, card in cards.items():
        specificity = max((len(p.rstrip('*')) for p in card['owns'] if glob(path, p)), default=0)
        if specificity:
            found.append((-specificity, key))
    return [k for _, k in sorted(found)]


def normal_path(value):
    if not isinstance(value, str) or not value.isprintable():
        return ''
    path = value.strip().replace('\\', '/').removeprefix('./')
    base = ROOT.as_posix().rstrip('/') + '/'
    if path.casefold().startswith(base.casefold()):
        path = path[len(base):]
    # Paths here are route names or repo-relative file names, never arbitrary URLs,
    # other drives, device paths, streams or parent references from hook input.
    path = path.split('?', 1)[0].split('#', 1)[0].rstrip('/')
    if path.startswith('/') and not path.startswith(('/app/', '/api/')) and path != '/app':
        return ''
    if (':' in path or '//' in path or re.search(r'%(?:2e|2f|5c|00)', path, re.I)
            or any(part.strip() in ('.', '..') for part in path.split('/'))):
        return ''
    return path


def route(query):
    path = query.split('?', 1)[0].split('#', 1)[0].rstrip('/')
    if path.startswith(('/app/', '/api/')) or path == '/app':
        name = 'route.ts' if path.startswith('/api/') else 'page.tsx'
        direct = 'src/app' + path + '/' + name
        if (ROOT / direct).is_file():
            return direct
        branch = 'api' if name == 'route.ts' else 'app'
        for file in (ROOT / 'src/app' / branch).rglob(name):
            mask = re.sub(r'\[[^/]+\]', '*', relative(file))
            if glob(direct, mask):
                return relative(file)
        return direct
    return path


def lookup(cards, value):
    term = normal_path(value)
    if not term:
        return '', []
    path = route(term)
    matches = owners(cards, path) if '/' in path or '.' in path else []
    if matches:
        return path, matches
    exact = []
    other = []
    for key, card in cards.items():
        if term.casefold() in [key, *[t.casefold() for t in card.get('tags', [])]]:
            exact.append(key)
        elif any(term.casefold() in text.casefold()
                 for text in [card['title'], card['read_when'], *card['sources'], *card['owns']]):
            other.append(key)
    return '', exact or other[:5]


def tests_for(cards, keys, path=''):
    if path.startswith('scripts/test-'):
        name = Path(path).stem[5:]
        return [name] if name in run_tests.OFFLINE and path == f'scripts/test-{name}.ts' else []
    patterns = [p for k in keys for p in cards[k].get('tests', [])]
    if not path and not patterns:
        # A direct runbook ID (e.g. "transfer") inherits tests from its area cards.
        patterns = [p for card in cards.values() if set(keys).intersection(card.get('guides', []))
                    for p in card.get('tests', [])]
    return sorted({n for n in run_tests.OFFLINE if any(fnmatchcase(n, p) for p in patterns)})


def test_commands(cards, keys, path):
    selected = tests_for(cards, keys, path)
    if selected:
        yield 'python -X utf8 tools/run_tests.py ' + ' '.join(selected)
    if path.startswith('scripts/test-'):
        return  # Direct TS queries must stay restricted to the selected offline script.
    for script, topics in PYTHON_TESTS.items():
        if path.startswith('tools/test_'):
            if path != script:
                continue
        elif not any(topic in keys for topic in topics):
            continue
        yield 'python -B -X utf8 ' + script


def locate(cards, query, just_tests=False):
    path, keys = lookup(cards, query)
    if not keys:
        print('No match. Read kb/INDEX.md or use an exact route or source path.')
        return 1
    if not just_tests:
        if path:
            present = (ROOT / path).is_file()
            label = 'Source' if present else 'Pattern match only, missing file'
            # A broad ownership glob can match arbitrary shell input as a missing path.
            print(label + (' ' + path if present or re.fullmatch(r'[\w./\[\]-]+', path) else ''))
        for key in keys:
            card = cards[key]
            print(card['path'], '→', card['read_when'])
            if card.get('guides'):
                print('  Read', ', '.join(cards[k]['path'] for k in card['guides']))
            print('  See', ', '.join(card['sources'][:4]))
        if path and (rules := domain_rules(path)):
            print('Rules', ', '.join(rules))
    commands = list(test_commands(cards, keys, path))
    print('\n'.join(commands) or
          'No automatic test mapped. Check kb/workflow/testing.md and the relevant procedure.')
    return 0


def hint(payload):
    """Consume the event locally, with no paths, raw file content or session IDs in output."""
    if not isinstance(payload, dict) or not isinstance(payload.get('tool_input'), dict):
        return {}
    path = normal_path(payload['tool_input'].get('file_path'))
    if not path:
        return {}
    rules = domain_rules(path)
    cards = load_cards()
    ids = owners(cards, path)
    targets = [cards[k]['path'] for i in ids for k in cards[i].get('guides', [i])]
    if not targets and not rules:
        return {}
    refs = ', '.join(dict.fromkeys([*targets, *rules]))
    return {'hookSpecificOutput': {'hookEventName': 'PreToolUse',
                                   'additionalContext': 'Open Finance. Check ' + refs}}


def index_text(cards):
    lines = ['# Open Finance · task index', '', '<!-- // PURPOSE: Route tasks. Generated by tools/kb.py index -->', '']
    for folder in ('runbooks', 'areas', 'workflow'):
        lines.append('## ' + folder.title())
        for card in cards.values():
            if card['path'].split('/')[1] == folder:
                lines.append(f"- [{card['id']}]({card['path'][3:]}) — {card['read_when']}")
        lines.append('')
    lines.append('[Document status](docs.md) · [Release receipts](changelog.md)')
    return '\n'.join(lines) + '\n'


def docs_text(cards, docs):
    lines = ['# Reference map', '', '<!-- // PURPOSE: Classify project references. Generated by tools/kb.py docs-index -->',
             'Use delivered designs as context. Confirm current behavior in the linked card and code.']
    for status in STATUSES:
        lines.extend(['', '## ' + status.title(), ''])
        for path, (state, key) in sorted(docs.items()):
            if state == status:
                lines.append(f"- [{Path(path).stem}](../{path}) → [{key}]({cards[key]['path'][3:]})")
    return '\n'.join(lines) + '\n'


def releases():
    lines = ['# Release receipts', '', '<!-- // PURPOSE: Summarize verified stages. Generated by tools/kb.py changelog -->']
    for source in sorted((KB / 'receipts').glob('*.json'), reverse=True):
        data = json.loads(source.read_text(encoding='utf8'))
        fields = ['date', 'release', 'summary', 'checks', 'rollback']
        if not all(isinstance(data.get(k), str) and data[k].strip() for k in fields):
            raise ValueError(f'{source.name}: incomplete receipt')
        dt.date.fromisoformat(data['date'])
        lines += ['', f"## {data['date']} · {data['release']}", '', data['summary'], '',
                  '- Checked ' + data['checks'], '- Recovery · ' + data['rollback']]
    return '\n'.join(lines) + '\n'

def check_journal():
    entries = json.loads((ROOT / 'drizzle/meta/_journal.json').read_text(encoding='utf8'))['entries']
    indexed = [row['tag'] for row in entries]
    sql = {file.stem for file in (ROOT / 'drizzle').glob('*.sql')}
    if len(indexed) != len(sql) or set(indexed) != sql:
        yield 'Drizzle migration files and journal disagree'
    previous = -1
    for i, entry in enumerate(entries):
        if entry['when'] <= previous or entry['idx'] != i or not entry['tag'].startswith(f'{i:04}_'):
            yield f'Drizzle journal ordering at entry {i}'
        previous = entry['when']


def local_target(parent, ref):
    """Reject absolute, device and escaping paths before a filesystem lookup."""
    if not ref.isprintable() or ':' in ref or PureWindowsPath(ref).anchor:
        return None
    target = Path(os.path.normpath(parent / ref.replace('\\', '/')))
    if not target.is_relative_to(ROOT) or not target.resolve().is_relative_to(ROOT):
        return None
    return target


def ownership_exists(pattern):
    if (not pattern.isprintable() or '\\' in pattern or ':' in pattern
            or '..' in pattern.split('/') or pattern.startswith('/')):
        return False
    prefix = re.split(r'[?*]', pattern, maxsplit=1)[0]
    if not local_target(ROOT, prefix or '.'):
        return False
    # Glob treats brackets as character classes. App Router directory names use literal brackets.
    mask = pattern.replace('[', '[[]')
    if mask.endswith('/**'):
        mask += '/*'
    return any(glob(relative(file), pattern) and file.is_file() for file in ROOT.glob(mask))


def check_card(card, cards, offline, today):
    date = dt.date.fromisoformat(card['updated'])
    if not 0 <= (today - date).days <= 180:
        yield 'invalid date or over 180 days since review'
    for path in card['sources']:
        file = local_target(ROOT, path)
        if not file or not file.is_file():
            yield 'missing or external source ' + path
    for pattern in card['owns']:
        if not ownership_exists(pattern):
            yield 'unmatched ownership ' + pattern
    for guide in card.get('guides', []):
        if guide not in cards:
            yield 'unknown guide ' + guide
    for test in card.get('tests', []):
        if not any(fnmatchcase(t, test) for t in offline):
            yield 'unmatched offline test ' + test


def check_links(name, text):
    for ref in re.findall(r'\]\(([^)\s]+)\)', text):
        path = ref.split('#', 1)[0]
        if path and not path.startswith(('https://', 'http://', 'mailto:')):
            file = local_target((ROOT / name).parent, path)
            if not file or not file.exists():
                yield f'{name}: broken link {path}'


def check(cards, docs, generated):
    run_tests.select([])
    errors = list(check_journal())
    today = dt.date.today()
    for key, card in cards.items():
        errors.extend(f'{key}: {e}' for e in check_card(card, cards, run_tests.OFFLINE, today))
    limits = {'AGENTS.md': 4096, 'CLAUDE.md': 1024, 'kb/INDEX.md': 3072}
    for card in cards.values():
        limits[card['path']] = 8192 if '/runbooks/' in card['path'] else 4096
    for name in sorted(set(limits) | {relative(p) for p in KB.rglob('*') if p.is_file()}):
        f = ROOT / name
        if not f.is_file():
            errors.append(f'Missing {name}')
            continue
        raw = f.read_bytes()
        txt = raw.decode('utf-8')
        if len(raw) > limits.get(name, 1024 * 1024):
            errors.append(f'{name} over budget ({len(raw)} bytes)')
        if SENSITIVE.search(txt) or '\0' in txt:
            errors.append(f'{name}: possible secret or NUL')
        errors.extend(check_links(name, txt))
    for target, value in generated.items():
        if not target.exists() or target.read_text(encoding='utf8') != value:
            errors.append(f'Regenerate {relative(target)}')
    for doc in sorted({relative(file) for file in (ROOT / 'docs').rglob('*') if file.is_file()} ^ set(docs)):
        errors.append(f'Missing doc or classification: {doc}')
    for path, (state, card) in docs.items():
        if state not in STATUSES or card not in cards:
            errors.append('Invalid classification ' + path)
    count = 0
    for prefix in ('src', 'scripts', 'tools', 'deploy', 'drizzle'):
        for path in (ROOT / prefix).rglob('*'):
            if not path.is_file() or path.suffix not in {'.ts', '.tsx', '.css', '.js', '.sh', '.py', '.sql'}:
                continue
            count += 1
            if not owners(cards, relative(path)):
                errors.append(f'Unowned: {relative(path)}')
    if errors:
        print('\n'.join(errors), file=sys.stderr)
        return 1
    print(f'OK {len(cards)} cards, {len(docs)} documents, {count} owned files, {len(run_tests.OFFLINE)} offline tests.')
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest='cmd', required=True)
    for cmd in ('where', 'tests'):
        actions.add_parser(cmd).add_argument('term')
    for cmd in ('index', 'docs-index', 'changelog', 'check', 'hook'):
        actions.add_parser(cmd)
    args = parser.parse_args(argv)
    if args.cmd == 'hook':
        try:
            event = json.load(sys.stdin)
        except (ValueError, RecursionError):
            return 0
        result = hint(event)
        if result:
            print(json.dumps(result))
        return 0
    cards = load_cards()
    if args.cmd in ('where', 'tests'):
        return locate(cards, args.term, args.cmd == 'tests')
    docs = json.loads((KB / 'docs-status.json').read_text(encoding='utf8'))
    outputs = {'index': ('INDEX.md', index_text(cards)),
               'docs-index': ('docs.md', docs_text(cards, docs)),
               'changelog': ('changelog.md', releases())}
    if args.cmd == 'check':
        return check(cards, docs, {KB / k: v for k, v in outputs.values()})
    dest, text = outputs[args.cmd]
    (KB / dest).write_text(text, encoding='utf8', newline='\n')
    print('Generated kb/' + dest)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, TypeError, KeyError, AttributeError, IndexError) as exc:
        print(f'kb: {exc}', file=sys.stderr)
        sys.exit(1)
