/** A list and detail view over records that the caller has already loaded. */
export function recordWorkspace({key, rows, escape, describe, detail}) {
  if (!rows.length) return '';
  const previous = document.querySelector('.record-workspace[data-record-kind="' + key + '"]');
  const previousId = previous?.querySelector('[aria-pressed="true"]')?.dataset.recordId;
  const previousIndex = rows.findIndex(row => String(row.id) === previousId);
  const selectedIndex = Math.max(0, previousIndex);
  const open = previousIndex >= 0 && previous.classList.contains('show-detail');
  const choices = rows.map((row, index) => {
    const {title, subtitle, status} = describe(row);
    const panelId = key + '-record-' + index;
    return '<button class="record-choice" type="button" data-record-choice="' + panelId + '" data-record-id="' + escape(row.id) +
      '" aria-controls="' + panelId +
      '" aria-pressed="' + (index === selectedIndex) + '"><span class="record-choice-copy"><strong>' + escape(title) + '</strong>' +
      (subtitle ? '<small>' + escape(subtitle) + '</small>' : '') + '</span>' + status + '</button>';
  }).join('');
  const panels = rows.map((row, index) => '<div class="record-selection" id="' + key + '-record-' + index +
    '"' + (index === selectedIndex ? '' : ' hidden') + '>' + detail(row) + '</div>').join('');
  return '<section class="record-workspace' + (open ? ' show-detail' : '') + '" data-record-kind="' + key + '" aria-label="记录与原单">' +
    '<div class="record-queue"><p class="record-queue-count">本页 ' + rows.length + ' 条记录</p><div class="record-choices">' +
    choices + '</div></div><div class="record-detail"><button type="button" class="button record-queue-back" data-record-back>返回队列</button>' +
    panels + '</div></section>';
}

export function handleRecordWorkspaceClick(event) {
  const trigger = event.target.closest('[data-record-choice], [data-record-back]');
  if (!trigger) return;
  const workspace = trigger.closest('.record-workspace');
  if (!workspace) return;
  const choices = [...workspace.querySelectorAll('[data-record-choice]')];
  if (trigger.hasAttribute('data-record-back')) {
    workspace.classList.remove('show-detail');
    choices.find(choice => choice.getAttribute('aria-pressed') === 'true')?.focus();
    return;
  }
  const active = trigger.dataset.recordChoice;
  for (const choice of choices) choice.setAttribute('aria-pressed', String(choice === trigger));
  for (const detail of workspace.querySelectorAll('.record-selection')) detail.hidden = detail.id !== active;
  workspace.classList.add('show-detail');
  const back = workspace.querySelector('[data-record-back]');
  if (back.getClientRects().length) back.focus();
}
