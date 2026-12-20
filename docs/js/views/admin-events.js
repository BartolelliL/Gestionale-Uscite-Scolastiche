import { CONFIG } from '../../config.js';
import {
  GMAIL_DAILY_SAFE_LIMIT,
  callSendEventEmails,
  createDocumentSignedUrl,
  deleteDocumentUpload,
  getAdminEventDetail,
  getAdminStorageSummary,
  listAdminEvents,
  listMembers,
  markDocumentPaperDelivered,
  removePaperDeliveredDocument,
  reviewDocumentUpload,
  saveEvent,
  setEventArchived,
  updateEventEmail,
  updatePaymentStatusByAdmin,
} from '../api.js';
import {
  buildEventPaymentsCsv,
  buildPaymentsCsvFilename,
  triggerCsvDownload,
} from '../csv.js';
import {
  EMAIL_PLACEHOLDERS,
  EMAIL_TYPES,
  EMAIL_TYPE_META,
  buildSamplePreviewContext,
  renderEmailTemplate,
} from '../email-templates.js';
import { evaluateMemberParticipation, isDocumentSatisfied } from '../participation.js';
import { buildPayPalUrl } from '../payments.js';
import { navigate } from '../router.js';
import {
  closeModal,
  createCopyButton,
  openExternalUrlWithFallback,
  openModal,
  renderDeadlineBadge,
  renderErrorBanner,
  renderParticipationBadge,
  renderParticipationResponseBadge,
  renderPausedBanner,
  renderUploadStatusBadge,
  showToast,
  statusBadge,
} from '../ui.js';
import {
  clearElement,
  el,
  formatBytes,
  formatCents,
  formatDateTime,
  formatEventDate,
  formatIban,
  isBackendUnavailableError,
  isEventDateBeforeDeadline,
  normalizeIban,
  normalizePayPalHandle,
  parseAmountToCents,
  romeDateTimeLocalToUtcIso,
  utcIsoToRomeDateTimeLocal,
} from '../utils.js';
import { createPreCreationEmailsEditor } from './event-email-drafts.js';

const PAYMENT_METHOD_LABELS = {
  paypal: 'PayPal',
  iban: 'IBAN',
  physical: 'Fisico',
  all: 'Tutti i metodi',
};

const PAYMENT_STATUS_META = {
  paid: { label: 'Pagato', variant: 'success' },
  pending: { label: 'In attesa', variant: 'warning' },
  to_pay: { label: 'Da pagare', variant: 'neutral' },
};

function renderPaymentSummaryBadge(ev) {
  if (!ev?.payment_enabled) {
    return statusBadge('Pagamento: Nessuno', 'neutral');
  }
  const methodLabel = PAYMENT_METHOD_LABELS[ev.payment_method] || 'Pagamento';
  const amountLabel = formatCents(ev.payment_amount_cents, ev.payment_currency);
  return statusBadge(`${methodLabel} · ${amountLabel}`, 'info');
}

function formatCentsForInput(cents) {
  if (!Number.isInteger(cents) || cents <= 0) return '';
  return (cents / 100).toFixed(2);
}

function pluralize(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function renderAdminEventsView() {
  const root = el('div', { className: 'stack-lg' });

  let events = [];
  let storageSummary = { fileCount: 0, totalBytes: 0 };
  let activeTab = 'active';
  let loading = true;
  let hasLoaded = false;
  let loadFailed = false;
  let loadGen = 0;

  const statusSlot = el('div', { className: 'stack-sm' });
  const storageSlot = el('div');
  const tabsSlot = el('div');
  const listSlot = el('div', { className: 'stack' });

  const setStatus = (node) => {
    clearElement(statusSlot);
    if (node) statusSlot.appendChild(node);
  };

  const renderStorageCard = () => {
    clearElement(storageSlot);

    const quotaBytes = CONFIG.STORAGE_QUOTA_BYTES || 1073741824;
    const totalBytes = Math.max(0, Number(storageSummary.totalBytes) || 0);
    const fileCount = Math.max(0, Number(storageSummary.fileCount) || 0);
    const clampedBytes = Math.min(totalBytes, quotaBytes);
    const ratio = quotaBytes > 0 ? totalBytes / quotaBytes : 0;
    const percentText = Math.min(100, Math.round(ratio * 100));

    const isUnavailable = loadFailed && !hasLoaded;
    let progressClass = '';
    let quotaBadge = null;
    if (!isUnavailable) {
      if (ratio >= 0.95) {
        progressClass = 'progress-danger';
        quotaBadge = statusBadge(`${percentText}% pieno — vicino al limite di 1,00 GB`, 'danger');
      } else if (ratio > 0.8) {
        progressClass = 'progress-warning';
        quotaBadge = statusBadge(`${percentText}% pieno — oltre l'80%`, 'warning');
      } else if (!loading) {
        quotaBadge = statusBadge(`${percentText}% utilizzato`, 'neutral');
      }
    }

    const progressEl = el('progress', {
      className: progressClass,
      max: String(quotaBytes),
      value: clampedBytes,
      ariaLabel: 'Spazio di archiviazione utilizzato su 1 GB',
    });
    progressEl.max = quotaBytes;
    progressEl.value = clampedBytes;

    storageSlot.appendChild(
      el(
        'section',
        { className: 'card stack-sm' },
        el(
          'div',
          { className: 'row-between' },
          el('h2', { className: 'card-title', textContent: 'Spazio di archiviazione' }),
          quotaBadge,
        ),
        progressEl,
        el(
          'div',
          { className: 'row-between small muted' },
          el('span', {
            textContent: loading
              ? 'Caricamento spazio di archiviazione...'
              : isUnavailable
                ? 'Spazio di archiviazione non disponibile'
                : `${pluralize(fileCount, 'file caricato', 'file caricati')}`,
          }),
          el('span', {
            textContent: loading || isUnavailable
              ? '— / 1,00 GB'
              : `${formatBytes(totalBytes)} / 1,00 GB`,
          }),
        ),
      ),
    );
  };

  const handleArchiveToggle = async (ev, button) => {
    const nextArchived = !ev.is_archived;
    button.disabled = true;
    button.textContent = nextArchived ? 'Archiviazione...' : 'Ripristino...';

    try {
      await setEventArchived(ev.id, nextArchived);
      showToast(
        nextArchived ? `"${ev.title}" archiviato.` : `"${ev.title}" ripristinato tra gli attivi.`,
        'success',
      );
      await loadDashboard();
    } catch (err) {
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = ev.is_archived ? 'Ripristina' : 'Archivia';
      }
      if (isBackendUnavailableError(err)) {
        setStatus(renderPausedBanner(loadDashboard));
      } else {
        showToast(err?.message || "Impossibile aggiornare lo stato di archiviazione dell'evento.", 'danger');
      }
    }
  };

  const renderEventsList = () => {
    const activeEvents = events.filter((ev) => !ev.is_archived);
    const archivedEvents = events.filter((ev) => Boolean(ev.is_archived));
    const visible = activeTab === 'active' ? activeEvents : archivedEvents;

    clearElement(tabsSlot);
    tabsSlot.appendChild(
      el(
        'div',
        { className: 'tabs', role: 'tablist', ariaLabel: 'Filtro stato eventi' },
        el('button', {
          type: 'button',
          role: 'tab',
          ariaSelected: activeTab === 'active' ? 'true' : 'false',
          className: `tab${activeTab === 'active' ? ' active' : ''}`,
          textContent: `Attivi (${activeEvents.length})`,
          onClick: () => {
            activeTab = 'active';
            renderEventsList();
          },
        }),
        el('button', {
          type: 'button',
          role: 'tab',
          ariaSelected: activeTab === 'archived' ? 'true' : 'false',
          className: `tab${activeTab === 'archived' ? ' active' : ''}`,
          textContent: `Archiviati (${archivedEvents.length})`,
          onClick: () => {
            activeTab = 'archived';
            renderEventsList();
          },
        }),
      ),
    );

    clearElement(listSlot);

    if (loading) {
      listSlot.appendChild(
        el('div', { className: 'empty-state', textContent: 'Caricamento eventi...' }),
      );
      return;
    }

    if (loadFailed && !hasLoaded) {
      return;
    }

    if (visible.length === 0) {
      listSlot.appendChild(
        el('div', {
          className: 'empty-state',
          textContent:
            activeTab === 'active'
              ? 'Nessun evento attivo. Fai clic su "+ Crea evento" per creare il primo evento.'
              : 'Nessun evento archiviato.',
        }),
      );
      return;
    }

    const listEl = el('div', { className: 'event-list' });

    for (const ev of visible) {
      const encodedId = encodeURIComponent(ev.id);
      const archiveBtn = el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        textContent: ev.is_archived ? 'Ripristina' : 'Archivia',
        onClick: () => handleArchiveToggle(ev, archiveBtn),
      });

      const pills = [
        statusBadge(pluralize(ev.assignedCount, 'studente', 'studenti'), 'neutral'),
        statusBadge(`${ev.attendingCount ?? 0} partecipano`, 'success'),
      ];

      if ((ev.notAttendingCount ?? 0) > 0) {
        pills.push(statusBadge(`${ev.notAttendingCount} non partecipano`, 'danger'));
      }
      if ((ev.pendingResponseCount ?? 0) > 0) {
        pills.push(statusBadge(`${ev.pendingResponseCount} senza risposta`, 'warning'));
      }

      pills.push(
        ev.reqCount === 0
          ? statusBadge('Documenti: Nessuno', 'neutral')
          : statusBadge(
              `Documenti: ${ev.satisfiedUploadsCount ?? ev.uploadsCount} consegnati (${ev.requiredCount}/${ev.reqCount} obbligatori)`,
              'info',
            ),
      );

      if (ev.paperDeliveredCount > 0) {
        pills.push(statusBadge(`${ev.paperDeliveredCount} cartacei`, 'success'));
      }

      if (ev.pendingReviewCount > 0) {
        pills.push(statusBadge(`${ev.pendingReviewCount} da revisionare`, 'warning'));
      }

      if (ev.payment_enabled) {
        const paymentVariant =
          ev.unpaidCount === 0 && ev.paidCount > 0 ? 'success' : 'neutral';
        pills.push(
          statusBadge(
            `Pagamenti: ${ev.paidCount} pagati · ${ev.unpaidCount} da pagare`,
            paymentVariant,
          ),
        );
        if (ev.pendingPaymentCount > 0) {
          pills.push(statusBadge(`${ev.pendingPaymentCount} in attesa di conferma`, 'warning'));
        }
      }

      listEl.appendChild(
        el(
          'article',
          { className: 'card event-card stack-sm' },
          el(
            'div',
            { className: 'row-between' },
            el(
              'div',
              { className: 'stack-sm grow' },
              el(
                'div',
                { className: 'row-wrap' },
                el('a', {
                  href: `#/admin/events/${encodedId}`,
                  className: 'event-title-link',
                  textContent: ev.title,
                }),
                ev.is_archived ? statusBadge('Archiviato', 'neutral') : null,
                renderDeadlineBadge(ev.deadline),
                renderPaymentSummaryBadge(ev),
              ),
              ev.event_date
                ? el('p', {
                    className: 'small event-date-line',
                    textContent: `Data di svolgimento: ${formatEventDate(ev.event_date, ev.event_time)}`,
                  })
                : null,
              el('p', {
                className: 'muted small event-deadline-line',
                textContent: `Scadenza: ${formatDateTime(ev.deadline)}`,
              }),
            ),
            el(
              'div',
              { className: 'row-wrap event-actions' },
              el('a', {
                href: `#/admin/events/${encodedId}`,
                className: 'btn btn-primary btn-sm',
                textContent: 'Apri evento',
              }),
              el('a', {
                href: `#/admin/events/${encodedId}/edit`,
                className: 'btn btn-secondary btn-sm',
                textContent: 'Modifica',
              }),
              archiveBtn,
            ),
          ),
          ev.description
            ? el('p', { className: 'muted small event-desc-preview', textContent: ev.description })
            : null,
          el('div', { className: 'row-wrap' }, pills),
        ),
      );
    }

    listSlot.appendChild(listEl);
  };

  const loadDashboard = async () => {
    const gen = ++loadGen;
    loading = true;
    loadFailed = false;
    setStatus(null);
    renderStorageCard();
    renderEventsList();

    try {
      const [eventsData, storageData] = await Promise.all([
        listAdminEvents(),
        getAdminStorageSummary(),
      ]);
      if (gen !== loadGen) return;
      events = eventsData;
      storageSummary = storageData;
      hasLoaded = true;
    } catch (err) {
      if (gen !== loadGen) return;
      loadFailed = true;
      if (isBackendUnavailableError(err)) {
        setStatus(renderPausedBanner(loadDashboard));
      } else {
        setStatus(renderErrorBanner(err?.message || 'Impossibile caricare gli eventi.', loadDashboard));
      }
    } finally {
      if (gen !== loadGen) return;
      loading = false;
      renderStorageCard();
      renderEventsList();
    }
  };

  root.append(
    el(
      'div',
      { className: 'page-header' },
      el(
        'div',
        null,
        el('h1', { className: 'page-title', textContent: 'Eventi' }),
        el('p', {
          className: 'muted small',
          textContent: 'Crea eventi, assegna i documenti richiesti e monitora i pagamenti dei membri.',
        }),
      ),
      el('a', {
        href: '#/admin/events/new',
        className: 'btn btn-primary',
        textContent: '+ Crea evento',
      }),
    ),
    statusSlot,
    storageSlot,
    el(
      'section',
      { className: 'stack' },
      el(
        'div',
        { className: 'row-between' },
        el('h2', { className: 'card-title', textContent: 'Elenco eventi' }),
        tabsSlot,
      ),
      listSlot,
    ),
  );

  void loadDashboard();
  return root;
}

export function renderAdminEventFormView({ eventId = null, profile } = {}) {
  const isEdit = Boolean(eventId);
  const root = el('div', { className: 'stack-lg' });

  const statusSlot = el('div', { className: 'stack-sm' });
  const bodySlot = el('div', { className: 'stack' });
  let loadGen = 0;

  const setStatus = (node) => {
    clearElement(statusSlot);
    if (node) statusSlot.appendChild(node);
  };

  const renderForm = ({ event = null, requirements = [], eventMembers = [], members = [] }) => {
    clearElement(bodySlot);

    const summaryError = el('div', { className: 'banner banner-danger hidden', role: 'alert' });
    const fieldErrors = {};
    const makeErrorSlot = (key) => {
      const slot = el('span', { className: 'field-error hidden' });
      fieldErrors[key] = slot;
      return slot;
    };

    let emailEditor = null;

    const clearErrors = () => {
      summaryError.classList.add('hidden');
      summaryError.textContent = '';
      for (const slot of Object.values(fieldErrors)) {
        slot.classList.add('hidden');
        slot.textContent = '';
      }
      emailEditor?.clearErrors();
    };

    const showErrors = (message, validationMap = {}) => {
      summaryError.textContent = message;
      summaryError.classList.remove('hidden');
      for (const [key, msg] of Object.entries(validationMap)) {
        const slot = fieldErrors[key];
        if (slot && msg) {
          slot.textContent = msg;
          slot.classList.remove('hidden');
        }
      }
      emailEditor?.showErrors(validationMap);
    };

    // Basic fields
    const titleInput = el('input', {
      id: 'event-title',
      name: 'title',
      type: 'text',
      className: 'input',
      maxLength: 160,
      placeholder: 'es. Ritiro primaverile',
      value: event?.title || '',
      required: true,
    });

    const descriptionInput = el('textarea', {
      id: 'event-description',
      name: 'description',
      className: 'textarea',
      maxLength: 4000,
      placeholder: 'Istruzioni, luogo o note opzionali per i membri...',
      value: event?.description || '',
    });

    const eventDateInput = el('input', {
      id: 'event-date',
      name: 'event_date',
      type: 'date',
      className: 'input',
      value: event?.event_date || '',
      required: true,
    });

    const eventTimeInput = el('input', {
      id: 'event-time',
      name: 'event_time',
      type: 'time',
      className: 'input',
      value: typeof event?.event_time === 'string' ? event.event_time.slice(0, 5) : '',
    });

    const deadlineInput = el('input', {
      id: 'event-deadline',
      name: 'deadline',
      type: 'datetime-local',
      className: 'input',
      value: event?.deadline ? utcIsoToRomeDateTimeLocal(event.deadline) : '',
      required: true,
    });

    const confirmBeforeDeadlineCheckbox = el('input', {
      id: 'confirm-event-before-deadline',
      type: 'checkbox',
      checked: false,
    });

    const beforeDeadlineWarning = el(
      'div',
      { className: 'callout callout-warning stack-sm hidden', role: 'alert' },
      el('span', {
        className: 'small',
        textContent:
          'Attenzione: la data di svolgimento inserita è precedente alla scadenza per documenti e pagamenti.',
      }),
      el(
        'label',
        { className: 'check-row small', for: 'confirm-event-before-deadline' },
        confirmBeforeDeadlineCheckbox,
        el('span', {
          textContent: 'Confermo esplicitamente che la data di svolgimento è precedente alla scadenza.',
        }),
      ),
    );

    const syncBeforeDeadlineWarning = () => {
      const deadlineUtc = romeDateTimeLocalToUtcIso(deadlineInput.value);
      const isBefore = isEventDateBeforeDeadline(
        eventDateInput.value,
        eventTimeInput.value,
        deadlineUtc,
      );
      beforeDeadlineWarning.classList.toggle('hidden', !isBefore);
      if (!isBefore) {
        confirmBeforeDeadlineCheckbox.checked = false;
      }
    };

    const initialDeadlineMs = event?.deadline ? new Date(event.deadline).getTime() : NaN;
    const realignEmailsCheckbox = el('input', {
      id: 'event-realign-emails',
      type: 'checkbox',
      checked: false,
    });
    const deadlineEmailWarning = isEdit
      ? el(
          'div',
          { className: 'callout callout-warning stack-sm hidden', role: 'note' },
          el('span', {
            className: 'small',
            textContent:
              'Hai modificato la scadenza: le email automatiche già programmate (Scadenza e Follow-up) NON si spostano automaticamente. Dopo il salvataggio puoi regolarle manualmente oppure riallinearle qui:',
          }),
          el(
            'label',
            { className: 'check-row small', for: 'event-realign-emails' },
            realignEmailsCheckbox,
            el('span', {
              textContent:
                'Riallinea automaticamente gli orari delle email ancora programmate (Scadenza e Follow-up) mantenendo gli scostamenti configurati.',
            }),
          ),
        )
      : null;

    const syncDeadlineEmailWarning = () => {
      if (!deadlineEmailWarning || !Number.isFinite(initialDeadlineMs)) return;
      const editedIso = romeDateTimeLocalToUtcIso(deadlineInput.value);
      const editedMs = editedIso ? new Date(editedIso).getTime() : NaN;
      const changed = Number.isFinite(editedMs) && editedMs !== initialDeadlineMs;
      deadlineEmailWarning.classList.toggle('hidden', !changed);
      if (!changed) {
        realignEmailsCheckbox.checked = false;
      }
    };

    eventDateInput.addEventListener('input', syncBeforeDeadlineWarning);
    eventDateInput.addEventListener('change', syncBeforeDeadlineWarning);
    eventTimeInput.addEventListener('input', syncBeforeDeadlineWarning);
    eventTimeInput.addEventListener('change', syncBeforeDeadlineWarning);
    deadlineInput.addEventListener('input', syncBeforeDeadlineWarning);
    deadlineInput.addEventListener('change', syncBeforeDeadlineWarning);
    deadlineInput.addEventListener('input', syncDeadlineEmailWarning);
    deadlineInput.addEventListener('change', syncDeadlineEmailWarning);
    syncBeforeDeadlineWarning();
    syncDeadlineEmailWarning();

    // Pre-creation email editor is initialized below after requirement/payment inputs exist.

    // Member assignment
    const assignedSet = new Set(eventMembers.map((em) => em.member_id));
    const activeMembers = members.filter((m) => m.role === 'member' && m.is_active === true);
    const archivedAssignedMembers = members.filter(
      (m) => m.role === 'member' && m.is_active !== true && assignedSet.has(m.id),
    );

    const allActiveInitiallyChecked = isEdit
      ? activeMembers.length > 0 &&
        activeMembers.every((m) => assignedSet.has(m.id)) &&
        archivedAssignedMembers.length === 0
      : true;

    const allActiveCheckbox = el('input', {
      id: 'event-assign-all',
      type: 'checkbox',
      checked: allActiveInitiallyChecked,
    });

    const activeCheckboxes = [];
    const archivedCheckboxes = [];

    const syncAllActiveCheckbox = () => {
      if (activeCheckboxes.length === 0) return;
      const allActiveChecked = activeCheckboxes.every((cb) => cb.checked);
      const anyArchivedChecked = archivedCheckboxes.some((cb) => cb.checked);
      allActiveCheckbox.checked = allActiveChecked && !anyArchivedChecked;
    };

    allActiveCheckbox.addEventListener('change', () => {
      const checked = allActiveCheckbox.checked;
      for (const cb of activeCheckboxes) {
        cb.checked = checked;
      }
    });

    const memberChecklist = el('div', { className: 'checkbox-list stack-sm' });
    if (activeMembers.length === 0 && archivedAssignedMembers.length === 0) {
      memberChecklist.appendChild(
        el('p', {
          className: 'muted small',
          textContent: 'Nessun membro attivo disponibile. Aggiungi prima i membri dalla scheda Membri.',
        }),
      );
    } else {
      for (const member of activeMembers) {
        const isChecked = isEdit ? assignedSet.has(member.id) : allActiveInitiallyChecked;
        const checkbox = el('input', {
          type: 'checkbox',
          value: member.id,
          checked: isChecked,
          onChange: syncAllActiveCheckbox,
        });
        activeCheckboxes.push(checkbox);
        memberChecklist.appendChild(
          el(
            'label',
            { className: 'check-row' },
            checkbox,
            el('span', {
              textContent: member.full_name
                ? `${member.full_name} (${member.email})`
                : member.email,
            }),
          ),
        );
      }

      for (const member of archivedAssignedMembers) {
        const checkbox = el('input', {
          type: 'checkbox',
          value: member.id,
          checked: true,
          onChange: syncAllActiveCheckbox,
        });
        archivedCheckboxes.push(checkbox);
        memberChecklist.appendChild(
          el(
            'label',
            { className: 'check-row member-archived-row' },
            checkbox,
            el('span', {
              textContent: member.full_name
                ? `${member.full_name} (${member.email})`
                : member.email,
            }),
            statusBadge('Archiviato', 'neutral'),
          ),
        );
      }
    }

    // Document requirements builder
    const reqListSlot = el('div', { className: 'stack-sm' });
    const reqEmptySlot = el('p', {
      className: 'muted small',
      textContent: 'Nessun documento richiesto aggiunto.',
    });
    const reqDeleteWarning = el('p', {
      className: 'muted small hidden',
      textContent:
        'Rimuovendo un documento esistente, al salvataggio verranno eliminati definitivamente anche i file caricati dai membri per quel documento.',
    });

    const reqRows = [];

    const syncReqEmptyState = () => {
      reqEmptySlot.classList.toggle('hidden', reqRows.length > 0);
    };

    const addRequirementRow = (initial = {}) => {
      const rowData = {
        id: typeof initial.id === 'string' && initial.id ? initial.id : null,
        nameInput: el('input', {
          type: 'text',
          className: 'input',
          maxLength: 160,
          placeholder: 'Nome documento (es. Liberatoria firmata)',
          value: initial.name || '',
        }),
        requiredSelect: el(
          'select',
          { className: 'select', ariaLabel: 'Obbligatorietà del documento' },
          el('option', {
            value: 'true',
            textContent: 'Obbligatorio',
            selected: initial.is_required !== false,
          }),
          el('option', {
            value: 'false',
            textContent: 'Opzionale',
            selected: initial.is_required === false,
          }),
        ),
        rowEl: null,
      };

      const removeBtn = el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        textContent: 'Rimuovi',
        onClick: () => {
          const idx = reqRows.indexOf(rowData);
          if (idx !== -1) reqRows.splice(idx, 1);
          rowData.rowEl.remove();
          if (isEdit && rowData.id) {
            reqDeleteWarning.classList.remove('hidden');
          }
          syncReqEmptyState();
        },
      });

      rowData.rowEl = el(
        'div',
        { className: 'req-row' },
        el('div', { className: 'req-name-cell' }, rowData.nameInput),
        el('div', { className: 'req-type-cell' }, rowData.requiredSelect),
        el('div', { className: 'req-remove-cell' }, removeBtn),
      );

      reqRows.push(rowData);
      reqListSlot.appendChild(rowData.rowEl);
      syncReqEmptyState();
      return rowData;
    };

    for (const req of requirements) {
      addRequirementRow(req);
    }
    syncReqEmptyState();

    // Payment configuration
    const initialMethod = event?.payment_enabled ? event.payment_method || 'paypal' : 'none';
    const paymentMethodSelect = el(
      'select',
      { id: 'event-payment-method', name: 'payment_method', className: 'select' },
      el('option', {
        value: 'none',
        textContent: 'Nessuno (evento gratuito)',
        selected: initialMethod === 'none',
      }),
      el('option', {
        value: 'paypal',
        textContent: 'PayPal (PayPal.me)',
        selected: initialMethod === 'paypal',
      }),
      el('option', {
        value: 'iban',
        textContent: 'Bonifico bancario (IBAN)',
        selected: initialMethod === 'iban',
      }),
      el('option', {
        value: 'physical',
        textContent: 'Fisico / Contanti',
        selected: initialMethod === 'physical',
      }),
      el('option', {
        value: 'all',
        textContent: 'Tutti i metodi accettati (PayPal, IBAN, Fisico)',
        selected: initialMethod === 'all',
      }),
    );

    const amountInput = el('input', {
      id: 'event-payment-amount',
      name: 'amount',
      type: 'text',
      inputmode: 'decimal',
      className: 'input',
      placeholder: '25,00',
      value: formatCentsForInput(event?.payment_amount_cents),
    });

    const currencyInput = el('input', {
      id: 'event-payment-currency',
      name: 'currency',
      type: 'text',
      className: 'input',
      maxLength: 3,
      placeholder: CONFIG.DEFAULT_CURRENCY || 'EUR',
      value: event?.payment_currency || CONFIG.DEFAULT_CURRENCY || 'EUR',
    });

    const paypalInput = el('input', {
      id: 'event-paypal-handle',
      name: 'paypal_handle',
      type: 'text',
      className: 'input',
      maxLength: 120,
      placeholder: 'nomeutente o https://paypal.me/nomeutente',
      value: event?.payment_paypal_handle || '',
    });

    const ibanHolderInput = el('input', {
      id: 'event-iban-holder',
      name: 'iban_holder',
      type: 'text',
      className: 'input',
      maxLength: 140,
      placeholder: 'Nome associazione o tesoriere',
      value: event?.payment_iban_holder || '',
    });

    const ibanInput = el('input', {
      id: 'event-iban',
      name: 'iban',
      type: 'text',
      className: 'input mono',
      maxLength: 42,
      placeholder: 'IT60 X054 2811 1010 0000 0123 456',
      value: event?.payment_iban ? formatIban(event.payment_iban) : '',
    });

    const referencePrefixInput = el('input', {
      id: 'event-reference-prefix',
      name: 'payment_reference_prefix',
      type: 'text',
      className: 'input',
      maxLength: 80,
      placeholder: 'Opzionale (es. PRIMAVERA2026)',
      value: event?.payment_reference_prefix || '',
    });

    const amountCurrencyGroup = el(
      'div',
      { className: 'grid grid-2' },
      el(
        'div',
        { className: 'field' },
        el('label', { className: 'field-label', for: 'event-payment-amount', textContent: 'Importo' }),
        amountInput,
        makeErrorSlot('amount'),
      ),
      el(
        'div',
        { className: 'field' },
        el('label', {
          className: 'field-label',
          for: 'event-payment-currency',
          textContent: 'Valuta (codice 3 lettere)',
        }),
        currencyInput,
        makeErrorSlot('currency'),
      ),
    );

    const paypalLabel = el('label', {
      className: 'field-label',
      for: 'event-paypal-handle',
      textContent: 'Nome utente o link PayPal.me',
    });

    const paypalGroup = el(
      'div',
      { className: 'field' },
      paypalLabel,
      paypalInput,
      el('span', {
        className: 'field-hint',
        textContent:
          'Inserisci il nome utente (es. @nomeutente) oppure il link https://paypal.me/nomeutente.',
      }),
      makeErrorSlot('paypalHandle'),
    );

    const ibanHolderLabel = el('label', {
      className: 'field-label',
      for: 'event-iban-holder',
      textContent: 'Intestatario del conto',
    });

    const ibanLabel = el('label', {
      className: 'field-label',
      for: 'event-iban',
      textContent: 'IBAN',
    });

    const ibanGroup = el(
      'div',
      { className: 'stack' },
      el(
        'div',
        { className: 'field' },
        ibanHolderLabel,
        ibanHolderInput,
        makeErrorSlot('ibanHolder'),
      ),
      el(
        'div',
        { className: 'field' },
        ibanLabel,
        ibanInput,
        makeErrorSlot('iban'),
      ),
    );

    const refPrefixGroup = el(
      'div',
      { className: 'field' },
      el('label', {
        className: 'field-label',
        for: 'event-reference-prefix',
        textContent: 'Prefisso causale (opzionale)',
      }),
      referencePrefixInput,
      el('span', {
        className: 'field-hint',
        textContent: 'Prefisso opzionale mostrato nelle istruzioni di pagamento dei membri (max 80 caratteri).',
      }),
      makeErrorSlot('paymentReferencePrefix'),
    );

    const allMethodsHint = el(
      'div',
      { className: 'callout callout-neutral small hidden', role: 'note' },
      el('span', {
        textContent:
          'PayPal e IBAN sono compilabili in modo indipendente (solo PayPal, solo IBAN, entrambi oppure nessuno per il solo pagamento di persona). I membri vedranno il link PayPal e/o il pulsante «Copia IBAN» solo per i campi inseriti.',
      }),
    );

    const syncPaymentVisibility = () => {
      const method = paymentMethodSelect.value;
      const enabled = method !== 'none';
      const isAll = method === 'all';
      const needsPaypal = method === 'paypal' || isAll;
      const needsIban = method === 'iban' || isAll;
      amountCurrencyGroup.classList.toggle('hidden', !enabled);
      allMethodsHint.classList.toggle('hidden', !isAll);
      paypalGroup.classList.toggle('hidden', !needsPaypal);
      ibanGroup.classList.toggle('hidden', !needsIban);
      refPrefixGroup.classList.toggle('hidden', !needsPaypal && !needsIban);

      paypalLabel.textContent = isAll
        ? 'Nome utente o link PayPal.me (opzionale)'
        : 'Nome utente o link PayPal.me';
      ibanHolderLabel.textContent = isAll
        ? 'Intestatario del conto (opzionale)'
        : 'Intestatario del conto';
      ibanLabel.textContent = isAll ? 'IBAN (opzionale)' : 'IBAN';
    };

    paymentMethodSelect.addEventListener('change', syncPaymentVisibility);
    syncPaymentVisibility();

    const getDraftEventSnapshot = () => {
      const method = paymentMethodSelect.value;
      const paymentEnabled = method !== 'none';
      const rawAmount = parseAmountToCents(amountInput.value);
      const rawCurrency = currencyInput.value.trim().toUpperCase();
      return {
        event: {
          title: titleInput.value.trim() || 'Nuovo evento',
          description: descriptionInput.value.trim(),
          event_date: eventDateInput.value.trim() || null,
          event_time: eventTimeInput.value.trim() || null,
          deadline: romeDateTimeLocalToUtcIso(deadlineInput.value) || null,
          payment_enabled: paymentEnabled,
          payment_method: paymentEnabled ? method : null,
          payment_amount_cents: paymentEnabled && rawAmount > 0 ? rawAmount : null,
          payment_currency: /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : 'EUR',
          payment_paypal_handle: paymentEnabled
            ? normalizePayPalHandle(paypalInput.value) || null
            : null,
          payment_iban_holder: paymentEnabled ? ibanHolderInput.value.trim() || null : null,
          payment_iban: paymentEnabled ? normalizeIban(ibanInput.value) || null : null,
          payment_reference_prefix: paymentEnabled
            ? referencePrefixInput.value.trim() || null
            : null,
        },
        requirements: reqRows
          .map((row) => ({
            name: row.nameInput.value.trim(),
            is_required: row.requiredSelect.value === 'true',
          }))
          .filter((r) => Boolean(r.name)),
      };
    };

    emailEditor = !isEdit
      ? createPreCreationEmailsEditor({
          getDraftEventSnapshot,
          getDeadlineUtcIso: () => romeDateTimeLocalToUtcIso(deadlineInput.value) || '',
          deadlineInput,
        })
      : null;
    const creationEmailSection = emailEditor ? emailEditor.element : null;

    const submitBtn = el('button', {
      type: 'submit',
      className: 'btn btn-primary',
      textContent: isEdit ? 'Salva modifiche' : 'Crea evento',
    });

    const cancelHref = isEdit ? `#/admin/events/${encodeURIComponent(eventId)}` : '#/admin';

    const form = el(
      'form',
      {
        className: 'card form stack-lg',
        noValidate: true,
        onSubmit: async (domEvent) => {
          domEvent.preventDefault();
          clearErrors();
          setStatus(null);

          const method = paymentMethodSelect.value;
          const paymentEnabled = method !== 'none';
          const checkedActiveIds = activeCheckboxes.filter((cb) => cb.checked).map((cb) => cb.value);
          const checkedArchivedIds = archivedCheckboxes
            .filter((cb) => cb.checked)
            .map((cb) => cb.value);
          const useAssignedAll =
            allActiveCheckbox.checked && checkedArchivedIds.length === 0;

          const payload = {
            id: isEdit ? eventId : undefined,
            createdBy: profile?.id,
            title: titleInput.value,
            description: descriptionInput.value,
            deadline: romeDateTimeLocalToUtcIso(deadlineInput.value),
            eventDate: eventDateInput.value,
            eventTime: eventTimeInput.value,
            confirmEventBeforeDeadline: confirmBeforeDeadlineCheckbox.checked,
            assignedAll: useAssignedAll,
            memberIds: useAssignedAll ? [] : [...checkedActiveIds, ...checkedArchivedIds],
            requirements: reqRows.map((row) => ({
              id: row.id,
              name: row.nameInput.value,
              isRequired: row.requiredSelect.value === 'true',
            })),
            paymentEnabled,
            paymentMethod: paymentEnabled ? method : null,
            amount: paymentEnabled ? amountInput.value : null,
            currency: paymentEnabled ? currencyInput.value : 'EUR',
            paypalHandle: paymentEnabled ? paypalInput.value : null,
            ibanHolder: paymentEnabled ? ibanHolderInput.value : null,
            iban: paymentEnabled ? ibanInput.value : null,
            paymentReferencePrefix: paymentEnabled ? referencePrefixInput.value : null,
            ...(!isEdit
              ? { emailConfigs: emailEditor ? emailEditor.getEmailConfigs() : undefined }
              : {
                  previousDeadline: event?.deadline || null,
                  realignScheduledEmails: realignEmailsCheckbox.checked,
                }),
          };

          submitBtn.disabled = true;
          submitBtn.textContent = isEdit ? 'Salvataggio...' : 'Creazione...';

          try {
            const saved = await saveEvent(payload);
            const sentCreationNow =
              !isEdit &&
              payload.emailConfigs?.creation?.enabled &&
              payload.emailConfigs?.creation?.sendImmediately;
            if (!isEdit && saved?.creationEmailWarning) {
              showToast(saved.creationEmailWarning, 'warning');
            } else if (
              sentCreationNow &&
              saved?.creationEmailResult?.sentCount > 0
            ) {
              showToast(
                `Evento creato ed email di creazione inviata (${saved.creationEmailResult.sentCount}).`,
                'success',
              );
            } else {
              showToast(isEdit ? 'Evento aggiornato.' : 'Evento creato.', 'success');
            }
            navigate(`#/admin/events/${encodeURIComponent(saved.id)}`);
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              setStatus(renderPausedBanner(loadFormData));
            } else if (err?.validationErrors) {
              showErrors(err.message || 'Correggi i campi evidenziati.', err.validationErrors);
              if (err.needsEventDateConfirmation) {
                syncBeforeDeadlineWarning();
                confirmBeforeDeadlineCheckbox.focus();
              } else {
                summaryError.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
              }
            } else {
              showErrors(err?.message || "Impossibile salvare l'evento.");
            }
          } finally {
            if (submitBtn.isConnected) {
              submitBtn.disabled = false;
              submitBtn.textContent = isEdit ? 'Salva modifiche' : 'Crea evento';
            }
          }
        },
      },
      summaryError,
      el(
        'div',
        { className: 'stack' },
        el('h2', { className: 'card-title', textContent: "Dettagli dell'evento" }),
        el(
          'div',
          { className: 'field' },
          el('label', { className: 'field-label', for: 'event-title', textContent: 'Titolo' }),
          titleInput,
          makeErrorSlot('title'),
        ),
        el(
          'div',
          { className: 'field' },
          el('label', {
            className: 'field-label',
            for: 'event-description',
            textContent: 'Descrizione (opzionale)',
          }),
          descriptionInput,
          makeErrorSlot('description'),
        ),
        el(
          'div',
          { className: 'grid grid-2' },
          el(
            'div',
            { className: 'field' },
            el('label', {
              className: 'field-label',
              for: 'event-date',
              textContent: 'Data di svolgimento',
            }),
            eventDateInput,
            makeErrorSlot('eventDate'),
          ),
          el(
            'div',
            { className: 'field' },
            el('label', {
              className: 'field-label',
              for: 'event-time',
              textContent: 'Orario di svolgimento (opzionale)',
            }),
            eventTimeInput,
            makeErrorSlot('eventTime'),
          ),
        ),
        el(
          'div',
          { className: 'field' },
          el('label', {
            className: 'field-label',
            for: 'event-deadline',
            textContent: 'Scadenza documenti e pagamento (ora italiana, Europe/Rome)',
          }),
          deadlineInput,
          makeErrorSlot('deadline'),
        ),
        beforeDeadlineWarning,
        deadlineEmailWarning,
      ),
      el(
        'div',
        { className: 'stack section-divider' },
        el('h2', { className: 'card-title', textContent: 'Studenti assegnati' }),
        el(
          'label',
          { className: 'check-row', for: 'event-assign-all' },
          allActiveCheckbox,
          el('span', {
            textContent: `Tutti gli studenti attivi (${activeMembers.length})`,
          }),
        ),
        memberChecklist,
        makeErrorSlot('memberIds'),
      ),
      el(
        'div',
        { className: 'stack section-divider' },
        el(
          'div',
          { className: 'row-between' },
          el('h2', { className: 'card-title', textContent: 'Documenti richiesti' }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: '+ Aggiungi documento',
            onClick: () => {
              const row = addRequirementRow({ is_required: true });
              row.nameInput.focus();
            },
          }),
        ),
        reqDeleteWarning,
        reqEmptySlot,
        reqListSlot,
        makeErrorSlot('requirements'),
      ),
      el(
        'div',
        { className: 'stack section-divider' },
        el('h2', { className: 'card-title', textContent: 'Configurazione pagamento' }),
        el(
          'div',
          { className: 'field' },
          el('label', {
            className: 'field-label',
            for: 'event-payment-method',
            textContent: 'Metodo di pagamento',
          }),
          paymentMethodSelect,
          makeErrorSlot('paymentMethod'),
        ),
        amountCurrencyGroup,
        allMethodsHint,
        paypalGroup,
        ibanGroup,
        refPrefixGroup,
      ),
      creationEmailSection,
      el(
        'div',
        { className: 'row-between section-divider' },
        el('a', {
          href: cancelHref,
          className: 'btn btn-secondary',
          textContent: 'Annulla',
        }),
        submitBtn,
      ),
    );

    bodySlot.appendChild(form);
  };

  const loadFormData = async () => {
    const gen = ++loadGen;
    setStatus(null);
    clearElement(bodySlot);
    bodySlot.appendChild(
      el('div', {
        className: 'empty-state',
        textContent: isEdit ? 'Caricamento evento...' : 'Caricamento membri...',
      }),
    );

    try {
      if (isEdit) {
        const detail = await getAdminEventDetail(eventId);
        if (gen !== loadGen) return;
        if (!detail) {
          clearElement(bodySlot);
          bodySlot.appendChild(
            el(
              'div',
              { className: 'card stack' },
              el('p', { className: 'muted', textContent: 'Evento non trovato.' }),
              el(
                'div',
                { className: 'row' },
                el('a', { href: '#/admin', className: 'btn btn-secondary', textContent: 'Torna agli eventi' }),
              ),
            ),
          );
          return;
        }
        renderForm(detail);
      } else {
        const members = await listMembers();
        if (gen !== loadGen) return;
        renderForm({ members });
      }
    } catch (err) {
      if (gen !== loadGen) return;
      clearElement(bodySlot);
      if (isBackendUnavailableError(err)) {
        setStatus(renderPausedBanner(loadFormData));
      } else {
        setStatus(renderErrorBanner(err?.message || "Impossibile caricare il modulo dell'evento.", loadFormData));
      }
    }
  };

  root.append(
    el(
      'div',
      { className: 'page-header' },
      el(
        'div',
        { className: 'stack-sm' },
        el('a', {
          href: isEdit ? `#/admin/events/${encodeURIComponent(eventId)}` : '#/admin',
          className: 'btn btn-ghost btn-sm',
          textContent: isEdit ? "← Torna all'evento" : '← Torna agli eventi',
        }),
        el('h1', {
          className: 'page-title',
          textContent: isEdit ? 'Modifica evento' : 'Crea evento',
        }),
      ),
    ),
    statusSlot,
    bodySlot,
  );

  void loadFormData();
  return root;
}

export function renderAdminEventDetailView({ eventId } = {}) {
  const root = el('div', { className: 'stack-lg' });

  const statusSlot = el('div', { className: 'stack-sm' });
  const headerSlot = el('div');
  const contentSlot = el('div', { className: 'stack-lg' });
  let loadGen = 0;
  let activeFilter = 'all';

  const setStatus = (node) => {
    clearElement(statusSlot);
    if (node) statusSlot.appendChild(node);
  };

  const handleArchiveToggle = async (event, button) => {
    const nextArchived = !event.is_archived;
    button.disabled = true;
    button.textContent = nextArchived ? 'Archiviazione...' : 'Ripristino...';

    try {
      await setEventArchived(event.id, nextArchived);
      showToast(
        nextArchived ? 'Evento archiviato.' : 'Evento ripristinato tra gli attivi.',
        'success',
      );
      await loadDetail({ preserveContent: true });
    } catch (err) {
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = event.is_archived ? 'Ripristina' : 'Archivia';
      }
      if (isBackendUnavailableError(err)) {
        setStatus(renderPausedBanner(() => loadDetail()));
      } else {
        showToast(err?.message || 'Impossibile aggiornare lo stato di archiviazione.', 'danger');
      }
    }
  };

  const openRejectModal = ({ memberName, reqName, upload }) => {
    const errorBanner = el('div', { className: 'banner banner-danger hidden', role: 'alert' });
    const noteInput = el('textarea', {
      id: 'reject-review-note',
      name: 'review_note',
      className: 'textarea',
      maxLength: 1000,
      placeholder: 'Spiega cosa va corretto così il membro può caricare un nuovo file...',
      value: upload.review_note || '',
      required: true,
    });
    const submitBtn = el('button', {
      type: 'submit',
      className: 'btn btn-danger',
      textContent: 'Rifiuta documento',
    });

    const showErr = (msg) => {
      errorBanner.textContent = msg;
      errorBanner.classList.remove('hidden');
    };

    const form = el(
      'form',
      {
        className: 'form',
        noValidate: true,
        onSubmit: async (domEvent) => {
          domEvent.preventDefault();
          errorBanner.classList.add('hidden');
          const trimmed = noteInput.value.trim();

          if (!trimmed) {
            showErr('Inserisci un motivo del rifiuto per il membro.');
            noteInput.focus();
            return;
          }
          if (trimmed.length > 1000) {
            showErr('La nota di rifiuto non può superare 1000 caratteri.');
            noteInput.focus();
            return;
          }

          submitBtn.disabled = true;
          submitBtn.textContent = 'Rifiuto in corso...';

          try {
            await reviewDocumentUpload({
              uploadId: upload.id,
              status: 'rejected',
              reviewNote: trimmed,
            });
            closeModal();
            showToast('Documento rifiutato.', 'success');
            await loadDetail({ preserveContent: true });
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              closeModal();
              setStatus(renderPausedBanner(() => loadDetail()));
            } else {
              showErr(err?.message || 'Impossibile rifiutare il documento.');
            }
          } finally {
            if (submitBtn.isConnected) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Rifiuta documento';
            }
          }
        },
      },
      el('p', {
        className: 'small muted no-margin',
        textContent: `${memberName} · ${reqName} (${upload.file_name})`,
      }),
      errorBanner,
      el(
        'div',
        { className: 'field' },
        el('label', {
          className: 'field-label',
          for: 'reject-review-note',
          textContent: 'Motivo del rifiuto',
        }),
        noteInput,
        el('span', {
          className: 'field-hint',
          textContent: 'Visibile al membro accanto allo stato Rifiutato (max 1000 caratteri).',
        }),
      ),
      el(
        'div',
        { className: 'modal-actions' },
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          textContent: 'Annulla',
          onClick: closeModal,
        }),
        submitBtn,
      ),
    );

    openModal({
      title: 'Rifiuta documento',
      body: form,
    });
    noteInput.focus();
  };

  const openDeleteUploadModal = ({ memberName, reqName, upload }) => {
    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn-danger',
      textContent: 'Elimina documento',
      onClick: async () => {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Eliminazione...';
        try {
          await deleteDocumentUpload({
            uploadId: upload.id,
            filePath: upload.file_path,
          });
          closeModal();
          showToast('Documento eliminato e spazio liberato.', 'success');
          await loadDetail({ preserveContent: true });
        } catch (err) {
          closeModal();
          if (isBackendUnavailableError(err)) {
            setStatus(renderPausedBanner(() => loadDetail()));
          } else {
            showToast(err?.message || 'Impossibile eliminare il documento.', 'danger');
          }
        }
      },
    });

    openModal({
      title: 'Elimina documento caricato',
      body: el(
        'div',
        { className: 'stack-sm' },
        el('p', {
          textContent: `Eliminare "${upload.file_name}" caricato da ${memberName} per "${reqName}"?`,
        }),
        el('p', {
          className: 'muted small no-margin',
          textContent:
            'Il file verrà rimosso definitivamente dallo Storage e lo stato del documento tornerà Mancante.',
        }),
      ),
      actions: [
        {
          label: 'Annulla',
          variant: 'secondary',
          onClick: closeModal,
        },
        confirmBtn,
      ],
    });
  };

  const openMarkPaperModal = ({ event, memberId, memberName, req, existingUpload }) => {
    const errorBanner = el('div', { className: 'banner banner-danger hidden', role: 'alert' });
    const noteInput = el('textarea', {
      id: 'paper-review-note',
      name: 'review_note',
      className: 'textarea',
      maxLength: 1000,
      placeholder: 'Nota opzionale sulla consegna cartacea (es. consegnato a mano in sede)...',
      value: existingUpload?.review_note || '',
    });
    const submitBtn = el('button', {
      type: 'submit',
      className: 'btn btn-success',
      textContent: 'Conferma consegna cartacea',
    });

    const showErr = (msg) => {
      errorBanner.textContent = msg;
      errorBanner.classList.remove('hidden');
    };

    const form = el(
      'form',
      {
        className: 'form',
        noValidate: true,
        onSubmit: async (domEvent) => {
          domEvent.preventDefault();
          errorBanner.classList.add('hidden');
          const trimmed = noteInput.value.trim();
          if (trimmed.length > 1000) {
            showErr('La nota non può superare 1000 caratteri.');
            noteInput.focus();
            return;
          }

          submitBtn.disabled = true;
          submitBtn.textContent = 'Salvataggio...';

          try {
            await markDocumentPaperDelivered({
              eventId: event.id,
              memberId,
              requirementId: req.id,
              reviewNote: trimmed,
              previousFilePath: existingUpload?.file_path || null,
            });
            closeModal();
            showToast('Documento segnato come consegnato in forma cartacea.', 'success');
            await loadDetail({ preserveContent: true });
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              closeModal();
              setStatus(renderPausedBanner(() => loadDetail()));
            } else {
              showErr(err?.message || 'Impossibile segnare il documento come cartaceo.');
            }
          } finally {
            if (submitBtn.isConnected) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Conferma consegna cartacea';
            }
          }
        },
      },
      el('p', {
        className: 'small muted no-margin',
        textContent: `${memberName} · ${req.name}`,
      }),
      existingUpload?.file_path
        ? el(
            'div',
            { className: 'callout callout-warning small', role: 'note' },
            el('span', {
              textContent:
                'Il file digitale esistente verrà rimosso e sostituito dalla consegna cartacea.',
            }),
          )
        : null,
      errorBanner,
      el(
        'div',
        { className: 'field' },
        el('label', {
          className: 'field-label',
          for: 'paper-review-note',
          textContent: 'Nota (opzionale)',
        }),
        noteInput,
        el('span', {
          className: 'field-hint',
          textContent: 'Visibile al membro accanto allo stato «Consegnato in forma cartacea» (max 1000 caratteri).',
        }),
      ),
      el(
        'div',
        { className: 'modal-actions' },
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          textContent: 'Annulla',
          onClick: closeModal,
        }),
        submitBtn,
      ),
    );

    openModal({
      title: 'Consegna in forma cartacea',
      body: form,
    });
    noteInput.focus();
  };

  const openRemovePaperModal = ({ memberName, reqName, upload }) => {
    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn-danger',
      textContent: 'Rimuovi cartaceo',
      onClick: async () => {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Rimozione...';
        try {
          await removePaperDeliveredDocument({ uploadId: upload.id });
          closeModal();
          showToast('Consegna cartacea rimossa.', 'success');
          await loadDetail({ preserveContent: true });
        } catch (err) {
          closeModal();
          if (isBackendUnavailableError(err)) {
            setStatus(renderPausedBanner(() => loadDetail()));
          } else {
            showToast(err?.message || 'Impossibile rimuovere la consegna cartacea.', 'danger');
          }
        }
      },
    });

    openModal({
      title: 'Rimuovi consegna cartacea',
      body: el(
        'div',
        { className: 'stack-sm' },
        el('p', {
          textContent: `Rimuovere lo stato "Consegnato in forma cartacea" di ${memberName} per "${reqName}"?`,
        }),
        el('p', {
          className: 'muted small no-margin',
          textContent:
            'Il documento tornerà nello stato Mancante e il membro potrà caricare nuovamente un file digitale.',
        }),
      ),
      actions: [
        {
          label: 'Annulla',
          variant: 'secondary',
          onClick: closeModal,
        },
        confirmBtn,
      ],
    });
  };

  const openRevertPaidModal = ({ memberName, payment }) => {
    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn-danger',
      textContent: 'Riporta a Da pagare',
      onClick: async () => {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Ripristino...';
        try {
          await updatePaymentStatusByAdmin(payment.id, { status: 'to_pay' });
          closeModal();
          showToast(`Pagamento di ${memberName} riportato a Da pagare.`, 'success');
          await loadDetail({ preserveContent: true });
        } catch (err) {
          closeModal();
          if (isBackendUnavailableError(err)) {
            setStatus(renderPausedBanner(() => loadDetail()));
          } else {
            showToast(err?.message || 'Impossibile ripristinare lo stato del pagamento.', 'danger');
          }
        }
      },
    });

    openModal({
      title: 'Annulla conferma pagamento',
      body: el(
        'div',
        { className: 'stack-sm' },
        el('p', {
          textContent: `Riportare il pagamento confermato di ${memberName} allo stato "Da pagare"?`,
        }),
        el('p', {
          className: 'muted small no-margin',
          textContent:
            'Questa azione rimuove lo stato Pagato e la data di conferma finché non viene segnato nuovamente come ricevuto.',
        }),
      ),
      actions: [
        {
          label: 'Annulla',
          variant: 'secondary',
          onClick: closeModal,
        },
        confirmBtn,
      ],
    });
  };

  const openPaymentNoteModal = ({ memberName, payment }) => {
    const errorBanner = el('div', { className: 'banner banner-danger hidden', role: 'alert' });
    const noteInput = el('textarea', {
      id: 'payment-admin-note',
      name: 'note',
      className: 'textarea',
      maxLength: 500,
      placeholder: 'Nota opzionale (es. riferimento bonifico, ricevuta contanti)...',
      value: payment.note || '',
    });
    const saveBtn = el('button', {
      type: 'submit',
      className: 'btn btn-primary',
      textContent: 'Salva nota',
    });

    const showErr = (msg) => {
      errorBanner.textContent = msg;
      errorBanner.classList.remove('hidden');
    };

    const form = el(
      'form',
      {
        className: 'form',
        noValidate: true,
        onSubmit: async (domEvent) => {
          domEvent.preventDefault();
          errorBanner.classList.add('hidden');
          const trimmed = noteInput.value.trim();
          if (trimmed.length > 500) {
            showErr('La nota del pagamento non può superare 500 caratteri.');
            noteInput.focus();
            return;
          }

          saveBtn.disabled = true;
          saveBtn.textContent = 'Salvataggio...';

          try {
            await updatePaymentStatusByAdmin(payment.id, {
              status: payment.status,
              note: trimmed,
            });
            closeModal();
            showToast('Nota del pagamento salvata.', 'success');
            await loadDetail({ preserveContent: true });
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              closeModal();
              setStatus(renderPausedBanner(() => loadDetail()));
            } else {
              showErr(err?.message || 'Impossibile salvare la nota del pagamento.');
            }
          } finally {
            if (saveBtn.isConnected) {
              saveBtn.disabled = false;
              saveBtn.textContent = 'Salva nota';
            }
          }
        },
      },
      el('p', {
        className: 'small muted no-margin',
        textContent: memberName,
      }),
      errorBanner,
      el(
        'div',
        { className: 'field' },
        el('label', {
          className: 'field-label',
          for: 'payment-admin-note',
          textContent: 'Nota pagamento (opzionale)',
        }),
        noteInput,
        el('span', {
          className: 'field-hint',
          textContent: 'Lascia vuoto e salva per rimuovere la nota (max 500 caratteri).',
        }),
      ),
      el(
        'div',
        { className: 'modal-actions' },
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          textContent: 'Annulla',
          onClick: closeModal,
        }),
        saveBtn,
      ),
    );

    openModal({
      title: 'Nota pagamento',
      body: form,
    });
    noteInput.focus();
  };

  const renderDetail = (detail) => {
    clearElement(headerSlot);
    clearElement(contentSlot);

    if (!detail) {
      headerSlot.appendChild(
        el(
          'div',
          { className: 'page-header' },
          el(
            'div',
            { className: 'stack-sm' },
            el('a', {
              href: '#/admin',
              className: 'btn btn-ghost btn-sm',
              textContent: '← Torna agli eventi',
            }),
            el('h1', { className: 'page-title', textContent: 'Evento non trovato' }),
          ),
        ),
      );
      contentSlot.appendChild(
        el(
          'div',
          { className: 'card stack' },
          el('p', {
            className: 'muted',
            textContent: 'Questo evento non esiste oppure è stato rimosso.',
          }),
          el(
            'div',
            { className: 'row' },
            el('a', {
              href: '#/admin',
              className: 'btn btn-primary',
              textContent: 'Torna agli eventi',
            }),
          ),
        ),
      );
      return;
    }

    const {
      event,
      eventMembers,
      requirements,
      uploads,
      payments,
      members,
      eventEmails = [],
      emailLogs = [],
      sentLast24hCount = 0,
    } = detail;
    const encodedId = encodeURIComponent(event.id);
    const memberById = new Map(members.map((m) => [m.id, m]));
    const paymentByMember = new Map(payments.map((p) => [p.member_id, p]));

    const uploadsByMember = new Map();
    const uploadsByReq = new Map();
    for (const upload of uploads) {
      const mBucket = uploadsByMember.get(upload.member_id) ?? [];
      mBucket.push(upload);
      uploadsByMember.set(upload.member_id, mBucket);

      const rBucket = uploadsByReq.get(upload.requirement_id) ?? [];
      rBucket.push(upload);
      uploadsByReq.set(upload.requirement_id, rBucket);
    }

    const archiveBtn = el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-sm',
      textContent: event.is_archived ? 'Ripristina' : 'Archivia',
      onClick: () => handleArchiveToggle(event, archiveBtn),
    });

    headerSlot.appendChild(
      el(
        'div',
        { className: 'page-header' },
        el(
          'div',
          { className: 'stack-sm' },
          el('a', {
            href: '#/admin',
            className: 'btn btn-ghost btn-sm',
            textContent: '← Torna agli eventi',
          }),
          el(
            'div',
            { className: 'row-wrap' },
            el('h1', { className: 'page-title', textContent: event.title }),
            event.is_archived ? statusBadge('Archiviato', 'neutral') : null,
            renderDeadlineBadge(event.deadline),
          ),
        ),
        el(
          'div',
          { className: 'row-wrap' },
          el('a', {
            href: `#/admin/events/${encodedId}/edit`,
            className: 'btn btn-secondary btn-sm',
            textContent: 'Modifica evento',
          }),
          archiveBtn,
        ),
      ),
    );

    const requiredReqs = requirements.filter((r) => r.is_required);
    const requiredCount = requiredReqs.length;

    const assignedRows = eventMembers
      .map((em) => {
        const member = memberById.get(em.member_id);
        const memberUploads = uploadsByMember.get(em.member_id) ?? [];
        const uploadByReqId = new Map(memberUploads.map((u) => [u.requirement_id, u]));
        const payment = paymentByMember.get(em.member_id) ?? null;
        const participationResponse = em.participation_response || 'pending';
        const participationRespondedAt = em.participation_responded_at || null;
        const participation = evaluateMemberParticipation({
          event,
          requirements,
          uploadByReqId,
          payment,
          participationResponse,
        });
        const isDeclined = participationResponse === 'not_attending';
        const missingRequiredCount = isDeclined ? 0 : participation.missingDocuments.length;
        const pendingReviewCount = memberUploads.filter((u) => u.status === 'uploaded').length;
        const approvedCount = memberUploads.filter((u) => u.status === 'approved').length;
        const paperDeliveredCount = memberUploads.filter(
          (u) => u.status === 'paper_delivered',
        ).length;
        const rejectedCount = memberUploads.filter((u) => u.status === 'rejected').length;
        const satisfiedCount = memberUploads.filter(isDocumentSatisfied).length;
        const isUnpaid = isDeclined
          ? false
          : event.payment_enabled
            ? payment?.status !== 'paid'
            : Boolean(payment && payment.status !== 'paid');

        return {
          memberId: em.member_id,
          assignedAt: em.assigned_at,
          participationResponse,
          participationRespondedAt,
          isDeclined,
          fullName: member?.full_name || member?.email || em.member_id,
          email: member?.email || '',
          isActive: member ? member.is_active !== false : true,
          memberUploads,
          uploadByReqId,
          participation,
          missingRequiredCount,
          pendingReviewCount,
          approvedCount,
          paperDeliveredCount,
          rejectedCount,
          satisfiedCount,
          payment,
          isUnpaid,
        };
      })
      .sort((a, b) => a.fullName.localeCompare(b.fullName));

    const attendingCount = assignedRows.filter(
      (row) => row.participationResponse === 'attending',
    ).length;
    const notAttendingCount = assignedRows.filter((row) => row.isDeclined).length;
    const pendingResponseCount = assignedRows.filter(
      (row) => row.participationResponse === 'pending',
    ).length;
    const notConfirmedCount = assignedRows.filter(
      (row) => !row.isDeclined && !row.participation.confirmed,
    ).length;

    const activeAssignedRows = assignedRows.filter((row) => row.isActive);

    const openEmailPreviewModal = ({ emailType, subjectTemplate, bodyTemplate, unconfirmedTemplate }) => {
      const typeMeta = EMAIL_TYPE_META[emailType] || { label: 'Email evento', hasVariants: false };
      const siteOriginUrl = `${window.location.origin}${window.location.pathname}`;
      const blocks = [];

      const renderBlock = (title, ctx) => {
        const renderedSubject = renderEmailTemplate(subjectTemplate, ctx);
        const rawBody =
          typeMeta.hasVariants && ctx.participation_status !== 'Confermato'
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

      if (typeMeta.hasVariants) {
        blocks.push(
          renderBlock(
            'Variante: Membro «Confermato»',
            buildSamplePreviewContext({
              event,
              requirements,
              siteUrl: siteOriginUrl,
              confirmed: true,
            }),
          ),
          renderBlock(
            'Variante: Membro «Non confermato»',
            buildSamplePreviewContext({
              event,
              requirements,
              siteUrl: siteOriginUrl,
              confirmed: false,
            }),
          ),
        );
      } else {
        blocks.push(
          renderBlock(
            'Anteprima con dati di esempio (Mario Rossi)',
            buildSamplePreviewContext({
              event,
              requirements,
              siteUrl: siteOriginUrl,
              confirmed: false,
            }),
          ),
        );
      }

      openModal({
        title: `Anteprima — ${typeMeta.label}`,
        body: [
          el('p', {
            className: 'muted small no-margin',
            textContent:
              'Anteprima generata con i dati reali dell’evento e un membro di esempio (Mario Rossi). Gli invii effettivi calcolano lo stato di partecipazione di ciascun membro al momento della spedizione.',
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

    const openResendMemberModal = (emailRow) => {
      const typeMeta = EMAIL_TYPE_META[emailRow.email_type] || { label: 'Email evento' };
      const memberSelect = el(
        'select',
        { id: 'resend-member-select', className: 'select' },
        activeAssignedRows.map((r) =>
          el('option', {
            value: r.memberId,
            textContent: r.email ? `${r.fullName} (${r.email})` : r.fullName,
          }),
        ),
      );
      const modalError = el('div', { className: 'form-error hidden', role: 'alert' });
      const confirmBtn = el('button', {
        type: 'submit',
        className: 'btn btn-primary',
        textContent: 'Conferma reinvio',
      });

      const form = el(
        'form',
        {
          className: 'stack',
          onSubmit: async (domEvent) => {
            domEvent.preventDefault();
            modalError.classList.add('hidden');
            confirmBtn.disabled = true;
            confirmBtn.textContent = 'Invio in corso...';

            try {
              const res = await callSendEventEmails('resend_member', {
                event_email_id: emailRow.id,
                member_id: memberSelect.value,
              });
              closeModal();
              showToast(`Email reinviata a ${res.recipientEmail || 'membro selezionato'}.`, 'success');
              await loadDetail({ preserveContent: true });
            } catch (err) {
              if (confirmBtn.isConnected) {
                confirmBtn.disabled = false;
                confirmBtn.textContent = 'Conferma reinvio';
              }
              if (isBackendUnavailableError(err)) {
                closeModal();
                setStatus(renderPausedBanner(() => loadDetail()));
              } else {
                modalError.textContent =
                  err?.message || 'Impossibile reinviare l’email al membro selezionato.';
                modalError.classList.remove('hidden');
              }
            }
          },
        },
        el('p', {
          className: 'muted small no-margin',
          textContent: `Stai per reinviare "${typeMeta.label}" a un singolo membro attivo. I documenti richiesti, il pagamento e lo stato Confermato/Non confermato verranno ricalcolati in questo momento.`,
        }),
        modalError,
        el(
          'div',
          { className: 'field' },
          el('label', {
            className: 'field-label',
            for: 'resend-member-select',
            textContent: 'Membro destinatario',
          }),
          memberSelect,
        ),
        el(
          'div',
          { className: 'modal-actions' },
          el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            textContent: 'Annulla',
            onClick: closeModal,
          }),
          confirmBtn,
        ),
      );

      openModal({
        title: `Reinvia a un membro — ${typeMeta.shortLabel || typeMeta.label}`,
        body: form,
      });
      memberSelect.focus();
    };

    const renderEmailsSection = () => {
      const quotaVariant =
        sentLast24hCount >= GMAIL_DAILY_SAFE_LIMIT
          ? 'danger'
          : sentLast24hCount >= 380
            ? 'warning'
            : 'neutral';

      const emailByType = new Map((eventEmails ?? []).map((item) => [item.email_type, item]));
      const orderedEmails = EMAIL_TYPES.map((t) => emailByType.get(t)).filter(Boolean);

      const emailCardsSlot = el('div', { className: 'stack' });

      if (orderedEmails.length === 0) {
        emailCardsSlot.appendChild(
          el('div', {
            className: 'callout callout-warning small',
            textContent:
              'Nessuna configurazione email trovata per questo evento. Applica la migrazione SQL delle email automatiche (202612060004_event_emails.sql) nel SQL Editor di Supabase.',
          }),
        );
      } else {
        for (const emailRow of orderedEmails) {
          const meta = EMAIL_TYPE_META[emailRow.email_type] || {
            label: emailRow.email_type,
            shortLabel: emailRow.email_type,
            description: '',
            hasVariants: false,
          };
          const isSent = emailRow.status === 'sent';
          const isSending = emailRow.status === 'sending';
          const isLocked = isSent || isSending;

          let statusChip;
          if (isSent) {
            statusChip = statusBadge('Inviata', 'success');
          } else if (isSending) {
            statusChip = statusBadge('In invio', 'info');
          } else if (emailRow.status === 'failed') {
            statusChip = statusBadge(`Errore (${emailRow.retry_count || 0}/3)`, 'danger');
          } else if (!emailRow.enabled) {
            statusChip = statusBadge('Disattivata', 'neutral');
          } else {
            statusChip = statusBadge('Programmata', 'info');
          }

          const enabledCheckbox = el('input', {
            id: `email-enabled-${emailRow.email_type}`,
            type: 'checkbox',
            checked: Boolean(emailRow.enabled),
            disabled: isLocked,
          });
          const sendAtInput = el('input', {
            id: `email-send-at-${emailRow.email_type}`,
            type: 'datetime-local',
            className: 'input',
            value: utcIsoToRomeDateTimeLocal(emailRow.send_at),
            disabled: isLocked,
          });
          const subjectInput = el('input', {
            id: `email-subject-${emailRow.email_type}`,
            type: 'text',
            className: 'input',
            maxLength: 200,
            value: emailRow.subject || '',
            disabled: isLocked,
          });
          const bodyInput = el('textarea', {
            id: `email-body-${emailRow.email_type}`,
            className: 'textarea email-body-textarea',
            rows: 7,
            maxLength: 10000,
            value: emailRow.body_text || '',
            disabled: isLocked,
          });
          const unconfirmedInput = meta.hasVariants
            ? el('textarea', {
                id: `email-body-unconfirmed-${emailRow.email_type}`,
                className: 'textarea email-body-textarea',
                rows: 7,
                maxLength: 10000,
                value: emailRow.body_unconfirmed_text || '',
                disabled: isLocked,
              })
            : null;

          const cardError = el('div', { className: 'form-error hidden', role: 'alert' });
          let activeEditorInput = bodyInput;
          for (const inputNode of [subjectInput, bodyInput, unconfirmedInput].filter(Boolean)) {
            inputNode.addEventListener('focus', () => {
              activeEditorInput = inputNode;
            });
          }

          const saveCurrentEdits = async () => {
            cardError.classList.add('hidden');
            const sendAtIso = romeDateTimeLocalToUtcIso(sendAtInput.value);
            return await updateEventEmail(emailRow.id, {
              email_type: emailRow.email_type,
              enabled: enabledCheckbox.checked,
              send_at: sendAtIso,
              subject: subjectInput.value,
              body_text: bodyInput.value,
              body_unconfirmed_text: unconfirmedInput ? unconfirmedInput.value : null,
              currentStatus: emailRow.status,
            });
          };

          const previewBtn = el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: 'Anteprima',
            onClick: () =>
              openEmailPreviewModal({
                emailType: emailRow.email_type,
                subjectTemplate: subjectInput.value,
                bodyTemplate: bodyInput.value,
                unconfirmedTemplate: unconfirmedInput ? unconfirmedInput.value : '',
              }),
          });

          const saveBtn = !isLocked
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                textContent: 'Salva email',
                onClick: async () => {
                  saveBtn.disabled = true;
                  saveBtn.textContent = 'Salvataggio...';
                  try {
                    await saveCurrentEdits();
                    showToast(`Impostazioni "${meta.shortLabel}" salvate.`, 'success');
                    await loadDetail({ preserveContent: true });
                  } catch (err) {
                    if (saveBtn.isConnected) {
                      saveBtn.disabled = false;
                      saveBtn.textContent = 'Salva email';
                    }
                    if (isBackendUnavailableError(err)) {
                      setStatus(renderPausedBanner(() => loadDetail()));
                    } else {
                      cardError.textContent = err?.message || 'Impossibile salvare le modifiche email.';
                      cardError.classList.remove('hidden');
                    }
                  }
                },
              })
            : null;

          const sendNowBtn =
            !isLocked && !event.is_archived
              ? el('button', {
                  type: 'button',
                  className: 'btn btn-primary btn-sm',
                  disabled: activeAssignedRows.length === 0,
                  textContent: 'Invia ora',
                  onClick: () => {
                    const confirmErr = el('div', { className: 'form-error hidden', role: 'alert' });
                    const confirmSendBtn = el('button', {
                      type: 'button',
                      className: 'btn btn-primary',
                      textContent: 'Conferma invio immediato',
                      onClick: async () => {
                        confirmErr.classList.add('hidden');
                        confirmSendBtn.disabled = true;
                        confirmSendBtn.textContent = 'Invio in corso...';
                        try {
                          await saveCurrentEdits();
                          const res = await callSendEventEmails('send_now', {
                            event_email_id: emailRow.id,
                          });
                          closeModal();
                          const sentCount = res?.result?.sentCount ?? 0;
                          showToast(
                            `Email "${meta.shortLabel}" inviata a ${pluralize(sentCount, 'membro attivo', 'membri attivi')}.`,
                            'success',
                          );
                          await loadDetail({ preserveContent: true });
                        } catch (err) {
                          if (confirmSendBtn.isConnected) {
                            confirmSendBtn.disabled = false;
                            confirmSendBtn.textContent = 'Conferma invio immediato';
                          }
                          if (isBackendUnavailableError(err)) {
                            closeModal();
                            setStatus(renderPausedBanner(() => loadDetail()));
                          } else {
                            confirmErr.textContent =
                              err?.message || "Impossibile inviare l'email adesso.";
                            confirmErr.classList.remove('hidden');
                          }
                        }
                      },
                    });

                    openModal({
                      title: `Invia ora — ${meta.label}`,
                      body: [
                        el('p', {
                          className: 'muted small no-margin',
                          textContent: `Stai per salvare eventuali modifiche nei campi e inviare subito questa email a ${pluralize(activeAssignedRows.length, 'membro attivo assegnato', 'membri attivi assegnati')} (chi l'ha già ricevuta non riceverà duplicati). Dopo l'invio i testi saranno bloccati.`,
                        }),
                        confirmErr,
                      ],
                      actions: [
                        { label: 'Annulla', variant: 'secondary', onClick: closeModal },
                        confirmSendBtn,
                      ],
                    });
                  },
                })
              : null;

          const resendBtn =
            !event.is_archived && !isSending && activeAssignedRows.length > 0
              ? el('button', {
                  type: 'button',
                  className: 'btn btn-secondary btn-sm',
                  textContent: 'Reinvia a un membro',
                  onClick: () => openResendMemberModal(emailRow),
                })
              : null;

          const placeholderDetails = el(
            'details',
            { className: 'email-placeholders-details' },
            el('summary', {
              className: 'small muted',
              textContent: 'Segnaposto supportati (clicca su un segnaposto per inserirlo nel testo)',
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
                    disabled: isLocked,
                    onClick: () => {
                      if (isLocked || !activeEditorInput) return;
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

          emailCardsSlot.appendChild(
            el(
              'article',
              { className: 'email-config-card stack-sm' },
              el(
                'div',
                { className: 'row-between' },
                el(
                  'div',
                  { className: 'stack-sm' },
                  el(
                    'div',
                    { className: 'row-wrap' },
                    el('h3', { className: 'section-subtitle', textContent: meta.label }),
                    statusChip,
                  ),
                  el('p', { className: 'muted small no-margin', textContent: meta.description }),
                ),
                isSent && emailRow.sent_at
                  ? el('span', {
                      className: 'small muted',
                      textContent: `Inviata il ${formatDateTime(emailRow.sent_at)}`,
                    })
                  : null,
              ),
              isLocked
                ? el('div', {
                    className: 'callout callout-success small',
                    textContent: isSent
                      ? 'Email già inviata: oggetto, testi e programmazione sono bloccati.'
                      : 'Invio in corso: modifica bloccata fino al completamento.',
                  })
                : null,
              emailRow.last_error
                ? el('div', {
                    className: 'callout callout-danger small',
                    role: 'alert',
                    textContent: `Ultimo errore invio: ${emailRow.last_error}`,
                  })
                : null,
              cardError,
              el(
                'div',
                { className: 'grid grid-2' },
                el(
                  'label',
                  { className: 'check-row', for: `email-enabled-${emailRow.email_type}` },
                  enabledCheckbox,
                  el('span', { textContent: 'Invio automatico abilitato' }),
                ),
                el(
                  'div',
                  { className: 'field' },
                  el('label', {
                    className: 'field-label',
                    for: `email-send-at-${emailRow.email_type}`,
                    textContent: 'Data e ora di invio (ora italiana, Europe/Rome)',
                  }),
                  sendAtInput,
                ),
              ),
              el(
                'div',
                { className: 'field' },
                el('label', {
                  className: 'field-label',
                  for: `email-subject-${emailRow.email_type}`,
                  textContent: 'Oggetto',
                }),
                subjectInput,
              ),
              el(
                'div',
                { className: 'field' },
                el('label', {
                  className: 'field-label',
                  for: `email-body-${emailRow.email_type}`,
                  textContent: meta.hasVariants
                    ? 'Testo per membri «Confermato»'
                    : 'Testo email',
                }),
                bodyInput,
              ),
              unconfirmedInput
                ? el(
                    'div',
                    { className: 'field' },
                    el('label', {
                      className: 'field-label',
                      for: `email-body-unconfirmed-${emailRow.email_type}`,
                      textContent: 'Testo per membri «Non confermato»',
                    }),
                    unconfirmedInput,
                  )
                : null,
              placeholderDetails,
              el(
                'div',
                { className: 'row-wrap' },
                previewBtn,
                saveBtn,
                sendNowBtn,
                resendBtn,
              ),
            ),
          );
        }
      }

      const logsSectionChildren = [
        el('h3', { className: 'section-subtitle', textContent: 'Registro invii email' }),
      ];

      if (!emailLogs || emailLogs.length === 0) {
        logsSectionChildren.push(
          el('p', {
            className: 'muted small no-margin',
            textContent: 'Nessun invio email registrato per questo evento.',
          }),
        );
      } else {
        const logList = el('div', { className: 'email-log-list stack-sm' });
        for (const log of emailLogs) {
          const typeLabel =
            EMAIL_TYPE_META[log.email_type]?.shortLabel || log.email_type || 'Email';
          const recipientLabel = log.recipient_name
            ? `${log.recipient_name} (${log.recipient_email})`
            : log.recipient_email;
          const timeText = formatDateTime(log.sent_at || log.created_at);

          logList.appendChild(
            el(
              'div',
              { className: 'email-log-row stack-sm' },
              el(
                'div',
                { className: 'row-between' },
                el(
                  'div',
                  { className: 'row-wrap' },
                  statusBadge(typeLabel, 'neutral'),
                  log.status === 'sent'
                    ? statusBadge('Inviata', 'success')
                    : statusBadge('Errore', 'danger'),
                  log.participation_status === 'confermato'
                    ? statusBadge('Confermato', 'success')
                    : log.participation_status === 'non_partecipa'
                      ? statusBadge('Non partecipa', 'neutral')
                      : log.participation_status === 'non_confermato'
                        ? statusBadge('Non confermato', 'warning')
                        : null,
                  log.is_manual_resend ? statusBadge('Reinvio manuale', 'info') : null,
                ),
                el('span', { className: 'small muted', textContent: `${timeText} · Tentativo #${log.attempt_number || 1}` }),
              ),
              el('span', { className: 'small', textContent: recipientLabel }),
              log.error_message
                ? el('span', { className: 'small error-text', textContent: log.error_message })
                : null,
            ),
          );
        }
        logsSectionChildren.push(logList);
      }

      return el(
        'section',
        { className: 'card stack' },
        el(
          'div',
          { className: 'row-between' },
          el('h2', { className: 'card-title', textContent: 'Email automatiche' }),
          statusBadge(
            `Quota Gmail 24h: ${sentLast24hCount} / ${GMAIL_DAILY_SAFE_LIMIT}`,
            quotaVariant,
          ),
        ),
        event.is_archived
          ? el('div', {
              className: 'callout callout-warning small',
              textContent:
                'Evento archiviato: gli invii automatici e manuali sono sospesi finché l’evento resta archiviato.',
            })
          : null,
        emailCardsSlot,
        el('div', { className: 'stack-sm section-divider' }, logsSectionChildren),
      );
    };

    const emailsCard = renderEmailsSection();

    const totalMissingMustHaveDocs = assignedRows.reduce(
      (sum, row) => sum + row.missingRequiredCount,
      0,
    );
    const membersMissingMustHaveCount = assignedRows.filter(
      (row) => row.missingRequiredCount > 0,
    ).length;
    const totalPendingReviews = assignedRows.reduce(
      (sum, row) => sum + row.pendingReviewCount,
      0,
    );
    const membersWithPendingReviewCount = assignedRows.filter(
      (row) => row.pendingReviewCount > 0,
    ).length;
    const activeAssignedCount = assignedRows.filter((row) => !row.isDeclined).length;
    const paidCount = event.payment_enabled
      ? assignedRows.filter((row) => row.payment?.status === 'paid').length
      : 0;
    const unpaidCount = event.payment_enabled
      ? assignedRows.filter((row) => row.isUnpaid).length
      : 0;

    // Metadata Card
    const metaCard = el(
      'section',
      { className: 'card stack' },
      el('h2', { className: 'card-title', textContent: "Riepilogo dell'evento" }),
      el(
        'div',
        { className: 'detail-grid' },
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Data di svolgimento' }),
          el('span', {
            className: 'kv-value',
            textContent: event.event_date
              ? formatEventDate(event.event_date, event.event_time)
              : 'Non specificata',
          }),
        ),
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Scadenza documenti e pagamento' }),
          el('span', { className: 'kv-value', textContent: formatDateTime(event.deadline) }),
        ),
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Membri assegnati' }),
          el('span', {
            className: 'kv-value',
            textContent: pluralize(eventMembers.length, 'membro', 'membri'),
          }),
        ),
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Documenti' }),
          el('span', {
            className: 'kv-value',
            textContent:
              requirements.length === 0
                ? 'Nessuno richiesto'
                : `${requirements.length} totali (${requiredCount} obbligatori) · ${uploads.length} caricati`,
          }),
        ),
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Pagamenti' }),
          el('span', {
            className: 'kv-value',
            textContent: event.payment_enabled
              ? `${paidCount} pagati · ${unpaidCount} da pagare`
              : 'Nessun pagamento richiesto',
          }),
        ),
      ),
      event.description
        ? el(
            'div',
            { className: 'stack-sm section-divider' },
            el('span', { className: 'kv-label', textContent: 'Descrizione' }),
            el('p', { className: 'pre-wrap small', textContent: event.description }),
          )
        : el('p', { className: 'muted small', textContent: 'Nessuna descrizione inserita.' }),
    );

    const buildExportRows = () => {
      const rows = [];
      const seenMemberIds = new Set();

      const resolveMarkerName = (payment) => {
        if (!payment?.marked_by) return '';
        const marker = memberById.get(payment.marked_by);
        return marker?.full_name || marker?.email || payment.marked_by;
      };

      for (const row of assignedRows) {
        if (!row.payment && !event.payment_enabled) continue;
        seenMemberIds.add(row.memberId);
        const payment = row.payment;
        rows.push({
          memberId: row.memberId,
          memberName: row.fullName,
          memberEmail: row.email,
          participationResponse: row.participationResponse,
          method: payment?.method ?? event.payment_method ?? '',
          amount_cents: payment?.amount_cents ?? event.payment_amount_cents ?? null,
          currency: payment?.currency ?? event.payment_currency ?? '',
          status: payment?.status ?? 'to_pay',
          member_marked_pending_at: payment?.member_marked_pending_at ?? '',
          marked_at: payment?.marked_at ?? '',
          confirmedBy: resolveMarkerName(payment),
          note: payment?.note ?? '',
        });
      }

      for (const payment of payments) {
        if (seenMemberIds.has(payment.member_id)) continue;
        const member = memberById.get(payment.member_id);
        rows.push({
          memberId: payment.member_id,
          memberName: member?.full_name || member?.email || payment.member_id,
          memberEmail: member?.email || '',
          method: payment.method ?? event.payment_method ?? '',
          amount_cents: payment.amount_cents ?? event.payment_amount_cents ?? null,
          currency: payment.currency ?? event.payment_currency ?? '',
          status: payment.status ?? '',
          member_marked_pending_at: payment.member_marked_pending_at ?? '',
          marked_at: payment.marked_at ?? '',
          confirmedBy: resolveMarkerName(payment),
          note: payment.note ?? '',
        });
      }

      return rows;
    };

    const showExportCsv = Boolean(event.payment_enabled || payments.length > 0);
    const exportCsvBtn = showExportCsv
      ? el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          textContent: 'Esporta CSV pagamenti',
          onClick: () => {
            const csv = buildEventPaymentsCsv(event, buildExportRows());
            const filename = buildPaymentsCsvFilename(event);
            triggerCsvDownload(filename, csv);
            showToast(`Esportato ${filename}.`, 'success');
          },
        })
      : null;

    // Payment Card
    const paymentChildren = [
      el(
        'div',
        { className: 'row-between' },
        el('h2', { className: 'card-title', textContent: 'Dettagli pagamento' }),
        exportCsvBtn,
      ),
    ];

    if (!event.payment_enabled) {
      paymentChildren.push(
        el('p', {
          className: 'muted small',
          textContent:
            payments.length > 0
              ? 'Nessun pagamento attualmente configurato per questo evento, ma sono presenti registrazioni storiche.'
              : 'Nessun pagamento configurato per questo evento.',
        }),
      );
    } else {
      const amountFormatted = formatCents(event.payment_amount_cents, event.payment_currency);
      const paymentGrid = el(
        'div',
        { className: 'detail-grid' },
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Metodo' }),
          el('span', {
            className: 'kv-value',
            textContent: PAYMENT_METHOD_LABELS[event.payment_method] || event.payment_method,
          }),
        ),
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Importo' }),
          el('span', { className: 'kv-value', textContent: amountFormatted }),
        ),
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Valuta' }),
          el('span', { className: 'kv-value', textContent: event.payment_currency }),
        ),
      );

      if (
        (event.payment_method === 'paypal' || event.payment_method === 'all') &&
        event.payment_paypal_handle
      ) {
        const paypalUrl =
          buildPayPalUrl(
            event.payment_paypal_handle,
            event.payment_amount_cents,
            event.payment_currency,
          ) || `https://paypal.me/${encodeURIComponent(event.payment_paypal_handle)}`;
        paymentGrid.appendChild(
          el(
            'div',
            { className: 'kv-item' },
            el('span', { className: 'kv-label', textContent: 'PayPal.me' }),
            el(
              'div',
              { className: 'row-wrap' },
              el('span', {
                className: 'kv-value mono',
                textContent: `@${event.payment_paypal_handle}`,
              }),
              el('a', {
                href: paypalUrl,
                target: '_blank',
                rel: 'noopener noreferrer',
                className: 'btn btn-secondary btn-sm',
                textContent: 'Apri PayPal',
              }),
              createCopyButton('Copia link', paypalUrl),
            ),
          ),
        );
      }

      if (
        event.payment_method === 'iban' ||
        (event.payment_method === 'all' &&
          (event.payment_iban || event.payment_iban_holder))
      ) {
        paymentGrid.appendChild(
          el(
            'div',
            { className: 'kv-item' },
            el('span', { className: 'kv-label', textContent: 'Intestatario' }),
            el('span', { className: 'kv-value', textContent: event.payment_iban_holder || '—' }),
          ),
          el(
            'div',
            { className: 'kv-item' },
            el('span', { className: 'kv-label', textContent: 'IBAN' }),
            el(
              'div',
              { className: 'row-wrap' },
              el('span', {
                className: 'kv-value mono',
                textContent: formatIban(event.payment_iban),
              }),
              createCopyButton('Copia IBAN', formatIban(event.payment_iban)),
            ),
          ),
        );
      }

      if (event.payment_method === 'all') {
        paymentGrid.appendChild(
          el(
            'div',
            { className: 'kv-item' },
            el('span', { className: 'kv-label', textContent: 'Pagamento di persona' }),
            el('span', {
              className: 'kv-value',
              textContent: 'Accettato anche in contanti / di persona',
            }),
          ),
        );
      }

      if (event.payment_reference_prefix) {
        paymentGrid.appendChild(
          el(
            'div',
            { className: 'kv-item' },
            el('span', { className: 'kv-label', textContent: 'Prefisso causale' }),
            el('span', { className: 'kv-value mono', textContent: event.payment_reference_prefix }),
          ),
        );
      }

      paymentChildren.push(paymentGrid);
    }

    const paymentCard = el('section', { className: 'card stack' }, paymentChildren);

    // Requirements Card
    const reqCardChildren = [
      el('h2', { className: 'card-title', textContent: 'Documenti richiesti' }),
    ];

    if (requirements.length === 0) {
      reqCardChildren.push(
        el('p', {
          className: 'muted small',
          textContent: 'Nessun documento richiesto per questo evento.',
        }),
      );
    } else {
      const reqList = el('div', { className: 'member-list' });
      for (const req of requirements) {
        const reqUploads = uploadsByReq.get(req.id) ?? [];
        const satisfiedCount = reqUploads.filter(isDocumentSatisfied).length;
        const approvedCount = reqUploads.filter((u) => u.status === 'approved').length;
        const paperCount = reqUploads.filter((u) => u.status === 'paper_delivered').length;
        const pendingCount = reqUploads.filter((u) => u.status === 'uploaded').length;
        const rejectedCount = reqUploads.filter((u) => u.status === 'rejected').length;

        const badges = [
          req.is_required
            ? statusBadge('Obbligatorio', 'info')
            : statusBadge('Opzionale', 'neutral'),
          statusBadge(`${satisfiedCount}/${eventMembers.length} soddisfatti`, 'neutral'),
        ];
        if (approvedCount > 0) badges.push(statusBadge(`${approvedCount} approvati`, 'success'));
        if (paperCount > 0) badges.push(statusBadge(`${paperCount} cartacei`, 'success'));
        if (pendingCount > 0) badges.push(statusBadge(`${pendingCount} da revisionare`, 'warning'));
        if (rejectedCount > 0) badges.push(statusBadge(`${rejectedCount} rifiutati`, 'danger'));

        reqList.appendChild(
          el(
            'div',
            { className: 'member-item' },
            el('span', { className: 'member-name', textContent: req.name }),
            el('div', { className: 'row-wrap' }, badges),
          ),
        );
      }
      reqCardChildren.push(reqList);
    }

    const requirementsCard = el('section', { className: 'card stack' }, reqCardChildren);

    // Summary Stats Strip + Filter Bar + Per-Member Document Review
    const statsStrip = el(
      'div',
      { className: 'stats-strip' },
      el(
        'div',
        { className: 'stat-card' },
        el('span', { className: 'stat-label', textContent: 'Studenti assegnati' }),
        el('span', { className: 'stat-value', textContent: String(assignedRows.length) }),
        el('span', {
          className: 'stat-sub',
          textContent: `${attendingCount} sì · ${notAttendingCount} no · ${pendingResponseCount} in attesa`,
        }),
      ),
      el(
        'div',
        { className: 'stat-card' },
        el('span', { className: 'stat-label', textContent: 'Documenti obbligatori mancanti' }),
        el('span', { className: 'stat-value', textContent: String(totalMissingMustHaveDocs) }),
        el('span', {
          className: 'stat-sub',
          textContent:
            requiredCount === 0
              ? 'Nessun documento obbligatorio'
              : `${pluralize(membersMissingMustHaveCount, 'membro', 'membri')} con mancanti`,
        }),
      ),
      el(
        'div',
        { className: 'stat-card' },
        el('span', { className: 'stat-label', textContent: 'Documenti da revisionare' }),
        el('span', { className: 'stat-value', textContent: String(totalPendingReviews) }),
        el('span', {
          className: 'stat-sub',
          textContent: `${pluralize(membersWithPendingReviewCount, 'membro', 'membri')} in attesa`,
        }),
      ),
      el(
        'div',
        { className: 'stat-card' },
        el('span', { className: 'stat-label', textContent: 'Pagamenti confermati' }),
        el('span', {
          className: 'stat-value',
          textContent: event.payment_enabled ? `${paidCount} / ${activeAssignedCount}` : 'N/D',
        }),
        el('span', {
          className: 'stat-sub',
          textContent: event.payment_enabled
            ? `${unpaidCount} da pagare`
            : 'Nessun pagamento richiesto',
        }),
      ),
    );

    const filterOptions = [
      { id: 'all', label: `Tutti (${assignedRows.length})` },
      { id: 'attending', label: `Partecipano (${attendingCount})` },
      { id: 'not_attending', label: `Non partecipano (${notAttendingCount})` },
      { id: 'pending_response', label: `Senza risposta (${pendingResponseCount})` },
      {
        id: 'not_confirmed',
        label: `Non confermati (${notConfirmedCount})`,
      },
      {
        id: 'missing_must_have',
        label: `Documenti mancanti (${membersMissingMustHaveCount})`,
      },
      {
        id: 'pending_review',
        label: `Da revisionare (${membersWithPendingReviewCount})`,
      },
      { id: 'unpaid', label: `Non pagati (${unpaidCount})` },
    ];

    const filterBarSlot = el('div');
    const memberReviewListSlot = el('div', { className: 'stack' });

    const renderMemberDocRow = (row, req) => {
      const upload = row.uploadByReqId.get(req.id) ?? null;
      const isPaperDelivered = upload?.status === 'paper_delivered';
      const fallbackSlot = el('div', { className: 'hidden' });

      const infoChildren = [
        el(
          'div',
          { className: 'row-wrap' },
          el('span', { className: 'checklist-name', textContent: req.name }),
          req.is_required
            ? statusBadge('Obbligatorio', 'info')
            : statusBadge('Opzionale', 'neutral'),
          renderUploadStatusBadge(upload, req.is_required),
        ),
      ];

      if (isPaperDelivered) {
        const reviewer = upload.reviewed_by ? memberById.get(upload.reviewed_by) : null;
        const reviewerName = reviewer?.full_name || reviewer?.email || upload.reviewed_by || '';
        infoChildren.push(
          el('div', {
            className: 'checklist-file-meta small muted',
            textContent: `Consegnato in forma cartacea${upload.reviewed_at ? ` il ${formatDateTime(upload.reviewed_at)}` : ''}${reviewerName ? ` · registrato da ${reviewerName}` : ''}`,
          }),
        );
        if (upload.review_note) {
          infoChildren.push(
            el(
              'div',
              { className: 'callout callout-neutral small', role: 'note' },
              el('strong', { textContent: 'Nota: ' }),
              el('span', { textContent: upload.review_note }),
            ),
          );
        }
      } else if (upload) {
        infoChildren.push(
          el(
            'div',
            { className: 'checklist-file-meta small muted' },
            el('span', { className: 'checklist-filename', textContent: upload.file_name }),
            el('span', {
              textContent: `· ${formatBytes(upload.file_size_bytes)} · Caricato il ${formatDateTime(upload.uploaded_at)}`,
            }),
          ),
        );

        if (upload.review_note) {
          infoChildren.push(
            el(
              'div',
              {
                className: `callout ${upload.status === 'rejected' ? 'callout-danger' : 'callout-neutral'} small`,
                role: 'note',
              },
              el('strong', { textContent: 'Nota di revisione: ' }),
              el('span', { textContent: upload.review_note }),
            ),
          );
        }
      }

      infoChildren.push(fallbackSlot);

      let actionsNode = null;
      if (isPaperDelivered) {
        actionsNode = el(
          'div',
          { className: 'row-wrap admin-doc-actions' },
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: 'Rimuovi cartaceo',
            onClick: () =>
              openRemovePaperModal({
                memberName: row.fullName,
                reqName: req.name,
                upload,
              }),
          }),
        );
      } else if (!upload) {
        actionsNode = el(
          'div',
          { className: 'row-wrap admin-doc-actions' },
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: 'Segna cartaceo',
            onClick: () =>
              openMarkPaperModal({
                event,
                memberId: row.memberId,
                memberName: row.fullName,
                req,
                existingUpload: null,
              }),
          }),
        );
      } else {
        const viewBtn = el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          textContent: 'Visualizza / Scarica',
        });

        const approveBtn = el('button', {
          type: 'button',
          className: 'btn btn-success btn-sm',
          disabled: upload.status === 'approved',
          title: upload.status === 'approved' ? 'Già approvato' : 'Approva questo documento',
          textContent: 'Approva',
        });

        const rejectBtn = el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          textContent: 'Rifiuta',
          onClick: () =>
            openRejectModal({
              memberName: row.fullName,
              reqName: req.name,
              upload,
            }),
        });

        const paperBtn =
          upload.status !== 'approved'
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                textContent: 'Segna cartaceo',
                onClick: () =>
                  openMarkPaperModal({
                    event,
                    memberId: row.memberId,
                    memberName: row.fullName,
                    req,
                    existingUpload: upload,
                  }),
              })
            : null;

        const deleteBtn = el('button', {
          type: 'button',
          className: 'btn btn-danger btn-sm',
          textContent: 'Elimina',
          onClick: () =>
            openDeleteUploadModal({
              memberName: row.fullName,
              reqName: req.name,
              upload,
            }),
        });

        viewBtn.addEventListener('click', async () => {
          viewBtn.disabled = true;
          viewBtn.textContent = 'Apertura...';
          try {
            const signedUrl = await createDocumentSignedUrl(upload.file_path);
            openExternalUrlWithFallback(signedUrl, fallbackSlot, `Apri ${upload.file_name}`);
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              setStatus(renderPausedBanner(() => loadDetail()));
            } else {
              showToast(err?.message || 'Impossibile generare il link di download.', 'danger');
            }
          } finally {
            if (viewBtn.isConnected) {
              viewBtn.disabled = false;
              viewBtn.textContent = 'Visualizza / Scarica';
            }
          }
        });

        approveBtn.addEventListener('click', async () => {
          approveBtn.disabled = true;
          rejectBtn.disabled = true;
          if (paperBtn) paperBtn.disabled = true;
          deleteBtn.disabled = true;
          approveBtn.textContent = 'Approvazione...';

          try {
            await reviewDocumentUpload({
              uploadId: upload.id,
              status: 'approved',
              reviewNote: '',
            });
            showToast('Documento approvato.', 'success');
            await loadDetail({ preserveContent: true });
          } catch (err) {
            if (approveBtn.isConnected) {
              approveBtn.disabled = upload.status === 'approved';
              rejectBtn.disabled = false;
              if (paperBtn) paperBtn.disabled = false;
              deleteBtn.disabled = false;
              approveBtn.textContent = 'Approva';
            }
            if (isBackendUnavailableError(err)) {
              setStatus(renderPausedBanner(() => loadDetail()));
            } else {
              showToast(err?.message || 'Impossibile approvare il documento.', 'danger');
            }
          }
        });

        actionsNode = el(
          'div',
          { className: 'row-wrap admin-doc-actions' },
          viewBtn,
          approveBtn,
          rejectBtn,
          paperBtn,
          deleteBtn,
        );
      }

      return el(
        'div',
        { className: 'admin-doc-row' },
        el('div', { className: 'stack-sm grow' }, infoChildren),
        actionsNode,
      );
    };

    const renderMemberPaymentSection = (row) => {
      const payment = row.payment;
      if (!payment) return null;

      const pMeta = PAYMENT_STATUS_META[payment.status] || PAYMENT_STATUS_META.to_pay;
      const methodLabel = PAYMENT_METHOD_LABELS[payment.method] || payment.method || 'Pagamento';
      const amountText = formatCents(payment.amount_cents, payment.currency);

      const infoChildren = [
        el(
          'div',
          { className: 'row-wrap' },
          el('span', { className: 'checklist-name', textContent: 'Pagamento' }),
          statusBadge(pMeta.label, pMeta.variant),
          el('span', {
            className: 'small payment-amount',
            textContent: `${methodLabel} · ${amountText} (${payment.currency})`,
          }),
        ),
      ];

      const metaParts = [];
      if (payment.member_marked_pending_at) {
        metaParts.push(`Segnalato pagato dal membro il ${formatDateTime(payment.member_marked_pending_at)}`);
      }
      if (payment.status === 'paid' && payment.marked_at) {
        const marker = payment.marked_by ? memberById.get(payment.marked_by) : null;
        const markerName = marker?.full_name || marker?.email || payment.marked_by || '';
        metaParts.push(
          `Confermato il ${formatDateTime(payment.marked_at)}${markerName ? ` da ${markerName}` : ''}`,
        );
      }

      if (metaParts.length > 0) {
        infoChildren.push(
          el('p', {
            className: 'muted small no-margin',
            textContent: metaParts.join(' · '),
          }),
        );
      }

      if (payment.note) {
        infoChildren.push(
          el(
            'div',
            { className: 'callout callout-neutral small', role: 'note' },
            el('strong', { textContent: 'Nota: ' }),
            el('span', { textContent: payment.note }),
          ),
        );
      }

      const actionsRow = el('div', { className: 'row-wrap admin-payment-actions' });

      let markReceivedBtn = null;
      let revertBtn = null;

      const setButtonsDisabled = (disabled) => {
        if (markReceivedBtn) markReceivedBtn.disabled = disabled;
        if (revertBtn) revertBtn.disabled = disabled;
        noteBtn.disabled = disabled;
      };

      const noteBtn = el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        textContent: payment.note ? 'Modifica nota' : 'Aggiungi nota',
        onClick: () =>
          openPaymentNoteModal({
            memberName: row.fullName,
            payment,
          }),
      });

      if (payment.status !== 'paid') {
        markReceivedBtn = el('button', {
          type: 'button',
          className: 'btn btn-success btn-sm',
          textContent: 'Segna ricevuto',
          onClick: async () => {
            setButtonsDisabled(true);
            markReceivedBtn.textContent = 'Salvataggio...';
            try {
              await updatePaymentStatusByAdmin(payment.id, { status: 'paid' });
              showToast(`Pagamento di ${row.fullName} segnato come ricevuto.`, 'success');
              await loadDetail({ preserveContent: true });
            } catch (err) {
              if (markReceivedBtn.isConnected) {
                setButtonsDisabled(false);
                markReceivedBtn.textContent = 'Segna ricevuto';
              }
              if (isBackendUnavailableError(err)) {
                setStatus(renderPausedBanner(() => loadDetail()));
              } else {
                showToast(err?.message || 'Impossibile aggiornare lo stato del pagamento.', 'danger');
              }
            }
          },
        });
        actionsRow.appendChild(markReceivedBtn);
      }

      if (payment.status !== 'to_pay') {
        revertBtn = el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          textContent: 'Riporta a Da pagare',
          onClick: async () => {
            if (payment.status === 'paid') {
              openRevertPaidModal({
                memberName: row.fullName,
                payment,
              });
              return;
            }
            setButtonsDisabled(true);
            revertBtn.textContent = 'Ripristino...';
            try {
              await updatePaymentStatusByAdmin(payment.id, { status: 'to_pay' });
              showToast(`Pagamento di ${row.fullName} riportato a Da pagare.`, 'success');
              await loadDetail({ preserveContent: true });
            } catch (err) {
              if (revertBtn.isConnected) {
                setButtonsDisabled(false);
                revertBtn.textContent = 'Riporta a Da pagare';
              }
              if (isBackendUnavailableError(err)) {
                setStatus(renderPausedBanner(() => loadDetail()));
              } else {
                showToast(err?.message || 'Impossibile ripristinare lo stato del pagamento.', 'danger');
              }
            }
          },
        });
        actionsRow.appendChild(revertBtn);
      }

      actionsRow.appendChild(noteBtn);

      return el(
        'div',
        { className: 'admin-payment-row' },
        el('div', { className: 'stack-sm grow' }, infoChildren),
        actionsRow,
      );
    };

    const renderMembersSection = () => {
      clearElement(filterBarSlot);
      filterBarSlot.appendChild(
        el(
          'div',
          { className: 'filter-bar', role: 'group', ariaLabel: 'Filtra membri assegnati' },
          filterOptions.map((opt) =>
            el('button', {
              type: 'button',
              className: `filter-pill${activeFilter === opt.id ? ' active' : ''}`,
              ariaPressed: activeFilter === opt.id ? 'true' : 'false',
              textContent: opt.label,
              onClick: () => {
                activeFilter = opt.id;
                renderMembersSection();
              },
            }),
          ),
        ),
      );

      clearElement(memberReviewListSlot);

      let filteredRows = assignedRows;
      if (activeFilter === 'attending') {
        filteredRows = assignedRows.filter((row) => row.participationResponse === 'attending');
      } else if (activeFilter === 'not_attending') {
        filteredRows = assignedRows.filter((row) => row.isDeclined);
      } else if (activeFilter === 'pending_response') {
        filteredRows = assignedRows.filter((row) => row.participationResponse === 'pending');
      } else if (activeFilter === 'not_confirmed') {
        filteredRows = assignedRows.filter((row) => !row.isDeclined && !row.participation.confirmed);
      } else if (activeFilter === 'missing_must_have') {
        filteredRows = assignedRows.filter((row) => row.missingRequiredCount > 0);
      } else if (activeFilter === 'pending_review') {
        filteredRows = assignedRows.filter((row) => row.pendingReviewCount > 0);
      } else if (activeFilter === 'unpaid') {
        filteredRows = assignedRows.filter((row) => row.isUnpaid);
      }

      if (assignedRows.length === 0) {
        memberReviewListSlot.appendChild(
          el('div', {
            className: 'empty-state',
            textContent: 'Nessun membro è attualmente assegnato a questo evento.',
          }),
        );
        return;
      }

      if (filteredRows.length === 0) {
        let emptyMessage = 'Nessun membro corrisponde al filtro selezionato.';
        if (activeFilter === 'not_confirmed') {
          emptyMessage = 'Tutti i membri assegnati risultano confermati.';
        } else if (activeFilter === 'missing_must_have') {
          emptyMessage =
            requiredCount === 0
              ? 'Questo evento non prevede documenti obbligatori.'
              : 'Tutti i membri assegnati hanno consegnato ogni documento obbligatorio.';
        } else if (activeFilter === 'pending_review') {
          emptyMessage = 'Nessun documento caricato è attualmente in attesa di revisione.';
        } else if (activeFilter === 'unpaid') {
          emptyMessage = event.payment_enabled
            ? 'Tutti i membri assegnati hanno pagato.'
            : 'Nessun pagamento configurato per questo evento.';
        }
        memberReviewListSlot.appendChild(
          el('div', { className: 'empty-state', textContent: emptyMessage }),
        );
        return;
      }

      const cardsList = el('div', { className: 'stack' });
      for (const row of filteredRows) {
        const statusBadges = [
          renderParticipationResponseBadge(row.participationResponse),
          !row.isDeclined ? renderParticipationBadge(row.participation) : null,
        ];
        if (requirements.length === 0) {
          statusBadges.push(statusBadge('Documenti: Nessuno', 'neutral'));
        } else {
          statusBadges.push(
            statusBadge(
              `Documenti: ${row.satisfiedCount}/${requirements.length} soddisfatti`,
              row.missingRequiredCount === 0 ? 'info' : 'neutral',
            ),
          );
          if (row.approvedCount > 0) {
            statusBadges.push(statusBadge(`${row.approvedCount} approvati`, 'success'));
          }
          if (row.paperDeliveredCount > 0) {
            statusBadges.push(statusBadge(`${row.paperDeliveredCount} cartacei`, 'success'));
          }
          if (row.pendingReviewCount > 0) {
            statusBadges.push(statusBadge(`${row.pendingReviewCount} da revisionare`, 'warning'));
          }
          if (row.rejectedCount > 0) {
            statusBadges.push(statusBadge(`${row.rejectedCount} rifiutati`, 'danger'));
          }
        }

        if (event.payment_enabled || row.payment) {
          const pMeta =
            PAYMENT_STATUS_META[row.payment?.status || 'to_pay'] || PAYMENT_STATUS_META.to_pay;
          statusBadges.push(statusBadge(`Pagamento: ${pMeta.label}`, pMeta.variant));
        }

        const docRowsNode =
          requirements.length === 0
            ? el('p', {
                className: 'muted small no-margin',
                textContent: 'Nessun documento richiesto per questo evento.',
              })
            : el(
                'div',
                { className: 'admin-doc-list' },
                requirements.map((req) => renderMemberDocRow(row, req)),
              );

        const paymentRowNode = renderMemberPaymentSection(row);

        cardsList.appendChild(
          el(
            'article',
            { className: 'member-review-card stack-sm' },
            el(
              'div',
              { className: 'row-between' },
              el(
                'div',
                { className: 'member-info' },
                el(
                  'div',
                  { className: 'row-wrap' },
                  el('span', { className: 'member-name', textContent: row.fullName }),
                  !row.isActive ? statusBadge('Archiviato', 'neutral') : null,
                ),
                row.email ? el('span', { className: 'member-email', textContent: row.email }) : null,
                row.participationRespondedAt
                  ? el('span', {
                      className: 'muted small',
                      textContent: `Risposta adesione: ${formatDateTime(row.participationRespondedAt)}`,
                    })
                  : null,
              ),
              el('div', { className: 'row-wrap' }, statusBadges),
            ),
            paymentRowNode,
            docRowsNode,
          ),
        );
      }

      memberReviewListSlot.appendChild(cardsList);
    };

    renderMembersSection();

    const membersCard = el(
      'section',
      { className: 'card stack' },
      el(
        'div',
        { className: 'row-between' },
        el('h2', { className: 'card-title', textContent: 'Studenti assegnati e revisione documenti' }),
        statusBadge(pluralize(assignedRows.length, 'studente', 'studenti'), 'neutral'),
      ),
      statsStrip,
      filterBarSlot,
      memberReviewListSlot,
    );

    contentSlot.append(metaCard, paymentCard, requirementsCard, membersCard, emailsCard);
  };

  const loadDetail = async ({ preserveContent = false } = {}) => {
    const gen = ++loadGen;
    setStatus(null);

    if (!preserveContent) {
      clearElement(headerSlot);
      clearElement(contentSlot);
      headerSlot.appendChild(
        el(
          'div',
          { className: 'page-header' },
          el('a', { href: '#/admin', className: 'btn btn-ghost btn-sm', textContent: '← Torna agli eventi' }),
        ),
      );
      contentSlot.appendChild(
        el('div', { className: 'empty-state', textContent: "Caricamento dettagli dell'evento..." }),
      );
    }

    try {
      const detail = await getAdminEventDetail(eventId);
      if (gen !== loadGen) return;
      renderDetail(detail);
    } catch (err) {
      if (gen !== loadGen) return;
      if (!preserveContent) {
        clearElement(contentSlot);
      }
      if (isBackendUnavailableError(err)) {
        setStatus(renderPausedBanner(() => loadDetail()));
      } else if (preserveContent) {
        showToast(err?.message || "Impossibile aggiornare i dettagli dell'evento.", 'danger');
      } else {
        setStatus(renderErrorBanner(err?.message || "Impossibile caricare i dettagli dell'evento.", () => loadDetail()));
      }
    }
  };

  root.append(headerSlot, statusSlot, contentSlot);
  void loadDetail();
  return root;
}
