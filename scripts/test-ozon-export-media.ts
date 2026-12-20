// PURPOSE: Test Ozon media reads with synthetic DNS, TLS and stream fixtures only.
import assert from 'node:assert/strict';
import dns, { type LookupAddress, type LookupOptions } from 'node:dns';
import { EventEmitter } from 'node:events';
import type { IncomingHttpHeaders } from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { mock } from 'node:test';
import tls from 'node:tls';
import {
  allowedPhotoUrl,
  allowedVideoUrl,
  downloadPhoto,
  downloadVideo,
} from '../src/lib/ozon-export/media';

const photo = 'https://ir-27.ozone.ru/s3/multimedia-test/1.jpg';
const video = 'https://cdnvideo.v.ozone.ru/s3/test/1.mp4';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const jpeg = Buffer.from(
  'ffd8ffe000104a46494600010100000100010000ffda0008010100003f007fffd9',
  'hex',
);
const mp4 = Buffer.from(
  '000000146674797069736f6d000000006d703432000000086d6f6f76000000086d646174',
  'hex',
);
const webp = Buffer.from('5249464612000000574542505650384c050000002f0000000000', 'hex');
const pub = { address: '93.184.216.34', family: 4 };
const signal = new AbortController().signal;
const attempts: https.RequestOptions[] = [];
type Reply = {
  headers?: IncomingHttpHeaders;
  status?: number;
  chunks?: Buffer[];
  stall?: boolean;
  error?: string;
};
const replies: Reply[] = [];
let records: LookupAddress[] = [pub];
let delivered = 0;
let lastBody: Readable | undefined;
let lookups = 0;
let sockets = 0;

mock.method(tls, 'connect', () => {
  sockets++;
  throw new Error('Offline only');
});
mock.method(
  dns,
  'lookup',
  (_host: string, options: LookupOptions, done: (err: null, records: LookupAddress[]) => void) => {
    assert.equal(options.all, true);
    lookups++;
    done(null, records);
  },
);
mock.method(
  https,
  'get',
  (url: string, options: https.RequestOptions, accept: (res: Readable) => void) => {
    const request = new EventEmitter();
    attempts.push(options);
    const all = attempts.length % 2 === 0;
    queueMicrotask(() => {
      assert.equal(options.agent, false);
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(options.auth, undefined);
      assert.deepEqual(options.headers, {
        Accept: url === video ? 'video/mp4' : 'image/*',
        'Accept-Encoding': 'identity',
      });
      assert.ok(options.lookup && options.signal);
      options.lookup(new URL(url).hostname, { all }, (error, addresses) => {
        if (error) return request.emit('error', error);
        assert.deepEqual(addresses, all ? records : records[0].address);
        const reply = replies.shift();
        assert.ok(reply, 'unexpected attempt');
        if (reply.stall) {
          const abort = () => request.emit('error', new Error('private-sentinel'));
          if (options.signal?.aborted) abort();
          else options.signal?.addEventListener('abort', abort, { once: true });
          return;
        }
        if (reply.error)
          return request.emit(
            'error',
            Object.assign(new Error('private-sentinel ' + url), { code: reply.error }),
          );
        delivered++;
        lastBody = Object.assign(Readable.from(reply.chunks ?? []), {
          statusCode: reply.status ?? 200,
          headers: reply.headers ?? {},
        });
        accept(lastBody);
      });
    });
    return request;
  },
);

async function denied(promise: Promise<unknown>, abort = false) {
  await assert.rejects(promise, (error: Error) => {
    assert.doesNotMatch(
      error.message + JSON.stringify(error),
      /private-sentinel|https:|ozone\.ru|127\.0\.0\.1/,
    );
    if (abort) assert.equal(error.name, 'AbortError');
    return true;
  });
}

async function run() {
  for (const host of ['ir', 'ir-1', 'ir-27', 'ir-123', 'cdn', 'cdn1']) {
    assert.equal(allowedPhotoUrl('https://' + host + '.ozone.ru/s3/file.JPG'), true);
  }
  const withUser = new URL('https://cdn.ozone.ru/1.jpg');
  withUser.username = 'example';
  withUser.password = 'fixture';
  for (const value of [
    'http://ir.ozone.ru/1.jpg',
    'https://ir.ozone.ru:443/1.jpg',
    'https://ir.ozone.ru:8443/1.jpg',
    'https://ir.ozone.ru.attacker.invalid/test.jpg',
    'https://seller.ozone.ru/file.jpg',
    'https://ir-1234.ozone.ru/1.jpg',
    'https://ir.ozone.ru@127.0.0.1/1.jpg',
    withUser.href,
    'https://cdn.ozone.ru/../x.jpg',
    'https://cdn.ozone.ru/%2e%2e/x.jpg',
    'https://[::1]/1.jpg',
    'https://ir.ozone.ru\\x/1.jpg',
    photo + '?auth=private-sentinel',
    photo + '#anchor',
    photo + '.svg',
    photo + '.html',
    photo + '%0d%0aX-Header.jpg',
    photo + 'a'.repeat(2048) + '.jpg',
    video,
  ]) {
    assert.equal(allowedPhotoUrl(value), false);
    await denied(downloadPhoto(value, signal));
  }
  assert.ok(allowedVideoUrl(video));
  for (const value of [
    photo,
    video + '.html',
    video + '?private-sentinel',
    'https://ozone.ru/movie.mp4',
  ]) {
    assert.equal(allowedVideoUrl(value), false);
    await denied(downloadVideo(value, signal));
  }
  await denied(downloadPhoto(photo, AbortSignal.abort('private-sentinel')), true);
  assert.equal(attempts.length, 0);

  for (const blocked of [
    '127.0.0.1',
    '169.254.169.254',
    '10.1.2.3',
    '::1',
    '::ffff:7f00:1',
    'fc00::f',
  ]) {
    records = [pub, { address: blocked, family: blocked.includes(':') ? 6 : 4 }];
    await denied(downloadPhoto(photo, signal));
  }
  assert.equal(delivered, 0);
  records = [pub];
  for (const [bytes, extension, contentType] of [
    [png, 'png', 'image/png'],
    [jpeg, 'jpg', 'image/jpeg'],
    [webp, 'webp', 'image/webp'],
    [mp4, 'mp4', 'video/mp4'],
  ] as const) {
    replies.push({
      headers: { 'content-type': contentType, 'content-length': String(bytes.length) },
      chunks: [bytes.subarray(0, 5), bytes.subarray(5)],
    });
    const file =
      extension === 'mp4' ? await downloadVideo(video, signal) : await downloadPhoto(photo, signal);
    assert.deepEqual(file, { bytes, extension, contentType });
  }

  const block = Buffer.alloc(1024 ** 2);
  const invalid: Reply[] = [
    { status: 302, headers: { location: 'https://private-sentinel.invalid' } },
    { status: 404 },
    { status: 429, headers: { 'retry-after': '120' } },
    { headers: { 'content-length': String(20 * 1024 ** 2 + 1) } },
    { chunks: Array(21).fill(block) },
    { headers: { 'content-encoding': 'gzip' }, chunks: [jpeg] },
    { headers: { 'content-type': 'text/html' }, chunks: [jpeg] },
    { headers: { 'content-type': 'image/png' }, chunks: [jpeg] },
    { chunks: [Buffer.from('<svg><script>private-sentinel</script></svg>')] },
    { chunks: [Buffer.from('<!doctype html>private-sentinel')] },
    { chunks: [mp4] },
    { chunks: [png.subarray(0, -8)] },
    { chunks: [jpeg.subarray(0, -2)] },
  ];
  for (const fixture of invalid) {
    replies.push(fixture);
    const before: number = attempts.length;
    await denied(downloadPhoto(photo, signal));
    assert.equal(attempts.length - before, 1);
    assert.equal(lastBody?.destroyed, true);
  }
  for (const fixture of [
    { headers: { 'content-length': String(96 * 1024 ** 2 + 1) } },
    { chunks: [jpeg] },
    { chunks: [mp4.subarray(0, 12)] },
    { chunks: [Buffer.from('<html>ftypisom</html>')] },
  ]) {
    replies.push(fixture);
    await denied(downloadVideo(video, signal));
  }

  replies.push({ status: 503 }, { chunks: [jpeg] });
  assert.equal((await downloadPhoto(photo, signal)).extension, 'jpg');
  replies.push({ error: 'ECONNRESET' }, { error: 'ECONNRESET' });
  await denied(downloadPhoto(photo, signal));
  const controller = new AbortController();
  replies.push({ stall: true });
  const waiting = downloadVideo(video, controller.signal);
  controller.abort('private-sentinel');
  await denied(waiting, true);

  const timeout = mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.ok(ms > 0 && ms <= 45000);
    return AbortSignal.abort('private-sentinel');
  });
  replies.push({ stall: true }, { stall: true });
  await denied(downloadPhoto(photo, signal));
  assert.equal(timeout.mock.callCount(), 2);
  assert.equal(replies.length, 0);
  assert.equal(lookups, attempts.length);
  assert.equal(sockets, 0);
  console.log('OK · Ozon media checks passed');
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => mock.restoreAll());
