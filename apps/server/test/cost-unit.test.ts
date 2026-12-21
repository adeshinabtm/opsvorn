// Pure building blocks of cloud cost management: CSV parsing, export decoding, format mappers,
// forecasting, anomaly scoring, request signing, export folder selection and the sample bills.
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { addDays, budgetPeriodOf, formatChange, formatCost, normalizeTagKey, shortResourceId } from '../src/shared/cost';
import { dailyFractions, splitTargets } from '../src/telemetry/cost/allocation';
import { scoreDay } from '../src/telemetry/cost/anomalies';
import { CsvParser, csvCell, parseCsv } from '../src/telemetry/cost/csv';
import { bytesOf, decodeExport, type DecodeStats } from '../src/telemetry/cost/decode';
import { forecastDaily } from '../src/telemetry/cost/forecast';
import { createMapper, detectFormat, parseDay, parseNum, parsePeriod, parseTags } from '../src/telemetry/cost/formats';
import { capSeries, tagKey } from '../src/telemetry/cost/metrics';
import { instanceSize } from '../src/telemetry/cost/recommendations';
import { sampleCostFiles } from '../src/telemetry/cost/sample';
import { signV4 } from '../src/telemetry/cost/sigv4';
import { exportFolders, parseS3List } from '../src/telemetry/cost/sources';

async function decodeAll(input: AsyncIterable<Uint8Array>, limits?: { maxBytes: number; maxDecompressed: number }) {
  const stats: DecodeStats = { bytes: 0, decompressed: 0, gzip: false };
  let text = '';
  for await (const chunk of decodeExport(input, stats, limits)) text += chunk;
  return { text, stats };
}

async function* chunks(buf: Buffer, size: number): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size);
}

const mapRow = (headers: string[], cells: string[]) => createMapper(detectFormat(headers)!, headers)(cells);

describe('csv', () => {
  const text = '\uFEFFa,b,c\r\n1,"two, with comma","multi\nline"\r\n"say ""hi""",,3\n\n4,5,6';

  it('parses quotes, escaped quotes, embedded newlines, CRLF, a BOM and blank lines', () => {
    expect(parseCsv(text)).toEqual([
      ['a', 'b', 'c'],
      ['1', 'two, with comma', 'multi\nline'],
      ['say "hi"', '', '3'],
      ['4', '5', '6'],
    ]);
  });

  it('gives the same rows whatever the chunk boundaries are', () => {
    const parser = new CsvParser();
    const rows: string[][] = [];
    for (const ch of text) rows.push(...parser.push(ch));
    rows.push(...parser.end());
    expect(rows).toEqual(parseCsv(text));
  });

  it('detects semicolon and tab delimiters', () => {
    expect(parseCsv('a;b\n"1;5";2')).toEqual([
      ['a', 'b'],
      ['1;5', '2'],
    ]);
    expect(parseCsv('a\tb\n1\t2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('quotes output cells and defuses spreadsheet formulas', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "x"')).toBe('"say ""x"""');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('-12.5')).toBe('-12.5');
    expect(csvCell(1.23456789)).toBe('1.234568');
    expect(csvCell(null)).toBe('');
  });
});

describe('decodeExport', () => {
  const csv = 'BilledCost,ChargePeriodStart\n1.5,2026-11-01\n';

  it('passes plain text through and gunzips gzip, whatever the chunking', async () => {
    expect((await decodeAll(bytesOf(csv))).text).toBe(csv);
    const gz = gzipSync(Buffer.from(csv.repeat(200)));
    const { text, stats } = await decodeAll(chunks(gz, 7));
    expect(text).toBe(csv.repeat(200));
    expect(stats).toMatchObject({ gzip: true, bytes: gz.length, decompressed: csv.length * 200 });
  });

  it('decodes UTF-16 exports', async () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Cost,Date\n1,2026-11-01\n', 'utf16le')]);
    expect((await decodeAll(chunks(utf16, 3))).text.replace(/^\uFEFF/, '')).toBe('Cost,Date\n1,2026-11-01\n');
  });

  it('rejects ZIP and Parquet files and enforces both size limits', async () => {
    await expect(decodeAll(bytesOf(Buffer.from('PK\x03\x04rest', 'latin1')))).rejects.toThrow(/ZIP/);
    await expect(decodeAll(bytesOf(Buffer.from('PAR1rest', 'latin1')))).rejects.toThrow(/Parquet/);
    await expect(decodeAll(chunks(Buffer.from('x'.repeat(100)), 10), { maxBytes: 50, maxDecompressed: 1000 })).rejects.toThrow(/larger than/);
    const bomb = gzipSync(Buffer.alloc(100_000, 'a'));
    await expect(decodeAll(bytesOf(bomb), { maxBytes: 1_000_000, maxDecompressed: 10_000 })).rejects.toThrow(/once decompressed/);
  });
});

describe('value parsing', () => {
  it('parses money in the formats bills use', () => {
    expect(parseNum('')).toBe(0);
    expect(parseNum('1,234.50')).toBe(1234.5);
    expect(parseNum('1.234,50')).toBe(1234.5);
    expect(parseNum('12,5')).toBe(12.5);
    expect(parseNum('1,234')).toBe(1234);
    expect(parseNum('(12.30)')).toBe(-12.3);
    expect(parseNum('$ 7')).toBe(7);
    expect(parseNum('1.2E-5')).toBeCloseTo(0.000012);
    expect(() => parseNum('abc')).toThrow();
  });

  it('parses days, honouring offsets but not shifting midnight', () => {
    expect(parseDay('2026-11-03')).toBe('2026-11-03');
    expect(parseDay('2026-11-03T00:00:00Z')).toBe('2026-11-03');
    expect(parseDay('2026-11-03T00:00:00.000+00:00')).toBe('2026-11-03');
    expect(parseDay('2026-11-03T23:30:00-05:00')).toBe('2026-11-04');
    expect(parseDay('11/03/2026')).toBe('2026-11-03');
    expect(parseDay('25/12/2026')).toBe('2026-12-25');
    expect(parseDay('20261103')).toBe('2026-11-03');
    expect(parseDay('2026-02-30')).toBeNull();
    expect(parseDay('')).toBeNull();
  });

  it('parses billing periods', () => {
    expect(parsePeriod('202611')).toBe('2026-11');
    expect(parsePeriod('2026-11')).toBe('2026-11');
    expect(parsePeriod('2026-11-01T00:00:00Z')).toBe('2026-11');
    expect(parsePeriod('2026-10-31T23:00:00Z')).toBe('2026-11');
  });

  it('parses tags from JSON objects, key/value arrays and Azure lists', () => {
    expect(parseTags('{"user:team":"search","env":"prod"}')).toEqual({ team: 'search', env: 'prod' });
    expect(parseTags('[{"key":"team","value":"data"},{"key":"n","value":3}]')).toEqual({ team: 'data', n: '3' });
    expect(parseTags('"team": "web","cost-center": "42"')).toEqual({ team: 'web', 'cost-center': '42' });
    expect(parseTags('not json')).toEqual({});
    expect(normalizeTagKey('resourceTags/user:Team')).toBe('Team');
    expect(normalizeTagKey('labels.app')).toBe('app');
  });

  it('shortens cloud resource ids to their readable end', () => {
    expect(shortResourceId('arn:aws:ec2:us-east-1:123456789012:instance/i-0abc')).toBe('i-0abc');
    expect(shortResourceId('arn:aws:rds:us-east-1:123456789012:db:orders-db')).toBe('orders-db');
    expect(shortResourceId('arn:aws:s3:::acme-assets')).toBe('acme-assets');
    expect(shortResourceId('//compute.googleapis.com/projects/acme/zones/us-central1-a/instances/web-1')).toBe('web-1');
    expect(shortResourceId('/subscriptions/1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm-1/')).toBe('vm-1');
    expect(shortResourceId('node:pool-a')).toBe('node:pool-a');
  });
});

describe('format mappers', () => {
  it('detects each format from its header row', () => {
    expect(detectFormat(['BilledCost', 'ChargePeriodStart', 'ServiceName'])).toBe('focus');
    expect(detectFormat(['identity/LineItemId', 'lineItem/LineItemType', 'lineItem/UnblendedCost'])).toBe('aws_cur');
    expect(detectFormat(['line_item_unblended_cost', 'line_item_usage_start_date'])).toBe('aws_cur');
    expect(detectFormat(['Date', 'MeterCategory', 'CostInBillingCurrency'])).toBe('azure');
    expect(detectFormat(['service.description', 'sku.description', 'usage_start_time', 'cost'])).toBe('gcp');
    expect(detectFormat(['foo', 'bar'])).toBeNull();
  });

  it('maps FOCUS rows', () => {
    const headers = ['BilledCost', 'EffectiveCost', 'ListCost', 'ChargePeriodStart', 'BillingPeriodStart', 'ProviderName', 'BillingAccountId', 'SubAccountId', 'SubAccountName', 'ServiceName', 'ServiceCategory', 'RegionId', 'ResourceId', 'ChargeCategory', 'PricingCategory', 'BillingCurrency', 'ConsumedQuantity', 'ConsumedUnit', 'Tags'];
    const row = mapRow(headers, ['0', '3.5', '5', '2026-11-03T00:00:00Z', '2026-11-01T00:00:00Z', 'Amazon Web Services', '123', '456', 'prod', 'Amazon EC2', 'Compute', 'US-EAST-1', 'i-1', 'Usage', 'Committed', 'usd', '24', 'Hrs', '{"team":"search"}']);
    expect(row).toMatchObject({
      day: '2026-11-03',
      billingPeriod: '2026-11',
      provider: 'aws',
      billingAccountId: '123',
      subAccountId: '456',
      service: 'Amazon EC2',
      serviceCategory: 'Compute',
      region: 'us-east-1',
      chargeCategory: 'Usage',
      pricingCategory: 'Committed',
      currency: 'USD',
      billedCost: 0,
      effectiveCost: 3.5,
      listCost: 5,
      tags: { team: 'search' },
    });
    const zero = mapRow(headers, ['0', '0', '0', '2026-11-03', '', 'AWS', '', '', '', 'S3', '', '', '', '', '', '', '', '', '']);
    expect(zero).toBeNull();
  });

  it('amortizes AWS CUR commitments', () => {
    const headers = ['lineItem/LineItemType', 'lineItem/UsageStartDate', 'bill/PayerAccountId', 'lineItem/UsageAccountId', 'lineItem/ProductCode', 'lineItem/UsageType', 'lineItem/ResourceId', 'lineItem/UnblendedCost', 'pricing/publicOnDemandCost', 'savingsPlan/SavingsPlanEffectiveCost', 'savingsPlan/TotalCommitmentToDate', 'savingsPlan/UsedCommitment', 'reservation/EffectiveCost', 'resourceTags/user:team'];
    const map = createMapper('aws_cur', headers);
    const covered = map(['SavingsPlanCoveredUsage', '2026-11-03T00:00:00Z', '111', '222', 'AmazonEC2', 'USE1-BoxUsage:m6i.large', 'i-1', '2.4', '2.4', '1.6', '', '', '', 'search']);
    expect(covered).toMatchObject({ provider: 'aws', service: 'Amazon EC2', serviceCategory: 'Compute', chargeCategory: 'Usage', pricingCategory: 'Committed', billedCost: 2.4, effectiveCost: 1.6, listCost: 2.4, tags: { team: 'search' } });
    const negation = map(['SavingsPlanNegation', '2026-11-03T00:00:00Z', '111', '222', 'AmazonEC2', 'USE1-BoxUsage:m6i.large', 'i-1', '-2.4', '', '', '', '', '', '']);
    expect(negation).toMatchObject({ billedCost: -2.4, effectiveCost: 0 });
    const fee = map(['SavingsPlanRecurringFee', '2026-11-03T00:00:00Z', '111', '222', 'ComputeSavingsPlans', 'ComputeSP:1yrNoUpfront', 'sp-1', '10', '', '', '10', '8.5', '', '']);
    expect(fee).toMatchObject({ chargeCategory: 'Purchase', billedCost: 10, listCost: 0 });
    expect(fee!.effectiveCost).toBeCloseTo(1.5);
    const ebs = map(['Usage', '2026-11-03T00:00:00Z', '111', '222', 'AmazonEC2', 'EBS:VolumeUsage.gp3', 'vol-1', '0.5', '0.5', '', '', '', '', '']);
    expect(ebs).toMatchObject({ serviceCategory: 'Storage', pricingCategory: 'Standard' });
    const credit = map(['Credit', '2026-11-03T00:00:00Z', '111', '222', 'AmazonEC2', '', '', '-5', '', '', '', '', '', '']);
    expect(credit).toMatchObject({ chargeCategory: 'Credit', billedCost: -5, effectiveCost: -5, listCost: 0 });
  });

  it('maps Azure cost details with the resource group as a tag', () => {
    const headers = ['Date', 'SubscriptionId', 'SubscriptionName', 'MeterCategory', 'MeterSubCategory', 'MeterName', 'ResourceLocation', 'ResourceGroup', 'ResourceId', 'ChargeType', 'PricingModel', 'CostInBillingCurrency', 'PayGPrice', 'Quantity', 'BillingCurrency', 'Tags'];
    const row = mapRow(headers, ['11/03/2026', 'sub-1', 'Prod', 'Virtual Machines', 'Dv5 Series', 'D4 v5', 'East US', 'RG-Shop', '/subscriptions/x/vm1', 'Usage', 'Reservation', '3', '0.25', '24', 'EUR', '"team": "shop"']);
    expect(row).toMatchObject({
      day: '2026-11-03',
      provider: 'azure',
      subAccountId: 'sub-1',
      service: 'Virtual Machines',
      region: 'eastus',
      usageType: 'Dv5 Series / D4 v5',
      pricingCategory: 'Committed',
      currency: 'EUR',
      billedCost: 3,
      listCost: 6,
      tags: { team: 'shop', resource_group: 'rg-shop' },
    });
  });

  it('nets Google Cloud credits and marks committed use discounts', () => {
    const headers = ['billing_account_id', 'service.description', 'sku.description', 'usage_start_time', 'project.id', 'location.region', 'cost', 'credits', 'currency', 'invoice.month', 'labels', 'cost_type'];
    const row = mapRow(headers, ['01A2', 'Compute Engine', 'N2 Instance Core', '2026-11-03 07:00:00 UTC', 'acme-ai', 'us-central1', '10', '[{"name":"Committed use discount","amount":-3,"type":"COMMITTED_USAGE_DISCOUNT"}]', 'USD', '202611', '[{"key":"team","value":"ml"}]', 'regular']);
    expect(row).toMatchObject({ provider: 'gcp', subAccountId: 'acme-ai', billingPeriod: '2026-11', billedCost: 7, effectiveCost: 7, listCost: 10, pricingCategory: 'Committed', tags: { team: 'ml' } });
  });
});

describe('forecasting and anomaly scoring', () => {
  it('projects a flat history flat and a growing one upward', () => {
    expect(forecastDaily([], 3)).toEqual({ method: 'none', values: [0, 0, 0], sigma: 0 });
    expect(forecastDaily([10, 10, 10], 2)).toMatchObject({ method: 'flat', values: [10, 10] });
    const growing = Array.from({ length: 30 }, (_, i) => 100 + 2 * i);
    const f = forecastDaily(growing, 5);
    expect(f.method).toBe('linear');
    expect(f.values[0]).toBeCloseTo(160, 5);
    expect(f.values[4]).toBeCloseTo(168, 5);
  });

  it('keeps the weekly pattern of environments that sleep on weekends', () => {
    const history = Array.from({ length: 42 }, (_, i) => (i % 7 === 5 || i % 7 === 6 ? 20 : 100));
    const f = forecastDaily(history, 7);
    expect(f.method).toBe('seasonal');
    expect(f.values[5]).toBeCloseTo(20, 0);
    expect(f.values[0]).toBeCloseTo(100, 0);
  });

  it('never forecasts negative spend', () => {
    const falling = Array.from({ length: 20 }, (_, i) => 100 - 6 * i);
    expect(Math.min(...forecastDaily(falling, 30).values)).toBe(0);
  });

  it('flags a day far above a robust baseline only when all thresholds hold', () => {
    const baseline = Array.from({ length: 28 }, (_, i) => 1000 + (i % 3) * 10);
    const s = { minScore: 4, minIncrease: 25, minPercent: 20 };
    expect(scoreDay(1600, baseline, s)).toMatchObject({ expected: 1010, flagged: true });
    expect(scoreDay(1100, baseline, s)!.flagged).toBe(false);
    expect(scoreDay(1600, baseline.slice(0, 10), s)).toBeNull();
    const tiny = Array.from({ length: 20 }, () => 1);
    expect(scoreDay(20, tiny, s)!.flagged).toBe(false);
  });
});

describe('allocation helpers', () => {
  it('keeps distinct targets, known services and their weights', () => {
    expect(splitTargets({ type: 'split', dimension: 'team', mode: 'fixed', targets: ['web', ' Web ', 'data', ''], weights: [60, 10, 40, 5] }, new Set())).toEqual({
      targets: ['web', 'data'],
      weights: [60, 40],
    });
    expect(splitTargets({ type: 'split', dimension: 'service', mode: 'even', targets: ['a', 'b'] }, new Set(['b']))).toEqual({ targets: ['b'], weights: [0] });
  });

  it('falls back to range-wide shares, then to an even split', () => {
    const perDay = new Map([['2026-11-01', [3, 1]]]);
    const { fractions, fellBack } = dailyFractions(['2026-11-01', '2026-11-02'], 2, perDay);
    expect(fellBack).toBe(false);
    expect(fractions.get('2026-11-01')).toEqual([0.75, 0.25]);
    expect(fractions.get('2026-11-02')).toEqual([0.75, 0.25]);
    const none = dailyFractions(['2026-11-01'], 4, new Map());
    expect(none.fellBack).toBe(true);
    expect(none.fractions.get('2026-11-01')).toEqual([0.25, 0.25, 0.25, 0.25]);
  });
});

describe('object storage', () => {
  const credentials = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
  const now = new Date('2013-05-24T00:00:00Z');

  it('signs S3 requests like the AWS Signature Version 4 examples', () => {
    const get = signV4({ method: 'GET', url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'), region: 'us-east-1', service: 's3', credentials, headers: { Range: 'bytes=0-9' }, now });
    expect(get.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
    expect(get['x-amz-date']).toBe('20130524T000000Z');
    expect(get.host).toBeUndefined();
    const list = signV4({ method: 'GET', url: new URL('https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J'), region: 'us-east-1', service: 's3', credentials, now });
    expect(list.authorization).toContain('Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
  });

  it('parses ListObjectsV2 pages', () => {
    const xml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok&amp;1</NextContinuationToken>
      <Contents><Key>cur/a &amp; b.csv.gz</Key><LastModified>2026-11-02T03:04:05.000Z</LastModified><ETag>&quot;abc&quot;</ETag><Size>42</Size></Contents>
      <Contents><Key>cur/c.csv</Key><LastModified>2026-11-03T00:00:00.000Z</LastModified><ETag>"def"</ETag><Size>7</Size></Contents></ListBucketResult>`;
    expect(parseS3List(xml)).toEqual({
      truncated: true,
      next: 'tok&1',
      objects: [
        { key: 'cur/a & b.csv.gz', etag: 'abc', modified: Date.parse('2026-11-02T03:04:05Z'), size: 42 },
        { key: 'cur/c.csv', etag: 'def', modified: Date.parse('2026-11-03T00:00:00Z'), size: 7 },
      ],
    });
  });

  it('imports only the newest run of each billing period', () => {
    const o = (key: string, modified: number) => ({ key, etag: key, modified, size: 1 });
    const folders = exportFolders([
      o('cur/acme/20261101-20261201/1b7c56e0-1111-4b8e-9c55-2f1e8a3a0b11/acme-1.csv.gz', 10),
      o('cur/acme/20261101-20261201/1b7c56e0-1111-4b8e-9c55-2f1e8a3a0b11/acme-2.csv.gz', 11),
      o('cur/acme/20261101-20261201/9f3d0c3a-2222-4c1d-8f0b-6b6c7d8e9f00/acme-1.csv.gz', 20),
      o('cur/acme/20261001-20261101/0a0b0c0d-3333-4e5f-8a9b-0c1d2e3f4a5b/acme-1.csv.gz', 5),
      o('focus/2026-11/part-0.csv', 7),
    ]);
    expect(folders.map((f) => [f.folder, f.objects.length])).toEqual([
      ['cur/acme/20261001-20261101/0a0b0c0d-3333-4e5f-8a9b-0c1d2e3f4a5b', 1],
      ['cur/acme/20261101-20261201/9f3d0c3a-2222-4c1d-8f0b-6b6c7d8e9f00', 1],
      ['focus/2026-11', 1],
    ]);
  });
});

describe('metrics and recommendations helpers', () => {
  it('folds the smallest series into one other series per provider', () => {
    const values = new Map<string, number>();
    for (let i = 0; i < 6; i++) values.set(tagKey({ provider: i % 2 ? 'aws' : 'gcp', cloud_service: `s${i}`, team: '' }), i + 1);
    const capped = capSeries(values, 3);
    expect(capped.size).toBe(3);
    expect([...capped.values()].reduce((a, b) => a + b, 0)).toBe(21);
    expect(capped.get(tagKey({ provider: 'aws', cloud_service: 's5' }))).toBe(6);
    expect(capped.get(tagKey({ provider: 'aws', cloud_service: 'other' }))).toBe(4 + 2);
    expect(capped.get(tagKey({ provider: 'gcp', cloud_service: 'other' }))).toBe(5 + 3 + 1);
  });

  it('suggests the next smaller instance size', () => {
    expect(instanceSize('USE1-BoxUsage:m6i.2xlarge')).toEqual({ type: 'm6i.2xlarge', smaller: 'm6i.xlarge' });
    expect(instanceSize('BoxUsage:c6i.12xlarge')).toEqual({ type: 'c6i.12xlarge', smaller: 'c6i.8xlarge' });
    expect(instanceSize('BoxUsage:t3.nano')).toEqual({ type: 't3.nano', smaller: null });
    expect(instanceSize('TimedStorage-ByteHrs')).toBeNull();
  });
});

describe('sample bills', () => {
  const files = sampleCostFiles({ endDay: '2026-12-10', days: 90 });

  it('writes one FOCUS file per provider and month, deterministically', () => {
    expect(files.map((f) => f.name)).toContain('aws-focus-2026-12.csv');
    expect(new Set(files.map((f) => f.provider))).toEqual(new Set(['aws', 'gcp', 'openai']));
    expect(sampleCostFiles({ endDay: '2026-12-10', days: 90 }).map((f) => f.csv)).toEqual(files.map((f) => f.csv));
    const rows = parseCsv(files[0]!.csv);
    expect(detectFormat(rows[0]!)).toBe('focus');
  });

  it('starts the reindex anomaly the given number of days before the end', () => {
    const reindex = (endDay: string, anomalyDaysAgo: number) =>
      sampleCostFiles({ endDay, days: 30, anomalyDaysAgo }).flatMap((f) => {
        const [headers, ...rows] = parseCsv(f.csv);
        const start = headers!.indexOf('ChargePeriodStart');
        return rows.filter((r) => r.some((c) => c.includes('search-reindex'))).map((r) => r[start]!.slice(0, 10));
      });
    const days = new Set(reindex('2026-12-10', 5));
    expect([...days].sort()[0]).toBe(addDays('2026-12-10', -5));
    expect(reindex('2026-12-10', -1)).toEqual([]);
  });
});

describe('shared helpers', () => {
  it('computes budget periods', () => {
    expect(budgetPeriodOf('monthly', '2026-02-14')).toEqual({ key: '2026-02', label: 'Feb 2026', start: '2026-02-01', end: '2026-02-28' });
    expect(budgetPeriodOf('quarterly', '2026-11-14')).toEqual({ key: '2026-Q4', label: 'Q4 2026', start: '2026-10-01', end: '2026-12-31' });
    expect(budgetPeriodOf('yearly', '2026-11-14')).toMatchObject({ key: '2026', start: '2026-01-01', end: '2026-12-31' });
  });

  it('formats money and changes compactly', () => {
    expect(formatCost(0.004)).toBe('$0.0040');
    expect(formatCost(12.3)).toBe('$12.30');
    expect(formatCost(1234.4)).toBe('$1,234');
    expect(formatCost(12_345)).toBe('$12.3k');
    expect(formatCost(1_240_000)).toBe('$1.24M');
    expect(formatCost(-5, 'EUR')).toBe('-€5.00');
    expect(formatChange(110, 100)).toBe('+10.0%');
    expect(formatChange(50, 100)).toBe('−50.0%');
    expect(formatChange(5, 0)).toBe('new');
  });
});
