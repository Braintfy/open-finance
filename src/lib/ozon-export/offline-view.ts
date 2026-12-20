// PURPOSE: Script-free local archive preview. Render only escaped data and generated relative file paths.
import type { SiteProduct, SiteReview } from './site-data';
import type { Gallery } from './attachments';
import type { ExportCounts } from './types';

const esc = (value: unknown) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
const style = `
*{box-sizing:border-box}body{margin:0 auto;padding:24px;max-width:1200px;background:#f5f6f9;color:#18243a;font:16px/1.55 system-ui,sans-serif;overflow-wrap:anywhere}
header,nav{display:flex;align-items:center;gap:16px;flex-wrap:wrap}header{border-bottom:1px solid #d7dce5;padding:12px 0 18px;margin-bottom:24px}header strong{margin-right:auto}
h1{line-height:1.2;font-size:clamp(24px,4vw,38px)}h2{font-size:20px;margin-top:4px}
a{color:#2355bd;text-underline-offset:3px}small,.sub{color:#526378}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(230px,100%),1fr));gap:16px}
.grid a{color:inherit;text-decoration:none}.grid a:hover{text-decoration:underline}
article,.tile{background:#fff;border-radius:16px;padding:18px;border:1px solid #dfe4ee;min-width:0}
article{margin-bottom:16px}p{white-space:pre-wrap}.tile img{width:100%;height:220px;object-fit:contain}nav{margin:22px 0}
.gallery{display:flex;gap:12px;flex-wrap:wrap}.gallery img,.gallery video{height:240px;max-width:100%;object-fit:contain;border:1px solid #e3e6ec;border-radius:12px}
dl{display:grid;grid-template-columns:1fr 2fr}dt,dd{padding:6px 8px;border-top:1px solid #ebedf1;margin:0}dt{color:#526378}
aside{color:#844409;background:#fff3d8;padding:12px;border-radius:10px}summary{cursor:pointer}
`;
function html(title: string, content: string, prefix = '') {
  return (
    `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' file:; media-src 'self' file:; base-uri 'none'; form-action 'none'"><title>${esc(title)}</title><style>${style}</style></head><body>` +
    '<header><strong>Open Finance · Ozon</strong><a href="' +
    prefix +
    'index.html">Обзор выгрузки</a><small>Черновик для проверки</small></header><main><h1>' +
    esc(title) +
    '</h1>' +
    content +
    '</main></body></html>'
  );
}

function gallery({ photos, videos }: Gallery, prefix = '') {
  return (
    '<div class="gallery">' +
    photos
      .filter((x) => x.file)
      .map(
        (x) =>
          '<a href="' +
          prefix +
          esc(x.file) +
          '"><img loading="lazy" src="' +
          prefix +
          esc(x.file) +
          '" alt="Фото"></a>',
      )
      .join('') +
    videos
      .filter((x) => x.file)
      .map((x) => '<video controls preload="none" src="' + prefix + esc(x.file) + '"></video>')
      .join('') +
    '</div>'
  );
}
export function productCard(p: SiteProduct, page: string) {
  const props = p.attributes
    .map((a) => '<dt>' + esc(a.name || a.id) + '</dt><dd>' + esc(a.values.join(' · ')) + '</dd>')
    .join('');
  const d = p.dimensions;
  return html(
    p.name || p.offerId || p.productId,
    '<p><a href="../' +
      page +
      '.html">К списку товаров</a></p>' +
      (p.archived ? '<aside>В архиве Ozon</aside>' : '') +
      '<p class="sub">' +
      esc(p.categoryPath.join(' / ')) +
      '</p><article>' +
      gallery(p, '../') +
      '<h2>' +
      esc(p.price) +
      ' ' +
      esc(p.currency) +
      '</h2><p>' +
      esc(p.description) +
      '</p><dl>' +
      '<dt>Артикул</dt><dd>' +
      esc(p.offerId) +
      '</dd><dt>ID товара</dt><dd>' +
      esc(p.productId) +
      '</dd><dt>SKU</dt><dd>' +
      esc(p.skus.join(', ')) +
      '</dd>' +
      '<dt>Штрихкоды</dt><dd>' +
      esc(p.barcodes.join(', ')) +
      '</dd>' +
      '<dt>Г × Ш × В</dt><dd>' +
      esc([d.depth, d.width, d.height].map((v) => v ?? '—').join(' × ')) +
      ' ' +
      esc(d.unit) +
      '</dd>' +
      '<dt>Вес</dt><dd>' +
      esc(d.weight) +
      ' ' +
      esc(d.weightUnit) +
      '</dd>' +
      props +
      '</dl></article>',
    '../',
  );
}

export function productTile(p: SiteProduct) {
  const first = p.photos.find((x) => x.file)?.file;
  return (
    '<div class="tile"><a href="cards/' +
    esc(p.productId) +
    '.html">' +
    (first ? '<img loading="lazy" src="' + esc(first) + '" alt="">' : '') +
    '<small>' +
    esc(p.offerId || p.productId) +
    (p.archived ? ' · В архиве' : '') +
    '</small><br><b>' +
    esc(p.name || p.productId) +
    '</b></a><br>' +
    esc(p.price) +
    ' ' +
    esc(p.currency) +
    '</div>'
  );
}
export function reviewTile(r: SiteReview, hasCards: boolean) {
  const ref = esc(r.offerId || r.sku || r.productId);
  return (
    '<article><small>' +
    esc(r.publishedAt) +
    ' · ' +
    (r.productId && hasCards
      ? '<a href="cards/' + esc(r.productId) + '.html">' + ref + '</a>'
      : ref) +
    (!r.productId ? ' · Без привязки' : '') +
    (!r.deliveryConfirmed ? ' · Проверьте получение заказа' : '') +
    '</small><h2>' +
    esc(r.rating === null ? 'Без оценки' : r.rating + ' из 5') +
    '</h2><p>' +
    esc(
      [
        r.advantages && 'Достоинства · ' + r.advantages,
        r.disadvantages && 'Недостатки · ' + r.disadvantages,
        r.text,
      ]
        .filter(Boolean)
        .join('\n'),
    ) +
    '</p>' +
    gallery(r) +
    (r.replies.length
      ? '<details><summary>Ответы · ' +
        r.replies.length +
        '</summary>' +
        r.replies.map((a) => '<p>' + esc(a.text) + '</p>').join('') +
        '</details>'
      : '') +
    '</article>'
  );
}
export function listView(products: boolean, body: string, prev: string, next: string) {
  const nav =
    '<nav>' +
    (prev ? '<a href="' + prev + '.html">← Назад</a>' : '') +
    (next ? '<a href="' + next + '.html">Далее →</a>' : '') +
    '</nav>';
  return html(
    products ? 'Товары' : 'Отзывы',
    nav +
      '<div class="' +
      (products ? 'grid' : 'reviews') +
      '">' +
      (body || 'Нет записей') +
      '</div>' +
      nav,
  );
}
export function overview(c: ExportCounts, products: boolean, reviews: boolean, notes: string[]) {
  return html(
    'Выгрузка Ozon',
    '<p>Данные для проверки перед импортом. Файлы на сайте не опубликованы.</p><div class="grid">' +
      (products
        ? '<article><h2><a href="products.html">Товары · ' +
          c.products +
          '</a></h2>В том числе в архиве · ' +
          c.archived +
          '</article>'
        : '') +
      (reviews
        ? '<article><h2><a href="reviews.html">Отзывы · ' +
          (c.reviews - c.withheldReviews) +
          '</a></h2>Не вошли в черновики · ' +
          c.withheldReviews +
          '<br>Без привязки во всей выгрузке · ' +
          c.unlinked +
          '</article>'
        : '') +
      '<article><h2>Файлы</h2>Фото · ' +
      c.photos +
      '<br>Видео · ' +
      c.videos +
      '<br>Недоступно · ' +
      c.failedMedia +
      '</article></div>' +
      (notes.length
        ? '<aside>' + notes.map((n) => '<p>' + esc(n) + '</p>').join('') + '</aside>'
        : '') +
      '<p class="sub">Подробности о формате и ограничениях см. в readme.txt в корне архива.</p>',
  );
}
