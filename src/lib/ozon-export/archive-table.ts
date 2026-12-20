// PURPOSE: Write the same bounded batches to JSON, Excel-friendly CSV and local HTML.
import type { ExportZip } from './zip';
import { listView } from './offline-view';
import { csvRow } from './site-data';

export class ArchiveTable {
  readonly jsonFiles: string[] = [];
  private data: string[] = [];
  private csv = '';
  private view = '';
  private used = 0;
  constructor(
    private readonly zip: ExportZip,
    private readonly kind: 'products' | 'reviews',
    private readonly header: string[],
  ) {}

  private name(page: number) {
    return page === 1 ? this.kind : this.kind + '-' + page;
  }

  async append(record: object, csv: string, tile: string) {
    const json = JSON.stringify(record);
    const bytes = Buffer.byteLength(json) + Buffer.byteLength(csv) + Buffer.byteLength(tile);
    if (this.data.length && (this.data.length >= 250 || this.used + bytes > 8 * 1024 ** 2))
      await this.flush(true);
    this.data.push(json);
    this.csv += csv;
    this.view += tile;
    this.used += bytes;
    return this.name(this.jsonFiles.length + 1);
  }

  async flush(more = false) {
    const page = this.jsonFiles.length + 1;
    const name = this.name(page);
    this.jsonFiles.push(name + '.json');
    await this.zip.add('site/' + name + '.json', '[\n' + this.data.join(',\n') + '\n]\n');
    await this.zip.add('tables/' + name + '.csv', '\ufeff' + csvRow(this.header) + this.csv);
    await this.zip.add(
      'site/' + name + '.html',
      listView(
        this.kind === 'products',
        this.view,
        page > 1 ? this.name(page - 1) : '',
        more ? this.name(page + 1) : '',
      ),
    );
    this.data = [];
    this.csv = '';
    this.view = '';
    this.used = 0;
  }
}
