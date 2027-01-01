// @vitest-environment happy-dom

import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import TlsReportPreview from '../../../src/components/TlsReportPreview.vue';
import { parseTlsReport } from '../../../src/utils/tls-report';
import { failingTlsReport, googleTlsReport } from '../_fixtures/tls-reports';

function mountReport(value: unknown) {
  return mount(TlsReportPreview, { props: { report: parseTlsReport(JSON.stringify(value))! } });
}

describe('TlsReportPreview', () => {
  it('leads with the result and explains a missing policy', () => {
    const wrapper = mountReport(googleTlsReport);
    expect(wrapper.get('h3').text()).toBe('No encryption problems reported for example.com');
    expect(wrapper.text()).toContain('TLS report from Google Inc.');
    expect(wrapper.text()).toContain('No encryption policy found');
    expect(wrapper.get('.tls-report__counts').text()).toMatch(/Encrypted\s*2 connections\s*Failed\s*0 connections/);
    expect(wrapper.find('.tls-report__failures').exists()).toBe(false);
  });

  it('lists each failure type with its affected servers', () => {
    const wrapper = mountReport(failingTlsReport);
    expect(wrapper.get('h3').text()).toBe('Encryption problems reported for example.com');
    const groups = wrapper.findAll('.tls-report__failures > li');
    expect(groups).toHaveLength(2);
    expect(groups[0].text()).toContain('Encryption not offered');
    expect(groups[0].text()).toContain('mx2.mail.example.com (203.0.113.56)');
    expect(groups[1].text()).toContain('Certificate expired');
    expect(groups[1].text()).toContain('103 connections');
    expect(groups[1].text()).toContain('3 connections');
  });

  it('renders report values as text, without links or markup', () => {
    const wrapper = mountReport({
      ...failingTlsReport,
      'organization-name': '<img src=x onerror=alert(1)>',
    });
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('a').exists()).toBe(false);
    expect(wrapper.text()).toContain('<img src=x onerror=alert(1)>');
  });

  it('emits hide', async () => {
    const wrapper = mountReport(googleTlsReport);
    await wrapper.get('button[aria-label="Hide TLS report"]').trigger('click');
    expect(wrapper.emitted('hide')).toHaveLength(1);
  });
});
