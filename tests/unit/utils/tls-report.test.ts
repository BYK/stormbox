import { gzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import {
  decodeTlsReport,
  describeTlsPolicy,
  describeTlsResult,
  formatTlsReportPeriod,
  isTlsReportPart,
  MAX_TLS_REPORT_BYTES,
  MAX_TLS_REPORT_FAILURES,
  MAX_TLS_REPORT_JSON_BYTES,
  parseTlsReport,
} from '../../../src/utils/tls-report';
import { attachmentPart as part } from '../_fixtures/rows';
import { failingTlsReport, googleTlsReport } from '../_fixtures/tls-reports';

const FILENAME = 'google.com!example.com!1797897600!1797983999!001.json.gz';

function parse(value: unknown) {
  return parseTlsReport(JSON.stringify(value));
}

describe('isTlsReportPart', () => {
  it.each([
    ['application/tlsrpt+gzip', null],
    ['application/tlsrpt+json', 'report.json'],
    ['Application/TLSRPT+GZIP; name=x', 'x'],
    ['application/gzip', FILENAME],
    ['application/json', FILENAME.replace('.gz', '')],
    ['application/octet-stream', FILENAME],
  ])('accepts %s named %s', (mimeType, name) => {
    expect(isTlsReportPart(part({ mime_type: mimeType, name }))).toBe(true);
  });

  it.each([
    ['application/gzip', 'backup.json.gz'],
    ['application/zip', FILENAME],
    // DMARC aggregate reports share the naming scheme but carry XML.
    ['application/gzip', 'google.com!example.com!1797897600!1797983999.xml.gz'],
    ['text/html', FILENAME],
  ])('rejects %s named %s', (mimeType, name) => {
    expect(isTlsReportPart(part({ mime_type: mimeType, name }))).toBe(false);
  });

  it('rejects a declared size over the limit', () => {
    const mimeType = 'application/tlsrpt+gzip';
    expect(isTlsReportPart(part({ mime_type: mimeType, size: MAX_TLS_REPORT_BYTES }))).toBe(true);
    expect(isTlsReportPart(part({ mime_type: mimeType, size: MAX_TLS_REPORT_BYTES + 1 }))).toBe(false);
  });
});

describe('parseTlsReport', () => {
  it('reads a report without failures', () => {
    expect(parse(googleTlsReport)).toMatchObject({
      organization: 'Google Inc.',
      reportId: '2026-12-22T00:00:00Z_example.com',
      status: 'ok',
      policies: [{
        type: 'no-policy-found', domain: 'example.com', successful: 2, failed: 0, failureGroups: [],
      }],
    });
  });

  it('groups failures by result type, most affected first', () => {
    const report = parse(failingTlsReport)!;
    expect(report.status).toBe('problems');
    const [policy] = report.policies;
    expect(policy.failureGroups.map(({ resultType, sessions }) => [resultType, sessions])).toEqual([
      ['starttls-not-supported', 200],
      ['certificate-expired', 103],
    ]);
    expect(policy.failureGroups[1].failures).toHaveLength(2);
    expect(policy.failureGroups[1].failures[1].reason).toBe('X509_V_ERR_CERT_HAS_EXPIRED');
  });

  it('accepts string policy fields and string counts', () => {
    const [policy] = parse({
      policies: [{
        policy: { 'policy-type': 'STS', 'policy-string': 'mode: testing', 'mx-host': '*.example.com' },
        summary: { 'total-successful-session-count': '7' },
      }],
    })!.policies;
    expect(policy).toMatchObject({
      type: 'sts', policyLines: ['mode: testing'], mxHosts: ['*.example.com'], successful: 7, failed: 0,
    });
  });

  it('treats a failure entry as a problem when the failed total is zero', () => {
    expect(parse({
      policies: [{
        policy: { 'policy-type': 'sts' },
        summary: { 'total-successful-session-count': 4, 'total-failure-session-count': 0 },
        'failure-details': [{ 'result-type': 'sts-policy-fetch-error' }],
      }],
    })!.status).toBe('problems');
  });

  it('reports no connections separately from success', () => {
    expect(parse({ policies: [{ policy: { 'policy-type': 'sts' } }] })!.status).toBe('empty');
  });

  it('bounds the failure entries and counts the rest', () => {
    const [policy] = parse({
      policies: [{
        policy: {},
        'failure-details': Array.from({ length: MAX_TLS_REPORT_FAILURES + 3 }, () => ({
          'result-type': 'validation-failure', 'failed-session-count': 1,
        })),
      }],
    })!.policies;
    expect(policy.failureGroups[0].failures).toHaveLength(MAX_TLS_REPORT_FAILURES);
    expect(policy.omittedFailures).toBe(3);
  });

  it.each(['', 'not json', '[]', 'null', '{}', '{"policies":{}}', '{"policies":[]}', '{"policies":[null,1]}'])(
    'rejects %j',
    (json) => expect(parseTlsReport(json)).toBeNull(),
  );
});

describe('decodeTlsReport', () => {
  const json = JSON.stringify(googleTlsReport);

  it('decodes gzip and plain JSON by their bytes', async () => {
    const expected = parseTlsReport(json);
    expect(await decodeTlsReport(new Blob([gzipSync(json)]))).toEqual(expected);
    expect(await decodeTlsReport(new Blob([json]))).toEqual(expected);
  });

  it('rejects corrupt gzip, oversized files, and oversized inflated content', async () => {
    expect(await decodeTlsReport(new Blob([gzipSync(json).subarray(0, 40)]))).toBeNull();
    expect(await decodeTlsReport(new Blob([new Uint8Array(MAX_TLS_REPORT_BYTES + 1)]))).toBeNull();
    const padded = gzipSync(json + ' '.repeat(MAX_TLS_REPORT_JSON_BYTES));
    expect(padded.byteLength).toBeLessThan(MAX_TLS_REPORT_BYTES);
    expect(await decodeTlsReport(new Blob([padded]))).toBeNull();
  });
});

describe('TLS report wording', () => {
  it('falls back to the raw value for unknown result types', () => {
    expect(describeTlsResult('new-failure', 'example.com')).toEqual({ label: 'new-failure', explanation: '' });
    expect(describeTlsResult('constructor', '').label).toBe('constructor');
    expect(describeTlsResult('sts-policy-fetch-error', 'example.com').explanation)
      .toContain('https://mta-sts.example.com/.well-known/mta-sts.txt');
  });

  it('names the MTA-STS mode', () => {
    const [policy] = parse(failingTlsReport)!.policies;
    expect(describeTlsPolicy(policy).label).toBe('MTA-STS policy (enforced)');
    expect(describeTlsPolicy({ ...policy, policyLines: ['mode: testing'] }).label)
      .toBe('MTA-STS policy (testing)');
  });

  it.each([
    ['2026-12-22T00:00:00Z', '2026-12-22T23:59:59Z', 'Dec 22, 2026 (UTC)'],
    ['2026-12-22T00:00:00Z', '2026-12-23T00:00:00Z', 'Dec 22, 2026 (UTC)'],
    ['2026-12-22T00:00:00Z', '2026-12-24T23:59:59Z', 'Dec 22 – 24, 2026 (UTC)'],
  ])('formats %s to %s in UTC', (start, end, expected) => {
    expect(formatTlsReportPeriod(Date.parse(start), Date.parse(end), 'en-US').replace(/\s/g, ' '))
      .toBe(expected);
  });

  it('omits an unknown period', () => {
    expect(formatTlsReportPeriod(null, null)).toBe('');
  });
});
