import {
  DEFAULT_FOLLOWUP_OFFSET_HOURS,
  EMAIL_PLACEHOLDERS,
  EMAIL_TYPES,
  EMAIL_TYPE_META,
  buildSamplePreviewContext,
  computeDefaultEmailSchedules,
  getDefaultEmailTemplates,
  renderEmailTemplate,
} from '../email-templates.js';
import { closeModal, openModal, statusBadge } from '../ui.js';
import {
  clearElement,
  el,
  formatDateTime,
  romeDateTimeLocalToUtcIso,
  utcIsoToRomeDateTimeLocal,
} from '../utils.js';

export function createPreCreationEmailsEditor({
  getDraftEventSnapshot,
  getDeadlineUtcIso,
  deadlineInput,
} = {}) {
  const defaults = getDefaultEmailTemplates();
  const fieldErrors = new Map();
  const controllers = new Map();

  const openPreviewModal = ({
    emailType,
    subjectTemplate,
    bodyTemplate,
    unconfirmedTemplate,
  }) => {
    const meta = EMAIL_TYPE_META[emailType] || { label: 'Email evento', hasVariants: false };
    const snapshot =
      typeof getDraftEventSnapshot === 'function' ? getDraftEventSnapshot() : {};
    const siteOriginUrl = `${window.location.origin}${window.location.pathname}`;
    const blocks = [];

    const renderBlock = (title, ctx) => {
      const renderedSubject = renderEmailTemplate(subjectTemplate, ctx);
      const rawBody =
        meta.hasVariants && ctx.participation_status !== 'Confermato'
          ? unconfirmedTemplate
          : bodyTemplate;
      const renderedBody = renderEmailTemplate(rawBody, ctx);

      return el(
        'div',
        { className: 'email-preview-block stack-sm' },
        title ? el('span', { className: 'kv-label', textContent: title }) : null,
        el(
          'div',
          { className: 'email-preview-subject small' },
          el('strong', { textContent: 'Oggetto: ' }),
          el('span', { textContent: renderedSubject }),
        ),
        el('pre', { className: 'email-preview-body', textContent: renderedBody }),
      );
    };

    if (meta.hasVariants) {
      blocks.push(
        renderBlock(
          'Variante: Studente «Confermato»',
          buildSamplePreviewContext({
            event: snapshot.event,
            requirements: snapshot.requirements,
            siteUrl: siteOriginUrl,
            confirmed: true,
          }),
        ),
        renderBlock(
          'Variante: Studente «Non confermato»',
          buildSamplePreviewContext({
            event: snapshot.event,
            requirements: snapshot.requirements,
            siteUrl: siteOriginUrl,
            confirmed: false,
          }),
        ),
      );
    } else {
      blocks.push(
        renderBlock(
          'Anteprima con i dati attuali del modulo (esempio: Mario Rossi)',
          buildSamplePreviewContext({
            event: snapshot.event,
            requirements: snapshot.requirements,
            siteUrl: siteOriginUrl,
            confirmed: false,
          }),
        ),
      );
    }

    openModal({
      title: `Anteprima — ${meta.label}`,
      body: [
        el('p', {
          className: 'muted small no-margin',
          textContent:
            'Anteprima generata in tempo reale dai campi del modulo e con uno studente di esempio (Mario Rossi). Gli invii reali calcolano stato di adesione, documenti e pagamento al momento della spedizione.',
        }),
        ...blocks,
      ],
      actions: [
        {
          label: 'Chiudi',
          variant: 'primary',
          onClick: closeModal,
        },
      ],
    });
  };

  const makeErrorSlot = (key) => {
    const slot = el('span', { className: 'field-error hidden' });
    fieldErrors.set(key, slot);
    return slot;
  };

  const cards = [];

  for (const emailType of EMAIL_TYPES) {
    const meta = EMAIL_TYPE_META[emailType];
    const tpl = defaults[emailType];

    const summaryBadgeSlot = el('span', { className: 'email-draft-summary-meta' });
    const enabledCheckbox = el('input', {
      id: `draft-email-enabled-${emailType}`,
      type: 'checkbox',
      checked: true,
    });
    const sendNowCheckbox =
      emailType === 'creation'
        ? el('input', {
            id: 'draft-email-send-now-creation',
            type: 'checkbox',
            checked: true,
          })
        : null;
    const sendNowRow = sendNowCheckbox
      ? el(
          'label',
          { className: 'check-row', for: 'draft-email-send-now-creation' },
          sendNowCheckbox,
          el('span', { textContent: "Invia subito alla creazione dell'evento" }),
        )
      : null;

    const sendAtInput = el('input', {
      id: `draft-email-send-at-${emailType}`,
      type: 'datetime-local',
      className: 'input',
      value: '',
    });
    const realignBtn =
      emailType !== 'creation'
        ? el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-sm hidden',
            textContent:
              emailType === 'followup'
                ? `Riallinea a +${DEFAULT_FOLLOWUP_OFFSET_HOURS}h`
                : 'Riallinea alla scadenza',
          })
        : null;

    const sendAtField = el(
      'div',
      { className: 'field' },
      el(
        'div',
        { className: 'row-between' },
        el('label', {
          className: 'field-label',
          for: `draft-email-send-at-${emailType}`,
          textContent: 'Data e ora di invio (ora italiana, Europe/Rome)',
        }),
        realignBtn,
      ),
      sendAtInput,
      makeErrorSlot(`${emailType}.send_at`),
    );

    const subjectInput = el('input', {
      id: `draft-email-subject-${emailType}`,
      type: 'text',
      className: 'input',
      maxLength: 200,
      value: tpl.subject,
    });
    const bodyInput = el('textarea', {
      id: `draft-email-body-${emailType}`,
      className: 'textarea email-body-textarea',
      rows: 7,
      maxLength: 10000,
      value: tpl.body_text,
    });
    const unconfirmedInput = meta.hasVariants
      ? el('textarea', {
          id: `draft-email-body-unconfirmed-${emailType}`,
          className: 'textarea email-body-textarea',
          rows: 7,
          maxLength: 10000,
          value: tpl.body_unconfirmed_text || '',
        })
      : null;

    let manuallyEditedSchedule = false;
    let activeEditorInput = bodyInput;
    for (const inputNode of [subjectInput, bodyInput, unconfirmedInput].filter(Boolean)) {
      inputNode.addEventListener('focus', () => {
        activeEditorInput = inputNode;
      });
    }

    const updateSummary = () => {
      clearElement(summaryBadgeSlot);
      if (!enabledCheckbox.checked) {
        summaryBadgeSlot.appendChild(statusBadge('Disattivata', 'neutral'));
        return;
      }
      if (emailType === 'creation' && sendNowCheckbox?.checked) {
        summaryBadgeSlot.appendChild(statusBadge('Attiva · invio immediato', 'info'));
        return;
      }
      const utc = romeDateTimeLocalToUtcIso(sendAtInput.value);
      const formatted = utc ? formatDateTime(utc) : '—';
      if (formatted !== '—') {
        summaryBadgeSlot.appendChild(statusBadge(`Attiva · ${formatted}`, 'info'));
      } else if (emailType === 'followup') {
        summaryBadgeSlot.appendChild(
          statusBadge(`Attiva · +${DEFAULT_FOLLOWUP_OFFSET_HOURS}h dalla scadenza`, 'info'),
        );
      } else if (emailType === 'deadline') {
        summaryBadgeSlot.appendChild(statusBadge('Attiva · alla scadenza', 'info'));
      } else {
        summaryBadgeSlot.appendChild(statusBadge('Attiva · programmata', 'info'));
      }
    };

    const syncVisibility = () => {
      const enabled = enabledCheckbox.checked;
      if (sendNowRow) {
        sendNowRow.classList.toggle('hidden', !enabled);
      }
      const showSendAt =
        enabled && (emailType !== 'creation' || !sendNowCheckbox?.checked);
      sendAtField.classList.toggle('hidden', !showSendAt);
      if (realignBtn) {
        realignBtn.classList.toggle('hidden', !enabled || !manuallyEditedSchedule);
      }
      updateSummary();
    };

    const syncFromDeadline = () => {
      if (emailType === 'creation' || manuallyEditedSchedule) {
        updateSummary();
        return;
      }
      const deadlineIso =
        typeof getDeadlineUtcIso === 'function' ? getDeadlineUtcIso() : '';
      if (!deadlineIso) {
        sendAtInput.value = '';
        updateSummary();
        return;
      }
      try {
        const schedules = computeDefaultEmailSchedules(deadlineIso);
        sendAtInput.value = utcIsoToRomeDateTimeLocal(schedules[emailType]);
      } catch {
        // Keep previous value when deadline input is temporarily incomplete.
      }
      updateSummary();
    };

    if (realignBtn) {
      realignBtn.addEventListener('click', () => {
        manuallyEditedSchedule = false;
        syncFromDeadline();
        syncVisibility();
      });
    }

    sendAtInput.addEventListener('input', () => {
      if (emailType !== 'creation') {
        manuallyEditedSchedule = true;
      }
      syncVisibility();
    });
    sendAtInput.addEventListener('change', () => {
      if (emailType !== 'creation') {
        manuallyEditedSchedule = true;
      }
      syncVisibility();
    });

    enabledCheckbox.addEventListener('change', syncVisibility);
    if (sendNowCheckbox) {
      sendNowCheckbox.addEventListener('change', syncVisibility);
    }

    const placeholderDetails = el(
      'details',
      { className: 'email-placeholders-details' },
      el('summary', {
        className: 'small muted',
        textContent: 'Segnaposto supportati (clicca per inserirlo nel campo attivo)',
      }),
      el(
        'div',
        { className: 'email-placeholder-list' },
        EMAIL_PLACEHOLDERS.map((ph) =>
          el(
            'button',
            {
              type: 'button',
              className: 'placeholder-chip',
              title: ph.description,
              onClick: () => {
                if (!activeEditorInput) return;
                const start = activeEditorInput.selectionStart ?? activeEditorInput.value.length;
                const end = activeEditorInput.selectionEnd ?? start;
                const val = activeEditorInput.value;
                activeEditorInput.value = val.slice(0, start) + ph.token + val.slice(end);
                activeEditorInput.focus();
                const caret = start + ph.token.length;
                activeEditorInput.setSelectionRange?.(caret, caret);
              },
            },
            el('code', { className: 'mono', textContent: ph.token }),
            el('span', { className: 'small muted', textContent: ph.label }),
          ),
        ),
      ),
    );

    const detailsEl = el(
      'details',
      {
        className: 'email-draft-details',
        open: emailType === 'creation' ? true : undefined,
      },
      el(
        'summary',
        { className: 'email-draft-summary' },
        el('span', { className: 'section-subtitle', textContent: meta.label }),
        summaryBadgeSlot,
      ),
      el(
        'div',
        { className: 'email-draft-body stack-sm' },
        el('p', { className: 'muted small no-margin', textContent: meta.description }),
        el(
          'label',
          { className: 'check-row', for: `draft-email-enabled-${emailType}` },
          enabledCheckbox,
          el('span', { textContent: 'Email automatica abilitata' }),
        ),
        sendNowRow,
        sendAtField,
        el(
          'div',
          { className: 'field' },
          el('label', {
            className: 'field-label',
            for: `draft-email-subject-${emailType}`,
            textContent: 'Oggetto',
          }),
          subjectInput,
          makeErrorSlot(`${emailType}.subject`),
        ),
        el(
          'div',
          { className: 'field' },
          el('label', {
            className: 'field-label',
            for: `draft-email-body-${emailType}`,
            textContent: meta.hasVariants
              ? 'Testo per studenti «Confermato»'
              : 'Testo email',
          }),
          bodyInput,
          makeErrorSlot(`${emailType}.body_text`),
        ),
        unconfirmedInput
          ? el(
              'div',
              { className: 'field' },
              el('label', {
                className: 'field-label',
                for: `draft-email-body-unconfirmed-${emailType}`,
                textContent: 'Testo per studenti «Non confermato»',
              }),
              unconfirmedInput,
              makeErrorSlot(`${emailType}.body_unconfirmed_text`),
            )
          : null,
        placeholderDetails,
        el(
          'div',
          { className: 'row-wrap' },
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: 'Anteprima',
            onClick: () =>
              openPreviewModal({
                emailType,
                subjectTemplate: subjectInput.value,
                bodyTemplate: bodyInput.value,
                unconfirmedTemplate: unconfirmedInput ? unconfirmedInput.value : '',
              }),
          }),
        ),
      ),
    );

    syncFromDeadline();
    syncVisibility();

    controllers.set(emailType, {
      detailsEl,
      enabledCheckbox,
      sendNowCheckbox,
      sendAtInput,
      subjectInput,
      bodyInput,
      unconfirmedInput,
      syncFromDeadline,
    });
    cards.push(detailsEl);
  }

  if (deadlineInput) {
    const onDeadlineChange = () => {
      for (const ctrl of controllers.values()) {
        ctrl.syncFromDeadline();
      }
    };
    deadlineInput.addEventListener('input', onDeadlineChange);
    deadlineInput.addEventListener('change', onDeadlineChange);
  }

  const element = el(
    'div',
    { className: 'stack section-divider' },
    el(
      'div',
      { className: 'stack-sm' },
      el('h2', { className: 'card-title', textContent: 'Email automatiche (modificabili prima della creazione)' }),
      el('p', {
        className: 'muted small no-margin',
        textContent:
          'Personalizza oggetto, testi, orari o disattiva le email prima di creare l’evento. Le email di Scadenza e Follow-up saltano automaticamente gli studenti che indicano «Non partecipo».',
      }),
    ),
    cards,
  );

  return {
    element,
    getEmailConfigs() {
      const out = {};
      for (const emailType of EMAIL_TYPES) {
        const ctrl = controllers.get(emailType);
        const rawSendAt = ctrl.sendAtInput.value.trim();
        const sendAtIso = rawSendAt ? romeDateTimeLocalToUtcIso(rawSendAt) : '';
        out[emailType] = {
          enabled: ctrl.enabledCheckbox.checked,
          sendImmediately:
            emailType === 'creation' ? Boolean(ctrl.sendNowCheckbox?.checked) : false,
          send_at:
            emailType === 'creation' && ctrl.sendNowCheckbox?.checked
              ? undefined
              : sendAtIso,
          subject: ctrl.subjectInput.value,
          body_text: ctrl.bodyInput.value,
          body_unconfirmed_text: ctrl.unconfirmedInput ? ctrl.unconfirmedInput.value : null,
        };
      }
      return out;
    },
    clearErrors() {
      for (const slot of fieldErrors.values()) {
        slot.classList.add('hidden');
        slot.textContent = '';
      }
    },
    showErrors(validationMap = {}) {
      let firstSlot = null;
      for (const [key, msg] of Object.entries(validationMap)) {
        const slot = fieldErrors.get(key);
        if (slot && msg) {
          slot.textContent = msg;
          slot.classList.remove('hidden');
          const typeKey = key.split('.')[0];
          const ctrl = controllers.get(typeKey);
          if (ctrl?.detailsEl) {
            ctrl.detailsEl.open = true;
          }
          if (!firstSlot) firstSlot = slot;
        }
      }
      firstSlot?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    },
  };
}
