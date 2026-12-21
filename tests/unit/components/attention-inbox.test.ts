// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';

import AttentionInbox from '../../../src/components/AttentionInbox.vue';
import { browserTriageMessageKey } from '../../../src/triage/browser-model';
import type { TriageBundle } from '../../../src/triage/smart-sort';

const receivedAt = new Date(2026, 10, 18, 14, 0).getTime();

function bundle(id: string, status: TriageBundle['status'], subject: string): TriageBundle {
  const leading = {
    message: { id, accountId: 1, receivedAt, subject },
    classification: { disposition: 'action' as const, reason: 'Explicit request', baseScore: 80 },
  };
  return {
    id,
    accountId: 1,
    messages: [leading],
    leading,
    status,
    reason: 'Explicit request',
    priority: 'P0',
    score: 80,
    latestAt: receivedAt,
    aliases: [id],
    resolved: [],
  };
}

afterEach(() => vi.useRealTimers());

describe('AttentionInbox', () => {
  it('mounts long lists in pages while counts and select all cover every bundle', async () => {
    const bundles = Array.from({ length: 100 }, (_, index) => bundle(`m${index}`, 'action', `Subject ${index}`));
    const wrapper = mount(AttentionInbox, { props: { bundles } });
    expect(wrapper.findAll('.attention-inbox__bundle')).toHaveLength(40);
    expect(wrapper.get('[aria-pressed="true"]').attributes('aria-label')).toBe('Attention 100');
    await wrapper.get('.attention-inbox').trigger('keydown', { key: 'a', ctrlKey: true });
    expect(wrapper.text()).toContain('100');
    await wrapper.setProps({ openBundleId: 'm70' });
    expect(wrapper.findAll('.attention-inbox__bundle').length).toBeGreaterThan(70);
  });

  it('leaves the default classification reason out of the row', () => {
    const uncertain = { ...bundle('maybe', 'uncertain', 'Hello'), reason: 'May need your attention' };
    expect(mount(AttentionInbox, { props: { bundles: [uncertain] } }).text()).not.toContain('May need your attention');
  });

  it('preserves the filter bar while grouping active, routine, and handled bundles', async () => {
    const wrapper = mount(AttentionInbox, {
      props: {
        bundles: [
          bundle('req', 'action', 'Approval requested'),
          bundle('maybe', 'uncertain', 'Can you check?'),
          bundle('status', 'update', 'Price update'),
          bundle('accepted', 'done', 'Already approved'),
          bundle('later', 'snoozed', 'Discuss next week'),
        ],
        rows: new Map([[browserTriageMessageKey({ id: 'req', accountId: 1 }), {
          id: 'req', subject: 'Approval requested', to_text: 'Burak <ben@example.org>',
        }]]),
      },
    });

    const filters = wrapper.get('[role="group"][aria-label="Smart Inbox filters"]');
    const [attention, updates, handled] = filters.findAll('button');
    expect(filters.findAll('.attention-inbox__filter-label').map((label) => label.text())).toEqual(['Attention', 'Updates', 'Done']);
    expect(attention.attributes('aria-label')).toBe('Attention 2');
    expect(handled.attributes('aria-label')).toBe('Done 2');
    expect(attention.attributes('aria-pressed')).toBe('true');
    expect(wrapper.text()).toContain('Approval requested');
    expect(wrapper.text()).toContain('Can you check?');
    expect(wrapper.text()).toContain('ben@example.org');
    expect(wrapper.text()).not.toContain('Price update');

    await wrapper.setProps({ error: 'Could not refresh. Showing saved mail.' });
    expect(wrapper.get('.attention-inbox__header [role="status"]').text()).toContain('Showing saved mail.');
    expect(wrapper.get('.attention-inbox__scroll').text()).not.toContain('Showing saved mail.');
    expect(wrapper.get('[aria-label="Sync error details"][role="group"]').text()).toContain('Showing saved mail.');

    await updates.trigger('click');
    expect(wrapper.text()).toContain('Price update');
    expect(wrapper.text()).not.toContain('Approval requested');
    await handled.trigger('click');
    expect(wrapper.text()).toContain('Already approved');
    expect(wrapper.text()).toContain('Discuss next week');
    expect(wrapper.get('[aria-label="Smart Inbox filters"]').element).toBe(filters.element);
    await wrapper.setProps({ bundles: [], searchActive: true });
    expect(wrapper.get('.attention-inbox__status').text()).toBe('No matches in downloaded messages.');
  });

  it('opens a conversation from its head and just one message from an expanded child', async () => {
    const request = bundle('req', 'action', 'Review these changes');
    const reply = bundle('reply', 'update', 'RE: Review these changes').leading;
    reply.message.receivedAt += 30_000;
    const followup = bundle('progress', 'update', 'Progress update').leading;
    followup.message.receivedAt += 60_000;
    request.messages.unshift(followup, reply);
    request.latestAt = followup.message.receivedAt;
    const wrapper = mount(AttentionInbox, { attachTo: document.body, props: { bundles: [request] } });

    const head = wrapper.get('[aria-label^="Open conversation"]');
    expect(head.attributes('aria-label')).toContain('Review these changes');
    await head.trigger('click');
    const expand = wrapper.get('.msg-list__conversation-count');
    const members = wrapper.get('[aria-label="Messages in bundle"]');
    expect(expand.attributes('aria-label')).toBe('Show conversation messages');
    expect(expand.text()).toBe('3');
    const row = head.element.closest('.msg-list__item');
    expect(expand.element.closest('.msg-list__item')).toBe(row);
    expect(row?.nextElementSibling).toBe(members.element);
    expect(expand.attributes('aria-controls')).toBe(members.attributes('id'));
    expect(members.isVisible()).toBe(false);
    await expand.trigger('click');
    expect(expand.attributes('aria-expanded')).toBe('true');
    expect(expand.attributes('aria-label')).toBe('Hide conversation messages');
    expect(expand.text()).toBe('3');
    expect(members.isVisible()).toBe(true);
    expect(wrapper.findAll('.msg-list__subject').map((subject) => subject.text()))
      .toEqual(['Review these changes', 'Progress update']);
    expect(row?.querySelector('.msg-list__from-label')?.textContent).toBeTruthy();
    const [older, repeated, child] = members.findAll('[aria-label^="Open message"]');
    expect(older.attributes('aria-label')).toContain('Review these changes');
    expect(repeated.attributes('aria-label')).toContain('RE: Review these changes');
    expect(child.attributes('aria-label')).toContain('Progress update');
    await child.trigger('click');

    expect(wrapper.emitted('open-bundle')).toEqual([[request, head.element]]);
    expect(wrapper.emitted('open')).toEqual([[followup.message, child.element]]);
    wrapper.unmount();
  });

  it('uses Inbox row markup and dispatches the Attention actions independently of open', async () => {
    const request = bundle('relay-uid', 'action', 'Please review');
    const message = request.leading.message;
    const key = browserTriageMessageKey(message);
    const wrapper = mount(AttentionInbox, {
      props: {
        bundles: [request],
        rows: new Map([[key, {
          id: message.id, from_text: 'Work sender <sender@example.org>',
          subject: message.subject, preview: 'Message preview', received_at: receivedAt,
          is_seen: 0, is_flagged: 1,
        }]]),
      },
    });

    const row = wrapper.get('.attention-inbox__bundle');
    expect(row.classes()).toContain('is-unread');
    expect(row.get('.msg-list__from').text()).toBe('Work sender');
    expect(row.get('.msg-list__subject').text()).toBe('Please review');
    expect(row.get('.msg-list__preview').text()).toContain('Message preview');
    expect(row.get('.msg-list__avatar').classes()).toContain('msg-list__avatar--unread');
    expect(row.get('.msg-list__item').classes()).toContain('msg-list__item--with-controls');
    expect(row.findAll('.msg-list__row-controls')).toHaveLength(1);
    expect(row.find('.msg-list__unread-dot').exists()).toBe(false);
    expect(row.get('.msg-list__open').attributes('aria-label')).toMatch(/, unread$/);

    const trigger = row.get('summary[aria-label="Message actions"]');
    expect(row.findAll('summary')).toHaveLength(1);
    expect(row.findAll('.msg-list__star')).toHaveLength(1);
    expect(row.find('.msg-list__actions').exists()).toBe(false);
    await trigger.trigger('click');
    const star = row.get('button[aria-label="Unstar"]');
    expect(star.attributes('aria-checked')).toBe('true');
    await star.trigger('click');
    await trigger.trigger('click');
    await row.findAll('button').find((button) => button.text() === 'Mark as read')?.trigger('click');
    expect(row.findAll('.attention-row-actions--quick > button').map((button) => button.attributes('aria-label')))
      .toEqual(['Delete', 'Snooze', 'Mark done']);
    await row.get('button[aria-label="Delete"]').trigger('click');
    expect(wrapper.emitted('bundle-action')).toEqual([
      [request, { type: 'star', value: false }],
      [request, { type: 'seen', value: true }],
      [request, { type: 'trash' }],
    ]);
    expect(wrapper.emitted('open')).toBeUndefined();
    await wrapper.setProps({ disabledActions: new Set([key]) });
    expect(star.attributes('disabled')).toBe('');
    expect(row.get('button[aria-label="Mark done"]').attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });

  it('reflects member flags on the head and leaves expanded actions scoped to one message', async () => {
    const request = bundle('req', 'action', 'Please review');
    const followup = bundle('progress', 'update', 'Progress').leading;
    request.messages.push(followup);
    const wrapper = mount(AttentionInbox, {
      props: {
        bundles: [request],
        rows: new Map(request.messages.map(({ message }, index) => [browserTriageMessageKey(message), {
          id: message.id, subject: message.subject, is_seen: 1 - index, is_flagged: index,
        }])),
      },
    });
    const head = wrapper.get('.attention-inbox__bundle > .msg-list__row-content > .msg-list__item');
    expect(wrapper.get('.attention-inbox__bundle').classes()).toContain('is-unread');
    expect(head.get('[aria-label="Unstar"]').attributes('aria-checked')).toBe('true');
    const markRead = head.findAll('button').find((button) => button.text() === 'Mark as read')!;
    await markRead.trigger('click');
    await wrapper.get('.msg-list__conversation-count').trigger('click');
    const child = wrapper.get('[aria-label="Messages in bundle"] li:has([aria-label^="Open message: Please review"])');
    await child.get('[aria-label="Star"]').trigger('click');

    expect(wrapper.emitted('bundle-action')).toEqual([[request, { type: 'seen', value: true }]]);
    expect(wrapper.emitted('message-action')).toEqual([[request.leading.message, { type: 'star', value: true }]]);
    wrapper.unmount();
  });

  it('selects a whole bundle, keeps a child deselected when collapsed, and scopes bulk actions to the other message', async () => {
    const request = bundle('req', 'action', 'Please review');
    const followup = bundle('progress', 'update', 'Follow-up').leading;
    request.messages.push(followup);
    const wrapper = mount(AttentionInbox, { props: { bundles: [request] } });

    const head = wrapper.get<HTMLInputElement>('input[aria-label^="Select conversation"]');
    await head.trigger('click');
    expect(head.element.checked).toBe(true);
    expect(wrapper.text()).toContain('2 selected');
    expect(wrapper.emitted('open-bundle')).toBeUndefined();

    const expander = wrapper.get('button[aria-controls]');
    await expander.trigger('click');
    const children = wrapper.get('[aria-label="Messages in bundle"]');
    const member = children.get<HTMLInputElement>('input[aria-label^="Select message: Follow-up"]');
    await member.trigger('click');
    expect(head.element.checked).toBe(false);
    expect(head.element.indeterminate).toBe(true);
    expect(member.element.checked).toBe(false);
    await expander.trigger('click');
    await expander.trigger('click');
    expect(member.element.checked).toBe(false);
    expect(wrapper.text()).toContain('1 selected');

    const actions = wrapper.get('[aria-label="Selection actions"]');
    await actions.get('[aria-label="Star"]').trigger('click');
    await actions.get('[aria-label="Mark as unread"]').trigger('click');
    await actions.get('[aria-label="Move to Trash"]').trigger('click');
    expect(wrapper.emitted('selection-action')).toEqual([
      [[request.leading.message], { type: 'star', value: true }],
      [[request.leading.message], { type: 'seen', value: false }],
      [[request.leading.message], { type: 'trash' }],
    ]);
    await actions.get('[aria-label="Clear selection"]').trigger('click');
    expect(head.element.indeterminate).toBe(false);
    expect(wrapper.find('[aria-label="Smart Inbox filters"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('preserves the selection anchor when a preceding bundle expands', async () => {
    const first = bundle('first', 'action', 'Earlier conversation');
    first.messages.push(bundle('reply', 'action', 'Earlier reply').leading);
    const anchor = bundle('anchor', 'action', 'Anchor');
    const last = bundle('last', 'action', 'Last');
    const wrapper = mount(AttentionInbox, { props: { bundles: [first, anchor, last] } });

    await wrapper.get('input[aria-label^="Select message: Anchor"]').trigger('click');
    await wrapper.get('button[aria-controls]').trigger('click');
    await wrapper.get('input[aria-label^="Select message: Last"]').trigger('click', { shiftKey: true });
    await wrapper.get('[aria-label="Selection actions"] [aria-label="Move to Trash"]').trigger('click');

    expect(wrapper.emitted('selection-action')).toEqual([[[anchor.leading.message, last.leading.message], { type: 'trash' }]]);
    wrapper.unmount();
  });

  it('reports snooze, restores keyboard focus, and offers restore for handled mail', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(receivedAt);
    const request = bundle('req', 'action', 'Please follow up');
    const wrapper = mount(AttentionInbox, {
      attachTo: document.body,
      props: {
        bundles: [request],
        onSnooze: (value, until) => {
          void wrapper.setProps({ bundles: [{ ...value, status: 'snoozed', snoozedUntil: until }] });
        },
      },
    });

    await wrapper.get('button[aria-label="Snooze"]').trigger('click');
    const dialog = document.querySelector<HTMLElement>('.attention-snooze')!;
    expect(dialog).toBeTruthy();
    dialog.querySelector<HTMLButtonElement>('button[aria-label="1 hour"]')!.click();
    await nextTick();

    expect(wrapper.emitted('snooze')).toEqual([[request, receivedAt + 60 * 60 * 1000]]);
    expect(document.activeElement).toBe(wrapper.get('[aria-pressed="true"]').element);

    await wrapper.get('[aria-label="Smart Inbox filters"]').findAll('button')[2].trigger('click');
    expect(wrapper.text()).toContain('Snoozed until');
    await wrapper.get('button[aria-label="Cancel snooze"]').trigger('click');
    expect(wrapper.emitted('restore')).toEqual([[{ ...request, status: 'snoozed', snoozedUntil: receivedAt + 60 * 60 * 1000 }]]);
    wrapper.unmount();
  });
});
