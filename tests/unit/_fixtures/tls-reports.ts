/** Shape of a Google report for a domain without MTA-STS or DANE. */
export const googleTlsReport = {
  'organization-name': 'Google Inc.',
  'date-range': {
    'start-datetime': '2026-12-22T00:00:00Z',
    'end-datetime': '2026-12-22T23:59:59Z',
  },
  'contact-info': 'smtp-tls-reporting@google.com',
  'report-id': '2026-12-22T00:00:00Z_example.com',
  policies: [{
    policy: { 'policy-type': 'no-policy-found', 'policy-domain': 'example.com' },
    summary: { 'total-successful-session-count': 2, 'total-failure-session-count': 0 },
  }],
};

/** Modelled on the RFC 8460 Appendix B example. */
export const failingTlsReport = {
  'organization-name': 'Company-X',
  'date-range': {
    'start-datetime': '2026-12-22T00:00:00Z',
    'end-datetime': '2026-12-22T23:59:59Z',
  },
  'contact-info': 'sts-reporting@company-x.example',
  'report-id': '5065427c-23d3-47ca-b6e0-946ea0e8c4be',
  policies: [{
    policy: {
      'policy-type': 'sts',
      'policy-string': ['version: STSv1', 'mode: enforce', 'mx: *.mail.example.com', 'max_age: 86400'],
      'policy-domain': 'example.com',
      'mx-host': ['*.mail.example.com'],
    },
    summary: { 'total-successful-session-count': 5326, 'total-failure-session-count': 303 },
    'failure-details': [{
      'result-type': 'certificate-expired',
      'sending-mta-ip': '2001:db8:abcd:0012::1',
      'receiving-mx-hostname': 'mx1.mail.example.com',
      'failed-session-count': 100,
    }, {
      'result-type': 'starttls-not-supported',
      'sending-mta-ip': '2001:db8:abcd:0013::1',
      'receiving-mx-hostname': 'mx2.mail.example.com',
      'receiving-ip': '203.0.113.56',
      'failed-session-count': 200,
      'additional-information': 'https://reports.company-x.example/report_info?id=5065427c-23d3#StarttlsNotSupported',
    }, {
      'result-type': 'certificate-expired',
      'sending-mta-ip': '198.51.100.62',
      'receiving-ip': '203.0.113.58',
      'receiving-mx-hostname': 'mx-backup.mail.example.com',
      'failed-session-count': 3,
      'failure-error-code': 'X509_V_ERR_CERT_HAS_EXPIRED',
    }],
  }],
};
