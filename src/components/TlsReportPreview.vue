<script setup lang="ts">
import { computed } from 'vue';
import { ShieldAlert, ShieldCheck, ShieldQuestionMark, X } from '@lucide/vue';

import {
  describeTlsPolicy,
  describeTlsResult,
  formatTlsReportPeriod,
} from '../utils/tls-report';
import type { TlsReport, TlsReportFailure } from '../utils/tls-report';
import AppIconButton from './AppIconButton.vue';

const props = defineProps<{
  report: TlsReport;
}>();

const emit = defineEmits<{
  hide: [];
}>();

const STATUS = {
  ok: { icon: ShieldCheck, text: 'No encryption problems reported' },
  problems: { icon: ShieldAlert, text: 'Encryption problems reported' },
  empty: { icon: ShieldQuestionMark, text: 'No connections in this report' },
};

const status = computed(() => STATUS[props.report.status]);
const domains = computed(() => (
  [...new Set(props.report.policies.map((policy) => policy.domain).filter(Boolean))]
));
const title = computed(() => (
  domains.value.length === 1
    ? `${status.value.text} for ${domains.value[0]}`
    : status.value.text
));
const source = computed(() => [
  `TLS report from ${props.report.organization || 'an unnamed sender'}`,
  formatTlsReportPeriod(props.report.start, props.report.end),
].filter(Boolean).join(' · '));
const policies = computed(() => props.report.policies.map((policy) => ({
  ...policy,
  ...describeTlsPolicy(policy),
  failureGroups: policy.failureGroups.map((group) => ({
    ...group,
    ...describeTlsResult(group.resultType, policy.domain),
  })),
})));

const numberFormat = new Intl.NumberFormat();

function connections(count: number): string {
  return `${numberFormat.format(count)} ${count === 1 ? 'connection' : 'connections'}`;
}

function failureFacts(failure: TlsReportFailure): Array<[string, string]> {
  const server = [failure.receivingHost, failure.receivingIp && `(${failure.receivingIp})`]
    .filter(Boolean).join(' ');
  return ([
    ['Mail server', server],
    ['Sent from', failure.sendingIp],
    ['Reason', failure.reason],
    ['More information', failure.information],
  ] as Array<[string, string]>).filter(([, value]) => value);
}
</script>

<template>
  <section class="tls-report" :class="`tls-report--${report.status}`" aria-label="TLS report">
    <header class="tls-report__header">
      <component :is="status.icon" class="tls-report__icon" :size="22" :stroke-width="1.75" aria-hidden="true" />
      <div class="tls-report__heading">
        <h3>{{ title }}</h3>
        <p>{{ source }}</p>
      </div>
      <AppIconButton title="Hide TLS report" aria-label="Hide TLS report" @click="emit('hide')">
        <X :size="16" :stroke-width="1.75" />
      </AppIconButton>
    </header>

    <section v-for="(policy, index) in policies" :key="index" class="tls-report__policy">
      <h4>
        {{ policy.label }}
        <span v-if="policy.domain && domains.length > 1" class="tls-report__domain">{{ policy.domain }}</span>
      </h4>
      <dl class="tls-report__counts">
        <div>
          <dt>Encrypted</dt>
          <dd>{{ connections(policy.successful) }}</dd>
        </div>
        <div :class="{ 'tls-report__count--failed': policy.failed > 0 }">
          <dt>Failed</dt>
          <dd>{{ connections(policy.failed) }}</dd>
        </div>
      </dl>
      <p v-if="policy.note" class="tls-report__note">{{ policy.note }}</p>

      <ul v-if="policy.failureGroups.length" class="tls-report__failures">
        <li v-for="group in policy.failureGroups" :key="group.resultType">
          <p class="tls-report__failure-title">
            <strong>{{ group.label }}</strong>
            <span v-if="group.sessions">{{ connections(group.sessions) }}</span>
          </p>
          <p v-if="group.explanation" class="tls-report__note">{{ group.explanation }}</p>
          <template v-for="(failure, failureIndex) in group.failures" :key="failureIndex">
            <dl v-if="failureFacts(failure).length" class="tls-report__facts">
              <template v-for="[label, value] in failureFacts(failure)" :key="label">
                <dt>{{ label }}</dt>
                <dd>{{ value }}</dd>
              </template>
              <template v-if="group.failures.length > 1 && failure.sessions">
                <dt>Failed</dt>
                <dd>{{ connections(failure.sessions) }}</dd>
              </template>
            </dl>
          </template>
        </li>
      </ul>
      <p v-if="policy.omittedFailures" class="tls-report__note">
        {{ numberFormat.format(policy.omittedFailures) }} more failure entries are in the attached file.
      </p>
    </section>
    <p v-if="report.omittedPolicies" class="tls-report__note tls-report__policy">
      {{ numberFormat.format(report.omittedPolicies) }} more policies are in the attached file.
    </p>

    <details class="tls-report__details">
      <summary>Report details</summary>
      <dl class="tls-report__facts">
        <template v-if="report.reportId"><dt>Report ID</dt><dd>{{ report.reportId }}</dd></template>
        <template v-if="report.contact"><dt>Contact</dt><dd>{{ report.contact }}</dd></template>
        <template v-for="(policy, index) in policies" :key="index">
          <template v-if="policy.mxHosts.length"><dt>Mail servers</dt><dd>{{ policy.mxHosts.join(', ') }}</dd></template>
          <template v-if="policy.policyLines.length">
            <dt>Policy</dt>
            <dd class="tls-report__policy-text">{{ policy.policyLines.join('\n') }}</dd>
          </template>
        </template>
      </dl>
      <p class="tls-report__note">
        Mail providers send these reports so you can see whether their servers reach your domain over encrypted connections.
      </p>
    </details>
  </section>
</template>

<style scoped>
.tls-report {
  --tls-report-status: var(--muted);
  min-width: 0;
  margin: 12px var(--message-content-trailing-inset) 4px var(--message-content-inset);
  border: 1px solid var(--card-border);
  border-radius: 8px;
  color: var(--text);
  font-size: 13px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.tls-report--ok { --tls-report-status: var(--colour-ti-success); }
.tls-report--problems { --tls-report-status: var(--error-fg); }

.tls-report__header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 6px 10px 14px;
}
.tls-report__icon { flex: 0 0 auto; color: var(--tls-report-status); }
.tls-report__heading { flex: 1; min-width: 0; }
.tls-report h3,
.tls-report h4,
.tls-report p,
.tls-report dl,
.tls-report dd { margin: 0; }
.tls-report h3 { font-size: 15px; font-weight: 600; }
.tls-report h4 { font-size: 13px; font-weight: 600; }
.tls-report__heading p,
.tls-report__note,
.tls-report__domain { color: var(--muted); }
.tls-report__domain { margin-inline-start: 4px; font-weight: 400; }

.tls-report__policy,
.tls-report__details {
  padding: 10px 14px;
  border-top: 1px solid var(--border);
}
.tls-report__policy { display: grid; gap: 6px; }

.tls-report__counts { display: flex; flex-wrap: wrap; gap: 4px 28px; }
.tls-report__counts div { display: flex; gap: 6px; }
.tls-report__counts dt,
.tls-report__facts dt { color: var(--muted); }
.tls-report__counts dd { font-variant-numeric: tabular-nums; }
.tls-report__count--failed dd { color: var(--error-fg); font-weight: 600; }

.tls-report__failures { display: grid; gap: 12px; margin: 0; padding: 4px 0 0; list-style: none; }
.tls-report__failures li {
  min-width: 0;
  padding-inline-start: 10px;
  border-inline-start: 2px solid var(--error-fg);
}
.tls-report__failure-title { display: flex; flex-wrap: wrap; gap: 0 10px; }
.tls-report__failure-title span { color: var(--muted); }

.tls-report__facts {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 2px 12px;
}
.tls-report__failures .tls-report__facts { margin-top: 6px; }
.tls-report__policy-text { white-space: pre-line; }

.tls-report__details summary { color: var(--muted); cursor: pointer; }
.tls-report__details[open] summary { margin-bottom: 8px; }
.tls-report__details .tls-report__note { margin-top: 8px; }
</style>
