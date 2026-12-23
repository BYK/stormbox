/**
 * SMTP TLS reports (TLS-RPT, RFC 8460): detection, bounded decoding, and
 * the plain-language wording shown for them. Report content is written by
 * a third party, so every field is optional and clamped here.
 */

import type { BodyAttachmentRow } from '../types';

export const MAX_TLS_REPORT_BYTES = 1024 * 1024;
export const MAX_TLS_REPORT_JSON_BYTES = 10 * 1024 * 1024;
export const MAX_TLS_REPORT_POLICIES = 20;
export const MAX_TLS_REPORT_FAILURES = 50;
const MAX_POLICY_LINES = 50;
const MAX_FIELD_LENGTH = 300;

export type TlsReportStatus = 'ok' | 'problems' | 'empty';

export interface TlsReportFailure {
  resultType: string;
  sessions: number;
  sendingIp: string;
  receivingHost: string;
  receivingIp: string;
  reason: string;
  information: string;
}

export interface TlsReportFailureGroup {
  resultType: string;
  sessions: number;
  failures: TlsReportFailure[];
}

export interface TlsReportPolicy {
  type: string;
  domain: string;
  policyLines: string[];
  mxHosts: string[];
  successful: number;
  failed: number;
  failureGroups: TlsReportFailureGroup[];
  omittedFailures: number;
}

export interface TlsReport {
  organization: string;
  contact: string;
  reportId: string;
  start: number | null;
  end: number | null;
  policies: TlsReportPolicy[];
  omittedPolicies: number;
  status: TlsReportStatus;
}

const TLS_REPORT_TYPES = new Set(['application/tlsrpt+gzip', 'application/tlsrpt+json']);
const GENERIC_REPORT_TYPES = new Set([
  'application/gzip',
  'application/x-gzip',
  'application/json',
  'application/octet-stream',
]);
// RFC 8460 §5.1: sender!policy-domain!begin!end[!unique-id].json[.gz]
const TLS_REPORT_FILENAME = /^[^!]+![^!]+!\d+!\d+(?:![^!]+)?\.json(?:\.gz)?$/i;

export function isTlsReportPart(part: BodyAttachmentRow): boolean {
  if (part.size != null) {
    const size = Number(part.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_TLS_REPORT_BYTES) return false;
  }
  const type = String(part.mime_type ?? '').split(';')[0].trim().toLowerCase();
  return TLS_REPORT_TYPES.has(type)
    || (GENERIC_REPORT_TYPES.has(type) && TLS_REPORT_FILENAME.test(String(part.name ?? '').trim()));
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function asText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).trim().slice(0, MAX_FIELD_LENGTH)
    : '';
}

function asCount(value: unknown): number {
  const count = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0;
}

function asTime(value: unknown): number | null {
  const time = Date.parse(asText(value));
  return Number.isNaN(time) ? null : time;
}

/** `policy-string` and `mx-host` appear as either a string or an array. */
function asTextList(value: unknown): string[] {
  return (Array.isArray(value) ? value.slice(0, MAX_POLICY_LINES) : [value])
    .map(asText)
    .filter(Boolean);
}

function parseFailure(value: unknown): TlsReportFailure | null {
  const entry = asObject(value);
  if (!entry) return null;
  return {
    resultType: asText(entry['result-type']).toLowerCase() || 'unknown',
    sessions: asCount(entry['failed-session-count']),
    sendingIp: asText(entry['sending-mta-ip']),
    receivingHost: asText(entry['receiving-mx-hostname']) || asText(entry['receiving-mx-helo']),
    receivingIp: asText(entry['receiving-ip']),
    // The RFC 8460 Appendix B example uses `failure-error-code`.
    reason: asText(entry['failure-reason-code']) || asText(entry['failure-error-code']),
    information: asText(entry['additional-information']),
  };
}

function groupFailures(failures: TlsReportFailure[]): TlsReportFailureGroup[] {
  const groups = new Map<string, TlsReportFailureGroup>();
  for (const failure of failures) {
    const group = groups.get(failure.resultType)
      ?? { resultType: failure.resultType, sessions: 0, failures: [] };
    group.sessions += failure.sessions;
    group.failures.push(failure);
    groups.set(failure.resultType, group);
  }
  return [...groups.values()].sort((a, b) => b.sessions - a.sessions);
}

function parsePolicy(value: unknown): TlsReportPolicy | null {
  const entry = asObject(value);
  const policy = asObject(entry?.policy);
  if (!entry || !policy) return null;
  const summary = asObject(entry.summary) ?? {};
  const details = entry['failure-details'];
  const failures = (Array.isArray(details) ? details : [])
    .map(parseFailure)
    .filter((failure): failure is TlsReportFailure => failure != null)
    .sort((a, b) => b.sessions - a.sessions);
  return {
    type: asText(policy['policy-type']).toLowerCase(),
    domain: asText(policy['policy-domain']),
    policyLines: asTextList(policy['policy-string']),
    mxHosts: asTextList(policy['mx-host']),
    successful: asCount(summary['total-successful-session-count']),
    failed: asCount(summary['total-failure-session-count']),
    failureGroups: groupFailures(failures.slice(0, MAX_TLS_REPORT_FAILURES)),
    omittedFailures: Math.max(0, failures.length - MAX_TLS_REPORT_FAILURES),
  };
}

function policyHasProblems(policy: TlsReportPolicy): boolean {
  return policy.failed > 0 || policy.failureGroups.length > 0;
}

/** Parses RFC 8460 §4.4 JSON; null when the value is not a TLS report. */
export function parseTlsReport(json: string): TlsReport | null {
  let root: JsonObject | null;
  try {
    root = asObject(JSON.parse(json));
  } catch {
    return null;
  }
  if (!root || !Array.isArray(root.policies)) return null;
  const allPolicies = root.policies
    .map(parsePolicy)
    .filter((policy): policy is TlsReportPolicy => policy != null)
    // Policies with problems survive the display cap.
    .sort((a, b) => Number(policyHasProblems(b)) - Number(policyHasProblems(a)));
  if (!allPolicies.length) return null;

  const range = asObject(root['date-range']) ?? {};
  let status: TlsReportStatus = 'empty';
  if (allPolicies.some(policyHasProblems)) status = 'problems';
  else if (allPolicies.some((policy) => policy.successful > 0)) status = 'ok';
  return {
    organization: asText(root['organization-name']),
    contact: asText(root['contact-info']),
    reportId: asText(root['report-id']),
    start: asTime(range['start-datetime']),
    end: asTime(range['end-datetime']),
    policies: allPolicies.slice(0, MAX_TLS_REPORT_POLICIES),
    omittedPolicies: Math.max(0, allPolicies.length - MAX_TLS_REPORT_POLICIES),
    status,
  };
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<string | null> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Decodes an attached report. Compression is taken from the bytes because
 * the declared type and the filename can disagree with them. The inflated
 * size is bounded while streaming.
 */
export async function decodeTlsReport(blob: Blob): Promise<TlsReport | null> {
  if (blob.size > MAX_TLS_REPORT_BYTES) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const source = new Response(bytes).body;
  if (!source) return null;
  try {
    const isGzip = bytes[0] === 0x1f && bytes[1] === 0x8b;
    const json = await readBounded(
      isGzip ? source.pipeThrough(new DecompressionStream('gzip')) : source,
      MAX_TLS_REPORT_JSON_BYTES,
    );
    return json == null ? null : parseTlsReport(json);
  } catch {
    return null;
  }
}

/** RFC 8460 §4.3 result types. */
const RESULT_TYPES: Record<string, { label: string; explanation: string }> = {
  'starttls-not-supported': {
    label: 'Encryption not offered',
    explanation: 'The mail server did not offer STARTTLS, so the connection could not be encrypted.',
  },
  'certificate-host-mismatch': {
    label: 'Certificate name mismatch',
    explanation: 'The mail server’s certificate does not cover its host name.',
  },
  'certificate-expired': {
    label: 'Certificate expired',
    explanation: 'The mail server’s certificate is past its expiry date and needs renewing.',
  },
  'certificate-not-trusted': {
    label: 'Certificate not trusted',
    explanation: 'The certificate was not issued by an authority that the sender trusts.',
  },
  'validation-failure': {
    label: 'Connection check failed',
    explanation: 'The secure connection failed for a reason without its own category.',
  },
  'tlsa-invalid': {
    label: 'DANE record does not match',
    explanation: 'The TLSA record is invalid or does not match the mail server’s certificate.',
  },
  'dnssec-invalid': {
    label: 'DNSSEC check failed',
    explanation: 'The domain’s signed DNS records could not be validated.',
  },
  'dane-required': {
    label: 'DANE required but missing',
    explanation: 'The sender requires DANE, but found no valid TLSA records for the mail server.',
  },
  'sts-policy-fetch-error': {
    label: 'MTA-STS policy could not be downloaded',
    explanation: 'Check that https://mta-sts.<domain>/.well-known/mta-sts.txt is reachable.',
  },
  'sts-policy-invalid': {
    label: 'MTA-STS policy is invalid',
    explanation: 'The policy file was downloaded, but its contents could not be used.',
  },
  'sts-webpki-invalid': {
    label: 'MTA-STS web certificate is invalid',
    explanation: 'The HTTPS certificate of the host that serves the policy file is not valid.',
  },
};

export function describeTlsResult(
  resultType: string,
  domain: string,
): { label: string; explanation: string } {
  const known = Object.hasOwn(RESULT_TYPES, resultType) ? RESULT_TYPES[resultType] : null;
  if (!known) return { label: resultType, explanation: '' };
  return { ...known, explanation: known.explanation.replace('<domain>', domain || '<domain>') };
}

export function describeTlsPolicy(policy: TlsReportPolicy): { label: string; note: string } {
  const failed = policyHasProblems(policy);
  if (policy.type === 'sts') {
    const mode = policy.policyLines
      .map((line) => /^mode\s*:\s*(\w+)/i.exec(line)?.[1].toLowerCase())
      .find(Boolean);
    if (mode === 'enforce') {
      return {
        label: 'MTA-STS policy (enforced)',
        note: failed ? 'Senders do not deliver over a connection that fails this policy.' : '',
      };
    }
    if (mode === 'testing') {
      return {
        label: 'MTA-STS policy (testing)',
        note: 'Failures are only reported in testing mode. They do not block delivery.',
      };
    }
    return { label: 'MTA-STS policy', note: '' };
  }
  if (policy.type === 'tlsa') return { label: 'DANE policy', note: '' };
  if (policy.type === 'no-policy-found') {
    return {
      label: 'No encryption policy found',
      note: 'This sender found no MTA-STS policy or DANE records for the domain, '
        + 'so nothing required it to use encryption.',
    };
  }
  return { label: policy.type || 'Unknown policy', note: '' };
}

/** Reports cover UTC days (RFC 8460 §4.1), so dates are shown in UTC. */
export function formatTlsReportPeriod(
  start: number | null,
  end: number | null,
  locale?: string,
): string {
  const from = start ?? end;
  if (from == null) return '';
  // An end of exactly midnight closes the previous day.
  const to = end == null ? from : Math.max(from, end - 1);
  const format = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' });
  return `${format.formatRange(from, to)} (UTC)`;
}
