// PURPOSE: Offline Ozon review contract, privacy, pagination, cancellation and error-path regression tests.
// Run with pnpm tsx scripts/test-ozon-export-reviews.ts
import assert from 'node:assert/strict';
import { OzonApiError, OzonClient } from '../src/lib/marketplaces/ozon/client';
import {
  exportReviews,
  reviewCount,
  ReviewAccessError,
  ReviewReadError,
  type ExportReview,
} from '../src/lib/ozon-export/reviews';

const LIST = '/v2/review/list';
const INFO = '/v2/review/info';
const COUNT = '/v2/review/count';
const COMMENTS = '/v1/review/comment/list';
const privateMarker = 'unused-private-example';
const published = '2024-10-10T07:23:55.970Z';
const row = {
  id: '00000000-0000-0000-0000-000000000001',
  sku: '9007199254740993',
  rating: 4,
  text: '',
  published_at: published,
  order_status: 'DELIVERED',
  status: 'NEW',
  is_rating_participant: true,
  photos_amount: 0,
  videos_amount: 0,
  comments_amount: 0,
};
const answer = (id: string) => ({
  id,
  is_owner: true,
  is_official: false,
  is_published: true,
  is_rejected: false,
  text: 'Ответ магазина',
  published_at: published,
});
const page = (...reviews: unknown[]) => ({ reviews, has_next: false });
const more = (last_id: string, ...reviews: unknown[]) => ({ reviews, has_next: true, last_id });
const photo1 = 'https://ir.ozone.ru/review/photo.jpg';
const photo2 = 'https://ir-1.ozone.ru/review/photo.png';
const video1 = 'https://cdnvideo.v.ozone.ru/review/video.mp4';
const video2 = 'https://cdnvideo.v.ozone.ru/review/other.mp4';
const mediaRow = {
  ...row,
  id: 'second',
  sku: 3242,
  status: 'PROCESSED',
  order_status: 'CANCELLED',
  is_rating_participant: false,
  text: ' Отлично!\n🌞 ',
  photos_amount: 2,
  videos_amount: 2,
  comments_amount: 4,
};
const mediaDetails = {
  ...mediaRow,
  likes_amount: 3,
  photos: [{ url: photo1, height: 743, width: 672 }, { url: photo2 }],
  videos: [{ url: video1, preview_url: photo2, short_video_preview_url: video2 }, { url: video2 }],
};

type Options = Parameters<OzonClient['post']>[3];
function fixture(...responses: unknown[]) {
  const calls: [string, unknown][] = [];
  const options: Options[] = [];
  const controller = new AbortController();
  const client = new OzonClient({ clientId: 'test', apiKey: 'test' });
  client.post = async <T>(path: string, body: unknown, _schema?: unknown, opts?: Options) => {
    calls.push([path, body]);
    options.push(opts);
    const result = responses.shift();
    if (result instanceof Error) throw result;
    if (typeof result === 'function') return result(controller) as T;
    return result as T;
  };
  const signal = controller.signal;
  const collect = async () => {
    const rows: ExportReview[] = [];
    for await (const review of exportReviews(client, signal)) rows.push(review);
    return rows;
  };
  return { client, controller, signal, calls, options, collect };
}

async function completeHistory() {
  const publicA = answer('a');
  const publicB = { ...answer('b'), parent_comment_id: 'a', is_owner: false, is_official: true };
  const hidden = { ...answer('c'), text: privateMarker, is_published: false };
  const rejected = { ...answer('d'), text: privateMarker, is_rejected: true };
  const third = { ...row, id: 'third', status: 'VIEWED', sku: 123 };
  const sample = fixture(
    { total: 3, new: 1, processed: 1, viewed: 1 },
    more('opaque+/=', row, mediaRow),
    { ...row, likes_amount: 2, dislikes_amount: 1 },
    mediaDetails,
    { comments: [publicA, hidden], offset: 2 },
    { comments: [rejected, publicB], offset: 4 },
    page(mediaRow, third),
    third,
  );
  assert.equal(await reviewCount(sample.client, sample.signal), 3);
  const rows = await sample.collect();
  assert.deepEqual(sample.calls, [
    [COUNT, {}],
    [LIST, { limit: 100, sort_dir: 'ASC' }],
    [INFO, { review_id: row.id }],
    [INFO, { review_id: 'second' }],
    [COMMENTS, { review_id: 'second', limit: 100, offset: 0, sort_dir: 'ASC' }],
    [COMMENTS, { review_id: 'second', limit: 100, offset: 2, sort_dir: 'ASC' }],
    [LIST, { limit: 100, sort_dir: 'ASC', last_id: 'opaque+/=' }],
    [INFO, { review_id: 'third' }],
  ]);
  for (const opts of sample.options) {
    assert.equal(opts?.signal, sample.signal);
    assert.equal(opts?.retry, 2);
    assert.equal(opts?.timeoutMs, 15_000);
  }
  assert.deepEqual(
    rows.map((r) => r.id),
    [row.id, 'second', 'third'],
  );
  assert.deepEqual(
    rows.map((r) => r.sku),
    [row.sku, '3242', '123'],
  );
  assert.deepEqual(
    rows.map((r) => r.status),
    ['NEW', 'PROCESSED', 'VIEWED'],
  );
  assert.equal(rows[0].text, '');
  assert.deepEqual(rows[0].raw.info, { ...row, likes_amount: 2, dislikes_amount: 1 });
  assert.equal(rows[0].rating, 4);
  assert.equal(rows[0].publishedAt, published);
  assert.equal(rows[1].orderStatus, 'CANCELLED');
  assert.equal(rows[1].isRatingParticipant, false);
  assert.equal(rows[1].text, mediaRow.text);
  assert.deepEqual(rows[1].photos, [photo1, photo2]);
  assert.deepEqual(rows[1].videos, [video1, video2]);
  assert.deepEqual(rows[1].raw, {
    list: mediaRow,
    info: mediaDetails,
    comments: [publicA, publicB],
  });
  assert.deepEqual(rows[1].replies, [
    {
      id: 'a',
      parentId: '',
      text: publicA.text,
      publishedAt: published,
      isOwner: true,
      isOfficial: false,
    },
    {
      id: 'b',
      parentId: 'a',
      text: publicB.text,
      publishedAt: published,
      isOwner: false,
      isOfficial: true,
    },
  ]);
  assert.ok(!JSON.stringify(rows).includes(privateMarker));
  assert.deepEqual(
    rows.flatMap((r) => r.warnings),
    [],
  );
  const stream = fixture(more('next', row, mediaRow), row);
  const iterator = exportReviews(stream.client, stream.signal);
  await iterator.next();
  await iterator.return(undefined);
  assert.equal(stream.calls.length, 2);
}

async function incompleteDetails() {
  const example = { ...row, photos_amount: 2, videos_amount: 1 };
  const mismatch = fixture(page(example), {
    ...example,
    id: 'other',
    text: privateMarker,
    photos: [{ url: photo1 }],
  });
  const [unjoined] = await mismatch.collect();
  assert.ok(!JSON.stringify(unjoined).includes(privateMarker));
  assert.deepEqual(unjoined.photos, []);
  assert.match(unjoined.warnings.join(' '), /не совпадает/);
  const [wrongSku] = await fixture(page(example), {
    ...example,
    sku: 99,
    text: privateMarker,
  }).collect();
  assert.ok(!JSON.stringify(wrongSku).includes(privateMarker));
  const [partial] = await fixture(
    page(example),
    new OzonApiError(privateMarker, 404, INFO),
  ).collect();
  assert.equal(partial.sku, row.sku);
  assert.match(partial.warnings.join(' '), /фотографии/);
  assert.match(partial.warnings.join(' '), /видео/);
  assert.ok(!JSON.stringify(partial.warnings).includes(privateMarker));
  const withUser = new URL('https://example.invalid');
  withUser.username = 'example';
  withUser.password = 'fixture';
  const unsafe = fixture(page(example), {
    ...example,
    photos: [
      { url: photo1 },
      { url: photo1 },
      { url: 'http://unsafe.invalid/photo.jpg' },
      { url: withUser.href },
    ],
    videos: [{ preview_url: photo2 }, { url: 'javascript:void(0)' }],
  });
  const [invalid] = await unsafe.collect();
  assert.deepEqual(invalid.photos, [photo1]);
  assert.deepEqual(invalid.videos, []);
  assert.match(invalid.warnings.join(' '), /фотографии/);
  assert.match(invalid.warnings.join(' '), /видео/);
  const [inexact] = await fixture(
    page({ ...row, sku: Number.MAX_SAFE_INTEGER + 1, rating: 0, published_at: 'bad' }),
    {},
  ).collect();
  assert.equal(inexact.sku, '');
  assert.equal(inexact.rating, null);
  assert.equal(inexact.publishedAt, '');
  assert.match(inexact.warnings.join(' '), /SKU/);
  const [recovered] = await fixture(page({ id: row.id }), row).collect();
  assert.equal(recovered.sku, row.sku);
  assert.equal(recovered.rating, 4);
  assert.deepEqual(recovered.warnings, []);
}

async function changedSnapshots() {
  const initial = {
    ...row,
    text: privateMarker,
    advantages: privateMarker,
    photos_amount: 1,
    videos_amount: 1,
    photos: [{ url: photo1 }],
    videos: [{ url: video1 }],
  };
  const latest = {
    ...row,
    text: '',
    advantages: null,
    rating: 5,
    photos: [],
    videos_amount: 1,
    videos: [{ url: video2 }],
  };
  const [changed] = await fixture(page(initial), latest).collect();
  assert.equal(changed.text, '');
  assert.equal(changed.rating, 5);
  assert.deepEqual(changed.photos, []);
  assert.deepEqual(changed.videos, [video2]);
  assert.deepEqual(changed.raw.list, initial);
  assert.deepEqual(changed.raw.info, latest);
  for (const field of ['Текст', 'Оценка', 'фотографий', 'видео']) {
    assert.ok(changed.warnings.some((message) => message.includes(field)));
  }
  assert.ok(!JSON.stringify(changed.warnings).includes(privateMarker));

  const [removed] = await fixture(page(initial), {
    id: initial.id,
    photos_amount: 0,
    videos_amount: 0,
    text: null,
  }).collect();
  assert.equal(removed.text, '');
  assert.deepEqual(removed.photos, []);
  assert.deepEqual(removed.videos, []);
  const [partial] = await fixture(page(initial), { id: initial.id }).collect();
  assert.equal(partial.text, initial.text);
  assert.deepEqual(partial.photos, [photo1]);
  assert.deepEqual(partial.videos, [video1]);
  assert.deepEqual(partial.warnings, []);
  const [replaced] = await fixture(page(initial), {
    ...initial,
    photos: [{ url: photo2 }],
    videos: [],
  }).collect();
  assert.deepEqual(replaced.photos, [photo2]);
  assert.deepEqual(replaced.videos, []);
  assert.match(replaced.warnings.join(' '), /изменился/);
}

async function commentPrivacy() {
  const hidden = { ...answer('hidden'), is_published: undefined, text: privateMarker };
  const input = { ...row, comments_amount: 3, comments: [hidden] };
  const output = await fixture(page(input), input, {
    comments: [answer('a'), hidden, { ...answer('b'), review_id: 'wrong', text: privateMarker }],
    has_next: false,
  }).collect();
  assert.deepEqual(output[0].raw.comments, [answer('a')]);
  assert.equal(output[0].replies.length, 1);
  assert.ok(!JSON.stringify(output).includes(privateMarker));
  assert.match(output[0].warnings.join(' '), /статусом публикации/);
  const [changed] = await fixture(page(input), row, { comments: [answer('a')] }).collect();
  assert.deepEqual(changed.raw.comments, [answer('a')]);
  assert.match(changed.warnings.join(' '), /изменилось/);
  const repeated = fixture(
    page(input),
    input,
    { comments: [answer('a')], offset: 1 },
    { comments: [answer('a')], offset: 2 },
  );
  const [stalled] = await repeated.collect();
  assert.equal(repeated.calls.length, 4);
  assert.equal(stalled.replies.length, 1);
  assert.match(stalled.warnings.join(' '), /продолжить/);
  const [gap] = await fixture(page(input), input, {
    comments: [answer('a')],
    offset: 99,
  }).collect();
  assert.equal(gap.replies.length, 1);
  assert.match(gap.warnings.join(' '), /продолжить/);
  const [failed] = await fixture(
    page(input),
    input,
    { comments: [answer('a')], offset: 1 },
    new Error(privateMarker),
  ).collect();
  assert.deepEqual(failed.raw.comments, [answer('a')]);
  assert.match(failed.warnings.join(' '), /комментар/);
  assert.ok(!JSON.stringify(failed).includes(privateMarker));
  const [moderated] = await fixture(
    page(input),
    input,
    { comments: [{ ...answer('a'), text: privateMarker }], offset: 1 },
    {
      comments: [{ ...answer('a'), is_rejected: true, text: privateMarker }, answer('b')],
      offset: 2,
    },
    { comments: [answer('c')], offset: 4 },
  ).collect();
  assert.ok(!JSON.stringify(moderated).includes(privateMarker));
  assert.deepEqual(moderated.raw.comments, [answer('b'), answer('c')]);
  assert.match(moderated.warnings.join(' '), /Статус публикации/);
  const fullPage = Array.from({ length: 100 }, (_, i) => answer('reply' + i));
  const full = fixture(
    page({ ...row, comments_amount: 101 }),
    { ...row, comments_amount: 101 },
    { comments: fullPage, offset: 100 },
    { comments: [answer('last')] },
  );
  const [all] = await full.collect();
  assert.equal(all.replies.length, 101);
  assert.deepEqual(all.warnings, []);
  assert.deepEqual(full.calls[3], [
    COMMENTS,
    { review_id: row.id, offset: 100, limit: 100, sort_dir: 'ASC' },
  ]);
}

async function malformedResponses() {
  for (const data of [
    [null],
    [{}],
    [{ reviews: [] }],
    [{ has_next: false }],
    [page(null)],
    [page({})],
    [page(...Array(101).fill(row))],
    [more('')],
    [more('cursor')],
    [more('a\nb', row), row],
    [more('a'.repeat(1025), row), row],
    [more('cursor', row), row, more('cursor', { ...row, id: 'second' }), { ...row, id: 'second' }],
    [more('cursor', row), row, more('cursor-2', row)],
    [page(row, { ...row, sku: 101 }), row],
    [new Error(privateMarker)],
    [new OzonApiError(privateMarker, 429, LIST)],
  ]) {
    const sample = fixture(...data);
    await assert.rejects(
      sample.collect(),
      (e: unknown) => e instanceof ReviewReadError && !String(e).includes(privateMarker),
    );
    assert.equal(sample.calls.length, data.length);
  }
  assert.deepEqual(await fixture(page()).collect(), []);
  for (const data of [
    {},
    { total: -1 },
    { total: 1.2 },
    { total: 'NaN' },
    new OzonApiError(privateMarker, 500, COUNT),
  ]) {
    assert.equal(await reviewCount(fixture(data).client), null);
  }
  assert.equal(await reviewCount(fixture({ total: 0 }).client), 0);
  assert.equal(await reviewCount(fixture({ result: { total: '121' } }).client), 121);
}

async function accessAndAbort() {
  for (const [status, hint, reason] of [
    [403, 'Premium subscription required', 'subscription'],
    [403, 'Подписка недоступна', 'subscription'],
    [403, 'Insufficient API key role', 'scope'],
    [403, 'Недостаточно прав', 'scope'],
    [403, 'Offer not signed', 'offer'],
    [403, 'Forbidden', 'denied'],
    [401, 'Unauthorized', 'auth'],
  ] as const) {
    const denied = new OzonApiError(privateMarker, status, LIST, {
      message: hint,
      detail: privateMarker,
    });
    const check = (error: unknown) =>
      error instanceof ReviewAccessError &&
      error.reason === reason &&
      error.status === status &&
      !String(error).includes(privateMarker) &&
      !JSON.stringify(error).includes(privateMarker);
    await assert.rejects(reviewCount(fixture(denied).client), check);
    await assert.rejects(fixture(denied).collect(), check);
    const message = new ReviewAccessError(reason, status).message;
    const detailsDenied = fixture(page(row, { ...row, id: 'two' }), denied);
    const saved = await detailsDenied.collect();
    assert.equal(saved.length, 2);
    assert.ok(saved.every((r) => r.warnings.some((w) => w.includes(message)) && !r.raw.info));
    assert.ok(!JSON.stringify(saved).includes(privateMarker));
    assert.deepEqual(
      detailsDenied.calls.map(([path]) => path),
      [LIST, INFO],
    );
    const first = { ...row, comments_amount: 1 };
    const second = { ...first, id: 'next' };
    const repliesDenied = fixture(page(first, second), first, denied, second);
    const partial = await repliesDenied.collect();
    assert.equal(partial.length, 2);
    assert.ok(
      partial.every(
        (r) => r.warnings.some((w) => w.includes(message)) && r.raw.info && !r.replies.length,
      ),
    );
    assert.ok(!JSON.stringify(partial).includes(privateMarker));
    assert.deepEqual(
      repliesDenied.calls.map(([path]) => path),
      [LIST, INFO, COMMENTS, INFO],
    );
  }
  await assert.rejects(
    fixture({ code: 403, message: 'Subscription required' }).collect(),
    (error: unknown) =>
      error instanceof ReviewAccessError &&
      error.reason === 'subscription' &&
      error.message.includes('Premium Pro'),
  );
  const aborts = (error: unknown) =>
    error instanceof DOMException &&
    error.name === 'AbortError' &&
    !String(error).includes(privateMarker);
  const before = fixture(page(row));
  before.controller.abort(privateMarker);
  await assert.rejects(before.collect(), aborts);
  await assert.rejects(reviewCount(before.client, before.signal), aborts);
  assert.equal(before.calls.length, 0);
  const mid = fixture(page(mediaRow), (controller: AbortController) => {
    controller.abort(privateMarker);
    return mediaDetails;
  });
  await assert.rejects(mid.collect(), aborts);
  assert.equal(mid.calls.length, 2);
  const paused = fixture(page(mediaRow), mediaDetails, (controller: AbortController) => {
    controller.abort(privateMarker);
    throw new Error(privateMarker);
  });
  await assert.rejects(paused.collect(), aborts);
  assert.equal(paused.calls.length, 3);
  const between = fixture(more('cursor', row, mediaRow), row);
  const iterator = exportReviews(between.client, between.signal);
  await iterator.next();
  between.controller.abort(privateMarker);
  await assert.rejects(iterator.next(), aborts);
  assert.equal(between.calls.length, 2);
}

async function main() {
  const suites = [
    completeHistory,
    incompleteDetails,
    changedSnapshots,
    commentPrivacy,
    malformedResponses,
    accessAndAbort,
  ];
  for (const suite of suites) await suite();
  console.log(suites.length + ' passed, 0 failed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
