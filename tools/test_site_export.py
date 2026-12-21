# PURPOSE: Test the isolated stock projection with synthetic website pools only.
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import Mock, mock_open, patch


path = Path(__file__).resolve().parents[1] / 'deploy/inventory-read/export-stock.py'
spec = importlib.util.spec_from_file_location("export_stock", path)
stock = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stock)


def pool(**overrides):
    return {
        'poolId': 'fixture', 'offerId': 'offer', 'label': 'Товар', 'warehouseId': '1',
        'source': 'ozon', 'scheme': 'fbs', 'status': 'ready', 'siteOnly': False,
        'held': 1, 'websiteAvailable': 3, 'pendingReturns': 2, 'shortfall': 0,
        'ozonFresh': True, 'ozonAvailable': 7, 'observedAt': 9000,
        'plan': {'comment': 'PRIVATE'}, 'order': 'PRIVATE',
        'mappings': [{'productId': '1', 'variantId': None, 'store': 'restoremind', 'internal': 'PRIVATE'},
                     {'productId': 'PRIVATE', 'variantId': None, 'store': 'another'}], **overrides,
    }


def feed(*rows, **props):
    return {'version': 1, 'journalId': 'PRIVATE', 'providerWritesEnabled': False,
            'generatedAt': 9200, **props, 'pools': list(rows or (pool(),))}


class TestStockExport(unittest.TestCase):
    def test_allowlist_and_shared(self):
        raw = stock.project(feed(pool(), pool(poolId='other', mappings=[
            {'productId': 'PRIVATE', 'store': 'another', 'variantId': None}])), 9250)
        self.assertNotIn(b'PRIVATE', raw)
        doc = json.loads(raw)
        self.assertEqual(list(doc), ['schema', 'site', 'generatedAt', 'pools'])
        row, = doc['pools']
        self.assertTrue(row['shared'])
        self.assertEqual(row['mappings'], [{'productId': '1', 'variantId': None}])
        self.assertEqual((row['websiteAvailable'], row['held'], row['ozonAvailable']), (3, 1, 7))

    def test_stale_is_unknown_and_the_hub_can_report_zero(self):
        stale = pool(status='stale', websiteAvailable=None, ozonFresh=False)
        hub = pool(source='hub', siteOnly=True, websiteAvailable=0, ozonFresh=False)
        for data in (stale, hub):
            row, = json.loads(stock.project(feed(data), 9200))['pools']
            self.assertIsNone(row['ozonAvailable'])
            self.assertIsNone(row['observedAt'])
            self.assertEqual(row['websiteAvailable'], data['websiteAvailable'])

    def test_fail_closed(self):
        cases = [feed(generatedAt=9199-120), feed(providerWritesEnabled=True), feed(pool(), pool()),
                 feed(pool(), pool(poolId='elsewhere')), feed(pool(held=False)), feed(pool(status='stale')),
                 feed(pool(observedAt=8299)), feed(pool(shortfall=-1)), feed(pool(websiteAvailable=None)),
                 feed(pool(source='wrong')), feed(pool(scheme='fbo')), feed(pool(mappings=[]))]
        for data in cases:
            with self.subTest(case=cases.index(data)), self.assertRaises(ValueError):
                stock.project(data, 9200)

    def test_service_identity_before_request(self):
        client = Mock()
        client.sock.getpeername.return_value = ('127.0.0.1', 3090)
        client.sock.getsockname.return_value = ('127.0.0.1', 12345)
        with patch.object(stock.http.client, 'HTTPConnection', return_value=client), \
                patch.object(stock, 'pwd', create=True) as pwd:
            pwd.getpwnam.return_value.pw_uid = 411
            row = '0: 0100007F:0C12 0100007F:3039 01 0:0 0:0 0 '
            with patch('builtins.open', mock_open(read_data=row + '401')):
                with self.assertRaises(ValueError):
                    stock.fetch('synthetic')
            client.request.assert_not_called()
            with patch('builtins.open', mock_open(read_data=row + '411')):
                stock.verify_listener(client)
            self.assertEqual(client.auto_open, 0)
